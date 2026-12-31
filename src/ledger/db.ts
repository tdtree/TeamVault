import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import Database from 'better-sqlite3'
import { applySqlitePragmas } from '../perf/sqlite-pragmas.js'
import { cachedStatement } from '../perf/sqlite-stmt.js'
import { ensureChunkEmbedIndexes, hasChunkEmbedIndexes, loadSqliteVec } from '../kb/vec-index.js'
import type { MountSpaceRow, UserRow } from './types.js'

export type Db = Database.Database
export type { Database }

export const MANUAL_SPACE_CODE = 'manual_public'
export const MANUAL_SPACE_NAME = '公共知识库'

// WORK-ORDER §3 完整 DDL（建表 / 索引 / 视图 / FTS5 虚表），全部幂等
export const SCHEMA_DDL = `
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
  can_download INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  must_change_pwd INTEGER NOT NULL DEFAULT 0,
  primary_department_id INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  view_as_user_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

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

CREATE TABLE IF NOT EXISTS space_index_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id INTEGER NOT NULL REFERENCES mount_spaces(id) ON DELETE CASCADE,
  dept_id INTEGER,
  path_pattern TEXT NOT NULL,
  target_level TEXT NOT NULL CHECK(target_level IN ('ignore','meta_only','text_only','full_rag')),
  allow_ocr INTEGER NOT NULL DEFAULT 0,
  allow_ledger INTEGER NOT NULL DEFAULT 0,
  context_note TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 100,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_space_index_rules_space ON space_index_rules(space_id, enabled, priority);

-- ==================== 2. 文件索引与内容哈希复用缓存 ====================
CREATE TABLE IF NOT EXISTS parse_cache (
  content_hash TEXT PRIMARY KEY,
  parsed_md TEXT NOT NULL,
  ocr_pages INTEGER NOT NULL DEFAULT 0,
  chunks_json TEXT NOT NULL DEFAULT '[]',
  embed_model TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS indexed_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  space_id INTEGER NOT NULL REFERENCES mount_spaces(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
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

-- ==================== 3. 混合检索知识库 ====================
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
CREATE INDEX IF NOT EXISTS idx_kb_docs_space ON kb_documents(space_id, enabled);

CREATE TABLE IF NOT EXISTS kb_chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id INTEGER NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  space_id INTEGER NOT NULL,
  chunk_index INTEGER NOT NULL,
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

CREATE TABLE IF NOT EXISTS kb_vec_meta (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  embed_dim INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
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
CREATE INDEX IF NOT EXISTS idx_aliases_canonical ON entity_aliases(canonical_name);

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
CREATE INDEX IF NOT EXISTS idx_quotes_customer ON quotes(customer_name);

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
CREATE INDEX IF NOT EXISTS idx_expirations_date ON expirations(status, expire_date);

CREATE TABLE IF NOT EXISTS contracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_no TEXT UNIQUE,
  customer_name TEXT NOT NULL,
  project_name TEXT NOT NULL,
  signing_entity TEXT NOT NULL DEFAULT '',
  total_amount REAL NOT NULL,
  sign_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','terminated')),
  exclude_from_finance INTEGER NOT NULL DEFAULT 0,
  source_ref TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contracts_customer ON contracts(customer_name);

CREATE TABLE IF NOT EXISTS contract_milestones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  stage_name TEXT NOT NULL,
  planned_amount REAL NOT NULL,
  due_date TEXT NOT NULL DEFAULT '',
  trigger_condition TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','waived')),
  last_reminded_date TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_milestones_due ON contract_milestones(status, due_date);
CREATE INDEX IF NOT EXISTS idx_milestones_contract ON contract_milestones(contract_id);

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
CREATE INDEX IF NOT EXISTS idx_invoices_contract ON invoices(contract_id);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  receiver_entity TEXT NOT NULL DEFAULT '',
  payer_name TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL,
  pay_date TEXT NOT NULL,
  source_ref TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  business_fp TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_contract ON payments(contract_id);

-- 合同实时进度视图（自动剔除 voided 作废发票，含未收逾期节点数与最早开票账龄）
CREATE VIEW IF NOT EXISTS v_contract_progress AS
SELECT
  c.id, c.contract_no, c.customer_name, c.project_name, c.signing_entity,
  c.total_amount, c.sign_date, c.status, c.exclude_from_finance, c.source_ref, c.note,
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
  duplicate_warning TEXT NOT NULL DEFAULT '',
  record_type TEXT NOT NULL CHECK(record_type IN ('contract','invoice','payment','quote','expiration','kb_doc','custom','deposit','subcontract','project_track','project_change','bank_flow','branch_fee','registered_staff','company_cert')),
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

CREATE TABLE IF NOT EXISTS custom_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  icon TEXT NOT NULL DEFAULT 'tag',
  schema_json TEXT NOT NULL DEFAULT '[]',
  auto_created INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS custom_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category_code TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  amount REAL,
  record_date TEXT NOT NULL DEFAULT '',
  counterparty TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL DEFAULT '{}',
  line_items_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_custom_records_cat ON custom_records(category_code, updated_at DESC);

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
CREATE INDEX IF NOT EXISTS idx_chat_msg_session ON chat_messages(session_id, id ASC);

CREATE TABLE IF NOT EXISTS chat_pending_drafts (
  session_id INTEGER PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
  draft_id TEXT NOT NULL,
  db_draft_id INTEGER,
  draft_type TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('draft_ready','draft_needs_info')),
  summary TEXT NOT NULL DEFAULT '',
  fields_json TEXT NOT NULL DEFAULT '{}',
  missing_fields_json TEXT NOT NULL DEFAULT '[]',
  assumptions_json TEXT NOT NULL DEFAULT '[]',
  raw_inputs_json TEXT NOT NULL DEFAULT '[]',
  department TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_pending_drafts_expires ON chat_pending_drafts(expires_at);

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
  base_url TEXT NOT NULL DEFAULT 'https://api.siliconflow.cn/v1',
  api_key_enc TEXT NOT NULL DEFAULT '',
  chat_model TEXT NOT NULL DEFAULT 'Qwen/Qwen2.5-32B-Instruct',
  vision_model TEXT NOT NULL DEFAULT 'Qwen/Qwen2.5-VL-72B-Instruct',
  embed_model TEXT NOT NULL DEFAULT 'BAAI/bge-m3',
  chat_base_url TEXT NOT NULL DEFAULT 'https://api.siliconflow.cn/v1',
  chat_api_key_enc TEXT NOT NULL DEFAULT '',
  vision_same_as_chat INTEGER NOT NULL DEFAULT 1,
  vision_base_url TEXT NOT NULL DEFAULT '',
  vision_api_key_enc TEXT NOT NULL DEFAULT '',
  embed_same_as_chat INTEGER NOT NULL DEFAULT 1,
  embed_base_url TEXT NOT NULL DEFAULT '',
  embed_api_key_enc TEXT NOT NULL DEFAULT '',
  rerank_enabled INTEGER NOT NULL DEFAULT 0,
  rerank_same_as_embed INTEGER NOT NULL DEFAULT 1,
  rerank_base_url TEXT NOT NULL DEFAULT '',
  rerank_api_key_enc TEXT NOT NULL DEFAULT '',
  rerank_model TEXT NOT NULL DEFAULT 'BAAI/bge-reranker-v2-m3',
  rerank_top_n INTEGER NOT NULL DEFAULT 6,
  similarity_threshold REAL NOT NULL DEFAULT 0.52,
  max_ocr_pages_per_file INTEGER NOT NULL DEFAULT 20,
  daily_ocr_page_budget INTEGER NOT NULL DEFAULT 2000,
  ocr_pages_today INTEGER NOT NULL DEFAULT 0,
  ocr_budget_date TEXT NOT NULL DEFAULT '',
  max_ledger_ingest_per_scan INTEGER NOT NULL DEFAULT 0,
  ocr_concurrency INTEGER NOT NULL DEFAULT 3,
  ar_aging_alert_days INTEGER NOT NULL DEFAULT 60,
  scan_interval_min INTEGER NOT NULL DEFAULT 3,
  webhook_type TEXT NOT NULL DEFAULT 'none' CHECK(webhook_type IN ('none','wecom','feishu','dingtalk','custom')),
  webhook_url_enc TEXT NOT NULL DEFAULT '',
  remind_hour INTEGER NOT NULL DEFAULT 9,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  snapshot_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

-- ==================== 7. 自定义部门板块、部门记忆与扩展台账（V1.1 增量） ====================
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT 'folder',
  description TEXT NOT NULL DEFAULT '',
  enabled_plugins_json TEXT NOT NULL DEFAULT '["kb_docs"]',
  nas_space_ids_json TEXT NOT NULL DEFAULT '[]',
  memory_file_path TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 10,
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_departments (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  can_edit_memory INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, department_id)
);

CREATE TABLE IF NOT EXISTS department_memory_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  content_md TEXT NOT NULL,
  change_summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','chat_iteration','rollback')),
  edited_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bank_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_no TEXT UNIQUE,
  account_name TEXT NOT NULL DEFAULT '',
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  amount REAL NOT NULL,
  counterparty_name TEXT NOT NULL,
  tx_date TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  reconcile_status TEXT NOT NULL DEFAULT 'unmatched'
    CHECK(reconcile_status IN ('unmatched','matched','ignored')),
  reconcile_type TEXT NOT NULL DEFAULT ''
    CHECK(reconcile_type IN ('','contract_payment','branch_fee','other_expense')),
  linked_record_id INTEGER,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bank_tx_status ON bank_transactions(reconcile_status, tx_date DESC);

CREATE TABLE IF NOT EXISTS branch_management_fees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  branch_name TEXT NOT NULL,
  period_label TEXT NOT NULL,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  calc_rule TEXT NOT NULL DEFAULT '',
  receivable_amount REAL NOT NULL,
  received_amount REAL NOT NULL DEFAULT 0,
  due_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unpaid' CHECK(status IN ('unpaid','partial','paid','waived')),
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_branch_fee_branch ON branch_management_fees(branch_name, status);

CREATE TABLE IF NOT EXISTS company_certs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cert_name TEXT NOT NULL,
  cert_category TEXT NOT NULL DEFAULT '资质证书',
  cert_no TEXT NOT NULL DEFAULT '',
  holder_entity TEXT NOT NULL DEFAULT '',
  issue_date TEXT NOT NULL DEFAULT '',
  expire_date TEXT NOT NULL DEFAULT '',
  remind_days INTEGER NOT NULL DEFAULT 60,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','renewing','expired','archived')),
  source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS entity_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_name TEXT NOT NULL UNIQUE,
  relation TEXT NOT NULL DEFAULT 'unknown' CHECK(relation IN ('self','branch','subcontractor','partner','client','unknown')),
  guidance_text TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('auto','manual','guidance')),
  updated_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entity_profiles_rel ON entity_profiles(relation);

CREATE TABLE IF NOT EXISTS registered_staff (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  person_name TEXT NOT NULL,
  id_card_masked TEXT NOT NULL DEFAULT '',
  specialty TEXT NOT NULL,
  cert_no TEXT NOT NULL DEFAULT '',
  reg_unit TEXT NOT NULL DEFAULT '',
  social_security_status TEXT NOT NULL DEFAULT '',
  contract_start TEXT NOT NULL DEFAULT '',
  contract_end TEXT NOT NULL DEFAULT '',
  continuing_edu_due TEXT NOT NULL DEFAULT '',
  remind_days INTEGER NOT NULL DEFAULT 60,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','renewing','inactive')),
  attachments_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reg_staff_due ON registered_staff(status, contract_end);

CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  emp_name TEXT NOT NULL,
  department_code TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  hire_date TEXT NOT NULL DEFAULT '',
  probation_end TEXT NOT NULL DEFAULT '',
  contract_start TEXT NOT NULL DEFAULT '',
  contract_end TEXT NOT NULL DEFAULT '',
  remind_days INTEGER NOT NULL DEFAULT 45,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','probation','resigned')),
  attachments_json TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  last_reminded_date TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_employees_due ON employees(status, contract_end);

CREATE TABLE IF NOT EXISTS doc_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '业务合同',
  file_blob_path TEXT NOT NULL,
  variables_json TEXT NOT NULL DEFAULT '[]',
  sample_values_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ==================== 8. V1.2 增量：文件库、入库任务、版本链与部门成果库 ====================
CREATE TABLE IF NOT EXISTS file_blobs (
  hash TEXT PRIMARY KEY,
  original_name TEXT NOT NULL,
  file_ext TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  byte_size INTEGER NOT NULL DEFAULT 0,
  space_id INTEGER REFERENCES mount_spaces(id) ON DELETE SET NULL,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  origin TEXT NOT NULL DEFAULT 'upload' CHECK(origin IN ('upload','chat','generated')),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingest_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_type TEXT NOT NULL CHECK(job_type IN ('blob_import','space_scan','file_reindex')),
  space_id INTEGER REFERENCES mount_spaces(id) ON DELETE CASCADE,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  blob_hash TEXT NOT NULL DEFAULT '',
  rel_path TEXT NOT NULL DEFAULT '',
  original_name TEXT NOT NULL DEFAULT '',
  ingest_mode TEXT NOT NULL DEFAULT 'kb_only',
  version_group_id TEXT NOT NULL DEFAULT '',
  version_label TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','ocr_held','failed','cancelled','skipped_poison')),
  priority INTEGER NOT NULL DEFAULT 10,
  est_ocr_pages INTEGER NOT NULL DEFAULT 0,
  crash_retries INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL DEFAULT 0,
  error_msg TEXT NOT NULL DEFAULT '',
  result_doc_id INTEGER,
  result_draft_id INTEGER,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_queue ON ingest_jobs(status, priority DESC, id ASC);

CREATE TABLE IF NOT EXISTS asset_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK(target_type IN ('company_cert','registered_staff','kb_doc','output_file')),
  version_group_id TEXT NOT NULL,
  record_id INTEGER NOT NULL,
  version_no INTEGER NOT NULL,
  version_label TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  effective_date TEXT NOT NULL DEFAULT '',
  is_latest INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_asset_versions_group ON asset_versions(target_type, version_group_id, version_no DESC);

CREATE TABLE IF NOT EXISTS workspace_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  rel_path TEXT NOT NULL,
  file_ext TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  byte_size INTEGER NOT NULL DEFAULT 0,
  source_inputs_json TEXT NOT NULL DEFAULT '[]',
  version_group_id TEXT NOT NULL DEFAULT '',
  version_no INTEGER NOT NULL DEFAULT 1,
  is_latest INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workspace_files_dept ON workspace_files(department_id, is_latest, updated_at DESC);

-- ==================== 9. Phase 2 财务工作簿：委外分包与 ZBJY 私账流水 ====================
CREATE TABLE IF NOT EXISTS contract_subcontracts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
  vendor_name TEXT NOT NULL,
  specialty TEXT NOT NULL DEFAULT '',
  subcontract_amount REAL NOT NULL DEFAULT 0,
  paid_amount REAL NOT NULL DEFAULT 0,
  invoiced_amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','terminated')),
  contract_source_ref TEXT NOT NULL DEFAULT '',
  invoice_source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subcontracts_contract ON contract_subcontracts(contract_id);

CREATE TABLE IF NOT EXISTS private_ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  entry_date TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('in','out')),
  account_name TEXT NOT NULL DEFAULT '默认账户',
  category TEXT NOT NULL DEFAULT '日常',
  amount REAL NOT NULL,
  counterparty TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  project_tag TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_private_ledger_dept_date ON private_ledger_entries(department_id, entry_date DESC, id DESC);

-- ==================== 10. Phase 3 设计部 5 大业务模块 ====================
CREATE TABLE IF NOT EXISTS design_standards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  discipline TEXT NOT NULL DEFAULT '综合',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','deprecated')),
  effective_date TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_design_standards_dept ON design_standards(department_id, status, discipline);

CREATE TABLE IF NOT EXISTS design_deliverables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  project_name TEXT NOT NULL,
  stage TEXT NOT NULL DEFAULT '施工图',
  discipline TEXT NOT NULL DEFAULT '综合',
  file_name TEXT NOT NULL,
  version_label TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_design_deliv_dept ON design_deliverables(department_id, project_name, stage, discipline);

CREATE TABLE IF NOT EXISTS design_vendors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  specialties TEXT NOT NULL DEFAULT '',
  quote_ref TEXT NOT NULL DEFAULT '',
  rating REAL NOT NULL DEFAULT 0,
  contact TEXT NOT NULL DEFAULT '',
  portfolio_ref TEXT NOT NULL DEFAULT '',
  contract_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_design_vendors_dept ON design_vendors(department_id, name);

CREATE TABLE IF NOT EXISTS design_issues (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  discipline TEXT NOT NULL DEFAULT '综合',
  project_name TEXT NOT NULL DEFAULT '',
  symptom TEXT NOT NULL,
  solution TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '',
  detail_ref TEXT NOT NULL DEFAULT '',
  compare_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_design_issues_dept ON design_issues(department_id, discipline, project_name);

CREATE TABLE IF NOT EXISTS design_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  project_name TEXT NOT NULL,
  task_title TEXT NOT NULL,
  assignee TEXT NOT NULL,
  discipline TEXT NOT NULL DEFAULT '综合',
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  load_status TEXT NOT NULL DEFAULT 'normal' CHECK(load_status IN ('normal','busy','overload','done')),
  nas_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_design_tasks_dept ON design_tasks(department_id, assignee, start_date);

-- ==================== 11. 多标签虚拟分类（同一文件可身兼多标签，不复制物理文件） ====================
CREATE TABLE IF NOT EXISTS custom_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_ref TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  space_id INTEGER,
  department_id INTEGER,
  tag_code TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'auto' CHECK(source IN ('auto','manual','user_confirmed')),
  confidence REAL NOT NULL DEFAULT 0.8,
  reason TEXT NOT NULL DEFAULT '',
  needs_review INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(source_ref, tag_code)
);
CREATE INDEX IF NOT EXISTS idx_file_tags_ref ON file_tags(source_ref);
CREATE INDEX IF NOT EXISTS idx_file_tags_tag ON file_tags(tag_code, needs_review);
CREATE INDEX IF NOT EXISTS idx_file_tags_dept ON file_tags(department_id, tag_code);

-- ==================== 12. 保证金收退追踪与项目持续跟进/变更 ====================
CREATE TABLE IF NOT EXISTS contract_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  deposit_type TEXT NOT NULL DEFAULT '投标保证金'
    CHECK(deposit_type IN ('投标保证金','履约保证金','质量保证金','农民工工资保证金','押金','其他保证金')),
  project_name TEXT NOT NULL,
  payee_name TEXT NOT NULL,
  payer_entity TEXT NOT NULL DEFAULT '',
  paid_amount REAL NOT NULL DEFAULT 0,
  paid_date TEXT NOT NULL DEFAULT '',
  expected_return_date TEXT NOT NULL DEFAULT '',
  return_condition TEXT NOT NULL DEFAULT '',
  returned_amount REAL NOT NULL DEFAULT 0,
  returned_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unreturned'
    CHECK(status IN ('unreturned','partial','returned','forfeited')),
  paid_source_ref TEXT NOT NULL DEFAULT '',
  return_source_ref TEXT NOT NULL DEFAULT '',
  file_hash TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deposits_status_due ON contract_deposits(status, expected_return_date);
CREATE INDEX IF NOT EXISTS idx_deposits_contract ON contract_deposits(contract_id);
CREATE INDEX IF NOT EXISTS idx_deposits_project ON contract_deposits(project_name);

CREATE TABLE IF NOT EXISTS project_tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  contract_id INTEGER REFERENCES contracts(id) ON DELETE SET NULL,
  project_code TEXT NOT NULL DEFAULT '',
  project_name TEXT NOT NULL UNIQUE,
  client_name TEXT NOT NULL DEFAULT '',
  lead_owner TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT '方案设计',
  progress_pct INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK(status IN ('active','paused','completed','archived')),
  overview TEXT NOT NULL DEFAULT '',
  client_requirements TEXT NOT NULL DEFAULT '',
  staffing_plan TEXT NOT NULL DEFAULT '',
  next_milestone TEXT NOT NULL DEFAULT '',
  source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_tracks_dept ON project_tracks(department_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS project_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES project_tracks(id) ON DELETE CASCADE,
  change_no TEXT NOT NULL DEFAULT '',
  change_date TEXT NOT NULL DEFAULT '',
  initiator TEXT NOT NULL DEFAULT '甲方变更',
  change_summary TEXT NOT NULL,
  requirement_diff TEXT NOT NULL DEFAULT '',
  impact_schedule TEXT NOT NULL DEFAULT '',
  impact_amount REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK(status IN ('pending','confirmed','implemented','rejected')),
  source_ref TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_changes_proj ON project_changes(project_id, change_date DESC, id DESC);

-- ==================== 13. AI 自适应规划报表、挂载技能、纠偏迭代与调用观测 ====================
CREATE TABLE IF NOT EXISTS ai_report_boards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  sector_group TEXT NOT NULL DEFAULT '综合业务',
  department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
  description TEXT NOT NULL DEFAULT '',
  doc_hints TEXT NOT NULL DEFAULT '',
  columns_json TEXT NOT NULL DEFAULT '[]',
  entity_key_field TEXT NOT NULL DEFAULT 'title',
  extract_prompt TEXT NOT NULL DEFAULT '',
  mounted_skill_codes_json TEXT NOT NULL DEFAULT '[]',
  builtin_link TEXT NOT NULL DEFAULT '',
  schema_version INTEGER NOT NULL DEFAULT 1,
  schema_hash TEXT NOT NULL DEFAULT '',
  summary_json TEXT NOT NULL DEFAULT '{}',
  summary_input_hash TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 50,
  origin TEXT NOT NULL DEFAULT 'ai_auto' CHECK(origin IN ('ai_auto','ai_prompt','manual')),
  pinned INTEGER NOT NULL DEFAULT 0,
  require_finance INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_boards_status ON ai_report_boards(status, pinned DESC, sort_order ASC, id ASC);

CREATE TABLE IF NOT EXISTS ai_doc_classifications (
  doc_id INTEGER PRIMARY KEY REFERENCES kb_documents(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL DEFAULT '',
  catalog_hash TEXT NOT NULL DEFAULT '',
  space_id INTEGER NOT NULL,
  department_id INTEGER,
  matched_board_codes_json TEXT NOT NULL DEFAULT '[]',
  matched_skill_codes_json TEXT NOT NULL DEFAULT '[]',
  suggested_dept_name TEXT NOT NULL DEFAULT '',
  doc_type TEXT NOT NULL DEFAULT '',
  importance TEXT NOT NULL DEFAULT 'normal' CHECK(importance IN ('high','normal','low')),
  needs_deep_extract INTEGER NOT NULL DEFAULT 1,
  digest_md TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'ai' CHECK(source IN ('ai','manual')),
  classified_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_doc_cls_space ON ai_doc_classifications(space_id, importance, classified_at DESC);

CREATE TABLE IF NOT EXISTS ai_report_rows (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id INTEGER NOT NULL REFERENCES ai_report_boards(id) ON DELETE CASCADE,
  entity_key TEXT NOT NULL,
  row_data_json TEXT NOT NULL DEFAULT '{}',
  timeline_json TEXT NOT NULL DEFAULT '[]',
  source_doc_id INTEGER,
  source_doc_ids_json TEXT NOT NULL DEFAULT '[]',
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  space_ids_json TEXT NOT NULL DEFAULT '[]',
  department_id INTEGER,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  verification_status TEXT NOT NULL DEFAULT 'partial' CHECK(verification_status IN ('verified','partial','unverified')),
  unverified_fields_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 0.7,
  schema_hash TEXT NOT NULL DEFAULT '',
  source_hash TEXT NOT NULL DEFAULT '',
  human_locked_fields_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','needs_review','archived')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(board_id, entity_key)
);
CREATE INDEX IF NOT EXISTS idx_ai_rows_board ON ai_report_rows(board_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS ai_doc_extract_state (
  doc_id INTEGER NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  board_id INTEGER NOT NULL REFERENCES ai_report_boards(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL DEFAULT '',
  schema_hash TEXT NOT NULL DEFAULT '',
  skill_hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'extracted' CHECK(status IN ('extracted','skipped','failed')),
  row_count INTEGER NOT NULL DEFAULT 0,
  error_msg TEXT NOT NULL DEFAULT '',
  extracted_at INTEGER NOT NULL,
  PRIMARY KEY (doc_id, board_id)
);

CREATE TABLE IF NOT EXISTS ai_report_briefings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '决策简报',
  briefing_md TEXT NOT NULL DEFAULT '',
  priorities_json TEXT NOT NULL DEFAULT '[]',
  risks_json TEXT NOT NULL DEFAULT '[]',
  input_hash TEXT NOT NULL DEFAULT '',
  generated_by TEXT NOT NULL DEFAULT 'system',
  model_used TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_report_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  mode TEXT NOT NULL CHECK(mode IN ('plan','classify','extract','summarize','full','evolve','ask_board')),
  instruction TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','partial','failed','skipped_no_llm')),
  stage TEXT NOT NULL DEFAULT 'profiling',
  stats_json TEXT NOT NULL DEFAULT '{}',
  plan_notes TEXT NOT NULL DEFAULT '',
  error_msg TEXT NOT NULL DEFAULT '',
  started_by TEXT NOT NULL DEFAULT 'system',
  started_at INTEGER NOT NULL,
  finished_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ai_runs_started ON ai_report_runs(started_at DESC);

CREATE TABLE IF NOT EXISTS ai_call_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER,
  node_key TEXT NOT NULL DEFAULT '',
  purpose TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  prompt_chars INTEGER NOT NULL DEFAULT 0,
  completion_chars INTEGER NOT NULL DEFAULT 0,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  repair_used INTEGER NOT NULL DEFAULT 0,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ok' CHECK(status IN ('ok','error','fallback')),
  error_msg TEXT NOT NULL DEFAULT '',
  board_id INTEGER,
  doc_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_calls_created ON ai_call_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_calls_run ON ai_call_logs(run_id);

CREATE TABLE IF NOT EXISTS ai_report_skills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  description TEXT NOT NULL DEFAULT '',
  trigger_hints TEXT NOT NULL DEFAULT '',
  skill_md TEXT NOT NULL DEFAULT '',
  target_schema_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  origin TEXT NOT NULL DEFAULT 'builtin' CHECK(origin IN ('builtin','manual','ai_evolved')),
  enabled INTEGER NOT NULL DEFAULT 1,
  hit_count INTEGER NOT NULL DEFAULT 0,
  correction_count INTEGER NOT NULL DEFAULT 0,
  updated_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_report_skill_versions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  skill_id INTEGER NOT NULL REFERENCES ai_report_skills(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  skill_md TEXT NOT NULL,
  target_schema_json TEXT NOT NULL DEFAULT '[]',
  change_summary TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('seed','manual','ai_feedback_iteration','rollback')),
  edited_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_skill_ver_skill ON ai_report_skill_versions(skill_id, version DESC);

CREATE TABLE IF NOT EXISTS ai_report_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  target_type TEXT NOT NULL CHECK(target_type IN ('row','doc_class','board','skill')),
  board_id INTEGER,
  row_id INTEGER,
  doc_id INTEGER,
  skill_id INTEGER,
  before_json TEXT NOT NULL DEFAULT '{}',
  after_json TEXT NOT NULL DEFAULT '{}',
  note TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','distilled','dismissed')),
  distilled_skill_id INTEGER,
  created_by TEXT NOT NULL DEFAULT 'system',
  created_at INTEGER NOT NULL,
  resolved_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ai_fb_status ON ai_report_feedback(status, created_at DESC);
`

