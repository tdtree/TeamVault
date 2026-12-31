import { writeAuditLog, type Db } from './db.js'
import { classifyEntity, ENTITY_RELATIONS } from './entity-classifier.js'
import type {
  AssetVersionRow,
  CompanyCertRow,
  EmployeeRow,
  EntityRelation,
  RegisteredStaffRow,
} from './types.js'

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/

const CERT_STATUSES = ['active', 'renewing', 'expired', 'archived'] as const
const STAFF_STATUSES = ['active', 'renewing', 'inactive'] as const
const EMPLOYEE_STATUSES = ['active', 'probation', 'resigned'] as const

export type CompanyCertStatus = (typeof CERT_STATUSES)[number]
export type RegisteredStaffStatus = (typeof STAFF_STATUSES)[number]
export type EmployeeStatus = (typeof EMPLOYEE_STATUSES)[number]

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function localDateString(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function hasOwn(obj: any, key: string): boolean {
  return Boolean(obj) && Object.prototype.hasOwnProperty.call(obj, key)
}

function pickField(obj: any, snake: string, camel: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined
  if (hasOwn(obj, snake)) return obj[snake]
  if (hasOwn(obj, camel)) return obj[camel]
  return undefined
}

function hasField(obj: any, snake: string, camel: string): boolean {
  return Boolean(obj) && typeof obj === 'object' && (hasOwn(obj, snake) || hasOwn(obj, camel))
}

function parseDateMs(dateStr: string): number | null {
  const m = DATE_RE.exec(String(dateStr ?? '').trim())
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const ms = Date.UTC(y, mo - 1, d)
  const check = new Date(ms)
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null
  }
  return ms
}

function isValidDate(value: string): boolean {
  return parseDateMs(value) !== null
}

function diffDays(from: string, to: string): number | null {
  const a = parseDateMs(from)
  const b = parseDateMs(to)
  if (a === null || b === null) return null
  return Math.round((b - a) / 86400000)
}

function addDays(dateStr: string, days: number): string {
  const ms = parseDateMs(dateStr)
  if (ms === null) return dateStr
  const d = new Date(ms + days * 86400000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
}

function parseDateField(value: unknown, label: string, required = false): string {
  const text = asText(value)
  if (!text) {
    if (required) throw new Error(`${label}不能为空`)
    return ''
  }
  if (!isValidDate(text)) throw new Error(`${label}格式应为 YYYY-MM-DD`)
  return text
}

function parseRemindDays(value: unknown, fallback: number): number {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) throw new Error('提前提醒天数必须为非负数字')
  return Math.floor(n)
}

function parseStatus<T extends string>(value: unknown, allowed: readonly T[], fallback: T, label: string): T {
  const raw = asText(value)
  if (!raw) return fallback
  if (!(allowed as readonly string[]).includes(raw)) throw new Error(`${label}取值无效`)
  return raw as T
}

function parseAttachments(value: unknown, fallbackJson = '[]'): string {
  if (value === undefined) return fallbackJson
  if (value === null || value === '') return '[]'
  let parsed: unknown
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return '[]'
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new Error('附件列表必须为合法的 JSON 数组')
    }
  } else {
    parsed = value
  }
  if (!Array.isArray(parsed)) throw new Error('附件列表必须为数组')
  for (const item of parsed) {
    const ok =
      typeof item === 'string' ||
      (item !== null && typeof item === 'object' && !Array.isArray(item))
    if (!ok) throw new Error('附件列表条目必须为字符串或对象')
  }
  return JSON.stringify(parsed)
}

function likeTerm(term: string): string {
  return `%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`
}

function clampLimit(value: number | undefined, def = 200, max = 500): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : def
  return Math.max(1, Math.min(max, n))
}

function localTodayOr(today?: string): string {
  const day = (today ?? localDateString()).trim()
  return isValidDate(day) ? day : localDateString()
}

// ==================== 企业证照 company_certs ====================

export interface ListCompanyCertsOptions {
  status?: string
  search?: string
  entityRelation?: string
  needsReview?: boolean
  limit?: number
  includeHistorical?: boolean
}

export interface CompanyCertInput {
  cert_name?: string
  certName?: string
  cert_category?: string
  certCategory?: string
  cert_no?: string
  certNo?: string
  holder_entity?: string
  holderEntity?: string
  issue_date?: string
  issueDate?: string
  expire_date?: string
  expireDate?: string
  remind_days?: number | string
  remindDays?: number | string
  status?: string
  source_ref?: string
  sourceRef?: string
  entity_relation?: string
  entityRelation?: string
  relation_reason?: string
  relationReason?: string
  user_guidance?: string
  userGuidance?: string
  needs_review?: number | boolean
  needsReview?: number | boolean
  note?: string
  last_reminded_date?: string
  lastRemindedDate?: string
  version_label?: string
  versionLabel?: string
}

export function getCompanyCert(db: Db, id: number): CompanyCertRow | null {
  const row = db.prepare(`SELECT * FROM company_certs WHERE id = ?`).get(id) as
    | CompanyCertRow
    | undefined
  return row ?? null
}

export function listCompanyCerts(db: Db, opts: ListCompanyCertsOptions = {}): CompanyCertRow[] {
  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.includeHistorical !== true) conditions.push('is_latest = 1')
  const status = (opts.status ?? '').trim()
  if (status) {
    if (!(CERT_STATUSES as readonly string[]).includes(status)) throw new Error('证照状态取值无效')
    conditions.push('status = ?')
    params.push(status)
  }
  const entityRelation = (opts.entityRelation ?? '').trim()
  if (entityRelation) {
    if (entityRelation === 'external') {
      conditions.push(`entity_relation IN ('subcontractor','partner','client')`)
    } else if (entityRelation === 'internal') {
      conditions.push(`entity_relation IN ('self','branch')`)
    } else {
      if (!(ENTITY_RELATIONS as readonly string[]).includes(entityRelation)) {
        throw new Error('单位关系筛选取值无效')
      }
      conditions.push('entity_relation = ?')
      params.push(entityRelation)
    }
  }
  if (opts.needsReview === true) {
    conditions.push(`(needs_review = 1 OR entity_relation = 'unknown')`)
  }
  const search = (opts.search ?? '').trim()
  if (search) {
    const like = likeTerm(search)
    conditions.push(
      `(cert_name LIKE ? ESCAPE '\\' OR cert_no LIKE ? ESCAPE '\\' OR holder_entity LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`,
    )
    params.push(like, like, like, like)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  params.push(clampLimit(opts.limit))
  return db
    .prepare(
      `SELECT * FROM company_certs ${where}
       ORDER BY (expire_date = '') ASC, expire_date DESC, id DESC LIMIT ?`,
    )
    .all(...params) as CompanyCertRow[]
}

