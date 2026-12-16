对照之前的 `TeamVault v2.0` 规范，从 **10–20 人团队在 NAS 真实跑起来后会立刻撞上的坑** 出发，有 **6 项高价值、零重型依赖的必做提升**（同时修复了 v2.0 里一处内部逻辑冲突）。

---

## 一、 TeamVault v2.0 的 6 项核心提升点

### 1. 合同“分期收款节点”与“发票账龄逾期”追踪（解决只看总尾款没法催款）

* **原版盲区**：v2.0 只有 `total_amount` 和 `unpaid_amount`，但工程/项目合同都是按阶段回款（预付款、评审、验收、质保金）。知道“还差 50 万”没法行动，管理层和财务真正要问的是“哪几笔节点款已经到期该催了”**以及**“哪些发票开了超过 60 天还没回款”。
* **提升方案**：新增 `contract_milestones`（收款节点表）和发票账龄视图；支持发票标记**红冲/作废**（财务严禁物理删票，需留痕）；每日 Webhook 自动合并推送「即将到期证件 + 已逾期未收节点 + 超期未回款发票」。

### 2. 三层防重入账 + 跨主体对账（解决 NAS 同文件多处拷贝导致草稿刷屏）

* **原版盲区**：企业 NAS 里同一张电子发票 PDF 经常同时躺在 `财务/12月/`、`项目A/结算/` 和 `归档.zip` 里，或者先在聊天发过一次、又被 NAS 扫描扫到一次，极易重复生成草稿甚至重复入账。
* **提升方案**：引入**文件哈希 + 业务指纹**（发票号，或 `付款方+金额+日期` 联合键）三层去重。命中重复时自动拦截并提示「已存在记录 #ID」，绝不污染账本；同时在财务汇总工具中原生支持按**签约主体 / 开票主体 / 收款主体**（如总公司/分公司）交叉对账。

### 3. `parse_cache` 哈希复用缓存 + 统一解析管道（省钱 + 修复 v2.0 扫描件矛盾）

* **原版盲区**：① v2.0 一边接入了 `pdf-inspector + pdftoppm + 视觉模型`，另一边聊天上传扫描版 PDF 却拒绝解析让用户手动截图，体验割裂；② NAS 里把文件夹从 `进行中/` 移到 `已完成/` 或重命名后，按路径索引会当成新文件重跑一遍 OCR 和 Embedding，白烧 API 费用。
* **提升方案**：收口为**全局唯一解析管道**（NAS 扫描、网页上传、聊天回形针统一走 `ingest-fs/parser.ts`）；新增 `parse_cache` 表按 `content_hash` 缓存 Markdown 文本、OCR 结果与切片向量，**文件移动、改名、多处拷贝全部 0 成本秒级复用**。

### 4. 相邻切片窗口扩展 + 原生 SSE 流式对话（解决答案断章取义与等待焦虑）

* **原版盲区**：① 单块 500 字切片遇到跨段条款（如合同违约金、报销例外条件）容易漏掉下半句；② `POST /api/chat/send` 同步等待工具查询 + 检索 + LLM 生成需 4–8 秒，界面干等容易被当成卡死。
* **提升方案**：RRF 召回 Top-6 切片后，按 `doc_id` 自动拼入同文档前/后相邻切片（`chunk_index ± 1`）并去重，0 额外向量开销大幅提升完整度；对话接口升级为原生 `node:http` **SSE 流式输出**，实时提示「正在查合同台账 → 正在检索 3 份文档 → 逐字吐出回答与 `[1][2]` 引用」。

### 5. 密钥加密隔离 + 防路径穿越/Zip Slip + 审计可见（企业财务库底线安全）

* **原版盲区**：① `api_key` 和 `webhook_url` 明文存在 `teamvault.sqlite` 里，一旦下载热备文件即发生密钥裸奔；② NAS 挂载目录若含软链接或恶意压缩包路径（`../../`），存在越权读宿主机文件风险；③ 建了 `audit_logs` 表但前端看不了。
* **提升方案**：用独立于数据库的本地密钥（`APP_SECRET` 或 `data/.secret.key`）对敏感配置做 `AES-256-GCM` 加密落盘；所有文件读取与解压强制 `realpath` 边界锁死；在设置页补上极简「操作审计日志」与**顶栏「后台扫描与 OCR 进度抽屉」**。

