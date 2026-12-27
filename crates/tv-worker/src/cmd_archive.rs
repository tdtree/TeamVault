use crate::{ensure_regular_file, map_open_err, write_json_line, AppError, AppResult};
use clap::Args;
use encoding_rs::GB18030;
use serde::Serialize;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::PathBuf;
use zip::{result::ZipError, ZipArchive};

const BUF_SIZE: usize = 64 * 1024;
const RATIO_LIMIT: u64 = 100;
const RATIO_THRESHOLD: u64 = 4 * 1024 * 1024;
const EOCD_SIG: u32 = 0x0605_4b50;
const CDH_SIG: u32 = 0x0201_4b50;
const Z64_LOC_SIG: u32 = 0x0706_4b50;
const Z64_EOCD_SIG: u32 = 0x0606_4b50;
const FLAG_ENCRYPTED: u16 = 0x0001;
const FLAG_UTF8: u16 = 0x0800;
const MAX_EXTRACT_CD_ENTRIES: usize = 200_000;

#[derive(Args)]
pub struct ListArgs {
    /// Path to ZIP archive
    pub file: PathBuf,
    /// Maximum number of entries to return
    #[arg(long, default_value_t = 2000)]
    pub max_entries: usize,
}

#[derive(Args)]
pub struct ExtractArgs {
    /// Path to ZIP archive
    pub file: PathBuf,
    /// Entry path inside archive (forward slashes)
    #[arg(long)]
    pub entry: String,
    /// Output temporary file path
    #[arg(long)]
    pub out: PathBuf,
    /// Maximum extracted byte count
    #[arg(long, default_value_t = 8_388_608)]
    pub max_bytes: u64,
}

#[derive(Serialize)]
struct ArchiveEntry {
    path: String,
    size: u64,
    compressed: u64,
    is_dir: bool,
    encrypted: bool,
}

#[derive(Serialize)]
struct ListOutput {
    entries: Vec<ArchiveEntry>,
    encrypted: bool,
    truncated: bool,
}

#[derive(Serialize)]
struct ExtractOutput<'a> {
    entry: &'a str,
    out: String,
    bytes: u64,
    compressed: u64,
}

fn u16_le(b: &[u8], off: usize) -> Option<u16> {
    Some(u16::from_le_bytes(b.get(off..off + 2)?.try_into().ok()?))
}
fn u32_le(b: &[u8], off: usize) -> Option<u32> {
    Some(u32::from_le_bytes(b.get(off..off + 4)?.try_into().ok()?))
}
fn u64_le(b: &[u8], off: usize) -> Option<u64> {
    Some(u64::from_le_bytes(b.get(off..off + 8)?.try_into().ok()?))
}
fn corrupt(msg: impl std::fmt::Display) -> AppError {
    AppError::parse_error("CORRUPT_FILE", msg.to_string())
}

fn decode_name(raw: &[u8], flags: u16) -> String {
    if (flags & FLAG_UTF8) != 0 {
        String::from_utf8_lossy(raw).into_owned()
    } else {
        GB18030.decode(raw).0.into_owned()
    }
}

fn locate_cd(file: &mut File, file_len: u64) -> AppResult<(u64, u64)> {
    let tail_len = file_len.min(65_557) as usize;
    file.seek(SeekFrom::Start(file_len - tail_len as u64)).map_err(corrupt)?;
    let mut tail = vec![0u8; tail_len];
    file.read_exact(&mut tail).map_err(corrupt)?;

    let eocd = (0..=tail_len.saturating_sub(22))
        .rev()
        .find(|&i| u32_le(&tail, i) == Some(EOCD_SIG))
        .ok_or_else(|| corrupt("missing ZIP end of central directory"))?;
    let mut total = u16_le(&tail, eocd + 10).unwrap_or(0) as u64;
    let mut cd_off = u32_le(&tail, eocd + 16).unwrap_or(0) as u64;

    if (cd_off == 0xFFFF_FFFF || total == 0xFFFF) && eocd >= 20 {
        let loc = eocd - 20;
        if u32_le(&tail, loc) == Some(Z64_LOC_SIG) {
            let z64 = u64_le(&tail, loc + 8).ok_or_else(|| corrupt("corrupt ZIP64 locator"))?;
            file.seek(SeekFrom::Start(z64)).map_err(corrupt)?;
            let mut hdr = [0u8; 56];
            file.read_exact(&mut hdr).map_err(corrupt)?;
            if u32_le(&hdr, 0) != Some(Z64_EOCD_SIG) {
                return Err(corrupt("invalid ZIP64 EOCD signature"));
            }
            total = u64_le(&hdr, 32).unwrap_or(total);
            cd_off = u64_le(&hdr, 48).unwrap_or(cd_off);
        }
    }
    Ok((cd_off, total))
}

