结合你当前运行在 `192.168.192.129:3800` 的线上界面现状，先做一轮精准的视觉与交互诊断，再直接给出整合了 **自定义部门板块 + 部门记忆迭代 + 双模型零幻觉路由 + 财务/流水/管理费/证照/Word 合同模板 + `frontend-design` 美学重构** 的完整施工指令书。

---

## 一、 当前线上界面（`192.168.192.129:3800`）的 4 处核心视觉痛点

对照目前首页的实屏渲染，界面功能已通，但明显带有“工程原型”感，美化重构必须精准打掉以下 4 个问题：

1. **系统默认 Emoji 充当图标，缺乏精致感**：左侧导航（[对话与记账](http://192.168.192.129:3800/#/home)、[合同与收款](http://192.168.192.129:3800/#/contracts)、[报价与到期](http://192.168.192.129:3800/#/ledger)、[资料与知识库](http://192.168.192.129:3800/#/kb)、[团队与设置](http://192.168.192.129:3800/#/settings)）及底部附件按钮全部使用系统彩色 Emoji，在不同终端渲染不一且显杂乱 → **全部替换为统一 1.75px 描边的内联线性 SVG 图标**。
2. **“卡片套卡片”的多重边框与中部死白**：首页同时出现「历史会话卡片」「新对话外框」「欢迎语内框」三层嵌套边框，欢迎框与底部输入框之间隔着大片无意义的空白 → **取消多重嵌套边框，改用柔和表面色阶（Surface Layering）分区**，欢迎态垂直居中聚焦，对话态消息流自然舒展。
3. **底部输入舱割裂且缺少核心模式切换**：回形针图标孤立在输入框左侧，缺少「严审查库/查账（零幻觉） vs 常规办公（通用大模型）」双模式入口以及「当前部门板块」选择器 → **重构为一体式圆角悬浮输入舱（Floating Composer）**，顶部放模式与部门轻胶囊，内部左附件右发送，拖入文件时全舱泛起柔和高亮边框。
4. **缺少企业级排版层次与深浅双主题**：纯白底配高饱和默认蓝（`#2563EB`）偏刺眼，金额数字未做等宽对齐，且缺少 OMC 已成熟的深浅主题切换（`theme-toggle.ts`） → **引入现代克制的“精密金融办公风”视觉令牌（温润石板灰底 + 低饱和深海靛主色 + 财务数字 `tabular-nums` + 一键暗黑模式）**。



---

## 二、 完整施工指令书（保存为 `docs/WORK-ORDER-TEAMVAULT-V1.1.md`）

> 注意：由于 TeamVault 已部署在 NAS 上，本指令书严格采用**平滑增量迁移**策略，保留并兼容已有数据库记录与表结构，不做破坏性重建。

```markdown
# TeamVault V3 板块化企业工作台、双模型零幻觉与前端美学重构施工单

> **适用环境**：已有 TeamVault NAS Docker 仓库（平滑增量升级，所有 SQLite 变更必须幂等兼容旧库数据）
> **架构定位**：纯 Node.js 22 + TypeScript + SQLite（WAL + FTS5）+ 服务端内联零构建前端（空闲内存 ≤ 60MB，峰值 ≤ 150MB，0 外部服务、0 外网 CDN）。
> **参考借鉴源**：本地 OMC V6.1 仓库中的 `agent-memory.ts`、`iteration.ts`、`grillme-intake.ts`、`compliance-lint.ts`、`llm-dispatcher.ts`、`ui/kit/theme-toggle.ts`、`section-tips.ts` 思路（仅作设计参考与轻量转译，不引入任何社媒依赖）。

---

## 一、 施工铁律（红线清单）

1. **严格区分双模式，查库查账 0 幻觉**：
   - **严审模式（知识库 & 台账）**：必须经向量 + FTS5 + 可选 Rerank 或白名单参数化 SQL 工具作答；召回低于阈值或台账查无记录时**强制拒答**，严禁编造；所有金额、管理费、账龄、剩余天数 100% 由 SQL 计算，模型仅作转述并附 `[1][2]` 引用溯源。
   - **常规办公模式（通用大模型）**：直连通用对话模型（支持多提供商 Fallback），不受知识库阈值拦截，按需挂载当前板块的 `MEMORY.md` 完成公文、润色、纪要、方案与合同起草。
2. **禁止 AI 盲写正式台账与部门记忆**：票据/流水/合同/证照自动识别结果必须进 `pending_drafts` 人工确认；对话中触发的部门 `MEMORY.md` 更新必须弹出 Diff 确认卡经负责人确认后写入并留存历史快照。
3. **模型多提供商 Fallback + 完整 Endpoint URL 原则**：
   - 对话（Chat）、视觉识字（Vision）、向量（Embedding）、精排（Rerank）均支持配置多个提供商并按顺序自动 Fallback；所有密钥继续走 `AES-256-GCM` 独立加密存库。
   - **严禁后端给 Endpoint URL 自动拼接 `/embeddings`、`/rerank`、`/chat/completions` 等固定后缀**；严格按用户填写的完整 URL 原样请求（仅做 `trim()`），表单旁给出清晰完整地址示例提示。
4. **安全与轻量红线**：NAS 目录严格只读（`:ro`）+ `realpath` 防穿越与 Zip Slip；不接入 WeKnora/CorpDock 重型服务；新引入依赖仅限轻量纯 JS 的 `docxtemplater` + `pizzip`（用于保版式 Word 合同填充）。
5. **前端工程红线**：延续 `src/ui/` 服务端内联零构建架构，单 TS 文件 ≤ 300 行；**全站 0 系统 Emoji 图标**（统一使用 1.75px 线性内联 SVG）；通过 `node:vm` 语法校验、0 外网 CDN、0 工程黑话。

---

## 二、 自定义板块（Department）插件化架构

取消写死的业务菜单，将系统升级为**元数据驱动的部门板块引擎**，管理员可随时新增、排序、启停任意板块（如未来新增“法务部”“分公司专区”）：

### 2.1 开箱预置 4 大板块与可插拔台账插件

系统内置以下 **10 个原子业务插件**，每个板块可自由勾选挂载（多板块可共享同一底层数据源，前端按当前用户权限过滤展示）：

| 预设板块 (`code`) | 默认挂载插件 (`enabled_plugins_json`) | 核心业务场景 |
| :--- | :--- | :--- |
| **财务部 (`finance`)** | `contracts`, `invoices`, `bank_flows`, `branch_fees`, `registered_staff`, `company_certs` | 合同/收款节点/发票红冲与账龄、对公流水导入与自动核销、分公司管理费计提与实收、跨主体对账 |
| **设计部 (`design`)** | `kb_docs`, `nas_spaces`, `doc_templates` | 技术标准/图集/方案库只读同步、压缩包直读、表格续表头检索、出图审图盖章规范记忆 |
| **业务部 (`business`)** | `quotes`, `aliases`, `contract_drafter`, `contracts` | 客户主体别名、历史报价防报错、按 Word 模板交互起草合同并一键转财务草稿 |
| **综合部 (`admin_ops`)** | `company_certs`, `registered_staff`, `employees`, `kb_docs`, `cert_packager` | 营业执照与资质年检、注册人员证照期限管理、员工劳动合同与档案、制度库、投标证照一键带水印打包 |

### 2.2 部门独立记忆文件（`MEMORY.md`）与日常迭代机制
* **物理位置**：`data/departments/<code>/MEMORY.md`（例如 `data/departments/finance/MEMORY.md`）。首次初始化按 4 大板块生成精简结构化引导模板（如结算口径、常用抬头、审批红线、常用续期提前量）。
* **在位查看与编辑**：每个板块顶部均有「部门记忆」入口，点击展开全文预览，授权成员/负责人可原地编辑并自动写入 `department_memory_history` 历史表，支持一键对比 Diff 与回滚。
* **对话中自然迭代（HITL 确认）**：用户在某板块对话中表达“记住：以后……”“更正一下……”或纠正 AI 回答时，系统识别出记忆更新意图，生成**「部门记忆更新建议卡」**（展示新增/修改行 Diff），点击「确认迭代」后合并落盘 `MEMORY.md`；每次在该板块提问或起草文档时自动注入（上限 3,000 字符）。

---

## 三、 SQLite 增量表结构（幂等迁移）

在现有 `data/teamvault.sqlite` 上新增以下表，现有 `contracts`/`invoices`/`payments`/`quotes`/`expirations`/`kb_*` 完整保留：

```sql
-- 1. 自定义部门板块表
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,               -- 例: finance / design / business / admin_ops / custom_xxx
  name TEXT NOT NULL,                      -- 显示名: 财务部 / 设计部 / ...
  icon TEXT NOT NULL DEFAULT 'folder',     -- 对应内置 SVG 图标键名
  description TEXT NOT NULL DEFAULT '',
  enabled_plugins_json TEXT NOT NULL DEFAULT '["kb_docs"]',
  nas_space_ids_json TEXT NOT NULL DEFAULT '[]', -- 绑定的 NAS 挂载空间 ID 列表
  memory_file_path TEXT NOT NULL,          -- 相对路径 departments/<code>/MEMORY.md
  sort_order INTEGER NOT NULL DEFAULT 10,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

-- 用户-板块可见与管理权限关联表
CREATE TABLE IF NOT EXISTS user_departments (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  can_edit_memory INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, department_id)
);

