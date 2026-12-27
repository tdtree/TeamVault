# AGENTS.md — TeamVault 项目导航地图

## 核心目标
面向 10–20 人团队的 NAS Docker 知识库 + 智能业务台账（v2.1）：文档解析入知识库、AI 提取待确认台账、合同分期/发票账龄/到期提醒，全本地零外网依赖。

## 运行环境与入口
- Node 22+、TypeScript ESM `NodeNext`；**相对 import 必须带 `.js` 后缀**。
- 入口：`src/index.ts`（密钥加载 → DB → HTTP 服务 → 定时任务 → 优雅关闭）。
- 命令：`npm run build` / `npm test` / `npm run dev` / `npm start`（`node dist/index.js`）。
- 环境变量：`DATA_DIR`（数据/主库/blobs/backups/.secret.key）、`PORT`（3800）、`INIT_ADMIN_USER`/`INIT_ADMIN_PASS`（首启管理员，首登改密）、`APP_SECRET`（可选主密钥）、`HELP_MD_PATH`、`TZ`、`NODE_OPTIONS`。
- 定时任务：每 3 分钟 NAS 增量扫描；每 15 分钟轮询、到 `remind_hour` 每日推综合预警 Webhook 一次；每日 03:00 热备保留 14 份。

## 文件夹职责（★ = 高频修改区）
- ★ `src/ledger/` 台账 DDL/视图、三层防重、合同匹配、白名单查询、草稿确认/撤销、CSV 导出。
- ★ `src/ops/` 每日综合预警（reminder）与滚动热备（backup）。
- ★ `src/auth/` AES-256-GCM 加密、scrypt 密码、HttpOnly 会话、权限与路径边界。
- ★ `src/ingest-fs/` 全局唯一解析管道（parser）+ `parse_cache`、`.vaultignore`、压缩包安全、扫描器。
- ★ `src/ai/` LLM 客户端（JSON/SSE/Vision/Embedding）、提取提示词、草稿生成、对话路由。
- `src/kb/` 知识库 DAO、分词、切块、混合检索（权限前置 + RRF + ±1 窗口）。
- `src/perf/` SQLite PRAGMA、流式写盘、LRU/TTL 缓存、并发信号量。
- `src/server/` 原生 `node:http` 路由、SSE、multipart 上传、附件鉴权下载；`routes/` 18 个模块。
- `src/ui/` 服务端内联零构建前端（`styles/` `kit/` `views/`），**单文件 ≤ 300 行**，0 外网 CDN、0 工程黑话。
- `tests/` vitest 测试；`docs/HELP.md` 应用内帮助（`<admin-only>` 按 `is_admin` 裁剪）；根目录 `compose.yaml` `.env.example` `Dockerfile`。

## 专属数据与安全约束
- 红线：AI 默认不直写正式台账，一律先入 `pending_drafts` 人工确认；仅管理员显式开启 `ai_auto_commit_ledger` 时，字段齐全且无重复警告的单据才经 `confirmDraft` 自动入账（留痕 `ai_auto` 可审计）并同步导出 Excel 至独立专用目录 `data/ai-ledger/`（绝不覆盖 `:ro` 挂载原文件）；禁止生成/执行裸 SQL，仅白名单工具 + 参数化查询。
- 权限前置：混合检索先按 `allowedSpaceIds` 过滤；下载/压缩包单文件抽取/对话工具均后端二次校验空间与 5 项功能开关（`is_admin`、`can_view_finance`、`can_view_all_quotes`、`can_edit_ledger`、`can_manage_kb`）；报价行级隔离。
- 密钥隔离：`api_key`/`webhook_url` AES-256-GCM 加密入库；密钥来自 `APP_SECRET` 或 `data/.secret.key`，**严禁进 SQLite 或备份**，备份恢复需分开保存。
- 解析统一走 `src/ingest-fs/parser.ts` + `parse_cache`（按 `content_hash` 复用），禁止另起重复解析逻辑。
- 路径安全：所有文件读取/解压强制 `realpath` 前缀校验，防 `../`、Zip Slip、软链逃逸；NAS 挂载只读 `:ro`；临时文件仅 `/tmp/tv-work`（容器 tmpfs，可通过 `TV_TMP_DIR` / `TMPDIR` 配置）且用完即删；按需热备落盘 `data/backups/`。
- 发票只作废/红冲不物理删除；作废不计入开票金额；内存红线 `--max-old-space-size=192`。
- 禁止新增 npm 依赖；禁止任何递归删除（`rm -rf` / `del /s` / `Remove-Item -Recurse` 等），删除文件只能逐个明确路径；测试使用独立临时目录，注入 mock `fetchImpl`，绝不访问真实外网。
