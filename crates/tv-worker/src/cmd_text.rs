use crate::{ensure_regular_file, map_open_err, write_json_line, AppError, AppResult};
use chardetng::EncodingDetector;
use clap::Args;
use encoding_rs::{Encoding, GB18030, UTF_16BE, UTF_16LE, UTF_8};
use serde::Serialize;
use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
use std::path::PathBuf;

#[derive(Args)]
pub struct TextHeadArgs {
    /// Path to text/CSV file
    pub file: PathBuf,
    /// Maximum bytes to read from file head
    #[arg(long, default_value_t = 65_536)]
    pub max_bytes: usize,
}

#[derive(Serialize)]
struct TextHeadOutput {
    encoding: String,
    file_size: u64,
    truncated: bool,
    text: String,
}

fn is_valid_utf8_prefix(bytes: &[u8], truncated: bool) -> bool {
    match std::str::from_utf8(bytes) {
        Ok(_) => true,
        Err(err) => truncated && err.error_len().is_none(),
    }
}

fn detect_encoding(buf: &[u8], truncated: bool) -> (&'static Encoding, usize, &'static str) {
    if buf.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return (UTF_8, 3, "utf-8");
    }
    if buf.starts_with(&[0xFF, 0xFE]) {
        return (UTF_16LE, 2, "utf-16le");
    }
    if buf.starts_with(&[0xFE, 0xFF]) {
        return (UTF_16BE, 2, "utf-16be");
    }
    if is_valid_utf8_prefix(buf, truncated) {
        return (UTF_8, 0, "utf-8");
    }

    let mut detector = EncodingDetector::new();
    detector.feed(buf, !truncated);
    let guessed = detector.guess(None, true);
    if guessed == encoding_rs::GBK || guessed == GB18030 {
        (GB18030, 0, "gb18030")
    } else if guessed == UTF_8 {
        (UTF_8, 0, "utf-8")
    } else if guessed == UTF_16LE {
        (UTF_16LE, 0, "utf-16le")
    } else if guessed == UTF_16BE {
        (UTF_16BE, 0, "utf-16be")
    } else {
        (guessed, 0, guessed.name())
    }
}

fn decode_safe_head(raw: &[u8], encoding: &'static Encoding, truncated: bool) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let mut decoder = encoding.new_decoder();
    let mut out = String::with_capacity(raw.len().saturating_add(raw.len() / 2));
    // When `last = false`, encoding_rs withholds any incomplete trailing multi-byte
    // sequence (UTF-8, GB18030, UTF-16 surrogate, etc.) instead of emitting U+FFFD.
    let (_result, _read, _had_errors) = decoder.decode_to_string(raw, &mut out, !truncated);
    out
}

pub fn run(args: TextHeadArgs) -> AppResult<()> {
    let file_size = ensure_regular_file(&args.file)?;
    let file = File::open(&args.file).map_err(|e| map_open_err(&args.file, e))?;

    let mut buf = Vec::with_capacity(args.max_bytes.min(file_size as usize));
    file.take(args.max_bytes as u64)
        .read_to_end(&mut buf)
        .map_err(|e| AppError::internal(format!("failed to read {}: {e}", args.file.display())))?;

    let truncated = file_size > buf.len() as u64;
    let (encoding, bom_skip, label) = detect_encoding(&buf, truncated);
    let content = buf.get(bom_skip..).unwrap_or(&[]);
    let text = decode_safe_head(content, encoding, truncated);

    let output = TextHeadOutput {
        encoding: label.to_ascii_lowercase(),
        file_size,
        truncated,
        text,
    };

    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let _ = write_json_line(&mut out, &output)?;
    let _ = out.flush();
    Ok(())
}