-- 2. 部门记忆迭代历史表（支撑 Diff 对比与一键回滚）
CREATE TABLE IF NOT EXISTS department_memory_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  content_md TEXT NOT NULL,
  change_summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','chat_iteration','rollback')),
  edited_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 3. 银行对公流水与智能核销表（财务部）
CREATE TABLE IF NOT EXISTS bank_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_no TEXT UNIQUE,                       -- 银行流水号（唯一防重导入）
  account_name TEXT NOT NULL DEFAULT '',   -- 本方账户（如总公司公户/分公司户）
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  amount REAL NOT NULL,
  counterparty_name TEXT NOT NULL,         -- 对方户名
  tx_date TEXT NOT NULL,                   -- YYYY-MM-DD
  summary TEXT NOT NULL DEFAULT '',        -- 银行摘要/附言
  reconcile_status TEXT NOT NULL DEFAULT 'unmatched'
    CHECK(reconcile_status IN ('unmatched','matched','ignored')),
  reconcile_type TEXT NOT NULL DEFAULT ''
    CHECK(reconcile_type IN ('','contract_payment','branch_fee','other_expense')),
  linked_record_id INTEGER,                -- 关联 payments.id 或 branch_management_fees.id
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bank_tx_status ON bank_transactions(reconcile_status, tx_date DESC);

