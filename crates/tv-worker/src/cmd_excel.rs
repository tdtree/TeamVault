use crate::{ensure_regular_file, is_broken_pipe, write_json_line, AppError, AppResult};
use calamine::{open_workbook, open_workbook_auto, Data, DataRef, Dimensions, Reader, Xlsx};
use clap::Args;
use serde::Serialize;
use std::fs::File;
use std::io::{self, BufReader, BufWriter, Write};
use std::path::{Path, PathBuf};

#[derive(Args)]
pub struct PreviewArgs {
    pub file: PathBuf,
    #[arg(long, default_value = "")]
    pub sheet: String,
    #[arg(long, default_value_t = 0)]
    pub offset: usize,
    #[arg(long, default_value_t = 200)]
    pub limit: usize,
    #[arg(long, default_value_t = 100)]
    pub max_cols: usize,
    #[arg(long, default_value_t = 52_428_800)]
    pub max_file_bytes: u64,
}

#[derive(Args)]
pub struct JsonlArgs {
    pub file: PathBuf,
    #[arg(long, default_value = "")]
    pub sheet: String,
    #[arg(long, default_value_t = 50_000)]
    pub max_rows: usize,
    #[arg(long, default_value_t = 512)]
    pub max_cols: usize,
    #[arg(long, default_value_t = 52_428_800)]
    pub max_file_bytes: u64,
}

#[derive(Serialize)]
struct SheetSummary { name: String, rows: usize, cols: usize }

#[derive(Serialize)]
struct PreviewOutput {
    sheets: Vec<SheetSummary>,
    active_sheet: String,
    offset: usize,
    limit: usize,
    total_rows: usize,
    columns: Vec<String>,
    rows: Vec<Vec<String>>,
}

#[derive(Serialize)]
struct JsonlMeta<'a> { t: &'static str, sheet: &'a str, total_rows: usize, columns: Vec<String> }

#[derive(Serialize)]
struct JsonlRow { t: &'static str, i: usize, v: Vec<String> }

fn is_xlsx_like(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| matches!(s.to_ascii_lowercase().as_str(), "xlsx" | "xlsm"))
        .unwrap_or(false)
}

fn map_err(err: impl std::fmt::Display) -> AppError {
    let msg = err.to_string();
    let lower = msg.to_ascii_lowercase();
    if lower.contains("password") || lower.contains("encrypt") {
        AppError::parse_error("ENCRYPTED", format!("encrypted workbook: {msg}"))
    } else {
        AppError::parse_error("CORRUPT_FILE", format!("failed to parse workbook: {msg}"))
    }
}

fn format_float(f: f64) -> String {
    if f.is_finite() && f.fract() == 0.0 && f.abs() < 1e15 { format!("{f:.0}") } else { f.to_string() }
}

fn format_dt(dt: &calamine::ExcelDateTime) -> String {
    if let Some(naive) = dt.as_datetime() {
        return if naive.time() == Default::default() { naive.date().to_string() } else { naive.to_string() };
    }
    format_float(dt.as_f64())
}

fn data_to_str(cell: &Data) -> String {
    match cell {
        Data::Empty => String::new(),
        Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Int(i) => i.to_string(),
        Data::Float(f) => format_float(*f),
        Data::Bool(b) => b.to_string(),
        Data::DateTime(dt) => format_dt(dt),
        Data::Error(e) => format!("#{e:?}"),
    }
}

fn ref_to_str(cell: &DataRef<'_>) -> String {
    match cell {
        DataRef::Empty => String::new(),
        DataRef::String(s) | DataRef::DateTimeIso(s) | DataRef::DurationIso(s) => s.clone(),
        DataRef::SharedString(s) => (*s).to_string(),
        DataRef::Int(i) => i.to_string(),
        DataRef::Float(f) => format_float(*f),
        DataRef::Bool(b) => b.to_string(),
        DataRef::DateTime(dt) => format_dt(dt),
        DataRef::Error(e) => format!("#{e:?}"),
    }
}

fn dims_to_size(dims: Dimensions) -> (usize, usize) {
    if dims.start == (0, 0) && dims.end == (0, 0) { (0, 0) }
    else { (dims.end.0.saturating_add(1) as usize, dims.end.1.saturating_add(1) as usize) }
}

