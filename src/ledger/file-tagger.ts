import { createHash } from 'node:crypto'
import { hasDepartmentPlugin, hasFeature } from '../auth/permissions.js'
import type { AuthUser } from '../auth/permissions.js'
import { canAccessDepartment } from '../departments/service.js'
import { writeAuditLog, type Db } from './db.js'

export interface TagCatalogEntry {
  code: string
  name: string
  kind: 'builtin' | 'misc' | 'custom'
  description?: string
}

export const PENDING_TAG_CODE = '_pending'
export const MISC_TAG_CODE = 'other_misc'

// 20 个业务标签 + 其他杂类（虚拟多标签，绝不复制物理文件）
export const BUILTIN_FILE_TAGS: TagCatalogEntry[] = [
  { code: 'contracts', name: '合同与收款', kind: 'builtin' },
  { code: 'invoices', name: '发票与账龄', kind: 'builtin' },
  { code: 'bank_flows', name: '银行流水', kind: 'builtin' },
  { code: 'branch_fees', name: '分公司管理费', kind: 'builtin' },
  { code: 'quotes', name: '历史报价', kind: 'builtin' },
  { code: 'aliases', name: '客户主体别名', kind: 'builtin' },
  { code: 'contract_drafter', name: '模板与合同起草', kind: 'builtin' },
  { code: 'kb_docs', name: '通用知识库', kind: 'builtin' },
  { code: 'doc_templates', name: '模板与合同起草', kind: 'builtin' },
  { code: 'company_certs', name: '企业证照', kind: 'builtin' },
  { code: 'registered_staff', name: '注册人员', kind: 'builtin' },
  { code: 'employees', name: '员工档案', kind: 'builtin' },
  { code: 'cert_packager', name: '投标证照打包', kind: 'builtin' },
  { code: 'outputs', name: '部门成品库', kind: 'builtin' },
  { code: 'private_ledger', name: '私账记账', kind: 'builtin' },
  { code: 'design_standards', name: '设计规范库', kind: 'builtin' },
  { code: 'design_deliverables', name: '设计图纸成果', kind: 'builtin' },
  { code: 'design_vendors', name: '委外分包名录', kind: 'builtin' },
  { code: 'design_issues', name: '审图与技术问题', kind: 'builtin' },
  { code: 'design_schedule', name: '人员排期', kind: 'builtin' },
  { code: MISC_TAG_CODE, name: '其他杂类', kind: 'misc', description: '暂不归入业务标签的通用资料' },
]