// 旧库缺列清单（幂等 ALTER TABLE 迁移；chat_base_url 用空默认值以便从旧列复制）
const APP_SETTINGS_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['chat_base_url', `TEXT NOT NULL DEFAULT ''`],
  ['chat_api_key_enc', `TEXT NOT NULL DEFAULT ''`],
  ['vision_same_as_chat', `INTEGER NOT NULL DEFAULT 1`],
  ['vision_base_url', `TEXT NOT NULL DEFAULT ''`],
  ['vision_api_key_enc', `TEXT NOT NULL DEFAULT ''`],
  ['embed_same_as_chat', `INTEGER NOT NULL DEFAULT 1`],
  ['embed_base_url', `TEXT NOT NULL DEFAULT ''`],
  ['embed_api_key_enc', `TEXT NOT NULL DEFAULT ''`],
  ['rerank_enabled', `INTEGER NOT NULL DEFAULT 0`],
  ['rerank_same_as_embed', `INTEGER NOT NULL DEFAULT 1`],
  ['rerank_base_url', `TEXT NOT NULL DEFAULT ''`],
  ['rerank_api_key_enc', `TEXT NOT NULL DEFAULT ''`],
  ['rerank_model', `TEXT NOT NULL DEFAULT 'BAAI/bge-reranker-v2-m3'`],
  ['rerank_top_n', `INTEGER NOT NULL DEFAULT 6`],
  ['model_config_v2_json', `TEXT NOT NULL DEFAULT ''`],
  ['max_ledger_ingest_per_scan', `INTEGER NOT NULL DEFAULT 0`],
  ['ocr_concurrency', `INTEGER NOT NULL DEFAULT 3`],
  ['rag_cleanup_l2_days', `INTEGER NOT NULL DEFAULT 14`],
  ['rag_cleanup_l3_days', `INTEGER NOT NULL DEFAULT 30`],
  ['ai_auto_commit_ledger', `INTEGER NOT NULL DEFAULT 0`],
  ['ai_ledger_dept_acl_json', `TEXT NOT NULL DEFAULT '{}'`],
  ['ledger_extra_tags_json', `TEXT NOT NULL DEFAULT '[]'`],
  ['allow_self_register', `INTEGER NOT NULL DEFAULT 1`],
  ['register_require_approval', `INTEGER NOT NULL DEFAULT 0`],
  ['register_invite_code', `TEXT NOT NULL DEFAULT ''`],
  ['register_default_dept_id', `INTEGER DEFAULT NULL`],
]

