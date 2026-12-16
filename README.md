# TeamVault — 企业私有知识库与智能业务台账（v2.1）

TeamVault 是面向 10–20 人企业内部团队的独立 NAS Docker 应用：把公司共享目录（Word / Excel / PPT / PDF / 图片 / 压缩包）自动整理成可检索的知识库，同时用「一句话或一张发票截图」完成合同、发票、收款、报价与到期证件的录入。所有识别结果先进入**待确认草稿箱**，人工确认后才写入正式台账；数据与模型密钥全部留在本地。

---

## 一、v2.1 核心特性

1. **合同分期收款节点 + 发票账龄与作废红冲**
   - 每份合同支持多个收款节点（预付款、评审、验收、质保金等），自动统计「已逾期未收节点数」。
   - 合同进度视图同时给出合同总额、已开票、已回款、未收尾款、已开票未回款与最早开票账龄。
   - 发票支持标记 **作废（voided）/ 红冲（red_offset）**，不做物理删除；作废发票自动从 `invoiced_amount` 中剔除。
2. **三层防重入账 + 跨主体对账**
   - 文件哈希层：同一份文件（含 NAS 多处拷贝）`file_hash` 命中已有正式记录或待确认草稿时拦截 / 标红提示。
   - 唯一票号层：重复的 `invoice_no` / `contract_no` 触发强警告并禁止确认入库，需人工放弃或改号。
   - 业务指纹层：收款按 `付款方 + 金额 + 日期`、报价按 `客户 + 金额 + 报价日期` 归一化生成 `business_fp`，提示疑似重复。
   - 财务汇总原生支持按 **签约主体 / 开票主体 / 收款主体** 交叉对账。
3. **全局唯一解析管道 + `parse_cache` 哈希复用**
   - NAS 扫描、网页上传、聊天回形针全部调用 `src/ingest-fs/parser.ts` 同一入口。
   - 按文件 `content_hash` 缓存 Markdown、OCR 结果与切片向量：文件改名、移动目录或多处拷贝秒级复用，0 额外解析 / OCR / Embedding 费用。
   - Office / CSV 走 `@firecrawl/anydoc`；PDF 走 `@firecrawl/pdf-inspector`，缺字扫描页在预算内用 `pdftoppm` 渲染后交视觉模型识字，带单文件页数上限与每日总页数预算熔断。
4. **原生 SSE 流式对话 + 相邻切片窗口**
   - `POST /api/chat/send` 在 `Accept: text/event-stream` 时按 `status → (draft) → meta → delta → done` 推送流式事件，实时展示「正在查询台账 / 正在检索文档 / 逐字生成」。
   - 混合检索先按 FTS5 + 向量 RRF 取 Top-6，再自动拼入同文档 `chunk_index ± 1` 的相邻切片（受单条 1,400 字上限约束），减少跨段条款断章取义。
   - 多轮对话携带最近 6 轮上下文，回答带 `[1][2]` 引用，可点击查看原文并下载原件（含压缩包内单文件）。
5. **AES-256-GCM 配置加密 + 路径安全 + 审计日志**
   - `api_key` 与 `webhook_url` 使用独立主密钥（`APP_SECRET` 或 `data/.secret.key`）做 AES-256-GCM 加密后入库，数据库中不落明文，备份不包含密钥文件。
   - 所有文件读取与压缩包解压执行 `realpath` 前缀边界校验，阻断 `../` 路径穿越、Zip Slip 与符号链接逃逸；NAS 挂载强制只读。
   - 确认入账、发票作废 / 红冲、权限调整、热备下载等关键操作写入 `audit_logs`，设置页可查看最近 200 条。
6. **对话卡片一键导出**
   - 对话中的结构化对账卡片支持「复制表格」与「导出 CSV」（UTF-8 BOM，可直接用 Excel 打开）。

---

## 二、技术栈

- **运行时**：Node.js 22 LTS + TypeScript（ESM `NodeNext`，相对 import 必须带 `.js` 后缀）
- **存储**：SQLite（`better-sqlite3`，WAL 模式 + FTS5 全文检索 + 内存向量点积）
- **文档解析**：`@firecrawl/anydoc`、`@firecrawl/pdf-inspector`、`yauzl`（zip）
- **系统轻工具（Docker 镜像内置）**：`p7zip-full`（rar / 7z / tar.gz 解包）、`poppler-utils`（`pdftoppm` 渲染扫描 PDF 页）
- **HTTP 服务**：原生 `node:http`（REST + SSE + 附件流式下载），服务端内联拼装前端（零构建、零外网 CDN、所有 `src/ui/**` 单文件 ≤ 300 行）
- **测试**：`vitest`（Node 环境）