### 6. 对话结果一键导出与快捷复用

* **提升方案**：聊天窗口生成的结构化对账卡片支持**一键导出 CSV / 复制 Markdown 表格**，财务或商务查完账直接粘进群里或 Excel，不用手动抄数。

---

## 二、 可直接交给 Coding Agent 的施工指令书

将以下完整内容保存为新仓库的 **`docs/WORK-ORDER-TEAMVAULT.md`**（可直接替代旧版 `docs/SPEC.md` 从零立项施工，若已有 v2.0 代码则作为增量升级规范）：

```markdown
# TeamVault 企业私有知识库与智能业务台账 — 最终施工指令书（v2.1）

> **定位**：面向 10–20 人企业内部团队的独立 NAS Docker 应用（与社媒采集系统物理隔离）。  
> **技术栈**：Node.js 22 LTS + TypeScript + `better-sqlite3`（WAL + FTS5）+ `@firecrawl/anydoc` + `@firecrawl/pdf-inspector` + `yauzl` + 原生 `node:http` + 服务端内联零构建前端。  
> **系统轻工具（Dockerfile 内置）**：`p7zip-full`、`poppler-utils`（提供 `pdftoppm`）。

---

## 1. 施工铁律（红线清单）

1. **禁止 AI 盲写正式台账**：任何来源（聊天一句话、网页上传、NAS 目录自动扫描）识别出的台账，必须先写入 `pending_drafts`，经人工确认后方可写入正式表。
2. **禁止 AI 生成裸 SQL**：自然语言查询仅允许调用白名单工具函数并输出 JSON 参数，后端全部走参数化查询。
3. **严格前置权限隔离**：混合检索（FTS5 + 向量）执行前必须先过滤 `space_id IN (userAllowedSpaceIds)`；文件下载、压缩包单文件提取、对话工具均须在后端二次校验空间与功能权限。
4. **安全底线**：
   - 敏感配置（`api_key`、`webhook_url`）必须用 `AES-256-GCM` 加密存库，密钥取自 `env.APP_SECRET` 或首次自动生成的 `data/.secret.key`（**严禁把密钥文件打包进 SQLite 备份**）。
   - 所有 NAS 文件读取与压缩包解压必须执行 `fs.realpathSync` 前缀校验，阻断 `../` 路径穿越、Zip Slip 与符号链接逃逸；挂载目录严格只读（`:ro`），临时文件仅允许落在 `/tmp/teamvault` 且用完即删。
5. **低内存与离线红线**：空闲内存 ≤ 60MB，解析峰值 ≤ 150MB（`NODE_OPTIONS="--max-old-space-size=192"`）；0 外部服务依赖（禁 Redis/Python/独立向量库/本地 OCR/外网 CDN）；前端按 TS 模块拆在 `src/ui/` 下（单文件 ≤ 300 行），必须通过 `node:vm` 语法单测，界面 0 工程黑话。

---

## 2. 完整目录结构

```text
teamvault/
├── docs/WORK-ORDER-TEAMVAULT.md
├── package.json / tsconfig.json / vitest.config.ts
├── Dockerfile / compose.yaml / .env.example
├── src/
│   ├── index.ts                    # 入口：密钥加载、DB 初始化、扫描器、定时运维、HTTP 服务
│   ├── perf/
│   │   ├── sqlite-pragmas.ts       # WAL / cache_size=-8000 / mmap_size=0 / foreign_keys=ON
│   │   ├── stream-blob.ts          # 流式写盘 + sha256 去重
│   │   ├── lru-cache.ts            # LRU + TTL 缓存（15min 驱逐向量）
│   │   └── concurrency.ts          # 并发信号量（解析=1, OCR=1, AI=2）
│   ├── auth/
│   │   ├── crypto.ts               # AES-256-GCM 敏感配置加解密（依赖独立密钥文件）
│   │   ├── password.ts             # scrypt 密码哈希
│   │   ├── session.ts              # HttpOnly Cookie 会话
│   │   └── permissions.ts          # 空间权限 + 5 项功能开关 + 安全路径边界校验
│   ├── ingest-fs/
│   │   ├── ignore.ts               # .vaultignore 规则 + 默认临时文件过滤
│   │   ├── archive.ts              # zip(yauzl) + rar/7z/tar.gz(7z) 安全流式读写 + 防炸弹 + 防 Zip Slip
│   │   ├── parser.ts               # 【全局唯一解析管道】parse_cache 哈希复用 + anydoc + pdf-inspector + 缺字页 OCR 预算熔断
│   │   └── scanner.ts              # 3 分钟增量扫描 + 实时进度态（供顶栏抽屉轮询）
│   ├── kb/
│   │   ├── db.ts                   # kb_documents / kb_chunks / kb_chunks_fts DAO
│   │   ├── tokenizer.ts            # Node 内置 Intl.Segmenter 中文分词
│   │   ├── chunker.ts              # 标题栈 + 时效注入 + 长表格自动续表头 + chunk_index 编排
│   │   ├── hybrid-search.ts        # 前置权限过滤 + FTS5/向量 RRF + 相邻切片窗口扩展（±1）
│   │   └── templates.ts            # 3 套新手示例文档
│   ├── ledger/
│   │   ├── db.ts                   # 业务表、节点表、别名表、草稿箱、进度与账龄视图初始化
│   │   ├── dedup.ts                # 三层防重入账（file_hash + invoice_no + 业务指纹）
│   │   ├── matcher.ts              # 合同匹配打分 + 别名展开与自动学习
│   │   ├── queries.ts              # 白名单参数化查询器（支持跨主体汇总、账龄、逾期节点）
│   │   ├── drafts.ts               # 待确认草稿确认入库、红冲作废、10 秒撤销
│   │   └── csv-export.ts           # UTF-8 BOM CSV 导出（合同对账/对话卡片通用）
│   ├── ai/
│   │   ├── llm-client.ts           # 原生 fetch 客户端（支持普通 JSON + SSE 流式 + Vision + Embedding）
│   │   ├── prompts.ts              # 提取、视觉 OCR、多轮工具路由、带 [1][2] 引用防幻觉总结
│   │   ├── ingest.ts               # 一句话/上传文件/NAS 自动扫描 -> 统一草稿生成（含防重标记）
│   │   └── chat-router.ts          # 6 轮上下文 + 白名单工具 + 混合检索 + SSE 流式推送
│   ├── ops/
│   │   ├── reminder.ts             # 每日定时 Webhook（合并到期证件 + 逾期节点 + 超期未回款发票）
│   │   └── backup.ts               # 凌晨 3 点 SQLite 在线滚动热备（保留 14 份，不含密钥文件）
│   ├── server/
│   │   ├── http.ts                 # 原生 HTTP 路由、SSE 推送、鉴权附件/压缩包单文件流式下载
│   │   ├── multipart.ts            # 流式上传解析（单文件上限 20MB）
│   │   └── routes/{auth,chat,drafts,ledger,spaces,system}.ts
│   └── ui/
│       ├── index.ts                # 服务端内联拼装 + 顶栏进度抽屉外壳
│       ├── styles/{tokens,components}.ts
│       ├── kit/{core,drawer,citation}.ts  # 复用式底座：api/SSE/路由/扫描进度抽屉/右侧引用抽屉
│       └── views/{home,contracts,ledger,kb,settings}.ts
└── tests/
    ├── security-and-crypto.test.ts # AES 加解密、空间前置隔离、Zip Slip/软链逃逸拦截
    ├── ledger-and-dedup.test.ts    # 进度视图、发票红冲、节点逾期、账龄、三层防重入账
    ├── parser-and-cache.test.ts    # parse_cache 移动文件 0 成本复用、长表续表头、OCR 熔断
    ├── hybrid-and-window.test.ts   # FTS5+向量 RRF、相邻切片 ±1 扩展、1000 条 <10ms
    ├── chat-sse-and-ingest.test.ts # SSE 流式事件、多轮引用 [1][2]、NAS 三模式、禁裸 SQL
    └── ui-syntax.test.ts           # node:vm 语法零错 + 0 外网 CDN + 0 黑话断言