-- 4. 分公司管理费台账（财务部）
CREATE TABLE IF NOT EXISTS branch_management_fees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  branch_name TEXT NOT NULL,               -- 分公司名称
  period_label TEXT NOT NULL,              -- 周期，如 "2026年度" / "2026-Q4" / 或关联项目名
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  calc_rule TEXT NOT NULL DEFAULT '',      -- 计提说明，如 "合同额 3%" 或 "固定年费 5 万"
  receivable_amount REAL NOT NULL,         -- 应收管理费
  received_amount REAL NOT NULL DEFAULT 0, -- 实收管理费
  due_date TEXT NOT NULL DEFAULT '',       -- 约定缴纳日 YYYY-MM-DD
  status TEXT NOT NULL DEFAULT 'unpaid' CHECK(status IN ('unpaid','partial','paid','waived')),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_branch_fee_branch ON branch_management_fees(branch_name, status);

-- 5. 企业营业执照与资质证书表（财务部/综合部共用）
CREATE TABLE IF NOT EXISTS company_certs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cert_name TEXT NOT NULL,                 -- 如：营业执照（正本）、建筑工程设计甲级资质
  cert_category TEXT NOT NULL DEFAULT '资质证书', -- 营业执照 / 资质证书 / 安全许可 / 开户许可 / 其他
  cert_no TEXT NOT NULL DEFAULT '',
  holder_entity TEXT NOT NULL DEFAULT '',  -- 所属公司/分公司主体
  issue_date TEXT NOT NULL DEFAULT '',
  expire_date TEXT NOT NULL DEFAULT '',    -- 长期有效可留空
  remind_days INTEGER NOT NULL DEFAULT 60,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','renewing','expired','archived')),
  source_ref TEXT NOT NULL DEFAULT '',     -- 扫描件原件（支持一键打包）
  note TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- 6. 注册人员资料与期限管理表（财务部/综合部共用）