---

## 三、目录结构

```text
TeamVault/
├── src/
│   ├── index.ts        # 入口：密钥加载、DB 初始化、HTTP 服务、定时任务与优雅关闭
│   ├── perf/           # SQLite PRAGMA、流式写盘、LRU+TTL 缓存、并发信号量
│   ├── auth/           # AES-256-GCM 加密、scrypt 密码、HttpOnly 会话、权限与路径边界
│   ├── ingest-fs/      # 唯一解析管道、parse_cache、.vaultignore、压缩包安全、扫描器
│   ├── kb/             # 知识库 DAO、中文分词、切块、混合检索、示例模板
│   ├── ledger/         # 台账 DDL/视图、三层防重、合同匹配、白名单查询、草稿、CSV 导出
│   ├── ai/             # LLM 客户端（JSON/SSE/Vision/Embedding）、提示词、草稿提取、对话路由
│   ├── ops/            # 定时运维：每日综合预警 Webhook（reminder.ts）、滚动热备（backup.ts）
│   ├── server/         # 原生 HTTP 路由、SSE、multipart 流式上传、routes/*
│   └── ui/             # 服务端内联前端：styles/、kit/、views/（单文件 ≤ 300 行）
├── tests/              # vitest 测试（7 个测试文件 + ops 测试）
├── docs/
│   ├── HELP.md         # 应用内使用说明（顶栏「? 帮助」读取，服务端按 is_admin 裁剪）
│   └── WORK-ORDER-TEAMVAULT.md
├── data/               # 运行时数据目录（Docker 卷挂载点，不提交仓库）
├── Dockerfile
├── compose.yaml
├── .env.example
├── package.json / tsconfig.json / vitest.config.ts
└── README.md / AGENTS.md
```

---

## 四、快速开始（本机）

前置：Node.js ≥ 22、npm；Windows 本机无需安装 `7z` / `pdftoppm`（缺二进制时会优雅降级 / 跳过，Docker 镜像内已内置）。

```bash
npm ci
npm run build
npm test
npm run dev            # 开发模式（tsx watch）
# 或
node dist/index.js     # 生产启动
```

启动后打开 <http://localhost:3800>。

- 默认初始管理员：`admin` / `admin123456`（来自 `compose.yaml` 与 `.env.example` 预设）。
  本机直接运行且未设置 `INIT_ADMIN_PASS` 时，代码内兜底密码为 `admin123`；建议先复制 `.env.example` 为 `.env` 并设置自己的初始密码。
- 初始管理员只在数据库中不存在对应用户时创建一次。
- **首次登录后请立即在「团队与设置 → 修改密码」中改密。**

---

## 五、环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DATA_DIR` | `./data`（容器内 `/app/data`） | 数据目录：SQLite 主库、`blobs/`、`backups/`、`.secret.key` |
| `PORT` | `3800` | HTTP 服务监听端口 |
| `INIT_ADMIN_USER` | `admin` | 首次初始化数据库时创建的管理员用户名 |
| `INIT_ADMIN_PASS` | Compose / `.env.example` 预设 `admin123456` | 初始管理员密码；首登后立即修改 |
| `APP_SECRET` | 空 | 可选加密主密钥；不设则自动生成 `data/.secret.key`，**务必与数据备份分开保存** |
| `HELP_MD_PATH` | `docs/HELP.md`（容器内 `/app/docs/HELP.md`） | 使用说明 Markdown 路径（顶栏「? 帮助」） |
| `TZ` | `Asia/Shanghai` | 时区，影响定时提醒、热备与账龄日期计算 |
| `NODE_OPTIONS` | `--max-old-space-size=192 --dns-result-order=ipv4first` | 限制堆上限并优先 IPv4 |

> 可选：`SEVEN_ZIP_BIN` / `PDFTOPPM_BIN` 可显式指定 7z、pdftoppm 可执行文件路径（默认从 `PATH` 查找）。

---

## 六、Docker / Docker Compose 部署

```bash
cp .env.example .env        # 按需修改初始管理员密码、APP_SECRET、宿主机挂载路径
docker compose up -d --build
docker compose ps           # 查看健康状态（healthy 即可访问）
docker compose logs -f teamvault
```