const TAG_RULES: Array<{ code: string; re: RegExp; reason: string; conf: number }> = [
  { code: 'contracts', re: /合同|协议|补充协议|收款节点|回款|尾款|定金|预付款|履约|保证金|履约保函|质保金|押金|退保|分包(?:明细|结算|台账|合同|协议)|委外(?:合同|协议)|\bcontract\b/i, reason: '命中合同/收款关键词', conf: 0.9 },
  { code: 'invoices', re: /发票|普票|专票|数电票|红冲|开票|税率|账龄|销项|进项|\binvoice\b/i, reason: '命中发票/账龄关键词', conf: 0.92 },
  { code: 'bank_flows', re: /流水|回单|银行|转账|对账|账户明细|收支|网银/, reason: '命中银行流水/回单关键词', conf: 0.9 },
  { code: 'branch_fees', re: /管理费|分公司.*费|分支机构.*费|上缴|挂靠费/, reason: '命中分公司管理费关键词', conf: 0.9 },
  { code: 'quotes', re: /报价|询价|报价单|投标报价|预算价|单价表|比价|\bquote\b/i, reason: '命中报价关键词', conf: 0.88 },
  { code: 'aliases', re: /简称|别名|主体名录|客户名录|抬头信息|开票信息/, reason: '命中客户/主体别名关键词', conf: 0.85 },
  { code: 'contract_drafter', re: /合同范本|起草|草稿|合同拟定|审核版合同/, reason: '命中合同起草关键词', conf: 0.82 },
  { code: 'doc_templates', re: /模板|范本|样式|空白表|填空表|\.dotx?$/i, reason: '命中模板关键词', conf: 0.9 },
  { code: 'company_certs', re: /营业执照|资质|许可证|安许|认证|iso\d*|年检|三体系|执照|证照/i, reason: '命中企业证照关键词', conf: 0.92 },
  { code: 'registered_staff', re: /注册|一级|二级|建造师|建筑师|结构师|电气师|造价师|监理师|继续教育|执业印章|执业资格/, reason: '命中注册人员关键词', conf: 0.9 },
  { code: 'employees', re: /劳动合同|员工|入职|离职|花名册|试用期|人事|考勤|社保|公积金|身份证|简历/, reason: '命中员工档案关键词', conf: 0.88 },
  { code: 'cert_packager', re: /投标文件|资信标|资格审查|证照包|资质打包|封标/, reason: '命中投标证照打包关键词', conf: 0.82 },
  { code: 'outputs', re: /汇总表|成品|合并表|最终版|报送版|定稿/, reason: '命中部门成果关键词', conf: 0.78 },
  { code: 'private_ledger', re: /私账|zbjy|小金库|备用金|个人记账|现金账/i, reason: '命中私账关键词', conf: 0.9 },
  { code: 'design_standards', re: /规范|图集|标准|导则|规程|gb\s*\d|jgj\s*\d|db\s*\d|cjj\s*\d/i, reason: '命中设计规范/图集关键词', conf: 0.93 },
  { code: 'design_deliverables', re: /施工图|方案设计|初设|初步设计|竣工图|盖章版|蓝图|cad|平面图|立面图|剖面图|变更单|设计变更|工程签证|洽商|甲方要求|设计任务书|项目概况|\.dwg$|\.dxf$/i, reason: '命中项目成果/图纸关键词', conf: 0.9 },
  { code: 'design_vendors', re: /委外|分包|外包|合作单位|协作|供应商|作品集|名录/, reason: '命中委外/分包关键词', conf: 0.86 },
  { code: 'design_issues', re: /审图|意见|问题清单|整改|回复|技术问题|节点详图|对比图|错漏碰缺|会审|答疑|变更单|设计变更|工程签证|洽商/, reason: '命中技术问题/审图意见关键词', conf: 0.88 },
  { code: 'design_schedule', re: /排期|甘特|进度表|计划表|人员安排|分工|任务表|节点计划|工期|变更单|设计变更|工程签证|洽商|甲方要求|设计任务书|项目概况/, reason: '命中人员排期/进度关键词', conf: 0.85 },
  { code: 'kb_docs', re: /手册|制度|指引|指南|流程|培训|纪要|说明|通知|公告|办法/, reason: '命中知识库文档关键词', conf: 0.76 },
]

export interface MatchedTag {
  tag_code: string
  confidence: number
  reason: string
}

function asText(v: unknown): string {
  return String(v ?? '').trim()
}

export function listAllTags(db: Db): TagCatalogEntry[] {
  const custom = db
    .prepare(`SELECT code, name, description FROM custom_tags ORDER BY created_at ASC, id ASC`)
    .all() as Array<{ code: string; name: string; description: string }>
  const out: TagCatalogEntry[] = [...BUILTIN_FILE_TAGS]
  for (const c of custom) {
    if (!out.some((x) => x.code === c.code)) {
      out.push({ code: c.code, name: c.name, kind: 'custom', description: c.description })
    }
  }
  return out
}

