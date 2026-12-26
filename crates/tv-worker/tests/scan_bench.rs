use serde_json::Value;
use std::fs::{self, File};
use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant, SystemTime};

const BIN: &str = env!("CARGO_BIN_EXE_tv-worker");

/// Tracks created files and directories for explicit non-recursive cleanup.
struct Cleanup {
    files: Vec<PathBuf>,
    dirs: Vec<PathBuf>,
}

impl Cleanup {
    fn new(root: PathBuf) -> Self {
        Self { files: Vec::new(), dirs: vec![root] }
    }
    fn mkdir(&mut self, dir: PathBuf) {
        fs::create_dir_all(&dir).expect("mkdir");
        self.dirs.push(dir);
    }
    fn write_file(&mut self, path: PathBuf, content: &[u8]) {
        fs::write(&path, content).expect("write");
        self.files.push(path);
    }
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        for f in &self.files {
            let _ = fs::remove_file(f);
        }
        for d in self.dirs.iter().rev() {
            let _ = fs::remove_dir(d);
        }
    }
}

#[test]
fn scan_50k_mixed_files_filters_noise_and_defers_fresh() {
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    fs::create_dir_all(&base).expect("create target tmp");
    let root = base.join(format!("tv_worker_scan_50k_{nanos}"));
    fs::create_dir_all(&root).expect("create temp root");
    let mut guard = Cleanup::new(root.clone());

    let dirs = 50usize;
    let per_dir = 1000usize; // 50,000 normal files total
    let old_time = SystemTime::now() - Duration::from_secs(60);

    let mut expected_pdf = 0usize;
    let mut expected_dwg = 0usize;
    let mut expected_zip = 0usize;
    let mut expected_xlsx = 0usize;
    let mut expected_ignored = 0usize;

    // Ignored directories with decoy files inside
    for dname in ["@eaDir", "#recycle", ".Trash-1000", "node_modules", "__MACOSX", ".git"] {
        let dir = root.join(dname);
        guard.mkdir(dir.clone());
        guard.write_file(dir.join("should_never_appear.pdf"), b"x");
        expected_ignored += 1; // directory pruned
    }

    for d in 0..dirs {
        let sub = root.join(format!("proj_{d:02}"));
        guard.mkdir(sub.clone());
        for i in 0..per_dir {
            let (name, kind) = match i % 4 {
                0 => (format!("doc_{i:04}.pdf"), "pdf"),
                1 => (format!("plan_{i:04}.dwg"), "dwg"),
                2 => (format!("pkg_{i:04}.zip"), "zip"),
                _ => (format!("sheet_{i:04}.xlsx"), "xlsx"),
            };
            let p = sub.join(name);
            let f = File::create(&p).expect("create file");
            let _ = f.set_modified(old_time);
            drop(f);
            guard.files.push(p);
            match kind {
                "pdf" => expected_pdf += 1,
                "dwg" => expected_dwg += 1,
                "zip" => expected_zip += 1,
                _ => expected_xlsx += 1,
            }
        }
        // Inject noise/lock files in every directory
        for noise in [
            format!("~$lock_{d}.xlsx"),
            format!("cad_{d}.dwl"),
            format!("cad_{d}.dwl2"),
            format!("tmp_{d}.tmp"),
            format!("drop_{d}.log"),
            ".DS_Store".to_string(),
            "Thumbs.db".to_string(),
        ] {
            guard.write_file(sub.join(noise), b"noise");
            expected_ignored += 1;
        }
    }

    // Two freshly written files that must be marked `deferred`
    let fresh_dir = root.join("proj_00");
    guard.write_file(fresh_dir.join("fresh_scan_1.pdf"), b"half");
    guard.write_file(fresh_dir.join("fresh_scan_2.xlsx"), b"half");

    // Over-threshold PDF? Test with --max-pdf-mb 1 and a 2MB dummy? Keep file count clean:
    let big_pdf_path = fresh_dir.join("huge_drawing.pdf");
    let big_f = File::create(&big_pdf_path).expect("big pdf");
    big_f.set_len(2 * 1024 * 1024).expect("set_len");
    let _ = big_f.set_modified(old_time);
    drop(big_f);
    guard.files.push(big_pdf_path);

    let start = Instant::now();
    let output = Command::new(BIN)
        .args([
            "scan",
            root.to_str().unwrap(),
            "--min-age-ms",
            "5000",
            "--threads",
            "4",
            "--max-pdf-mb",
            "1",
            "--exclude-glob",
            "*.log",
        ])
        .output()
        .expect("run tv-worker scan");
    let elapsed = start.elapsed();

    assert!(output.status.success(), "stderr: {}", String::from_utf8_lossy(&output.stderr));
    let stdout = String::from_utf8(output.stdout).expect("utf8 stdout");

    let mut files = 0usize;
    let mut deferred = 0usize;
    let mut dwg_meta = 0usize;
    let mut pdf_extractable = 0usize;
    let mut pdf_oversize_meta = 0usize;
    let mut zip_archive = 0usize;
    let mut xlsx_extractable = 0usize;
    let mut summary: Option<Value> = None;

    for line in stdout.lines() {
        let v: Value = serde_json::from_str(line).expect("valid jsonl line");
        match v["t"].as_str().unwrap() {
            "file" => {
                files += 1;
                let rel = v["rel"].as_str().unwrap();
                assert!(!rel.contains('\\'), "rel must use '/': {rel}");
                assert!(!rel.contains("~$"), "lock file leaked: {rel}");
                assert!(!rel.ends_with(".dwl") && !rel.ends_with(".dwl2"), "dwl leaked: {rel}");
                assert!(!rel.ends_with(".tmp") && !rel.ends_with(".log"), "tmp/log leaked: {rel}");
                assert!(!rel.contains("@eaDir") && !rel.contains("#recycle"), "ignored dir leaked: {rel}");
                assert!(!rel.contains("should_never_appear"), "pruned dir child leaked: {rel}");
                match (v["ext"].as_str().unwrap(), v["tier"].as_str().unwrap()) {
                    ("dwg", "meta_only") => dwg_meta += 1,
                    ("pdf", "extractable") => pdf_extractable += 1,
                    ("pdf", "meta_only") => pdf_oversize_meta += 1,
                    ("zip", "archive") => zip_archive += 1,
                    ("xlsx", "extractable") => xlsx_extractable += 1,
                    other => panic!("unexpected ext/tier {:?} for {rel}", other),
                }
            }
            "deferred" => {
                deferred += 1;
                let rel = v["rel"].as_str().unwrap();
                assert!(rel.contains("fresh_scan_"), "unexpected deferred: {rel}");
            }
            "warn" => panic!("unexpected warning: {v}"),
            "summary" => summary = Some(v),
            other => panic!("unexpected record type: {other}"),
        }
    }

    let s = summary.expect("summary record");
    assert_eq!(files, 50_001);
    assert_eq!(dwg_meta, expected_dwg);
    assert_eq!(pdf_extractable, expected_pdf);
    assert_eq!(pdf_oversize_meta, 1);
    assert_eq!(zip_archive, expected_zip);
    assert_eq!(xlsx_extractable, expected_xlsx);
    assert_eq!(deferred, 2);
    assert_eq!(s["files"].as_u64().unwrap(), 50_001);
    assert_eq!(s["deferred"].as_u64().unwrap(), 2);
    assert_eq!(s["ignored"].as_u64().unwrap(), expected_ignored as u64);
    assert_eq!(s["warnings"].as_u64().unwrap(), 0);
    println!(
        "[bench] scan 50,001 files + 2 deferred + {expected_ignored} ignored: wall={:.1}ms, worker_elapsed_ms={}",
        elapsed.as_secs_f64() * 1000.0,
        s["elapsed_ms"]
    );
}
