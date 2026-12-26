# TeamVault 内存问题排查报告

> 目标运行环境：Node 22 + TypeScript ESM + better-sqlite3，容器堆红线 `--max-old-space-size=192`。
> 本报告汇总 7 个并行只读审计 agent 的静态发现，已去重、合并同根因条目，并按严重度排序。
> 说明：`--max-old-space-size` 只约束 V8 堆；Buffer / SQLite 原生内存（页缓存、`sqlite3_stmt`）/ socket 缓冲属于 off-heap，但仍计入容器 RSS，红线通常按 RSS 判定。

## 0. 结论速览

1. **全仓只有一个 SQLite 连接**（`src/index.ts:98`），无按请求 open/close、无连接池、无 FD 泄漏；SQLite 侧风险全部集中在「无界 `.all()` 全量读入」「动态 SQL 作 key 的语句缓存」「原生页缓存/语句内存」，而非连接泄漏。
2. **最可能直接打爆 192MB 堆的是三条「全量物化」链路**：检索 `hybrid-search.ts` 全空间 embedding 一次 `.all()`（并叠加按条数计量的 24 条向量缓存）、目录扫描 `scanner.ts` 整棵树累积进内存数组、以及 ZIP 整包解压（上限 128MB/256MB，本身已高于堆红线）。
3. **几乎所有峰值都源于「按条数/按条目上限，而非按字节上限」**：`LruCache`（24 条）、`chunkMemo`（32 条）、`readZipEntries`（128/256MB）、`parse_cache` 无 TTL —— 单位条目可以是「一整篇文档」或「整库向量」，因此条数上限形同虚设。
4. **多个入口存在「先整包读入、后校验上限」或「完全无上限」**：multipart import-batch（单文件 64MB / 总量 192MB）、文件预览 `readFile`、blob 导入 `readFile`、AI ingest 上传 buffer、NAS 引用 `readFileSync`。这些路径与 192MB 堆红线直接冲突。
5. **AI/HTTP 侧存在背压缺失与响应体无界**：`proxy-fetch.ts` 的 ReadableStream 无高水位、`llm-client.ts` 的 `res.text()` 无上限、SSE 断连不中止上游请求，导致慢消费/长响应下内存只增不减。
6. **SSR 与静态资源整体干净**（静态走 `pipeline` 流式、无 base64 内联、无定时器泄漏），仅有「冷启动并发重复渲染」与「dev 模式禁用缓存」两处瞬时峰值，以及约 2MB 级常驻。

## 1. 问题清单总表

| 编号 | 严重度 | 类别 | 位置(file:line) | 一句话问题 |
| --- | --- | --- | --- | --- |
| P0-1 | P0 | SQLite 层 | `src/kb/hybrid-search.ts:179-208` | 检索时把授权空间全部切片 embedding 一次性 `.all()` 进堆 |
| P0-2 | P0 | 缓存与队列 | `src/kb/hybrid-search.ts:112,168,204` | 向量缓存只按 24 条淘汰、key 含写入 epoch，可同时滞留 24 份全库向量 |
| P0-3 | P0 | 文件扫描与解析 | `src/ingest-fs/scanner.ts:646-680,901,1047` | 整棵目录树 + 整表 `indexed_files` + 全量 job 闭包同时驻留 |
| P0-4 | P0 | 文件扫描与解析 | `src/ingest-fs/parser.ts:497-520` | PDF 整文件读入且整篇/逐页两次全量解析，多份文本副本 |
| P0-5 | P0 | 缓存与队列 | `src/ingest-fs/parser.ts:221-240,267` | `chunkMemo` 32 条无字节上限、存 base64 向量、进程级永不释放 |
| P0-6 | P0 | 文件扫描与解析 | `src/perf/zip-util.ts:25,275` + `src/server/file-preview-ext.ts:263-271` | 整包解压并全量常驻，上限 128MB/256MB 高于堆红线 |
| P0-7 | P0 | HTTP 与上传下载 | `src/server/routes/spaces.ts:1745-1748` + `src/server/multipart.ts:132` | import-batch 把整个 multipart 请求体缓冲成 Buffer 再 `Buffer.concat` |
| P0-8 | P0 | HTTP 与上传下载 | `src/server/file-preview-ext.ts:700` | 预览任何文件都无上限 `readFile` 整文件进堆 |
| P0-9 | P0 | HTTP 与上传下载 | `src/server/routes/search.ts:796-802`（同类 848-1090，放大点 570-579） | `/api/search/fast` 全表拉入 JS 做过滤排序后再 slice |
| P0-10 | P0 | HTTP 与上传下载 | `src/server/routes/spaces.ts:1072-1086` | `/api/spaces/:id/tree` 根路径整表读入 `indexed_files` + `kb_documents` |
| P0-11 | P0 | 缓存与队列 | `src/ingest-fs/job-queue.ts:846` | `processBlobImport` 整包 `readFile`，blob 可达 64MB |
| P0-12 | P0 | 缓存与队列 | `src/ingest-fs/job-queue.ts:666-667` | PDF 页数兜底 `buffer.toString('latin1')` 整包字符串化 + 正则匹配数组 |
| P0-13 | P0 | 定时任务与备份 | `src/ops/cert-packager.ts:341,416`（另 129,182,300-316） | 证书包全量附件常驻 `entries[]` + 同步整包 zip |
| P0-14 | P0 | AI 与 Embedding | `src/ai/ingest.ts:622-704` + `src/ai/prompts.ts:63-77` | 上传文件无字节/字符上限，Buffer+markdown+prompt+JSON 四份并存 |
| P1-1 | P1 | SQLite 层 | `src/ingest-fs/parser.ts:179,269-271` | `parse_cache` 用 `SELECT *` 取全文+切片 JSON，写入再 `JSON.stringify` 峰值 |
| P1-2 | P1 | SQLite 层 | `src/server/routes/versions.ts:208-209`、`src/kb/db.ts:484`、`src/server/routes/spaces.ts:1546` | 整文档切片（含 embedding BLOB）全量读入并二次持有 |
| P1-3 | P1 | SQLite 层 | `src/kb/db.ts:118-130`（全仓 657 处 `.prepare(` 仅 kb 层 2 文件复用） | 热点 SQL 每请求重复 prepare，原生语句内存靠 GC finalizer 回收 |
| P1-4 | P1 | SQLite 层 | `src/server/routes/chat.ts:172-173`、`src/server/routes/ledger.ts:499-500,683-684`、`src/kb/db.ts:465` | 无 LIMIT 全量 `.all()`，响应随表行数线性增长 |
| P1-5 | P1 | 缓存与队列 | `src/ingest-fs/job-queue.ts:713-752`（调用 990） | blob_import 把旧文档全部向量读入并 `Buffer.from` 二次拷贝 |
| P1-6 | P1 | 文件扫描与解析 | `src/kb/chunker.ts:207-337` + `src/ingest-fs/parser.ts:352-359` | 整文件读入 + content/context_text/segmented_text 多份副本 |
| P1-7 | P1 | 文件扫描与解析 | `src/ingest-fs/parser.ts:417-426` | 图片先整包 `readFile` 后校验上限，再 `toString('base64')` |
| P1-8 | P1 | 文件扫描与解析 | `src/perf/zip-util.ts:75,97,135`（调用 `src/ops/cert-packager.ts:129,182,416`） | 打包方向全内存 + 同步 `deflateRawSync` + `Buffer.concat` 再拷一份 |
| P1-9 | P1 | AI 与 Embedding | `src/ai/proxy-fetch.ts:55-61` | ReadableStream 无背压/高水位，慢消费时响应体在内存累积 |
| P1-10 | P1 | AI 与 Embedding | `src/ai/llm-client.ts:776-800`（同类 508-516、`model-config.ts:1208-1228`） | 无上限 `res.text()` + `JSON.parse`，字符串与对象树同时驻留 |
| P1-11 | P1 | AI 与 Embedding | `src/ai/llm-client.ts:863-891`（重复实现 1405-1480） | reader 未 `cancel()`，SSE 行缓冲与 `full` 累积无上限 |
| P1-12 | P1 | AI 与 Embedding | `src/ai/ingest.ts:450,515` + `src/ai/prompts.ts:98` | `raw_inputs` 随补充轮次线性增长并整段进 prompt |
| P1-13 | P1 | AI 与 Embedding | `src/ai/llm-client.ts:1299-1319,1512-1530` | 图片 base64 多份拷贝，重试/回退时重复 `JSON.stringify` |
| P1-14 | P1 | HTTP 与上传下载 | `src/server/routes/chat.ts:113-120,250-280` | SSE 忽略 `res.write` 返回值无背压，断连只置标志不中止上游 |
| P1-15 | P1 | HTTP 与上传下载 | `src/server/routes/spaces.ts:1286-1315`（`src/kb/db.ts:466-470`） | `listDocuments` 全量查询后在 JS 侧 `slice` 分页 |
| P1-16 | P1 | 缓存与队列 | `src/ledger/workspace-outputs.ts:195,230,255` + `src/server/routes/outputs.ts:180-183` | 源表 `readFileSync` 无大小上限，多源合并时全表常驻 `tables[]` |
| P1-17 | P1 | 定时任务与备份 | `src/ops/backup.ts:246-253` | 备份定时器无 `running` 守卫，大库可重入并发两份备份 |
| P1-18 | P1 | 定时任务与备份 | `src/ops/cert-packager.ts:245,256,259` | 水印图片 base64 拼两遍再转 Buffer 进入 `entries[]` |
| P1-19 | P1 | SSR 与静态资源 | `src/server/http.ts:259-268` | SSR 冷启动无 in-flight 去重，并发请求各自渲染 + `gzipSync` |
| P1-20 | P1 | SSR 与静态资源 | `src/server/http.ts:260,265` | `NODE_ENV=development` 下缓存被完全禁用，每请求重拼 587KB |
| P2-1 | P2 | SQLite 层 | `src/perf/sqlite-pragmas.ts:8-14` | `cache_size`/WAL `journal_size_limit`/`optimize` 未收口 |
| P2-2 | P2 | SQLite 层 | `src/kb/db.ts:110-124` | 语句缓存 key 为动态 SQL（IN 列表变化），`map.clear()` 不 finalize |
| P2-3 | P2 | 缓存与队列 | `src/kb/hybrid-search.ts:252-266` | 每次检索分配全库 scored 对象并全排序 |
| P2-4 | P2 | AI 与 Embedding | `src/ai/chat-router.ts:1656-1662` | SSE `events` 数组全量保留 delta 文本 |
| P2-5 | P2 | AI 与 Embedding | `src/ai/chat-router.ts:1590-1617` | 逐条查 embedding 并做 base64 往返三次拷贝 |
| P2-6 | P2 | HTTP 与上传下载 | `src/server/http.ts:516-521,608` | 压缩包内条目 20MB 整包解压后 `res.end` |
| P2-7 | P2 | HTTP 与上传下载 | `src/server/file-preview-ext.ts:711-728` | 预览响应把每个 sheet 的全部行内联进 JSON |
| P2-8 | P2 | SSR 与静态资源 | `src/server/http.ts:257,266` | 常驻 raw+gzip 双份 Buffer（约 800KB） |
| P2-9 | P2 | SSR 与静态资源 | `src/ui/index.ts:116-117` | 每次渲染对 587KB 字符串做 `split/join` 全量拷贝 |
| P2-10 | P2 | SSR 与静态资源 | `src/server/pdf-preview.ts:11-30` | PDF 页 PNG 缓存 40 页 / 16MB，压缩可用 RSS |