fn zip64_sizes(extra: &[u8], mut size: u64, mut comp: u64) -> (u64, u64) {
    let mut pos = 0usize;
    while pos + 4 <= extra.len() {
        let tag = u16_le(extra, pos).unwrap_or(0);
        let len = u16_le(extra, pos + 2).unwrap_or(0) as usize;
        pos += 4;
        let Some(data) = extra.get(pos..pos + len) else { break };
        if tag == 0x0001 {
            let mut off = 0;
            if size == 0xFFFF_FFFF {
                if let Some(v) = u64_le(data, off) { size = v; off += 8; }
            }
            if comp == 0xFFFF_FFFF {
                if let Some(v) = u64_le(data, off) { comp = v; }
            }
            break;
        }
        pos += len;
    }
    (size, comp)
}

fn read_cd(file: &mut File, file_len: u64, max_entries: usize) -> AppResult<(Vec<ArchiveEntry>, bool)> {
    let (cd_off, total) = locate_cd(file, file_len)?;
    file.seek(SeekFrom::Start(cd_off)).map_err(corrupt)?;
    let mut reader = BufReader::with_capacity(BUF_SIZE, file);
    let mut hdr = [0u8; 46];
    let cap = max_entries.min(total as usize).min(1024);
    let mut entries = Vec::with_capacity(cap);
    let mut truncated = false;

    for idx in 0..total {
        if idx as usize >= max_entries {
            truncated = true;
            break;
        }
        if reader.read_exact(&mut hdr).is_err() || u32_le(&hdr, 0) != Some(CDH_SIG) {
            return Err(corrupt("invalid central directory header"));
        }
        let flags = u16_le(&hdr, 8).unwrap_or(0);
        let raw_comp = u32_le(&hdr, 20).unwrap_or(0) as u64;
        let raw_size = u32_le(&hdr, 24).unwrap_or(0) as u64;
        let name_len = u16_le(&hdr, 28).unwrap_or(0) as usize;
        let extra_len = u16_le(&hdr, 30).unwrap_or(0) as usize;
        let comment_len = u16_le(&hdr, 32).unwrap_or(0) as usize;

        let mut name_buf = vec![0u8; name_len];
        reader.read_exact(&mut name_buf).map_err(corrupt)?;
        let mut extra_buf = vec![0u8; extra_len];
        if extra_len > 0 { reader.read_exact(&mut extra_buf).map_err(corrupt)?; }
        let mut skip = comment_len;
        let mut scratch = [0u8; 512];
        while skip > 0 {
            let n = skip.min(scratch.len());
            reader.read_exact(&mut scratch[..n]).map_err(corrupt)?;
            skip -= n;
        }
        let (size, compressed) = zip64_sizes(&extra_buf, raw_size, raw_comp);
        let path = decode_name(&name_buf, flags);
        let is_dir = path.ends_with('/') || path.ends_with('\\');
        let encrypted = (flags & FLAG_ENCRYPTED) != 0;
        entries.push(ArchiveEntry { path, size, compressed, is_dir, encrypted });
    }
    Ok((entries, truncated))
}

fn validate_entry_path(entry: &str) -> AppResult<()> {
    if entry.is_empty() || entry.contains('\0') {
        return Err(AppError::security("PATH_TRAVERSAL", "empty or invalid archive entry path"));
    }
    if entry.starts_with('/') || entry.starts_with('\\') {
        return Err(AppError::security("PATH_TRAVERSAL", "absolute archive entry path rejected"));
    }
    let b = entry.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        return Err(AppError::security("PATH_TRAVERSAL", "drive-prefixed archive entry path rejected"));
    }
    if entry.split(['/', '\\']).any(|s| s == "..") {
        return Err(AppError::security("PATH_TRAVERSAL", "path traversal segment '..' rejected"));
    }
    Ok(())
}

