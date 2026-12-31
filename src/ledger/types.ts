// TeamVault 台账域类型定义（与 WORK-ORDER §3 完整 DDL 一一对应）

export type RecordType =
  | 'contract'
  | 'invoice'
  | 'payment'
  | 'quote'
  | 'expiration'
  | 'kb_doc'
  | 'custom'
  | 'deposit'
  | 'subcontract'
  | 'project_track'
  | 'project_change'
export type DraftRecordType = RecordType
export type DraftSourceOrigin = 'chat' | 'upload' | 'nas_auto'
export type DraftStatus = 'pending' | 'confirmed' | 'discarded'
export type IngestMode = 'kb_only' | 'ledger_inbox' | 'both'
export type IndexLevel = 'ignore' | 'meta_only' | 'text_only' | 'full_rag'
export type SpaceIndexMode = 'meta_only' | 'text_only' | 'full_rag'
export type FileParseStatus =
  | 'pending'
  | 'meta_only'
  | 'indexed_l2'
  | 'indexed_l3'
  | 'ocr_capped'
  | 'ocr_deferred'
  | 'failed'
export type EntityType = 'customer' | 'internal_entity'
export type InvoiceStatus = 'valid' | 'voided' | 'red_offset'
export type ContractStatus = 'active' | 'completed' | 'terminated'
export type MilestoneStatus = 'pending' | 'paid' | 'waived'
export type ExpirationStatus = 'active' | 'renewed' | 'archived'
export type WebhookType = 'none' | 'wecom' | 'feishu' | 'dingtalk' | 'custom'

export interface UserRow {
  id: number
  username: string
  display_name: string
  password_hash: string
  is_admin: number
  can_view_finance: number
  can_view_all_quotes: number
  can_edit_ledger: number
  can_manage_kb: number
  can_download?: number
  active: number
  must_change_pwd: number
  pending_approval?: number
  primary_department_id?: number | null
  created_at: number
}

export interface SessionRow {
  token: string
  user_id: number
  expires_at: number
  created_at: number
  view_as_user_id: string
}

export interface MountSpaceRow {
  id: number
  code: string
  name: string
  host_mount_path: string
  lan_path_prefix: string
  ingest_mode: IngestMode
  inbox_hints: string
  allow_cloud_ocr: number
  enabled: number
  last_scan_at: number
  created_at: number
  source_type?: 'local' | 'smb' | string
  department_id?: number | null
  index_mode?: SpaceIndexMode
  auto_promote_by_tag?: number
  allow_image_ocr?: number
  remote_host?: string
  remote_share?: string
  remote_subpath?: string
  remote_user?: string
  remote_pass_enc?: string
}

export interface UserSpaceRow {
  user_id: number
  space_id: number
}

export interface ParseCacheRow {
  content_hash: string
  parsed_md: string
  ocr_pages: number
  chunks_json: string
  embed_model: string
  updated_at: number
}

export interface SpaceIndexRuleRow {
  id: number
  space_id: number
  dept_id: number | null
  path_pattern: string
  target_level: IndexLevel
  allow_ocr: number
  allow_ledger: number
  context_note: string
  priority: number
  enabled: number
  updated_at: number
}

export interface IndexedFileRow {
  id: number
  space_id: number
  rel_path: string
  archive_parent: string
  file_ext: string
  mtime_ms: number
  file_size: number
  content_hash: string
  ocr_pages_used: number
  status: 'indexed' | 'skipped' | 'encrypted_skipped' | 'ocr_capped' | 'error'
  index_level_override?: IndexLevel | null
  effective_index_level?: IndexLevel
  parse_status?: FileParseStatus
  out_of_scope_since?: number
  out_of_scope_prev_level?: string
  error_msg: string
  updated_at: number
}

export interface KbDocumentRow {
  id: number
  space_id: number
  indexed_file_id: number | null
  department_id?: number | null
  doc_source?: 'nas' | 'web' | 'upload' | string
  title: string
  category: string
  source_path: string
  file_mtime_date: string
  content_md: string
  content_hash: string
  chunk_count: number
  enabled: number
  created_by: string
  updated_at: number
  version_group_id?: string
  version_label?: string
  is_latest?: number
}

