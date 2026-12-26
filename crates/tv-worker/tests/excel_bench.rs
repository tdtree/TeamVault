use serde_json::Value;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::process::Command;
use std::time::{Instant, SystemTime};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

const BIN: &str = env!("CARGO_BIN_EXE_tv-worker");

fn build_large_xlsx(path: &Path, data_rows: usize) -> u64 {
    let file = File::create(path).expect("create xlsx");
    let mut zw = ZipWriter::new(BufWriter::with_capacity(256 * 1024, file));
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    zw.start_file("[Content_Types].xml", opts).unwrap();
    zw.write_all(
        br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
    ).unwrap();

    zw.start_file("_rels/.rels", opts).unwrap();
    zw.write_all(
        br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
    ).unwrap();

    zw.start_file("xl/workbook.xml", opts).unwrap();
    zw.write_all(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="合同总表" sheetId="1" r:id="rId1"/>
    <sheet name="发票明细" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"#.as_bytes(),
    ).unwrap();

    zw.start_file("xl/_rels/workbook.xml.rels", opts).unwrap();
    zw.write_all(
        br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"#,
    ).unwrap();

    // Sheet 1: 100,000 data rows + 1 header row, stored uncompressed so the .xlsx file is >= 30MB on disk.
    let stored_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    zw.start_file("xl/worksheets/sheet1.xml", stored_opts).unwrap();
    let total_xml_rows = data_rows + 1;
    let mut chunk = String::with_capacity(64 * 1024);
    chunk.push_str(&format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:F{total_xml_rows}"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>序号</t></is></c><c r="B1" t="inlineStr"><is><t>项目名称</t></is></c><c r="C1" t="inlineStr"><is><t>合同金额</t></is></c><c r="D1" t="inlineStr"><is><t>签署日期</t></is></c><c r="E1" t="inlineStr"><is><t>备注</t></is></c><c r="F1" t="inlineStr"><is><t>校验码</t></is></c></row>"#
    ));
    for i in 0..data_rows {
        let r = i + 2;
        let hash = (i as u64).wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        use std::fmt::Write as _;
        let _ = write!(
            chunk,
            r#"<row r="{r}"><c r="A{r}"><v>{i}</v></c><c r="B{r}" t="inlineStr"><is><t>商业综合体项目-{i:06}</t></is></c><c r="C{r}"><v>{}</v></c><c r="D{r}" t="inlineStr"><is><t>2026-03-15</t></is></c><c r="E{r}" t="inlineStr"><is><t>工程分期进度款节点-{hash:016x}</t></is></c><c r="F{r}" t="inlineStr"><is><t>{hash:016x}-{}</t></is></c></row>"#,
            100_000 + (i % 900_000),
            (hash >> 32) ^ (i as u64 * 2654435761)
        );
        if chunk.len() >= 48 * 1024 {
            zw.write_all(chunk.as_bytes()).unwrap();
            chunk.clear();
        }
    }
    chunk.push_str("</sheetData></worksheet>");
    zw.write_all(chunk.as_bytes()).unwrap();

    // Sheet 2: small secondary sheet (500 data rows)
    zw.start_file("xl/worksheets/sheet2.xml", opts).unwrap();
    zw.write_all(
        r#"<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:C501"/><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>发票号</t></is></c><c r="B1" t="inlineStr"><is><t>金额</t></is></c><c r="C1" t="inlineStr"><is><t>状态</t></is></c></row>"#.as_bytes(),
    ).unwrap();
    for i in 0..500usize {
        let r = i + 2;
        let line = format!(
            r#"<row r="{r}"><c r="A{r}" t="inlineStr"><is><t>INV-{i:05}</t></is></c><c r="B{r}"><v>{}</v></c><c r="C{r}" t="inlineStr"><is><t>有效</t></is></c></row>"#,
            1000 + i
        );
        zw.write_all(line.as_bytes()).unwrap();
    }
    zw.write_all(b"</sheetData></worksheet>").unwrap();

    zw.finish().unwrap().flush().unwrap();
    fs::metadata(path).unwrap().len()
}

