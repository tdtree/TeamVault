// 自定义分类与灵活业务记录 DAO（支持 AI 自动归类、自动建类、明细项与任意扩展字段）
import { createHash } from 'node:crypto'
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'

export interface LineItem {
  name: string
  qty?: number | string | null
  unit?: string
  unit_price?: number | string | null
  amount?: number | string | null
  spec?: string
}

export interface CustomCategoryRow {
  id: number
  code: string
  name: string
  description: string
  icon: string
  schema_json: string
  schema: string[]
  auto_created: number
  created_by: string
  created_at: number
  record_count?: number
}

export interface CustomRecordRow {
  id: number
  category_code: string
  category_name?: string
  title: string
  summary: string
  amount: number | null
  record_date: string
  counterparty: string
  fields_json: string
  fields: Record<string, any>
  line_items_json: string
  line_items: LineItem[]
  note: string
  source_ref: string
  status: string
  created_by: string
  created_at: number
  updated_at: number
}

function safeJsonParse<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw.trim()) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function slugifyCategoryCode(name: string): string {
  const clean = String(name ?? '').trim().toLowerCase()
  const ascii = clean.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  if (ascii && ascii.length >= 2) return `cat_${ascii.slice(0, 28)}`
  const hash = createHash('sha1').update(clean || 'custom').digest('hex').slice(0, 8)
  return `cat_${hash}`
}

export function normalizeLineItems(raw: unknown): LineItem[] {
  if (!Array.isArray(raw)) return []
  const out: LineItem[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, any>
    const name = String(obj.name ?? obj.item ?? obj.title ?? obj.label ?? '').trim()
    const spec = String(obj.spec ?? obj.desc ?? obj.description ?? obj.note ?? obj.remark ?? '').trim()
    const unit = String(obj.unit ?? '').trim()
    const qtyRaw = obj.qty ?? obj.quantity ?? obj.count
    const unitPriceRaw = obj.unit_price ?? obj.unitPrice ?? obj.price
    const amountRaw = obj.amount ?? obj.subtotal ?? obj.total
    if (!name && !spec) continue
    const toNumOrNull = (v: unknown): number | null => {
      if (v === undefined || v === null || v === '') return null
      if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 100) / 100 : null
      const s = String(v).replace(/[,，\s¥￥$元]/g, '')
      const n = Number(s)
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : null
    }
    const row: LineItem = { name: name || spec.slice(0, 24) }
    const qty = toNumOrNull(qtyRaw)
    if (qty !== null) row.qty = qty
    if (unit) row.unit = unit
    const unitPrice = toNumOrNull(unitPriceRaw)
    if (unitPrice !== null) row.unit_price = unitPrice
    const amount = toNumOrNull(amountRaw)
    if (amount !== null) row.amount = amount
    if (spec) row.spec = spec
    out.push(row)
  }
  return out
}

export function normalizeExtraFields(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = String(k ?? '').trim()
    if (!key) continue
    if (v === undefined || v === null) continue
    const val = typeof v === 'object' ? JSON.stringify(v) : String(v).trim()
    if (!val) continue
    out[key.slice(0, 40)] = val.slice(0, 500)
  }
  return out
}

function hydrateCategory(row: any): CustomCategoryRow {
  return {
    ...row,
    id: Number(row.id),
    auto_created: Number(row.auto_created ?? 0),
    created_at: Number(row.created_at ?? 0),
    schema: safeJsonParse<string[]>(row.schema_json, []),
    record_count: row.record_count !== undefined ? Number(row.record_count) : undefined,
  }
}

function hydrateRecord(row: any): CustomRecordRow {
  return {
    ...row,
    id: Number(row.id),
    amount: row.amount === null || row.amount === undefined ? null : Number(row.amount),
    fields: safeJsonParse<Record<string, any>>(row.fields_json, {}),
    line_items: safeJsonParse<LineItem[]>(row.line_items_json, []),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
  }
}

export function listCustomCategories(db: Db): CustomCategoryRow[] {
  const rows = db
    .prepare(
      `SELECT c.*,
         (SELECT COUNT(*) FROM custom_records r WHERE r.category_code = c.code) AS record_count
       FROM custom_categories c
       ORDER BY c.auto_created ASC, c.created_at DESC, c.id DESC
       LIMIT 200`,
    )
    .all() as any[]
  return rows.map(hydrateCategory)
}