// V6：用户主部门（可空）与自助注册待审核标记
const USERS_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['primary_department_id', `INTEGER`],
  ['pending_approval', `INTEGER NOT NULL DEFAULT 0`],
  ['can_download', `INTEGER NOT NULL DEFAULT 0`],
]

const SESSIONS_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['view_as_user_id', `TEXT NOT NULL DEFAULT ''`],
]

const CHAT_SESSIONS_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['department_id', `INTEGER`],
  ['chat_mode', `TEXT NOT NULL DEFAULT 'strict_kb'`],
]

// V1.2 增量列（全部幂等 ALTER TABLE）
const MOUNT_SPACES_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['source_type', `TEXT NOT NULL DEFAULT 'local'`],
  ['department_id', `INTEGER`],
  ['index_mode', `TEXT NOT NULL DEFAULT 'text_only'`],
  ['auto_promote_by_tag', `INTEGER NOT NULL DEFAULT 1`],
  ['allow_image_ocr', `INTEGER NOT NULL DEFAULT 0`],
  ['remote_host', `TEXT NOT NULL DEFAULT ''`],
  ['remote_share', `TEXT NOT NULL DEFAULT ''`],
  ['remote_subpath', `TEXT NOT NULL DEFAULT ''`],
  ['remote_user', `TEXT NOT NULL DEFAULT ''`],
  ['remote_pass_enc', `TEXT NOT NULL DEFAULT ''`],
]

