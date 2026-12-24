import { join, resolve } from 'node:path'
import { loadOrCreateSecretKey, decryptSecret } from '../auth/crypto.js'
import { writeAuditLog, type Db } from '../ledger/db.js'
import { listAllExpirations, type FiveCategoryAlerts } from '../ledger/certs-staff.js'
import type { WebhookType } from '../ledger/types.js'

// ==================== 本地日期工具（纯 YYYY-MM-DD，无 UTC 偏移） ====================

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function localDateString(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function parseDateMs(dateStr: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr ?? '').trim())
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

// to - from 的天数差（正整数表示 to 更晚）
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

// ==================== 预警数据聚合 ====================

export interface ReminderData {
  expirations: { overdue: any[]; within7: any[]; within30: any[] }
  milestones: any[]
  overdueInvoices: any[]
  totalAlerts: number
  fiveCategories?: FiveCategoryAlerts
}

export function buildReminderData(db: Db, today?: string): ReminderData {
  const day = (today ?? localDateString()).trim()
  const overdue: any[] = []
  const within7: any[] = []
  const within30: any[] = []

  const expRows = db
    .prepare(`SELECT * FROM expirations WHERE status = 'active' ORDER BY expire_date ASC, id ASC`)
    .all() as any[]
  for (const row of expRows) {
    const daysLeft = diffDays(day, row.expire_date)
    if (daysLeft === null) continue
    if (daysLeft < 0) {
      overdue.push({ ...row, days_left: daysLeft, overdue_days: -daysLeft })
    } else if (daysLeft <= 7) {
      within7.push({ ...row, days_left: daysLeft })
    } else if (daysLeft <= 30) {
      within30.push({ ...row, days_left: daysLeft })
    }
    // > 30 天不计入任何预警桶
  }

  const cutoff = addDays(day, 7)
  const milestoneRows = db
    .prepare(
      `SELECT m.*, c.contract_no AS contract_no, c.customer_name AS customer_name,
              c.project_name AS project_name, c.signing_entity AS signing_entity
       FROM contract_milestones m
       JOIN contracts c ON c.id = m.contract_id
       WHERE m.status = 'pending' AND m.due_date != '' AND m.due_date <= ?
       ORDER BY m.due_date ASC, m.id ASC`,
    )
    .all(cutoff) as any[]
  const milestones: any[] = []
  for (const row of milestoneRows) {
    const diff = diffDays(day, row.due_date)
    if (diff === null) continue
    milestones.push({
      ...row,
      overdue_days: diff < 0 ? -diff : 0,
      days_until_due: diff,
    })
  }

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
       ORDER BY oldest_invoice_days DESC, invoiced_unpaid DESC, id DESC`,
    )
    .all(alertDays) as any[]
  const overdueInvoices = invoiceRows.map((row) => ({
    ...row,
    overdue_days: Number(row.oldest_invoice_days ?? 0),
    ar_aging_alert_days: alertDays,
  }))

  const fiveCategories = listAllExpirations(db, day)
  const newTableAlerts =
    fiveCategories.categories.registeredStaff.length +
    fiveCategories.categories.companyCerts.length +
    fiveCategories.categories.employees.length
  const totalAlerts =
    overdue.length +
    within7.length +
    within30.length +
    milestones.length +
    overdueInvoices.length +
    newTableAlerts
  return {
    expirations: { overdue, within7, within30 },
    milestones,
    overdueInvoices,
    totalAlerts,
    fiveCategories,
  }
}

// ==================== 文案拼装 ====================

export interface ReminderContent {
  title: string
  markdown: string
  text: string
}

const PER_BUCKET_LIMIT = 8
const MAX_CONTENT_CHARS = 3200

function money(v: unknown): string {
  const n = Number(v ?? 0)
  return Number.isFinite(n) ? `¥${n.toFixed(2)}` : '¥0.00'
}

function contractLabel(row: any): string {
  const no = row.contract_no ? `[${row.contract_no}] ` : ''
  const customer = row.customer_name ?? ''
  const project = row.project_name ? ` / ${row.project_name}` : ''
  return `${no}${customer}${project}`
}

function appendCapped(lines: string[], items: any[], render: (row: any) => string): void {
  for (const item of items.slice(0, PER_BUCKET_LIMIT)) lines.push(render(item))
  if (items.length > PER_BUCKET_LIMIT) {
    lines.push(`- …另有 ${items.length - PER_BUCKET_LIMIT} 项，请登录 TeamVault 查看`)
  }
}

export function buildReminderText(data: ReminderData): ReminderContent {
  const title = 'TeamVault 每日预警提醒'
  const lines: string[] = []
  const overdue = data.expirations.overdue
  const within7 = data.expirations.within7
  const within30 = data.expirations.within30

  const expTotal = overdue.length + within7.length + within30.length
  if (expTotal > 0) {
    lines.push(`## 人员与资质到期（${expTotal}）`)
    if (overdue.length > 0) {
      lines.push(`### 已过期（${overdue.length}）`)
      appendCapped(lines, overdue, (r) => {
        const owner = r.owner_name ? `，负责人 ${r.owner_name}` : ''
        return `- ${r.target_name}（${r.category}）到期日 ${r.expire_date}，已过期 ${r.overdue_days} 天${owner}`
      })
    }
    if (within7.length > 0) {
      lines.push(`### 7 天内到期（${within7.length}）`)
      appendCapped(lines, within7, (r) => {
        const owner = r.owner_name ? `，负责人 ${r.owner_name}` : ''
        return `- ${r.target_name}（${r.category}）到期日 ${r.expire_date}，剩余 ${r.days_left} 天${owner}`
      })
    }
    if (within30.length > 0) {
      lines.push(`### 30 天内到期（${within30.length}）`)
      appendCapped(lines, within30, (r) => {
        const owner = r.owner_name ? `，负责人 ${r.owner_name}` : ''
        return `- ${r.target_name}（${r.category}）到期日 ${r.expire_date}，剩余 ${r.days_left} 天${owner}`
      })
    }
  }

  if (data.milestones.length > 0) {
    lines.push(`## 合同逾期/临期收款节点（${data.milestones.length}）`)
    appendCapped(lines, data.milestones, (r) => {
      const overdueDays = Number(r.overdue_days ?? 0)
      const timing =
        overdueDays > 0
          ? `已逾期 ${overdueDays} 天`
          : `剩余 ${Math.max(0, Number(r.days_until_due ?? 0))} 天到期`
      return `- ${contractLabel(r)}：${r.stage_name} ${money(r.planned_amount)}，约定 ${r.due_date}，${timing}`
    })
  }

  if (data.overdueInvoices.length > 0) {
    lines.push(`## 已开票超期未回款合同（${data.overdueInvoices.length}）`)
    appendCapped(lines, data.overdueInvoices, (r) => {
      const entity = r.signing_entity ? `，签约主体 ${r.signing_entity}` : ''
      return `- ${contractLabel(r)}：已开票未回款 ${money(r.invoiced_unpaid)}，最早开票已 ${r.oldest_invoice_days} 天${entity}`
    })
  }

  const fc = data.fiveCategories?.categories
  if (fc && fc.registeredStaff.length > 0) {
    lines.push(`## 注册人员到期预警（${fc.registeredStaff.length}）`)
    appendCapped(lines, fc.registeredStaff, (r) => {
      const dueLabel = r.due_field === 'continuing_edu_due' ? '继续教育到期' : '合同到期'
      const timing =
        Number(r.overdue_days ?? 0) > 0
          ? `已过期 ${r.overdue_days} 天`
          : `剩余 ${Math.max(0, Number(r.days_left ?? 0))} 天`
      const specialty = r.specialty ? `（${r.specialty}）` : ''
      return `- ${r.person_name}${specialty}${dueLabel}日 ${r.due_date}，${timing}`
    })
  }
  if (fc && fc.companyCerts.length > 0) {
    lines.push(`## 企业证照到期预警（${fc.companyCerts.length}）`)
    appendCapped(lines, fc.companyCerts, (r) => {
      const timing =
        Number(r.overdue_days ?? 0) > 0
          ? `已过期 ${r.overdue_days} 天`
          : `剩余 ${Math.max(0, Number(r.days_left ?? 0))} 天`
      const category = r.cert_category ? `（${r.cert_category}）` : ''
      return `- ${r.cert_name}${category}到期日 ${r.expire_date}，${timing}`
    })
  }
  if (fc && fc.employees.length > 0) {
    lines.push(`## 员工合同/试用期预警（${fc.employees.length}）`)
    appendCapped(lines, fc.employees, (r) => {
      const dueLabel = r.due_field === 'probation_end' ? '试用期结束' : '劳动合同到期'
      const timing =
        Number(r.overdue_days ?? 0) > 0
          ? `已过期 ${r.overdue_days} 天`
          : `剩余 ${Math.max(0, Number(r.days_left ?? 0))} 天`
      const title = r.job_title || r.department_code || ''
      return `- ${r.emp_name}${title ? `（${title}）` : ''}${dueLabel}日 ${r.due_date}，${timing}`
    })
  }

  if (lines.length === 0) {
    lines.push('当前没有需要提醒的到期或逾期事项。')
  }

  let markdown = lines.join('\n')
  if (markdown.length > MAX_CONTENT_CHARS) {
    markdown = `${markdown.slice(0, MAX_CONTENT_CHARS)}\n…（内容过长已截断，请登录系统查看完整明细）`
  }
  let text = markdown
    .replace(/^###\s*/gm, '')
    .replace(/^##\s*/gm, '【')
    .replace(/(【[^\n]+)/g, '$1】')
  if (text.length > MAX_CONTENT_CHARS) {
    text = `${text.slice(0, MAX_CONTENT_CHARS)}\n…（内容过长已截断）`
  }
  return { title, markdown, text }
}

export type WebhookPayloadType = 'wecom' | 'feishu' | 'dingtalk' | 'custom'

export function buildWebhookPayload(
  type: WebhookPayloadType,
  content: { title: string; markdown: string; text: string },
): unknown {
  switch (type) {
    case 'wecom':
      return {
        msgtype: 'markdown',
        markdown: { content: `${content.title}\n${content.markdown}` },
      }
    case 'feishu':
      return {
        msg_type: 'text',
        content: { text: `${content.title}\n${content.text}` },
      }
    case 'dingtalk':
      return {
        msgtype: 'markdown',
        markdown: { title: content.title, text: content.markdown },
      }
    case 'custom':
    default:
      return { title: content.title, text: content.text, markdown: content.markdown }
  }
}

// ==================== Webhook 发送 ====================

export interface ReminderSendOptions {
  fetchImpl?: typeof fetch
  secretKey?: Buffer | null
  dataDir?: string
  today?: string
}

export interface ReminderResult {
  sent: boolean
  reason?: string
  error?: string
  status?: number
}

function defaultDataDir(): string {
  return resolve(process.env.DATA_DIR || join(process.cwd(), 'data'))
}

export async function sendReminderWebhook(
  db: Db,
  opts: ReminderSendOptions = {},
): Promise<ReminderResult> {
  const settings = db
    .prepare(
      `SELECT webhook_type, webhook_url_enc, ar_aging_alert_days, remind_hour
       FROM app_settings WHERE id = 1`,
    )
    .get() as
    | {
        webhook_type?: string
        webhook_url_enc?: string
        ar_aging_alert_days?: number
        remind_hour?: number
      }
    | undefined
  if (!settings) return { sent: false, reason: 'disabled' }
  const type = String(settings.webhook_type ?? 'none') as WebhookPayloadType | 'none'
  const enc = String(settings.webhook_url_enc ?? '')
  if (type === 'none' || !enc) return { sent: false, reason: 'disabled' }

  let key: Buffer
  if (Buffer.isBuffer(opts.secretKey)) {
    key = opts.secretKey
  } else if (opts.secretKey === null) {
    return { sent: false, error: '缺少 Webhook 解密密钥' }
  } else {
    try {
      key = loadOrCreateSecretKey(opts.dataDir ?? defaultDataDir())
    } catch (err: any) {
      return { sent: false, error: `加载解密密钥失败：${String(err?.message ?? err)}` }
    }
  }

  let url: string
  try {
    url = decryptSecret(enc, key).trim()
  } catch {
    return { sent: false, error: 'Webhook 地址解密失败（密钥不匹配或配置损坏）' }
  }
  if (!url) return { sent: false, reason: 'disabled' }

  const today = (opts.today ?? localDateString()).trim()
  const data = buildReminderData(db, today)
  if (data.totalAlerts === 0) return { sent: false, reason: 'no_alerts' }

  const content = buildReminderText(data)
  const payload = buildWebhookPayload(type, content)
  const fetchImpl = opts.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  ;(timer as any).unref?.()

  let res: any
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    })
  } catch (err: any) {
    const msg =
      err?.name === 'AbortError'
        ? '请求超时（10s）'
        : `请求失败：${String(err?.message ?? err)}`
    return { sent: false, error: msg }
  } finally {
    clearTimeout(timer)
  }

  const status = typeof res?.status === 'number' ? res.status : res?.ok ? 200 : 0
  const ok = typeof res?.ok === 'boolean' ? res.ok : status >= 200 && status < 300
  if (!ok) {
    return {
      sent: false,
      error: `HTTP ${status || 'ERR'}`,
      status: status || undefined,
    }
  }

  const expIds = [
    ...new Set(
      [
        ...data.expirations.overdue,
        ...data.expirations.within7,
        ...data.expirations.within30,
      ].map((r) => Number(r.id)),
    ),
  ]
  const msIds = [...new Set(data.milestones.map((r) => Number(r.id)))]
  const staffIds = [
    ...new Set((data.fiveCategories?.categories.registeredStaff ?? []).map((r) => Number(r.id))),
  ]
  const certIds = [
    ...new Set((data.fiveCategories?.categories.companyCerts ?? []).map((r) => Number(r.id))),
  ]
  const empIds = [
    ...new Set((data.fiveCategories?.categories.employees ?? []).map((r) => Number(r.id))),
  ]
  const nowMs = Date.now()
  const updExp = db.prepare(`UPDATE expirations SET last_reminded_date = ? WHERE id = ?`)
  const updMs = db.prepare(`UPDATE contract_milestones SET last_reminded_date = ? WHERE id = ?`)
  const updStaff = db.prepare(`UPDATE registered_staff SET last_reminded_date = ? WHERE id = ?`)
  const updCert = db.prepare(`UPDATE company_certs SET last_reminded_date = ? WHERE id = ?`)
  const updEmp = db.prepare(`UPDATE employees SET last_reminded_date = ? WHERE id = ?`)
  const commit = db.transaction(() => {
    for (const id of expIds) updExp.run(today, id)
    for (const id of msIds) updMs.run(today, id)
    for (const id of staffIds) updStaff.run(today, id)
    for (const id of certIds) updCert.run(today, id)
    for (const id of empIds) updEmp.run(today, id)
    writeAuditLog(
      db,
      {
        username: 'system',
        action: 'reminder_sent',
        target_type: 'reminder',
        target_id: today,
        summary: `每日 Webhook 预警已推送（${today}）：共 ${data.totalAlerts} 项（到期/资质 ${expIds.length}，逾期/临期节点 ${msIds.length}，超期未回款合同 ${data.overdueInvoices.length}${staffIds.length + certIds.length + empIds.length > 0 ? `，注册人员/证照/员工 ${staffIds.length + certIds.length + empIds.length}` : ''}）`,
        snapshot: {
          date: today,
          expirations: expIds.length,
          milestones: msIds.length,
          overdueInvoices: data.overdueInvoices.length,
          registeredStaff: staffIds.length,
          companyCerts: certIds.length,
          employees: empIds.length,
          webhook_type: type,
        },
      },
      nowMs,
    )
  })
  commit()
  return { sent: true, status }
}

