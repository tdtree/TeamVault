// L2/L3 驱动的分部门、分板块实时业务报表中心 + 智能归属 + 知识库自动同步引擎
import {
  getAccessibleDepartmentIds,
  getSpaceScope,
  hasDepartmentPlugin,
  hasFeature,
  isDefaultMemberUser,
  type AuthUser,
} from '../auth/permissions.js'
import { listDepartmentsForUser } from '../departments/service.js'
import { extractLedgerFromText } from '../ai/ingest.js'
import type { LlmClient } from '../ai/llm-client.js'
import { autoRunAiReportsAfterScan } from '../ai/report-pipeline.js'
import { exportAiLedgerWorkbooks, isAiAutoCommitEnabled } from './ai-ledger-export.js'
import type { Db } from './db.js'
import { writeAuditLog } from './db.js'
import { normalizeName } from './dedup.js'
import { confirmDraft, createDraft } from './drafts.js'
import { scoreContractsForRecord } from './matcher.js'
import { createProjectChange, listProjectChanges, listProjectTracksEnriched, upsertProjectTrack } from './project-tracks.js'
import { listAliases, listQuotes, todayDateString } from './queries.js'
import { getContractWorkbook } from './workbook.js'

export type SectorKind = 'finance' | 'project' | 'business' | 'admin_ops' | 'general'

function inferSectorKind(code: string, plugins: string[]): SectorKind {
  if (code === 'finance' || plugins.includes('bank_flows') || plugins.includes('branch_fees') || plugins.includes('deposits')) {
    return 'finance'
  }
  if (
    code === 'design' ||
    plugins.includes('design_deliverables') ||
    plugins.includes('design_schedule') ||
    plugins.includes('project_tracking')
  ) {
    return 'project'
  }
  if (code === 'business' || plugins.includes('quotes') || plugins.includes('contract_drafter')) {
    return 'business'
  }
  if (
    code === 'admin_ops' ||
    plugins.includes('company_certs') ||
    plugins.includes('registered_staff') ||
    plugins.includes('employees')
  ) {
    return 'admin_ops'
  }
  return 'general'
}

function targetTabForSector(kind: SectorKind): 'fin_contracts' | 'proj_tracks' | 'biz_ops' {
  if (kind === 'finance') return 'fin_contracts'
  if (kind === 'business' || kind === 'admin_ops') return 'biz_ops'
  return 'proj_tracks'
}

function asText(v: unknown): string {
  if (typeof v === 'string') return v.trim()
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function round2(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

function formatWanOrYuan(v: number): string {
  const n = Number(v || 0)
  if (!Number.isFinite(n)) return '¥0'
  if (Math.abs(n) >= 10000) return `¥${(n / 10000).toFixed(n % 10000 === 0 ? 0 : 1)}万`
  return `¥${Math.round(n)}`
}

function parseDateSafe(raw: string): string {
  const m = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/.exec(String(raw ?? ''))
  if (!m) return ''
  const y = m[1]
  const mo = m[2].padStart(2, '0')
  const d = m[3].padStart(2, '0')
  const norm = `${y}-${mo}-${d}`
  const dt = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)))
  if (dt.getUTCFullYear() !== Number(y) || dt.getUTCMonth() !== Number(mo) - 1 || dt.getUTCDate() !== Number(d)) {
    return ''
  }
  return norm
}