CREATE TABLE IF NOT EXISTS registered_staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_name TEXT NOT NULL,
  id_card_masked TEXT NOT NULL DEFAULT '', -- 脱敏身份证号或后四位
  specialty TEXT NOT NULL,                 -- 注册专业/等级，如 一级注册建筑师 / 一级结构 / 注册消防
  cert_no TEXT NOT NULL DEFAULT '',
  reg_unit TEXT NOT NULL DEFAULT '',       -- 注册所在主体（总公司/分公司）
  social_security_status TEXT NOT NULL DEFAULT '', -- 社保状态备注
  contract_start TEXT NOT NULL DEFAULT '',
  contract_end TEXT NOT NULL DEFAULT '',   -- 聘用/注册到期日 YYYY-MM-DD
  continuing_edu_due TEXT NOT NULL DEFAULT '', -- 继续教育到期日 YYYY-MM-DD
  remind_days INTEGER NOT NULL DEFAULT 60,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','renewing','inactive')),
  attachments_json TEXT NOT NULL DEFAULT '[]', -- 多份扫描件 source_ref 数组（注册证/职称证/毕业证）
  note TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reg_staff_due ON registered_staff(status, contract_end);

-- 7. 企业员工合同与人事档案表（综合部）
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  emp_name TEXT NOT NULL,
  department_code TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  hire_date TEXT NOT NULL DEFAULT '',
  probation_end TEXT NOT NULL DEFAULT '',  -- 试用期截止日
  contract_start TEXT NOT NULL DEFAULT '',
  contract_end TEXT NOT NULL DEFAULT '',   -- 劳动合同到期日 YYYY-MM-DD
  remind_days INTEGER NOT NULL DEFAULT 45,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','probation','resigned')),
  attachments_json TEXT NOT NULL DEFAULT '[]', -- 劳动合同/身份证/入职表扫描件
  note TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_employees_due ON employees(status, contract_end);

-- 8. Word 合同与办公模板库（业务部/综合部）
CREATE TABLE IF NOT EXISTS doc_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  name TEXT NOT NULL,                      -- 如：标准建筑设计合同模板（2026版）
  category TEXT NOT NULL DEFAULT '业务合同', -- 业务合同 / 劳动合同 / 授权委托 / 内部公文
  file_blob_path TEXT NOT NULL,            -- .docx 原件路径
  variables_json TEXT NOT NULL DEFAULT '[]', -- 自动解析出的 {变量名} 列表与中文提示
  sample_values_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