export function createCompanyCert(
  db: Db,
  input: CompanyCertInput,
  username?: string,
  now: number = Date.now(),
): CompanyCertRow {
  const certName = asText(pickField(input, 'cert_name', 'certName'))
  if (!certName) throw new Error('证照名称不能为空')
  const category = asText(pickField(input, 'cert_category', 'certCategory')) || '资质证书'
  const certNo = asText(pickField(input, 'cert_no', 'certNo'))
  const holder = asText(pickField(input, 'holder_entity', 'holderEntity'))
  const issueDate = parseDateField(pickField(input, 'issue_date', 'issueDate'), '发证日期')
  const expireDate = parseDateField(pickField(input, 'expire_date', 'expireDate'), '到期日期')
  const remindDays = parseRemindDays(pickField(input, 'remind_days', 'remindDays'), 60)
  const status = parseStatus(input.status, CERT_STATUSES, 'active', '证照状态')
  const sourceRef = asText(pickField(input, 'source_ref', 'sourceRef'))
  const note = asText(input.note)
  const lastReminded = asText(pickField(input, 'last_reminded_date', 'lastRemindedDate'))
  const rawRelation = asText(pickField(input, 'entity_relation', 'entityRelation'))
  let entityRelation: EntityRelation
  let relationReason = asText(pickField(input, 'relation_reason', 'relationReason'))
  const userGuidance = asText(pickField(input, 'user_guidance', 'userGuidance'))
  let needsReview = 0
  if (rawRelation) {
    if (!(ENTITY_RELATIONS as readonly string[]).includes(rawRelation)) throw new Error('单位关系取值无效')
    entityRelation = rawRelation as EntityRelation
    needsReview = entityRelation === 'unknown' ? 1 : 0
    if (!relationReason) relationReason = '人工指定归属关系'
  } else {
    const cls = classifyEntity(db, { holderEntity: holder, certName, sourceRef })
    entityRelation = cls.relation
    relationReason = cls.reason
    needsReview = cls.needsReview
  }
  const createdBy = username ?? asText((input as any).created_by ?? (input as any).createdBy) ?? ''
  const info = db
    .prepare(
      `INSERT INTO company_certs
         (cert_name, cert_category, cert_no, holder_entity, issue_date, expire_date, remind_days,
          status, source_ref, note, last_reminded_date, entity_relation, relation_reason,
          user_guidance, needs_review, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      certName,
      category,
      certNo,
      holder,
      issueDate,
      expireDate,
      remindDays,
      status,
      sourceRef,
      note,
      lastReminded,
      entityRelation,
      relationReason,
      userGuidance,
      needsReview,
      createdBy || 'system',
      now,
    )
  const id = Number(info.lastInsertRowid)
  if (createdBy) {
    writeAuditLog(
      db,
      {
        username: createdBy,
        action: 'create_company_cert',
        target_type: 'company_cert',
        target_id: id,
        summary: `新建企业证照 #${id}：${certName}（到期 ${expireDate || '未填'}）`,
        snapshot: { cert_name: certName, cert_no: certNo, expire_date: expireDate, status },
      },
      now,
    )
  }
  return getCompanyCert(db, id) as CompanyCertRow
}

export function updateCompanyCert(
  db: Db,
  id: number,
  patch: CompanyCertInput,
  username?: string,
  now: number = Date.now(),
): CompanyCertRow {
  const existing = getCompanyCert(db, id)
  if (!existing) throw new Error(`企业证照 #${id} 不存在`)
  const certName = hasField(patch, 'cert_name', 'certName')
    ? asText(pickField(patch, 'cert_name', 'certName'))
    : existing.cert_name
  if (!certName) throw new Error('证照名称不能为空')
  const category = hasField(patch, 'cert_category', 'certCategory')
    ? asText(pickField(patch, 'cert_category', 'certCategory')) || '资质证书'
    : existing.cert_category
  const certNo = hasField(patch, 'cert_no', 'certNo')
    ? asText(pickField(patch, 'cert_no', 'certNo'))
    : existing.cert_no
  const holder = hasField(patch, 'holder_entity', 'holderEntity')
    ? asText(pickField(patch, 'holder_entity', 'holderEntity'))
    : existing.holder_entity
  const issueDate = hasField(patch, 'issue_date', 'issueDate')
    ? parseDateField(pickField(patch, 'issue_date', 'issueDate'), '发证日期')
    : existing.issue_date
  const expireDate = hasField(patch, 'expire_date', 'expireDate')
    ? parseDateField(pickField(patch, 'expire_date', 'expireDate'), '到期日期')
    : existing.expire_date
  const remindDays = hasField(patch, 'remind_days', 'remindDays')
    ? parseRemindDays(pickField(patch, 'remind_days', 'remindDays'), existing.remind_days)
    : existing.remind_days
  const status = hasOwn(patch, 'status')
    ? parseStatus(patch.status, CERT_STATUSES, existing.status, '证照状态')
    : existing.status
  const sourceRef = hasField(patch, 'source_ref', 'sourceRef')
    ? asText(pickField(patch, 'source_ref', 'sourceRef'))
    : existing.source_ref
  const note = hasOwn(patch, 'note') ? asText(patch.note) : existing.note
  const lastReminded = hasField(patch, 'last_reminded_date', 'lastRemindedDate')
    ? asText(pickField(patch, 'last_reminded_date', 'lastRemindedDate'))
    : existing.last_reminded_date
  let entityRelation: EntityRelation = (existing.entity_relation ?? 'unknown') as EntityRelation
  let relationReason = existing.relation_reason ?? ''
  let needsReview = Number(existing.needs_review ?? 0)
  const userGuidance = hasField(patch, 'user_guidance', 'userGuidance')
    ? asText(pickField(patch, 'user_guidance', 'userGuidance'))
    : (existing.user_guidance ?? '')
  if (hasField(patch, 'entity_relation', 'entityRelation')) {
    const rawRel = asText(pickField(patch, 'entity_relation', 'entityRelation')) || 'unknown'
    if (!(ENTITY_RELATIONS as readonly string[]).includes(rawRel)) throw new Error('单位关系取值无效')
    entityRelation = rawRel as EntityRelation
    relationReason = hasField(patch, 'relation_reason', 'relationReason')
      ? asText(pickField(patch, 'relation_reason', 'relationReason'))
      : '人工更新归属关系'
    needsReview = entityRelation === 'unknown' ? 1 : 0
  } else if (holder !== existing.holder_entity || sourceRef !== existing.source_ref) {
    const cls = classifyEntity(db, { holderEntity: holder, certName, sourceRef })
    entityRelation = cls.relation
    relationReason = cls.reason
    needsReview = cls.needsReview
  }
  db.prepare(
    `UPDATE company_certs
     SET cert_name = ?, cert_category = ?, cert_no = ?, holder_entity = ?, issue_date = ?,
         expire_date = ?, remind_days = ?, status = ?, source_ref = ?, note = ?, last_reminded_date = ?,
         entity_relation = ?, relation_reason = ?, user_guidance = ?, needs_review = ?
     WHERE id = ?`,
  ).run(
    certName,
    category,
    certNo,
    holder,
    issueDate,
    expireDate,
    remindDays,
    status,
    sourceRef,
    note,
    lastReminded,
    entityRelation,
    relationReason,
    userGuidance,
    needsReview,
    id,
  )
  const updated = getCompanyCert(db, id) as CompanyCertRow
  if (username) {
    writeAuditLog(
      db,
      {
        username,
        action: 'update_company_cert',
        target_type: 'company_cert',
        target_id: id,
        summary: `更新企业证照 #${id}：${certName}`,
        snapshot: { before: existing, after: updated },
      },
      now,
    )
  }
  return updated
}

