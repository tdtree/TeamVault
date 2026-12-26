use encoding_rs::GB18030;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::process::Command;
use std::time::{Instant, SystemTime};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const BIN: &str = env!("CARGO_BIN_EXE_tv-worker");

fn tmp_path(name: &str) -> std::path::PathBuf {
    let base = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let _ = fs::create_dir_all(&base);
    let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    base.join(format!("tv_worker_{name}_{nanos}"))
}

fn create_gb18030_csv(path: &Path, target_bytes: usize) -> u64 {
    let header = "序号,项目名称,合同金额,备注说明\n";
    let row = "1001,某某商业综合体机电安装总承包工程,1280000,施工阶段正常履约请核对发票明细\n";
    let (hdr_bytes, _, _) = GB18030.encode(header);
    let (row_bytes, _, _) = GB18030.encode(row);
    let mut w = BufWriter::with_capacity(256 * 1024, File::create(path).unwrap());
    w.write_all(&hdr_bytes).unwrap();
    let mut written = hdr_bytes.len();
    while written < target_bytes {
        w.write_all(&row_bytes).unwrap();
        written += row_bytes.len();
    }
    w.flush().unwrap();
    written as u64
}

fn create_zip_bomb(path: &Path, zero_bytes: usize) {
    let mut zw = ZipWriter::new(BufWriter::new(File::create(path).unwrap()));
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    zw.start_file("bomb.bin", opts).unwrap();
    let zeros = vec![0u8; 64 * 1024];
    let mut left = zero_bytes;
    while left > 0 {
        let n = left.min(zeros.len());
        zw.write_all(&zeros[..n]).unwrap();
        left -= n;
    }
    zw.finish().unwrap();
}

#[test]
fn gb18030_100mb_csv_text_head_no_mojibake() {
    let csv = tmp_path("gb18030.csv");
    let size = create_gb18030_csv(&csv, 100 * 1024 * 1024);

    // Choose max_bytes odd enough to likely bisect a 2-byte GB18030 char (also test default 65536).
    let res = std::panic::catch_unwind(|| {
        for max_b in [65536usize, 1025, 1026] {
            let t0 = Instant::now();
            let out = Command::new(BIN)
                .args(["text-head", csv.to_str().unwrap(), "--max-bytes", &max_b.to_string()])
                .output()
                .expect("run text-head");
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
            let v: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(v["encoding"], "gb18030");
            assert_eq!(v["file_size"], size);
            assert_eq!(v["truncated"], true);
            let txt = v["text"].as_str().unwrap();
            assert!(txt.starts_with("序号,项目名称,合同金额,备注说明\n"));
            assert!(!txt.contains('\u{FFFD}'), "replacement char found at max_bytes={max_b}");
            println!("[bench] text-head 100MB GB18030 CSV (max_bytes={max_b}): {ms:.2}ms");
        }
        // Warm measurement for default 64KB head
        let tw = Instant::now();
        let ow = Command::new(BIN).args(["text-head", csv.to_str().unwrap(), "--max-bytes", "65536"]).output().unwrap();
        assert!(ow.status.success());
        println!("[bench] text-head 100MB GB18030 CSV (64KB warm): {:.2}ms", tw.elapsed().as_secs_f64() * 1000.0);
    });
    let _ = fs::remove_file(&csv);
    if let Err(e) = res { std::panic::resume_unwind(e); }
}