export function getCustomCategoryByCodeOrName(db: Db, codeOrName: string): CustomCategoryRow | null {
  const key = String(codeOrName ?? '').trim()
  if (!key) return null
  const row = db
    .prepare(`SELECT * FROM custom_categories WHERE code = ? OR lower(name) = lower(?) LIMIT 1`)
    .get(key, key) as any
  return row ? hydrateCategory(row) : null
}

export function ensureCustomCategory(
  db: Db,
  input: {
    code?: string
    name: string
    description?: string
    icon?: string
    schema?: string[]
    auto_created?: boolean
    created_by: string
  },
  now: number = Date.now(),
): CustomCategoryRow {
  const name = String(input.name ?? '').trim()
  if (!name) throw new Error('分类名称不能为空')
  const existing = getCustomCategoryByCodeOrName(db, input.code || name)
  if (existing) return existing
  const byName = getCustomCategoryByCodeOrName(db, name)
  if (byName) return byName

  const code = String(input.code ?? '').trim() || slugifyCategoryCode(name)
  const schema = Array.isArray(input.schema)
    ? input.schema.map((s) => String(s ?? '').trim()).filter(Boolean)
    : []
  const info = db
    .prepare(
      `INSERT INTO custom_categories (code, name, description, icon, schema_json, auto_created, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      code,
      name,
      String(input.description ?? '').trim(),
      String(input.icon ?? 'tag').trim() || 'tag',
      JSON.stringify(schema),
      input.auto_created ? 1 : 0,
      input.created_by || 'system',
      now,
    )
  writeAuditLog(
    db,
    {
      username: input.created_by || 'system',
      action: input.auto_created ? 'auto_create_category' : 'create_category',
      target_type: 'custom_category',
      target_id: Number(info.lastInsertRowid),
      summary: `${input.auto_created ? 'AI 自动创建' : '新建'}业务分类：${name}（${code}）`,
      snapshot: { code, name, schema },
    },
    now,
  )
  return hydrateCategory(
    db.prepare(`SELECT * FROM custom_categories WHERE id = ?`).get(Number(info.lastInsertRowid)),
  )
}

export function createCustomRecord(
  db: Db,
  input: {
    category_code?: string
    category_name?: string
    title: string
    summary?: string
    amount?: number | null
    record_date?: string
    counterparty?: string
    fields?: Record<string, any>
    line_items?: LineItem[]
    note?: string
    source_ref?: string
    status?: string
    created_by: string
    auto_create_category?: boolean
  },
  now: number = Date.now(),
): CustomRecordRow {
  const title = String(input.title ?? '').trim()
  if (!title) throw new Error('记录标题不能为空')
  const catName = String(input.category_name ?? '').trim()
  let cat = getCustomCategoryByCodeOrName(db, input.category_code || catName)
  if (!cat) {
    if (catName || input.category_code) {
      cat = ensureCustomCategory(
        db,
        {
          code: input.category_code,
          name: catName || String(input.category_code),
          schema: Object.keys(input.fields ?? {}),
          auto_created: input.auto_create_category !== false,
          created_by: input.created_by,
        },
        now,
      )
    } else {
      cat = ensureCustomCategory(
        db,
        { code: 'cat_general', name: '其他业务记录', auto_created: true, created_by: input.created_by },
        now,
      )
    }
  }
  const fields = normalizeExtraFields(input.fields)
  const lineItems = normalizeLineItems(input.line_items)
  const amount =
    typeof input.amount === 'number' && Number.isFinite(input.amount)
      ? Math.round(input.amount * 100) / 100
      : null
  const info = db
    .prepare(
      `INSERT INTO custom_records (
         category_code, title, summary, amount, record_date, counterparty,
         fields_json, line_items_json, note, source_ref, status, created_by, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      cat.code,
      title,
      String(input.summary ?? title).trim(),
      amount,
      String(input.record_date ?? '').trim(),
      String(input.counterparty ?? '').trim(),
      JSON.stringify(fields),
      JSON.stringify(lineItems),
      String(input.note ?? '').trim(),
      String(input.source_ref ?? '').trim(),
      String(input.status ?? 'active').trim() || 'active',
      input.created_by || 'system',
      now,
      now,
    )
  const id = Number(info.lastInsertRowid)
  writeAuditLog(
    db,
    {
      username: input.created_by || 'system',
      action: 'create_custom_record',
      target_type: 'custom_record',
      target_id: id,
      summary: `新建「${cat.name}」记录 #${id}：${title}`,
      snapshot: { category_code: cat.code, title, amount, fields, line_items: lineItems },
    },
    now,
  )
  return hydrateRecord({
    ...(db.prepare(`SELECT * FROM custom_records WHERE id = ?`).get(id) as any),
    category_name: cat.name,
  })
}

export function listCustomRecords(
  db: Db,
  opts: { category_code?: string; search?: string; limit?: number } = {},
): CustomRecordRow[] {
  const where: string[] = []
  const params: Array<string | number> = []
  const code = String(opts.category_code ?? '').trim()
  if (code) {
    where.push(`r.category_code = ?`)
    params.push(code)
  }
  const search = String(opts.search ?? '').trim()
  if (search) {
    where.push(
      `(instr(lower(r.title), lower(?)) > 0 OR instr(lower(r.summary), lower(?)) > 0
        OR instr(lower(r.counterparty), lower(?)) > 0 OR instr(lower(r.note), lower(?)) > 0
        OR instr(lower(r.fields_json), lower(?)) > 0 OR instr(lower(r.line_items_json), lower(?)) > 0)`,
    )
    params.push(search, search, search, search, search, search)
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''
  const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.limit) || 100)))
  const rows = db
    .prepare(
      `SELECT r.*, COALESCE(c.name, r.category_code) AS category_name
       FROM custom_records r
       LEFT JOIN custom_categories c ON c.code = r.category_code
       ${whereSql}
       ORDER BY r.updated_at DESC, r.id DESC LIMIT ?`,
    )
    .all(...params, limit) as any[]
  return rows.map(hydrateRecord)
}

