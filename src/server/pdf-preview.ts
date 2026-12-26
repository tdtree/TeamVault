// PDF 稳定图片翻页渲染（复用容器内已安装的 pdftoppm / pdfinfo，临时文件用完即删）
import { execFile } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MAX_PDF_PAGE_CACHE = 40
const MAX_PDF_CACHE_BYTES = 16 * 1024 * 1024
const MAX_SINGLE_PNG_CACHE_BYTES = 2 * 1024 * 1024
const pageCache = new Map<string, Buffer>()
let pageCacheBytes = 0

function evictPdfCacheFor(addBytes: number): void {
  while (
    (pageCache.size >= MAX_PDF_PAGE_CACHE || pageCacheBytes + addBytes > MAX_PDF_CACHE_BYTES) &&
    pageCache.size > 0
  ) {
    const oldest = pageCache.keys().next().value as string | undefined
    if (!oldest) break
    const oldBuf = pageCache.get(oldest)
    pageCache.delete(oldest)
    if (oldBuf) pageCacheBytes = Math.max(0, pageCacheBytes - oldBuf.length)
  }
}

function ensureTempRoot(): string {
  const dir = join(tmpdir(), 'teamvault')
  mkdirSync(dir, { recursive: true })
  return dir
}

function safeUnlink(p: string): void {
  try {
    unlinkSync(p)
  } catch {
    /* ignore */
  }
}

export async function getPdfPageInfo(filePath: string): Promise<{ pageCount: number; available: boolean }> {
  try {
    const { stdout } = await execFileAsync('pdfinfo', [filePath], { timeout: 10_000 })
    const m = /^Pages:\s*(\d+)/m.exec(String(stdout ?? ''))
    if (m) return { pageCount: Math.max(1, Math.min(500, Number(m[1]))), available: true }
  } catch {
    return { pageCount: 1, available: false }
  }
  return { pageCount: 1, available: true }
}

export async function getPdfPageCount(filePath: string): Promise<number> {
  const info = await getPdfPageInfo(filePath)
  return info.pageCount
}

export async function renderPdfPagePng(
  filePath: string,
  page: number,
  cacheKey: string,
): Promise<Buffer> {
  const safePage = Math.max(1, Math.min(500, Math.floor(Number(page) || 1)))
  const key = `${cacheKey}:p${safePage}`
  const hit = pageCache.get(key)
  if (hit) {
    // 命中刷新 LRU 顺序
    pageCache.delete(key)
    pageCache.set(key, hit)
    return hit
  }

  const root = ensureTempRoot()
  const prefix = `tv-pdf-${randomUUID()}`
  const outPrefix = join(root, prefix)
  try {
    await execFileAsync(
      'pdftoppm',
      ['-png', '-r', '140', '-f', String(safePage), '-l', String(safePage), '-singlefile', filePath, outPrefix],
      { timeout: 25_000 },
    )
    const pngPath = `${outPrefix}.png`
    const buf = readFileSync(pngPath)
    safeUnlink(pngPath)
    if (buf.length <= MAX_SINGLE_PNG_CACHE_BYTES) {
      evictPdfCacheFor(buf.length)
      pageCache.set(key, buf)
      pageCacheBytes += buf.length
    }
    return buf
  } catch (err: any) {
    // 清理可能残留的同前缀临时文件（逐个 unlink，不用递归删除）
    try {
      for (const name of readdirSync(root)) {
        if (name.startsWith(prefix)) safeUnlink(join(root, name))
      }
    } catch {
      /* ignore */
    }
    throw new Error(`PDF 渲染失败：${String(err?.message ?? err)}`)
  }
}