#[test]
fn zip_bomb_and_path_traversal_blocked_with_exit_4_and_no_leftover() {
    let bomb = tmp_path("bomb.zip");
    let out_file = tmp_path("bomb_out.bin");
    create_zip_bomb(&bomb, 100 * 1024 * 1024);

    let res = std::panic::catch_unwind(|| {
        // 1) Archive list shows 100MB entry without decompressing
        let list_out = Command::new(BIN)
            .args(["archive-list", bomb.to_str().unwrap()])
            .output()
            .unwrap();
        assert!(list_out.status.success());
        let lv: Value = serde_json::from_slice(&list_out.stdout).unwrap();
        assert_eq!(lv["entries"][0]["path"], "bomb.bin");
        assert_eq!(lv["entries"][0]["size"], 100 * 1024 * 1024);

        // 2) Extract with 8MB limit must exit 4 quickly with zero leftover file
        let t0 = Instant::now();
        let ex = Command::new(BIN)
            .args([
                "archive-extract",
                bomb.to_str().unwrap(),
                "--entry",
                "bomb.bin",
                "--out",
                out_file.to_str().unwrap(),
                "--max-bytes",
                "8388608",
            ])
            .output()
            .unwrap();
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(ex.status.code(), Some(4), "stderr: {}", String::from_utf8_lossy(&ex.stderr));
        let err: Value = serde_json::from_slice(&ex.stderr).unwrap();
        assert_eq!(err["code"], "ZIP_BOMB");
        assert!(!out_file.exists(), "partial temp file must not remain");
        println!("[bench] archive-extract 100MB zip bomb rejected (exit 4): {ms:.2}ms");

        // 3) High compression ratio >100:1 & >4MB even with large max-bytes
        let ex_ratio = Command::new(BIN)
            .args([
                "archive-extract",
                bomb.to_str().unwrap(),
                "--entry",
                "bomb.bin",
                "--out",
                out_file.to_str().unwrap(),
                "--max-bytes",
                "209715200",
            ])
            .output()
            .unwrap();
        assert_eq!(ex_ratio.status.code(), Some(4));
        assert!(!out_file.exists());

        // 3b) Spoofed header uncompressed_size (claims 100 bytes while stream expands to 100MB)
        // Verifies live streaming guard catches ratio/size bomb and removes partial temp file.
        let spoof = tmp_path("bomb_spoof.zip");
        let mut sraw = fs::read(&bomb).unwrap();
        let orig_size = (100u32 * 1024 * 1024).to_le_bytes();
        let fake_size = 100u32.to_le_bytes();
        let mut patched = 0usize;
        let mut p = 0usize;
        while let Some(off) = sraw[p..].windows(4).position(|w| w == orig_size) {
            let abs = p + off;
            sraw[abs..abs + 4].copy_from_slice(&fake_size);
            p = abs + 4;
            patched += 1;
        }
        assert!(patched >= 2, "expected LFH and CD uncompressed_size fields");
        fs::write(&spoof, &sraw).unwrap();
        let ex_spoof = Command::new(BIN)
            .args([
                "archive-extract",
                spoof.to_str().unwrap(),
                "--entry",
                "bomb.bin",
                "--out",
                out_file.to_str().unwrap(),
                "--max-bytes",
                "209715200",
            ])
            .output()
            .unwrap();
        let _ = fs::remove_file(&spoof);
        assert_eq!(ex_spoof.status.code(), Some(4), "spoofed bomb stderr: {}", String::from_utf8_lossy(&ex_spoof.stderr));
        assert!(!out_file.exists(), "partial temp file from spoofed bomb must be removed");

        // 4) Path traversal rejected with exit 4
        for bad in ["../evil.txt", "a/../../b.txt", "/etc/passwd", "C:\\Windows\\win.ini"] {
            let t = Command::new(BIN)
                .args(["archive-extract", bomb.to_str().unwrap(), "--entry", bad, "--out", out_file.to_str().unwrap()])
                .output()
                .unwrap();
            assert_eq!(t.status.code(), Some(4), "entry {bad} must be rejected");
            let e: Value = serde_json::from_slice(&t.stderr).unwrap();
            assert_eq!(e["code"], "PATH_TRAVERSAL");
        }
    });
    let _ = fs::remove_file(&bomb);
    let _ = fs::remove_file(&out_file);
    if let Err(e) = res { std::panic::resume_unwind(e); }
}