const INDEXED_FILES_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['index_level_override', `TEXT DEFAULT NULL`],
  ['effective_index_level', `TEXT NOT NULL DEFAULT 'meta_only'`],
  ['parse_status', `TEXT NOT NULL DEFAULT 'pending'`],
  ['out_of_scope_since', `INTEGER NOT NULL DEFAULT 0`],
  ['out_of_scope_prev_level', `TEXT NOT NULL DEFAULT ''`],
]

// 知识文档强制归属部门与来源分流（nas / web / upload）
const KB_DOCUMENTS_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['department_id', `INTEGER`],
  ['doc_source', `TEXT NOT NULL DEFAULT 'web'`],
  ['toc_json', `TEXT NOT NULL DEFAULT ''`],
]

const USER_DEPARTMENTS_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['role', `TEXT NOT NULL DEFAULT ''`],
]

const INGEST_JOBS_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['crash_retries', `INTEGER NOT NULL DEFAULT 0`],
  ['retry_count', `INTEGER NOT NULL DEFAULT 0`],
  ['next_retry_at', `INTEGER NOT NULL DEFAULT 0`],
]

const VERSION_CHAIN_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['version_group_id', `TEXT NOT NULL DEFAULT ''`],
  ['version_label', `TEXT NOT NULL DEFAULT ''`],
  ['is_latest', `INTEGER NOT NULL DEFAULT 1`],
]