```

---

## 3. 核心 SQLite 数据模型（完整版 DDL）

唯一主库 `data/teamvault.sqlite`，打开即执行 `applySqlitePragmas(db)`：

```sql
-- ==================== 1. 认证与双维权限 ====================
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  can_view_finance INTEGER NOT NULL DEFAULT 0,
  can_view_all_quotes INTEGER NOT NULL DEFAULT 0,
  can_edit_ledger INTEGER NOT NULL DEFAULT 1,
  can_manage_kb INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  must_change_pwd INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mount_spaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  host_mount_path TEXT NOT NULL DEFAULT '',
  lan_path_prefix TEXT NOT NULL DEFAULT '',
  ingest_mode TEXT NOT NULL DEFAULT 'kb_only' CHECK(ingest_mode IN ('kb_only','ledger_inbox','both')),
  inbox_hints TEXT NOT NULL DEFAULT 'contract,invoice,payment,quote,expiration',
  allow_cloud_ocr INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_scan_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_spaces (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id INTEGER NOT NULL REFERENCES mount_spaces(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, space_id)
);

-- ==================== 2. 文件索引与内容哈希复用缓存 ====================
-- 解决文件移动/改名/多目录重复拷贝时重复调 OCR 和 Embedding 的成本浪费
CREATE TABLE IF NOT EXISTS parse_cache (
  content_hash TEXT PRIMARY KEY,
  parsed_md TEXT NOT NULL,
  ocr_pages INTEGER NOT NULL DEFAULT 0,
  chunks_json TEXT NOT NULL DEFAULT '[]', -- 缓存已切块与归一化向量(base64)，命中即 0 费用复用
  embed_model TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS indexed_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id INTEGER NOT NULL REFERENCES mount_spaces(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,              -- 物理相对路径或 archive.zip::inner.pdf
  archive_parent TEXT NOT NULL DEFAULT '',
  file_ext TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  file_size INTEGER NOT NULL,
  content_hash TEXT NOT NULL DEFAULT '',
  ocr_pages_used INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'indexed'
    CHECK(status IN ('indexed','skipped','encrypted_skipped','ocr_capped','error')),
  error_msg TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  UNIQUE(space_id, rel_path)
);
CREATE INDEX IF NOT EXISTS idx_indexed_files_space ON indexed_files(space_id, status);

-- ==================== 3. 混合检索知识库（含 chunk_index 支撑窗口扩展） ====================
CREATE TABLE IF NOT EXISTS kb_documents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id INTEGER NOT NULL REFERENCES mount_spaces(id) ON DELETE CASCADE,
  indexed_file_id INTEGER REFERENCES indexed_files(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '通用',
  source_path TEXT NOT NULL DEFAULT '',
  file_mtime_date TEXT NOT NULL DEFAULT '',
  content_md TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'system',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id INTEGER NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  space_id INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,        -- 同文档顺序号，用于命中后自动扩展 ±1 相邻块
  heading_path TEXT NOT NULL,
  page_hint TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  context_text TEXT NOT NULL,
  segmented_text TEXT NOT NULL,
  embedding BLOB,
  embed_dim INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_space ON kb_chunks(space_id);
CREATE INDEX IF NOT EXISTS idx_kb_chunks_doc_idx ON kb_chunks(doc_id, chunk_index);

CREATE VIRTUAL TABLE IF NOT EXISTS kb_chunks_fts USING fts5(
  chunk_id UNINDEXED,
  space_id UNINDEXED,
  segmented_text,
  tokenize = 'unicode61'
);

-- ==================== 4. 业务台账、收款节点与红冲合规 ====================
CREATE TABLE IF NOT EXISTS entity_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  canonical_name TEXT NOT NULL,
  alias_name TEXT NOT NULL UNIQUE,
  entity_type TEXT NOT NULL DEFAULT 'customer' CHECK(entity_type IN ('customer','internal_entity')),
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_name TEXT NOT NULL,
  project_or_product TEXT NOT NULL,
  amount REAL NOT NULL,
  tax_note TEXT NOT NULL DEFAULT '',
  quoted_date TEXT NOT NULL,
  owner_name TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  business_fp TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS expirations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '人员证书',
  expire_date TEXT NOT NULL,
  remind_days INTEGER NOT NULL DEFAULT 30,
  owner_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','renewed','archived')),
  last_reminded_date TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_no TEXT UNIQUE,
  customer_name TEXT NOT NULL,
  project_name TEXT NOT NULL,
  signing_entity TEXT NOT NULL DEFAULT '',
  total_amount REAL NOT NULL,
  sign_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','terminated')),
  source_ref TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 新增：合同分期收款节点表（支撑精准催款与逾期提醒）
CREATE TABLE IF NOT EXISTS contract_milestones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  stage_name TEXT NOT NULL,            -- 如：预付款30% / 方案评审 / 竣工验收
  planned_amount REAL NOT NULL,
  due_date TEXT NOT NULL DEFAULT '',   -- 预计/约定收款日 YYYY-MM-DD
  trigger_condition TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','waived')),
  last_reminded_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_milestones_due ON contract_milestones(status, due_date);

-- 发票表升级：支持 valid / voided(作废) / red_offset(红冲)，不物理删账
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  invoice_no TEXT UNIQUE,
  issuer_entity TEXT NOT NULL DEFAULT '',
  buyer_name TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL,
  issue_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'valid' CHECK(status IN ('valid','voided','red_offset')),
  source_ref TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  receiver_entity TEXT NOT NULL DEFAULT '',
  payer_name TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL,
  pay_date TEXT NOT NULL,
  source_ref TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  business_fp TEXT NOT NULL DEFAULT '', -- payer+amount+pay_date 指纹防重
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 合同实时进度视图（自动剔除 voided 作废发票，增加未收逾期节点数与最早开票账龄）
CREATE VIEW IF NOT EXISTS v_contract_progress AS
SELECT
  c.id, c.contract_no, c.customer_name, c.project_name, c.signing_entity,
  c.total_amount, c.sign_date, c.status, c.source_ref, c.note,
  ROUND(COALESCE((SELECT SUM(i.amount) FROM invoices i WHERE i.contract_id = c.id AND i.status != 'voided'), 0), 2) AS invoiced_amount,
  ROUND(COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.contract_id = c.id), 0), 2) AS paid_amount,
  ROUND(c.total_amount - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.contract_id = c.id), 0), 2) AS unpaid_amount,
  ROUND(COALESCE((SELECT SUM(i.amount) FROM invoices i WHERE i.contract_id = c.id AND i.status != 'voided'), 0)
      - COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.contract_id = c.id), 0), 2) AS invoiced_unpaid,
  CASE WHEN c.total_amount > 0
    THEN ROUND(COALESCE((SELECT SUM(p.amount) FROM payments p WHERE p.contract_id = c.id), 0) * 100.0 / c.total_amount, 1)
    ELSE 0 END AS paid_percent,
  CASE WHEN c.total_amount > 0
    THEN ROUND(COALESCE((SELECT SUM(i.amount) FROM invoices i WHERE i.contract_id = c.id AND i.status != 'voided'), 0) * 100.0 / c.total_amount, 1)
    ELSE 0 END AS invoiced_percent,
  (SELECT COUNT(*) FROM contract_milestones m
   WHERE m.contract_id = c.id AND m.status = 'pending'
     AND m.due_date != '' AND m.due_date < date('now','localtime')) AS overdue_milestone_count,
  COALESCE((SELECT CAST(julianday('now','localtime') - julianday(MIN(i.issue_date)) AS INTEGER)
   FROM invoices i WHERE i.contract_id = c.id AND i.status = 'valid'), 0) AS oldest_invoice_days
