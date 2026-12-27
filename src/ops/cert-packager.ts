import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { open, readFile, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import yazl from 'yazl'
import {
  canAccessSpace,
  hasFeature,
  PERMISSION_DENIED_ERROR,
  resolveRealInsideRoot,
  type AuthUser,
} from '../auth/permissions.js'
import { resolveBlobPath } from '../perf/stream-blob.js'
import { assertSafeArchiveEntryPath } from '../auth/permissions.js'
import { canAccessDepartment } from '../departments/service.js'
import type { Db } from '../ledger/db.js'
import { getCompanyCert, getRegisteredStaff } from '../ledger/certs-staff.js'
import type { CompanyCertRow, RegisteredStaffRow } from '../ledger/types.js'

export interface PackCertsInput {
  companyCertIds?: number[]
  registeredStaffIds?: number[]
  watermarkText?: string
  includeHistorical?: boolean
}

export interface PackCertsFileResult {
  tmpPath: string
  size: number
  filename: string
  fileCount: number
  missingRefs: string[]
  cleanup: () => Promise<void>
}

export interface PackCertsResult {
  buffer: Buffer
  filename: string
  fileCount: number
  missingRefs: string[]
}

export const MAX_CERT_PACK_TOTAL_BYTES = 64 * 1024 * 1024
export const MAX_SVG_WATERMARK_IMAGE_BYTES = 2 * 1024 * 1024

function httpErr(status: number, message: string): Error & { status: number } {
  const err = new Error(message) as Error & { status: number }
  err.status = status
  return err
}

function forbidden(message: string = PERMISSION_DENIED_ERROR): Error {
  return httpErr(403, message)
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

async function readHead(filePath: string, maxLen = 24): Promise<Buffer> {
  const fh = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(maxLen)
    const { bytesRead } = await fh.read(buf, 0, maxLen, 0)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close()
  }
}

function sniffImageExt(head: Buffer): 'png' | 'jpg' | 'webp' | null {
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
    return 'png'
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpg'
  if (
    head.length >= 12 &&
    head.toString('ascii', 0, 4) === 'RIFF' &&
    head.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp'
  }
  return null
}

const WATERMARK_IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
}

function imageExtForAttachment(name: string, head: Buffer): string | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(name)
  const ext = m ? m[1].toLowerCase() : ''
  if (WATERMARK_IMAGE_MIME[ext]) return ext
  return sniffImageExt(head)
}

interface ResolvedAttachment {
  physicalPath: string
  size: number
  name: string
  head: Buffer
}

async function resolveSourceRefPath(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  sourceRef: string,
  missingRefs: string[],
): Promise<ResolvedAttachment | null> {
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
    let size = 0
    let head: Buffer
    try {
      const st = await stat(filePath)
      if (!st.isFile()) {
        missingRefs.push(ref)
        return null
      }
      size = st.size
      head = await readHead(filePath, 24)
    } catch {
      missingRefs.push(ref)
      return null
    }
    const blobMeta = db
      .prepare(`SELECT original_name, file_ext, space_id, department_id FROM file_blobs WHERE hash = ?`)
      .get(hash.toLowerCase()) as
      | { original_name?: string; file_ext?: string; space_id?: number | null; department_id?: number | null }
      | undefined
    const isAdm = Number(user?.is_admin) === 1
    if (!isAdm && blobMeta) {
      const sid = Number(blobMeta.space_id ?? 0)
      const did = Number(blobMeta.department_id ?? 0)
      if (Number.isInteger(sid) && sid > 0 && !canAccessSpace(db, user, sid)) {
        throw forbidden('无权打包该空间下的文件')
      }
      if (Number.isInteger(did) && did > 0 && !canAccessDepartment(db, user, did)) {
        throw forbidden('无权打包该部门下的文件')
      }
    }
    const orig = blobMeta?.original_name
      ? basename(String(blobMeta.original_name).replace(/\\/g, '/'))
      : ''
    let ext = orig && /\.[A-Za-z0-9]+$/.test(orig) ? orig.slice(orig.lastIndexOf('.')) : ''
    if (!ext && blobMeta?.file_ext) {
      const raw = String(blobMeta.file_ext).trim()
      ext = raw ? (raw.startsWith('.') ? raw : `.${raw}`) : ''
    }
    if (!ext) {
      const sniffed = sniffImageExt(head)
      if (sniffed) ext = `.${sniffed}`
    }
    const name = orig || `blob-${hash.slice(0, 8)}${ext || '.bin'}`
    return { physicalPath: filePath, size, name, head }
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
      const st = await stat(physicalPath)
      if (!st.isFile()) {
        missingRefs.push(ref)
        return null
      }
      const head = await readHead(physicalPath, 24)
      const name = basename(relPath.replace(/\\/g, '/')) || 'attachment.bin'
      return { physicalPath, size: st.size, name, head }
    } catch {
      missingRefs.push(ref)
      return null
    }
  }
  missingRefs.push(ref)
  return null
}

