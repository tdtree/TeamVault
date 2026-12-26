# Rust `tv-worker` 文件引擎规格说明书

> 定位：TeamVault 专用的短命、无状态、极低内存文件处理 CLI，承载“高频增量扫盘 + 工程杂文件分流 + 超大 Excel/压缩包/乱码文本安全提取”。
> 仓库路径：`crates/tv-worker/`（独立 Cargo 项目，不污染根目录 Node 工作区）。

---

## 1. Crate 选型与编译优化（`crates/tv-worker/Cargo.toml`）

```toml
[package]
name = "tv-worker"
version = "0.1.0"
edition = "2021"

[dependencies]
clap = { version = "4", features = ["derive"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
jwalk = "0.8"           # 多线程极速目录遍历（对标 fd / Anything 核心）
globset = "0.4"         # 高速排除规则匹配
calamine = "0.26"       # 业界最快低内存 Excel (.xlsx/.xls/.xlsb/.ods) 解析器
zip = { version = "2", default-features = false, features = ["deflate"] }
sha2 = "0.10"           # 流式 SHA-256（兼容现有 parse_cache content_hash）
encoding_rs = "0.8"     # GBK / GB18030 / UTF-16LE / UTF-8 自动解码
chardetng = "0.1"       # 中文工程 CSV/TXT 编码嗅探
anyhow = "1"

[profile.release]
opt-level = 3
lto = "thin"
codegen-units = 1
panic = "abort"
strip = true

```

*目录结构（严格模块化，单文件 ≤ 300 行）：*

```text
crates/tv-worker/
├── Cargo.toml
└── src/
    ├── main.rs          # CLI 路由与统一退出码/JSON 错误包装
    ├── classify.rs      # 杂文件降噪规则 + 三级 Tier 分类器
    ├── cmd_scan.rs      # 高速多线程扫盘 + 防半写 + JSONL 输出
    ├── cmd_excel.rs     # excel-preview / excel-to-jsonl
    ├── cmd_archive.rs   # archive-list / archive-extract (防 zip 炸弹)
    ├── cmd_text.rs      # text-head (GBK/UTF-8 编码自动探测截断)
    └── cmd_hash.rs      # 流式 SHA-256

```

---

## 2. 工程杂文件降噪与三级分类规范（`classify.rs`）

针对建筑/结构/机电/财务日常高频丢进 NAS 的复杂文件，分类器在 Rust 侧统一裁决：

1. **内置硬忽略（`Ignore`，永不输出）**：
* 目录名：`@eaDir`、`#recycle`、`.Trash-*`、`.git`、`node_modules`、`__MACOSX`、`$RECYCLE.BIN`、`System Volume Information`。
* 文件名：`~$*`（Office 临时锁文件）、`*.tmp`、`*.temp`、`*.bak`、`*.part`、`*.crdownload`、`*.dwl`、`*.dwl2`（AutoCAD 锁文件）、`.DS_Store`、`Thumbs.db`、`desktop.ini`。


2. **文件写入稳定期检测（Anti-Half-Write）**：
* 若 `now_ms - mtime_ms < min_age_ms`（默认 `3000ms`），输出 `"t": "deferred"` 而非 `"file"`，防止 NAS SMB 大文件尚未拷完就被解析器打成损坏。


3. **三级 `tier` 分类规则**：
* `meta_only`（只建元数据与 FTS5 文件名索引，禁止全文解析）：
* 工程设计/图纸/BIM：`.dwg`, `.dxf`, `.rvt`, `.rfa`, `.skp`, `.3dm`, `.3ds`, `.max`, `.c4d`, `.ifc`, `.nwd`, `.nwc`, `.plt`, `.psd`, `.ai`, `.cdr`, `.indd`。
* 音视频与可执行：`.mp4`, `.mov`, `.avi`, `.mkv`, `.mp3`, `.wav`, `.exe`, `.msi`, `.dmg`, `.iso`。
* 超阈值文档：PDF > `--max-pdf-mb`（默认 20MB）、图片 > `--max-img-mb`（默认 16MB）、文本/Excel > `--max-doc-mb`（默认 32MB）。