FROM contracts c;

-- ==================== 5. 待确认草稿箱（含三层防重标记） ====================
CREATE TABLE IF NOT EXISTS pending_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_origin TEXT NOT NULL CHECK(source_origin IN ('chat','upload','nas_auto')),
  space_id INTEGER REFERENCES mount_spaces(id) ON DELETE SET NULL,
  source_ref TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  business_fp TEXT NOT NULL DEFAULT '',
  duplicate_warning TEXT NOT NULL DEFAULT '', -- 命中已有记录时填写提示，如 "疑似与发票 #12 重复"
  record_type TEXT NOT NULL CHECK(record_type IN ('contract','invoice','payment','quote','expiration','kb_doc')),
  summary TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  candidates_json TEXT NOT NULL DEFAULT '[]',
  suggested_contract_id INTEGER,
  confidence REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','discarded')),
  confirmed_record_id INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_drafts_status ON pending_drafts(status, created_at DESC);

-- ==================== 6. 对话、反馈、加密配置与审计 ====================
CREATE TABLE IF NOT EXISTS chat_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '新对话',
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('user','assistant')),
  content TEXT NOT NULL,
  citations_json TEXT NOT NULL DEFAULT '[]',
  cards_json TEXT NOT NULL DEFAULT '[]',
  draft_id INTEGER REFERENCES pending_drafts(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS qa_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  question TEXT NOT NULL,
  rating TEXT NOT NULL CHECK(rating IN ('up','down')),
  note TEXT NOT NULL DEFAULT '',
  resolved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app_settings (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  base_url TEXT NOT NULL DEFAULT '[https://api.siliconflow.cn/v1](https://api.siliconflow.cn/v1)',
  api_key_enc TEXT NOT NULL DEFAULT '',         -- AES-256-GCM 密文 (iv:tag:cipher)
  chat_model TEXT NOT NULL DEFAULT 'Qwen/Qwen2.5-32B-Instruct',
  vision_model TEXT NOT NULL DEFAULT 'Qwen/Qwen2.5-VL-72B-Instruct',
  embed_model TEXT NOT NULL DEFAULT 'BAAI/bge-m3',
  similarity_threshold REAL NOT NULL DEFAULT 0.52,
  max_ocr_pages_per_file INTEGER NOT NULL DEFAULT 20,
  daily_ocr_page_budget INTEGER NOT NULL DEFAULT 200,
  ocr_pages_today INTEGER NOT NULL DEFAULT 0,
  ocr_budget_date TEXT NOT NULL DEFAULT '',
  ar_aging_alert_days INTEGER NOT NULL DEFAULT 60, -- 开票超 60 天未回款预警阈值
  scan_interval_min INTEGER NOT NULL DEFAULT 3,
  webhook_type TEXT NOT NULL DEFAULT 'none' CHECK(webhook_type IN ('none','wecom','feishu','dingtalk','custom')),
  webhook_url_enc TEXT NOT NULL DEFAULT '',     -- AES-256-GCM 密文
  remind_hour INTEGER NOT NULL DEFAULT 9,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  action TEXT NOT NULL,              -- confirm_draft / void_invoice / delete / role_change / backup
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}', -- 关键变更或删除前快照
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

```

---

## 4. 核心工程契约（6 项新增/升级规范）

### 4.1 全局唯一解析管道与 `parse_cache` 复用（`src/ingest-fs/parser.ts`）

NAS 扫描、网页上传、聊天回形针**全部调用同一个 `parseFileToMarkdown(filePath, opts)**`：

1. 先流式计算 `sha256` 得到 `content_hash`，查 `parse_cache`：
* 命中且 `embed_model` 一致 → **直接返回缓存的 Markdown 与已算好的切片向量**（0 磁盘解析、0 OCR、0 Embedding 费用）。


2. 未命中时按后缀分流：
* Office / CSV → `@firecrawl/anydoc` 直转 Markdown。
* PDF → `@firecrawl/pdf-inspector` 提取文本与表格，拿到 `pages_needing_ocr` 列表：
* 纯文字页直接使用；若存在缺字页且 `opts.allowCloudOcr === true`，检查单文件上限（默认 20 页）与每日预算（默认 200 页），用 `pdftoppm -png -r 150 -f <p> -l <p>` 单页渲染到 `/tmp/teamvault/`，调 `vision_model` 识字后立即删图并拼回对应页码位置。


* 图片（JPG/PNG/WEBP，≤ 6MB）→ 直接调 `vision_model` 提取文本与结构化信息。


3. 解析完成后写入 `parse_cache`。

### 4.2 三层防重入账逻辑（`src/ledger/dedup.ts`）

任何草稿写入 `pending_drafts` 前强制执行防重检测：

1. **文件哈希层**：若 `file_hash` 已存在于同类型正式表（`contracts`/`invoices`/`payments`）或处于 `pending` 状态的 `pending_drafts` 中：
* NAS 自动扫描来源（`nas_auto`）→ **静默跳过不重复建草稿**。
* 人工主动聊天/上传来源 → 允许生成草稿，但标红写入 `duplicate_warning: "该文件此前已处理过（记录 #ID）"`。


2. **唯一票号层**：发票存在 `invoice_no` 或合同存在 `contract_no` 与正式表一致 → 标记强警告并禁止直接覆盖入库（需人工显式放弃或改号）。
3. **业务指纹层**：`payments` 按 `norm(payer_name)|amount|pay_date`、`quotes` 按 `norm(customer_name)|amount|quoted_date` 生成 `business_fp`，命中已有记录时提示「疑似同日同金额重复记录」。

### 4.3 混合检索 + 相邻切片窗口扩展（`src/kb/hybrid-search.ts`）

1. 接收 `allowedSpaceIds`，并行执行 FTS5（`Intl.Segmenter` 分词，Top 20）与内存 Float32 点积（Top 20），按 `1/(60+r1) + 1/(60+r2)` 融合取 Top-6。
2. **窗口扩展**：对 Top-6 中每个命中块 `(doc_id, chunk_index)`，一次性 SQL 批量查出同文档 `chunk_index IN (idx-1, idx+1)` 的相邻文本，按顺序去重拼接为扩展上下文（单条引用上限 1,400 字），解决跨段条款断章取义问题。

### 4.4 原生 SSE 流式对话协议（`POST /api/chat/send`）

当请求头包含 `Accept: text/event-stream` 时，后端以 SSE 流式返回 5 种标准事件：

* `event: status` → `{"step":"routing"|"querying_ledger"|"searching_kb"|"generating","text":"正在查询合同与收款台账..."}`
* `event: draft` → `{"draft": {...}}`（识别为录入意图时直接下发待确认草稿卡并结束）
* `event: meta` → `{"sessionId":1,"citations":[...],"cards":[...]}`（工具查询与检索完成后立刻下发引用与结构化卡片）
* `event: delta` → `{"text":"..."}`（大模型逐段流式输出带 `[1][2]` 的中文总结）
* `event: done` → `{"messageId":42}`（落库完成信号；若出错推送 `event: error`）

**白名单工具集新增能力**：

* `search_contracts` 增加筛选参数：`onlyOverdueMilestones?: boolean`、`onlyInvoicedUnpaid?: boolean`、`signingEntity?: string`。
* `summarize_finance` 增加 `groupBy?: 'none' | 'signing_entity' | 'issuer_entity' | 'receiver_entity'`，一步算清总公司/分公司跨主体账目。
* 新增 `list_overdue_receivables`（需 `can_view_finance`）：同时返回已逾期未收的 `contract_milestones` 与开票超 `ar_aging_alert_days` 天未回款的合同清单。

### 4.5 每日 Webhook 综合预警升级（`src/ops/reminder.ts`）

每日 `remind_hour` 定时聚合三块内容（无预警项则静默不推）：

1. **人员与资质到期**：已过期 / 7 天内 / 30 天内。
2. **合同收款节点逾期**：`status='pending'` 且 `due_date <= 今日 + 7 天`。
3. **已开票超期未回款**：`invoiced_unpaid > 0` 且 `oldest_invoice_days >= ar_aging_alert_days`。

### 4.6 前端新增交互要点（`src/ui/`）

* **顶栏「后台索引抽屉」（`kit/drawer.ts`）**：顶栏右上角常驻轻量状态胶囊（如 `资料同步中 12/48` 或 `索引正常`），点击侧滑打开抽屉，展示各空间扫描进度、今日 OCR 预算消耗进度条、加密跳过或超页待识字文件列表（支持点单条手动识字）。
* **合同页升级（`views/contracts.ts`）**：行展开区升级为 3 栏——`收款节点（可标已收/新增）`、`关联发票（支持标作废/红冲，不再硬删除）`、`实收款明细`；列表高亮「已逾期节点」与「开票超期天数」红标。
* **对话卡片一键导出（`views/home.ts`）**：SSE 逐字流式渲染；业务结果卡片右上角提供「复制表格」「导出 CSV」按钮；支持手机单列响应式。
* **设置页审计表（`views/settings.ts`）**：管理员可见最近 200 条关键操作审计日志（确认入账、发票作废、权限修改、备份下载），并清晰提示备份文件已剥离明文密钥。

---

## 5. 分阶段施工计划与验收标准（Phase 1–5 DoD）

严格按 Phase 1 → Phase 5 顺序推进，每个 Phase 结束必须执行 `npm run build && npm test` 全绿后汇报变更与用例数，再进入下一阶段：

* **Phase 1：安全底座、双维权限、完整台账与防重引擎**
* 落地 `src/perf/`、`src/auth/`（含 `AES-256-GCM` 加密与路径逃逸校验）、`src/ledger/` 全部表/视图/节点/发票红冲/三层防重/白名单跨主体查询与 CSV 导出。
* **DoD**：`tests/security-and-crypto.test.ts` 与 `tests/ledger-and-dedup.test.ts` 全绿（验证密钥不落明文、作废发票不计入 `invoiced_amount`、节点逾期计数准确、重复文件哈希与同发票号被精准拦截）。


* **Phase 2：统一解析管道、`parse_cache` 复用、压缩包与混合窗口检索**
* 落地 `src/ingest-fs/`（`.vaultignore`、zip/7z 防炸弹与防 Zip Slip、`parse_cache` 复用 + `anydoc` + `pdf-inspector` + 缺字页 OCR 预算熔断、3 分钟增量扫描与进度态）与 `src/kb/`（`Intl.Segmenter`、表格续表头、前置过滤 RRF + `±1` 相邻窗口扩展）。
* **DoD**：`tests/parser-and-cache.test.ts` 与 `tests/hybrid-and-window.test.ts` 全绿（验证移动/重命名文件命中 `parse_cache` 0 次重算、Zip Slip `../` 拦截、加密包跳过、长表续表头、1,000 条混合检索 < 10ms 且自动拼出相邻块）。


* **Phase 3：AI 全类型草稿提取、SSE 多轮对话路由与全量 REST API**
* 落地 `src/ai/`（普通 + SSE 流式客户端、统一草稿提取 + 别名自动学习、6 轮上下文 + `[1][2]` 引用路由）与 `src/server/` 全部路由（含压缩包单文件鉴权流式下载）。
* **DoD**：`tests/chat-sse-and-ingest.test.ts` 全绿（验证 SSE 事件序列完整、跨主体汇总与逾期应收工具精度、NAS `both` 模式自动建索引+建草稿、越权访问返回 403/友好提示）。


* **Phase 4：零教程 5 视图内联前端（含 SSE、引用抽屉与顶栏进度抽屉）**
* 落地 `src/ui/` 全部样式、`kit/` 底座与 5 大视图（`home` SSE 流式 + 手机单列 + 卡片导出、`contracts` 节点与红冲、`ledger` 报价/到期/别名、`kb` 空间三模式、`settings` 权限/加密配置/预算/盲区/审计日志）。
* **DoD**：`tests/ui-syntax.test.ts` 全绿（`new vm.Script()` 校验全部内联 JS 0 语法错误、0 外网 CDN、0 工程黑话残留）。


* **Phase 5：综合定时提醒、14 天安全热备与 Docker 交付**
* 落地 `src/ops/{reminder,backup}.ts`（提醒合并证件+逾期节点+超期未回款；热备仅含加密库不含 `.secret.key`）、多阶段 `Dockerfile`、`compose.yaml` 与 `README.md`。
* **Final DoD**：`npm run build && npm test` 100% 全绿；Docker 启动空闲内存 ≤ 60MB；端到端跑通“挂载含 Word/长 Excel/电子发票/扫描 PDF/压缩包的目录 → 0 成本改名复用 → 首页 SSE 流式问答点击引用抽屉下载压缩包内单文件 → 确认入账并验证节点逾期与发票作废”。



```

---

### 直接发给 Coding Agent 的启动指令

在新建的 `teamvault` 仓库根目录放好 `docs/WORK-ORDER-TEAMVAULT.md` 后，直接粘贴以下指令启动：

```markdown
请先完整阅读 `docs/WORK-ORDER-TEAMVAULT.md`，严格按照 Phase 1 → Phase 5 的顺序从零构建 TeamVault 项目。

施工约束：
1. 严守第 1 节全部铁律：AES-256-GCM 独立密钥加密配置、realpath 防路径穿越与 Zip Slip、空间权限检索前置过滤、所有台账必须经 pending_drafts 人工确认入库、单视图 TS 文件 <= 300 行、零外网 CDN。
2. 所有文件解析（NAS 扫描、网页上传、聊天回形针）统一复用 `src/ingest-fs/parser.ts` 与 `parse_cache` 哈希缓存，禁止写重复解析逻辑。
3. 每完成一个 Phase，立即运行 `npm run build && npm test`，全部通过后向我汇报该 Phase 产出文件清单与测试通过数，再继续下一 Phase。
现在开始执行 Phase 1。

```