function parseMoneyFromText(raw: string): number | null {
  if (!raw) return null
  const wanM = /([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*万(?:元|圆)?/.exec(raw)
  if (wanM) {
    const n = Number(wanM[1].replace(/,/g, ''))
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 10000 * 100) / 100
  }
  const yuanM = /([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)\s*(?:元|圆)/.exec(raw)
  if (yuanM) {
    const n = Number(yuanM[1].replace(/,/g, ''))
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100
  }
  const plainM = /([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?)/.exec(raw)
  if (plainM) {
    const n = Number(plainM[1].replace(/,/g, ''))
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100
  }
  return null
}

function daysBetween(a: string, b: string): number | null {
  const t1 = Date.parse(`${a}T00:00:00Z`)
  const t2 = Date.parse(`${b}T00:00:00Z`)
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return null
  return Math.round((t2 - t1) / 86400000)
}

function clipClean(s: string, maxLen: number): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

// ==================== 智能分部门归属推断（纯内存，不改动源表 NULL） ====================

export interface DeptRef {
  id: number
  code: string
  name: string
  enabledPlugins: string[]
}

const DEPT_DOMAIN_RULES: Array<{ kind: SectorKind; re: RegExp }> = [
  {
    kind: 'finance',
    re: /财务|票据|合同|协议|发票|开票|收款|回款|回单|流水|管理费|保证金|履约保函|质保金|押金/,
  },
  {
    kind: 'admin_ops',
    re: /综合|行政|人事|资质|证照|营业执照|安许|注册|建造师|建筑师|员工|劳动合同|花名册/,
  },
  {
    kind: 'business',
    re: /业务|商务|销售|市场|报价|询价|投标|比价|客户/,
  },
  {
    kind: 'project',
    re: /设计|项目|工程|施工图|初设|初步设计|方案|图纸|幕墙|结构|机电|变更|签证|洽商|审图|任务书|规范/,
  },
]

export function inferDepartmentIdForDoc(
  depts: DeptRef[],
  doc: { source_path?: string; rel_path?: string; title?: string; category?: string },
): number | null {
  if (!Array.isArray(depts) || depts.length === 0) return null
  const hay = `${doc.source_path ?? ''} ${doc.rel_path ?? ''} ${doc.title ?? ''} ${doc.category ?? ''}`
  const hayLower = hay.toLowerCase()

  // 1) 先精确匹配启用部门名称或编码
  for (const d of depts) {
    if (d.name && hay.includes(d.name)) return Number(d.id)
    if (d.code && d.code.length >= 2 && hayLower.includes(d.code.toLowerCase())) return Number(d.id)
  }

  // 2) 再按领域关键词匹配预置/同类部门
  const byKind = new Map<SectorKind, DeptRef>()
  for (const d of depts) {
    const kind = inferSectorKind(d.code, d.enabledPlugins)
    if (!byKind.has(kind)) byKind.set(kind, d)
  }
  for (const rule of DEPT_DOMAIN_RULES) {
    if (rule.re.test(hay)) {
      const target = byKind.get(rule.kind)
      if (target) return Number(target.id)
    }
  }
  return null
}

function loadEnabledDeptRefs(db: Db): DeptRef[] {
  const rows = db
    .prepare(`SELECT id, code, name, enabled_plugins_json FROM departments WHERE enabled = 1 ORDER BY sort_order ASC, id ASC`)
    .all() as Array<{ id: number; code: string; name: string; enabled_plugins_json: string }>
  return rows.map((r) => {
    let plugins: string[] = []
    try {
      const parsed = JSON.parse(String(r.enabled_plugins_json ?? '[]'))
      if (Array.isArray(parsed)) plugins = parsed.filter((x): x is string => typeof x === 'string')
    } catch {
      plugins = []
    }
    return { id: Number(r.id), code: r.code, name: r.name, enabledPlugins: plugins }
  })
}

// ==================== 在线决策报表中心聚合 ====================

export interface SectorReportsHubOptions {
  deptId?: number
  search?: string
  today?: string
}

export interface DeptMetricItem {
  label: string
  value: string
  tone?: 'green' | 'amber' | 'red' | 'blue'
}

export function getSectorReportsHub(
  db: Db,
  user: AuthUser,
  opts: SectorReportsHubOptions = {},
) {
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const canViewFinance = hasFeature(user, 'can_view_finance')
  const canEditLedger = hasFeature(user, 'can_edit_ledger')
  const canViewAllQuotes = hasFeature(user, 'can_view_all_quotes')
  const today = asText(opts.today) || todayDateString()
  const search = asText(opts.search)
  const deptFilter = opts.deptId && Number.isInteger(opts.deptId) && opts.deptId > 0 ? opts.deptId : undefined

  const accessibleDepts = listDepartmentsForUser(db, user)
  const allEnabledDepts = loadEnabledDeptRefs(db)
  const allowedDeptIds = new Set<number>(accessibleDepts.map((d) => d.id))
  const allowedSpaceIds = getSpaceScope(db, user)

  // 统计各部门 L2 / L3 文档数（无显式部门时内存中用 inferDepartmentIdForDoc 推断，绝不改动 DB）
  const l2ByDept = new Map<number, number>()
  const l3ByDept = new Map<number, number>()
  if (allowedSpaceIds.length > 0) {
    const spPh = allowedSpaceIds.map(() => '?').join(',')
    const docRows = db
      .prepare(
        `SELECT d.id, d.department_id AS doc_dept_id, s.department_id AS space_dept_id,
                d.title, d.category, d.source_path, f.rel_path AS rel_path,
                CASE WHEN EXISTS (
                  SELECT 1 FROM kb_chunks c WHERE c.doc_id = d.id AND c.embedding IS NOT NULL AND c.embed_dim > 0
                ) THEN 'l3' ELSE 'l2' END AS tier
         FROM kb_documents d
         JOIN mount_spaces s ON s.id = d.space_id
         LEFT JOIN indexed_files f ON f.id = d.indexed_file_id
         WHERE d.enabled = 1 AND d.space_id IN (${spPh})
         ORDER BY d.updated_at DESC LIMIT 500`,
      )
      .all(...allowedSpaceIds) as Array<{
      id: number
      doc_dept_id: number | null
      space_dept_id: number | null
      title: string
      category: string
      source_path: string
      rel_path: string | null
      tier: string
    }>
    for (const r of docRows) {
      const explicitDept = Number(r.doc_dept_id ?? 0) || Number(r.space_dept_id ?? 0) || 0
      const effectiveDeptId =
        explicitDept > 0
          ? explicitDept
          : inferDepartmentIdForDoc(allEnabledDepts, {
              source_path: r.source_path,
              rel_path: r.rel_path ?? undefined,
              title: r.title,
              category: r.category,
            }) ?? 0
      if (!effectiveDeptId) continue
      if (r.tier === 'l3') l3ByDept.set(effectiveDeptId, (l3ByDept.get(effectiveDeptId) ?? 0) + 1)
      else l2ByDept.set(effectiveDeptId, (l2ByDept.get(effectiveDeptId) ?? 0) + 1)
    }
  }

  const pendingDraftCount = Number(
    (db.prepare(`SELECT COUNT(*) AS c FROM pending_drafts WHERE status = 'pending'`).get() as { c: number })?.c ?? 0,
  )

  // 1) 财务板块（严格门禁：无 can_view_finance 返回 null）
  let finance: Record<string, any> | null = null
  if (canViewFinance) {
    const wb = getContractWorkbook(db, { search: search || undefined, limit: 300 })
    finance = {
      kpis: wb.kpis,
      contracts: wb.summary,
      deposits: wb.deposits,
      milestones: wb.milestones,
      invoices: wb.invoices,
      subcontracts: wb.subcontracts,
    }
  }

  // 2) 项目跟进板块（多源融合 + 财务字段自动按权限剥离）
  const projectItems = listProjectTracksEnriched(db, user, {
    departmentId: deptFilter,
    search: search || undefined,
    limit: 200,
  })
  const accessibleProjectIds = new Set<number>(projectItems.filter((p) => p.id > 0).map((p) => p.id))
  const allChanges = listProjectChanges(db, { search: search || undefined, limit: 200 })
  const projectChanges = allChanges.filter(
    (ch) => isAdmin || !ch.department_id || allowedDeptIds.has(Number(ch.department_id)) || accessibleProjectIds.has(Number(ch.project_id)),
  )

  // 汇总内部排期人员 + 外部分包人员安排表（非财务隐藏金额）
  const internalTasks = db
    .prepare(
      `SELECT id, department_id, project_name, task_title, assignee, discipline, start_date, end_date, load_status
       FROM design_tasks ORDER BY start_date DESC, id DESC LIMIT 200`,
    )
    .all() as any[]
  const staffing: Array<Record<string, any>> = []
  for (const t of internalTasks) {
    if (!isAdmin && !allowedDeptIds.has(Number(t.department_id))) continue
    if (deptFilter && Number(t.department_id) !== deptFilter) continue
    if (search) {
      const hay = `${t.project_name} ${t.assignee} ${t.task_title} ${t.discipline}`.toLowerCase()
      if (!hay.includes(search.toLowerCase())) continue
    }
    staffing.push({
      kind: 'internal',
      id: Number(t.id),
      project_name: t.project_name,
      person_or_vendor: t.assignee,
      role_or_specialty: t.discipline || t.task_title,
      schedule: `${t.start_date} ~ ${t.end_date}`,
      status: t.load_status,
    })
  }
  const subRows = db
    .prepare(
      `SELECT s.id, s.contract_id, s.vendor_name, s.specialty, s.status, s.subcontract_amount, s.invoiced_amount,
              c.project_name
       FROM contract_subcontracts s JOIN contracts c ON c.id = s.contract_id
       ORDER BY s.updated_at DESC LIMIT 200`,
    )
    .all() as any[]
  // 用真实存在的 project_tracks.department_id 建立合同/项目归属映射，阻断跨部门 staffing 泄露
  const trackDeptByContractId = new Map<number, number>()
  const trackDeptByProjectName = new Map<string, number>()
  const trackDeptRows = db
    .prepare(`SELECT contract_id, project_name, department_id FROM project_tracks WHERE department_id IS NOT NULL`)
    .all() as Array<{ contract_id: number | null; project_name: string; department_id: number }>
  for (const td of trackDeptRows) {
    const did = Number(td.department_id)
    if (!Number.isInteger(did) || did <= 0) continue
    if (td.contract_id && Number(td.contract_id) > 0) {
      trackDeptByContractId.set(Number(td.contract_id), did)
    }
    const pn = normalizeName(td.project_name)
    if (pn) trackDeptByProjectName.set(pn, did)
  }
  for (const s of subRows) {
    const linkedDeptId =
      trackDeptByContractId.get(Number(s.contract_id)) ??
      trackDeptByProjectName.get(normalizeName(s.project_name)) ??
      null
    if (!isAdmin) {
      if (deptFilter) {
        if (linkedDeptId !== deptFilter) continue
      } else if (linkedDeptId !== null) {
        if (!allowedDeptIds.has(linkedDeptId)) continue
      } else if (!canViewFinance) {
        continue
      }
    } else if (deptFilter && linkedDeptId !== deptFilter) {
      continue
    }
    if (search) {
      const hay = `${s.project_name} ${s.vendor_name} ${s.specialty}`.toLowerCase()
      if (!hay.includes(search.toLowerCase())) continue
    }
    const row: Record<string, any> = {
      kind: 'subcontract',
      id: Number(s.id),
      project_name: s.project_name,
      person_or_vendor: s.vendor_name,
      role_or_specialty: s.specialty || '委外分包',
      schedule: '',
      status: s.status,
    }
    if (canViewFinance) {
      row.subcontract_amount = Number(s.subcontract_amount ?? 0)
      row.invoiced_amount = Number(s.invoiced_amount ?? 0)
    }
    staffing.push(row)
  }

  // 3) 业务报价板块（严格行级隔离）
  const quotes = listQuotes(db, user, { search: search || undefined, limit: 200 })
  const aliases = listAliases(db, search || undefined).slice(0, 200)
  const quoteTotalAmount = Math.round(quotes.reduce((s, q) => s + Number(q.amount ?? 0), 0) * 100) / 100
  const business = {
    kpis: {
      quoteCount: quotes.length,
      quoteTotalAmount,
      aliasCount: aliases.length,
    },
    quotes,
    aliases,
  }

  // 4) 综合证照与人员板块
  const canSeeAdminOps =
    isAdmin ||
    hasDepartmentPlugin(db, user, 'company_certs') ||
    hasDepartmentPlugin(db, user, 'registered_staff') ||
    hasDepartmentPlugin(db, user, 'employees')

  let adminOps: {
    kpis: { certCount: number; expiringCertCount: number; staffCount: number; employeeCount: number }
    certs: any[]
    staff: any[]
    employees: any[]
  } = {
    kpis: { certCount: 0, expiringCertCount: 0, staffCount: 0, employeeCount: 0 },
    certs: [],
    staff: [],
    employees: [],
  }

  if (canSeeAdminOps) {
    const canCerts = isAdmin || hasDepartmentPlugin(db, user, 'company_certs')
    const canStaff = isAdmin || hasDepartmentPlugin(db, user, 'registered_staff')
    const canEmp = isAdmin || hasDepartmentPlugin(db, user, 'employees')

    const certs = canCerts
      ? (db
          .prepare(
            `SELECT id, cert_name, cert_category, cert_no, holder_entity, issue_date, expire_date, remind_days, status
             FROM company_certs WHERE COALESCE(is_latest, 1) = 1
             ORDER BY (expire_date = '') ASC, expire_date DESC, id DESC LIMIT 200`,
          )
          .all() as any[]).map((r) => ({
          ...r,
          days_left: r.expire_date ? daysBetween(today, String(r.expire_date)) : null,
        }))
      : []

    const staff = canStaff
      ? (db
          .prepare(
            `SELECT id, person_name, id_card_masked, specialty, cert_no, reg_unit, contract_end, continuing_edu_due, status
             FROM registered_staff WHERE COALESCE(is_latest, 1) = 1
             ORDER BY (contract_end = '') ASC, contract_end DESC, id DESC LIMIT 200`,
          )
          .all() as any[]).map((r) => ({
          ...r,
          days_left: r.contract_end ? daysBetween(today, String(r.contract_end)) : null,
        }))
      : []

    const employees = canEmp
      ? (db
          .prepare(
            `SELECT id, emp_name, department_code, job_title, hire_date, probation_end, contract_end, status
             FROM employees ORDER BY (contract_end = '') ASC, contract_end DESC, id DESC LIMIT 200`,
          )
          .all() as any[]).map((r) => ({
          ...r,
          days_left: r.contract_end ? daysBetween(today, String(r.contract_end)) : null,
        }))
      : []

    const expiringCertCount = certs.filter(
      (c) => c.status !== 'archived' && typeof c.days_left === 'number' && c.days_left <= Number(c.remind_days ?? 60),
    ).length

    adminOps = {
      kpis: {
        certCount: certs.length,
        expiringCertCount,
        staffCount: staff.length,
        employeeCount: employees.length,
      },
      certs,
      staff,
      employees,
    }
  }

  // 组装各部门总览卡片及核心实时指标（严守无财务权限零金额泄露）
  const avgProgress =
    projectItems.length > 0
      ? Math.round(projectItems.reduce((s, p) => s + Number(p.progress_pct || 0), 0) / projectItems.length)
      : 0

  const departments = accessibleDepts.map((d) => {
    const sectorKind = inferSectorKind(d.code, d.enabledPlugins)
    const l2DocCount = l2ByDept.get(d.id) ?? 0
    const l3DocCount = l3ByDept.get(d.id) ?? 0
    const metrics: DeptMetricItem[] = []
    if (sectorKind === 'finance') {
      if (canViewFinance && finance?.kpis) {
        const k = finance.kpis
        metrics.push(
          { label: '合同总额', value: formatWanOrYuan(k.contract_amount), tone: 'blue' },
          { label: '已收款', value: formatWanOrYuan(k.paid_amount), tone: 'green' },
          {
            label: '未退保证金',
            value: formatWanOrYuan(k.deposit_unreturned),
            tone: Number(k.deposit_overdue_count || 0) > 0 ? 'red' : Number(k.deposit_unreturned || 0) > 0 ? 'amber' : 'green',
          },
          {
            label: '分包缺票',
            value: formatWanOrYuan(k.missing_input_invoice),
            tone: Number(k.missing_input_invoice || 0) > 0 ? 'amber' : 'green',
          },
        )
      } else {
        metrics.push(
          { label: 'L2文档', value: `${l2DocCount}`, tone: 'blue' },
          { label: 'L3文档', value: `${l3DocCount}`, tone: 'green' },
          { label: '待确认', value: `${pendingDraftCount}`, tone: pendingDraftCount > 0 ? 'amber' : 'green' },
        )
      }
    } else if (sectorKind === 'project') {
      metrics.push(
        { label: '跟进项目', value: `${projectItems.length}`, tone: 'blue' },
        { label: '平均进度', value: `${avgProgress}%`, tone: avgProgress >= 60 ? 'green' : 'amber' },
        { label: '变更次数', value: `${projectChanges.length}`, tone: projectChanges.length > 0 ? 'amber' : 'green' },
        { label: '排期与分包', value: `${staffing.length}`, tone: 'blue' },
      )
    } else if (sectorKind === 'business') {
      metrics.push(
        { label: '报价笔数', value: `${business.kpis.quoteCount}`, tone: 'blue' },
        { label: '报价总额', value: formatWanOrYuan(business.kpis.quoteTotalAmount), tone: 'green' },
        { label: '客户别名', value: `${business.kpis.aliasCount}`, tone: 'blue' },
      )
    } else if (sectorKind === 'admin_ops') {
      metrics.push(
        { label: '企业证照', value: `${adminOps.kpis.certCount}`, tone: 'blue' },
        { label: '注册人员', value: `${adminOps.kpis.staffCount}`, tone: 'green' },
        {
          label: '临期证照',
          value: `${adminOps.kpis.expiringCertCount}`,
          tone: adminOps.kpis.expiringCertCount > 0 ? 'red' : 'green',
        },
        { label: '员工档案', value: `${adminOps.kpis.employeeCount}`, tone: 'blue' },
      )
    } else {
      metrics.push(
        { label: 'L2文档', value: `${l2DocCount}`, tone: 'blue' },
        { label: 'L3文档', value: `${l3DocCount}`, tone: 'green' },
        { label: '待确认', value: `${pendingDraftCount}`, tone: pendingDraftCount > 0 ? 'amber' : 'green' },
      )
    }
    return {
      id: d.id,
      code: d.code,
      name: d.name,
      icon: d.icon,
      sectorKind,
      targetTab: targetTabForSector(sectorKind),
      metrics,
      l2DocCount,
      l3DocCount,
      pendingDraftCount,
    }
  })

  return {
    generatedAt: Date.now(),
    version: getReportsVersionStamp(db).version,
    permissions: {
      canViewFinance,
      canEditLedger,
      canViewAllQuotes,
      isAdmin,
    },
    departments,
    finance,
    projects: {
      items: projectItems,
      changes: projectChanges,
      staffing,
    },
    business,
    adminOps,
  }
}

// ==================== 轻量实时版本戳（供前端低开销轮询） ====================

export interface ReportsVersionStamp {
  version: string
  updatedAt: number
  pendingDraftCount: number
}

export function getReportsVersionStamp(db: Db): ReportsVersionStamp {
  const row = db
    .prepare(
      `SELECT
         COALESCE((SELECT MAX(id) FROM audit_logs), 0) AS max_audit_id,
         COALESCE((SELECT MAX(updated_at) FROM kb_documents), 0) AS max_kb_at,
         COALESCE((SELECT MAX(updated_at) FROM project_tracks), 0) AS max_proj_at,
         COALESCE((SELECT MAX(updated_at) FROM project_changes), 0) AS max_chg_at,
         COALESCE((SELECT MAX(updated_at) FROM contract_deposits), 0) AS max_dep_at,
         COALESCE((SELECT MAX(updated_at) FROM ai_report_boards), 0) AS max_ai_board_at,
         COALESCE((SELECT MAX(updated_at) FROM ai_report_rows), 0) AS max_ai_row_at,
         COALESCE((SELECT MAX(updated_at) FROM ai_report_skills), 0) AS max_ai_skill_at,
         COALESCE((SELECT COUNT(*) FROM pending_drafts WHERE status = 'pending'), 0) AS pending_drafts,
         COALESCE((SELECT COUNT(*) FROM ai_report_feedback WHERE status = 'open'), 0) AS open_fb`,
    )
    .get() as
    | {
        max_audit_id: number
        max_kb_at: number
        max_proj_at: number
        max_chg_at: number
        max_dep_at: number
        max_ai_board_at: number
        max_ai_row_at: number
        max_ai_skill_at: number
        pending_drafts: number
        open_fb: number
      }
    | undefined

  const maxAuditId = Number(row?.max_audit_id ?? 0)
  const maxKbAt = Number(row?.max_kb_at ?? 0)
  const maxProjAt = Number(row?.max_proj_at ?? 0)
  const maxChgAt = Number(row?.max_chg_at ?? 0)
  const maxDepAt = Number(row?.max_dep_at ?? 0)
  const maxAiBoardAt = Number(row?.max_ai_board_at ?? 0)
  const maxAiRowAt = Number(row?.max_ai_row_at ?? 0)
  const maxAiSkillAt = Number(row?.max_ai_skill_at ?? 0)
  const pendingDraftCount = Number(row?.pending_drafts ?? 0)
  const openFb = Number(row?.open_fb ?? 0)
  const updatedAt = Math.max(maxKbAt, maxProjAt, maxChgAt, maxDepAt, maxAiBoardAt, maxAiRowAt, maxAiSkillAt)
  const version = `${maxAuditId}-${maxKbAt}-${maxProjAt}-${maxChgAt}-${maxDepAt}-${maxAiBoardAt}-${maxAiRowAt}-${maxAiSkillAt}-${pendingDraftCount}-${openFb}`
  return { version, updatedAt, pendingDraftCount }
}

// ==================== L2/L3 挂载知识库智能同步引擎 ====================

const OVERVIEW_RE = /项目概况|工程概况|设计任务书|甲方要求|招标技术要求|立项说明/
const CHANGE_RE = /变更|签证|洽商|修改通知|审图回复|补充要求/
const DEPOSIT_RE = /保证金|履约保函|质保金|押金/
const SUBCONTRACT_RE = /分包合同|委外合同|分包协议|委外协议|分包结算|委外结算/
const CONTRACT_RE = /合同|协议/
const NON_BUSINESS_CONTRACT_RE = /劳动合同|聘用合同|保密协议/
const MILESTONE_STAGE_RE = /(预付款|首付款|定金|进度款|初设款|初步设计款|施工图款|验收款|结算款|尾款|质保金)/
const PROJECT_KEYWORD_RE = /(项目|工程|建设|设计|改造|装修|消防|景观|规划|站|楼|校|馆|院|厂|村|路|桥|河|区|期)/
const NOISE_PROJECT_NAME_RE =
  /^(?:模板.*|.*模板|成果文件.*|.*成果文件|.*专业|.*合同|.*花名册|.*范本|.*示例|.*样例)$/i

export function isLikelyValidProjectName(raw: string): boolean {
  const clean = asText(raw).replace(/\s+/g, '')
  if (clean.length < 2) return false
  if (/^\d{4}年?$/.test(clean) || /^[\d\-_./]+$/.test(clean)) return false
  if (NOISE_PROJECT_NAME_RE.test(clean)) return false
  const zhCount = (clean.match(/[\u4e00-\u9fa5]/g) ?? []).length
  if (zhCount <= 2 && !PROJECT_KEYWORD_RE.test(clean)) return false
  if (/^模板|\d{4}年?人才/.test(clean) && !PROJECT_KEYWORD_RE.test(clean)) return false
  return true
}

function extractDocSourceRef(doc: any): string {
  const sp = asText(doc.source_path)
  if (/^(nas:|blob:|output:)/.test(sp)) return sp
  if (doc.indexed_file_id && doc.space_id && doc.rel_path) {
    return `nas:${doc.space_id}:${doc.rel_path}`
  }
  return sp || `doc:${doc.id}`
}

function inferProjectNameFromDoc(doc: any, knownProjects: Array<{ id: number; project_name: string; norm: string }>): string {
  const sourcePath = String(doc.source_path ?? doc.rel_path ?? '').replace(/\\/g, '/')
  const title = String(doc.title ?? '')
  const hayNorm = normalizeName(`${sourcePath} ${title}`)
  for (const kp of knownProjects) {
    if (kp.norm.length >= 2 && hayNorm.includes(kp.norm)) {
      return kp.project_name
    }
  }
  const afterColon = sourcePath.startsWith('nas:')
    ? sourcePath.slice(sourcePath.indexOf(':', 4) + 1)
    : sourcePath
  const parts = afterColon.split('::')[0].split('/').map((s) => s.trim()).filter(Boolean)
  const genericFolders = new Set([
    '项目', '项目资料', '设计部', '财务部', '综合部', '业务部', '施工图', '方案设计',
    '初设', '初步设计', '变更', '变更单', '合同', '主合同', '分包合同', '委外合同', '发票', '保证金', '归档', '过程文件',
    '成果文件', '成果', '模板', '范本', '示例', '样例', '人才合同', '合同模板',
    '2023', '2024', '2025', '2026', '2027',
  ])
  for (let i = parts.length - 2; i >= 0; i--) {
    const seg = parts[i]
    if (
      seg.length >= 2 &&
      !genericFolders.has(seg) &&
      !/^\d{4}年?$/.test(seg) &&
      isLikelyValidProjectName(seg)
    ) {
      return seg
    }
  }
  const bodyM = /(?:项目名称|工程名称|项目)[：:\s]+([^\n\r，,。；;]{2,40})/.exec(String(doc.content_md ?? ''))
  if (bodyM) {
    const candidate = bodyM[1].trim()
    if (isLikelyValidProjectName(candidate)) return candidate
  }
  const stripped = title
    .replace(/\.(pdf|docx?|xlsx?|pptx?|md|txt|dwg|dxf|png|jpe?g)$/i, '')
    .replace(/[-_\s]*(项目概况|工程概况|设计任务书|甲方要求|招标技术要求|立项说明|设计变更单?|工程签证单?|洽商单?|修改通知|审图回复|补充要求|第[一二三四五六七八九十\d]+次变更|履约保证金|投标保证金|质量保证金|农民工工资保证金|保证金缴纳凭条|保证金回执|押金|分包合同|委外合同|分包协议|委外协议|分包结算|委外结算|设计合同|主合同|施工合同|服务合同|合同|协议).*$/i, '')
    .trim()
  return isLikelyValidProjectName(stripped) ? stripped : ''
}

function extractSectionText(content: string, headingRe: RegExp, maxLen: number): string {
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n')
  const matchIndexes: number[] = []
  for (let i = 0; i < lines.length; i++) {
    if (headingRe.test(lines[i])) matchIndexes.push(i)
  }
  if (matchIndexes.length === 0) return ''
  matchIndexes.sort((a, b) => {
    const aSub = /^#{2,6}\s/.test(lines[a].trim()) ? 0 : /^#\s/.test(lines[a].trim()) ? 2 : 1
    const bSub = /^#{2,6}\s/.test(lines[b].trim()) ? 0 : /^#\s/.test(lines[b].trim()) ? 2 : 1
    return aSub - bSub || a - b
  })
  let fallback = ''
  for (const startIdx of matchIndexes) {
    const matchedLine = lines[startIdx]
    const inlineM = /^[^：:]*[：:]\s*(.+)$/.exec(matchedLine.replace(/^#+\s*/, ''))
    const collected: string[] = []
    if (inlineM && inlineM[1].trim().length >= 4) collected.push(inlineM[1].trim())
    for (let i = startIdx + 1; i < lines.length; i++) {
      const line = lines[i].trim()
      if (/^#{1,6}\s/.test(line)) break
      if (!line) {
        if (collected.length > 0 && collected.join(' ').length > 60) break
        continue
      }
      if (/^(项目名称|工程名称|甲方|建设单位|负责人|项目经理|阶段|日期|金额|保证金)[：:]/.test(line)) {
        if (collected.length > 0) break
        continue
      }
      collected.push(line)
      if (collected.join(' ').length >= maxLen) break
    }
    const text = clipClean(collected.join(' '), maxLen)
    if (text.length >= 6) return text
    if (!fallback && text) fallback = text
  }
  return fallback
}

function extractDepositTypeFromText(hay: string): string {
  if (/投标/.test(hay)) return '投标保证金'
  if (/履约/.test(hay)) return '履约保证金'
  if (/质保|质量/.test(hay)) return '质量保证金'
  if (/农民工|工资/.test(hay)) return '农民工工资保证金'
  if (/押金/.test(hay)) return '押金'
  return '其他保证金'
}

function extractContractMilestonesFromText(
  content: string,
  totalAmount: number | null,
): Array<{ stage_name: string; ratio_pct: number | null; planned_amount: number | null; due_date: string; trigger_condition: string }> {
  const out: Array<{ stage_name: string; ratio_pct: number | null; planned_amount: number | null; due_date: string; trigger_condition: string }> = []
  const seen = new Set<string>()
  const lines = String(content ?? '').replace(/\r\n/g, '\n').split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || line.length > 140) continue
    const sm = MILESTONE_STAGE_RE.exec(line)
    if (!sm) continue
    const stageName = sm[1]
    const ratioM = /(\d+(?:\.\d+)?)\s*%/.exec(line)
    const ratioPct = ratioM ? Math.round(Number(ratioM[1]) * 100) / 100 : null
    const amtM = /([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?\s*万?(?:元|圆))/.exec(line)
    let plannedAmount = amtM ? parseMoneyFromText(amtM[1]) : null
    if (plannedAmount === null && ratioPct !== null && totalAmount !== null && totalAmount > 0) {
      plannedAmount = round2((totalAmount * ratioPct) / 100)
    }
    const dueDate = parseDateSafe(line)
    const key = `${stageName}:${ratioPct ?? ''}:${plannedAmount ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      stage_name: stageName,
      ratio_pct: ratioPct,
      planned_amount: plannedAmount,
      due_date: dueDate,
      trigger_condition: clipClean(line, 100),
    })
    if (out.length >= 12) break
  }
  return out
}

export interface SyncReportsOptions {
  departmentId?: number
  spaceId?: number
  allowFinancialDrafts?: boolean
  useLlm?: boolean
  llm?: LlmClient
  secretKey?: Buffer | null
  fetchImpl?: typeof fetch
  dataDir?: string
  today?: string
}

export interface SyncReportsResult {
  scannedDocs: number
  syncedProjects: number
  syncedChanges: number
  createdDrafts: number
  autoCommitted: number
  updatedAt: number
}

export async function syncReportsFromMountedKb(
  db: Db,
  user: AuthUser,
  opts: SyncReportsOptions = {},
): Promise<SyncReportsResult> {
  const now = Date.now()
  const today = asText(opts.today) || todayDateString()
  const isAdmin = Number(user.is_admin) === 1 && !isDefaultMemberUser(user)
  const allowedDeptIds = new Set<number>(getAccessibleDepartmentIds(db, user))
  const allowedSpaceIds = getSpaceScope(db, user)
  const allEnabledDepts = loadEnabledDeptRefs(db)
  const allowFinancialDrafts = opts.allowFinancialDrafts !== false

  let scannedDocs = 0
  let syncedProjects = 0
  let syncedChanges = 0
  let createdDrafts = 0
  let autoCommitted = 0

  let targetSpaceIds = allowedSpaceIds
  if (opts.spaceId && Number.isInteger(opts.spaceId) && opts.spaceId > 0) {
    if (!allowedSpaceIds.includes(opts.spaceId)) {
      return { scannedDocs, syncedProjects, syncedChanges, createdDrafts, autoCommitted, updatedAt: now }
    }
    targetSpaceIds = [opts.spaceId]
  }
  if (targetSpaceIds.length === 0) {
    return { scannedDocs, syncedProjects, syncedChanges, createdDrafts, autoCommitted, updatedAt: now }
  }

  const spPh = targetSpaceIds.map(() => '?').join(',')
  const docs = db
    .prepare(
      `SELECT d.id, d.space_id, d.indexed_file_id, d.department_id, s.department_id AS space_dept_id,
              d.title, d.category, d.source_path, d.file_mtime_date, d.content_md, d.content_hash, f.rel_path AS rel_path
       FROM kb_documents d
       JOIN mount_spaces s ON s.id = d.space_id
       LEFT JOIN indexed_files f ON f.id = d.indexed_file_id
       WHERE d.enabled = 1 AND length(d.content_md) > 10 AND d.space_id IN (${spPh})
       ORDER BY d.updated_at DESC, d.id DESC
       LIMIT 250`,
    )
    .all(...targetSpaceIds) as any[]

  const deptFilter = opts.departmentId && Number.isInteger(opts.departmentId) && opts.departmentId > 0 ? opts.departmentId : null
  const loadKnownProjects = () =>
    (
      db
        .prepare(`SELECT id, project_name FROM project_tracks WHERE COALESCE(status, 'active') != 'archived' ORDER BY length(project_name) DESC`)
        .all() as Array<{
        id: number
        project_name: string
      }>
    ).map((r) => ({ id: Number(r.id), project_name: r.project_name, norm: normalizeName(r.project_name) }))

  let knownProjects = loadKnownProjects()
  const llmCandidateDocs: any[] = []
  const autoCommitEnabled = isAiAutoCommitEnabled(db)

  const maybeAutoCommit = (draftId: number, hasMissing: boolean, dupWarn: string): boolean => {
    if (!autoCommitEnabled || hasMissing || dupWarn) return false
    try {
      confirmDraft(db, draftId, { username: 'ai_auto' })
      autoCommitted++
      if (opts.dataDir) {
        try {
          exportAiLedgerWorkbooks(db, opts.dataDir)
        } catch {
          /* ignore export error */
        }
      }
      return true
    } catch {
      return false
    }
  }

  for (const doc of docs) {
    const rawDocDeptId = doc.department_id ? Number(doc.department_id) : null
    const spaceDeptId = doc.space_dept_id ? Number(doc.space_dept_id) : null
    const effectiveDeptId =
      rawDocDeptId ??
      spaceDeptId ??
      inferDepartmentIdForDoc(allEnabledDepts, {
        source_path: doc.source_path,
        rel_path: doc.rel_path ?? undefined,
        title: doc.title,
        category: doc.category,
      })
    if (!isAdmin && rawDocDeptId && !allowedDeptIds.has(rawDocDeptId)) continue
    if (deptFilter && effectiveDeptId && effectiveDeptId !== deptFilter) continue

    scannedDocs++
    const titlePath = `${doc.source_path ?? ''} ${doc.rel_path ?? ''} ${doc.title ?? ''}`
    const content = String(doc.content_md ?? '')
    const sourceRef = extractDocSourceRef(doc)
    const contentHash = asText(doc.content_hash)

    // ---------- 1) 项目概况 / 甲方要求 ----------
    if (OVERVIEW_RE.test(titlePath) || OVERVIEW_RE.test(content.slice(0, 500))) {
      const projectName = inferProjectNameFromDoc(doc, knownProjects)
      const beforeExisted = Boolean(projectName && knownProjects.some((p) => p.norm === normalizeName(projectName)))
      if (projectName && (beforeExisted || isLikelyValidProjectName(projectName))) {
        const overview =
          extractSectionText(content, /(项目概况|工程概况|立项说明|建设内容)/, 240) ||
          clipClean(content, 240)
        const clientRequirements = extractSectionText(
          content,
          /(甲方要求|设计要求|招标技术要求|核心要求|业主要求|任务书要求)/,
          280,
        )
        const clientM = /(?:甲方|建设单位|委托方|业主)[：:\s]+([^\n\r，,。；;]{2,40})/.exec(content)
        const ownerM = /(?:负责人|项目经理|设计负责|总负责)[：:\s]+([^\n\r，,。；;]{2,20})/.exec(content)
        const stageM = /(方案设计|初步设计|初设|施工图|深化设计|竣工验收|招标投标)/.exec(`${titlePath} ${content.slice(0, 400)}`)

        const row = upsertProjectTrack(
          db,
          {
            project_name: projectName,
            department_id: rawDocDeptId ?? spaceDeptId ?? effectiveDeptId ?? deptFilter ?? null,
            client_name: clientM ? clientM[1].trim() : undefined,
            lead_owner: ownerM ? ownerM[1].trim() : undefined,
            stage: stageM ? stageM[1] : undefined,
            overview,
            client_requirements: clientRequirements || undefined,
            source_ref: sourceRef,
          },
          user.username,
          now,
          { fillEmptyOnly: true },
        )
        if (!beforeExisted && row.id > 0) {
          knownProjects = loadKnownProjects()
          syncedProjects++
        } else if (beforeExisted) {
          syncedProjects++
        }
      }
    }

    // ---------- 2) 项目变更 / 签证 / 洽商（按 source_ref 严格幂等去重） ----------
    if (CHANGE_RE.test(titlePath)) {
      const existingChange = db
        .prepare(`SELECT id FROM project_changes WHERE source_ref = ? AND source_ref != '' LIMIT 1`)
        .get(sourceRef)
      if (!existingChange) {
        const projectName = inferProjectNameFromDoc(doc, knownProjects)
        const existsKnown = Boolean(projectName && knownProjects.some((p) => p.norm === normalizeName(projectName)))
        if (projectName && (existsKnown || isLikelyValidProjectName(projectName))) {
          const changeNoM = /(第[一二三四五六七八九十\d]+次变更|BG[-_]?\d+|QZ[-_]?\d+|变更单?\s*[#No.]?\s*[A-Za-z0-9-]+)/i.exec(
            `${doc.title ?? ''} ${content.slice(0, 300)}`,
          )
          const dateM = /(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)/.exec(content)
          const changeDate = parseDateSafe(dateM ? dateM[1] : '') || asText(doc.file_mtime_date) || today
          const initiator = /审图|图审/.test(`${titlePath} ${content}`)
            ? '审图意见'
            : /签证/.test(`${titlePath} ${content}`)
              ? '现场签证'
              : /设计调整|内部/.test(`${titlePath} ${content}`)
                ? '设计调整'
                : '甲方变更'
          const summarySection =
            extractSectionText(content, /(变更内容|变更原因|调整内容|修改内容|签证内容|变更摘要)/, 220) ||
            clipClean(content, 200)
          const reqDiff = extractSectionText(content, /(要求变化|调整前后|原要求|差异)/, 220)
          const impactSchedM = /(?:工期影响|延误|提前|顺延)[：:\s]*([^\n\r。；;]{2,40})/.exec(content)
          const impactAmtM = /(?:费用影响|造价影响|增加费用|减少费用|变更金额|涉及金额)[：:\s]*([+-]?\s*[0-9,.]+\s*万?(?:元|圆)?)/.exec(content)
          const impactAmountRaw = impactAmtM ? parseMoneyFromText(impactAmtM[1]) ?? 0 : 0
          const impactAmount = impactAmtM && impactAmtM[1].trim().startsWith('-') ? -Math.abs(impactAmountRaw) : impactAmountRaw

          createProjectChange(
            db,
            {
              project_name: projectName,
              department_id: rawDocDeptId ?? spaceDeptId ?? effectiveDeptId ?? deptFilter ?? null,
              change_no: changeNoM ? changeNoM[1].trim() : undefined,
              change_date: changeDate,
              initiator,
              change_summary: summarySection || String(doc.title ?? '设计变更'),
              requirement_diff: reqDiff,
              impact_schedule: impactSchedM ? impactSchedM[1].trim() : '',
              impact_amount: impactAmount,
              status: 'confirmed',
              source_ref: sourceRef,
            },
            user.username,
            now,
          )
          knownProjects = loadKnownProjects()
          syncedChanges++
        }
      }
    }

    // kb_only 自动扫描严格禁止生成任何财务类 pending_drafts
    if (!allowFinancialDrafts) continue

    // ---------- 3) 保证金 / 履约保函 / 质保金 / 押金 ----------
    if (DEPOSIT_RE.test(titlePath)) {
      const existsDeposit = db
        .prepare(
          `SELECT id FROM contract_deposits
           WHERE (paid_source_ref = ? AND paid_source_ref != '')
              OR (file_hash = ? AND file_hash != '')
           LIMIT 1`,
        )
        .get(sourceRef, contentHash)
      const existsDraft = db
        .prepare(
          `SELECT id FROM pending_drafts
           WHERE record_type = 'deposit'
             AND ((source_ref = ? AND source_ref != '') OR (file_hash = ? AND file_hash != ''))
           LIMIT 1`,
        )
        .get(sourceRef, contentHash)
      if (!existsDeposit && !existsDraft) {
        const depositType = extractDepositTypeFromText(`${titlePath} ${content.slice(0, 300)}`)
        const projectName = inferProjectNameFromDoc(doc, knownProjects) || String(doc.title ?? '').replace(/\.[^.]+$/, '')
        const payeeM = /(?:收款单位|收款方|保证金收款人|受益人|甲方|对方单位)[：:\s]+([^\n\r，,。；;]{2,50})/.exec(content)
        const payerM = /(?:付款单位|缴纳单位|付款方|我方)[：:\s]+([^\n\r，,。；;]{2,50})/.exec(content)
        const amtM = /(?:保证金金额|缴纳金额|保函金额|押金金额|金额|实缴)[：:\s¥￥]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?\s*万?(?:元|圆)?)/.exec(content)
        const paidAmount = amtM ? parseMoneyFromText(amtM[1]) : null
        const paidDateM = /(?:缴纳日期|付款日期|支付日期|汇款日期|开具日期|打款日期)[：:\s]*(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)/.exec(content)
        const returnDateM = /(?:应退日期|预计退回日期|到期日|截止退回|有效期至)[：:\s]*(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)/.exec(content)
        const condM = /(?:退回条件|退还条件|退款条件)[：:\s]+([^\n\r。；;]{2,80})/.exec(content)
        const returnedAmtM = /(?:(?:已退回|已退还|退回|退还|实退)金额|已退回|已退还|实退)[：:\s¥￥]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?\s*万?(?:元|圆)?)/.exec(content)
        const returnedDateM = /(?:实际退回日期|实际退还日期|退回日期|退款日期|退还日期)[：:\s]*(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)/.exec(content)
        const hasNegatedRefund = /(?:未退回|未退还|尚未退回|尚未退还|待退回|待退还|逾期未退|暂未退)/.test(content)
        const hasFullRefundPhrase =
          !hasNegatedRefund &&
          /(?:已全部退回|已全额退还|已全额退回|已退清|已退还完毕|退回状态[：:\s]*已退|保证金已退回|保证金已退还)/.test(content)
        const parsedReturnedAmt = returnedAmtM ? parseMoneyFromText(returnedAmtM[1]) : null
        const returnedAmount =
          parsedReturnedAmt !== null
            ? parsedReturnedAmt
            : hasFullRefundPhrase && paidAmount !== null
              ? paidAmount
              : 0
        const returnedDate = parseDateSafe(returnedDateM ? returnedDateM[1] : '') || ''
        const depositStatus =
          paidAmount !== null && paidAmount > 0 && returnedAmount >= paidAmount
            ? 'returned'
            : returnedAmount > 0
              ? 'partial'
              : hasFullRefundPhrase
                ? 'returned'
                : 'unreturned'

        // 关联合同：先精确/唯一匹配项目名，再回退高置信度打分
        let contractId: number | null = null
        if (projectName) {
          const exactHits = db
            .prepare(`SELECT id FROM contracts WHERE project_name = ? ORDER BY id DESC LIMIT 2`)
            .all(projectName) as Array<{ id: number }>
          if (exactHits.length === 1) contractId = Number(exactHits[0].id)
          if (!contractId) {
            const normTarget = normalizeName(projectName)
            if (normTarget.length >= 2) {
              const allC = db
                .prepare(`SELECT id, project_name FROM contracts ORDER BY id DESC LIMIT 500`)
                .all() as Array<{ id: number; project_name: string }>
              const normHits = allC.filter((c) => normalizeName(c.project_name) === normTarget)
              if (normHits.length === 1) contractId = Number(normHits[0].id)
            }
          }
        }
        if (!contractId) {
          const matched = scoreContractsForRecord(db, {
            record_type: 'invoice',
            fields: {
              project_name: projectName,
              customer_name: payeeM ? payeeM[1].trim() : '',
              amount: paidAmount ?? undefined,
              summary: doc.title,
            },
          })
          if (matched.auto_selected && matched.suggested_contract_id !== null) {
            contractId = matched.suggested_contract_id
          }
        }

        const fields: Record<string, any> = {
          contract_id: contractId,
          department_id: rawDocDeptId ?? spaceDeptId ?? effectiveDeptId ?? null,
          deposit_type: depositType,
          project_name: projectName,
          payee_name: payeeM ? payeeM[1].trim() : null,
          payer_entity: payerM ? payerM[1].trim() : '',
          paid_amount: paidAmount,
          paid_date: parseDateSafe(paidDateM ? paidDateM[1] : '') || asText(doc.file_mtime_date) || '',
          expected_return_date: parseDateSafe(returnDateM ? returnDateM[1] : '') || '',
          return_condition: condM ? condM[1].trim() : '',
          returned_amount: returnedAmount,
          returned_date: returnedDate,
          status: depositStatus,
          source_ref: sourceRef,
          paid_source_ref: sourceRef,
          file_hash: contentHash,
          note: `从知识库文档自动识别：${doc.title}`,
        }
        const draftRes = createDraft(db, {
          source_origin: 'nas_auto',
          space_id: Number(doc.space_id) || null,
          source_ref: sourceRef,
          file_hash: contentHash,
          record_type: 'deposit',
          summary: `${depositType}：${projectName}${paidAmount !== null ? `（¥${paidAmount}）` : '（金额待核对）'}`,
          fields,
          confidence: fields.payee_name && fields.paid_amount !== null ? 0.85 : 0.55,
          created_by: user.username,
        })
        if (!draftRes.skipped && draftRes.draft) {
          createdDrafts++
          const missingReq = !fields.project_name || !fields.payee_name || fields.paid_amount === null
          maybeAutoCommit(draftRes.draft.id, missingReq, draftRes.draft.duplicate_warning)
        }
      }
      continue
    }

    // ---------- 4) 委外分包与受票文档 ----------
    if (SUBCONTRACT_RE.test(titlePath)) {
      const existsSub = db
        .prepare(
          `SELECT id FROM contract_subcontracts
           WHERE (contract_source_ref = ? AND contract_source_ref != '')
              OR (invoice_source_ref = ? AND invoice_source_ref != '')
           LIMIT 1`,
        )
        .get(sourceRef, sourceRef)
      const existsDraft = db
        .prepare(
          `SELECT id FROM pending_drafts
           WHERE record_type = 'subcontract'
             AND ((source_ref = ? AND source_ref != '') OR (file_hash = ? AND file_hash != ''))
           LIMIT 1`,
        )
        .get(sourceRef, contentHash)
      if (!existsSub && !existsDraft) {
        const projectName = inferProjectNameFromDoc(doc, knownProjects)
        const vendorM = /(?:乙方|分包人|分包单位|受托方|委外单位|协作单位)[：:\s]+([^\n\r，,。；;]{2,50})/.exec(content)
        const specM = /(?:专业|分包内容|服务内容|工作内容)[：:\s]+([^\n\r，,。；;]{2,40})/.exec(content)
        const amtM = /(?:分包金额|合同金额|合同总价|总价|结算金额)[：:\s¥￥]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?\s*万?(?:元|圆)?)/.exec(content)
        const paidM = /(?:已付|已支付|已付款)[金额：:\s¥￥]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?\s*万?(?:元|圆)?)/.exec(content)
        const invM = /(?:已收票|已受票|已开票|进项票|已收发票)[金额：:\s¥￥]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?\s*万?(?:元|圆)?)/.exec(content)
        const vendorName = vendorM ? vendorM[1].trim() : ''
        const subAmount = amtM ? parseMoneyFromText(amtM[1]) : null
        if (projectName && vendorName && subAmount !== null) {
          const matchedContract = db
            .prepare(`SELECT id FROM contracts WHERE project_name = ? ORDER BY id DESC LIMIT 1`)
            .get(projectName) as { id: number } | undefined
          let subContractId: number | null = matchedContract ? Number(matchedContract.id) : null
          if (!subContractId) {
            const normTarget = normalizeName(projectName)
            if (normTarget.length >= 2) {
              const allC = db
                .prepare(`SELECT id, project_name FROM contracts ORDER BY id DESC LIMIT 500`)
                .all() as Array<{ id: number; project_name: string }>
              const normHits = allC.filter((c) => normalizeName(c.project_name) === normTarget)
              if (normHits.length === 1) subContractId = Number(normHits[0].id)
            }
          }
          if (!subContractId) {
            const matched = scoreContractsForRecord(db, {
              record_type: 'invoice',
              fields: {
                project_name: projectName,
                amount: subAmount,
                summary: doc.title,
              },
            })
            if (matched.auto_selected && matched.suggested_contract_id !== null) {
              subContractId = matched.suggested_contract_id
            }
          }
          const fields: Record<string, any> = {
            contract_id: subContractId,
            project_name: projectName,
            vendor_name: vendorName,
            specialty: specM ? specM[1].trim() : '',
            subcontract_amount: subAmount,
            paid_amount: paidM ? parseMoneyFromText(paidM[1]) ?? 0 : 0,
            invoiced_amount: invM ? parseMoneyFromText(invM[1]) ?? 0 : 0,
            contract_source_ref: sourceRef,
            source_ref: sourceRef,
            note: `从知识库文档自动识别：${doc.title}`,
          }
          const draftRes = createDraft(db, {
            source_origin: 'nas_auto',
            space_id: Number(doc.space_id) || null,
            source_ref: sourceRef,
            file_hash: contentHash,
            record_type: 'subcontract',
            summary: `委外分包：${projectName} / ${vendorName}（¥${subAmount}）`,
            fields,
            confidence: 0.82,
            created_by: user.username,
          })
          if (!draftRes.skipped && draftRes.draft) {
            createdDrafts++
            maybeAutoCommit(draftRes.draft.id, !fields.contract_id, draftRes.draft.duplicate_warning)
          }
        }
      }
      continue
    }

    // ---------- 5) 主合同与付款节点文档 ----------
    if (CONTRACT_RE.test(titlePath) && !NON_BUSINESS_CONTRACT_RE.test(titlePath)) {
      const existsContract = db
        .prepare(
          `SELECT id FROM contracts
           WHERE (source_ref = ? AND source_ref != '')
              OR (file_hash = ? AND file_hash != '')
           LIMIT 1`,
        )
        .get(sourceRef, contentHash)
      const existsDraft = db
        .prepare(
          `SELECT id FROM pending_drafts
           WHERE record_type = 'contract'
             AND ((source_ref = ? AND source_ref != '') OR (file_hash = ? AND file_hash != ''))
           LIMIT 1`,
        )
        .get(sourceRef, contentHash)
      if (!existsContract && !existsDraft) {
        const contractNoM = /(?:合同编号|合同号|协议编号)[：:\s]*([A-Za-z0-9\-_]{3,40})/.exec(content)
        const customerM = /(?:甲方|发包人|委托方|买方|客户)[：:\s]+([^\n\r，,。；;]{2,50})/.exec(content)
        const entityM = /(?:乙方|承包人|受托方|卖方)[：:\s]+([^\n\r，,。；;]{2,50})/.exec(content)
        const projectName = inferProjectNameFromDoc(doc, knownProjects)
        const totalM = /(?:合同金额|合同总价|总金额|签约金额|总价)[：:\s¥￥]*([0-9]+(?:,[0-9]{3})*(?:\.[0-9]+)?\s*万?(?:元|圆)?)/.exec(content)
        const signDateM = /(?:签订日期|签署日期|签约日期|合同日期)[：:\s]*(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?)/.exec(content)

        const customerName = customerM ? customerM[1].trim() : ''
        const totalAmount = totalM ? parseMoneyFromText(totalM[1]) : null
        if (customerName && projectName && totalAmount !== null) {
          const milestones = extractContractMilestonesFromText(content, totalAmount)
          const fields: Record<string, any> = {
            contract_no: contractNoM ? contractNoM[1].trim() : '',
            customer_name: customerName,
            signing_entity: entityM ? entityM[1].trim() : '',
            project_name: projectName,
            total_amount: totalAmount,
            sign_date: parseDateSafe(signDateM ? signDateM[1] : '') || asText(doc.file_mtime_date) || '',
            milestones,
            source_ref: sourceRef,
            file_hash: contentHash,
            note: `从知识库文档自动识别：${doc.title}`,
          }
          const draftRes = createDraft(db, {
            source_origin: 'nas_auto',
            space_id: Number(doc.space_id) || null,
            source_ref: sourceRef,
            file_hash: contentHash,
            record_type: 'contract',
            summary: `合同：${projectName}（${customerName}，¥${totalAmount}${milestones.length ? `，含${milestones.length}期节点` : ''}）`,
            fields,
            confidence: 0.84,
            created_by: user.username,
          })
          if (!draftRes.skipped && draftRes.draft) {
            createdDrafts++
            maybeAutoCommit(draftRes.draft.id, false, draftRes.draft.duplicate_warning)
          }
        }
      }
      continue
    }

    // 记录可供可选 LLM 补充抽取的业务文档
    if (opts.useLlm && llmCandidateDocs.length < 5 && /发票|回款|收款|报价/.test(titlePath)) {
      const hasDraft = db
        .prepare(`SELECT 1 FROM pending_drafts WHERE source_ref = ? LIMIT 1`)
        .get(sourceRef)
      if (!hasDraft) llmCandidateDocs.push({ doc, sourceRef })
    }
  }

  // 可选：启用 LLM 时对最多 5 份未处理业务文档做智能草稿提取
  if (opts.useLlm && llmCandidateDocs.length > 0) {
    for (const item of llmCandidateDocs) {
      try {
        const res = await extractLedgerFromText(
          db,
          {
            text: String(item.doc.content_md ?? ''),
            source_origin: 'nas_auto',
            space_id: Number(item.doc.space_id) || null,
            source_ref: item.sourceRef,
            file_hash: asText(item.doc.content_hash),
            created_by: user.username,
            fileName: asText(item.doc.title),
            dataDir: opts.dataDir,
          },
          {
            llm: opts.llm,
            secretKey: opts.secretKey,
            fetchImpl: opts.fetchImpl,
            today,
            dataDir: opts.dataDir,
          },
        )
        if (!res.skipped && res.draft) {
          createdDrafts++
          if (res.draft.auto_committed) autoCommitted++
        }
      } catch {
        /* 单文档失败不阻断整体同步 */
      }
    }
  }

  writeAuditLog(
    db,
    {
      username: user.username,
      action: 'sync_reports_from_kb',
      target_type: 'sector_reports',
      target_id: deptFilter ?? (opts.spaceId ? `space:${opts.spaceId}` : 'all'),
      summary: `L2/L3 同步完成：扫描 ${scannedDocs} 篇，项目 ${syncedProjects}，变更 ${syncedChanges}，草稿 ${createdDrafts}${autoCommitted ? `，自动入账 ${autoCommitted}` : ''}`,
    },
    now,
  )

  return {
    scannedDocs,
    syncedProjects,
    syncedChanges,
    createdDrafts,
    autoCommitted,
    updatedAt: now,
  }
}

// ==================== 扫描与入库队列完成后的零点击自动同步钩子 ====================

const SYSTEM_SYNC_USER: AuthUser = {
  id: 1,
  username: 'system',
  is_admin: 1,
  can_view_finance: 1,
  can_view_all_quotes: 1,
  can_edit_ledger: 1,
  can_manage_kb: 1,
  active: 1,
}

export async function autoSyncSectorReportsAfterScan(
  db: Db,
  opts: { spaceId?: number; dataDir?: string } = {},
): Promise<void> {
  try {
    const spaces = opts.spaceId && Number.isInteger(opts.spaceId) && opts.spaceId > 0
      ? (db
          .prepare(`SELECT id, index_mode FROM mount_spaces WHERE id = ? AND enabled = 1`)
          .all(opts.spaceId) as Array<{ id: number; index_mode?: string }>)
      : (db
          .prepare(`SELECT id, index_mode FROM mount_spaces WHERE enabled = 1 ORDER BY id ASC LIMIT 50`)
          .all() as Array<{ id: number; index_mode?: string }>)

    const hasL3RuleStmt = db.prepare(
      `SELECT 1 FROM space_index_rules WHERE space_id = ? AND enabled = 1 AND target_level = 'full_rag' LIMIT 1`,
    )
    const dataDir = opts.dataDir ?? process.env.DATA_DIR
    for (const sp of spaces) {
      const spId = Number(sp.id)
      const allowFinancialDrafts =
        String(sp.index_mode ?? 'text_only') === 'full_rag' || Boolean(hasL3RuleStmt.get(spId))
      await syncReportsFromMountedKb(db, SYSTEM_SYNC_USER, {
        spaceId: spId,
        allowFinancialDrafts,
        useLlm: false,
        dataDir,
      })
      // 若已配置在线大模型，顺带触发轻量增量 AI 规划/分类/抽取（无模型时零开销静默跳过）
      await autoRunAiReportsAfterScan(db, { spaceId: spId, dataDir })
    }
  } catch {
    /* 自动同步异常绝不影响扫描/入库主流程 */
  }
}