## 2. 逐条详情

### P0-1 检索时全空间 embedding 一次性 `.all()` 进堆
- **位置**：`src/kb/hybrid-search.ts:179-208`
- **证据**：
  ```ts
  // 185
  const rows = cachedStatement(db, sql).all(...spaceIds, ...dept.params)   // 无 LIMIT
  // 195-203
  const raw = blobToFloat32(row.embedding, ...); vectors.push({ ..., vec: toFloat32Normalized(raw) })
  ```
- **为什么会涨**：每次带 `queryVector` 的检索都把授权空间内**全部**切片的 embedding BLOB 一次性物化进堆。1024 维 = 4KB/切片，2 万切片 ≈ 80MB 原始 Buffer + 再一份 Float32Array ≈ 80MB；192MB 堆下 1~2 次查询即 OOM，且随数据量线性上涨。
- **修复方向**：把 `loadSpaceVectors` 改为游标分页扫描（`WHERE c.id > ? ORDER BY c.id LIMIT 500` 循环，复用 `src/kb/reindex.ts:128` 的 selectBatch 写法），边读边算相似度并只保留 top-K（`vectorRecall` 改流式 reduce），避免 `rows` 与 `vectors` 同时驻留。
- **验收方式**：在 2 万切片数据集上调用带 `queryVector` 的检索接口，观察 `/proc/<pid>/status` 的 `VmRSS` 与 heap snapshot 峰值；修复后单次请求堆峰值应低于数十 MB 且不随切片总数线性增长。

### P0-2 向量缓存只按条数淘汰、key 含写入 epoch
- **位置**：`src/kb/hybrid-search.ts:112,168,204`；`src/perf/lru-cache.ts:39-46`
- **证据**：
  ```ts
  const vectorCache = new LruCache<string, CachedVector[]>(24, VECTOR_CACHE_TTL_MS)   // 24 条
  const cacheKey = `${version}:${includeHistorical ? 1 : 0}:${spaceIds.join(',')}:${dept.key}`
  ```
- **为什么会涨**：`LruCache` 只判断 `map.size > maxEntries`，不按字节；而每个 value 是「整个空间的全量向量集」。入库/重建索引期间每次写入都 `bumpKbVectorEpoch`（`src/kb/db.ts:96`）使 `version` 自增，于是 24 条旧纪元副本同时滞留（2 万切片时 24 × 80MB 量级）；TTL 是滑动过期，持续检索下永不淘汰。
- **修复方向**：给 `LruCache` 增加 `maxBytes` 构造参数并按 value 估算字节淘汰；或让 `vectorCache` 在 `version` 前缀变化时 `clear()` 旧条目；条目粒度从「整个 spaceIds 列表」拆成「按 space_id 单空间 + 定长预算」；也可改为写入时显式 `vectorCache.delete(space_id)` 而非用 epoch 作 key。
- **验收方式**：连续触发入库 + 检索 20 次，检查 heap snapshot 中 `CachedVector` 实例数与驻留字节是否稳定在设定预算内，不随写入次数增长。

### P0-3 目录扫描整棵树 + 整表累积进内存
- **位置**：`src/ingest-fs/scanner.ts:646,660-665,680,901,1047`
- **证据**：
  ```ts
  const items: ScanItem[] = []                              // 646
  await collectItems(rootReal, rootReal, '', rules, items, counters)   // 648
  db.prepare('SELECT id, rel_path, mtime_ms, file_size FROM indexed_files WHERE space_id = ?').all(spaceId)   // 660-662
  const jobs: ScanJob[] = []                                // 680
  ```
- **为什么会涨**：单次扫描常驻 ≈ 文件数 ×（`ScanItem` + `existingRow` + Map 条目 + `seenPaths` 字符串 + `ScanJob` 闭包），约 5 份全树元数据。NAS 上 10 万~50 万文件的共享目录单次扫描即 100MB~500MB，直接 OOM。`items` 到扫描结束前不释放；`onlyRelPath` 单文件重解析也先全量 `collectItems`（648 行前无短路）。
- **修复方向**：(a) `collectItems` 改为 async generator，逐条产出逐条入队；(b) `existingByPath` 改为分批 `SELECT ... WHERE space_id=? AND rel_path > ? LIMIT 1000` 游标比对，或按需单条查；(c) `jobs` 改为有界队列，在 pump 中按 `limits.ocrConcurrency` 逐个构造 job，只保留 inFlight Map；(d) `onlyRelPath` 分支先判定目标路径，直接 `statSync` 单文件，跳过整树遍历。
- **验收方式**：对 10 万文件的目录树执行一次扫描，记录扫描前/中/后 `VmRSS` 与 heap snapshot 中 `ScanItem` 存活数；修复后应只与在途并发数相关，不随目录文件数线性增长。

### P0-4 PDF 整文件读入 + 两次全量解析
- **位置**：`src/ingest-fs/parser.ts:497,502,514`
- **证据**：
  ```ts
  const buffer = await readSourceBuffer(source)          // 497，file 源直接 readFile
  const result = processPdf(buffer)                      // 502
  const pageResult = extractPagesMarkdown(buffer)        // 514
  ```
- **为什么会涨**：单个 PDF 峰值 ≈ 原始 Buffer（扫描上限 50MB，见 `scanner.ts:168` `DEFAULT_MAX_SCAN_FILE_BYTES`）+ 整篇 markdown 字符串 + 逐页 markdown 数组 ≈ 3~4 倍文本体积，且两次解析都在主进程堆内；`ocr_concurrency` 默认 3 时 3 份同时驻留。
- **修复方向**：(a) 二选一：用 `extractPagesMarkdown(buffer)` 的逐页结果拼装整篇 markdown（`assemblePdfMarkdownWithOcr` 已有该分支），删掉 502 行的 `processPdf`；(b) 解析移到 `worker_threads`/`child_process`（独立 `--max-old-space-size` 配额），主进程只接收 markdown；(c) 对 PDF 单独设更低硬上限（如 `TV_MAX_PDF_SCAN_MB` 默认 20），超限按元数据入库。
- **验收方式**：用 30MB 文字型 PDF 走一次解析，观察 `VmRSS` 峰值与是否 OOM；修复后单次解析堆峰值应显著下降（目标 < 60MB）。

### P0-5 `chunkMemo` 无字节上限、存 base64 向量、进程级不释放
- **位置**：`src/ingest-fs/parser.ts:221-240,267`（写入点 `727`）
- **证据**：
  ```ts
  const CHUNK_MEMO_LIMIT = 32; const chunkMemo = new Map<string, CachedChunk[]>()   // 221-222
  if (chunkMemo.size > CHUNK_MEMO_LIMIT) { ... chunkMemo.delete(oldest) }           // 235-238
  chunks[i].embedding = float32ToBase64(normalized)                                  // 727
  ```