```

---

## 四、 核心功能模块规格

### 4.1 多提供商模型配置 + 自动 Fallback + 完整 URL（`src/ai/llm-client.ts`）

* 将 `app_settings` 模型配置平滑升级为 V2 JSON 结构（同时自动迁移旧单商配置）：
* `chatProviders[]`、`visionProviders[]`、`embedProviders[]`、`rerankProviders[]`（每项含 `id, name, endpointUrl, apiKeyEnc, model, enabled, timeoutMs`）。


* **URL 零猜测**：调用 `fetch(provider.endpointUrl, ...)` 原样发送，绝不拼接后缀。前端表单提供单行紧凑列表（`主 / 备1 / 备2`）与折叠编辑区，地址栏下方附明确示例提示（对话 `.../v1/chat/completions`、向量 `.../v1/embeddings`、精排 `.../v1/rerank` 或 `.../reranking`）。
* **顺序 Fallback**：遇到网络错、超时、`408/429/5xx` 或非法响应体时自动切至下一个启用提供商，全失败才吐出各提供商的详细排障信息（`name / endpointUrl / httpStatus / errorDetail`）。

### 4.2 双模式对话路由与零幻觉防护（`src/ai/chat-router.ts`）

* 对话接口 `POST /api/chat/send` 新增参数：`chatMode: 'strict_kb' | 'general_office' | 'auto'`、`departmentId?: number`、`useDeptMemory?: boolean`。
* **严审模式（`strict_kb`）**：
* 扩展白名单工具集，新增：`search_bank_flows`、`search_branch_fees`、`search_company_certs`、`search_registered_staff`、`search_employees`、`list_all_expirations`（汇总 5 类到期红灯）。
* 知识库检索召回最高分低于阈值且无台账工具命中时，直接返回明确拒答文案，严禁自由发挥。


* **常规办公模式（`general_office`）**：
* 跳过知识库拒答拦截，按需注入当前板块 `MEMORY.md`，支持写公文、总结、邮件、翻译、合同条款润色。


* **知识库全文查看、在位编辑与单块微调**：
* 点击任意网页文档直接展开宽敞全文视图，顶部一键「在位编辑」保存更新。
* 借鉴 WeKnora：在切片预览气泡上支持管理员点击「微调本块」修正解析偏斜的表格/OCR 切片（`PUT /api/kb/chunks/:id`）并自动重算该块向量与 FTS5 索引。



### 4.3 按 Word 模板智能写合同（`src/ledger/contract-drafter.ts`）

* **自动扫描变量**：上传 `.docx` 模板后，用 `pizzip` + `docxtemplater` 自动解析文档中全部 `{变量名}`（如 `{甲方全称}`、`{合同金额}`、`{金额大写}`、`{付款节点}`、`{签约日期}`）存入 `doc_templates.variables_json`。
* **交互式追问补全（借鉴 OMC `grillme-intake.ts`）**：
* 员工选定模板后输入一句话（如“给城投写一份商业改造设计合同，总价 45 万，分 3 期付”）。
* 后端结合 `entity_aliases` 补全甲方全称、结合业务部 `MEMORY.md` 补全默认违约/开票条款、自动把阿拉伯数字转成标准财务中文大写金额（`肆拾伍万元整`）；仅对确实缺失的关键变量返回简短补全表单或追问。


* **出库合规核验（借鉴 OMC `compliance-lint.ts`）**：导出前自动核验必填变量无残留 `{...}`、小写与大写金额一致、分期节点金额之和等于合同总额。
* **一键成品 + 联动财务**：直接流式下载保留完整原版式的 `.docx` 合同文件，并附带一键「同步生成待确认合同草稿」推给财务部。

### 4.4 银行流水导入自动核销 & 证照一键打包

* **银行流水核销（`POST /api/bank-flows/import` & `/reconcile`）**：上传银行导出的 Excel/CSV，用 `@firecrawl/anydoc` 解析并按 `tx_no` 去重入库；对每条未核销入账，自动用客户别名 + 金额匹配未结清合同或分公司管理费给出候选推荐，财务一键「确认核销」自动写入 `payments` 或更新 `branch_management_fees.received_amount`。
* **综合到期预警总引擎（`src/ops/reminder.ts`）**：每日定时 Webhook 与首页预警条统一聚合 5 类红灯：① 注册人员证照/续教到期 ② 企业执照与资质年检 ③ 员工劳动合同/试用期到期 ④ 合同分期节点逾期 ⑤ 已开票超期未回款。
* **投标证照一键打包（`POST /api/certs/pack-zip`）**：勾选营业执照、资质证与多名注册人员扫描件，可选填写用途水印文案（如“仅限 XX 项目投标使用”），后端流式打包 ZIP 供下载（权限校验防越权）。

### 4.5 固定回归测试集（借鉴 OMC `15 条回归测试样本.md`）

* 在 `tests/regression-qa.test.ts` 中固化 15 条典型企业回归样本（覆盖：精准合同尾款、已开票未回款、分公司管理费欠缴、注册人员 60 天内到期、员工合同续签、银行流水匹配、知识库低置信度强制拒答、跨部门越权拦截、常规办公模式挂载部门记忆写通知），每次修改 Prompt 或检索逻辑均自动回归验证。

---

## 五、 前端美学重构规格（执行 `frontend-design` 设计标准）

> **致 Coding Agent**：执行本章节前端重构时，**如果当前环境已加载或存在 `frontend-design`（或同类 UI 美学）技能，请先激活并严格遵循其美学原则**；同时严守本项目「服务端内联零构建 + 离线零 CDN + 单文件 ≤ 300 行」工程约束。

### 5.1 视觉系统升级（彻底告别 `192.168.192.129:3800` 原型感）

* **配色与表面层次（Light + Dark 双主题，移植 OMC `theme-toggle.ts`）**：
* **浅色主题（默认）**：温润石板灰画布 `#F4F6F9`、纯白主表面 `#FFFFFF`、柔光次表面 `#F8FAFC`、极细边界 `1px solid rgba(15, 23, 42, 0.08)`；主操作色改用沉稳高级的深海靛蓝 `#1D4ED8`（悬停 `#1E40AF`），搭配淡靛选中底 `#EEF2FF`；语义状态色使用柔和胶囊底配深色文字（绿 `#047857/#ECFDF5`、琥珀 `#B45309/#FFFBEB`、红 `#B91C1C/#FEF2F2`）。
* **暗黑主题**：深石板画布 `#0F172A`、卡片 `#1E293B`、微光边界 `rgba(148, 163, 184, 0.14)`，顶栏一键无闪烁切换并持久化 `localStorage`。


