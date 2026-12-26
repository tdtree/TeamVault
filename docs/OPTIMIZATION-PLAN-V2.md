# TeamVault v2 混合架构优化与演进规划

> 运行基线：Node 22 + TypeScript ESM + `better-sqlite3`（单连接 `src/index.ts:98`）+ Rust `tv-worker` CLI + `sqlite-vec` + `poppler-utils`。
> 内存红线：V8 堆 `--max-old-space-size=192`，容器 RSS 硬上限 `1024m`（常态目标 < 300MB）。
> 配套基线：`docs/MEMORY-AUDIT.md`（44 项静态审计证据）、`docs/DOCKER-HYBRID-SPEC.md`、`docs/TV-WORKER-RUST-SPEC.md`。

---

## 0. 全局执行红线（Agent 强制约束）

1. **受控依赖白名单（放开零依赖限制，但严禁乱引包）**：
   - 允许引入 npm：`sqlite-vec`、`busboy`、`yazl`（与现有 `yauzl` 配对）。
   - 允许引入容器工具：`poppler-utils`（`pdfinfo`/`pdftotext`/`pdftoppm`）、`p7zip-full`（仅用于 `.7z`/`.rar` 遗留压缩包列表）。
   - 允许自研原生二进制：仅 `crates/tv-worker`（独立短命 CLI，**禁止**写 `napi-rs` 共享主进程地址空间）。
2. **字节预算铁律**：全仓任何缓存必须按字节（`maxBytes`）淘汰；任何 `readFile`/`Buffer.concat` 之前必须先 `stat` 校验上限。
3. **单连接与事务短平快**：维持单 SQLite 连接；禁止把大文件 I/O 或子进程等待放进 SQLite 写事务内。
4. **高频增删杂文件三原则**：
   - **静默降噪**：扫盘层直接屏蔽 `~$*`、`*.tmp`、`*.part`、`.DS_Store`、`Thumbs.db`、`@eaDir`、`#recycle`。
   - **防半写**：`mtime` 距当前不足 3 秒的文件延迟到下轮处理，避免 SMB 拷贝中途触发解析报错。
   - **三级分流**：
     - `Tier 0（忽略）`：临时文件/系统元数据。
     - `Tier 1（仅元数据 + FTS5 文件名）`：`.dwg/.dxf/.rvt/.skp/.psd/.mp4/.zip/.rar/.7z`、超 20MB PDF、超 16MB 图片。
     - `Tier 2（按空间 index_mode 异步提取）`：PDF、Office/Excel/CSV、纯文本、常规图片（支持 `meta_only` / `text_only` / `full_rag`）。
5. **零感知部门权限（Zero-Knowledge RBAC）**：无权限部门的目录、文档、台账、AI 召回与 `Ctrl+K` 检索均不可见、不可搜、不可问（前端不渲染入口与锁图标）。
6. **安全与验证**：禁止 `rm -rf` 或递归删除（临时文件必须在 `finally` 中单文件 `unlink`）；每完成一个 Batch 必须通过 `npm run build && npm test`（涉 Rust 批次追加 `cargo test`）。

---

## 1. 混合架构分工矩阵

| 职责模块 | 承担引擎 | 替代的旧瓶颈（对应 MEMORY-AUDIT） | 内存收益 |
| :--- | :--- | :--- | :--- |
| Web API / 权限 / 台账 / 设计部业务 / SSR | Node 22 (TS) | 保留全栈敏捷迭代 | 保持团队高频发版效率 |
| 向量 KNN 检索 | `sqlite-vec` (C 扩展) | `P0-1`, `P0-2`, `P2-3`, `P2-5` | 彻底消灭全表 `.all()` 向量与 24 份缓存 |
| 海量杂文件增量扫盘 / 哈希 / 防半写 | Rust `tv-worker scan/hash` | `P0-3`（全树累积）+ `space 8` 死循环 | 流式 JSONL 喂入 SQLite 临时表比对，RSS < 25MB |
| 超大 Excel 预览与多表流式归并 | Rust `tv-worker excel-*` (`calamine`) | `P0-6`, `P1-16`, `P2-7` | 按 sheet/offset 切片读取，不再整包解压 256MB |
| 压缩包安全列目录 / 单条落盘解压 | Rust `tv-worker archive-*` | `P0-6`, `P2-6` | 抗 zip 炸弹，流式解压到 `/tmp` |
| PDF 页数探测 / 纯文本提取 / 单页渲染 | `poppler-utils` (短命 C 进程) | `P0-4`, `P0-12`, `P2-10` | 删掉双重解析与 `latin1` 整包字符串化，退出即还 RSS |
| 大文件文本头预览（含 GBK 自动转码） | Rust `tv-worker text-head` | `P0-8`（无上限 `readFile`） | 300MB CSV/TXT 只读前 64KB |
| 批量上传 / 证照 ZIP 打包 | `busboy` + `yazl` | `P0-7`, `P0-13`, `P1-8`, `P1-18` | 全程磁盘/网络流式管道，峰值从 192MB+ 降至 < 5MB |