- **为什么会涨**：淘汰只看条数（32 个文件），每条是「该文件全部切片对象 + 每切片 5.5KB base64 向量（1024 维）」，且每个 chunk 的 `content`/`context_text`/`segmented_text` 是同一段文本的 3 份拷贝。一个大 PDF（2000 切片 ≈ 11MB/条）即可把 32 条推到数百 MB；模块级全局变量，进程存活期不释放，FIFO 无 TTL，key 含 `embedModel`（换模型后新旧两套并存）。`hydrateCachedChunks`（246-254）还会整表 map 复制一份。
- **修复方向**：改为带字节预算 + TTL 的 `LruCache`（复用扩展后的 `maxBytes`），预算 8MB 量级；`rememberChunks` 只保留 `chunk_index → embedding` 的最小数组（不 spread 整对象、不保留三个文本字段）；或直接删掉 `chunkMemo`，命中路径改为从 `kb_chunks.embedding` 读向量。
- **验收方式**：连续解析 5 个 2000 切片的大文档，检查 heap snapshot 中 `chunkMemo` 相关字符串/对象总字节；修复后应受字节预算封顶。

### P0-6 整包解压并全量常驻，上限高于堆红线
- **位置**：`src/perf/zip-util.ts:25,161,275`；调用 `src/server/file-preview-ext.ts:263-271,749-750`
- **证据**：
  ```ts
  const DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024                                  // 25
  results.push({ name: safeName, data: Buffer.concat(chunks, entryBytes), method })  // 275
  readZipEntries(buffer, { maxEntries: 10000, maxEntryBytes: 64*1024*1024, maxTotalBytes: 256*1024*1024 })  // file-preview-ext.ts:263
  ```
- **为什么会涨**：`readZipEntries` 把所有条目 inflate 到 Buffer 并累进 `results`（每条目 `Buffer.concat` 一份完整副本），上限 128MB/256MB 与 `--max-old-space-size=192` 同级；调用方在此之前还 `readFile` 了整份压缩包（`file-preview-ext.ts:700`），xlsx/ofd 预览再构造全量 sheet 行对象 —— 单次请求即可打满堆。
- **修复方向**：`DEFAULT_MAX_TOTAL_BYTES` 降到 32MB 以内（预览路径 ≤ 16MB，`maxEntryBytes` ≤ 8MB）；新增按需流式 API（如 `readZipEntriesStream(buffer, filter, onEntry)`）只在内存保留当前条目；`parseXlsxSheets`/`extractOfdText` 按需 inflate `sharedStrings.xml`/`workbook.xml`/各 sheet 并逐 sheet 处理后释放（用完 `byName.delete`），只保留前 200 行。
- **验收方式**：构造一个解压后 100MB 的 xlsx 走预览接口，观察 `VmRSS` 与是否 OOM；修复后应返回"文件过大"或峰值受 16MB 约束。

### P0-7 import-batch 把整个 multipart 请求体缓冲进内存
- **位置**：`src/server/routes/spaces.ts:1745-1748,1822`；`src/server/multipart.ts:132`
- **证据**：
  ```ts
  const parsed = await parseMultipart(ctx.req, { maxFileBytes: 64*1024*1024, maxTotalBytes: 192*1024*1024 })   // 1745-1748
  const data = current.chunks.length === 1 ? current.chunks[0] : Buffer.concat(current.chunks, current.size)   // multipart.ts:132
  saveBlobStream(Readable.from([upload.buffer]), ...)                                                          // 1822
  ```
- **为什么会涨**：`/api/kb/import-batch` 把整个 multipart 请求体（最多 192MB，单文件 64MB）在内存拼成 `Buffer[]`，每个分片 `Buffer.concat` 复制一份（峰值 ≈ 2×），192MB 堆下单次请求即可 OOM。
- **修复方向**：`parseMultipart` 增加流式落盘版本（每个 file part 直接 pipe 到 tmp 文件，只回传 `{path,size}`），import-batch 用 `createReadStream(tmpPath)` 喂 `saveBlobStream` 后 `unlink`；`maxTotalBytes` 降到 ≤16MB 或改为逐文件串行读取；禁止在 finalizePart 中 `Buffer.concat`。
- **验收方式**：上传一个 60MB 文件到 import-batch，观察 `VmRSS` 峰值；修复后堆峰值应与单文件大小无关（流式落盘）。

### P0-8 文件预览无上限 `readFile` 整文件
- **位置**：`src/server/file-preview-ext.ts:700`（调用 742/749/763/774/794/813）
- **证据**：
  ```ts
  if (source.physicalPath) return await readFile(source.physicalPath)   // 700
  ```
- **为什么会涨**：预览任何 blob/output/nas 文件的 csv/xlsx/xls/txt/json/office/ofd 都走这里，无大小上限、无并发限流；NAS 上 300MB 的 csv/xlsx/docx 直接击穿 192MB 红线。
- **修复方向**：`readPreviewSourceBuffer` 增加 `maxBytes`（如 32MB），`readFile` 前用 `stat` 校验，超限返回 `{kind:'binary', note:'文件过大，请下载查看'}`；csv/txt 改 `createReadStream` 逐块解码只取前 `MAX_TEXT_CHARS` 字节；office/xlsx 必须解压的场景改流式或走 worker。
- **验收方式**：预览一个 300MB 的 NAS csv 文件，应快速返回"文件过大"且 `VmRSS` 不飙升。

### P0-9 `/api/search/fast` 全表拉入 JS 过滤
- **位置**：`src/server/routes/search.ts:796-802`（同类 848-851、928-932、998-1002、1043-1046、1087-1090；放大点 570-579）
- **证据**：
  ```ts
  db.prepare(`SELECT id, space_id, rel_path, ... FROM indexed_files WHERE space_id IN (${placeholders})`).all(...allowedSpaceIds)  // 796-802
  // 570-579 makeFastItem 为每条记录生成 8 份小写字符串并 join 成 _haystack
  ```
- **为什么会涨**：每次请求把用户可见的所有业务表整表拉进 JS 数组并做全量 fastPrecheck + 排序，最后才 `slice(0, limit)`（1209-1221）；峰值与库中文件数线性相关，10 万级 `indexed_files` 即数百 MB，并发即 OOM。
- **修复方向**：下推到 SQL（按 `extFilters`/`deptFilters`/`token` 生成 WHERE + LIMIT），或走已在 `fastIndexMeta` 建好的 `fast_files_fts`（`search.ts:521-540`）FTS5 MATCH 分页查询；`collectFastItems` 不再构建 `_haystack`，仅对命中的 ≤200 条评分。
- **验收方式**：在 10 万行 `indexed_files` 下并发 5 次 `/api/search/fast`，观察 `VmRSS`；修复后单请求堆占用应与 `limit` 相关而非表行数。

### P0-10 `/api/spaces/:id/tree` 根路径整表读入
- **位置**：`src/server/routes/spaces.ts:1072-1086,1206`
- **证据**：
  ```ts
  ctx.db.prepare(`SELECT * FROM indexed_files WHERE space_id = ? ORDER BY rel_path ASC`).all(id)   // 1072-1086
  ctx.db.prepare(`SELECT id, indexed_file_id, source_path, ... FROM kb_documents WHERE space_id = ?`).all(id)
  ```
- **为什么会涨**：根路径（无 `path` 参数）把该空间全部 `indexed_files`（`SELECT *` 含 `content_hash`/`error_msg`）与全部 `kb_documents` 一次读入并拼成响应对象（1206 行 `items: [...dirs, ...files]`），`sendJson` 再整体 `JSON.stringify` 翻倍；十万级 NAS 目录直接 OOM。
- **修复方向**：根路径只查一级子目录（SQL 用 `SELECT DISTINCT` 前缀聚合或 `WHERE rel_path LIKE 'x%' AND instr(substr(rel_path, ?), '/') = 0`）并加 `LIMIT ? OFFSET ?` 分页；`SELECT *` 收敛为实际返回列；`kb_documents` 改为按 `indexed_file_id IN (...)` 批量查（一次 500 个）。
- **验收方式**：在含 10 万文件的 space 上调 `/api/spaces/:id/tree` 根路径，观察响应体大小与 `VmRSS`；修复后应受分页 `limit` 约束。

### P0-11 `processBlobImport` 整包 `readFile`（最大 64MB）
- **位置**：`src/ingest-fs/job-queue.ts:846,890`（`resetStuckRunningJobs` 注释 494 已承认"内存不足"崩溃）
- **证据**：
  ```ts
  const blobPath = resolveBlobPath(opts.dataDir, hash); buffer = await readFile(blobPath)   // 846
  const parsed = await parseBufferToMarkdown(buffer, parseOpts)                             // 890
  ```
- **为什么会涨**：上传/下载落盘 blob 最大 64MB（`src/server/routes/spaces.ts:1823` `maxBytes: 64*1024*1024`），`readFile` 整包读入后 buffer 在整个 `processBlobImport` 期间（含 `resolveOcrHold` → `classifyPdf`、解析、embedding 补齐）一直存活；叠加解析器内部 2~3 份副本，单任务峰值 150MB+。
- **修复方向**：按扩展名分流：PDF/Office/图片走 `parseFileToMarkdown(blobPath, ...)`（内部 `sha256File` 已流式，见 `src/perf/stream-blob.ts:41-48`），仅在需要嗅探 `%PDF-` 时用 `fs.open` + `read(0,5)` 读前 5 字节；把整包 `readFile` 限制在纯文本分支；解析前先 `statSync` 做硬阈值（如 >16MB 走 `ocr_held` 并写 `error_msg`）。
- **验收方式**：导入一个 60MB PDF blob，观察 `VmRSS` 峰值与 job 状态；修复后应流式解析或明确拒绝。