// ==================== 定时调度 ====================

export interface CheckReminderOptions extends ReminderSendOptions {
  nowMs?: number
  force?: boolean
  hour?: number
}

export async function checkReminderIfDue(
  db: Db,
  opts: CheckReminderOptions = {},
): Promise<ReminderResult> {
  const nowDate = new Date(opts.nowMs ?? Date.now())
  const hour = typeof opts.hour === 'number' ? opts.hour : nowDate.getHours()
  const today = (opts.today ?? localDateString(nowDate)).trim()

  const row = db
    .prepare(`SELECT remind_hour FROM app_settings WHERE id = 1`)
    .get() as { remind_hour?: number } | undefined
  const rawHour = row?.remind_hour
  const remindHour =
    typeof rawHour === 'number' && Number.isFinite(rawHour) && rawHour >= 0 && rawHour <= 23
      ? Math.floor(rawHour)
      : 9

  if (!opts.force && hour !== remindHour) return { sent: false, reason: 'outside_hour' }

  if (!opts.force) {
    const auditHit = db
      .prepare(`SELECT 1 FROM audit_logs WHERE action = 'reminder_sent' AND summary LIKE ? LIMIT 1`)
      .get(`%${today}%`) as unknown
    const expHit = db
      .prepare(`SELECT 1 FROM expirations WHERE last_reminded_date = ? LIMIT 1`)
      .get(today) as unknown
    const msHit = db
      .prepare(`SELECT 1 FROM contract_milestones WHERE last_reminded_date = ? LIMIT 1`)
      .get(today) as unknown
    if (auditHit || expHit || msHit) return { sent: false, reason: 'already_sent' }
  }

  return sendReminderWebhook(db, {
    fetchImpl: opts.fetchImpl,
    secretKey: opts.secretKey,
    dataDir: opts.dataDir,
    today,
  })
}

export interface ReminderLoopOptions {
  intervalMs?: number
  secretKey?: Buffer | null
  dataDir?: string
  fetchImpl?: typeof fetch
}

export function startReminderLoop(db: Db, opts: ReminderLoopOptions = {}): () => void {
  const intervalMs =
    typeof opts.intervalMs === 'number' && Number.isFinite(opts.intervalMs) && opts.intervalMs > 0
      ? opts.intervalMs
      : 15 * 60 * 1000
  const tick = async (): Promise<void> => {
    try {
      await checkReminderIfDue(db, {
        secretKey: opts.secretKey,
        dataDir: opts.dataDir,
        fetchImpl: opts.fetchImpl,
      })
    } catch (err: any) {
      console.warn(`[TeamVault] 每日提醒任务异常：${String(err?.message ?? err)}`)
    }
  }
  const timer = setInterval(() => {
    void tick()
  }, intervalMs)
  ;(timer as any).unref?.()
  return () => clearInterval(timer)
}