* `archive`（仅列内部目录清单，按需单条解压）：
* `.zip`, `.rar`, `.7z`, `.tar`, `.gz`。


* `extractable`（可进入文本/表格/OCR 提取队列）：
* `.pdf`, `.xlsx`, `.xls`, `.xlsb`, `.ods`, `.csv`, `.docx`, `.doc`, `.pptx`, `.txt`, `.md`, `.json`, `.xml`, `.yaml`, `.yml`, `.jpg`, `.jpeg`, `.png`, `.webp`, `.tif`, `.tiff`, `.bmp`, `.ofd`。





---

## 3. CLI 子命令与 JSONL 协议契约

> 通用约束：所有正常数据写入 `stdout`（UTF-8，JSON 或 JSONL）；诊断日志只写 `stderr`；非 0 退出时在 `stderr` 输出一行标准错误 JSON `{"code":"...","message":"..."}`。

### 3.1 `tv-worker scan`（高速流式扫盘）

* **调用**：
```bash
tv-worker scan <ROOT_DIR> \
  --min-age-ms 3000 \
  --threads 2 \
  --max-pdf-mb 20 \
  --max-doc-mb 32 \
  --max-img-mb 16 \
  --exclude-glob "*.log"

```


* **实现要点**：
* 使用 `jwalk::WalkDir::new(root).parallelism(Serial 或 Rayoned(threads))`（NAS 机械盘建议默认 `--threads 2`，SSD 可设 `4`），`follow_links(false)` 防符号链接环死循环。
* `stdout` 使用 `BufWriter::with_capacity(64 * 1024, stdout.lock())` 逐行刷出，内存恒定 O(目录深度)。
* 遇到无权限子目录或损坏路径不中断进程，输出一条 `{"t":"warn",...}` 后继续扫剩余目录。


* **JSONL 输出格式**：
```json
{"t":"file","rel":"2026项目/施工图/A01总平.dwg","size":8421092,"mtime_ms":1735200123000,"ext":"dwg","tier":"meta_only"}
{"t":"file","rel":"2026项目/造价/工程量清单.xlsx","size":4129004,"mtime_ms":1735200200000,"ext":"xlsx","tier":"extractable"}
{"t":"deferred","rel":"2026项目/刚拖入的扫描件.pdf","size":1200040,"mtime_ms":1735200999000}
{"t":"warn","rel":"受限目录","code":"EACCES","msg":"permission denied"}
{"t":"summary","files":48210,"deferred":2,"ignored":315,"warnings":1,"elapsed_ms":842}

```



### 3.2 `tv-worker excel-preview`（按页切片预览，彻底根治 P0-6 / P2-7）

* **调用**：
```bash
tv-worker excel-preview <FILE_PATH> \
  --sheet "" \
  --offset 0 \
  --limit 200 \
  --max-cols 100 \
  --max-file-bytes 52428800

```


* **单行 JSON 输出**：
```json
{
  "sheets": [
    { "name": "合同总表", "rows": 1420, "cols": 14 },
    { "name": "发票明细", "rows": 3890, "cols": 10 }
  ],
  "active_sheet": "合同总表",
  "offset": 0,
  "limit": 200,
  "total_rows": 1420,
  "columns": ["项目名称", "合同金额", "签署时间"],
  "rows": [["某某商业综合体", "1280000", "2026-03-15"]]
}

```


* **实现要点**：使用 `calamine::open_workbook_auto`，仅解析目标 `--sheet`（未指定时默认第 1 个非空 sheet），其他 sheet 仅读维度摘要（不把全部 sheet 行序列化进 JSON）。

### 3.3 `tv-worker excel-to-jsonl`（多表合并与入库流式导出，替代 P1-16）

* **调用**：
```bash
tv-worker excel-to-jsonl <FILE_PATH> --sheet "Sheet1" --max-rows 50000

```


* **JSONL 输出**：首行为 `{"t":"meta","sheet":"Sheet1","total_rows":1420,"columns":[...]}`，后续每行 `{"t":"row","i":0,"v":["...","..."]}`，供 Node 边读边归并或切块，内存不随行数增长。