export interface KbChunkRow {
  id: number
  doc_id: number
  space_id: number
  chunk_index: number
  heading_path: string
  page_hint: string
  content: string
  context_text: string
  segmented_text: string
  embedding: Buffer | null
  embed_dim: number
  updated_at: number
}

export interface EntityAliasRow {
  id: number
  canonical_name: string
  alias_name: string
  entity_type: EntityType
  created_by: string
  created_at: number
}

export interface QuoteRow {
  id: number
  customer_name: string
  project_or_product: string
  amount: number
  tax_note: string
  quoted_date: string
  owner_name: string
  source_ref: string
  business_fp: string
  note: string
  category?: string
  line_items_json?: string
  extra_fields_json?: string
  created_by: string
  created_at: number
}

export interface ExpirationRow {
  id: number
  target_name: string
  category: string
  expire_date: string
  remind_days: number
  owner_name: string
  status: ExpirationStatus
  last_reminded_date: string
  source_ref: string
  note: string
  created_by: string
  created_at: number
}

export type ExpirationWithDays = ExpirationRow & { days_left: number }

export interface ContractRow {
  id: number
  contract_no: string | null
  customer_name: string
  project_name: string
  signing_entity: string
  total_amount: number
  sign_date: string
  status: ContractStatus
  exclude_from_finance?: number
  source_ref: string
  file_hash: string
  note: string
  created_by: string
  created_at: number
}

export interface ContractMilestoneRow {
  id: number
  contract_id: number
  stage_name: string
  planned_amount: number
  due_date: string
  trigger_condition: string
  status: MilestoneStatus
  last_reminded_date: string
  note: string
  created_at: number
}

export interface InvoiceRow {
  id: number
  contract_id: number | null
  invoice_no: string | null
  issuer_entity: string
  buyer_name: string
  amount: number
  issue_date: string
  status: InvoiceStatus
  source_ref: string
  file_hash: string
  note: string
  created_by: string
  created_at: number
}

export interface PaymentRow {
  id: number
  contract_id: number | null
  receiver_entity: string
  payer_name: string
  amount: number
  pay_date: string
  source_ref: string
  file_hash: string
  business_fp: string
  note: string
  created_by: string
  created_at: number
}

// 视图 v_contract_progress 行（金额/账龄全部由 SQL 计算）
export interface ContractProgressRow {
  id: number
  contract_no: string | null
  customer_name: string
  project_name: string
  signing_entity: string
  total_amount: number
  sign_date: string
  status: ContractStatus
  exclude_from_finance?: number
  source_ref: string
  note: string
  invoiced_amount: number
  paid_amount: number
  unpaid_amount: number
  invoiced_unpaid: number
  paid_percent: number
  invoiced_percent: number
  overdue_milestone_count: number
  oldest_invoice_days: number
}

export interface PendingDraftRow {
  id: number
  source_origin: DraftSourceOrigin
  space_id: number | null
  source_ref: string
  file_hash: string
  business_fp: string
  duplicate_warning: string
  record_type: DraftRecordType
  summary: string
  fields_json: string
  candidates_json: string
  suggested_contract_id: number | null
  confidence: number
  status: DraftStatus
  confirmed_record_id: number | null
  created_by: string
  created_at: number
  resolved_at: number | null
}

// 解析后的草稿视图（保留原始行并附加解析对象）
export interface DraftRow extends PendingDraftRow {
  fields: Record<string, unknown>
  candidates: unknown[]
}

export interface ChatSessionRow {
  id: number
  user_id: number
  title: string
  updated_at: number
  created_at: number
  department_id?: number | null
  chat_mode?: string
}

export interface ChatMessageRow {
  id: number
  session_id: number
  role: 'user' | 'assistant'
  content: string
  citations_json: string
  cards_json: string
  draft_id: number | null
  created_at: number
}

export interface QaFeedbackRow {
  id: number
  message_id: number
  username: string
  question: string
  rating: 'up' | 'down'
  note: string
  resolved: number
  created_at: number
}