访问 `http://<NAS IP>:3800`。

- **健康检查**：镜像内置 `HEALTHCHECK`，每 30s 请求 `GET /api/health`（超时 5s，连续 3 次失败标记 unhealthy，启动宽限 20s）；`compose.yaml` 中同样声明。
- **数据卷**：`./data:/app/data`（持久化 SQLite、blobs、backups 与 `.secret.key`）。
- **低内存**：`NODE_OPTIONS="--max-old-space-size=192 --dns-result-order=ipv4first"`，启动参数与镜像内一致。

### NAS 只读挂载示例

在 `compose.yaml` 的 `volumes:` 中取消注释并按实际宿主机路径修改，容器内路径**一律 `:ro` 只读挂载**：

```yaml
    volumes:
      - ./data:/app/data
      - /volume1/公司公共资料:/mnt/nas/public:ro
      - /volume1/项目资料:/mnt/nas/projects:ro
      - /volume1/财务票据:/mnt/nas/finance:ro
```

修改后需 `docker compose up -d` 重建容器，并以管理员身份进入「资料与知识库 → NAS 挂载空间」，按容器内路径（如 `/mnt/nas/projects`）登记空间并选择工作模式。

### 挂载空间三模式

| 模式 | 说明 | 适用目录 |
| --- | --- | --- |
| `仅查资料`（`kb_only`） | 只做解析、切片与混合检索索引，不生成台账草稿 | 制度、产品资料、公共文档 |
| `自动识别入账`（`ledger_inbox`） | 只嗅探合同 / 发票 / 收款 / 报价 / 到期证件并生成**待确认草稿**，不建知识库索引 | 财务票据、合同归集目录 |
| `资料与入账双开启`（`both`） | 同时建知识库索引与待确认草稿 | 综合项目目录 |

每个空间还可单独关闭「允许云端识字」并设置「局域网路径前缀」（供前端一键复制原文件路径）。

### `.vaultignore`

在挂载目录任意层级放置 `.vaultignore` 文件即可排除不想同步的目录或文件，语法为 gitignore 语义子集：`#` 注释、空行、`!` 反选、结尾 `/` 仅目录、前导 `/` 锚定、`*` 与 `**`。系统默认忽略 `~$*`、`.DS_Store`、`Thumbs.db`、`node_modules/`、`.git/` 与 `.vaultignore` 自身。

---

## 七、权限模型

双维权限：**空间授权** + **功能开关**，全部在后端校验。

- **空间授权（`user_spaces`）**：成员只能访问被勾选空间的文档。混合检索在 FTS5 / 向量查询执行前先按 `allowedSpaceIds` 前置过滤；文件预览 / 下载与压缩包内单文件抽取同样二次校验空间权限。
- **5 项功能开关**：
  | 开关 | 说明 |
  | --- | --- |
  | 管理员（`is_admin`） | 成员管理、AI 与预算设置、Webhook、备份与审计日志 |
  | 查看合同收款（`can_view_finance`） | 访问合同与收款页面、财务汇总、逾期应收工具 |
  | 查看全部报价（`can_view_all_quotes`） | 不勾选时只能看到本人录入的报价（行级隔离） |
  | 审核台账（`can_edit_ledger`） | 确认 / 丢弃草稿以及录入、修改台账数据 |
  | 管理知识库（`can_manage_kb`） | 维护知识文档、挂载空间与触发扫描 |

## 八、使用说明（界面导览）

- 顶栏：左侧导航、右上角常驻「索引状态」胶囊（点击展开后台扫描 / OCR 进度抽屉）、「**? 帮助**」（读取 `docs/HELP.md`，由服务端按 `is_admin` 裁剪 `<admin-only>` 区块）、用户信息。
- **对话与记账**（默认首页 `#/home`）：像聊天一样查制度 / 台账；一句话或回形针上传记一笔；SSE 逐字输出；引用徽章 `[1][2]` 打开右侧原文抽屉；卡片支持复制表格 / 导出 CSV；手机端单列自适应。
- **合同与收款**（`#/contracts`，需查看合同收款权限）：汇总卡、双色进度条、逾期节点与开票超期红标；展开合同可维护收款节点、关联发票（作废 / 红冲）与实收款明细；支持 CSV 对账导出。
- **报价与到期**（`#/ledger`）：客户报价（行级隔离）、人员与资质到期（三色预警 + 一键续期）、客户别名库。
- **资料与知识库**（`#/kb`）：网页知识文档 CRUD 与示例模板；管理员管理 NAS 挂载空间、扫描状态与单文件手动识字。
- **团队与设置**（`#/settings`）：修改密码；管理员可见成员与权限、AI 模型与识字预算 / 连通性测试、Webhook 与提醒时间、最近备份与下载、知识盲区看板、操作审计日志。