#[test]
fn excel_preview_and_jsonl_on_100k_multisheet_xlsx() {
    let nanos = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
    let base = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    fs::create_dir_all(&base).expect("create target tmp");
    let xlsx_path = base.join(format!("tv_worker_big_{nanos}.xlsx"));
    let data_rows = 100_000usize;
    let file_size = build_large_xlsx(&xlsx_path, data_rows);
    assert!(file_size >= 30 * 1024 * 1024, "expected >=30MB xlsx, got {file_size}");

    let res = || {
        // 1) Preview first page (offset=0, limit=200)
        let t0 = Instant::now();
        let out = Command::new(BIN)
            .args(["excel-preview", xlsx_path.to_str().unwrap(), "--sheet", "合同总表", "--offset", "0", "--limit", "200"])
            .output()
            .expect("run excel-preview");
        let preview_ms = t0.elapsed().as_secs_f64() * 1000.0;
        assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
        let v: Value = serde_json::from_slice(&out.stdout).expect("valid preview json");
        assert_eq!(v["sheets"].as_array().unwrap().len(), 2);
        assert_eq!(v["sheets"][0]["name"], "合同总表");
        assert_eq!(v["sheets"][0]["rows"], 100_001);
        assert_eq!(v["sheets"][1]["name"], "发票明细");
        assert_eq!(v["sheets"][1]["rows"], 501);
        assert_eq!(v["total_rows"], 100_000);
        assert_eq!(v["columns"][1], "项目名称");
        let rows = v["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 200);
        assert_eq!(rows[0][0], "0");
        assert_eq!(rows[0][1], "商业综合体项目-000000");
        assert_eq!(rows[199][0], "199");

        // 2) Preview offset slice near start (offset=500, limit=50)
        let out2 = Command::new(BIN)
            .args(["excel-preview", xlsx_path.to_str().unwrap(), "--sheet", "合同总表", "--offset", "500", "--limit", "50"])
            .output()
            .expect("run excel-preview offset");
        assert!(out2.status.success());
        let v2: Value = serde_json::from_slice(&out2.stdout).unwrap();
        assert_eq!(v2["rows"].as_array().unwrap().len(), 50);
        assert_eq!(v2["rows"][0][0], "500");
        assert_eq!(v2["rows"][49][0], "549");

        // 3) Preview secondary sheet
        let out3 = Command::new(BIN)
            .args(["excel-preview", xlsx_path.to_str().unwrap(), "--sheet", "发票明细", "--offset", "10", "--limit", "5"])
            .output()
            .expect("run excel-preview sheet2");
        assert!(out3.status.success());
        let v3: Value = serde_json::from_slice(&out3.stdout).unwrap();
        assert_eq!(v3["rows"][0][0], "INV-00010");
        assert_eq!(v3["rows"].as_array().unwrap().len(), 5);

        // 4) Hard size limit -> exit code 3
        let out_big = Command::new(BIN)
            .args(["excel-preview", xlsx_path.to_str().unwrap(), "--max-file-bytes", "1024"])
            .output()
            .expect("run excel-preview oversize");
        assert_eq!(out_big.status.code(), Some(3));
        let err_json: Value = serde_json::from_slice(&out_big.stderr).expect("stderr json");
        assert_eq!(err_json["code"], "FILE_TOO_LARGE");

        // 5) excel-to-jsonl streaming export
        let t1 = Instant::now();
        let out_jl = Command::new(BIN)
            .args(["excel-to-jsonl", xlsx_path.to_str().unwrap(), "--sheet", "合同总表", "--max-rows", "5000"])
            .output()
            .expect("run excel-to-jsonl");
        let jsonl_ms = t1.elapsed().as_secs_f64() * 1000.0;
        assert!(out_jl.status.success(), "stderr: {}", String::from_utf8_lossy(&out_jl.stderr));
        let text = String::from_utf8(out_jl.stdout).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 5001); // 1 meta + 5000 rows
        let meta: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(meta["t"], "meta");
        assert_eq!(meta["total_rows"], 100_000);
        let last: Value = serde_json::from_str(lines[5000]).unwrap();
        assert_eq!(last["t"], "row");
        assert_eq!(last["i"], 4999);
        assert_eq!(last["v"][1], "商业综合体项目-004999");

        println!(
            "[bench] xlsx size={:.2}MB (100k rows, 2 sheets): preview(200)={preview_ms:.1}ms, to-jsonl(5k)={jsonl_ms:.1}ms",
            file_size as f64 / (1024.0 * 1024.0)
        );
    };

    let out = std::panic::catch_unwind(res);
    let _ = fs::remove_file(&xlsx_path);
    if let Err(e) = out { std::panic::resume_unwind(e); }
}