export function updateCustomRecord(
  db: Db,
  id: number,
  patch: {
    title?: string
    summary?: string
    amount?: number | null
    record_date?: string
    counterparty?: string
    fields?: Record<string, any>
    line_items?: LineItem[]
    note?: string
    status?: string
  },
  username: string,
  now: number = Date.now(),
): CustomRecordRow | null {
  const existing = db.prepare(`SELECT * FROM custom_records WHERE id = ?`).get(id) as any
  if (!existing) return null
  const title = patch.title !== undefined ? String(patch.title).trim() : String(existing.title)
  if (!title) throw new Error('记录标题不能为空')
  const summary = patch.summary !== undefined ? String(patch.summary).trim() : String(existing.summary)
  const amount = patch.amount !== undefined ? patch.amount : existing.amount
  const recordDate = patch.record_date !== undefined ? String(patch.record_date).trim() : String(existing.record_date)
  const counterparty = patch.counterparty !== undefined ? String(patch.counterparty).trim() : String(existing.counterparty)
  const fieldsJson =
    patch.fields !== undefined ? JSON.stringify(normalizeExtraFields(patch.fields)) : existing.fields_json
  const lineItemsJson =
    patch.line_items !== undefined ? JSON.stringify(normalizeLineItems(patch.line_items)) : existing.line_items_json
  const note = patch.note !== undefined ? String(patch.note).trim() : String(existing.note)
  const status = patch.status !== undefined ? String(patch.status).trim() || 'active' : String(existing.status)

  db.prepare(
    `UPDATE custom_records
     SET title = ?, summary = ?, amount = ?, record_date = ?, counterparty = ?,
         fields_json = ?, line_items_json = ?, note = ?, status = ?, updated_at = ?
     WHERE id = ?`,
  ).run(title, summary, amount, recordDate, counterparty, fieldsJson, lineItemsJson, note, status, now, id)

  writeAuditLog(
    db,
    {
      username,
      action: 'update_custom_record',
      target_type: 'custom_record',
      target_id: id,
      summary: `更新自定义记录 #${id}：${title}`,
    },
    now,
  )
  const row = db
    .prepare(
      `SELECT r.*, COALESCE(c.name, r.category_code) AS category_name
       FROM custom_records r
       LEFT JOIN custom_categories c ON c.code = r.category_code
       WHERE r.id = ?`,
    )
    .get(id) as any
  return row ? hydrateRecord(row) : null
}

export function deleteCustomRecord(db: Db, id: number, username: string, now: number = Date.now()): boolean {
  const existing = db.prepare(`SELECT id, title FROM custom_records WHERE id = ?`).get(id) as any
  if (!existing) return false
  db.prepare(`DELETE FROM custom_records WHERE id = ?`).run(id)
  writeAuditLog(
    db,
    {
      username,
      action: 'delete_custom_record',
      target_type: 'custom_record',
      target_id: id,
      summary: `删除自定义记录 #${id}：${existing.title}`,
    },
    now,
  )
  return true
}
