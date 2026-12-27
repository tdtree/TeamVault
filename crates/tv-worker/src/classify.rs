use crate::{AppError, AppResult};
use globset::{Glob, GlobSet, GlobSetBuilder};
use std::path::Path;

const MIB: u64 = 1024 * 1024;

const IGNORED_DIRS: &[&str] = &[
    "@eadir",
    "#recycle",
    ".git",
    "node_modules",
    "__macosx",
    "$recycle.bin",
    "system volume information",
];

const IGNORED_FILES: &[&str] = &[".ds_store", "thumbs.db", "desktop.ini"];

const IGNORED_SUFFIXES: &[&str] = &[
    ".tmp",
    ".temp",
    ".bak",
    ".part",
    ".crdownload",
    ".dwl",
    ".dwl2",
];

#[derive(Debug)]
pub struct Classifier {
    min_age_ms: u64,
    max_pdf_bytes: u64,
    max_doc_bytes: u64,
    max_img_bytes: u64,
    excludes: GlobSet,
}

impl Classifier {
    pub fn new(
        min_age_ms: u64,
        max_pdf_mb: u64,
        max_doc_mb: u64,
        max_img_mb: u64,
        exclude_globs: &[String],
    ) -> AppResult<Self> {
        let mut builder = GlobSetBuilder::new();
        for pat in exclude_globs {
            let trimmed = pat.trim();
            if trimmed.is_empty() {
                continue;
            }
            let glob = Glob::new(trimmed)
                .map_err(|e| AppError::invalid_args(format!("invalid exclude glob '{trimmed}': {e}")))?;
            builder.add(glob);
        }
        let excludes = builder
            .build()
            .map_err(|e| AppError::invalid_args(format!("failed to compile exclude globs: {e}")))?;

        Ok(Self {
            min_age_ms,
            max_pdf_bytes: max_pdf_mb.saturating_mul(MIB),
            max_doc_bytes: max_doc_mb.saturating_mul(MIB),
            max_img_bytes: max_img_mb.saturating_mul(MIB),
            excludes,
        })
    }

    pub fn is_excluded_glob(&self, rel: &str) -> bool {
        !self.excludes.is_empty() && self.excludes.is_match(rel)
    }

    pub fn is_deferred(&self, now_ms: u64, mtime_ms: u64) -> bool {
        now_ms.saturating_sub(mtime_ms) < self.min_age_ms
    }

    pub fn classify_tier(&self, ext: &str, size: u64) -> &'static str {
        match ext {
            // Archives: list central directory only, extract single entry on demand
            "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" => "archive",

            // Engineering / CAD / BIM / Design / AV / Executables / Unsupported by Node parser: metadata only
            "dwg" | "dxf" | "rvt" | "rfa" | "skp" | "3dm" | "3ds" | "max" | "c4d" | "ifc"
            | "nwd" | "nwc" | "plt" | "psd" | "ai" | "cdr" | "indd" | "mp4" | "mov" | "avi"
            | "mkv" | "mp3" | "wav" | "exe" | "msi" | "dmg" | "iso" | "tif" | "tiff" | "bmp"
            | "xlsb" | "ofd" => "meta_only",

            // Raster images eligible for OCR only when Node policy enables image OCR (L3 + allow_image_ocr=1)
            "jpg" | "jpeg" | "png" | "webp" => {
                if size > self.max_img_bytes { "meta_only" } else { "image_candidate" }
            }

            // Extractable documents subject to size thresholds
            "pdf" => {
                if size > self.max_pdf_bytes { "meta_only" } else { "extractable" }
            }
            "xlsx" | "xls" | "ods" | "csv" | "tsv" | "docx" | "doc" | "pptx" | "ppt"
            | "rtf" | "odt" | "odp" | "txt" | "md" | "markdown" | "log" | "json" | "xml"
            | "yaml" | "yml" | "html" | "htm" | "css" | "js" | "ts" | "sql" | "ini"
            | "conf" | "toml" => {
                if size > self.max_doc_bytes { "meta_only" } else { "extractable" }
            }

            // Unknown binary/unclassified formats default to metadata only
            _ => "meta_only",
        }
    }
}

pub fn is_ignored_dir(name: &str) -> bool {
    if name.len() >= 7 && name.as_bytes()[..7].eq_ignore_ascii_case(b".trash-") {
        return true;
    }
    IGNORED_DIRS.iter().any(|d| name.eq_ignore_ascii_case(d))
}

pub fn is_ignored_file(name: &str) -> bool {
    if name.starts_with("~$") {
        return true;
    }
    if IGNORED_FILES.iter().any(|f| name.eq_ignore_ascii_case(f)) {
        return true;
    }
    let bytes = name.as_bytes();
    IGNORED_SUFFIXES.iter().any(|suffix| {
        let sb = suffix.as_bytes();
        bytes.len() >= sb.len() && bytes[bytes.len() - sb.len()..].eq_ignore_ascii_case(sb)
    })
}

pub fn extract_ext(file_name: &str) -> String {
    Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_tier_aligns_with_node_parser_limits() {
        let cls = Classifier::new(3000, 20, 20, 6, &[]).unwrap();
        let mib = 1024 * 1024;

        // Unsupported formats moved to meta_only
        for ext in ["tif", "tiff", "bmp", "xlsb", "ofd"] {
            assert_eq!(cls.classify_tier(ext, 1024), "meta_only", "ext={ext}");
        }

        // Raster images become image_candidate under 6MB, meta_only above 6MB
        for ext in ["jpg", "jpeg", "png", "webp"] {
            assert_eq!(cls.classify_tier(ext, 6 * mib), "image_candidate", "ext={ext}");
            assert_eq!(cls.classify_tier(ext, 6 * mib + 1), "meta_only", "ext={ext}");
        }

        // PDF & Office/doc unified at 20MB
        assert_eq!(cls.classify_tier("pdf", 20 * mib), "extractable");
        assert_eq!(cls.classify_tier("pdf", 20 * mib + 1), "meta_only");
        assert_eq!(cls.classify_tier("docx", 20 * mib), "extractable");
        assert_eq!(cls.classify_tier("docx", 20 * mib + 1), "meta_only");
        assert_eq!(cls.classify_tier("xlsx", 20 * mib), "extractable");
        assert_eq!(cls.classify_tier("xlsx", 20 * mib + 1), "meta_only");
    }
}