export function createCustomTag(
  db: Db,
  input: { name: string; description?: string; code?: string },
  username = 'system',
  now = Date.now(),
): TagCatalogEntry {
  const name = asText(input.name)
  if (!name) throw new Error('标签名称不能为空')
  const rawCode = asText(input.code)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
  const code =
    rawCode && rawCode.length >= 2
      ? `tag_${rawCode}`
      : `tag_${createHash('sha1').update(name).digest('hex').slice(0, 8)}`
  const existing = listAllTags(db).find((t) => t.name === name || t.code === code)
  if (existing) return existing
  const description = asText(input.description)
  db.prepare(
    `INSERT INTO custom_tags (code, name, description, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(code, name, description, username || 'system', now)
  return { code, name, kind: 'custom', description }
}

/**
 * 虚拟多标签自动判断：同一文件可命中 0 个（待人工确认）、1 个或多个标签。
 */
export function classifyFileTags(input: {
  title: string
  relPath?: string
  ext?: string
  snippet?: string
  customTags?: TagCatalogEntry[]
}): { tags: MatchedTag[]; needsReview: boolean } {
  const hay = `${input.relPath ?? ''} ${input.title ?? ''} ${input.ext ? '.' + input.ext.replace(/^\./, '') : ''} ${(input.snippet ?? '').slice(0, 240)}`
  const matches: MatchedTag[] = []
  const seen = new Set<string>()
  for (const rule of TAG_RULES) {
    if (rule.re.test(hay)) {
      seen.add(rule.code)
      matches.push({ tag_code: rule.code, confidence: rule.conf, reason: rule.reason })
    }
  }
  if (Array.isArray(input.customTags)) {
    const low = hay.toLowerCase()
    for (const ct of input.customTags) {
      if (ct.kind !== 'custom' || seen.has(ct.code)) continue
      const nameHit = ct.name && low.includes(ct.name.toLowerCase())
      if (nameHit) {
        seen.add(ct.code)
        matches.push({ tag_code: ct.code, confidence: 0.85, reason: `命中自定义标签：${ct.name}` })
      }
    }
  }
  matches.sort((a, b) => b.confidence - a.confidence)
  return { tags: matches.slice(0, 5), needsReview: matches.length === 0 }
}

export function setFileTags(
  db: Db,
  input: {
    sourceRef: string
    title?: string
    spaceId?: number | null
    departmentId?: number | null
    tagCodes: string[]
    username: string
    now?: number
  },
): { sourceRef: string; tags: string[] } {
  const sourceRef = asText(input.sourceRef)
  if (!sourceRef) throw new Error('缺少文件引用 sourceRef')
  const validCodes = new Set(listAllTags(db).map((t) => t.code))
  const cleanCodes = Array.from(
    new Set(
      (input.tagCodes ?? [])
        .map((c) => asText(c))
        .filter((c) => c && c !== PENDING_TAG_CODE && validCodes.has(c)),
    ),
  )
  const finalCodes = cleanCodes.length > 0 ? cleanCodes : [MISC_TAG_CODE]
  const now = input.now ?? Date.now()
  const title = asText(input.title)
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM file_tags WHERE source_ref = ?`).run(sourceRef)
    const ins = db.prepare(
      `INSERT INTO file_tags
         (source_ref, title, space_id, department_id, tag_code, source, confidence, reason, needs_review, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'user_confirmed', 1, '人工确认归类', 0, ?, ?, ?)`,
    )
    for (const code of finalCodes) {
      ins.run(sourceRef, title, input.spaceId ?? null, input.departmentId ?? null, code, input.username || 'system', now, now)
    }
  })
  tx()
  if (input.username) {
    writeAuditLog(
      db,
      {
        username: input.username,
        action: 'set_file_tags',
        target_type: 'file_tag',
        target_id: sourceRef.slice(0, 120),
        summary: `为资料设置 ${finalCodes.length} 个标签：${finalCodes.join(', ')}`,
        snapshot: { sourceRef, tagCodes: finalCodes },
      },
      now,
    )
  }
  return { sourceRef, tags: finalCodes }
}