---

## 2. 分批原子执行路线（`B0` ~ `B6-B`）

### Phase 0：紧急止血与基础设施（1 天）
* **Batch `B0`（容器护栏 + 死循环修复 + 审计补盲）**
  1. 按 `docs/DOCKER-HYBRID-SPEC.md` 更新 `compose.yaml`：加 `mem_limit: 1024m`、`MALLOC_ARENA_MAX=2`、`tmpfs: /tmp:size=256m`。
  2. 修复 `space 8` 熔断死循环：`ingest_jobs` 失败文件写入 `status = 'skipped_poison'` + `retry_count` + `next_retry_at`（指数退避：5m → 30m → 6h → 停扫）；空间扫描即使部分文件熔断也更新 `last_scan_at`。
  3. 补盲审查 `src/ops/reminder.ts` 定时器守卫与 `src/ledger/` 其余未审计查询（核对是否缺 `LIMIT` 或 `running` 守卫），将发现并入 `B2-C`/`B3-B`。

### Phase 1：堵死「单请求即 OOM」入口（2 天）
* **Batch `B1-A`（上传、预览、AI Ingest 流式化与硬阈值）**
  - `P0-7`：将 `src/server/multipart.ts` 与 `src/server/routes/spaces.ts:1745` 的 `import-batch` 改用 `busboy` 直接流式落盘至 `/tmp`，用 `createReadStream` 喂给 `saveBlobStream`，`finally` 中单文件 `unlink`。
  - `P0-8`：`src/server/file-preview-ext.ts:700` 读前 `stat` 校验（超 32MB 返回 `binary` 提示下载）；纯文本/CSV 改流式截取或交由 `tv-worker text-head`。
  - `P0-11`：`src/ingest-fs/job-queue.ts:846` `processBlobImport` 改按路径流式解析，仅读前 5 字节嗅探 `%PDF-`，超 20MB PDF 自动标 `ocr_held`。
  - `P0-14` & `P1-7`：`src/ai/ingest.ts:622` 与 `src/ingest-fs/parser.ts:417` 入口前置 `stat`/字节上限（文件 ≤ 20MB，图片 ≤ 8MB，进 prompt 文本截断 ≤ 80,000 字符）。
* **Batch `B1-B`（PDF 元数据与证照流式 ZIP）**
  - `P0-12`：删除 `src/ingest-fs/job-queue.ts:666` 的 `buffer.toString('latin1')`，改用 `pdfinfo`（`poppler-utils`）子进程取页数与文本特征。
  - `P0-13` & `P1-8` & `P1-18`：引入 `yazl` 重写 `src/ops/cert-packager.ts` 打包链路为流式写 `/tmp` 后 `pipeline` 响应；单包总量上限 64MB；移除 SVG 水印重复的 `xlink:href` 且 > 2MB 原图跳过 SVG 包装。
  - `P0-6`（先降限止血）：`src/perf/zip-util.ts` 默认上限立降为 `maxTotalBytes=16MB / maxEntryBytes=8MB`（完整替换将在 `B2-B` 由 `tv-worker` 接管）。

