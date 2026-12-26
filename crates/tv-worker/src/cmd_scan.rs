use crate::classify::{self, Classifier};
use crate::{is_broken_pipe, write_json_line, AppError, AppResult};
use clap::Args;
use jwalk::{Parallelism, WalkDir};
use serde::Serialize;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Args)]
pub struct ScanArgs {
    /// Root directory to scan
    pub root: PathBuf,
    /// Minimum age in ms before a file is considered stable (anti-half-write)
    #[arg(long, default_value_t = 3000)]
    pub min_age_ms: u64,
    /// Directory walk thread count (1 = serial, >=2 = rayon pool)
    #[arg(long, default_value_t = 2)]
    pub threads: usize,
    /// Max PDF size (MB) eligible for extraction
    #[arg(long, default_value_t = 20)]
    pub max_pdf_mb: u64,
    /// Max doc/sheet/text size (MB) eligible for extraction
    #[arg(long, default_value_t = 32)]
    pub max_doc_mb: u64,
    /// Max image size (MB) eligible for extraction
    #[arg(long, default_value_t = 16)]
    pub max_img_mb: u64,
    /// Repeatable exclude glob pattern (e.g. --exclude-glob "*.log")
    #[arg(long = "exclude-glob")]
    pub exclude_globs: Vec<String>,
}

#[derive(Serialize)]
struct FileRecord<'a> {
    t: &'static str,
    rel: &'a str,
    size: u64,
    mtime_ms: u64,
    ext: &'a str,
    tier: &'static str,
}

#[derive(Serialize)]
struct DeferredRecord<'a> {
    t: &'static str,
    rel: &'a str,
    size: u64,
    mtime_ms: u64,
}

#[derive(Serialize)]
struct WarnRecord<'a> {
    t: &'static str,
    rel: &'a str,
    code: &'static str,
    msg: String,
}

#[derive(Serialize)]
struct SummaryRecord {
    t: &'static str,
    files: u64,
    deferred: u64,
    ignored: u64,
    warnings: u64,
    elapsed_ms: u64,
}

fn to_rel_slash(root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(root).unwrap_or(path);
    let raw = rel.to_string_lossy();
    if cfg!(windows) {
        raw.replace('\\', "/")
    } else {
        raw.into_owned()
    }
}

fn system_time_to_ms(time: io::Result<SystemTime>) -> u64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn io_error_code(err: &io::Error) -> &'static str {
    match err.kind() {
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::NotFound => "ENOENT",
        _ => "EIO",
    }
}

pub fn run(args: ScanArgs) -> AppResult<()> {
    let root_meta = std::fs::metadata(&args.root).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound => AppError::not_found(format!("directory not found: {}", args.root.display())),
        io::ErrorKind::PermissionDenied => {
            AppError::invalid_args(format!("permission denied: {}", args.root.display()))
        }
        _ => AppError::internal(format!("failed to stat {}: {e}", args.root.display())),
    })?;
    if !root_meta.is_dir() {
        return Err(AppError::invalid_args(format!(
            "scan root is not a directory: {}",
            args.root.display()
        )));
    }
    if args.threads == 0 {
        return Err(AppError::invalid_args("--threads must be >= 1"));
    }

    let classifier = Arc::new(Classifier::new(
        args.min_age_ms,
        args.max_pdf_mb,
        args.max_doc_mb,
        args.max_img_mb,
        &args.exclude_globs,
    )?);

    let start = Instant::now();
    let now_ms = system_time_to_ms(Ok(SystemTime::now()));
    let ignored_counter = Arc::new(AtomicU64::new(0));
    let root_arc = Arc::new(args.root.clone());

    let parallelism = if args.threads == 1 {
        Parallelism::Serial
    } else {
        Parallelism::RayonNewPool(args.threads)
    };

    let filter_cls = Arc::clone(&classifier);
    let filter_ignored = Arc::clone(&ignored_counter);
    let filter_root = Arc::clone(&root_arc);

    let walker = WalkDir::new(&args.root)
        .follow_links(false)
        .skip_hidden(false)
        .sort(false)
        .parallelism(parallelism)
        .process_read_dir(move |_depth, _path, _state, children| {
            children.retain(|entry_res| {
                let Ok(entry) = entry_res else {
                    return true;
                };
                if entry.file_type.is_symlink() {
                    filter_ignored.fetch_add(1, Ordering::Relaxed);
                    return false;
                }
                let name = entry.file_name.to_string_lossy();
                let is_dir = entry.file_type.is_dir();
                if is_dir && classify::is_ignored_dir(&name) {
                    filter_ignored.fetch_add(1, Ordering::Relaxed);
                    return false;
                }
                if !is_dir && classify::is_ignored_file(&name) {
                    filter_ignored.fetch_add(1, Ordering::Relaxed);
                    return false;
                }
                let full_path = entry.path();
                let rel = to_rel_slash(&filter_root, &full_path);
                if filter_cls.is_excluded_glob(&rel) {
                    filter_ignored.fetch_add(1, Ordering::Relaxed);
                    return false;
                }
                true
            });
        });

    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(64 * 1024, stdout.lock());

    let mut files = 0u64;
    let mut deferred = 0u64;
    let mut warnings = 0u64;

    for entry_res in walker {
        let entry = match entry_res {
            Ok(e) => e,
            Err(err) => {
                warnings += 1;
                let rel = err
                    .path()
                    .map(|p| to_rel_slash(&args.root, p))
                    .unwrap_or_default();
                let code = err.io_error().map(io_error_code).unwrap_or("EIO");
                let rec = WarnRecord {
                    t: "warn",
                    rel: &rel,
                    code,
                    msg: err.to_string(),
                };
                if !write_json_line(&mut out, &rec)? {
                    return Ok(());
                }
                continue;
            }
        };

        if entry.depth() == 0 || !entry.file_type.is_file() {
            continue;
        }

        let path = entry.path();
        let rel = to_rel_slash(&args.root, &path);
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(err) => {
                warnings += 1;
                let code = err.io_error().map(io_error_code).unwrap_or("EIO");
                let rec = WarnRecord {
                    t: "warn",
                    rel: &rel,
                    code,
                    msg: err.to_string(),
                };
                if !write_json_line(&mut out, &rec)? {
                    return Ok(());
                }
                continue;
            }
        };

        let size = meta.len();
        let mtime_ms = system_time_to_ms(meta.modified());

        if classifier.is_deferred(now_ms, mtime_ms) {
            deferred += 1;
            let rec = DeferredRecord {
                t: "deferred",
                rel: &rel,
                size,
                mtime_ms,
            };
            if !write_json_line(&mut out, &rec)? {
                return Ok(());
            }
        } else {
            files += 1;
            let name = entry.file_name.to_string_lossy();
            let ext = classify::extract_ext(&name);
            let tier = classifier.classify_tier(&ext, size);
            let rec = FileRecord {
                t: "file",
                rel: &rel,
                size,
                mtime_ms,
                ext: &ext,
                tier,
            };
            if !write_json_line(&mut out, &rec)? {
                return Ok(());
            }
        }
    }

    let summary = SummaryRecord {
        t: "summary",
        files,
        deferred,
        ignored: ignored_counter.load(Ordering::Relaxed),
        warnings,
        elapsed_ms: start.elapsed().as_millis() as u64,
    };
    if !write_json_line(&mut out, &summary)? {
        return Ok(());
    }
    if let Err(e) = out.flush() {
        if !is_broken_pipe(&e) {
            return Err(AppError::internal(format!("stdout flush failed: {e}")));
        }
    }
    Ok(())
}