export function autoTagFiles(
  db: Db,
  opts: { spaceId?: number; deptId?: number; limit?: number; now?: number } = {},
): { scanned: number; tagged: number; multiTagged: number; pendingReview: number; skippedManual: number } {
  const now = opts.now ?? Date.now()
  const limit = Math.max(1, Math.min(2000, Math.floor(opts.limit ?? 1000)))
  const customTags = listAllTags(db).filter((t) => t.kind === 'custom')
  const candidates: Array<{
    sourceRef: string
    title: string
    relPath: string
    ext: string
    snippet: string
    spaceId: number | null
    deptId: number | null
  }> = []

  const nasConds = [`f.status IN ('indexed','ocr_capped')`]
  const nasParams: unknown[] = []
  if (opts.spaceId) {
    nasConds.push(`f.space_id = ?`)
    nasParams.push(opts.spaceId)
  }
  if (opts.deptId) {
    nasConds.push(`s.department_id = ?`)
    nasParams.push(opts.deptId)
  }
  const nasRows = db
    .prepare(
      `SELECT f.space_id, f.rel_path, f.file_ext, s.department_id,
              (SELECT SUBSTR(d.content_md, 1, 240)
                 FROM kb_documents d
                WHERE d.indexed_file_id = f.id AND d.enabled = 1
                ORDER BY d.updated_at DESC, d.id DESC LIMIT 1) AS snippet
       FROM indexed_files f
       JOIN mount_spaces s ON s.id = f.space_id
       WHERE ${nasConds.join(' AND ')}
       ORDER BY f.updated_at DESC LIMIT ?`,
    )
    .all(...nasParams, limit) as Array<{
    space_id: number
    rel_path: string
    file_ext: string
    department_id: number | null
    snippet: string | null
  }>
  for (const r of nasRows) {
    const clean = r.rel_path.replace(/\\/g, '/')
    const title = (clean.includes('::') ? clean.slice(clean.lastIndexOf('::') + 2) : clean).split('/').pop() ?? clean
    candidates.push({
      sourceRef: `nas:${r.space_id}:${r.rel_path}`,
      title,
      relPath: r.rel_path,
      ext: r.file_ext,
      snippet: asText(r.snippet),
      spaceId: Number(r.space_id),
      deptId: r.department_id ? Number(r.department_id) : null,
    })
  }

  const docConds = [`enabled = 1`, `doc_source IN ('web','upload')`]
  const docParams: unknown[] = []
  if (opts.spaceId) {
    docConds.push(`space_id = ?`)
    docParams.push(opts.spaceId)
  }
  if (opts.deptId) {
    docConds.push(`department_id = ?`)
    docParams.push(opts.deptId)
  }
  const docRows = db
    .prepare(
      `SELECT id, space_id, department_id, title, source_path, SUBSTR(content_md, 1, 240) AS snippet
       FROM kb_documents WHERE ${docConds.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`,
    )
    .all(...docParams, Math.min(500, limit)) as Array<{
    id: number
    space_id: number
    department_id: number | null
    title: string
    source_path: string
    snippet: string | null
  }>
  for (const d of docRows) {
    const sp = asText(d.source_path)
    const sourceRef = /^(blob:|nas:|output:)/.test(sp) ? sp : `doc:${d.id}`
    candidates.push({
      sourceRef,
      title: d.title,
      relPath: sp,
      ext: '',
      snippet: asText(d.snippet),
      spaceId: d.space_id ? Number(d.space_id) : null,
      deptId: d.department_id ? Number(d.department_id) : null,
    })
  }

  let tagged = 0
  let multiTagged = 0
  let pendingReview = 0
  let skippedManual = 0

  const isLocked = db.prepare(
    `SELECT 1 FROM file_tags WHERE source_ref = ? AND source IN ('manual','user_confirmed') LIMIT 1`,
  )
  const delAuto = db.prepare(`DELETE FROM file_tags WHERE source_ref = ? AND source = 'auto'`)
  const ins = db.prepare(
    `INSERT OR REPLACE INTO file_tags
       (source_ref, title, space_id, department_id, tag_code, source, confidence, reason, needs_review, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'auto', ?, ?, ?, 'auto_tagger', ?, ?)`,
  )

  const tx = db.transaction(() => {
    for (const c of candidates) {
      if (isLocked.get(c.sourceRef)) {
        skippedManual++
        continue
      }
      const res = classifyFileTags({
        title: c.title,
        relPath: c.relPath,
        ext: c.ext,
        snippet: c.snippet,
        customTags,
      })
      delAuto.run(c.sourceRef)
      if (res.needsReview) {
        ins.run(c.sourceRef, c.title, c.spaceId, c.deptId, PENDING_TAG_CODE, 0, '未能自动判断所属标签，请人工确认或放入其他杂类', 1, now, now)
        pendingReview++
      } else {
        for (const m of res.tags) {
          ins.run(c.sourceRef, c.title, c.spaceId, c.deptId, m.tag_code, m.confidence, m.reason, 0, now, now)
        }
        tagged++
        if (res.tags.length > 1) multiTagged++
      }
    }
  })
  tx()

  return { scanned: candidates.length, tagged, multiTagged, pendingReview, skippedManual }
}