### Phase 2：核心引擎升级——Rust `tv-worker` + `sqlite-vec` + SQL 下推（4~5 天）
* **Batch `B2-A`（`sqlite-vec` 下沉向量检索 + 清理内存缓存）**
  - 接入 `sqlite-vec`，新增迁移表 `kb_chunk_vec`（`vec0` 虚拟表，按 `chunk_id` 关联）。
  - `P0-1` / `P0-2` / `P2-3` / `P2-5`：重写 `src/kb/hybrid-search.ts` 与 `src/ai/chat-router.ts:1590`，向量召回直接在 SQLite C 层按 `space_id + department_id` 过滤并取 Top-K；移除 24 条全库 `vectorCache`（如需热点缓存，改造 `src/perf/lru-cache.ts` 支持 `maxBytes` 且上限 ≤ 4MB）。
  - `P0-5`：`src/ingest-fs/parser.ts:221` 删掉无界 `chunkMemo`（或改为 `maxBytes=4MB` 仅存轻量摘要）。
* **Batch `B2-B`（落地 Rust `tv-worker` + `poppler-utils`，彻底替换扫盘与重度解析）**
  - 按 `docs/TV-WORKER-RUST-SPEC.md` 实现 `crates/tv-worker` 与 Node 封装层 `src/perf/worker-bridge.ts`（含全局并发信号量与超时强杀）。
  - `P0-3`：重写 `src/ingest-fs/scanner.ts`：`tv-worker scan` 流式吐出 JSONL → Node 每 500 条批量写入 `TEMP TABLE _scan_seen` → 一条 SQL 完成新增/变更/删除 Diff，彻底消除整树 `items[]` 与整表 `existingByPath`；`onlyRelPath` 直接单文件 `stat` 短路。
  - `P0-4`：重写 `src/ingest-fs/parser.ts:497`，删除 `processPdf` 重复调用，统一通过 `pdftotext`（带超时与输出上限）提取文本，低字数页再按需触发单页 `pdftoppm` + OCR。
  - `P0-6` / `P1-16` / `P2-6` / `P2-7`：Excel 预览与多表合并切到 `tv-worker excel-preview` / `excel-to-jsonl`；压缩包列目录与单条预览切到 `tv-worker archive-list` / `archive-extract`；多 sheet 响应仅返回当前页 200 行。
* **Batch `B2-C`（SQLite 语句缓存 + 全仓查询下推分页与 FTS5）**
  - `P1-3` / `P2-2` / `P2-1`：抽取 `src/perf/sqlite-stmt.ts`（固定 `json_each(?)` 占位符 + 显式 finalize，上限 64）；`sqlite-pragmas.ts` 收口 `cache_size=-4000`、`journal_size_limit=67108864`、`wal_autocheckpoint=512`，每日备份后执行 `PRAGMA optimize` + `wal_checkpoint(TRUNCATE)`。
  - `P0-9`：`/api/search/fast` 彻底切到 SQL `WHERE + LIMIT` 与 `fast_files_fts`（FTS5 trigram），不再整表 `.all()` 进 JS 拼 `_haystack`。
  - `P0-10` / `P1-15` / `P1-4` / `P1-2`：`/api/spaces/:id/tree` 根路径改为 SQL 一级目录聚合 + 分页；`listDocuments`、`chat_messages`、`invoices`、`payments` 统一强制 `LIMIT`（默认 200，上限 1000）；`versions.ts` 与 `getDocument` 默认排除 `embedding` 列并按 500 行分批迁移。
  - `P1-1` / `P1-5` / `P1-6`：`parse_cache` 拆列查询并只存 `content`（加最近 5000 条保留策略）；`blob_import` 旧向量改 200 条游标分批；`chunker.ts` 改逐页生成器并及时释放原 Buffer。
  - **B0 补盲并入（`src/ledger/` 其余未审计查询）**：
    - `src/ledger/certs-staff.ts:1377-1482`（`listAllExpirations`）：6 条全表 `.all()` 均无 `LIMIT`（`registered_staff`/`company_certs`/`employees`/`contract_milestones`/`v_contract_progress`/`expirations`），改为 SQL 日期窗口/上限或游标分批。
    - `src/ledger/queries.ts:177-184,413-437,547-599`：`getContractDetail` 明细与 `listOverdueReceivables` 缺 `LIMIT`；`addAlias`/`updateAlias` 仅做唯一/成环校验却全表 `.all()`，改为 SQL `WHERE` 查冲突；并收敛 `queries.ts:58-59`、`bank-flows.ts:602-603`、`contract-drafter.ts:444`、`matcher.ts:18-19`、`workspace-outputs.ts:736-737` 多处重复全量加载 `entity_aliases`。
    - `src/ledger/branch-fees.ts:344-346`（`summarizeBranchFees`）：全表拉进 JS `Map` 聚合，下推 SQL `GROUP BY branch_name`。
    - `src/ledger/entity-classifier.ts:134-138,234-289`：`entity_profiles` 列表缺 `LIMIT`，规则收集 6 条查询缺上限。
    - `src/ledger/file-tagger.ts:210-212`：`lockedRefs` 查全部人工锁定 `source_ref` 无 `LIMIT`（可下推 `NOT EXISTS`）。
    - `src/ledger/dedup.ts:232-234`：`pending_drafts` 全表查重解析 JSON 无 `LIMIT`；`src/ledger/workspace-outputs.ts:626-628`（`listOutputFiles`）缺分页 `LIMIT`；`src/ledger/custom-records.ts:139-146` 缺上限；`src/ledger/workbook.ts:261-269` `contract_subcontracts GROUP BY` 传入 `contractIds` 时仍全表聚合。
    - （已核实已有 `LIMIT`/SQL 聚合无需重复改造：`bank-flows.ts:595,688,715`、`branch-fees.ts:156`、`certs-staff.ts:236,538,1151`、`design-hub.ts:66,148,221,298,375`、`drafts.ts:331`、`matcher.ts:200`、`private-ledger.ts:113,127,146`、`workbook.ts:84,302,311,320,323`、`entity-classifier.ts:489`、`file-tagger.ts:242,276,409-465`；`src/ledger/` 全目录无定时器。）