fn pick_sheet(summaries: &[SheetSummary], requested: &str) -> AppResult<usize> {
    if summaries.is_empty() {
        return Err(AppError::parse_error("CORRUPT_FILE", "workbook contains no sheets"));
    }
    if !requested.is_empty() {
        return summaries
            .iter()
            .position(|s| s.name == requested)
            .ok_or_else(|| AppError::not_found(format!("sheet not found: {requested}")));
    }
    Ok(summaries.iter().position(|s| s.rows > 0 && s.cols > 0).unwrap_or(0))
}

fn xlsx_summaries(wb: &mut Xlsx<BufReader<File>>) -> AppResult<Vec<SheetSummary>> {
    let mut out = Vec::new();
    for name in wb.sheet_names() {
        let mut reader = wb.worksheet_cells_reader(&name).map_err(map_err)?;
        let (mut rows, mut cols) = dims_to_size(reader.dimensions());
        if rows == 0 && cols == 0 {
            if let Ok(Some(cell)) = reader.next_cell() {
                let (r, c) = cell.get_position();
                rows = r as usize + 1;
                cols = c as usize + 1;
            }
        }
        out.push(SheetSummary { name, rows, cols });
    }
    Ok(out)
}

fn auto_summaries(wb: &mut calamine::Sheets<BufReader<File>>) -> Vec<SheetSummary> {
    wb.sheet_names()
        .into_iter()
        .map(|name| {
            let (rows, cols) = wb.worksheet_range(&name).map(|r| r.get_size()).unwrap_or((0, 0));
            SheetSummary { name, rows, cols }
        })
        .collect()
}

fn stream_xlsx_rows<F>(
    wb: &mut Xlsx<BufReader<File>>,
    sheet: &str,
    stop_at_row: Option<usize>,
    max_cols: usize,
    mut on_row: F,
) -> AppResult<usize>
where
    F: FnMut(usize, Vec<String>) -> AppResult<bool>,
{
    let mut reader = wb.worksheet_cells_reader(sheet).map_err(map_err)?;
    let mut cur_r: Option<usize> = None;
    let mut cur_row = Vec::new();
    let mut max_seen = 0usize;
    while let Some(cell) = reader.next_cell().map_err(map_err)? {
        let (r, c) = cell.get_position();
        let (r_idx, c_idx) = (r as usize, c as usize);
        max_seen = max_seen.max(r_idx + 1);
        if stop_at_row.is_some_and(|limit_r| r_idx >= limit_r) { break; }
        if cur_r != Some(r_idx) {
            if let Some(prev_r) = cur_r {
                if !on_row(prev_r, std::mem::take(&mut cur_row))? { return Ok(max_seen); }
            }
            cur_r = Some(r_idx);
        }
        if c_idx < max_cols {
            if cur_row.len() < c_idx { cur_row.resize_with(c_idx, String::new); }
            let val = ref_to_str(cell.get_value());
            if cur_row.len() == c_idx { cur_row.push(val); } else { cur_row[c_idx] = val; }
        }
    }
    if let Some(prev_r) = cur_r { let _ = on_row(prev_r, cur_row)?; }
    Ok(max_seen)
}

fn preview_xlsx(args: &PreviewArgs) -> AppResult<PreviewOutput> {
    let mut wb: Xlsx<BufReader<File>> = open_workbook(&args.file).map_err(map_err)?;
    let summaries = xlsx_summaries(&mut wb)?;
    let idx = pick_sheet(&summaries, &args.sheet)?;
    let active_name = summaries[idx].name.clone();
    let dim_rows = summaries[idx].rows;
    let end_row = if args.limit == 0 { 1 } else { 1usize.saturating_add(args.offset).saturating_add(args.limit) };
    let mut columns = Vec::new();
    let mut rows = Vec::with_capacity(args.limit.min(dim_rows.max(16)));
    let max_seen = stream_xlsx_rows(&mut wb, &active_name, Some(end_row), args.max_cols, |r_idx, row| {
        if r_idx == 0 {
            columns = row;
        } else if r_idx > args.offset {
            let gap = r_idx - (args.offset + 1);
            while rows.len() < gap { rows.push(Vec::new()); }
            rows.push(row);
        }
        Ok(true)
    })?;
    Ok(PreviewOutput {
        sheets: summaries,
        active_sheet: active_name,
        offset: args.offset,
        limit: args.limit,
        total_rows: dim_rows.max(max_seen).saturating_sub(1),
        columns,
        rows,
    })
}