const COMPANY_CERTS_RELATION_COLUMNS: Array<[string, string]> = [
  ['entity_relation', `TEXT NOT NULL DEFAULT 'unknown'`],
  ['relation_reason', `TEXT NOT NULL DEFAULT ''`],
  ['user_guidance', `TEXT NOT NULL DEFAULT ''`],
  ['needs_review', `INTEGER NOT NULL DEFAULT 0`],
]

// 灵活扩展字段与明细项（quotes / contracts / invoices / payments / expirations）
const FLEX_META_MIGRATE_COLUMNS: Array<[string, string]> = [
  ['category', `TEXT NOT NULL DEFAULT ''`],
  ['line_items_json', `TEXT NOT NULL DEFAULT '[]'`],
  ['extra_fields_json', `TEXT NOT NULL DEFAULT '{}'`],
]

function ensurePendingDraftsAllowsCustom(db: Db): void {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'pending_drafts'`)
    .get() as { sql?: string } | undefined
  if (
    !row?.sql ||
    (row.sql.includes("'custom'") &&
      row.sql.includes("'deposit'") &&
      row.sql.includes("'subcontract'") &&
      row.sql.includes("'project_track'") &&
      row.sql.includes("'project_change'") &&
      row.sql.includes("'bank_flow'") &&
      row.sql.includes("'branch_fee'") &&
      row.sql.includes("'registered_staff'") &&
      row.sql.includes("'company_cert'"))
  ) {
    return
  }
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS pending_drafts_v2;
        CREATE TABLE pending_drafts_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          source_origin TEXT NOT NULL CHECK(source_origin IN ('chat','upload','nas_auto')),
          space_id INTEGER REFERENCES mount_spaces(id) ON DELETE SET NULL,
          source_ref TEXT NOT NULL DEFAULT '',
          file_hash TEXT NOT NULL DEFAULT '',
          business_fp TEXT NOT NULL DEFAULT '',
          duplicate_warning TEXT NOT NULL DEFAULT '',
          record_type TEXT NOT NULL CHECK(record_type IN ('contract','invoice','payment','quote','expiration','kb_doc','custom','deposit','subcontract','project_track','project_change','bank_flow','branch_fee','registered_staff','company_cert')),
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
        INSERT INTO pending_drafts_v2 (
          id, source_origin, space_id, source_ref, file_hash, business_fp, duplicate_warning,
          record_type, summary, fields_json, candidates_json, suggested_contract_id, confidence,
          status, confirmed_record_id, created_by, created_at, resolved_at
        ) SELECT
          id, source_origin, space_id, source_ref, file_hash, business_fp, duplicate_warning,
          record_type, summary, fields_json, candidates_json, suggested_contract_id, confidence,
          status, confirmed_record_id, created_by, created_at, resolved_at
        FROM pending_drafts;
        DROP TABLE pending_drafts;
        ALTER TABLE pending_drafts_v2 RENAME TO pending_drafts;
        CREATE INDEX IF NOT EXISTS idx_drafts_status ON pending_drafts(status, created_at DESC);
      `)
    })()
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

