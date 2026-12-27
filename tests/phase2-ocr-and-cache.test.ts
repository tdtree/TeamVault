import { mkdtempSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  createOcrProvider,
  isOcrDeferredError,
  OcrDeferredError,
  parseRapidOcrResponse,
} from '../src/ingest-fs/ocr-provider.js'
import { parseBufferToMarkdown, parseFileToMarkdown } from '../src/ingest-fs/parser.js'
import { scanSpace } from '../src/ingest-fs/scanner.js'
import { hydrateChunkEmbeddingsFromDb } from '../src/kb/vec-prewarm.js'
import { insertDocumentWithChunks, getDocument } from '../src/kb/db.js'
import { openDatabase } from '../src/ledger/db.js'
import { sha256Buffer } from '../src/perf/stream-blob.js'

const CREATED_FILES: string[] = []
const CREATED_DIRS: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  CREATED_DIRS.push(dir)
  return dir
}

function trackFile(path: string, content: string | Buffer): string {
  writeFileSync(path, content)
  const past = new Date(Date.now() - 60_000)
  try {
    utimesSync(path, past, past)
  } catch {
    /* ignore */
  }
  CREATED_FILES.push(path)
  return path
}

function cleanup(): void {
  while (CREATED_FILES.length > 0) {
    try {
      unlinkSync(CREATED_FILES.pop()!)
    } catch {
      /* ignore */
    }
  }
  while (CREATED_DIRS.length > 0) {
    try {
      rmdirSync(CREATED_DIRS.pop()!)
    } catch {
      /* ignore */
    }
  }
}