function xmlEscape(text: string): string {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

// 仅输出单一 href 属性（移除冗余 xlink:href，降低 SVG 水印内存与包体积翻倍）
function buildWatermarkedSvg(data: Buffer, ext: string, watermarkText: string): Buffer {
  let width = 800
  let height = 1130
  if (ext === 'png' && data.length >= 24) {
    const w = data.readUInt32BE(16)
    const h = data.readUInt32BE(20)
    if (w > 0 && h > 0 && w <= 20000 && h <= 20000) {
      width = w
      height = h
    }
  }
  const mime = WATERMARK_IMAGE_MIME[ext] ?? 'image/png'
  const b64 = data.toString('base64')
  const text = xmlEscape(watermarkText)
  const fontSize = Math.max(18, Math.round(Math.min(width, height) / 26))
  const tileW = Math.max(240, Math.round(width / 2))
  const tileH = Math.max(150, Math.round(height / 4))
  const svg =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">\n` +
    `<defs><pattern id="tv-watermark" width="${tileW}" height="${tileH}" patternUnits="userSpaceOnUse" patternTransform="rotate(-28)">` +
    `<text x="0" y="${Math.round(tileH * 0.62)}" font-size="${fontSize}" font-family="Microsoft YaHei, SimHei, Noto Sans CJK SC, sans-serif" font-weight="bold" fill="#c0392b" fill-opacity="0.18">${text}</text>` +
    `</pattern></defs>\n` +
    `<image href="data:${mime};base64,${b64}" x="0" y="0" width="${width}" height="${height}" preserveAspectRatio="xMidYMid meet"/>\n` +
    `<rect x="0" y="0" width="${width}" height="${height}" fill="url(#tv-watermark)"/>\n` +
    `</svg>\n`
  return Buffer.from(svg, 'utf8')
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

// 流式打包证照 ZIP 到 /tmp/teamvault（基于 yazl），严控总包上限 64MB 与 SVG 水印单图上限 2MB
export async function packCertsZipToFile(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  input: PackCertsInput = {},
): Promise<PackCertsFileResult> {
  const allowed =
    hasFeature(user, 'is_admin') ||
    hasFeature(user, 'can_view_finance') ||
    hasFeature(user, 'can_edit_ledger')
  if (!allowed) throw forbidden(PERMISSION_DENIED_ERROR)

  const watermarkText = String(input.watermarkText ?? '').trim()
  const watermarkTag = watermarkText ? sanitizeWatermarkTag(watermarkText) : ''
  const missingRefs: string[] = []
  const usedNames = new Set<string>()
  const fileManifest: Array<{ name: string; size: number; ref: string }> = []
  const svgManifest: Array<{ name: string; size: number; source: string }> = []
  const skippedSvgNotes: string[] = []

  const certIds = normalizeIdList(input.companyCertIds)
  const staffIds = normalizeIdList(input.registeredStaffIds)
  const selectAll = certIds === undefined && staffIds === undefined

  const certs: CompanyCertRow[] = []
  const staff: RegisteredStaffRow[] = []
  const includeHistorical = input.includeHistorical === true
  if (selectAll) {
    certs.push(
      ...(db
        .prepare(
          includeHistorical
            ? `SELECT * FROM company_certs ORDER BY id ASC LIMIT 500`
            : `SELECT * FROM company_certs WHERE is_latest = 1 ORDER BY id ASC LIMIT 500`,
        )
        .all() as CompanyCertRow[]),
    )
    staff.push(
      ...(db
        .prepare(
          includeHistorical
            ? `SELECT * FROM registered_staff ORDER BY id ASC LIMIT 500`
            : `SELECT * FROM registered_staff WHERE is_latest = 1 ORDER BY id ASC LIMIT 500`,
        )
        .all() as RegisteredStaffRow[]),
    )
  } else {
    for (const id of certIds ?? []) {
      const row = getCompanyCert(db, id)
      if (!row) missingRefs.push(`company_cert:${id}`)
      else if (includeHistorical || Number(row.is_latest ?? 1) === 1) certs.push(row)
    }
    for (const id of staffIds ?? []) {
      const row = getRegisteredStaff(db, id)
      if (!row) missingRefs.push(`registered_staff:${id}`)
      else if (includeHistorical || Number(row.is_latest ?? 1) === 1) staff.push(row)
    }
  }

  // 预检全部附件路径与 64MB 总量上限，超限/越权时不创建临时文件
  const resolvedItems: Array<{
    folder: 'company-certs' | 'registered-staff'
    label: string
    ref: string
    resolved: ResolvedAttachment
  }> = []
  let totalBytes = 0
  const checkTotalBudget = (addBytes: number): void => {
    totalBytes += addBytes
    if (totalBytes > MAX_CERT_PACK_TOTAL_BYTES) {
      throw httpErr(413, '证照包总大小超过 64MB 上限，请分批勾选打包')
    }
  }
  const collectRef = async (
    folder: 'company-certs' | 'registered-staff',
    label: string,
    ref: string,
  ): Promise<void> => {
    const resolved = await resolveSourceRefPath(db, dataDir, user, ref, missingRefs)
    if (!resolved) return
    checkTotalBudget(resolved.size)
    resolvedItems.push({ folder, label, ref, resolved })
  }
  for (const cert of certs) {
    const label = cert.cert_no || cert.cert_name || `cert-${cert.id}`
    const refs = cert.source_ref ? [cert.source_ref.trim()].filter(Boolean) : []
    for (const ref of refs) await collectRef('company-certs', label, ref)
  }
  for (const person of staff) {
    const label = person.person_name || `staff-${person.id}`
    for (const ref of extractRefsFromAttachments(person.attachments_json)) {
      await collectRef('registered-staff', label, ref)
    }
  }

  const tmpRoot = join(tmpdir(), 'teamvault')
  mkdirSync(tmpRoot, { recursive: true })
  const tmpPath = join(tmpRoot, `tv-certs-${process.pid}-${randomUUID()}.zip`)
  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    await unlink(tmpPath).catch(() => {})
  }

  const zipfile = new yazl.ZipFile()
  const ws = createWriteStream(tmpPath)
  // 监听 yazl 异步读取/压包错误，防止未捕获 'error' 事件崩溃进程
  zipfile.on('error', (err: Error) => {
    zipfile.outputStream.destroy(err)
  })
  const pipePromise = pipeline(zipfile.outputStream, ws)
  // 提前吞掉未 await 时的 unhandledRejection，由末尾 await pipePromise 统一抛出
  pipePromise.catch(() => {})

  try {
    for (const { folder, label, ref, resolved } of resolvedItems) {
      const baseName = sanitizeFilePart(resolved.name, `${sanitizeFilePart(label, 'file', 40)}.bin`)
      const tagged = watermarkTag ? `${watermarkTag}_${baseName}` : baseName
      const entryName = assertSafeArchiveEntryPath(uniqueEntryName(`${folder}/${tagged}`, usedNames))
      zipfile.addFile(resolved.physicalPath, entryName, { compress: true, compressionLevel: 6 })
      fileManifest.push({ name: entryName, size: resolved.size, ref })

      if (watermarkText) {
        const ext = imageExtForAttachment(tagged, resolved.head)
        if (ext) {
          if (resolved.size > MAX_SVG_WATERMARK_IMAGE_BYTES) {
            skippedSvgNotes.push(`${entryName}（原图超过 2MB，已跳过 SVG 水印包装）`)
          } else {
            const imgData = await readFile(resolved.physicalPath)
            const svgData = buildWatermarkedSvg(imgData, ext, watermarkText)
            const stem = tagged.replace(/\.[^.]+$/, '')
            const svgName = assertSafeArchiveEntryPath(uniqueEntryName(`已盖章水印/${stem}.svg`, usedNames))
            zipfile.addBuffer(svgData, svgName, { compress: true, compressionLevel: 6 })
            svgManifest.push({ name: svgName, size: svgData.length, source: entryName })
          }
        }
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
    if (svgManifest.length > 0 || skippedSvgNotes.length > 0) {
      manifestLines.push('')
      manifestLines.push(`五、水印预览 SVG 文件（${svgManifest.length}）`)
      for (const f of svgManifest) {
        manifestLines.push(`- ${f.name}（${f.size} 字节，来源 ${f.source}，可直接用浏览器打开打印 PDF）`)
      }
      for (const note of skippedSvgNotes) {
        manifestLines.push(`- 跳过：${note}`)
      }
    }

    zipfile.addBuffer(Buffer.from(manifestLines.join('\n'), 'utf8'), 'README-水印与清单.txt', {
      compress: true,
      compressionLevel: 6,
    })
    zipfile.end()
    await pipePromise

    const st = await stat(tmpPath)
    const stamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`
    const filename = `certs-pack-${stamp}.zip`
    return {
      tmpPath,
      size: st.size,
      filename,
      fileCount: fileManifest.length,
      missingRefs,
      cleanup,
    }
  } catch (err) {
    const waitWsClose = new Promise<void>((resolve) => {
      if (ws.closed || ws.destroyed && !ws.writable) {
        resolve()
        return
      }
      ws.once('close', () => resolve())
      try {
        ws.destroy()
      } catch {
        resolve()
      }
    })
    await Promise.allSettled([pipePromise, waitWsClose])
    await cleanup()
    throw err
  }
}

// 向后兼容的内存包装（建议 HTTP 路由一律调用 packCertsZipToFile 流式响应）
export async function packCertsZip(
  db: Db,
  dataDir: string,
  user: AuthUser | null | undefined,
  input: PackCertsInput = {},
): Promise<PackCertsResult> {
  const packed = await packCertsZipToFile(db, dataDir, user, input)
  try {
    const buffer = await readFile(packed.tmpPath)
    return {
      buffer,
      filename: packed.filename,
      fileCount: packed.fileCount,
      missingRefs: packed.missingRefs,
    }
  } finally {
    await packed.cleanup()
  }
}