#[test]
fn archive_chinese_gb18030_hash_and_error_codes() {
    let zip_path = tmp_path("cn.zip");
    let extract_out = tmp_path("cn_out.txt");
    let corrupt_path = tmp_path("corrupt.zip");
    let hash_path = tmp_path("sample.bin");

    // Craft a single-entry ZIP with raw GB18030 filename and UTF-8 flag (bit 11) cleared.
    let content = b"teamvault-gb18030-archive-ok";
    {
        let mut zw = ZipWriter::new(File::create(&zip_path).unwrap());
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        zw.start_file("PLACEHOLDER_AA", opts).unwrap();
        zw.write_all(content).unwrap();
        zw.finish().unwrap();
    }
    // Patch placeholder name bytes in both LFH and CDH with GB18030 bytes (same length 14 bytes).
    let (gb_fixed, _, _) = GB18030.encode("合同/测试1.txt"); // 4+1+4+1+4 = 14 bytes
    assert_eq!(gb_fixed.len(), "PLACEHOLDER_AA".len());
    let mut raw = fs::read(&zip_path).unwrap();
    let needle = b"PLACEHOLDER_AA";
    let mut pos = 0;
    let mut hits = 0;
    while let Some(off) = raw[pos..].windows(needle.len()).position(|w| w == needle) {
        let abs = pos + off;
        raw[abs..abs + needle.len()].copy_from_slice(&gb_fixed);
        pos = abs + needle.len();
        hits += 1;
    }
    assert_eq!(hits, 2);
    fs::write(&zip_path, &raw).unwrap();
    fs::write(&corrupt_path, b"not a zip file at all").unwrap();

    let payload = vec![0xABu8; 200_000];
    fs::write(&hash_path, &payload).unwrap();
    let expected_sha = {
        let d = Sha256::digest(&payload);
        d.iter().map(|b| format!("{b:02x}")).collect::<String>()
    };

    let res = std::panic::catch_unwind(|| {
        let l = Command::new(BIN).args(["archive-list", zip_path.to_str().unwrap()]).output().unwrap();
        assert!(l.status.success());
        let lv: Value = serde_json::from_slice(&l.stdout).unwrap();
        assert_eq!(lv["entries"][0]["path"], "合同/测试1.txt");

        let ex = Command::new(BIN)
            .args(["archive-extract", zip_path.to_str().unwrap(), "--entry", "合同/测试1.txt", "--out", extract_out.to_str().unwrap()])
            .output()
            .unwrap();
        assert!(ex.status.success(), "stderr: {}", String::from_utf8_lossy(&ex.stderr));
        assert_eq!(fs::read(&extract_out).unwrap(), content);

        let h = Command::new(BIN).args(["hash", hash_path.to_str().unwrap()]).output().unwrap();
        assert!(h.status.success());
        let hv: Value = serde_json::from_slice(&h.stdout).unwrap();
        assert_eq!(hv["sha256"], expected_sha);
        assert_eq!(hv["size"], 200_000);

        let bad_zip = Command::new(BIN).args(["archive-list", corrupt_path.to_str().unwrap()]).output().unwrap();
        assert_eq!(bad_zip.status.code(), Some(5));
        let e5: Value = serde_json::from_slice(&bad_zip.stderr).unwrap();
        assert_eq!(e5["code"], "CORRUPT_FILE");

        let missing = Command::new(BIN).args(["hash", "Z:\\definitely_missing_tv_worker.bin"]).output().unwrap();
        assert_eq!(missing.status.code(), Some(2));
        let e2: Value = serde_json::from_slice(&missing.stderr).unwrap();
        assert_eq!(e2["code"], "NOT_FOUND");

        let bad_arg = Command::new(BIN).args(["unknown-subcmd"]).output().unwrap();
        assert_eq!(bad_arg.status.code(), Some(2));
        let ea: Value = serde_json::from_slice(&bad_arg.stderr).unwrap();
        assert_eq!(ea["code"], "INVALID_ARGS");
    });

    let _ = fs::remove_file(&zip_path);
    let _ = fs::remove_file(&extract_out);
    let _ = fs::remove_file(&corrupt_path);
    let _ = fs::remove_file(&hash_path);
    if let Err(e) = res { std::panic::resume_unwind(e); }
}