### P0-12 PDF 页数兜底 `buffer.toString('latin1')` 整包字符串化
- **位置**：`src/ingest-fs/job-queue.ts:666-667`（调用 658；`inspectPdfBuffer` 在 855 行 `resolveOcrHold` 对每个 PDF 必经）
- **证据**：
  ```ts
  const text = buffer.toString('latin1')           // 666
  const pages = text.match(/\/Type\s*\/Page\b/g)   // 667
  ```
- **为什么会涨**：`latin1` 解码成 JS 字符串按 UTF-16 计 2 字节/字符，等于再翻一倍（64MB PDF → 128MB 字符串），叠加正则匹配数组；这一步只是兜底统计页数，却在上限 64MB 的输入上制造超过堆红线的单次峰值。
- **修复方向**：删掉 `classifyPdf` 失败后的整包 `toString('latin1')` 兜底，改在 Buffer 上直接扫描字节（`buffer.indexOf(Buffer.from('/Type /Page'))` 循环计数）或直接返回 `{pageCount: 0, needOcr: 0}` 让任务继续；`resolveOcrHold` 传 `fs.statSync(blobPath).size` 做前置大小判断（>8MB 直接判定 hold）。
- **验收方式**：对一个 60MB 的无文本 PDF 走 `resolveOcrHold`，观察 `VmRSS`；修复后不应出现等长大字符串分配。

### P0-13 证书包全量附件常驻 + 同步整包 zip
- **位置**：`src/ops/cert-packager.ts:341,416`（另 129,182,300-316）
- **证据**：
  ```ts
  entries.push({ name: entryName, data: resolved.data, method: 'deflate' })   // 341
  const buffer = createZipBuffer(entries)                                     // 416
  ```
- **为什么会涨**：所有附件原 Buffer（`readFile` 整文件，129/182 行）同时驻留 `entries[]`，`createZipBuffer`（`zip-util.ts:75` 同步 `deflateRawSync`、`:135` `Buffer.concat`）又同时持有全部压缩块并 concat 出完整 zip，峰值约 3~4 倍附件总字节；`selectAll` 分支（300-316）打包全表时可达数百 MB；结果 buffer 还被 `res.end(buffer)`（`routes/certs.ts:397`）原样写出。
- **修复方向**：`packCertsZip` 改为流式：逐条 `readFile` → 立即 deflate 写入 `createWriteStream` 后释放该条 Buffer，`entries[]` 只留 `{name,size,crc,offset}` 元数据；先累加 `totalBytes`，超过阈值（如 64MB）返回 413。
- **验收方式**：打包含大附件的"全部证照"，观察 `VmRSS` 峰值；修复后峰值应与单附件大小相关而非总附件量。

### P0-14 AI ingest 上传文件无上限入 prompt
- **位置**：`src/ai/ingest.ts:622-704`（配合 `src/ai/prompts.ts:63-77`）
- **证据**：
  ```ts
  const buffer = input.buffer                        // 630
  parsed = await parseBufferToMarkdown(buffer, parseOptions)   // 677
  text: parsed.markdown                              // 695-703
  lines.push(String(input.text ?? '').trim())        // prompts.ts:71
  ```
- **为什么会涨**：上传文件没有任何字节/字符上限，同一时刻内存里同时持有 原始 Buffer + 完整 markdown 字符串 + `buildExtractionMessages` 拼出的 prompt + `JSON.stringify(body)` 字符串（4 份拷贝），单次请求峰值随文件大小线性放大，一个大 PDF 即可 OOM。
- **修复方向**：`ingestFileBuffer` 入口按 `input.buffer.length` 设硬上限（如 >20MB 直接跳过并返回 reason）；`extractLedgerFromText`/`buildExtractionMessages` 对 text 截断（如 `text.slice(0, 80_000)` 并标注已截断）；解析完成后显式释放 `parsed.markdown` 引用再调用 LLM。
- **验收方式**：上传一个 30MB PDF 到 AI 提取接口，观察 `VmRSS`；修复后应被上限拒绝或截断处理。

### P1-1 `parse_cache` 整包读取 + `JSON.stringify` 峰值
- **位置**：`src/ingest-fs/parser.ts:179,190,269-271`
- **证据**：
  ```ts
  const row = db.prepare(`SELECT * FROM parse_cache WHERE content_hash = ?`).get(contentHash)   // 179
  parseCachedChunks(row.chunks_json)                                                           // 190
  ```
- **为什么会涨**：`SELECT *` 一次取出 `parsed_md`（整篇 markdown）+ `chunks_json`（切片全文，其中 content/context_text/segmented_text 是同一段文本 3 份拷贝，见 257-262）；`parseCachedChunks` 再 `JSON.parse` 出一份数组，堆内同时持有 3~4 份文本；写入点 269-271 的 `JSON.stringify(persistedChunks)` 再生成一份完整 JSON 字符串。`parse_cache` 无 TTL/无上限，历史行持续累积。
- **修复方向**：`readCacheRow` 拆列查询（先取 `content_hash, ocr_pages, embed_model, updated_at` 判定，命中后再按需取 `parsed_md`）；`parseCachedChunks` 后立刻丢弃 `chunks_json` 字符串；写入改为按切片分批 INSERT，只存 `content`（去掉 context_text/segmented_text 冗余，命中时用 `chunkMarkdown` 重新派生）；增加定期清理（保留最近 5000 行 / 删除过期行）。
- **验收方式**：缓存命中一个大文档，对比修复前后 heap snapshot 中该请求的字符串总字节。

### P1-2 整文档切片（含 embedding BLOB）全量读入并二次持有
- **位置**：`src/server/routes/versions.ts:208-209`；同型 `src/kb/db.ts:484`、`src/server/routes/spaces.ts:1546`
- **证据**：
  ```ts
  const chunks = ctx.db.prepare(`SELECT * FROM kb_chunks WHERE doc_id = ? ORDER BY chunk_index ASC, id ASC`).all(old.id)   // versions.ts:208-209
  ```
- **为什么会涨**：版本派生/文档详情每请求把整文档所有切片（`content` + `context_text` + `segmented_text` 三份文本 + 4KB embedding）读进堆，`versions.ts` 还会同时持有读出的 rows 与待插入副本（240+ 行逐条 INSERT）；峰值随单文档切片数线性上涨。`getDocument` 调用方（`spaces.ts:1396/1407/1481/1527/1621/1648/1661`）均不需要向量。
- **修复方向**：`versions.ts` 改列白名单并排除 embedding，或按 id 游标分批 500 行 SELECT→INSERT（参考 `kb/reindex.ts:128`）；`getDocument` 增加 `includeEmbedding=false` 默认值并把 chunks 查询加 LIMIT/分页。
- **验收方式**：对含 5000 切片的文档调用版本派生与详情接口，观察 `VmRSS`；修复后峰值应受分批大小约束。

### P1-3 全仓 `.prepare()` 无语句缓存
- **位置**：`src/kb/db.ts:118-130`（`cachedStatement` 仅被 `kb/db.ts`、`kb/hybrid-search.ts` 使用）；全仓 `rg -o "\.prepare\(" src --glob '*.ts' | wc -l` = 657
- **证据**：
  ```ts
  export function cachedStatement(db, sql) { ... }   // kb/db.ts:118，WeakMap<db, Map<sql, Statement>>
  // 热点每请求重复编译，如 ledger/db.ts:1175 writeAuditLog、server/routes/search.ts:105、server/routes/ledger.ts:499
  ```
- **为什么会涨**：better-sqlite3 的 Statement 是原生对象，未 finalize 前不会释放；`--max-old-space-size` 只管 V8 堆，语句句柄/页缓存属于 native 内存，GC 不及时就体现为 RSS 持续爬升（红线按 RSS 判定）。
- **修复方向**：把 `cachedStatement` 提到公共模块（如 `src/perf/sqlite-stmt.ts`），让 `ledger/*`、`server/routes/*` 热路径统一走它；Map 保留 `size > 300` 清空策略（或改为 LRU + 显式 finalize）；一次性 SQL 仍可直连 prepare。
- **验收方式**：高频调用 `writeAuditLog`/搜索接口 1 万次，对比修复前后 `VmRSS` 与 `lsof -p <pid> | wc -l`；修复后 RSS 增长应显著放缓。

### P1-4 无 LIMIT 全量 `.all()`
- **位置**：`src/server/routes/chat.ts:172-173`、`src/server/routes/ledger.ts:499-500,683-684`、`src/kb/db.ts:465`（`listDocuments`）
- **证据**：
  ```ts
  SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id ASC        // chat.ts:172-173
  SELECT * FROM invoices ${where} ORDER BY issue_date DESC, id DESC       // ledger.ts:499-500
  SELECT * FROM payments ${where} ORDER BY pay_date DESC, id DESC         // ledger.ts:683-684
  ```
- **为什么会涨**：表只增不删（无归档/清理），单次响应内存随会话消息数、发票/收款行数线性增长；长会话（含多轮 RAG 引用卡片，`citations_json`/`cards_json` 写入见 `ai/chat-router.ts:1380`）单请求即可达数十 MB，`JSON.stringify` 时再复制一份。
- **修复方向**：`chat.ts` 消息接口加 `LIMIT ?` 游标分页（`id < ?`，默认 200）；`invoices`/`payments` 强制 `limit/offset`（默认 200，上限 1000）并只 SELECT 列表列；`listDocuments` 补 LIMIT 与分页参数。
- **验收方式**：构造 5000 条会话消息/发票行，观察单请求堆峰值；修复后应受默认 limit 约束。