export function deleteCompanyCert(
  db: Db,
  id: number,
  username?: string,
  now: number = Date.now(),
): boolean {
  const existing = getCompanyCert(db, id)
  if (!existing) return false
  const info = db.prepare(`DELETE FROM company_certs WHERE id = ?`).run(id)
  if (username && info.changes > 0) {
    writeAuditLog(
      db,
      {
        username,
        action: 'delete_company_cert',
        target_type: 'company_cert',
        target_id: id,
        summary: `删除企业证照 #${id}：${existing.cert_name}`,
        snapshot: existing,
      },
      now,
    )
  }
  return info.changes > 0
}

// ==================== 注册人员 registered_staff ====================

export function maskIdCard(value: unknown): string {
  const raw = asText(value).replace(/\s+/g, '')
  if (!raw) return ''
  if (raw.includes('*')) return raw
  if (/^\d{17}[\dXx]$/.test(raw) || /^\d{15}$/.test(raw)) {
    return `${raw.slice(0, 3)}${'*'.repeat(raw.length - 7)}${raw.slice(-4)}`
  }
  if (/^\d{8,}$/.test(raw)) {
    return `${raw.slice(0, 3)}${'*'.repeat(raw.length - 7)}${raw.slice(-4)}`
  }
  return raw
}

export interface ListRegisteredStaffOptions {
  status?: string
  search?: string
  limit?: number
  includeHistorical?: boolean
}

export interface RegisteredStaffInput {
  person_name?: string
  personName?: string
  id_card?: string
  idCard?: string
  id_card_masked?: string
  idCardMasked?: string
  specialty?: string
  cert_no?: string
  certNo?: string
  reg_unit?: string
  regUnit?: string
  social_security_status?: string
  socialSecurityStatus?: string
  contract_start?: string
  contractStart?: string
  contract_end?: string
  contractEnd?: string
  continuing_edu_due?: string
  continuingEduDue?: string
  remind_days?: number | string
  remindDays?: number | string
  status?: string
  attachments?: unknown
  attachments_json?: unknown
  attachmentsJson?: unknown
  note?: string
  last_reminded_date?: string
  lastRemindedDate?: string
  version_label?: string
  versionLabel?: string
}

export function getRegisteredStaff(db: Db, id: number): RegisteredStaffRow | null {
  const row = db.prepare(`SELECT * FROM registered_staff WHERE id = ?`).get(id) as
    | RegisteredStaffRow
    | undefined
  return row ?? null
}

export function listRegisteredStaff(
  db: Db,
  opts: ListRegisteredStaffOptions = {},
): RegisteredStaffRow[] {
  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.includeHistorical !== true) conditions.push('is_latest = 1')
  const status = (opts.status ?? '').trim()
  if (status) {
    if (!(STAFF_STATUSES as readonly string[]).includes(status)) throw new Error('注册人员状态取值无效')
    conditions.push('status = ?')
    params.push(status)
  }
  const search = (opts.search ?? '').trim()
  if (search) {
    const like = likeTerm(search)
    conditions.push(
      `(person_name LIKE ? ESCAPE '\\' OR specialty LIKE ? ESCAPE '\\' OR cert_no LIKE ? ESCAPE '\\' OR reg_unit LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`,
    )
    params.push(like, like, like, like, like)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  params.push(clampLimit(opts.limit))
  return db
    .prepare(
      `SELECT * FROM registered_staff ${where}
       ORDER BY (contract_end = '') ASC, contract_end DESC, id DESC LIMIT ?`,
    )
    .all(...params) as RegisteredStaffRow[]
}

function pickIdCardInput(input: any): unknown {
  if (!input || typeof input !== 'object') return undefined
  for (const key of ['id_card', 'idCard', 'id_card_masked', 'idCardMasked']) {
    if (hasOwn(input, key)) return input[key]
  }
  return undefined
}

function pickAttachmentsInput(input: any): unknown {
  if (!input || typeof input !== 'object') return undefined
  for (const key of ['attachments', 'attachments_json', 'attachmentsJson']) {
    if (hasOwn(input, key)) return input[key]
  }
  return undefined
}

export function createRegisteredStaff(
  db: Db,
  input: RegisteredStaffInput,
  username?: string,
  now: number = Date.now(),
): RegisteredStaffRow {
  const personName = asText(pickField(input, 'person_name', 'personName'))
  if (!personName) throw new Error('注册人员姓名不能为空')
  const idCardMasked = maskIdCard(pickIdCardInput(input))
  const specialty = asText(input.specialty)
  const certNo = asText(pickField(input, 'cert_no', 'certNo'))
  const regUnit = asText(pickField(input, 'reg_unit', 'regUnit'))
  const socialSecurity = asText(pickField(input, 'social_security_status', 'socialSecurityStatus'))
  const contractStart = parseDateField(pickField(input, 'contract_start', 'contractStart'), '合同开始日期')
  const contractEnd = parseDateField(pickField(input, 'contract_end', 'contractEnd'), '合同结束日期')
  const continuingDue = parseDateField(
    pickField(input, 'continuing_edu_due', 'continuingEduDue'),
    '继续教育到期日',
  )
  const remindDays = parseRemindDays(pickField(input, 'remind_days', 'remindDays'), 60)
  const status = parseStatus(input.status, STAFF_STATUSES, 'active', '注册人员状态')
  const attachmentsJson = parseAttachments(pickAttachmentsInput(input))
  const note = asText(input.note)
  const lastReminded = asText(pickField(input, 'last_reminded_date', 'lastRemindedDate'))
  const createdBy = username ?? asText((input as any).created_by ?? (input as any).createdBy) ?? ''
  const info = db
    .prepare(
      `INSERT INTO registered_staff
         (person_name, id_card_masked, specialty, cert_no, reg_unit, social_security_status,
          contract_start, contract_end, continuing_edu_due, remind_days, status, attachments_json,
          note, last_reminded_date, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      personName,
      idCardMasked,
      specialty,
      certNo,
      regUnit,
      socialSecurity,
      contractStart,
      contractEnd,
      continuingDue,
      remindDays,
      status,
      attachmentsJson,
      note,
      lastReminded,
      createdBy || 'system',
      now,
    )
  const id = Number(info.lastInsertRowid)
  if (createdBy) {
    writeAuditLog(
      db,
      {
        username: createdBy,
        action: 'create_registered_staff',
        target_type: 'registered_staff',
        target_id: id,
        summary: `新建注册人员 #${id}：${personName}`,
        snapshot: { person_name: personName, specialty, cert_no: certNo, status },
      },
      now,
    )
  }
  return getRegisteredStaff(db, id) as RegisteredStaffRow
}