// 旧库 ingest_jobs CHECK 约束升级：允许 skipped_poison 状态（幂等）
function ensureIngestJobsAllowsSkippedPoison(db: Db): void {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'ingest_jobs'`)
    .get() as { sql?: string } | undefined
  if (!row?.sql || row.sql.includes("'skipped_poison'")) return
  db.pragma('foreign_keys = OFF')
  try {
    db.transaction(() => {
      db.exec(`
        DROP TABLE IF EXISTS ingest_jobs_v2;
        CREATE TABLE ingest_jobs_v2 (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_type TEXT NOT NULL CHECK(job_type IN ('blob_import','space_scan','file_reindex')),
          space_id INTEGER REFERENCES mount_spaces(id) ON DELETE CASCADE,
          department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL,
          blob_hash TEXT NOT NULL DEFAULT '',
          rel_path TEXT NOT NULL DEFAULT '',
          original_name TEXT NOT NULL DEFAULT '',
          ingest_mode TEXT NOT NULL DEFAULT 'kb_only',
          version_group_id TEXT NOT NULL DEFAULT '',
          version_label TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','done','ocr_held','failed','cancelled','skipped_poison')),
          priority INTEGER NOT NULL DEFAULT 10,
          est_ocr_pages INTEGER NOT NULL DEFAULT 0,
          crash_retries INTEGER NOT NULL DEFAULT 0,
          retry_count INTEGER NOT NULL DEFAULT 0,
          next_retry_at INTEGER NOT NULL DEFAULT 0,
          error_msg TEXT NOT NULL DEFAULT '',
          result_doc_id INTEGER,
          result_draft_id INTEGER,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO ingest_jobs_v2 (
          id, job_type, space_id, department_id, blob_hash, rel_path, original_name, ingest_mode,
          version_group_id, version_label, status, priority, est_ocr_pages,
          crash_retries, retry_count, next_retry_at, error_msg,
          result_doc_id, result_draft_id, created_by, created_at, updated_at
        ) SELECT
          id, job_type, space_id, department_id, blob_hash, rel_path, original_name, ingest_mode,
          version_group_id, version_label, status, priority, est_ocr_pages,
          COALESCE(crash_retries, 0), COALESCE(retry_count, 0), COALESCE(next_retry_at, 0), error_msg,
          result_doc_id, result_draft_id, created_by, created_at, updated_at
        FROM ingest_jobs;
        DROP TABLE ingest_jobs;
        ALTER TABLE ingest_jobs_v2 RENAME TO ingest_jobs;
        CREATE INDEX IF NOT EXISTS idx_ingest_jobs_queue ON ingest_jobs(status, priority DESC, id ASC);
        CREATE INDEX IF NOT EXISTS idx_ingest_jobs_retry ON ingest_jobs(status, next_retry_at);
        CREATE INDEX IF NOT EXISTS idx_ingest_jobs_poison_path ON ingest_jobs(space_id, rel_path, status);
      `)
    })()
  } finally {
    db.pragma('foreign_keys = ON')
  }
}

function ensureColumns(db: Db, table: string, columns: Array<[string, string]>): string[] {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name),
  )
  const added: string[] = []
  for (const [name, def] of columns) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`)
      added.push(name)
    }
  }
  return added
}

// 存量空间分级索引默认基线回填（仅在首次新增 index_mode 列时执行一次，不覆盖管理员后续调整）
function migrateMountSpaceIndexDefaults(db: Db): void {
  const rows = db
    .prepare(
      `SELECT s.id, s.code, s.name, d.name AS dept_name, d.code AS dept_code
       FROM mount_spaces s
       LEFT JOIN departments d ON d.id = s.department_id`,
    )
    .all() as Array<{ id: number; code: string; name: string; dept_name?: string | null; dept_code?: string | null }>
  const upd = db.prepare(
    `UPDATE mount_spaces SET index_mode = ?, auto_promote_by_tag = ?, allow_image_ocr = ? WHERE id = ?`,
  )
  for (const row of rows) {
    if (row.code === MANUAL_SPACE_CODE) {
      upd.run('full_rag', 1, 1, Number(row.id))
      continue
    }
    const label = `${row.name ?? ''} ${row.dept_name ?? ''} ${row.dept_code ?? ''}`
    if (/财务|综合|finance|admin|general/i.test(label)) {
      upd.run('full_rag', 1, 1, Number(row.id))
    } else if (/设计|design/i.test(label)) {
      upd.run('meta_only', 0, 0, Number(row.id))
    } else {
      upd.run('text_only', 1, 0, Number(row.id))
    }
  }
}