### P1-5 blob_import 旧向量整表载入 + `Buffer.from` 二次拷贝
- **位置**：`src/ingest-fs/job-queue.ts:713-752`（调用 990）
- **证据**：
  ```ts
  const map = new Map<string, ReusedEmbedding>()                                    // 714
  SELECT content, embedding, embed_dim FROM kb_chunks WHERE doc_id = ? AND embedding IS NOT NULL   // 723-730 整表 .all()
  if (Buffer.isBuffer(row.embedding)) blob = Buffer.from(row.embedding)             // 739
  ```
- **为什么会涨**：每次 blob_import 把目标旧文档的全部切片正文 + 全部向量 BLOB 载入堆（数千切片 × 4KB ≈ 十几~几十 MB），`Buffer.from` 再复制一份，与 `preparedChunks`（992 行）同时驻留，形成 2 份全文 + 2 份向量；对每个切片再算一次 sha256 哈希。
- **修复方向**：改 `SELECT ... LIMIT/OFFSET` 或 `ORDER BY id` 游标分批（如 200 条一批）边读边填 `preparedChunks`；删除 `entries` 中间数组直接 `map.set`；哈希改用 `kb_chunks` 上已有 `content_hash` 列（若缺则迁移加列）。
- **验收方式**：对一个 2000 切片的旧文档重新 blob_import，观察 `VmRSS` 峰值。

### P1-6 整文件读入 + chunk 三份文本副本
- **位置**：`src/kb/chunker.ts:207,213-217,258-265,328-337`；`src/ingest-fs/parser.ts:352-359`
- **证据**：
  ```ts
  return readFile(source.filePath)                     // parser.ts:352-359 → buf.toString('utf8')
  const pages = raw.split('\f')                        // chunker.ts:207
  // 330-335 输出每块同时生成 content、context_text、segmented_text
  ```
- **为什么会涨**：一份文档在堆内同时存在 raw 字符串、按页/按行切片、prepared 片段、以及每个 chunk 的 content+context_text+segmented_text 三份副本，量级约 4~6× 原文；`scanner.ts:168` 允许单文件 50MB，中文 50MB 文本 `toString` 即 ~34MB（UTF-16），叠加副本必然击穿 192MB 堆；`parse_cache` 写入还要再 `JSON.stringify` 一份。
- **修复方向**：`chunkMarkdown` 改为逐页/逐节流式产出（`sections` 数组改 generator，处理完即丢弃）；输出对象不同时保留 `context_text` 与 `content`（入库时再拼）；`segmented_text` 生成后立即写库释放；`DEFAULT_MAX_SCAN_FILE_BYTES` 下调到 10-16MB，`parser.ts:358` 先释放 buf 再切块。
- **验收方式**：解析一个 30MB 中文 markdown，观察 `VmRSS` 峰值与是否 OOM。

### P1-7 图片先整包读入后校验上限 + base64
- **位置**：`src/ingest-fs/parser.ts:417-426`
- **证据**：
  ```ts
  const buffer = await readSourceBuffer(source)                       // 417
  const maxImageBytes = opts.maxImageBytes ?? MAX_IMAGE_BYTES_DEFAULT // 418-420（上限校验在读入之后）
  imageBase64: buffer.toString('base64')                              // 426
  ```
- **为什么会涨**：大小检查在 `readFile` 之后，一张 500MB 图片（上传/直连解析路径无 50MB 扫描上限保护）会先被完整读入堆才被拒绝；正常 6MB 图片 base64 也会让单次 vision 调用变成 buffer + 8MB 字符串 + JSON 序列化第 3 份。
- **修复方向**：`parseImageSource` 入口先用 `statSync(source.filePath).size`（buffer 源用 `source.buffer.length`）做上限校验，超限立即返回不读文件；base64 改分块生成或直接把 `Buffer` 交给 vision 客户端（若接口允许），至少避免 `vision()` 内再被 JSON 序列化一次。
- **验收方式**：传入一个 200MB 图片路径，应立即返回错误且不产生大内存分配。

### P1-8 打包方向全内存 + 同步 deflate
- **位置**：`src/perf/zip-util.ts:75,97,135`；调用 `src/ops/cert-packager.ts:129,182,416`
- **证据**：
  ```ts
  const compressed = method === METHOD_STORE ? data : zlib.deflateRawSync(data, { level: 6 })   // 75
  return Buffer.concat([...localChunks, ...centralChunks, eocd])                              // 135
  ```
- **为什么会涨**：`createZipBuffer` 全内存 API：所有源文件 Buffer + 每份 deflate 输出 + 最终 `Buffer.concat` 的整包同时驻留（约 2-3× 原始数据量），`deflateRawSync` 在主线程一次性吃完整块。
- **修复方向**：新增流式打包 `createZipStream(entries: AsyncIterable<ZipEntryInput>, out: Writable)`（`zlib.createDeflate` 管道逐条目写 local header，中央目录只留 header 元数据与偏移，不保留内容 Buffer）；`cert-packager.ts:416` 改为写到 Blob/临时文件后走 `saveBlobStream`；短期至少用完即 `entries[i].data = null` 释放，并把 `Buffer.concat` 改成 `Buffer.allocUnsafe(total)` + copy。
- **验收方式**：打包 50MB 附件，观察 `VmRSS` 峰值；修复后应约为单文件级别。

### P1-9 `proxy-fetch.ts` ReadableStream 无背压
- **位置**：`src/ai/proxy-fetch.ts:55-61`
- **证据**：
  ```ts
  const stream = new ReadableStream<Uint8Array>({ start(c) { res.on('data', (chunk) => c.enqueue(new Uint8Array(chunk))) ... }, cancel() { res.destroy() } })
  ```
- **为什么会涨**：`start()` 里挂 `data` 监听让 socket 全速流动，ReadableStream 未定义 `pull`/高水位，消费端（`consumeV2Stream` 中 `await onDelta(delta)` 可能做 DB 写入）变慢时队列只增不减，SSE 长响应把整段响应体堆在内存里。
- **修复方向**：改用 `pull(c)` 模式（按需 `res.resume()/res.pause()`），或设置 `CountQueuingStrategy({ highWaterMark: 256*1024 })` 并在 `enqueue` 前判断 `c.desiredSize <= 0` 时 `pause`。
- **验收方式**：用一个慢消费的 mock 消费 SSE 流，观察堆中排队 chunk 字节数是否被封顶。

### P1-10 `res.text()` 无上限 + `JSON.parse` 双份驻留
- **位置**：`src/ai/llm-client.ts:776-800`（同类 508-516、`model-config.ts:1208-1228`）
- **证据**：
  ```ts
  text = String((await res?.text()) ?? ''); payload = JSON.parse(text)
  text = JSON.stringify(payload) ?? ''
  ```
- **为什么会涨**：`res.text()` 先把整个响应体（含错误页/网关返回的大 HTML、超大 JSON）读成完整字符串，再 `JSON.parse` 出一棵对象树，同时保留 text 字符串；没有 content-length 或字节上限检查。
- **修复方向**：`v2ReadBody`/`readErrorSnippet` 改为按流读取并在 512KB 处截断（`reader.read()` 累加计数，超限 `cancel` 并返回截断标记）；错误路径只保留 `slice(0,300)` 片段。
- **验收方式**：mock 一个返回 50MB HTML 错误页的上游，观察 `VmRSS`；修复后应截断处理。

### P1-11 reader 未 cancel + SSE 行缓冲无界
- **位置**：`src/ai/llm-client.ts:863-891`（重复实现 1405-1480）
- **证据**：
  ```ts
  buffer += decoder.decode(value as Uint8Array, { stream: true })
  // 异常路径只有 if (!finished && buffer.trim()) await handleLine(buffer)，无 finally 的 reader.cancel()
  ```
- **为什么会涨**：`onDelta`（如写库/emit 抛错）抛出后 `v2ChatOnce` 只 catch 并返回失败，response body reader 既不 cancel 也不排空，底层 socket 停在打开状态直到 GC/超时；`buffer` 在无换行的超长行场景无限增长，`full += delta`（857）把整段生成内容再存一份无上限。
- **修复方向**：把 `consumeV2Stream`/`chatStream` 的 reader 循环包进 `try/finally`，`finally` 中 `await reader.cancel().catch(()=>{})`；`buffer` 设单行上限（如 1MB 强制切分），`full` 设上限（如 2MB 截断并停止累积）。
- **验收方式**：让 `onDelta` 主动抛错，检查 `lsof -p <pid> | wc -l` 与连接是否及时释放。

### P1-12 `raw_inputs` 随轮次线性增长
- **位置**：`src/ai/ingest.ts:450,515`；`src/ai/prompts.ts:98`
- **证据**：
  ```ts
  raw_inputs: [text]                                        // 450，整篇文档正文
  const rawInputs = [...pending.raw_inputs, newMessage]     // 515
  // prompts.ts:98 `历史原始输入=${JSON.stringify(input.rawInputs ?? [])}`
  ```