export function updateRegisteredStaff(
  db: Db,
  id: number,
  patch: RegisteredStaffInput,
  username?: string,
  now: number = Date.now(),
): RegisteredStaffRow {
  const existing = getRegisteredStaff(db, id)
  if (!existing) throw new Error(`注册人员 #${id} 不存在`)
  const personName = hasField(patch, 'person_name', 'personName')
    ? asText(pickField(patch, 'person_name', 'personName'))
    : existing.person_name
  if (!personName) throw new Error('注册人员姓名不能为空')
  const idCardInput = pickIdCardInput(patch)
  const idCardMasked = idCardInput !== undefined ? maskIdCard(idCardInput) : existing.id_card_masked
  const specialty = hasOwn(patch, 'specialty') ? asText(patch.specialty) : existing.specialty
  const certNo = hasField(patch, 'cert_no', 'certNo')
    ? asText(pickField(patch, 'cert_no', 'certNo'))
    : existing.cert_no
  const regUnit = hasField(patch, 'reg_unit', 'regUnit')
    ? asText(pickField(patch, 'reg_unit', 'regUnit'))
    : existing.reg_unit
  const socialSecurity = hasField(patch, 'social_security_status', 'socialSecurityStatus')
    ? asText(pickField(patch, 'social_security_status', 'socialSecurityStatus'))
    : existing.social_security_status
  const contractStart = hasField(patch, 'contract_start', 'contractStart')
    ? parseDateField(pickField(patch, 'contract_start', 'contractStart'), '合同开始日期')
    : existing.contract_start
  const contractEnd = hasField(patch, 'contract_end', 'contractEnd')
    ? parseDateField(pickField(patch, 'contract_end', 'contractEnd'), '合同结束日期')
    : existing.contract_end
  const continuingDue = hasField(patch, 'continuing_edu_due', 'continuingEduDue')
    ? parseDateField(pickField(patch, 'continuing_edu_due', 'continuingEduDue'), '继续教育到期日')
    : existing.continuing_edu_due
  const remindDays = hasField(patch, 'remind_days', 'remindDays')
    ? parseRemindDays(pickField(patch, 'remind_days', 'remindDays'), existing.remind_days)
    : existing.remind_days
  const status = hasOwn(patch, 'status')
    ? parseStatus(patch.status, STAFF_STATUSES, existing.status, '注册人员状态')
    : existing.status
  const attachmentsInput = pickAttachmentsInput(patch)
  const attachmentsJson =
    attachmentsInput !== undefined
      ? parseAttachments(attachmentsInput)
      : existing.attachments_json
  const note = hasOwn(patch, 'note') ? asText(patch.note) : existing.note
  const lastReminded = hasField(patch, 'last_reminded_date', 'lastRemindedDate')
    ? asText(pickField(patch, 'last_reminded_date', 'lastRemindedDate'))
    : existing.last_reminded_date
  db.prepare(
    `UPDATE registered_staff
     SET person_name = ?, id_card_masked = ?, specialty = ?, cert_no = ?, reg_unit = ?,
         social_security_status = ?, contract_start = ?, contract_end = ?, continuing_edu_due = ?,
         remind_days = ?, status = ?, attachments_json = ?, note = ?, last_reminded_date = ?
     WHERE id = ?`,
  ).run(
    personName,
    idCardMasked,
    specialty,
    certNo,
    regUnit,
    socialSecurity,
    contractStart,
    contractEnd,
    continuingDue,
    remindDays,
    status,
    attachmentsJson,
    note,
    lastReminded,
    id,
  )
  const updated = getRegisteredStaff(db, id) as RegisteredStaffRow
  if (username) {
    writeAuditLog(
      db,
      {
        username,
        action: 'update_registered_staff',
        target_type: 'registered_staff',
        target_id: id,
        summary: `更新注册人员 #${id}：${personName}`,
        snapshot: { before: existing, after: updated },
      },
      now,
    )
  }
  return updated
}

export function deleteRegisteredStaff(
  db: Db,
  id: number,
  username?: string,
  now: number = Date.now(),
): boolean {
  const existing = getRegisteredStaff(db, id)
  if (!existing) return false
  const info = db.prepare(`DELETE FROM registered_staff WHERE id = ?`).run(id)
  if (username && info.changes > 0) {
    writeAuditLog(
      db,
      {
        username,
        action: 'delete_registered_staff',
        target_type: 'registered_staff',
        target_id: id,
        summary: `删除注册人员 #${id}：${existing.person_name}`,
        snapshot: existing,
      },
      now,
    )
  }
  return info.changes > 0
}

// ==================== 版本续期与版本历史 ====================