fn preview_auto(args: &PreviewArgs) -> AppResult<PreviewOutput> {
    let mut wb = open_workbook_auto(&args.file).map_err(map_err)?;
    let summaries = auto_summaries(&mut wb);
    let active_name = summaries[pick_sheet(&summaries, &args.sheet)?].name.clone();
    let range = wb.worksheet_range(&active_name).map_err(map_err)?;
    let total_rows = range.get_size().0.saturating_sub(1);
    let columns = range.rows().next().map(|r| r.iter().take(args.max_cols).map(data_to_str).collect()).unwrap_or_default();
    let rows = range.rows().skip(1 + args.offset).take(args.limit).map(|r| r.iter().take(args.max_cols).map(data_to_str).collect()).collect();
    Ok(PreviewOutput { sheets: summaries, active_sheet: active_name, offset: args.offset, limit: args.limit, total_rows, columns, rows })
}

fn flush_stdout(out: &mut impl Write) -> AppResult<()> {
    match out.flush() {
        Ok(()) => Ok(()),
        Err(e) if is_broken_pipe(&e) => Ok(()),
        Err(e) => Err(AppError::internal(format!("stdout flush failed: {e}"))),
    }
}

pub fn run_preview(args: PreviewArgs) -> AppResult<()> {
    let file_size = ensure_regular_file(&args.file)?;
    if file_size > args.max_file_bytes {
        return Err(AppError::too_large(format!("excel file exceeds limit: {file_size} > {}", args.max_file_bytes)));
    }
    let output = if is_xlsx_like(&args.file) { preview_xlsx(&args)? } else { preview_auto(&args)? };
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(64 * 1024, stdout.lock());
    let _ = write_json_line(&mut out, &output)?;
    flush_stdout(&mut out)
}

pub fn run_to_jsonl(args: JsonlArgs) -> AppResult<()> {
    let file_size = ensure_regular_file(&args.file)?;
    if file_size > args.max_file_bytes {
        return Err(AppError::too_large(format!("excel file exceeds limit: {file_size} > {}", args.max_file_bytes)));
    }
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(64 * 1024, stdout.lock());
    if is_xlsx_like(&args.file) {
        let mut wb: Xlsx<BufReader<File>> = open_workbook(&args.file).map_err(map_err)?;
        let summaries = xlsx_summaries(&mut wb)?;
        let idx = pick_sheet(&summaries, &args.sheet)?;
        let active_name = summaries[idx].name.clone();
        let total_rows = summaries[idx].rows.saturating_sub(1);
        let mut meta_sent = false;
        let stop_row = 1usize.saturating_add(args.max_rows);
        stream_xlsx_rows(&mut wb, &active_name, Some(stop_row), args.max_cols, |r_idx, row| {
            if r_idx == 0 {
                meta_sent = true;
                return write_json_line(&mut out, &JsonlMeta { t: "meta", sheet: &active_name, total_rows, columns: row });
            }
            if !meta_sent {
                meta_sent = true;
                if !write_json_line(&mut out, &JsonlMeta { t: "meta", sheet: &active_name, total_rows, columns: Vec::new() })? {
                    return Ok(false);
                }
            }
            write_json_line(&mut out, &JsonlRow { t: "row", i: r_idx - 1, v: row })
        })?;
        if !meta_sent {
            let _ = write_json_line(&mut out, &JsonlMeta { t: "meta", sheet: &active_name, total_rows, columns: Vec::new() })?;
        }
    } else {
        let mut wb = open_workbook_auto(&args.file).map_err(map_err)?;
        let summaries = auto_summaries(&mut wb);
        let active_name = summaries[pick_sheet(&summaries, &args.sheet)?].name.clone();
        let range = wb.worksheet_range(&active_name).map_err(map_err)?;
        let total_rows = range.get_size().0.saturating_sub(1);
        let mut iter = range.rows();
        let columns = iter.next().map(|r| r.iter().take(args.max_cols).map(data_to_str).collect()).unwrap_or_default();
        if write_json_line(&mut out, &JsonlMeta { t: "meta", sheet: &active_name, total_rows, columns })? {
            for (i, r) in iter.take(args.max_rows).enumerate() {
                if !write_json_line(&mut out, &JsonlRow { t: "row", i, v: r.iter().take(args.max_cols).map(data_to_str).collect() })? { break; }
            }
        }
    }
    flush_stdout(&mut out)
}