// 存量 indexed_files 解析状态与生效级别回填（仅在首次新增列时执行一次）
// 使用索引 + 集合 IN 子查询（O(N)），避免在万级文档 / 百万切片库上触发相关 EXISTS OR 笛卡尔扫描
function migrateIndexedFilesParseStatus(db: Db): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_kb_docs_indexed_file ON kb_documents(indexed_file_id);
    CREATE INDEX IF NOT EXISTS idx_kb_docs_space_source ON kb_documents(space_id, source_path);
    UPDATE indexed_files
       SET parse_status = 'ocr_capped', effective_index_level = 'full_rag'
     WHERE status = 'ocr_capped';
    UPDATE indexed_files
       SET parse_status = 'failed', effective_index_level = 'meta_only'
     WHERE status = 'error';
    UPDATE indexed_files
       SET parse_status = 'meta_only', effective_index_level = 'meta_only'
     WHERE status IN ('skipped', 'encrypted_skipped');
    UPDATE indexed_files
       SET parse_status = 'indexed_l2', effective_index_level = 'text_only'
     WHERE status = 'indexed'
       AND (
         id IN (SELECT indexed_file_id FROM kb_documents WHERE indexed_file_id IS NOT NULL)
         OR (space_id, rel_path) IN (SELECT space_id, source_path FROM kb_documents WHERE source_path != '')
       );
    UPDATE indexed_files
       SET parse_status = 'indexed_l3', effective_index_level = 'full_rag'
     WHERE status = 'indexed'
       AND (
         id IN (
           SELECT d.indexed_file_id FROM kb_documents d
           JOIN kb_chunks c ON c.doc_id = d.id
           WHERE d.indexed_file_id IS NOT NULL AND c.embedding IS NOT NULL AND c.embed_dim > 0
         )
         OR (space_id, rel_path) IN (
           SELECT d.space_id, d.source_path FROM kb_documents d
           JOIN kb_chunks c ON c.doc_id = d.id
           WHERE d.source_path != '' AND c.embedding IS NOT NULL AND c.embed_dim > 0
         )
       );
    UPDATE indexed_files
       SET parse_status = 'meta_only', effective_index_level = 'meta_only'
     WHERE status = 'indexed' AND parse_status = 'pending';
  `)
}

// 旧库部门授权补角色：可编辑记忆 => lead，其余既有授权 => write（仅补空值，幂等）
function migrateDepartmentRoles(db: Db): void {
  db.prepare(
    `UPDATE user_departments
     SET role = CASE WHEN can_edit_memory = 1 THEN 'lead' ELSE 'write' END
     WHERE role = '' OR role IS NULL`,
  ).run()
}

// 旧库单端点配置迁移到三模型新列（仅当新列为空时复制，保持幂等）
function migrateLegacySettings(db: Db): void {
  db.prepare(
    `UPDATE app_settings SET chat_base_url = base_url
     WHERE id = 1 AND (chat_base_url IS NULL OR chat_base_url = '')
       AND base_url IS NOT NULL AND base_url != ''`,
  ).run()
  db.prepare(
    `UPDATE app_settings SET chat_api_key_enc = api_key_enc
     WHERE id = 1 AND (chat_api_key_enc IS NULL OR chat_api_key_enc = '')
       AND api_key_enc IS NOT NULL AND api_key_enc != ''`,
  ).run()
}

// 旧库回填文档来源标记与空间主归属部门（幂等）
function migrateDocSourceAndSpaceDept(db: Db): void {
  db.prepare(
    `UPDATE kb_documents SET doc_source = 'nas'
     WHERE indexed_file_id IS NOT NULL AND (doc_source IS NULL OR doc_source != 'nas')`,
  ).run()
  db.prepare(
    `UPDATE kb_documents SET doc_source = 'web'
     WHERE indexed_file_id IS NULL AND (doc_source IS NULL OR doc_source = '')`,
  ).run()
  const spaces = db
    .prepare(`SELECT id FROM mount_spaces WHERE department_id IS NULL`)
    .all() as Array<{ id: number }>
  if (spaces.length === 0) return
  const unmapped = new Set(spaces.map((s) => Number(s.id)))
  const depts = db
    .prepare(`SELECT id, nas_space_ids_json FROM departments WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`)
    .all() as Array<{ id: number; nas_space_ids_json: string }>
  const upd = db.prepare(`UPDATE mount_spaces SET department_id = ? WHERE id = ? AND department_id IS NULL`)
  for (const dept of depts) {
    let ids: unknown
    try {
      ids = JSON.parse(String(dept.nas_space_ids_json ?? '[]'))
    } catch {
      continue
    }
    if (!Array.isArray(ids)) continue
    for (const raw of ids) {
      const sid = Number(raw)
      if (!unmapped.has(sid)) continue
      upd.run(Number(dept.id), sid)
      unmapped.delete(sid)
    }
  }
}

// 幂等建表 + 旧库迁移 + 内置数据（manual_public 空间 + app_settings id=1）
export function initSchema(db: Db, now: number = Date.now()): void {
  loadSqliteVec(db)
  db.exec(SCHEMA_DDL)
  ensureColumns(db, 'app_settings', APP_SETTINGS_MIGRATE_COLUMNS)
  ensureColumns(db, 'users', USERS_MIGRATE_COLUMNS)
  ensureColumns(db, 'sessions', SESSIONS_MIGRATE_COLUMNS)
  ensureColumns(db, 'chat_sessions', CHAT_SESSIONS_MIGRATE_COLUMNS)
  const addedSpaceCols = ensureColumns(db, 'mount_spaces', MOUNT_SPACES_MIGRATE_COLUMNS)
  const addedFileCols = ensureColumns(db, 'indexed_files', INDEXED_FILES_MIGRATE_COLUMNS)
  ensureColumns(db, 'user_departments', USER_DEPARTMENTS_MIGRATE_COLUMNS)
  ensureColumns(db, 'ingest_jobs', INGEST_JOBS_MIGRATE_COLUMNS)
  ensureIngestJobsAllowsSkippedPoison(db)
  ensureColumns(db, 'kb_documents', VERSION_CHAIN_MIGRATE_COLUMNS)
  ensureColumns(db, 'kb_documents', KB_DOCUMENTS_MIGRATE_COLUMNS)
  ensureColumns(db, 'company_certs', VERSION_CHAIN_MIGRATE_COLUMNS)
  ensureColumns(db, 'company_certs', COMPANY_CERTS_RELATION_COLUMNS)
  ensureColumns(db, 'registered_staff', VERSION_CHAIN_MIGRATE_COLUMNS)
  ensureColumns(db, 'quotes', FLEX_META_MIGRATE_COLUMNS)
  ensureColumns(db, 'contracts', FLEX_META_MIGRATE_COLUMNS)
  ensureColumns(db, 'contracts', [['exclude_from_finance', `INTEGER NOT NULL DEFAULT 0`]])
  ensureColumns(db, 'ai_report_boards', [['require_finance', `INTEGER NOT NULL DEFAULT 0`]])
  const vpRow = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'v_contract_progress'`)
    .get() as { sql?: string } | undefined
  if (!vpRow?.sql || !vpRow.sql.includes('exclude_from_finance')) {
    db.exec(`DROP VIEW IF EXISTS v_contract_progress;
CREATE VIEW v_contract_progress AS
SELECT
  c.id, c.contract_no, c.customer_name, c.project_name, c.signing_entity,
  c.total_amount, c.sign_date, c.status, c.exclude_from_finance, c.source_ref, c.note,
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
FROM contracts c;`)
  }
  ensureColumns(db, 'invoices', FLEX_META_MIGRATE_COLUMNS)
  ensureColumns(db, 'payments', FLEX_META_MIGRATE_COLUMNS)
  ensureColumns(db, 'expirations', [
    ['line_items_json', `TEXT NOT NULL DEFAULT '[]'`],
    ['extra_fields_json', `TEXT NOT NULL DEFAULT '{}'`],
  ])
  ensureColumns(db, 'contract_milestones', [
    ['ratio_pct', `REAL`],
    ['actual_amount', `REAL`],
    ['paid_date', `TEXT NOT NULL DEFAULT ''`],
    ['source_ref', `TEXT NOT NULL DEFAULT ''`],
  ])
  ensureColumns(db, 'invoices', [
    ['invoice_type', `TEXT NOT NULL DEFAULT '普通发票'`],
    ['tax_rate', `TEXT NOT NULL DEFAULT ''`],
  ])
  ensurePendingDraftsAllowsCustom(db)
  migrateDepartmentRoles(db)
  migrateDocSourceAndSpaceDept(db)
  if (addedSpaceCols.includes('index_mode')) migrateMountSpaceIndexDefaults(db)
  if (addedFileCols.includes('parse_status') || addedFileCols.includes('effective_index_level')) {
    migrateIndexedFilesParseStatus(db)
  }
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_kb_docs_dept_source ON kb_documents(department_id, doc_source);
     CREATE INDEX IF NOT EXISTS idx_kb_docs_space_hash ON kb_documents(space_id, content_hash);
     CREATE INDEX IF NOT EXISTS idx_kb_docs_space_dept_src ON kb_documents(space_id, department_id, enabled, doc_source);
     CREATE INDEX IF NOT EXISTS idx_indexed_files_hash ON indexed_files(content_hash);
     CREATE INDEX IF NOT EXISTS idx_indexed_files_level ON indexed_files(space_id, effective_index_level, parse_status);
     CREATE INDEX IF NOT EXISTS idx_indexed_files_space_status_upd ON indexed_files(space_id, status, updated_at DESC);
     CREATE INDEX IF NOT EXISTS idx_indexed_files_oos ON indexed_files(out_of_scope_since) WHERE out_of_scope_since > 0;
     CREATE INDEX IF NOT EXISTS idx_space_index_rules_space ON space_index_rules(space_id, enabled, priority);
     CREATE INDEX IF NOT EXISTS idx_company_certs_rel_review ON company_certs(is_latest, entity_relation, needs_review);
     CREATE INDEX IF NOT EXISTS idx_mount_spaces_dept ON mount_spaces(department_id);
     CREATE INDEX IF NOT EXISTS idx_ingest_jobs_retry ON ingest_jobs(status, next_retry_at);
     CREATE INDEX IF NOT EXISTS idx_ingest_jobs_poison_path ON ingest_jobs(space_id, rel_path, status);
     CREATE INDEX IF NOT EXISTS idx_parse_cache_updated ON parse_cache(updated_at);
     CREATE INDEX IF NOT EXISTS idx_audit_action_target ON audit_logs(action, target_id);
     CREATE INDEX IF NOT EXISTS idx_dept_mem_hist_dept_id ON department_memory_history(department_id, id DESC);
     CREATE INDEX IF NOT EXISTS idx_pending_drafts_status_hash ON pending_drafts(status, file_hash);
     CREATE INDEX IF NOT EXISTS idx_contracts_file_hash ON contracts(file_hash);
     CREATE INDEX IF NOT EXISTS idx_invoices_file_hash ON invoices(file_hash);
     CREATE INDEX IF NOT EXISTS idx_payments_file_hash ON payments(file_hash);
     CREATE INDEX IF NOT EXISTS idx_payments_biz_fp ON payments(business_fp);
     CREATE INDEX IF NOT EXISTS idx_quotes_biz_fp ON quotes(business_fp);
     CREATE INDEX IF NOT EXISTS idx_chat_sessions_user_upd ON chat_sessions(user_id, updated_at DESC);`,
  )
  // 轻量部分索引：仅覆盖已有向量的行；大库不在启动时阻塞建索引，提示低峰执行 vec-prewarm 脚本
  if (!hasChunkEmbedIndexes(db)) {
    const maxIdRow = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM kb_chunks`).get() as
      | { m?: number }
      | undefined
    if (Number(maxIdRow?.m ?? 0) < 50_000) {
      ensureChunkEmbedIndexes(db)
    } else {
      console.warn(
        '[sqlite-vec] 检测到大型 kb_chunks 表缺少部分向量索引，请低峰期执行：node dist/kb/vec-prewarm.js',
      )
    }
  }
  seedDefaults(db, now)
  migrateLegacySettings(db)
}