function ensureOldAssetVersion(
  db: Db,
  targetType: 'company_cert' | 'registered_staff',
  existing: {
    id: number
    version_label?: string
    created_by?: string
    created_at?: number
  },
  group: string,
  sourceRef: string,
  effectiveDate: string,
  note: string,
  actor: string,
  now: number,
): number {
  const rows = db
    .prepare(
      `SELECT * FROM asset_versions WHERE target_type = ? AND version_group_id = ? ORDER BY version_no DESC, id DESC`,
    )
    .all(targetType, group) as AssetVersionRow[]
  const existingRec = rows.find((r) => Number(r.record_id) === Number(existing.id))
  if (existingRec) return Number(existingRec.version_no)
  const maxNo = rows.reduce((m, r) => Math.max(m, Number(r.version_no)), 0)
  const no = maxNo + 1
  db.prepare(
    `INSERT INTO asset_versions
       (target_type, version_group_id, record_id, version_no, version_label, source_ref, effective_date, is_latest, note, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
  ).run(
    targetType,
    group,
    existing.id,
    no,
    existing.version_label || `v${no}`,
    sourceRef,
    effectiveDate,
    note,
    existing.created_by || actor || 'system',
    Number(existing.created_at) || now,
  )
  return no
}

export function renewCompanyCertVersion(
  db: Db,
  certId: number,
  input: CompanyCertInput,
  username?: string,
  now: number = Date.now(),
): CompanyCertRow {
  const existing = getCompanyCert(db, certId)
  if (!existing) throw new Error(`企业证照 #${certId} 不存在`)
  const actor = String(username ?? '').trim() || existing.created_by || 'system'
  const certName = hasField(input, 'cert_name', 'certName')
    ? asText(pickField(input, 'cert_name', 'certName'))
    : existing.cert_name
  if (!certName) throw new Error('证照名称不能为空')
  const category = hasField(input, 'cert_category', 'certCategory')
    ? asText(pickField(input, 'cert_category', 'certCategory')) || '资质证书'
    : existing.cert_category
  const certNo = hasField(input, 'cert_no', 'certNo')
    ? asText(pickField(input, 'cert_no', 'certNo'))
    : existing.cert_no
  const holder = hasField(input, 'holder_entity', 'holderEntity')
    ? asText(pickField(input, 'holder_entity', 'holderEntity'))
    : existing.holder_entity
  const issueDate = hasField(input, 'issue_date', 'issueDate')
    ? parseDateField(pickField(input, 'issue_date', 'issueDate'), '发证日期')
    : existing.issue_date
  const expireDate = hasField(input, 'expire_date', 'expireDate')
    ? parseDateField(pickField(input, 'expire_date', 'expireDate'), '到期日期')
    : existing.expire_date
  const remindDays = hasField(input, 'remind_days', 'remindDays')
    ? parseRemindDays(pickField(input, 'remind_days', 'remindDays'), existing.remind_days)
    : existing.remind_days
  const status = hasOwn(input, 'status')
    ? parseStatus(input.status, CERT_STATUSES, 'active', '证照状态')
    : 'active'
  const sourceRef = hasField(input, 'source_ref', 'sourceRef')
    ? asText(pickField(input, 'source_ref', 'sourceRef'))
    : existing.source_ref
  const note = hasOwn(input, 'note') ? asText(input.note) : existing.note
  const lastReminded = hasField(input, 'last_reminded_date', 'lastRemindedDate')
    ? asText(pickField(input, 'last_reminded_date', 'lastRemindedDate'))
    : ''
  const labelInput = asText(pickField(input, 'version_label', 'versionLabel'))

  const tx = db.transaction(() => {
    const group = String(existing.version_group_id ?? '').trim() || `cert-${existing.id}`
    const oldNo = ensureOldAssetVersion(
      db,
      'company_cert',
      existing,
      group,
      existing.source_ref || '',
      existing.issue_date || '',
      existing.note || '',
      actor,
      now,
    )
    const maxNo = Number(
      (
        db
          .prepare(
            `SELECT COALESCE(MAX(version_no), 0) AS m FROM asset_versions WHERE target_type = 'company_cert' AND version_group_id = ?`,
          )
          .get(group) as { m: number }
      ).m,
    )
    const newNo = Math.max(oldNo, maxNo) + 1
    const versionLabel = labelInput || `v${newNo}`
    db.prepare(
      `UPDATE asset_versions SET is_latest = 0 WHERE target_type = 'company_cert' AND version_group_id = ?`,
    ).run(group)
    db.prepare(
      `UPDATE company_certs
       SET is_latest = 0, version_group_id = ?,
           version_label = CASE WHEN version_label = '' THEN ? ELSE version_label END
       WHERE id = ?`,
    ).run(group, `v${oldNo}`, existing.id)
    const info = db
      .prepare(
        `INSERT INTO company_certs
           (cert_name, cert_category, cert_no, holder_entity, issue_date, expire_date, remind_days,
            status, source_ref, note, last_reminded_date, created_by, created_at,
            version_group_id, version_label, is_latest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        certName,
        category,
        certNo,
        holder,
        issueDate,
        expireDate,
        remindDays,
        status,
        sourceRef,
        note,
        lastReminded,
        actor,
        now,
        group,
        versionLabel,
      )
    const newId = Number(info.lastInsertRowid)
    db.prepare(
      `INSERT INTO asset_versions
         (target_type, version_group_id, record_id, version_no, version_label, source_ref, effective_date, is_latest, note, created_by, created_at)
       VALUES ('company_cert', ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    ).run(group, newId, newNo, versionLabel, sourceRef, issueDate, note, actor, now)
    writeAuditLog(
      db,
      {
        username: actor,
        action: 'renew_company_cert',
        target_type: 'company_cert',
        target_id: newId,
        summary: `证照续期 #${existing.id} -> #${newId}：${certName}（到期 ${expireDate || '未填'}）`,
        snapshot: {
          previous_id: existing.id,
          new_id: newId,
          version_group_id: group,
          version_no: newNo,
          version_label: versionLabel,
          expire_date: expireDate,
        },
      },
      now,
    )
    return newId
  })
  const newId = tx()
  return getCompanyCert(db, newId) as CompanyCertRow
}

export function renewRegisteredStaffVersion(
  db: Db,
  staffId: number,
  input: RegisteredStaffInput,
  username?: string,
  now: number = Date.now(),
): RegisteredStaffRow {
  const existing = getRegisteredStaff(db, staffId)
  if (!existing) throw new Error(`注册人员 #${staffId} 不存在`)
  const actor = String(username ?? '').trim() || existing.created_by || 'system'
  const personName = hasField(input, 'person_name', 'personName')
    ? asText(pickField(input, 'person_name', 'personName'))
    : existing.person_name
  if (!personName) throw new Error('注册人员姓名不能为空')
  const idCardInput = pickIdCardInput(input)
  const idCardMasked = idCardInput !== undefined ? maskIdCard(idCardInput) : existing.id_card_masked
  const specialty = hasOwn(input, 'specialty') ? asText(input.specialty) : existing.specialty
  const certNo = hasField(input, 'cert_no', 'certNo')
    ? asText(pickField(input, 'cert_no', 'certNo'))
    : existing.cert_no
  const regUnit = hasField(input, 'reg_unit', 'regUnit')
    ? asText(pickField(input, 'reg_unit', 'regUnit'))
    : existing.reg_unit
  const socialSecurity = hasField(input, 'social_security_status', 'socialSecurityStatus')
    ? asText(pickField(input, 'social_security_status', 'socialSecurityStatus'))
    : existing.social_security_status
  const contractStart = hasField(input, 'contract_start', 'contractStart')
    ? parseDateField(pickField(input, 'contract_start', 'contractStart'), '合同开始日期')
    : existing.contract_start
  const contractEnd = hasField(input, 'contract_end', 'contractEnd')
    ? parseDateField(pickField(input, 'contract_end', 'contractEnd'), '合同结束日期')
    : existing.contract_end
  const continuingDue = hasField(input, 'continuing_edu_due', 'continuingEduDue')
    ? parseDateField(pickField(input, 'continuing_edu_due', 'continuingEduDue'), '继续教育到期日')
    : existing.continuing_edu_due
  const remindDays = hasField(input, 'remind_days', 'remindDays')
    ? parseRemindDays(pickField(input, 'remind_days', 'remindDays'), existing.remind_days)
    : existing.remind_days
  const status = hasOwn(input, 'status')
    ? parseStatus(input.status, STAFF_STATUSES, 'active', '注册人员状态')
    : 'active'
  const attachmentsInput = pickAttachmentsInput(input)
  const attachmentsJson =
    attachmentsInput !== undefined ? parseAttachments(attachmentsInput) : existing.attachments_json
  const note = hasOwn(input, 'note') ? asText(input.note) : existing.note
  const lastReminded = hasField(input, 'last_reminded_date', 'lastRemindedDate')
    ? asText(pickField(input, 'last_reminded_date', 'lastRemindedDate'))
    : ''
  const labelInput = asText(pickField(input, 'version_label', 'versionLabel'))

  const tx = db.transaction(() => {
    const group = String(existing.version_group_id ?? '').trim() || `staff-${existing.id}`
    const oldNo = ensureOldAssetVersion(
      db,
      'registered_staff',
      existing,
      group,
      '',
      existing.contract_start || '',
      existing.note || '',
      actor,
      now,
    )
    const maxNo = Number(
      (
        db
          .prepare(
            `SELECT COALESCE(MAX(version_no), 0) AS m FROM asset_versions WHERE target_type = 'registered_staff' AND version_group_id = ?`,
          )
          .get(group) as { m: number }
      ).m,
    )
    const newNo = Math.max(oldNo, maxNo) + 1
    const versionLabel = labelInput || `v${newNo}`
    db.prepare(
      `UPDATE asset_versions SET is_latest = 0 WHERE target_type = 'registered_staff' AND version_group_id = ?`,
    ).run(group)
    db.prepare(
      `UPDATE registered_staff
       SET is_latest = 0, version_group_id = ?,
           version_label = CASE WHEN version_label = '' THEN ? ELSE version_label END
       WHERE id = ?`,
    ).run(group, `v${oldNo}`, existing.id)
    const info = db
      .prepare(
        `INSERT INTO registered_staff
           (person_name, id_card_masked, specialty, cert_no, reg_unit, social_security_status,
            contract_start, contract_end, continuing_edu_due, remind_days, status, attachments_json,
            note, last_reminded_date, created_by, created_at, version_group_id, version_label, is_latest)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        personName,
        idCardMasked,
        specialty,
        certNo,
        regUnit,
        socialSecurity,
        contractStart,
        contractEnd,
        continuingDue,
        remindDays,
        status,
        attachmentsJson,
        note,
        lastReminded,
        actor,
        now,
        group,
        versionLabel,
      )
    const newId = Number(info.lastInsertRowid)
    db.prepare(
      `INSERT INTO asset_versions
         (target_type, version_group_id, record_id, version_no, version_label, source_ref, effective_date, is_latest, note, created_by, created_at)
       VALUES ('registered_staff', ?, ?, ?, ?, '', ?, 1, ?, ?, ?)`,
    ).run(group, newId, newNo, versionLabel, contractStart, note, actor, now)
    writeAuditLog(
      db,
      {
        username: actor,
        action: 'renew_registered_staff',
        target_type: 'registered_staff',
        target_id: newId,
        summary: `注册人员续期 #${existing.id} -> #${newId}：${personName}`,
        snapshot: {
          previous_id: existing.id,
          new_id: newId,
          version_group_id: group,
          version_no: newNo,
          version_label: versionLabel,
          cert_no: certNo,
          contract_end: contractEnd,
        },
      },
      now,
    )
    return newId
  })
  const newId = tx()
  return getRegisteredStaff(db, newId) as RegisteredStaffRow
}

export function listAssetVersions(
  db: Db,
  targetType: AssetVersionRow['target_type'],
  versionGroupId: string,
): AssetVersionRow[] {
  const group = String(versionGroupId ?? '').trim()
  if (!group) return []
  return db
    .prepare(
      `SELECT * FROM asset_versions
       WHERE target_type = ? AND version_group_id = ?
       ORDER BY version_no DESC, id DESC`,
    )
    .all(targetType, group) as AssetVersionRow[]
}

// ==================== 员工档案 employees ====================

export interface ListEmployeesOptions {
  status?: string
  search?: string
  departmentCode?: string
  limit?: number
}

export interface EmployeeInput {
  emp_name?: string
  empName?: string
  department_code?: string
  departmentCode?: string
  job_title?: string
  jobTitle?: string
  phone?: string
  hire_date?: string
  hireDate?: string
  probation_end?: string
  probationEnd?: string
  contract_start?: string
  contractStart?: string
  contract_end?: string
  contractEnd?: string
  remind_days?: number | string
  remindDays?: number | string
  status?: string
  attachments?: unknown
  attachments_json?: unknown
  attachmentsJson?: unknown
  note?: string
  last_reminded_date?: string
  lastRemindedDate?: string
}

export function getEmployee(db: Db, id: number): EmployeeRow | null {
  const row = db.prepare(`SELECT * FROM employees WHERE id = ?`).get(id) as EmployeeRow | undefined
  return row ?? null
}

export function listEmployees(db: Db, opts: ListEmployeesOptions = {}): EmployeeRow[] {
  const conditions: string[] = []
  const params: unknown[] = []
  const status = (opts.status ?? '').trim()
  if (status) {
    if (!(EMPLOYEE_STATUSES as readonly string[]).includes(status)) throw new Error('员工状态取值无效')
    conditions.push('status = ?')
    params.push(status)
  }
  const dept = (opts.departmentCode ?? '').trim()
  if (dept) {
    conditions.push('department_code = ?')
    params.push(dept)
  }
  const search = (opts.search ?? '').trim()
  if (search) {
    const like = likeTerm(search)
    conditions.push(
      `(emp_name LIKE ? ESCAPE '\\' OR department_code LIKE ? ESCAPE '\\' OR job_title LIKE ? ESCAPE '\\' OR phone LIKE ? ESCAPE '\\' OR note LIKE ? ESCAPE '\\')`,
    )
    params.push(like, like, like, like, like)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  params.push(clampLimit(opts.limit))
  return db
    .prepare(
      `SELECT * FROM employees ${where}
       ORDER BY (contract_end = '') ASC, contract_end DESC, id DESC LIMIT ?`,
    )
    .all(...params) as EmployeeRow[]
}

export function createEmployee(
  db: Db,
  input: EmployeeInput,
  username?: string,
  now: number = Date.now(),
): EmployeeRow {
  const empName = asText(pickField(input, 'emp_name', 'empName'))
  if (!empName) throw new Error('员工姓名不能为空')
  const departmentCode = asText(pickField(input, 'department_code', 'departmentCode'))
  const jobTitle = asText(pickField(input, 'job_title', 'jobTitle'))
  const phone = asText(input.phone)
  const hireDate = parseDateField(pickField(input, 'hire_date', 'hireDate'), '入职日期')
  const probationEnd = parseDateField(pickField(input, 'probation_end', 'probationEnd'), '试用期结束日')
  const contractStart = parseDateField(pickField(input, 'contract_start', 'contractStart'), '合同开始日期')
  const contractEnd = parseDateField(pickField(input, 'contract_end', 'contractEnd'), '合同结束日期')
  const remindDays = parseRemindDays(pickField(input, 'remind_days', 'remindDays'), 45)
  const status = parseStatus(input.status, EMPLOYEE_STATUSES, 'active', '员工状态')
  const attachmentsJson = parseAttachments(pickAttachmentsInput(input))
  const note = asText(input.note)
  const lastReminded = asText(pickField(input, 'last_reminded_date', 'lastRemindedDate'))
  const createdBy = username ?? asText((input as any).created_by ?? (input as any).createdBy) ?? ''
  const info = db
    .prepare(
      `INSERT INTO employees
         (emp_name, department_code, job_title, phone, hire_date, probation_end, contract_start,
          contract_end, remind_days, status, attachments_json, note, last_reminded_date, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      empName,
      departmentCode,
      jobTitle,
      phone,
      hireDate,
      probationEnd,
      contractStart,
      contractEnd,
      remindDays,
      status,
      attachmentsJson,
      note,
      lastReminded,
      createdBy || 'system',
      now,
    )
  const id = Number(info.lastInsertRowid)
  if (createdBy) {
    writeAuditLog(
      db,
      {
        username: createdBy,
        action: 'create_employee',
        target_type: 'employee',
        target_id: id,
        summary: `新建员工档案 #${id}：${empName}`,
        snapshot: { emp_name: empName, department_code: departmentCode, status },
      },
      now,
    )
  }
  return getEmployee(db, id) as EmployeeRow
}