### 3.4 `tv-worker archive-list` 与 `tv-worker archive-extract`（抗 Zip 炸弹）

* **列目录**：`tv-worker archive-list <FILE_PATH> --max-entries 2000`
* 仅读取 ZIP 中央目录（不解压任何内容），毫秒级返回 JSON：`{"entries":[{"path":"a/b.pdf","size":102400,"compressed":81920,"is_dir":false}],"truncated":false}`；处理中文文件名乱码（优先 UTF-8 标志位，否则用 `encoding_rs::GB18030` 解码）。


* **单条安全解压**：
```bash
tv-worker archive-extract <FILE_PATH> \
  --entry "a/b.pdf" \
  --out "/tmp/tv-work/req-123.bin" \
  --max-bytes 8388608

```


* 校验路径穿越（拒绝含 `..` 或绝对路径）；边解压边计数，超过 `--max-bytes` 或压缩比异常（> 100:1 且超 4MB）立即中止并删除半成品临时文件，返回退出码 `4`。



### 3.5 `tv-worker text-head`（超大文本/CSV 安全预览，替代 P0-8）

* **调用**：`tv-worker text-head <FILE_PATH> --max-bytes 65536`
* **实现要点**：只读文件前 `max-bytes` 字节，用 `chardetng` + `encoding_rs` 自动识别 GB18030/UTF-8/UTF-16 并转码为合法 UTF-8（自动裁掉末尾被截断的半个多字节字符），输出：
```json
{"encoding":"gb18030","file_size":314572800,"truncated":true,"text":"序号,项目名称,金额\n1,..."}

```



### 3.6 `tv-worker hash`（流式 SHA-256）

* **调用**：`tv-worker hash <FILE_PATH>`
* **输出**：`{"sha256":"...","size":10485760}`（64KB 缓冲循环读取，内存恒定 < 2MB）。

---

## 4. 统一退出码规范

| 退出码 | 语义 | Node 侧处理策略 |
| --- | --- | --- |
| `0` | 成功 | 正常消费输出 |
| `2` | 参数错误 / 文件不存在 | 直接返回 400 / 404 |
| `3` | 文件超出硬体积上限 | 返回友好提示「文件过大，请下载查看」或标为 `meta_only` |
| `4` | 安全拦截（Zip 炸弹 / 路径穿越） | 拒绝预览并记审计日志 |
| `5` | 文件损坏 / 加密无法解析 | 标记 `failed_parse`，累计 2 次进入 `skipped_poison` 退避 |
| `1` / 其他 | 意外内部错误 | 记录 stderr 摘要，绝不崩溃主进程 |

---

## 5. 阶段二可选扩展：`tv-worker watch`（准实时增量监听）

当团队在特定高频目录（如「财务待入账」「设计部当日出图」）需要**文件拖入 5 秒内自动可搜**时，可追加 `notify` + `notify-debouncer-mini` 子命令：

* 仅针对 NAS 本地挂载且开启 `realtime_watch=1` 的空间启用（SMB/CIFS 网络挂载不触发宿主机 inotify 时自动退回定时轻量 `tv-worker scan`）。
* 5 秒防抖合并批量拖拽事件，仅向 Node 推送增量 `upsert`/`remove` JSONL，避免无意义全盘轮询。

---

## 6. Rust 原型基准测试验收（`cargo test --release`）

1. **扫盘压测**：临时生成 50,000 个混合目录文件（含 `~$` 锁文件、`.dwg`、`.pdf`），`tv-worker scan` 耗时 < 2s，峰值 RSS < 25MB，杂文件 100% 过滤。
2. **超大表压测**：生成 30MB / 100,000 行多 Sheet `.xlsx`，`excel-preview --limit 200` 耗时 < 600ms，峰值 RSS < 35MB。
3. **乱码与防御测试**：GB18030 编码的 100MB CSV 执行 `text-head` 耗时 < 20ms 且无乱码；构造 100MB 全零高压缩比 Zip 炸弹执行 `archive-extract --max-bytes 8388608`，必须在 50ms 内以退出码 `4` 安全退出且无残留文件。