// 写入内置空间与默认配置；已存在则保持不动
export function seedDefaults(db: Db, now: number = Date.now()): void {
  db.prepare(
    `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
     SELECT ?, ?, '', '', 'kb_only', 'contract,invoice,payment,quote,expiration', 1, 1, 0, ?, 'full_rag', 1, 1
     WHERE NOT EXISTS (SELECT 1 FROM mount_spaces WHERE code = ?)`,
  ).run(MANUAL_SPACE_CODE, MANUAL_SPACE_NAME, now, MANUAL_SPACE_CODE)

  db.prepare(
    `INSERT OR IGNORE INTO app_settings (
       id, base_url, api_key_enc, chat_model, vision_model, embed_model,
       chat_base_url, chat_api_key_enc, vision_same_as_chat, vision_base_url, vision_api_key_enc,
       embed_same_as_chat, embed_base_url, embed_api_key_enc,
       rerank_enabled, rerank_same_as_embed, rerank_base_url, rerank_api_key_enc,
       rerank_model, rerank_top_n, similarity_threshold,
       max_ocr_pages_per_file, daily_ocr_page_budget, ar_aging_alert_days, scan_interval_min,
       max_ledger_ingest_per_scan, ocr_concurrency,
       webhook_type, webhook_url_enc, remind_hour, updated_at
     ) VALUES (
       1, 'https://api.siliconflow.cn/v1', '', 'Qwen/Qwen2.5-32B-Instruct', 'Qwen/Qwen2.5-VL-72B-Instruct', 'BAAI/bge-m3',
       'https://api.siliconflow.cn/v1', '', 1, '', '',
       1, '', '',
       0, 1, '', '',
       'BAAI/bge-reranker-v2-m3', 6, 0.52,
       20, 2000, 60, 3,
       0, 3,
       'none', '', 9, ?
     )`,
  ).run(now)

  seedPresetDepartments(db, now)
}

// 预置 4 大部门板块（按 code 幂等写入，不覆盖管理员已修改的配置）
const PRESET_DEPARTMENTS: Array<{
  code: string
  name: string
  icon: string
  description: string
  plugins: string[]
  sortOrder: number
}> = [
  {
    code: 'finance',
    name: '财务部',
    icon: 'wallet',
    description: '合同收款、发票账龄、银行流水核销、分公司管理费与企业证照',
    plugins: ['contracts', 'invoices', 'bank_flows', 'branch_fees', 'registered_staff', 'company_certs'],
    sortOrder: 10,
  },
  {
    code: 'design',
    name: '设计部',
    icon: 'compass',
    description: '技术标准与图集方案库、NAS 文档空间与出图审图规范记忆',
    plugins: ['kb_docs', 'nas_spaces', 'doc_templates'],
    sortOrder: 20,
  },
  {
    code: 'business',
    name: '业务部',
    icon: 'briefcase',
    description: '客户报价、主体别名、合同起草与合同台账',
    plugins: ['quotes', 'aliases', 'contract_drafter', 'contracts'],
    sortOrder: 30,
  },
  {
    code: 'admin_ops',
    name: '综合部',
    icon: 'building',
    description: '企业资质证照、注册人员、员工合同档案与投标证照打包',
    plugins: ['company_certs', 'registered_staff', 'employees', 'kb_docs', 'cert_packager'],
    sortOrder: 40,
  },
]

function seedPresetDepartments(db: Db, now: number): void {
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO departments
       (code, name, icon, description, enabled_plugins_json, nas_space_ids_json, memory_file_path, sort_order, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?, '[]', ?, ?, 1, ?)`,
  )
  for (const preset of PRESET_DEPARTMENTS) {
    stmt.run(
      preset.code,
      preset.name,
      preset.icon,
      preset.description,
      JSON.stringify(preset.plugins),
      `departments/${preset.code}/MEMORY.md`,
      preset.sortOrder,
      now,
    )
  }
}

// 打开主库：建目录 → 建连接 → PRAGMA → 建表与内置数据
export function openDatabase(dbPath: string = ':memory:'): Db {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  applySqlitePragmas(db)
  // 双保险：外键约束必须开启（PRAGMA 不能在事务内切换，此处不在事务中）
  db.pragma('foreign_keys = ON')
  loadSqliteVec(db)
  initSchema(db)
  seedDefaults(db)
  return db
}

export function getManualPublicSpace(db: Db): MountSpaceRow {
  const row = cachedStatement(db, `SELECT * FROM mount_spaces WHERE code = ?`).get(MANUAL_SPACE_CODE) as
    | MountSpaceRow
    | undefined
  if (!row) throw new Error('内置空间 manual_public 缺失，请检查数据库初始化')
  return row
}

// ---------- 审计日志 ----------

export interface WriteAuditLogInput {
  username: string
  action: string
  target_type: string
  target_id?: string | number | null
  summary?: string
  snapshot?: unknown
}

export function writeAuditLog(db: Db, input: WriteAuditLogInput, now: number = Date.now()): void {
  let snapshotJson = '{}'
  if (input.snapshot !== undefined && input.snapshot !== null) {
    if (typeof input.snapshot === 'string') snapshotJson = input.snapshot
    else {
      try {
        snapshotJson = JSON.stringify(input.snapshot)
      } catch {
        snapshotJson = '{}'
      }
    }
  }
  cachedStatement(
    db,
    `INSERT INTO audit_logs (username, action, target_type, target_id, summary, snapshot_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.username,
    input.action,
    input.target_type,
    input.target_id === undefined || input.target_id === null ? '' : String(input.target_id),
    input.summary ?? '',
    snapshotJson,
    now,
  )
}

// ---------- 初始管理员 ----------

export interface EnsureInitialAdminInput {
  username: string
  passwordHash: string
  displayName?: string
}

// 不存在则创建初始管理员（首次登录强制改密），已存在则不动
export function ensureInitialAdmin(
  db: Db,
  input: EnsureInitialAdminInput,
): { created: boolean; id?: number } {
  const username = (input.username ?? '').trim()
  const passwordHash = (input.passwordHash ?? '').trim()
  if (!username) throw new Error('用户名不能为空')
  if (!passwordHash) throw new Error('密码哈希不能为空')
  const existing = db.prepare(`SELECT id FROM users WHERE username = ?`).get(username) as
    | { id: number }
    | undefined
  if (existing) return { created: false, id: existing.id }

  const now = Date.now()
  const info = db
    .prepare(
      `INSERT INTO users (username, display_name, password_hash, is_admin, can_view_finance, can_view_all_quotes,
         can_edit_ledger, can_manage_kb, can_download, active, must_change_pwd, created_at)
       VALUES (?, ?, ?, 1, 1, 1, 1, 1, 1, 1, 1, ?)`,
    )
    .run(username, (input.displayName ?? '').trim() || username, passwordHash, now)
  return { created: true, id: Number(info.lastInsertRowid) }
}

export function getUserByUsername(db: Db, username: string): UserRow | undefined {
  return cachedStatement(db, `SELECT * FROM users WHERE username = ?`).get(username) as UserRow | undefined
}

export function getUserById(db: Db, id: number): UserRow | undefined {
  return cachedStatement(db, `SELECT * FROM users WHERE id = ?`).get(id) as UserRow | undefined
}