- **为什么会涨**：首次提取把完整文档文本写进 `raw_inputs[0]`，之后每轮补充都 append 且不裁剪，每轮请求都 `getPendingDraft` 读回并 `JSON.parse` 这份越来越大的 JSON，再整体 `JSON.stringify` 塞进 prompt，内存与 DB 行随轮次线性增长。
- **修复方向**：`ingest.ts:450` 改为 `raw_inputs: [text.slice(0, 2000)]`；`applyDraftSupplement` 中限制 `rawInputs = [...pending.raw_inputs, newMessage].slice(-8)` 并单条截断（如 2000 字）。
- **验收方式**：连续补充 20 轮后检查 `pending_draft` 行大小与单请求堆占用。

### P1-13 图片 base64 多份拷贝 + 重试重序列化
- **位置**：`src/ai/llm-client.ts:1299-1319,1512-1530`
- **证据**：
  ```ts
  const imageUrl = rawBase64.startsWith('data:') ? rawBase64 : `data:${mime};base64,${rawBase64}`
  // v2ChatOnce 每次尝试 body = { messages } → JSON.stringify(body)
  ```
- **为什么会涨**：6MB 图片 base64 后约 8MB，`rawBase64` + data URL + 序列化请求体三份同时驻留；`v2Run` 失败重试时 `messages` 数组常驻并重新 stringify，多通道 fallback 期间峰值可达数十 MB。
- **修复方向**：`v2DoVision` 里先构造一次请求体字符串并在重试间复用（把 body 序列化提到 `v2Run` 之外）；非 `data:` 前缀时直接构造二进制或发送后立即把 `messages` 里的 url 置空；对 `imageBase64` 长度设上限（如 8MB）拒绝。
- **验收方式**：mock 上游失败触发 3 次重试，观察 `VmRSS` 峰值。

### P1-14 SSE 无背压 + 断连不中止上游
- **位置**：`src/server/routes/chat.ts:113-120,250-280`
- **证据**：
  ```ts
  res.write(`event: ${event||'message'}\ndata: ${payload}\n\n`)   // 忽略 res.write 返回值，无背压
  ctx.res.on('close', () => { clientClosed = true }); const emit = (e,d) => { if (clientClosed) return; writeSseEvent(...) }
  ```
- **为什么会涨**：客户端断开只置标志位、不中止 `handleChatSend`，LLM 请求/文件解析（含 20MB 的 `input.file.buffer`）继续驻留直到上游返回；慢客户端时 `res.write` 无背压检查，数据在 socket 写缓冲里累积；`res.on('close')` 匿名监听未 `removeListener`（仅随请求数线性，非长期累积）。
- **修复方向**：创建 `AbortController`，`'close'` 回调里 `controller.abort()` 并把 `signal` 传入 `handleChatSend`/`sendArgs`（chat-router 内部 fetch 传 signal）；`emit` 改为 `if (!res.write(chunk)) await once(res,'drain')`，并对单次响应累计字节数设上限；`'close'` 用具名函数并在 `res.end` 前 `removeListener`。
- **验收方式**：发起长回答后立即断开连接，检查上游 fetch 是否被 abort、`VmRSS` 是否回落。

### P1-15 `listDocuments` 全量查询后 JS `slice` 分页
- **位置**：`src/server/routes/spaces.ts:1286-1315`；`src/kb/db.ts:466-470`
- **证据**：
  ```ts
  const docs = listDocuments(ctx.db, { allowedSpaceIds, allowedDeptIds, space_id, department_id, doc_source, search })   // SQL 无 LIMIT
  ctx.ok(withFlags.slice(offset, offset + limit))
  ```
- **为什么会涨**：`/api/kb/docs` 先在 `kb/db.ts` 里 `.all()` 出全部 `kb_documents` 元数据并 map 成新对象数组，再在 JS 里 slice，峰值与文档总数线性相关（每次翻页重复一次）。
- **修复方向**：给 `listDocuments` 增加 `limit/offset` 并在 SQL 末尾拼 `LIMIT ? OFFSET ?`（`SELECT COUNT(*)` 单独取 total），路由直接传 limit/offset。
- **验收方式**：在 5 万 `kb_documents` 下翻页，观察单请求堆峰值。

### P1-16 源表 `readFileSync` 无上限 + 多源表累积
- **位置**：`src/ledger/workspace-outputs.ts:195,230,255`；`src/server/routes/outputs.ts:180-183,468`
- **证据**：
  ```ts
  buffer = readFileSync(physicalPath)   // 195 blob: / 230 nas: / 255 output:
  for (const ref of sourceRefs) { tables.push(await readTableFromSourceRef(...)) }
  ```
- **为什么会涨**：nas 引用读宿主机挂载文件，不受 multipart 20MB/64MB 限制，几百 MB 的 xlsx 会在 `readFileSync` + `toMarkdownBytes` + `markdownToRows` 三处各留一份副本；多源合并时 N 张表全部常驻 `tables[]`，随后 `mergeTables` + `buildXlsxBuffer` 再整块生成。
- **修复方向**：`readTableFromSourceRef` 前先 `statSync` 校验大小（如 >16MB 抛 413/400）；合并场景改为"解析一张 → 累加进 merged 累加器 → 立即释放"的流式归并；xlsx 输出同样做总行数上限。
- **验收方式**：合并两张各 50MB 的 nas xlsx，观察 `VmRSS` 峰值。

### P1-17 备份定时器无 `running` 守卫
- **位置**：`src/ops/backup.ts:246-253`（判据 `backup.ts:224`，`existsSync(target)`）
- **证据**：
  ```ts
  const tick = async (): Promise<void> => { try { await runBackupIfDue(db, dataDir, {...}) } ... }   // 246-252
  setInterval(() => { void tick() }, intervalMs)   // 253，默认 10 分钟
  ```
- **为什么会涨**：`runBackupIfDue` 的"今日已备份"判据是 `existsSync(target)`，而 target 只在 gzip 完成后的 `renameSync` 才出现；一旦整库备份+gzip 超过 10 分钟（NAS 慢盘/大库），下一个 tick 会再起一份 `db.backup(tmpDb)` + gzip 流（同名 `.tmp-YYYYMMDD.sqlite`，两个写流互相覆盖），峰值内存/磁盘/句柄同时翻倍。对比 `scanner.ts:1135` / `job-queue.ts:1287` 都有 `if (stopped || running) return` 守卫。
- **修复方向**：`startBackupLoop` 加 `let running = false` 守卫（与 `startScanLoop` 同构），并在 `runBackup` 里对 `tmpDb`/`tmpGz` 加进程内互斥（模块级 inFlight 标志）。
- **验收方式**：mock 慢备份（sleep > interval），确认不会出现两个并发 tmp 文件。

### P1-18 水印图片 base64 拼两遍
- **位置**：`src/ops/cert-packager.ts:245,256,259`
- **证据**：
  ```ts
  const b64 = data.toString('base64')   // 245
  `<image href="data:${mime};base64,${b64}" xlink:href="data:${mime};base64,${b64}" .../>`   // 256
  return Buffer.from(svg, 'utf8')       // 259
  ```
- **为什么会涨**：每张加水印的图片产生 2 × 1.33 × 原图 的 base64（UTF-16 字符串再翻倍）+ 一份 utf8 Buffer，且与 P0-13 的 `entries[]` 全量驻留叠加，批量打包时是纯放大器。
- **修复方向**：`buildWatermarkedSvg` 只保留 `href`（现代浏览器不再需要 `xlink:href`）；或输出相对路径指向包内原图；大图（>2MB）跳过 SVG 水印；`addAttachment` 对单文件设阈值。
- **验收方式**：打包含 20 张 5MB 图片的证照包，观察 `VmRSS` 峰值。

### P1-19 SSR 冷启动无 in-flight 去重
- **位置**：`src/server/http.ts:259-268`（调用 893）
- **证据**：
  ```ts
  const html = await renderAppHtml(); const raw = Buffer.from(html,'utf8'); const gzip = gzipSync(raw,{level:6});
  if (html !== PLACEHOLDER_HTML && process.env.NODE_ENV !== 'development') { cachedAppHtml = {raw,gzip,etag} }
  ```
- **为什么会涨**：`cachedAppHtml` 冷启动时为 null，`renderAppHtml()` 内部 `await import(specifier)` 会让出事件循环，启动后第一波 N 个并发页面请求各自独立完成 587K 字符 join + 642KB Buffer + 同步 `gzipSync(642KB, level6)` + sha1，每请求瞬时约 1.5~3MB 且 `gzipSync` 阻塞事件循环；N=30~50 时可在 192MB 堆内打出 OOM/长 GC。
- **修复方向**：`renderAppHtmlCached` 加 in-flight promise 单飞（命中 inflight 直接复用，finally 清空），缓存写入放在单飞 promise 内完成；gzip 降为 level 4 或首次 gzip 请求时懒生成。
- **验收方式**：冷启动后并发 50 个 GET `/`，观察 `VmRSS` 峰值与 `renderAppHtml` 调用次数（应只有 1 次）。

### P1-20 dev 模式禁用缓存，每请求重拼 587KB
- **位置**：`src/server/http.ts:260,265`
- **证据**：
  ```ts
  if (cachedAppHtml && process.env.NODE_ENV !== 'development') return cachedAppHtml   // 260
  if (... && process.env.NODE_ENV !== 'development') cachedAppHtml = {...}            // 265
  ```
