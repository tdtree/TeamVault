mod classify;
mod cmd_archive;
mod cmd_excel;
mod cmd_hash;
mod cmd_scan;
mod cmd_text;

use clap::{error::ErrorKind, Parser, Subcommand};
use serde::Serialize;
use std::io::{self, Write};
use std::path::Path;
use std::process::ExitCode;

pub const EXIT_OK: i32 = 0;
pub const EXIT_INTERNAL: i32 = 1;
pub const EXIT_INVALID_ARGS: i32 = 2;
pub const EXIT_TOO_LARGE: i32 = 3;
pub const EXIT_SECURITY: i32 = 4;
pub const EXIT_PARSE_ERROR: i32 = 5;

#[derive(Debug)]
pub struct AppError {
    pub exit: i32,
    pub code: &'static str,
    pub message: String,
}

pub type AppResult<T> = Result<T, AppError>;

impl AppError {
    pub fn invalid_args(msg: impl Into<String>) -> Self {
        Self { exit: EXIT_INVALID_ARGS, code: "INVALID_ARGS", message: msg.into() }
    }

    pub fn not_found(msg: impl Into<String>) -> Self {
        Self { exit: EXIT_INVALID_ARGS, code: "NOT_FOUND", message: msg.into() }
    }

    pub fn too_large(msg: impl Into<String>) -> Self {
        Self { exit: EXIT_TOO_LARGE, code: "FILE_TOO_LARGE", message: msg.into() }
    }

    pub fn security(code: &'static str, msg: impl Into<String>) -> Self {
        Self { exit: EXIT_SECURITY, code, message: msg.into() }
    }

    pub fn parse_error(code: &'static str, msg: impl Into<String>) -> Self {
        Self { exit: EXIT_PARSE_ERROR, code, message: msg.into() }
    }

    pub fn internal(msg: impl Into<String>) -> Self {
        Self { exit: EXIT_INTERNAL, code: "INTERNAL_ERROR", message: msg.into() }
    }
}

impl From<anyhow::Error> for AppError {
    fn from(err: anyhow::Error) -> Self {
        Self::internal(err.to_string())
    }
}

pub fn map_open_err(path: &Path, err: io::Error) -> AppError {
    match err.kind() {
        io::ErrorKind::NotFound => AppError::not_found(format!("file not found: {}", path.display())),
        io::ErrorKind::PermissionDenied => {
            AppError::invalid_args(format!("permission denied: {}", path.display()))
        }
        _ => AppError::internal(format!("failed to open {}: {}", path.display(), err)),
    }
}

pub fn ensure_regular_file(path: &Path) -> AppResult<u64> {
    let meta = std::fs::metadata(path).map_err(|e| map_open_err(path, e))?;
    if !meta.is_file() {
        return Err(AppError::invalid_args(format!("not a regular file: {}", path.display())));
    }
    Ok(meta.len())
}

pub fn is_broken_pipe(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::BrokenPipe
}

/// Write a single JSON value followed by `\n`. Returns `Ok(false)` on broken pipe.
pub fn write_json_line<T: Serialize>(writer: &mut impl Write, value: &T) -> AppResult<bool> {
    if let Err(err) = serde_json::to_writer(&mut *writer, value) {
        if let Some(io_err) = err.io_error_kind() {
            if io_err == io::ErrorKind::BrokenPipe {
                return Ok(false);
            }
        }
        return Err(AppError::internal(format!("json write failed: {err}")));
    }
    match writer.write_all(b"\n") {
        Ok(()) => Ok(true),
        Err(e) if is_broken_pipe(&e) => Ok(false),
        Err(e) => Err(AppError::internal(format!("stdout write failed: {e}"))),
    }
}

#[derive(Serialize)]
struct ErrorPayload<'a> {
    code: &'a str,
    message: String,
}

fn emit_error(err: &AppError) {
    let stderr = io::stderr();
    let mut handle = stderr.lock();
    let payload = ErrorPayload {
        code: err.code,
        message: err.message.replace(['\r', '\n'], " "),
    };
    let _ = serde_json::to_writer(&mut handle, &payload);
    let _ = handle.write_all(b"\n");
    let _ = handle.flush();
}

#[derive(Parser)]
#[command(name = "tv-worker", version, about = "TeamVault low-memory file worker")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// High-speed multi-threaded directory scan producing JSONL
    Scan(cmd_scan::ScanArgs),
    /// Slice-preview a single sheet of an Excel/ODS workbook
    ExcelPreview(cmd_excel::PreviewArgs),
    /// Stream rows of a worksheet as JSONL
    ExcelToJsonl(cmd_excel::JsonlArgs),
    /// List entries of a ZIP archive from its central directory
    ArchiveList(cmd_archive::ListArgs),
    /// Safely extract a single entry from a ZIP archive
    ArchiveExtract(cmd_archive::ExtractArgs),
    /// Read the first bytes of a text/CSV file with auto encoding detection
    TextHead(cmd_text::TextHeadArgs),
    /// Compute streaming SHA-256 digest of a file
    Hash(cmd_hash::HashArgs),
}

fn dispatch(command: Commands) -> AppResult<()> {
    match command {
        Commands::Scan(args) => cmd_scan::run(args),
        Commands::ExcelPreview(args) => cmd_excel::run_preview(args),
        Commands::ExcelToJsonl(args) => cmd_excel::run_to_jsonl(args),
        Commands::ArchiveList(args) => cmd_archive::run_list(args),
        Commands::ArchiveExtract(args) => cmd_archive::run_extract(args),
        Commands::TextHead(args) => cmd_text::run(args),
        Commands::Hash(args) => cmd_hash::run(args),
    }
}

fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) => {
            if matches!(err.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) {
                let _ = err.print();
                return ExitCode::from(EXIT_OK as u8);
            }
            let app_err = AppError::invalid_args(err.to_string().trim().to_string());
            emit_error(&app_err);
            return ExitCode::from(app_err.exit as u8);
        }
    };

    match dispatch(cli.command) {
        Ok(()) => ExitCode::from(EXIT_OK as u8),
        Err(err) => {
            emit_error(&err);
            ExitCode::from(err.exit as u8)
        }
    }
}