### Phase 3：AI/HTTP 背压与运维收口（1.5 天）
* **Batch `B3-A`（流式背压与断连中止）**
  - `P1-9`：`src/ai/proxy-fetch.ts:55` 改为 `pull(c)` + `res.pause()/resume()` 背压模式。
  - `P1-10` / `P1-11` / `P1-12` / `P1-13`：`llm-client.ts` 限制非流响应体 ≤ 512KB、SSE `reader` 强制 `try/finally cancel()`、`buffer` 行上限 1MB、`full` 上限 2MB；`raw_inputs` 仅保留最近 8 条且单条 ≤ 2000 字；vision base64 重试复用已序列化字符串。
  - `P1-14` / `P2-4`：`routes/chat.ts` 绑定 `AbortController`，客户端断连立刻中止上游 LLM 请求，`res.write` 检查 `drain`；`chat-router.ts` 提供 `onEvent` 时不再累积 `events[]`。
* **Batch `B3-B`（定时任务防重入 + SSR 单飞 + 预览缓存收敛）**
  - `P1-17`：`src/ops/backup.ts:246` 增加 `running` 互斥锁防止慢盘重入。
  - **B0 补盲并入（`src/ops/reminder.ts` 定时守卫与重复查询）**：
    - `src/ops/reminder.ts:522-542`（`startReminderLoop`）：补 `running` 互斥守卫（与 `backup.ts` P1-17 同构），防止慢 Webhook 重入并发。
    - `src/ops/reminder.ts:498-508`（`checkReminderIfDue`）：幂等去重补查 `registered_staff`/`company_certs`/`employees` 的 `last_reminded_date`（避免 `audit_logs` 清理后同日重推）。
    - `src/ops/reminder.ts:62-114`（`buildReminderData`）：`expirations`/`contract_milestones`/`v_contract_progress` 三处无 `LIMIT` 且第 114 行调 `listAllExpirations` 重复全表查询，合并为单次有界查询。
    - `src/ops/reminder.ts:328`：Webhook `fetch` 响应未读/未释放，补 `res?.body?.cancel?.()`；并在每日任务完成后配合 `P2-1` 执行 `PRAGMA optimize` + `wal_checkpoint(TRUNCATE)`。
  - `P1-19` / `P1-20` / `P2-8` / `P2-9`：`http.ts` SSR 增加 in-flight 单飞 promise、仅常驻 gzip Buffer、dev 模式按 mtime 缓存；`src/ui/index.ts` 将 587KB 静态拼装提升为模块顶层常量。
  - `P2-10`：`pdf-preview.ts` 页缓存下调至 `12 页 / 4MB`。

