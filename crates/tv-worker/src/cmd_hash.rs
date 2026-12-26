use crate::{ensure_regular_file, map_open_err, write_json_line, AppError, AppResult};
use clap::Args;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::{self, BufWriter, Read, Write};
use std::path::PathBuf;

const HASH_BUF_SIZE: usize = 64 * 1024;

#[derive(Args)]
pub struct HashArgs {
    /// Path to file to hash
    pub file: PathBuf,
}

#[derive(Serialize)]
struct HashOutput {
    sha256: String,
    size: u64,
}

fn to_hex_lower(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn run(args: HashArgs) -> AppResult<()> {
    ensure_regular_file(&args.file)?;
    let mut file = File::open(&args.file).map_err(|e| map_open_err(&args.file, e))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; HASH_BUF_SIZE];
    let mut size = 0u64;

    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| AppError::internal(format!("failed to read {}: {e}", args.file.display())))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        size = size.saturating_add(n as u64);
    }

    let digest = hasher.finalize();
    let output = HashOutput {
        sha256: to_hex_lower(&digest),
        size,
    };

    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let _ = write_json_line(&mut out, &output)?;
    let _ = out.flush();
    Ok(())
}