export function getFileTagsMap(
  db: Db,
  sourceRefs: string[],
): Map<string, { tags: Array<{ code: string; name: string; reason: string; source: string }>; needsReview: boolean }> {
  const result = new Map<string, { tags: Array<{ code: string; name: string; reason: string; source: string }>; needsReview: boolean }>()
  if (sourceRefs.length === 0) return result
  const labelMap = new Map(listAllTags(db).map((t) => [t.code, t.name]))
  const unique = Array.from(new Set(sourceRefs.filter(Boolean)))
  // SQLite 绑定参数上限分批查询
  for (let i = 0; i < unique.length; i += 200) {
    const chunk = unique.slice(i, i + 200)
    const ph = chunk.map(() => '?').join(',')
    const rows = db
      .prepare(
        `SELECT source_ref, tag_code, reason, source, needs_review
         FROM file_tags WHERE source_ref IN (${ph})`,
      )
      .all(...chunk) as Array<{
      source_ref: string
      tag_code: string
      reason: string
      source: string
      needs_review: number
    }>
    for (const r of rows) {
      let cur = result.get(r.source_ref)
      if (!cur) {
        cur = { tags: [], needsReview: false }
        result.set(r.source_ref, cur)
      }
      if (r.tag_code === PENDING_TAG_CODE || Number(r.needs_review) === 1) {
        cur.needsReview = true
      } else {
        cur.tags.push({
          code: r.tag_code,
          name: labelMap.get(r.tag_code) ?? r.tag_code,
          reason: r.reason,
          source: r.source,
        })
      }
    }
  }
  return result
}

// ==================== 轻量文件双向关联反查（零权限泄露） ====================

export interface FileRelationItem {
  type: string
  typeLabel: string
  id: number
  title: string
  subtitle: string
  route: string
}