- **为什么会涨**：`npm run dev`（tsx watch）下每个 GET `/` 都重新执行 `renderAppHtml()`（join 19 个模块字符串 ~587K + split/join 全量拷贝 587K + 数组 join 606K 字符）再 `gzipSync(642KB)` + sha1，浏览器刷新/多标签并发即叠加；实测连跑 10 次 `renderAppHtml` 后 heapUsed 净增 11.8MB 尚未回收。
- **修复方向**：缓存开关不绑死 `NODE_ENV`；dev 下也缓存但按 `src/ui` 下 ts 文件 mtime 校验（或每 1~2s 允许一次重建）；配合 P1-19 的 inflight 单飞。
- **验收方式**：dev 模式刷新页面 10 次，观察 heapUsed 是否稳定不增长。

### P2-1 SQLite PRAGMA 策略未收口
- **位置**：`src/perf/sqlite-pragmas.ts:8-14`（另 `ledger/db.ts:875/914/1138`）
- **证据**：
  ```ts
  PRAGMA journal_mode = WAL;  PRAGMA cache_size = -8000;  PRAGMA mmap_size = 0;  PRAGMA temp_store = FILE;
  ```
- **为什么会涨**：`cache_size -8000` = 每连接 8MB 页缓存，属 native 内存、在 V8 192MB 堆之外，RSS 基线上浮；WAL 未设 `journal_size_limit`，大备份/大批量入库（`ops/backup.ts:110`、`server/routes/system.ts:2140/2147`）后 WAL 高水位不回收；缺 `PRAGMA optimize` 会让统计信息陈旧、视图全表扫描临时物化更多中间页。
- **修复方向**：`applySqlitePragmas` 追加 `PRAGMA journal_size_limit = 67108864;`、`PRAGMA wal_autocheckpoint = 512;`，`cache_size` 收到 `-4000`；在 `ops/reminder.ts` 每日循环（或备份后）执行一次 `PRAGMA optimize;` + `PRAGMA wal_checkpoint(TRUNCATE);`。
- **验收方式**：备份后观察 `-wal` 文件大小与 `VmRSS` 基线。

### P2-2 语句缓存 key 为动态 SQL，`clear()` 不 finalize
- **位置**：`src/kb/db.ts:110-124`（`hybrid-search.ts:178-183`、`db.ts:666-671` 的 IN 占位符）
- **证据**：
  ```ts
  const stmtCache = new WeakMap<object, Map<string, Database.Statement>>()   // 110
  if (map.size > 300) map.clear(); stmt = db.prepare(sql); map.set(sql, stmt)   // 120-122
  ```
- **为什么会涨**：key 是完整 SQL 文本，随 `spaceIds`/`dept` 个数变化，组合可达数百；每个 key 一条原生 `sqlite3_stmt`（SQLite 原生堆，不在 V8 限额内），`map.clear()` 只丢引用要等 GC 才 finalize，超 300 条后周期性出现「300 条原生语句 + 重建」抖动。
- **修复方向**：用固定占位符长度的 SQL（`space_id IN (SELECT value FROM json_each(?))` 传 JSON 字符串）使 SQL 文本恒定；或加 LRU 并在逐出时显式 finalize；上限从 300 降到 ~32。
- **验收方式**：以不同 `spaceIds` 组合调用检索 500 次，观察 `VmRSS` 抖动。

### P2-3 全量 scored 数组 + 全排序
- **位置**：`src/kb/hybrid-search.ts:252-266`
- **证据**：
  ```ts
  const scored: Array<{ chunk_id: number; score: number }> = []   // 254
  scored.push({ chunk_id: v.chunk_id, score }) → scored.sort(...) → return scored.slice(0, limit)
  ```
- **为什么会涨**：每次检索为全库每个 chunk 分配一个对象并全排序，20k chunk = 20k 对象/查询（chat-router 每轮工具调用都触发），是长期 GC 抖动与堆峰值来源，且同步阻塞事件循环。
- **修复方向**：改成固定大小（limit 个元素）的最小堆/插入式 top-K；进一步把点积与 top-K 移入扁平结构（`chunk_id` 数组 + 一块 `Float32Array`）。
- **验收方式**：在 2 万切片下压测检索 100 次，对比修复前后 heapUsed 波动与耗时。

### P2-4 SSE `events` 数组全量保留
- **位置**：`src/ai/chat-router.ts:1656-1662`
- **证据**：
  ```ts
  const events: ChatEvent[] = [] ... events.push(ev)   // emit('delta', { text: delta }) 每个流式分片都进数组
  ```
- **为什么会涨**：单请求内把所有流式 delta 与完整 draft/pending_draft 对象各存一份（与回调已发出的数据重复），长回答时把整段文本再复制一遍并延长存活到响应结束。
- **修复方向**：仅在未提供 `input.onEvent` 时保留 events（`if (!input.onEvent) events.push(ev)`），或只保留 status/meta/done 等元事件，不保留 delta 文本。
- **验收方式**：长回答场景对比修复前后单请求堆峰值。

### P2-5 逐条查 embedding + base64 往返
- **位置**：`src/ai/chat-router.ts:1590-1617`
- **证据**：
  ```ts
  db.prepare(`SELECT embedding FROM kb_chunks WHERE id = ?`).get(chunkId)   // 循环内逐 hit 执行
  base64ToFloat32(Buffer.from(row.embedding).toString('base64'))
  ```
- **为什么会涨**：每个命中 chunk 单独查库并把 float32 BLOB 做 Buffer→base64→Buffer→Float32Array 三次拷贝（base64 膨胀 1.33 倍），命中多时产生大量短命大对象和重复读页。
- **修复方向**：`bestKbSimilarity` 改为一次 `WHERE id IN (...)` 批量取 embedding，直接 `new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength/4)` 解码。
- **验收方式**：命中 50 个 chunk 时对比堆分配与查询次数。

### P2-6 压缩包内条目 20MB 整包解压预览
- **位置**：`src/server/http.ts:516-521,608,565,638`
- **证据**：
  ```ts
  data = await extractArchiveEntryBuffer(filePath, innerPath, ..., 20*1024*1024)   // 516-521
  data = await extractEntryToBuffer(archivePath, innerPath, { maxEntryBytes: 20*1024*1024 })   // 608
  ctx.res.end(data)
  ```
- **为什么会涨**：压缩包内文件预览一次性把 20MB 条目解压成 Buffer 再 `res.end`，无并发限制；多条目并发或与 P0-6 的 xlsx 解析同时发生时会快速吃满堆。
- **修复方向**：上限降到 4–8MB；条目下载返回 302 到独立流式接口（流式解压到临时文件后 `pipeline(createReadStream, res)`）；加全局并发信号量（最多 2 个解压任务）。
- **验收方式**：并发 5 个 20MB 条目预览，观察 `VmRSS`。

### P2-7 预览响应内联全部 sheet 行
- **位置**：`src/server/file-preview-ext.ts:711-728`
- **证据**：
  ```ts
  rows: first.rows.slice(0, 200), totalRows: first.totalRows, sheets   // 725-727（sheets 内含全部行）
  ```
- **为什么会涨**：为给前端做 sheet 切换，把每个 sheet 的所有行都放进返回对象并被 http 层 `JSON.stringify` 一遍，与 P0-6 的整包解压叠加。
- **修复方向**：`tableResponse` 里 sheets 只输出 `{ name, columns, totalRows }` 摘要，行数据按 `sheet` + `offset/limit` 单独请求；或对 sheets 做 `rows.slice(0, 200)` 截断。
- **验收方式**：预览多 sheet 大表，对比响应体与堆峰值。

### P2-8 SSR 常驻 raw+gzip 双份 Buffer
- **位置**：`src/server/http.ts:257,266`
- **证据**：
  ```ts
  let cachedAppHtml: { raw: Buffer; gzip: Buffer; etag: string } | null = null
  cachedAppHtml = { raw, gzip, etag }
  ```
- **为什么会涨**：常驻 642,329B raw + 158,098B gzip（约 800KB），加 19 个 UI 模块 `String.raw` 模板常量（587K 字符，中文 UTF-16 约 1.2MB），合计约 2MB 固定占用，不增长但压缩可用堆。
- **修复方向**：缓存只留 gzip + etag，raw 在未命中 gzip 客户端时再生成并短 TTL 复用；重建时释放旧 raw。
- **验收方式**：heap snapshot 对比常驻字符串大小。

### P2-9 每次渲染 587KB `split/join` 全量拷贝
- **位置**：`src/ui/index.ts:116-117`
- **证据**：
  ```ts
  const safeJs = rawJs.split('<' + '/script').join('<' + '\\/script'); const css = tokensCss + '\n' + componentsCss
  ```
- **为什么会涨**：`renderAppHtml()` 每次调用多产生一份 587K 字符的 safeJs 中间副本（加 rawJs 与最终 606K 字符串），单次调用峰值约 3 份大字符串；生产因缓存只走一次，dev/异常回退路径（`http.ts:286` 返回 `PLACEHOLDER_HTML` 时不写缓存）每请求重复。
- **修复方向**：把 `rawJs`/`safeJs`/`css`/最终 HTML 拼装抽成模块级常量（`index.ts` 顶层一次性计算并导出），`renderAppHtml()` 直接 return 该常量；保留 `export function renderAppHtml(): string` 签名以兼容 `http.ts:275-276`。
- **验收方式**：dev 模式刷新 10 次，heapUsed 应无净增。