* **字体与财务排版**：
* 清晰的字号与字重梯度（页标题 `20px/600`、卡片头 `14px/600`、正文 `14px/1.6`、辅助说明 `12px/#64748B`）。
* 所有金额、百分比、发票号、日期、天数徽章强制启用 `font-variant-numeric: tabular-nums; font-feature-settings: "tnum";`，表格数字纵向严格对齐。


* **全站内联 SVG 图标库（`src/ui/kit/icons.ts`）**：
* 彻底删除所有 Emoji 图标（`💬 📑 📒 📚 ⚙️ 📎`），内置约 28 个极简 1.75px 描边 Lucide 风格内联 SVG（支持 `currentColor` 随主题变色）。


* **空间节奏与微动效**：
* 消除“边框套边框”：历史会话列表与聊天主区采用极细 1px 竖分割线共处同一主画布，不再套三层圆角盒子；微妙的卡片阴影 `0 1px 2px rgba(15,23,42,0.04)` 与平滑过渡 `transition: all 150ms cubic-bezier(0.2, 0, 0, 1)`。



### 5.2 新版信息架构（极简清爽 + 自定义板块动态导航）

左侧精致侧栏（`228px`，支持折叠与移动端抽屉）分为 3 个直观区块：

1. **核心入口**：`智能工作台`（默认首页 `#/home`）、`到期预警日历`（带 5 类汇总红点角标 `#/alerts`）。
2. **部门板块（动态读取 `departments`，管理员底部带 `+ 新增板块` 按钮）**：
* 默认展示：`财务部`、`设计部`、`业务部`、`综合部`。
* 点进任意板块，顶部展示清爽的横向子导航：**本部门挂载的业务插件标签页**（如财务部呈现 `合同与收款` / `银行流水` / `分公司管理费` / `企业证照与注册人员`）+ 右上角固定 **「部门记忆」** 按钮（点击抽屉查看/编辑 `MEMORY.md` 与历史版本）。