---

## 九、安全与数据

- **配置加密**：`api_key`、`webhook_url` 使用 AES-256-GCM 加密落库（密文格式 `v1:iv:tag:cipher`），API 返回脱敏值。主密钥来自 `APP_SECRET` 派生或首次自动生成的 `data/.secret.key`（权限 600），**不写入 SQLite，也不进入任何备份文件**。
- **人工确认闭环**：任何来源（聊天、上传、NAS 自动扫描）识别的台账都先写入 `pending_drafts`，确认后才写入正式表；确认后 10 秒内支持撤销。
- **不做裸 SQL**：自然语言查询只允许调用白名单工具函数，后端全部参数化查询。
- **路径与压缩包安全**：文件读取与解压强制 `realpath` 前缀边界校验，防 `../` 穿越、Zip Slip 与符号链接逃逸；压缩包带大小限制与加密包跳过；临时文件仅落 `/tmp/teamvault` 且用完即删；NAS 挂载 `:ro`。
- **审计**：确认入账、发票作废 / 红冲、权限变更、下载备份等写入 `audit_logs`。

---

## 十、定时任务

| 任务 | 频率 | 说明 |
| --- | --- | --- |
| NAS 增量扫描 | 每 3 分钟（可在设置 `scan_interval_min` 调整） | 扫描启用的挂载空间，新增 / 修改文件走统一解析管道；进度可通过顶栏抽屉查看 |
| 每日综合预警检查 | 每 15 分钟轮询一次，到 `remind_hour`（默认 9 点）当日仅推送一次 | 合并三块内容：① 人员与资质到期（已过期 / 7 天内 / 30 天内）② 已逾期或 7 天内到期的收款节点 ③ 开票超过 `ar_aging_alert_days`（默认 60 天）仍未回款的合同；无预警项则静默不推 |
| 数据库热备 | 每日 03:00 | SQLite 在线热备到 `data/backups/`，滚动保留最近 14 份，**不包含 `.secret.key`** |

Webhook 支持：企业微信（`wecom`）、飞书（`feishu`）、钉钉（`dingtalk`）与自定义（`custom`），在「团队与设置」中配置并可发送测试消息。

---

## 十一、数据目录结构

```text
data/
├── teamvault.sqlite    # 唯一主库（WAL 模式：运行时同时出现 -wal / -shm，属正常现象）
├── blobs/              # 上传文件与解析原件的内容寻址存储（按 sha256 去重）
├── backups/            # 每日 03:00 自动热备 teamvault-*.sqlite（保留 14 份）
└── .secret.key         # 自动生成的 AES 主密钥（若设置了 APP_SECRET 则不使用）
```

> ⚠️ 备份恢复或迁移时：`teamvault.sqlite`（或 `backups/` 中的热备）与 `.secret.key` **必须分开保管**。只拿到数据库拿不到密钥，已加密的 API Key / Webhook 无法解密，需要重新填写。

---

## 十二、测试

```bash
npm test        # vitest run
npm run build   # tsc 编译到 dist/
```

测试位于 `tests/`（vitest，`pool: forks`），全部使用本地临时目录与注入的 mock `fetchImpl`，不访问外网：