// 构造合法最小 PDF：pageContents 中传 string 为电子文本页，传 null 为扫描/空白页
function buildSyntheticPdf(pageContents: Array<string | null>): Buffer {
  const objects: string[] = []
  const addObj = (body: string): number => {
    objects.push(body)
    return objects.length
  }

  const catalogId = addObj('')
  const pagesId = addObj('')
  const fontId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const pageIds: number[] = []

  for (const content of pageContents) {
    if (content === null) {
      const pageId = addObj(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << >> >>`,
      )
      pageIds.push(pageId)
    } else {
      const escaped = content.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
      const stream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`
      const streamId = addObj(
        `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
      )
      const pageId = addObj(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${streamId} 0 R >>`,
      )
      pageIds.push(pageId)
    }
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`

  let pdf = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(pdf, 'latin1'))
    pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`
  }
  const xrefPos = Buffer.byteLength(pdf, 'latin1')
  pdf += `xref\n0 ${objects.length + 1}\n`
  pdf += '0000000000 65535 f \n'
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

describe('Phase 2 · OcrProvider（RapidOCR / hybrid / 熔断）', () => {
  it('parseRapidOcrResponse 兼容字典 / 数组 / data 三种响应并计算平均置信度', () => {
    const dict = parseRapidOcrResponse({
      '0': { rec_txt: '甲方：测试公司', score: 0.9 },
      '1': { rec_txt: '金额：50000元', score: 0.8 },
    })
    expect(dict.text).toBe('甲方：测试公司\n金额：50000元')
    expect(dict.avgConfidence).toBeCloseTo(0.85, 5)
    expect(dict.lineCount).toBe(2)

    const arr = parseRapidOcrResponse([
      { text: '第一行', confidence: 0.95 },
      { txt: '第二行', score: 0.75 },
    ])
    expect(arr.text).toBe('第一行\n第二行')
    expect(arr.avgConfidence).toBeCloseTo(0.85, 5)

    const nested = parseRapidOcrResponse({
      data: [[[[0, 0]], '发票号码 123456', 0.6]],
    })
    expect(nested.text).toBe('发票号码 123456')
    expect(nested.avgConfidence).toBeCloseTo(0.6, 5)
  })

  it('rapidocr 模式发送 image_file multipart；端点不可达重试一次并抛 OcrDeferredError', async () => {
    let seenUrl = ''
    let seenHasImageFile = false
    const mockOk: typeof fetch = async (url, init) => {
      seenUrl = String(url)
      const body = init?.body as FormData
      seenHasImageFile = body instanceof FormData && body.has('image_file')
      return new Response(JSON.stringify({ '0': { rec_txt: '识别文本', score: 0.92 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    const okProvider = createOcrProvider({
      config: { mode: 'rapidocr', endpoint: 'http://pc.local:9003/ocr', timeoutMs: 5000, concurrency: 2 },
      fetchImpl: mockOk,
    })
    const res = await okProvider.recognize({
      imageBuffer: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      prompt: 'ocr',
    })
    expect(seenUrl).toBe('http://pc.local:9003/ocr')
    expect(seenHasImageFile).toBe(true)
    expect(res.source).toBe('rapidocr')
    expect(res.text).toBe('识别文本')

    let attempts = 0
    const mockDown: typeof fetch = async () => {
      attempts++
      const err: any = new Error('connect ECONNREFUSED')
      err.code = 'ECONNREFUSED'
      throw err
    }
    const downProvider = createOcrProvider({
      config: { mode: 'rapidocr', endpoint: 'http://pc.local:9003/ocr', timeoutMs: 2000, concurrency: 1 },
      fetchImpl: mockDown,
    })
    await expect(
      downProvider.recognize({ imageBuffer: Buffer.from([1, 2, 3]), mimeType: 'image/png', prompt: 'ocr' }),
    ).rejects.toSatisfy((e: unknown) => isOcrDeferredError(e))
    expect(attempts).toBe(2)
  })

  it('hybrid 模式：高置信度不调 Vision，低置信度自动回退 Vision；端点离线抛 OcrDeferredError 不烧云端 Token', async () => {
    const vision = vi.fn(async () => '云端视觉识别结果')

    const highConf = createOcrProvider({
      config: { mode: 'hybrid', endpoint: 'http://rapidocr:9003/ocr', fallbackMinConfidence: 0.75 },
      visionFallback: vision,
      fetchImpl: async () =>
        new Response(JSON.stringify({ '0': { rec_txt: '清晰文字', score: 0.96 } }), { status: 200 }),
    })
    const r1 = await highConf.recognize({ imageBuffer: Buffer.from([1]), mimeType: 'image/png', prompt: 'p' })
    expect(r1.source).toBe('rapidocr')
    expect(vision).not.toHaveBeenCalled()

    const lowConf = createOcrProvider({
      config: { mode: 'hybrid', endpoint: 'http://rapidocr:9003/ocr', fallbackMinConfidence: 0.75 },
      visionFallback: vision,
      fetchImpl: async () =>
        new Response(JSON.stringify({ '0': { rec_txt: '模糊', score: 0.4 } }), { status: 200 }),
    })
    const r2 = await lowConf.recognize({ imageBuffer: Buffer.from([1]), mimeType: 'image/png', prompt: 'p' })
    expect(r2.source).toBe('vision_api')
    expect(r2.text).toBe('云端视觉识别结果')
    expect(vision).toHaveBeenCalledTimes(1)

    const offline = createOcrProvider({
      config: { mode: 'hybrid', endpoint: 'http://rapidocr:9003/ocr', fallbackMinConfidence: 0.75 },
      visionFallback: vision,
      fetchImpl: async () => new Response('down', { status: 503 }),
    })
    await expect(
      offline.recognize({ imageBuffer: Buffer.from([1]), mimeType: 'image/png', prompt: 'p' }),
    ).rejects.toSatisfy((e: unknown) => isOcrDeferredError(e))
    // 端点离线时不应再回退云端烧 Token
    expect(vision).toHaveBeenCalledTimes(1)
  })
})

describe('Phase 2 · pdf-inspector 逐页选择性 OCR 与 ocr_deferred 不计毒丸', () => {
  it('Mixed PDF：第 1 页电子文本直抽，仅第 2 页缺字扫描页发起 1 次 OCR 请求', async () => {
    const pdfBuf = buildSyntheticPdf([
      'This is a complete electronic contract page with standard clauses and payment terms.',
      null,
    ])
    const renderedPages: number[] = []
    const ocrRecognize = vi.fn(async () => ({
      text: '第二页公章扫描：甲方已签字盖章',
      avgConfidence: 0.91,
      source: 'rapidocr' as const,
      lineCount: 1,
    }))
    const res = await parseBufferToMarkdown(pdfBuf, {
      fileExt: 'pdf',
      relPath: 'mixed-contract.pdf',
      allowCloudOcr: true,
      ocrProvider: { mode: 'rapidocr', endpoint: 'http://mock:9003/ocr', recognize: ocrRecognize },
      renderPdfPage: async (_filePath, pageNo) => {
        renderedPages.push(pageNo)
        return Buffer.from([0x89, 0x50, 0x4e, 0x47])
      },
    })
    expect(res.status).toBe('indexed')
    expect(renderedPages).toEqual([2])
    expect(ocrRecognize).toHaveBeenCalledTimes(1)
    expect(res.markdown).toContain('electronic contract page')
    expect(res.markdown).toContain('第二页公章扫描：甲方已签字盖章')
  })

  it('OCR_ENDPOINT 不可达时 scanner 标 parse_status=ocr_deferred 且不写入 skipped_poison', async () => {
    const dir = makeTempDir('tv-p2-defer-')
    const pdfBuf = buildSyntheticPdf([null])
    trackFile(join(dir, 'scan-only.pdf'), pdfBuf)

    const db = openDatabase(':memory:')
    try {
      const now = Date.now()
      const info = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
           VALUES ('fin', '财务扫描', ?, '', 'kb_only', '', 1, 1, 0, ?, 'full_rag', 1, 1)`,
        )
        .run(dir, now)
      const spaceId = Number(info.lastInsertRowid)
      const res = await scanSpace(db, spaceId, {
        nowMs: now,
        parserOptions: {
          ocrProvider: {
            mode: 'rapidocr',
            endpoint: 'http://offline:9003/ocr',
            recognize: async () => {
              throw new OcrDeferredError('RapidOCR 服务暂不可达')
            },
          },
          renderPdfPage: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        },
      })
      expect(res.errors).toBe(0)
      const row = db
        .prepare(`SELECT status, parse_status, error_msg FROM indexed_files WHERE space_id=? AND rel_path='scan-only.pdf'`)
        .get(spaceId) as any
      expect(row.status).toBe('ocr_capped')
      expect(row.parse_status).toBe('ocr_deferred')
      expect(String(row.error_msg)).toContain('暂不可达')
      const poison = db
        .prepare(`SELECT COUNT(*) AS c FROM ingest_jobs WHERE space_id=? AND status='skipped_poison'`)
        .get(spaceId) as any
      expect(poison.c).toBe(0)
    } finally {
      db.close()
      cleanup()
    }
  })
})

describe('Phase 2 · parse_cache 向量防丢失与复用', () => {
  it('chunkMemo 淘汰后优先从 kb_chunks 按 content_hash 复用向量（0 重算、不覆盖为空向量）', async () => {
    const db = openDatabase(':memory:')
    const dir = makeTempDir('tv-p2-cache-')
    const content = '# 报销制度\n差旅费按实报销。'
    const filePath = trackFile(join(dir, 'reimburse.md'), content)
    const contentHash = sha256Buffer(Buffer.from(content, 'utf8'))

    try {
      const now = Date.now()
      const sp = db
        .prepare(
          `INSERT INTO mount_spaces (code, name, host_mount_path, lan_path_prefix, ingest_mode, inbox_hints, allow_cloud_ocr, enabled, last_scan_at, created_at, index_mode, auto_promote_by_tag, allow_image_ocr)
           VALUES ('kb', '制度', ?, '', 'kb_only', '', 1, 1, 0, ?, 'full_rag', 1, 0)`,
        )
        .run(dir, now)
      const spaceId = Number(sp.lastInsertRowid)
      const vecBlob = new Uint8Array(new Float32Array([0.5, 0.5, 0.5, 0.5]).buffer)
      const docId = insertDocumentWithChunks(
        db,
        {
          space_id: spaceId,
          title: 'reimburse',
          source_path: 'reimburse.md',
          content_md: content,
          content_hash: contentHash,
          chunks: [
            {
              chunk_index: 0,
              heading_path: 'reimburse',
              page_hint: '',
              content: '差旅费按实报销。',
              context_text: '[reimburse.md | ] reimburse\n差旅费按实报销。',
              segmented_text: '差旅费',
              embedding: vecBlob,
              embed_dim: 4,
            },
          ],
        },
        now,
      )
      // 模拟重启或 chunkMemo 淘汰：parse_cache 仅存 embedding=null 文本副本
      const persisted = JSON.stringify([
        {
          chunk_index: 0,
          heading_path: 'reimburse',
          page_hint: '',
          content: '差旅费按实报销。',
          context_text: '[reimburse.md | ] reimburse\n差旅费按实报销。',
          embedding: null,
          embed_dim: 4,
        },
      ])
      db.prepare(
        `INSERT OR REPLACE INTO parse_cache (content_hash, parsed_md, ocr_pages, chunks_json, embed_model, updated_at)
         VALUES (?, ?, 0, ?, 'm-v2', ?)`,
      ).run(contentHash, content, persisted, now)

      const embedSpy = vi.fn(async () => {
        throw new Error('kb_chunks 已有向量时不应重复调用 embed')
      })
      const parsed = await parseFileToMarkdown(filePath, {
        db,
        relPath: 'reimburse.md',
        embedModel: 'm-v2',
        embed: embedSpy,
      })
      expect(parsed.fromCache).toBe(true)
      expect(embedSpy).not.toHaveBeenCalled()
      expect(parsed.chunks[0].embedding).toBeTruthy()
      expect(parsed.chunks[0].embed_dim).toBe(4)

      // 确认 hydrateChunkEmbeddingsFromDb 亦可按 docId 复用
      const check = hydrateChunkEmbeddingsFromDb(
        db,
        'nonexistent-hash',
        [{ chunk_index: 0, content: '差旅费按实报销。', embedding: null, embed_dim: 0 }],
        docId,
      )
      expect(check.hydrated).toBe(1)
      expect(check.missingIndexes).toEqual([])
      expect(getDocument(db, docId, { includeEmbedding: true })?.chunks[0].embed_dim).toBe(4)
    } finally {
      db.close()
      cleanup()
    }
  })
})