3. **公共底座**：`资料与知识库`（NAS 空间 + 网页全文库 + 单块编辑）、`团队与设置`（多提供商模型 + 板块配置 + 权限 + 审计 + 热备）。

### 5.3 首页「智能工作台（`#/home`）」重构细节

* **去除大段空白**：无历史消息时，欢迎区垂直居中排布——上方极简品牌标识 + 清晰的双模式分段切换器（`🛡️ 严审查库查账（拒绝幻觉）` | `✨ 常规办公助手（通用模型）`）+ 当前部门板块上下文选择器（如 `当前板块：财务部 · 已挂部门记忆`）；中间 4 个高质感快捷指令芯片；底部紧贴**一体化悬浮圆角输入舱**（带内嵌回形针图标、拖拽蒙层反馈、发送按钮与快捷键 `Enter/Shift+Enter` 提示）。
* **流式对话与卡片质感**：SSE 实时状态胶囊带柔和脉冲动画；回答气泡中的 `[1][2]` 引用渲染为精致小蓝标，点击右侧平滑滑出「引用与原件抽屉」；台账卡片自带财务等宽数字、双色回款进度条及「复制表格 / 导出 CSV」按钮；记忆迭代建议以清晰绿/红 Diff 卡片呈现在对话流中。

---

## 六、 分阶段施工计划与验收标准（Phase 1–6 DoD）

严格按顺序推进，每完成一个 Phase 必须运行 `npm run build && npm test` 全绿并汇报变更文件与测试计数，再进入下一阶段：

* **Phase 1：平滑数据库迁移 + 自定义板块与部门记忆后端**
* 落地第 3 节 8 张新表的幂等建表与 4 大默认板块初始化种子；实现 `departments`、`user_departments`、部门 `MEMORY.md` 读写与 `department_memory_history` 回滚接口。
* **DoD**：单测验证在已有旧 SQLite 库上幂等迁移 0 数据丢失、新增自定义板块及部门记忆版本回滚正常。


* **Phase 2：多提供商 Fallback（完整 URL）+ 双模式零幻觉路由**
* 升级 `model-config` / `app_settings` 支持 Chat/Vision/Embed/Rerank 四组多提供商（AES-256-GCM 加密）+ 完整 URL 零拼接 + 自动 Fallback；实现 `strict_kb`（低分拒答）与 `general_office`（挂载部门 `MEMORY.md`）双模式路由与记忆迭代 Diff 提炼；补齐 `PUT /api/kb/chunks/:id` 单块微调接口。
* **DoD**：单测覆盖主提供商 500/429/超时自动切换备用商、URL 原样发送不拼后缀、严审模式查无依据强制拒答、常规办公模式正常注入部门记忆。


* **Phase 3：财务深化（流水核销 + 分公司管理费）与综合部证照/人员/员工管理**
* 实现 `bank_transactions` Excel/CSV 导入与别名智能匹配核销、`branch_management_fees` 管理费台账、`company_certs` / `registered_staff` / `employees` 完整 CRUD、统一 5 类到期汇总接口与每日 Webhook 升级、投标证照一键打包 ZIP（支持可选水印）。
* **DoD**：单测验证流水号防重导入与一键核销同步更新合同回款/管理费实收、5 类到期精准聚合、无权限账号下载证照包返回 403。