export function findFileRelations(
  db: Db,
  user: AuthUser,
  sourceRef: string,
): { sourceRef: string; relations: FileRelationItem[]; tags: Array<{ code: string; name: string; reason: string; source: string }>; needsReview: boolean } {
  const ref = asText(sourceRef)
  const relations: FileRelationItem[] = []
  if (!ref) return { sourceRef: '', relations, tags: [], needsReview: false }

  const canFinance = hasFeature(user, 'can_view_finance')
  const isAdmin = Number(user.is_admin) === 1

  if (canFinance) {
    const ctrs = db
      .prepare(`SELECT id, contract_no, project_name, customer_name FROM contracts WHERE source_ref = ? LIMIT 15`)
      .all(ref) as any[]
    for (const r of ctrs) {
      relations.push({ type: 'contract', typeLabel: '合同台账', id: Number(r.id), title: r.project_name || r.contract_no || `合同 #${r.id}`, subtitle: `${r.customer_name || ''}${r.contract_no ? ' · ' + r.contract_no : ''}`, route: '#/contracts' })
    }
    const invs = db
      .prepare(`SELECT id, invoice_no, buyer_name, amount FROM invoices WHERE source_ref = ? LIMIT 15`)
      .all(ref) as any[]
    for (const r of invs) {
      relations.push({ type: 'invoice', typeLabel: '销项发票', id: Number(r.id), title: r.invoice_no || `发票 #${r.id}`, subtitle: `${r.buyer_name || ''} · ¥${Number(r.amount || 0).toFixed(2)}`, route: '#/contracts' })
    }
    const ms = db
      .prepare(`SELECT m.id, m.stage_name, c.project_name FROM contract_milestones m JOIN contracts c ON c.id = m.contract_id WHERE m.source_ref = ? LIMIT 15`)
      .all(ref) as any[]
    for (const r of ms) {
      relations.push({ type: 'milestone', typeLabel: '收款节点', id: Number(r.id), title: r.stage_name || `节点 #${r.id}`, subtitle: r.project_name || '', route: '#/contracts' })
    }
    const pays = db
      .prepare(`SELECT id, amount, pay_date, note FROM payments WHERE source_ref = ? LIMIT 15`)
      .all(ref) as any[]
    for (const r of pays) {
      relations.push({ type: 'payment', typeLabel: '回款记录', id: Number(r.id), title: `回款 ¥${Number(r.amount || 0).toFixed(2)}`, subtitle: r.pay_date || r.note || '', route: '#/contracts' })
    }
    const subs = db
      .prepare(`SELECT id, vendor_name, specialty, subcontract_amount FROM contract_subcontracts WHERE contract_source_ref = ? OR invoice_source_ref = ? LIMIT 15`)
      .all(ref, ref) as any[]
    for (const r of subs) {
      relations.push({ type: 'subcontract', typeLabel: '委外分包', id: Number(r.id), title: r.vendor_name || `分包 #${r.id}`, subtitle: `${r.specialty || ''} · ¥${Number(r.subcontract_amount || 0).toFixed(2)}`, route: '#/contracts' })
    }
  }

  if (isAdmin || hasDepartmentPlugin(db, user, 'company_certs')) {
    const certs = db
      .prepare(`SELECT id, cert_name, holder_entity, expire_date FROM company_certs WHERE source_ref = ? AND is_latest = 1 LIMIT 15`)
      .all(ref) as any[]
    for (const r of certs) {
      relations.push({ type: 'company_cert', typeLabel: '企业证照', id: Number(r.id), title: r.cert_name || `证照 #${r.id}`, subtitle: `${r.holder_entity || ''}${r.expire_date ? ' · 到期 ' + r.expire_date : ''}`, route: '#/dept' })
    }
  }

  const checkDeptRows = (table: string, selectCols: string, refCond: string, type: string, label: string, titleKey: string, subKey: string, paramCount = 1): void => {
    const params = Array<string>(paramCount).fill(ref)
    const rows = db.prepare(`SELECT ${selectCols}, department_id FROM ${table} WHERE ${refCond} LIMIT 20`).all(...params) as any[]
    for (const r of rows) {
      if (!canAccessDepartment(db, user, Number(r.department_id))) continue
      relations.push({ type, typeLabel: label, id: Number(r.id), title: r[titleKey] || `${label} #${r.id}`, subtitle: String(r[subKey] || ''), route: `#/dept?id=${r.department_id}` })
    }
  }

  checkDeptRows('design_standards', 'id, name, code', 'source_ref = ?', 'design_standard', '设计规范', 'name', 'code')
  checkDeptRows('design_deliverables', 'id, file_name, project_name', 'source_ref = ?', 'design_deliverable', '项目成果', 'file_name', 'project_name')
  checkDeptRows('design_issues', 'id, symptom, project_name', 'detail_ref = ? OR compare_ref = ?', 'design_issue', '技术问题', 'symptom', 'project_name', 2)
  checkDeptRows('design_tasks', 'id, task_title, project_name', 'nas_ref = ?', 'design_task', '人员排期', 'task_title', 'project_name')

  const privRows = db
    .prepare(`SELECT id, department_id, entry_date, direction, counterparty FROM private_ledger_entries WHERE source_ref = ? LIMIT 15`)
    .all(ref) as any[]
  for (const r of privRows) {
    if (!canAccessDepartment(db, user, Number(r.department_id))) continue
    relations.push({ type: 'private_ledger', typeLabel: '私账凭证', id: Number(r.id), title: `${r.direction === 'in' ? '收入' : '支出'}记录`, subtitle: `${r.entry_date || ''} · ${r.counterparty || ''}`, route: `#/dept?id=${r.department_id}` })
  }

  const tagInfo = getFileTagsMap(db, [ref]).get(ref) ?? { tags: [], needsReview: false }
  return { sourceRef: ref, relations, tags: tagInfo.tags, needsReview: tagInfo.needsReview }
}