| 测试文件 | 覆盖范围 |
| --- | --- |
| `security-and-crypto.test.ts` | AES-256-GCM、独立密钥文件、敏感配置加密落库与脱敏、scrypt 密码、HttpOnly 会话、空间授权与功能开关、路径穿越 / Zip Slip / 软链逃逸拦截 |
| `ledger-and-dedup.test.ts` | 完整 DDL 初始化、`v_contract_progress` 金额精度、节点逾期计数、三层防重（文件哈希 / 唯一票号 / 业务指纹）、草稿确认与 10 秒撤销、别名学习与合同打分、跨主体汇总、报价行级隔离、CSV 导出、审计日志 |
| `parser-and-cache.test.ts` | 统一解析管道与 `parse_cache` 移动文件 0 成本复用、PDF 缺字页 OCR 与预算熔断、`.vaultignore` 规则、压缩包防炸弹 / 防 Zip Slip / 加密包跳过、NAS 扫描器 |
| `hybrid-and-window.test.ts` | `Intl.Segmenter` 分词、标题栈与长表续表头、权限前置过滤、FTS5 + 向量 RRF、相邻切片 ±1 窗口扩展与字数上限、1,000 条切片检索 < 10ms |
| `chat-sse-and-ingest.test.ts` | 认证与权限、全类型草稿提取与三层防重、上传解析与缓存复用、NAS 三模式扫描、SSE 事件序列、多轮上下文、裸 SQL 防护、逾期应收与跨主体精度、确认 / 撤销 / 发票作废、附件下载鉴权、配置加密与审计 |
| `help-api.test.ts` | `GET /api/help` 按登录身份裁剪管理员区块、未登录 401 |
| `ui-syntax.test.ts` | `node:vm` 校验内联脚本 0 语法错误、0 外网 CDN、0 工程黑话、路由 / SSE / 抽屉交互约束、`src/ui/**` 单文件 ≤ 300 行 |
| 定时运维测试（如有补充） | 每日提醒聚合（到期证件 / 逾期节点 / 超期未回款）、Webhook 推送、热备滚动保留与密钥隔离 |

---

## 十三、常见问题 / 故障排查

- **页面提示权限不足 / 看不到合同**：合同与收款属于财务敏感数据，需管理员在「团队与设置 → 成员与权限」开通「查看合同收款」；知识库资料还需为该成员勾选对应挂载空间，否则检索前置过滤不会返回该空间内容，附件下载也会返回 403。
- **NAS 文件搜不到**：确认 ① `compose.yaml` 已挂载该目录且容器内路径带 `:ro`；② 已在「资料与知识库 → NAS 挂载空间」登记容器内路径并启用；③ 目录内没有 `.vaultignore` 误排除；④ 顶栏「索引状态」抽屉中是否显示扫描完成 / 加密跳过 / 超页待识字。
- **Docker 内解析不了 rar / 7z / 扫描 PDF？**：官方镜像已内置 `p7zip-full` 与 `poppler-utils`。本机（Windows）直接运行缺少这两个二进制时会优雅降级（压缩包或扫描页被跳过），属预期行为；需要完整能力请使用 Docker 部署。
- **Webhook 收不到提醒**：① 确认「团队与设置」中已选择类型、填入地址并点「发送测试提醒」；② 检查 `remind_hour` 设置，服务每 15 分钟轮询一次，当天到点后只推一次；③ 没有预警项（无到期证件、无逾期节点、无超期未回款发票）时静默不推属正常；④ 检查容器网络能否访问企业微信 / 飞书 / 钉钉域名；⑤ 地址与 API Key 使用主密钥加密，若更换或丢失 `APP_SECRET` / `.secret.key`，需重新填写。
- **备份恢复步骤**：
  1. `docker compose down` 停止服务；
  2. 备份现有 `data/` 目录（至少 `teamvault.sqlite`、`blobs/`、`.secret.key`）；
  3. 用最新的 `data/backups/teamvault-*.sqlite` 替换 `data/teamvault.sqlite`，并删除旧的 `teamvault.sqlite-wal`、`teamvault.sqlite-shm`；
  4. 确保原 `.secret.key`（或相同的 `APP_SECRET`）保留不变——换用新密钥会导致已存 API Key / Webhook 无法解密；
  5. `docker compose up -d`，查看 `docker compose ps` 为 healthy 后登录验证。
- **首次登录后忘记改密 / 需要重置管理员密码**：停止服务后删除 `data/teamvault.sqlite` 会丢失数据（不推荐）；请通过管理员账号在「团队与设置」中重置成员密码。若已有管理员可登录，直接修改自身密码即可。
- **健康检查一直 unhealthy**：查看 `docker compose logs teamvault`；确认 3800 端口未被占用、`data/` 目录容器内可写；健康检查使用 `node fetch http://127.0.0.1:3800/api/health`，不依赖 `curl`。
- **内存占用偏高**：镜像默认 `NODE_OPTIONS="--max-old-space-size=192"`；空闲内存目标 ≤ 60MB，若同时上传大量文件解析，峰值可到 ~150MB，属预期范围。