* **Phase 4：Word 合同模板起草引擎 + 15 条回归测试样本**
* 引入 `docxtemplater` + `pizzip`，实现 `.docx` 变量自动扫描、交互式缺失变量追问补全、阿拉伯数字转中文大写金额与合规校验、保版式 `.docx` 流式导出及一键转财务合同草稿；落地 `tests/regression-qa.test.ts` 15 条固定回归样本。
* **DoD**：单测验证 `.docx` 模板填充后保留原 XML 结构且无 `{变量}` 残留、金额大小写不一致触发合规拦截、15 条回归用例全绿。


* **Phase 5：前端 `frontend-design` 美学重构与板块化 5 视图升级（`src/ui/`）**
* 落地新视觉令牌（浅色 + 暗黑双主题）、全站内联线性 SVG 图标库（0 Emoji）、重做首页悬浮输入舱与双模式/部门切换器、动态部门板块工作区、部门记忆 Diff 抽屉、知识库全文查看与单块微调、简约多提供商设置表单与到期预警日历。
* **DoD**：`tests/ui-syntax.test.ts` 校验 `new vm.Script()` 0 语法错误、0 外网 CDN、0 系统 Emoji 图标、0 工程黑话；桌面 1440px/1024px 与手机 `<768px` 均无布局错位。


* **Phase 6：帮助文档更新与容器构建回归**
* 同步更新 `docs/HELP.md`（保留 `<admin-only>` 角色裁剪机制，补充自定义板块、部门记忆、双模式对话、流水核销、Word 模板写合同与多提供商说明）。
* 核查 `Dockerfile` 生产依赖与 `docs/HELP.md` 打包完整，运行全量 `npm run build && npm test` 并核验内存占用。



```

---

## 三、 直接发给本地 TeamVault Coding Agent 的启动 Prompt

把上面的内容保存为 TeamVault 仓库里的 `docs/WORK-ORDER-TEAMVAULT-V3.md` 后，直接复制下面这段发送给本地 Agent（已明确指示它调用 `frontend-design` 类技能并在动工前先核查现有代码）：

```markdown
请先完整阅读仓库中的 `docs/WORK-ORDER-TEAMVAULT-V1.1.md`，并对当前 TeamVault 现有代码目录、数据库表结构和现有单测基线做一次快速只读盘点，然后严格按 Phase 1 → Phase 6 顺序执行平滑升级。

执行要求：
1. **平滑兼容已有数据**：TeamVault 已部署在 NAS 上，所有 SQLite 建表、加列与模型配置升级必须做幂等迁移，绝不可清空或破坏现有数据。
2. **调用前端美学技能**：进入 Phase 5 前端重构时，请主动使用你环境中的 `frontend-design`（或同类前端美学设计）技能指导视觉重构——彻底消除当前界面（`#/home` 等页）的 Emoji 图标、三层嵌套边框和中部大块留白，打造高质感的浅色/暗黑双主题企业办公控制台，同时严格守住「`src/ui/` 服务端内联零构建、0 外网 CDN、单文件 ≤ 300 行、`node:vm` 语法单测全绿」的工程红线。
3. **严守核心契约**：
   - 模型配置支持多提供商顺序 Fallback，Chat/Vision/Embedding/Rerank 均按用户填写的完整 Endpoint URL 原样发送、不自动拼接固定后缀，并保留密钥 AES-256-GCM 加密。
   - 严审模式拒绝幻觉、常规办公模式挂载部门 `MEMORY.md`；所有台账写入与部门记忆迭代必须经过人工确认（HITL）。
4. **分阶段自测汇报**：每完成一个 Phase，立即运行 `npm run build && npm test`，确认全绿后向我汇报该 Phase 的改动文件清单、新增单测数量及关键截图/路由变化，再继续下一个 Phase。

现在请先盘点现有基线并开始执行 Phase 1。

```

等 Phase 5 跑完部署回 `192.168.192.129:3800` 后，你可以再把新界面打开让我看一眼，我可以对照真实渲染效果帮你挑挑细节、微调排版和间距。