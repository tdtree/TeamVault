import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import {
  canAccessSpace,
  hasFeature,
  PERMISSION_DENIED_ERROR,
  resolveRealInsideRoot,
  type AuthUser,
} from '../auth/permissions.js'
import { resolveBlobPath } from '../perf/stream-blob.js'
import { createZipBuffer, type ZipEntryInput } from '../perf/zip-util.js'
import type { Db } from '../ledger/db.js'
import { getCompanyCert, getRegisteredStaff } from '../ledger/certs-staff.js'
import type { CompanyCertRow, RegisteredStaffRow } from '../ledger/types.js'

export interface PackCertsInput {
  companyCertIds?: number[]
  registeredStaffIds?: number[]
  watermarkText?: string
}

export interface PackCertsResult {
  buffer: Buffer
  filename: string
  fileCount: number
  missingRefs: string[]
}

function forbidden(message: string = PERMISSION_DENIED_ERROR): Error {
  const err = new Error(message) as Error & { status?: number }
  err.status = 403
  return err
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatDateTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function sanitizeFilePart(value: string, fallback: string, maxLen = 80): string {
  const cleaned = String(value ?? '')
    .replace(/[\r\n\0]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
    .trim()
  const sliced = cleaned.slice(0, maxLen).trim()
  return sliced || fallback
}

export function sanitizeWatermarkTag(watermarkText: string): string {
  const cleaned = String(watermarkText ?? '')
    .replace(/[\r\n\0]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^[._]+/, '')
    .replace(/[._]+$/, '')
    .trim()
  return cleaned.slice(0, 24) || 'WATERMARK'
}

function uniqueEntryName(name: string, used: Set<string>): string {
  if (!used.has(name)) {
    used.add(name)
    return name
  }
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  let idx = 2
  for (;;) {
    const candidate = `${base}-${idx}${ext}`
    if (!used.has(candidate)) {
      used.add(candidate)
      return candidate
    }
    idx++
  }
}

function extractRefsFromAttachments(rawJson: string): string[] {
  if (!rawJson) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const refs: string[] = []
  for (const item of parsed) {
    if (typeof item === 'string') {
      const ref = item.trim()
      if (ref) refs.push(ref)
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      const raw = obj.source_ref ?? obj.sourceRef ?? obj.ref ?? obj.path
      if (typeof raw === 'string' && raw.trim()) refs.push(raw.trim())
    }
  }
  return refs
}

async function resolveSourceRef(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  sourceRef: string,
  missingRefs: string[],
): Promise<{ data: Buffer; name: string } | null> {
  const ref = String(sourceRef ?? '').trim()
  if (!ref) return null
  if (ref.startsWith('blob:')) {
    const hash = ref.slice(5).trim()
    let filePath: string
    try {
      filePath = resolveBlobPath(dataDir, hash)
    } catch {
      missingRefs.push(ref)
      return null
    }
    try {
      const data = await readFile(filePath)
      return { data, name: `blob-${hash.slice(0, 8)}.bin` }
    } catch {
      missingRefs.push(ref)
      return null
    }
  }
  if (ref.startsWith('nas:')) {
    const rest = ref.slice(4)
    const sepIdx = rest.indexOf(':')
    if (sepIdx <= 0) throw forbidden('非法 NAS 文件引用')
    const spaceIdRaw = rest.slice(0, sepIdx)
    const relPath = rest.slice(sepIdx + 1)
    if (!/^\d+$/.test(spaceIdRaw)) throw forbidden('非法空间编号')
    const spaceId = Number(spaceIdRaw)
    if (!Number.isInteger(spaceId) || spaceId <= 0) throw forbidden('非法空间编号')
    if (!relPath) throw forbidden('缺少文件相对路径')
    if (!canAccessSpace(db, user, spaceId)) throw forbidden(PERMISSION_DENIED_ERROR)
    const space = db
      .prepare(`SELECT id, host_mount_path FROM mount_spaces WHERE id = ?`)
      .get(spaceId) as { id: number; host_mount_path?: string } | undefined
    if (!space) {
      missingRefs.push(ref)
      return null
    }
    const rootDir = String(space.host_mount_path ?? '').trim()
    if (!rootDir) {
      missingRefs.push(ref)
      return null
    }
    let physicalPath: string
    try {
      physicalPath = resolveRealInsideRoot(rootDir, relPath)
    } catch {
      throw forbidden('路径非法或越权访问')
    }
    try {
      const data = await readFile(physicalPath)
      const name = basename(relPath.replace(/\\/g, '/')) || 'attachment.bin'
      return { data, name }
    } catch {
      missingRefs.push(ref)
      return null
    }
  }
  missingRefs.push(ref)
  return null
}

function normalizeIdList(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: number[] = []
  for (const item of value) {
    const n = Number(item)
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n)
  }
  return out
}

export async function packCertsZip(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  input: PackCertsInput = {},
): Promise<PackCertsResult> {
  const allowed =
    hasFeature(user, 'is_admin') ||
    hasFeature(user, 'can_view_finance') ||
    hasFeature(user, 'can_edit_ledger')
  if (!allowed) throw forbidden(PERMISSION_DENIED_ERROR)

  const watermarkText = String(input.watermarkText ?? '').trim()
  const watermarkTag = watermarkText ? sanitizeWatermarkTag(watermarkText) : ''
  const missingRefs: string[] = []
  const entries: ZipEntryInput[] = []
  const usedNames = new Set<string>()
  const fileManifest: Array<{ name: string; size: number; ref: string }> = []

  const certIds = normalizeIdList(input.companyCertIds)
  const staffIds = normalizeIdList(input.registeredStaffIds)
  const selectAll = certIds === undefined && staffIds === undefined

  const certs: CompanyCertRow[] = []
  const staff: RegisteredStaffRow[] = []
  if (selectAll) {
    certs.push(...(db.prepare(`SELECT * FROM company_certs ORDER BY id ASC`).all() as CompanyCertRow[]))
    staff.push(
      ...(db.prepare(`SELECT * FROM registered_staff ORDER BY id ASC`).all() as RegisteredStaffRow[]),
    )
  } else {
    for (const id of certIds ?? []) {
      const row = getCompanyCert(db, id)
      if (row) certs.push(row)
      else missingRefs.push(`company_cert:${id}`)
    }
    for (const id of staffIds ?? []) {
      const row = getRegisteredStaff(db, id)
      if (row) staff.push(row)
      else missingRefs.push(`registered_staff:${id}`)
    }
  }

  const addAttachment = async (
    folder: 'company-certs' | 'registered-staff',
    label: string,
    ref: string,
  ): Promise<void> => {
    const resolved = await resolveSourceRef(db, dataDir, user, ref, missingRefs)
    if (!resolved) return
    const baseName = sanitizeFilePart(resolved.name, `${sanitizeFilePart(label, 'file', 40)}.bin`)
    const tagged = watermarkTag ? `${watermarkTag}_${baseName}` : baseName
    const entryName = uniqueEntryName(`${folder}/${tagged}`, usedNames)
    entries.push({ name: entryName, data: resolved.data, method: 'deflate' })
    fileManifest.push({ name: entryName, size: resolved.data.length, ref })
  }

  for (const cert of certs) {
    const label = cert.cert_no || cert.cert_name || `cert-${cert.id}`
    const refs = cert.source_ref ? [cert.source_ref.trim()].filter(Boolean) : []
    for (const ref of refs) await addAttachment('company-certs', label, ref)
  }
  for (const person of staff) {
    const label = person.person_name || `staff-${person.id}`
    for (const ref of extractRefsFromAttachments(person.attachments_json)) {
      await addAttachment('registered-staff', label, ref)
    }
  }

  const now = new Date()
  const manifestLines: string[] = []
  manifestLines.push('TeamVault 证照打包清单')
  manifestLines.push(`打包时间：${formatDateTime(now)}`)
  manifestLines.push(`操作人：${String(user?.username ?? '')}`)
  manifestLines.push(`水印文字：${watermarkText || '（未设置）'}`)
  manifestLines.push('说明：本压缩包用于投标/资质出示，请按水印文字限定用途使用，请勿外传。')
  manifestLines.push('')
  manifestLines.push(`一、企业证照（${certs.length}）`)
  if (certs.length === 0) manifestLines.push('- （无）')
  for (const cert of certs) {
    manifestLines.push(
      `- #${cert.id} ${cert.cert_name}｜类别 ${cert.cert_category}｜证号 ${cert.cert_no || '无'}｜主体 ${cert.holder_entity || '无'}｜到期 ${cert.expire_date || '长期'}｜状态 ${cert.status}｜附件 ${cert.source_ref || '无'}`,
    )
  }
  manifestLines.push('')
  manifestLines.push(`二、注册人员（${staff.length}）`)
  if (staff.length === 0) manifestLines.push('- （无）')
  for (const person of staff) {
    const refs = extractRefsFromAttachments(person.attachments_json)
    manifestLines.push(
      `- #${person.id} ${person.person_name}｜专业 ${person.specialty || '无'}｜证书号 ${person.cert_no || '无'}｜聘用单位 ${person.reg_unit || '无'}｜合同到期 ${person.contract_end || '无'}｜继续教育到期 ${person.continuing_edu_due || '无'}｜状态 ${person.status}｜附件 ${refs.length > 0 ? refs.join(', ') : '无'}`,
    )
  }
  manifestLines.push('')
  manifestLines.push(`三、附件文件清单（${fileManifest.length}）`)
  if (fileManifest.length === 0) manifestLines.push('- （无）')
  for (const f of fileManifest) {
    manifestLines.push(`- ${f.name}（${f.size} 字节，来源 ${f.ref}）`)
  }
  manifestLines.push('')
  manifestLines.push(`四、缺失或无法解析的引用（${missingRefs.length}）`)
  if (missingRefs.length === 0) manifestLines.push('- （无）')
  for (const ref of missingRefs) manifestLines.push(`- ${ref}`)

  const manifestName = 'README-水印与清单.txt'
  entries.unshift({
    name: manifestName,
    data: Buffer.from(manifestLines.join('\n'), 'utf8'),
    method: 'deflate',
  })

  const buffer = createZipBuffer(entries)
  const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
  const filename = `certs-pack-${stamp}.zip`
  return {
    buffer,
    filename,
    fileCount: fileManifest.length,
    missingRefs,
  }
}