export function updateEmployee(
  db: Db,
  id: number,
  patch: EmployeeInput,
  username?: string,
  now: number = Date.now(),
): EmployeeRow {
  const existing = getEmployee(db, id)
  if (!existing) throw new Error(`员工档案 #${id} 不存在`)
  const empName = hasField(patch, 'emp_name', 'empName')
    ? asText(pickField(patch, 'emp_name', 'empName'))
    : existing.emp_name
  if (!empName) throw new Error('员工姓名不能为空')
  const departmentCode = hasField(patch, 'department_code', 'departmentCode')
    ? asText(pickField(patch, 'department_code', 'departmentCode'))
    : existing.department_code
  const jobTitle = hasField(patch, 'job_title', 'jobTitle')
    ? asText(pickField(patch, 'job_title', 'jobTitle'))
    : existing.job_title
  const phone = hasOwn(patch, 'phone') ? asText(patch.phone) : existing.phone
  const hireDate = hasField(patch, 'hire_date', 'hireDate')
    ? parseDateField(pickField(patch, 'hire_date', 'hireDate'), '入职日期')
    : existing.hire_date
  const probationEnd = hasField(patch, 'probation_end', 'probationEnd')
    ? parseDateField(pickField(patch, 'probation_end', 'probationEnd'), '试用期结束日')
    : existing.probation_end
  const contractStart = hasField(patch, 'contract_start', 'contractStart')
    ? parseDateField(pickField(patch, 'contract_start', 'contractStart'), '合同开始日期')
    : existing.contract_start
  const contractEnd = hasField(patch, 'contract_end', 'contractEnd')
    ? parseDateField(pickField(patch, 'contract_end', 'contractEnd'), '合同结束日期')
    : existing.contract_end
  const remindDays = hasField(patch, 'remind_days', 'remindDays')
    ? parseRemindDays(pickField(patch, 'remind_days', 'remindDays'), existing.remind_days)
    : existing.remind_days
  const status = hasOwn(patch, 'status')
    ? parseStatus(patch.status, EMPLOYEE_STATUSES, existing.status, '员工状态')
    : existing.status
  const attachmentsInput = pickAttachmentsInput(patch)
  const attachmentsJson =
    attachmentsInput !== undefined
      ? parseAttachments(attachmentsInput)
      : existing.attachments_json
  const note = hasOwn(patch, 'note') ? asText(patch.note) : existing.note
  const lastReminded = hasField(patch, 'last_reminded_date', 'lastRemindedDate')
    ? asText(pickField(patch, 'last_reminded_date', 'lastRemindedDate'))
    : existing.last_reminded_date
  db.prepare(
    `UPDATE employees
     SET emp_name = ?, department_code = ?, job_title = ?, phone = ?, hire_date = ?,
         probation_end = ?, contract_start = ?, contract_end = ?, remind_days = ?, status = ?,
         attachments_json = ?, note = ?, last_reminded_date = ?
     WHERE id = ?`,
  ).run(
    empName,
    departmentCode,
    jobTitle,
    phone,
    hireDate,
    probationEnd,
    contractStart,
    contractEnd,
    remindDays,
    status,
    attachmentsJson,
    note,
    lastReminded,
    id,
  )
  const updated = getEmployee(db, id) as EmployeeRow
  if (username) {
    writeAuditLog(
      db,
      {
        username,
        action: 'update_employee',
        target_type: 'employee',
        target_id: id,
        summary: `更新员工档案 #${id}：${empName}`,
        snapshot: { before: existing, after: updated },
      },
      now,
    )
  }
  return updated
}