### P2-10 PDF 页 PNG 缓存 40 页 / 16MB
- **位置**：`src/server/pdf-preview.ts:11-13,17-30`
- **证据**：
  ```ts
  const MAX_PDF_PAGE_CACHE = 40; const MAX_PDF_CACHE_BYTES = 16 * 1024 * 1024
  const pageCache = new Map<string, Buffer>()
  ```
- **为什么会涨**：有界但偏大：最多 40 页 / 16MB Buffer 常驻（off-heap，仍计入容器 RSS），在 192MB 下压缩可用内存。
- **修复方向**：`MAX_PDF_CACHE_BYTES` 降到 4MB（约 10~12 页），`MAX_PDF_PAGE_CACHE` 降到 12；或在 `process.memoryUsage().rss` 超阈值时主动 `pageCache.clear()`。
- **验收方式**：连续预览 40 页 PDF，观察 `VmRSS` 是否受 4MB 约束。

## 3. 给优化 agent 的执行顺序与约束

**执行顺序（建议）**：

1. **先堵住「单请求即可 OOM」的入口**（改动小、收益最大）：
   - P0-8 预览 `readFile` 加 `stat` 上限、P0-7 multipart 流式落盘/降上限、P0-11 blob `readFile` 改流式/前置阈值、P0-12 删 latin1 兜底、P0-14 AI ingest 字节上限。
   - P0-6 zip 解压上限 128/256MB 降到 32/16MB（先降上限，再考虑流式 API）。
2. **再拆「全量物化」的 SQL 与遍历**：
   - P0-1 分页读向量 + P0-2 字节上限 LRU（两者同文件，一起改）。
   - P0-3 scanner 全树累积改流式 + 有界 job 队列。
   - P0-9 `/api/search/fast`、P0-10 tree 根路径、P1-2 versions、P1-4 无 LIMIT、P1-15 listDocuments 下推 LIMIT/FTS。
   - P0-4 PDF 双解析二选一（先删 `processPdf` 重复调用，再考虑 worker）。
3. **处理缓存与全局状态**：
   - P0-5 `chunkMemo` 加字节预算或删除；P1-5 旧向量分批；P1-1 parse_cache 拆列查询与分批写入；P1-6 chunker 流式化。
4. **处理 AI/HTTP 背压与资源释放**：
   - P1-9 proxy-fetch 背压、P1-10 响应体截断、P1-11 reader cancel、P1-13 图片序列化复用、P1-14 SSE abort、P1-12 raw_inputs 截断。
5. **处理定时任务与打包**：
   - P1-17 备份 `running` 守卫（最容易且风险低）、P0-13/P1-8/P1-18 打包流式化。
6. **最后做 P2**：PRAGMA 收口、语句缓存收敛、top-K、SSR 缓存单飞与常量提升、预览缓存调小。

**约束（必须遵守）**：

- **不改业务行为**：接口返回结构、分页语义（新增默认 limit 时需保持前端兼容，建议显式返回 total/hasMore）、错误码与提示文案保持一致；对超限文件应返回明确错误而非静默失败。
- **不加 npm 依赖**：不引入新库（如 exceljs 流模式、xlsx 流式解析器等），仅用 Node 内置模块与现有代码实现流式/分批。
- **守住 192MB 堆红线**：任何新缓存必须有字节上限；任何 `Buffer.concat`/`readFile` 必须有大小守卫；解析/打包优先流式或分批。
- **禁止递归删除**：不得使用 `rm -rf` 或递归 `unlink` 清理数据；临时文件用单文件 `unlink` 且在 `finally` 中执行。
- **改完必须 `npm run build` 与 `npm test`**：两者均需通过；涉及 SQL 改动需自测迁移与查询正确性。
- 修改 SQL 时保留现有索引使用；新增 `LIMIT` 时默认值与上限要有明确常量（如 `DEFAULT_PAGE_SIZE = 200`、`MAX_PAGE_SIZE = 1000`）。

## 4. 需要动态验证的点

以下项静态审计无法确认，建议在运行态用 `/proc/<pid>/status` 的 `VmRSS`、`smem`、`lsof -p <pid> | wc -l`、`node --inspect` + heap snapshot 验证：

1. **堆外 vs 堆内占比**：用 heap snapshot 与 `process.memoryUsage()`（heapUsed / external / arrayBuffers / rss）区分 Buffer/原生内存与 V8 堆的实际占比，确认 P0-1（embedding BLOB）、P0-5（base64 字符串）、P0-6（zip Buffer）分别落在哪一侧。
2. **SQLite 原生内存**：在 1 万次 `.prepare()` 热点调用后对比 `VmRSS` 与 `lsof -p <pid> | wc -l`，验证 P1-3 语句缓存是否真的抬升 RSS；`PRAGMA cache_size=-8000` 的实际 RSS 贡献（P2-1）需实测。
3. **SSE/流式背压**：用慢消费客户端验证 P1-9、P1-14 期间 `heapUsed`/`external` 是否持续攀升；断连后 `lsof` 连接数与上游请求是否释放（P1-11、P1-14）。
4. **定时器重入**：P1-17 备份在慢盘上是否真的出现并发 `tmpDb` 文件（需人为拉长备份时间）。
5. **SSR 冷启动并发**：P1-19 并发 50 个 GET `/` 时的 `VmRSS` 峰值与 `renderAppHtml` 调用次数；dev 模式 P1-20 的 heapUsed 净增。
6. **扫描峰值**：P0-3 在 10 万文件目录上的扫描中段 `VmRSS`（heap snapshot 中 `ScanItem` 存活数）。
7. **预览路径并发**：P0-6 + P0-8 + P2-6 并发时是否叠加 OOM，需要压测确认并发阈值。
8. **`smem`/`VmRSS` 长期漂移**：连续运行 24h（含扫描循环、备份循环、检索）观察 RSS 是否单调上升，区分"常驻基线"与"真泄漏"。

## 5. 未发现问题 / 未覆盖范围

**已核实无问题（不列为问题）**：

- **SQLite 连接**：全仓只有一个连接（`src/index.ts:98`），无按请求 open/close、无连接池、无多份 `.db` 长期打开；`db.close()` 仅在 `src/index.ts:178` 退出时调用。
- **FD/句柄**：`src/ingest-fs/archive.ts` 扫描只用 `listArchiveEntries`（yauzl `lazyEntries:true`，达到 `maxEntries` 或 end 均 `zipfile.close()`），无 FD 泄漏；7z 用 `execFile` + `maxBuffer 8MB`。
- **NAS 连接器**：`nas-connector.ts` 列表只返回单层目录（非递归）；WebDAV 下载走 `streamBodyToFile`（596-635）流式写临时文件并 `finally` 关闭 fd；844 行 `arrayBuffer()` 兜底在 Node fetch 下不触发。
- **扫描定时器**：`scanner.ts:1143-1163` 单 timer + `unref()`，返回的 stop 函数 `clearInterval`；`progressState.errors` 50 条上限；`activeSpaceScans` 用 WeakMap 并在 finally delete。
- **multipart 超限拒绝**：`readJsonBody` 默认 1MB 上限；multipart 流式切分与超限即拒（仅 finalizePart 的 `Buffer.concat` 是问题，见 P0-7）。
- **流式下载/备份**：`/api/system/backup` 与 `streamFileWithRange` 均用 `pipeline` 流式；`pdf-preview` 页缓存有 40 条/16MB 上限（偏大但非泄漏，见 P2-10）；`search.ts` 的 `FAST_INDEX_*` 为 WeakMap/WeakSet；`system.ts` 探针定时器 `unref` + `clearTimeout`。
- **SSR/静态资源**：`src/ui/assets/logo-icon.png` 等未被 base64 内联；静态资源走 `pipeline(createReadStream(filePath), res)`（`http.ts:329`）无整文件读入；视图模块无运行时 `+=`/`push` 累积（`dept.ts:190`/`kb.ts:221`/`settings.ts:220` 均模块加载期一次 join）；客户端侧缓存（`home.ts:23,223-226`、`dept-board-tags.ts:11`、`help-drawer.ts:6`）为单次响应缓存，不随运行累积且不占服务端 RSS；浏览器侧定时器（`drawer.ts:249`、`home-drafts.ts:123`）有守卫无泄漏；`/api/help` 的 `helpMarkdownCache`（`system.ts:1135`，13.6KB）量级过小不列为问题。
- **UI 渲染体积**：实测 `renderAppHtml()` 产物 606,817 字符 / 642,329 字节，gzip 158,098 字节，生产环境只渲染一次并缓存。

**未覆盖范围**：

- 未做运行时 profiling，所有条目均来自静态审计；实际 RSS 贡献与阈值需按第 4 节动态验证。
- 未审计 `src/ledger/` 除已列出路由外的其余查询、`src/ops/reminder.ts` 调度细节、以及第三方依赖（better-sqlite3 / yauzl / 7z / node-fetch）内部的内存行为。
- 未覆盖容器级限制（cgroup memory limit、swap、OOM killer 行为）与生产实际数据规模，修复优先级可能需按真实数据量调整。
- 未覆盖并发场景下的极限叠加（多个 P0 路径同时触发），仅做静态识别。

Output saved to: C:\Users\tdtre\.pi\agent\sessions\--C--Users-tdtre--\subagent-artifacts\outputs\5c13df11-40b3-49be-85b4-02fc1feeaa5c\context.md (61.9 KB, 621 lines). Read this file if needed.