export interface AppSettingsRow {
  id: number
  base_url: string
  api_key_enc: string
  chat_model: string
  vision_model: string
  embed_model: string
  chat_base_url: string
  chat_api_key_enc: string
  vision_same_as_chat: number
  vision_base_url: string
  vision_api_key_enc: string
  embed_same_as_chat: number
  embed_base_url: string
  embed_api_key_enc: string
  rerank_enabled: number
  rerank_same_as_embed: number
  rerank_base_url: string
  rerank_api_key_enc: string
  rerank_model: string
  rerank_top_n: number
  similarity_threshold: number
  max_ocr_pages_per_file: number
  daily_ocr_page_budget: number
  ocr_pages_today: number
  ocr_budget_date: string
  max_ledger_ingest_per_scan?: number
  ocr_concurrency?: number
  ar_aging_alert_days: number
  scan_interval_min: number
  webhook_type: WebhookType
  webhook_url_enc: string
  remind_hour: number
  updated_at: number
  model_config_v2_json?: string
  allow_self_register?: number
  register_require_approval?: number
  register_invite_code?: string
  register_default_dept_id?: number | null
}

// ==================== V1.1 新增：部门板块、部门记忆与扩展台账 ====================

export interface DepartmentRow {
  id: number
  code: string
  name: string
  icon: string
  description: string
  enabled_plugins_json: string
  nas_space_ids_json: string
  memory_file_path: string
  sort_order: number
  enabled: number
  updated_at: number
}

export interface UserDepartmentRow {
  user_id: number
  department_id: number
  can_edit_memory: number
  role?: DepartmentRole | ''
}

export type DepartmentMemorySource = 'manual' | 'chat_iteration' | 'rollback'

export interface DepartmentMemoryHistoryRow {
  id: number
  department_id: number
  content_md: string
  change_summary: string
  source: DepartmentMemorySource
  edited_by: string
  created_at: number
}

export interface BankTransactionRow {
  id: number
  tx_no: string | null
  account_name: string
  direction: 'in' | 'out'
  amount: number
  counterparty_name: string
  tx_date: string
  summary: string
  reconcile_status: 'unmatched' | 'matched' | 'ignored'
  reconcile_type: '' | 'contract_payment' | 'branch_fee' | 'other_expense'
  linked_record_id: number | null
  note: string
  created_by: string
  created_at: number
}

export interface BranchManagementFeeRow {
  id: number
  branch_name: string
  period_label: string
  contract_id: number | null
  calc_rule: string
  receivable_amount: number
  received_amount: number
  due_date: string
  status: 'unpaid' | 'partial' | 'paid' | 'waived'
  note: string
  created_by: string
  created_at: number
}

export type EntityRelation = 'self' | 'branch' | 'subcontractor' | 'partner' | 'client' | 'unknown'

export interface EntityProfileRow {
  id: number
  entity_name: string
  relation: EntityRelation
  guidance_text: string
  source: 'auto' | 'manual' | 'guidance'
  updated_by: string
  created_at: number
  updated_at: number
}

export interface CompanyCertRow {
  id: number
  cert_name: string
  cert_category: string
  cert_no: string
  holder_entity: string
  issue_date: string
  expire_date: string
  remind_days: number
  status: 'active' | 'renewing' | 'expired' | 'archived'
  source_ref: string
  note: string
  last_reminded_date: string
  created_by: string
  created_at: number
  entity_relation?: EntityRelation
  relation_reason?: string
  user_guidance?: string
  needs_review?: number
  version_group_id?: string
  version_label?: string
  is_latest?: number
}

export interface RegisteredStaffRow {
  id: number
  person_name: string
  id_card_masked: string
  specialty: string
  cert_no: string
  reg_unit: string
  social_security_status: string
  contract_start: string
  contract_end: string
  continuing_edu_due: string
  remind_days: number
  status: 'active' | 'renewing' | 'inactive'
  attachments_json: string
  note: string
  last_reminded_date: string
  created_by: string
  created_at: number
  version_group_id?: string
  version_label?: string
  is_latest?: number
}

export interface EmployeeRow {
  id: number
  emp_name: string
  department_code: string
  job_title: string
  phone: string
  hire_date: string
  probation_end: string
  contract_start: string
  contract_end: string
  remind_days: number
  status: 'active' | 'probation' | 'resigned'
  attachments_json: string
  note: string
  last_reminded_date: string
  created_by: string
  created_at: number
}