export function deleteEmployee(
  db: Db,
  id: number,
  username?: string,
  now: number = Date.now(),
): boolean {
  const existing = getEmployee(db, id)
  if (!existing) return false
  const info = db.prepare(`DELETE FROM employees WHERE id = ?`).run(id)
  if (username && info.changes > 0) {
    writeAuditLog(
      db,
      {
        username,
        action: 'delete_employee',
        target_type: 'employee',
        target_id: id,
        summary: `删除员工档案 #${id}：${existing.emp_name}`,
        snapshot: existing,
      },
      now,
    )
  }
  return info.changes > 0
}

// ==================== 5 类红灯到期聚合 ====================

export interface FiveCategoryAlerts {
  categories: {
    registeredStaff: any[]
    companyCerts: any[]
    employees: any[]
    overdueMilestones: any[]
    overdueInvoices: any[]
    overdueDeposits: any[]
  }
  totalAlerts: number
  legacyExpirations: any[]
}

function effectiveRemindDays(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

function pickUrgentDue(
  row: { id: number },
  candidates: Array<{ field: string; date: string; daysLeft: number }>,
  remindDays: number,
): any | null {
  let best: { field: string; date: string; daysLeft: number } | null = null
  for (const c of candidates) {
    if (!c.date) continue
    if (c.daysLeft > remindDays) continue
    if (!best || c.daysLeft < best.daysLeft) best = c
  }
  if (!best) return null
  return {
    ...row,
    due_field: best.field,
    due_date: best.date,
    days_left: best.daysLeft,
    overdue_days: best.daysLeft < 0 ? -best.daysLeft : 0,
  }
}

export function listAllExpirations(db: Db, today?: string): FiveCategoryAlerts {
  const day = localTodayOr(today)
  const maxScan = 500
  const maxWindowCutoff = addDays(day, 366)

  // 1) 注册人员：合同/继续教育到期（SQL 预筛上限 + 窗口内）
  const registeredStaff: any[] = []
  const staffRows = db
    .prepare(
      `SELECT * FROM registered_staff
       WHERE status IN ('active','renewing') AND is_latest = 1
         AND ((contract_end != '' AND contract_end <= ?) OR (continuing_edu_due != '' AND continuing_edu_due <= ?))
       ORDER BY id ASC LIMIT ?`,
    )
    .all(maxWindowCutoff, maxWindowCutoff, maxScan) as RegisteredStaffRow[]
  for (const row of staffRows) {
    const remindDays = effectiveRemindDays(row.remind_days, 60)
    const candidates: Array<{ field: string; date: string; daysLeft: number }> = []
    for (const field of ['contract_end', 'continuing_edu_due'] as const) {
      const date = String((row as any)[field] ?? '').trim()
      if (!date) continue
      const daysLeft = diffDays(day, date)
      if (daysLeft === null) continue
      candidates.push({ field, date, daysLeft })
    }
    const item = pickUrgentDue(row, candidates, remindDays)
    if (item) registeredStaff.push(item)
  }
  registeredStaff.sort((a, b) => a.days_left - b.days_left || a.id - b.id)

  // 2) 企业证照：到期日
  const companyCerts: any[] = []
  const certRows = db
    .prepare(
      `SELECT * FROM company_certs
       WHERE status IN ('active','renewing') AND is_latest = 1
         AND expire_date != '' AND expire_date <= ?
       ORDER BY expire_date ASC, id ASC LIMIT ?`,
    )
    .all(maxWindowCutoff, maxScan) as CompanyCertRow[]
  for (const row of certRows) {
    const remindDays = effectiveRemindDays(row.remind_days, 60)
    const date = String(row.expire_date ?? '').trim()
    if (!date) continue
    const daysLeft = diffDays(day, date)
    if (daysLeft === null || daysLeft > remindDays) continue
    companyCerts.push({
      ...row,
      due_field: 'expire_date',
      due_date: date,
      days_left: daysLeft,
      overdue_days: daysLeft < 0 ? -daysLeft : 0,
    })
  }
  companyCerts.sort((a, b) => a.days_left - b.days_left || a.id - b.id)

  // 3) 员工：劳动合同/试用期到期
  const employees: any[] = []
  const empRows = db
    .prepare(
      `SELECT * FROM employees
       WHERE status IN ('active','probation')
         AND ((contract_end != '' AND contract_end <= ?) OR (probation_end != '' AND probation_end <= ?))
       ORDER BY id ASC LIMIT ?`,
    )
    .all(maxWindowCutoff, maxWindowCutoff, maxScan) as EmployeeRow[]
  for (const row of empRows) {
    const remindDays = effectiveRemindDays(row.remind_days, 45)
    const candidates: Array<{ field: string; date: string; daysLeft: number }> = []
    for (const field of ['contract_end', 'probation_end'] as const) {
      const date = String((row as any)[field] ?? '').trim()
      if (!date) continue
      const daysLeft = diffDays(day, date)
      if (daysLeft === null) continue
      candidates.push({ field, date, daysLeft })
    }
    const item = pickUrgentDue(row, candidates, remindDays)
    if (item) employees.push(item)
  }
  employees.sort((a, b) => a.days_left - b.days_left || a.id - b.id)

  // 4) 合同 pending 收款节点（due_date <= today + 7）
  const cutoff = addDays(day, 7)
  const milestoneRows = db
    .prepare(
      `SELECT m.*, c.contract_no AS contract_no, c.customer_name AS customer_name,
              c.project_name AS project_name, c.signing_entity AS signing_entity
       FROM contract_milestones m
       JOIN contracts c ON c.id = m.contract_id
       WHERE m.status = 'pending' AND m.due_date != '' AND m.due_date <= ?
         AND COALESCE(c.exclude_from_finance, 0) = 0
       ORDER BY m.due_date ASC, m.id ASC LIMIT ?`,
    )
    .all(cutoff, maxScan) as any[]
  const overdueMilestones: any[] = []
  for (const row of milestoneRows) {
    const diff = diffDays(day, row.due_date)
    if (diff === null) continue
    overdueMilestones.push({
      ...row,
      overdue_days: diff < 0 ? -diff : 0,
      days_until_due: diff,
    })
  }

  // 5) 已开票超期未回款合同
  const setting = db
    .prepare(`SELECT ar_aging_alert_days FROM app_settings WHERE id = 1`)
    .get() as { ar_aging_alert_days?: number } | undefined
  const rawThreshold = setting?.ar_aging_alert_days
  const alertDays =
    typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) ? rawThreshold : 60
  const invoiceRows = db
    .prepare(
      `SELECT * FROM v_contract_progress
       WHERE invoiced_unpaid > 0 AND oldest_invoice_days >= ?
         AND COALESCE(exclude_from_finance, 0) = 0
       ORDER BY oldest_invoice_days DESC, invoiced_unpaid DESC, id DESC LIMIT ?`,
    )
    .all(alertDays, maxScan) as any[]
  const overdueInvoices = invoiceRows.map((row) => ({
    ...row,
    overdue_days: Number(row.oldest_invoice_days ?? 0),
    ar_aging_alert_days: alertDays,
  }))

  // 6) 超期未退回保证金（上限 100）
  let overdueDeposits: any[] = []
  try {
    overdueDeposits = db
      .prepare(
        `SELECT d.id, d.deposit_type, d.project_name, d.payee_name,
                d.paid_amount, d.returned_amount,
                ROUND(MAX(0, d.paid_amount - d.returned_amount), 2) AS unreturned_amount,
                d.expected_return_date,
                CAST(julianday(?) - julianday(d.expected_return_date) AS INTEGER) AS overdue_days,
                d.contract_id, c.contract_no AS contract_no
         FROM contract_deposits d
         LEFT JOIN contracts c ON c.id = d.contract_id
         WHERE d.status IN ('unreturned','partial')
           AND (d.paid_amount - d.returned_amount) > 0
           AND d.expected_return_date != ''
           AND d.expected_return_date < ?
           AND (c.id IS NULL OR COALESCE(c.exclude_from_finance, 0) = 0)
         ORDER BY d.expected_return_date ASC, d.id ASC
         LIMIT 100`,
      )
      .all(day, day) as any[]
  } catch {
    overdueDeposits = []
  }

  // 兼容保留旧 expirations 表数据
  const legacyExpirations: any[] = []
  const legacyRows = db
    .prepare(`SELECT * FROM expirations WHERE status = 'active' ORDER BY expire_date ASC, id ASC LIMIT ?`)
    .all(maxScan) as any[]
  for (const row of legacyRows) {
    const daysLeft = diffDays(day, String(row.expire_date ?? '').trim())
    if (daysLeft === null) continue
    legacyExpirations.push({
      ...row,
      days_left: daysLeft,
      overdue_days: daysLeft < 0 ? -daysLeft : 0,
    })
  }

  const totalAlerts =
    registeredStaff.length +
    companyCerts.length +
    employees.length +
    overdueMilestones.length +
    overdueInvoices.length +
    overdueDeposits.length

  return {
    categories: {
      registeredStaff,
      companyCerts,
      employees,
      overdueMilestones,
      overdueInvoices,
      overdueDeposits,
    },
    totalAlerts,
    legacyExpirations,
  }
}