### Phase 4：部门零感知隔离 + 零阻碍预览重构（2.5 天）
* **Batch `B4-A`（全资产归属部门 + 数据源分流 + 零感知 RBAC）**
  - 所有 NAS 空间、网页知识文档、零星上传文件强制绑定 `department_id`（外加 `public`）与 `doc_source`（`nas` / `kb_web` / `upload`）。
  - `NAS 挂载空间` 仅显示 NAS 源目录与文件，按部门折叠分组；`网页知识文档` 严格排除 `doc_source = 'nas'`。
  - 鉴权中间件下沉到 SQL、FTS5、`sqlite-vec` 检索、到期预警及 AI 问答全链路；无权部门（含 ZBJY 私账与财务部）入口彻底隐藏。
* **Batch `B4-B`（双击直开内嵌预览 + 旋转工具栏）**
  - 预览接口统一输出 `Content-Disposition: inline` + 精确 `Content-Type`（Range 流式传输）。
  - 列表单击选中、双击直开大抽屉预览；内置 `PDF.js` 画布渲染（扫描版 PDF 不再弹下载）+ 图片/PDF 工具栏常驻 **左旋 90° / 右旋 90° / 缩放 / 1:1**，下载降级为次要图标。

### Phase 5：高密度 UI + 工作簿引擎 + 财务/ZBJY 核心闭环（3 天）
* **Batch `B5-A`（前端紧凑化骨架 + 通用 Workbook 组件）**
  - 头部压缩为 44px 单行工具栏（全局拖放浮层替代大虚线框）；左侧导航支持一键折叠为 56px 图标栏；表格行高 36–40px，金额列等宽右对齐、表头吸顶、首列固定。
  - 实现通用 Excel 风格 Workbook 容器（顶部紧凑筛选 + 中间高密度表 + 底部多 Sheet 标签切换 + 右侧行详情抽屉）。
* **Batch `B5-B`（财务「合同台账」4-Sheet 工作簿 + ZBJY 私账）**
  - 合同台账 4 张联动 Sheet：`合同总览（主表，自动回算进度条/未收余额/分包总额）`、`收款与付款节点`、`销项发票台账`、`委外分包与进项成本`；附件直链 NAS 源文件。
  - ZBJY 独立白名单专区上线「私账记账」工作簿（`收支流水` / `账户余额汇总` / `分类统计`），凭证挂靠私账 NAS 目录。

### Phase 6：设计部 5 大 NAS 联动模块（3 天）
* **Batch `B6-A`（4 个检索与台账型模块）**
  - `规范查询系统`（挂载 NAS 规范库，编号/专业/现行作废筛选 + 双击 PDF 预览）
  - `项目成果查询系统`（项目 → 阶段 → 专业树状定位 NAS 归档盘）
  - `设计委外人员查询`（专业/报价/合作评分名录 + 关联 NAS 资质合同）
  - `项目技术问题查询`（审图意见/方案 Tag 检索 + 关联 NAS 节点详图）
* **Batch `B6-B`（人员时间排期模块）**
  - `设计任务人员安排时间系统`（紧凑人员 × 时间轴甘特视图，行点击直达项目 NAS 工作目录）。

---

## 3. 验收红线与动态验证清单

* **静态门槛**：每批次 `npm run build && npm test` 全绿；涉 Rust 批次 `cargo test --release` 全绿。
* **RSS 压测**：
  1. 对 10 万杂文件目录执行全量 + 增量重扫：容器 `VmRSS` 峰值 < 350MB，二次无变更重扫耗时 < 3 秒。
  2. 预览 50MB 多 Sheet `.xlsx` 与 300MB `.csv`：响应 < 1 秒，容器 RSS 增幅 < 40MB。
  3. 2 万切片并发 `sqlite-vec` 检索 50 次：`heapUsed` 波动 < 20MB，无持续上漂。
  4. 连续上传 60MB 文件 + 打包 50MB 证照 ZIP：不触发 OOM，`/tmp` 零残留临时文件。