fn map_zip_err(err: ZipError) -> AppError {
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    if lower.contains("password") || lower.contains("encrypt") {
        AppError::parse_error("ENCRYPTED", format!("encrypted archive: {msg}"))
    } else {
        AppError::parse_error("CORRUPT_FILE", format!("corrupt archive: {msg}"))
    }
}

fn check_bomb(written: u64, compressed: u64, max_bytes: u64) -> AppResult<()> {
    if written > max_bytes {
        return Err(AppError::security("ZIP_BOMB", "extracted size exceeds max_bytes limit"));
    }
    if written > RATIO_THRESHOLD && written > compressed.saturating_mul(RATIO_LIMIT) {
        return Err(AppError::security("ZIP_BOMB", "suspicious compression ratio (> 100:1 and > 4MB)"));
    }
    Ok(())
}

pub fn run_list(args: ListArgs) -> AppResult<()> {
    let file_len = ensure_regular_file(&args.file)?;
    let mut file = File::open(&args.file).map_err(|e| map_open_err(&args.file, e))?;
    let (entries, truncated) = read_cd(&mut file, file_len, args.max_entries)?;
    let encrypted = entries.iter().any(|e| e.encrypted);
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(BUF_SIZE, stdout.lock());
    let _ = write_json_line(&mut out, &ListOutput { entries, encrypted, truncated })?;
    let _ = out.flush();
    Ok(())
}

pub fn run_extract(args: ExtractArgs) -> AppResult<()> {
    validate_entry_path(&args.entry)?;
    let file_len = ensure_regular_file(&args.file)?;
    let mut file = File::open(&args.file).map_err(|e| map_open_err(&args.file, e))?;
    let (cd_entries, _) = read_cd(&mut file, file_len, MAX_EXTRACT_CD_ENTRIES)?;
    let target_norm = args.entry.replace('\\', "/");
    let idx = cd_entries
        .iter()
        .position(|e| e.path.replace('\\', "/") == target_norm)
        .ok_or_else(|| AppError::not_found(format!("entry not found in archive: {}", args.entry)))?;

    let meta = &cd_entries[idx];
    validate_entry_path(&meta.path)?;
    if meta.is_dir {
        return Err(AppError::invalid_args(format!("archive entry is a directory: {}", args.entry)));
    }
    check_bomb(meta.size, meta.compressed, args.max_bytes)?;

    file.seek(SeekFrom::Start(0)).map_err(|e| AppError::internal(format!("rewind failed: {e}")))?;
    let mut archive = ZipArchive::new(BufReader::new(file)).map_err(map_zip_err)?;
    let mut zip_entry = archive.by_index(idx).map_err(map_zip_err)?;
    if let Some(mode) = zip_entry.unix_mode() {
        if (mode & 0o170000) == 0o120000 {
            return Err(AppError::security("PATH_TRAVERSAL", "symlink entry in archive rejected"));
        }
    }
    let z_comp = zip_entry.compressed_size();
    let compressed = if z_comp == 0 { meta.compressed } else { z_comp.min(meta.compressed) };

    if let Some(parent) = args.out.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            fs::create_dir_all(parent).map_err(|e| AppError::internal(format!("mkdir failed: {e}")))?;
        }
    }

    let copy_res: AppResult<u64> = (|| {
        let out_file = File::create(&args.out).map_err(|e| AppError::internal(format!("create failed: {e}")))?;
        let mut writer = BufWriter::with_capacity(BUF_SIZE, out_file);
        let mut buf = [0u8; BUF_SIZE];
        let mut written = 0u64;
        loop {
            let n = zip_entry.read(&mut buf).map_err(|e| corrupt(format!("deflate read failed: {e}")))?;
            if n == 0 { break; }
            written = written.saturating_add(n as u64);
            check_bomb(written, compressed, args.max_bytes)?;
            writer.write_all(&buf[..n]).map_err(|e| AppError::internal(format!("write failed: {e}")))?;
        }
        writer.flush().map_err(|e| AppError::internal(format!("flush failed: {e}")))?;
        Ok(written)
    })();

    let written = match copy_res {
        Ok(n) => n,
        Err(err) => {
            let _ = fs::remove_file(&args.out);
            return Err(err);
        }
    };

    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let payload = ExtractOutput {
        entry: &args.entry,
        out: args.out.to_string_lossy().into_owned(),
        bytes: written,
        compressed,
    };
    let _ = write_json_line(&mut out, &payload)?;
    let _ = out.flush();
    Ok(())
}