export interface DocTemplateRow {
  id: number
  department_id: number | null
  name: string
  category: string
  file_blob_path: string
  variables_json: string
  sample_values_json: string
  created_by: string
  updated_at: number
}

export interface AuditLogRow {
  id: number
  username: string
  action: string
  target_type: string
  target_id: string
  summary: string
  snapshot_json: string
  created_at: number
}

// 合同匹配候选（matcher.ts 输出）
export interface ContractCandidate {
  contract_id: number
  score: number
  reasons: string[]
}

// ==================== V1.2 新增：部门角色、文件库、入库任务、版本链与成果库 ====================

export type DepartmentRole = 'none' | 'read' | 'write' | 'lead'

export interface FileBlobRow {
  hash: string
  original_name: string
  file_ext: string
  mime_type: string
  byte_size: number
  space_id: number | null
  department_id: number | null
  origin: 'upload' | 'chat' | 'generated'
  created_by: string
  created_at: number
}

export type IngestJobType = 'blob_import' | 'space_scan' | 'file_reindex'
export type IngestJobStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'ocr_held'
  | 'failed'
  | 'cancelled'
  | 'skipped_poison'

export interface IngestJobRow {
  id: number
  job_type: IngestJobType
  space_id: number | null
  department_id: number | null
  blob_hash: string
  rel_path: string
  original_name: string
  ingest_mode: string
  version_group_id: string
  version_label: string
  status: IngestJobStatus
  priority: number
  est_ocr_pages: number
  crash_retries?: number
  retry_count?: number
  next_retry_at?: number
  error_msg: string
  result_doc_id: number | null
  result_draft_id: number | null
  created_by: string
  created_at: number
  updated_at: number
}

export type AssetVersionTargetType = 'company_cert' | 'registered_staff' | 'kb_doc' | 'output_file'

export interface AssetVersionRow {
  id: number
  target_type: AssetVersionTargetType
  version_group_id: string
  record_id: number
  version_no: number
  version_label: string
  source_ref: string
  effective_date: string
  is_latest: number
  note: string
  created_by: string
  created_at: number
}

export interface WorkspaceFileRow {
  id: number
  department_id: number
  file_name: string
  rel_path: string
  file_ext: string
  mime_type: string
  byte_size: number
  source_inputs_json: string
  version_group_id: string
  version_no: number
  is_latest: number
  description: string
  created_by: string
  updated_at: number
  created_at: number
}

// 草稿字段通用类型
export type DraftFields = Record<string, unknown>

// ==================== 保证金追踪 & 项目持续跟进/变更 ====================

export type DepositType =
  | '投标保证金'
  | '履约保证金'
  | '质量保证金'
  | '农民工工资保证金'
  | '押金'
  | '其他保证金'

export type DepositStatus = 'unreturned' | 'partial' | 'returned' | 'forfeited'

export interface ContractDepositRow {
  id: number
  contract_id: number | null
  department_id: number | null
  deposit_type: DepositType
  project_name: string
  payee_name: string
  payer_entity: string
  paid_amount: number
  paid_date: string
  expected_return_date: string
  return_condition: string
  returned_amount: number
  returned_date: string
  status: DepositStatus
  paid_source_ref: string
  return_source_ref: string
  file_hash: string
  note: string
  created_by: string
  created_at: number
  updated_at: number
}

export type ProjectTrackStatus = 'active' | 'paused' | 'completed' | 'archived'

export interface ProjectTrackRow {
  id: number
  department_id: number | null
  contract_id: number | null
  project_code: string
  project_name: string
  client_name: string
  lead_owner: string
  stage: string
  progress_pct: number
  status: ProjectTrackStatus
  overview: string
  client_requirements: string
  staffing_plan: string
  next_milestone: string
  source_ref: string
  note: string
  created_by: string
  created_at: number
  updated_at: number
}

export type ProjectChangeStatus = 'pending' | 'confirmed' | 'implemented' | 'rejected'

export interface ProjectChangeRow {
  id: number
  project_id: number
  change_no: string
  change_date: string
  initiator: string
  change_summary: string
  requirement_diff: string
  impact_schedule: string
  impact_amount: number
  status: ProjectChangeStatus
  source_ref: string
  note: string
  created_by: string
  created_at: number
  updated_at: number
}
