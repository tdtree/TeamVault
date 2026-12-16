import type { IncomingMessage } from 'node:http'

// 流式 multipart/form-data 解析：边读边按 boundary 切分，超限立即中止（不整包缓冲超大请求）
export interface MultipartFile {
  field: string
  filename: string
  mimeType: string
  buffer: Buffer
}

export interface MultipartResult {
  fields: Record<string, string>
  files: MultipartFile[]
}

export interface ParseMultipartOptions {
  maxFileBytes?: number
  maxTotalBytes?: number
  maxFieldBytes?: number
}

export class MultipartError extends Error {
  status: number
  code: string
  constructor(message: string, status = 400, code = 'MULTIPART_ERROR') {
    super(message)
    this.name = 'MultipartError'
    this.status = status
    this.code = code
  }
}

const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024
const DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_FIELD_BYTES = 1024 * 1024
const CRLF = Buffer.from('\r\n')

function getBoundary(contentType: string | undefined): string {
  if (!contentType || typeof contentType !== 'string') {
    throw new MultipartError('缺少 multipart/form-data 请求头', 400)
  }
  if (!/multipart\/form-data/i.test(contentType)) {
    throw new MultipartError('请求类型不是 multipart/form-data', 400)
  }
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim()
  if (!boundary) throw new MultipartError('缺少 multipart boundary', 400)
  return boundary
}

function parseContentDisposition(value: string): { name: string; filename?: string } {
  const nameMatch = /(?:^|;)\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(value)
  const name = (nameMatch?.[1] ?? nameMatch?.[2] ?? '').trim()

  let filename: string | undefined
  const starMatch = /(?:^|;)\s*filename\*\s*=\s*([^;\s]+)/i.exec(value)
  if (starMatch?.[1]) {
    const raw = starMatch[1].trim().replace(/^"|"$/g, '')
    const m = /^[^']*'[^']*'(.*)$/.exec(raw)
    try {
      filename = decodeURIComponent(m ? m[1] : raw)
    } catch {
      filename = m ? m[1] : raw
    }
  }
  if (filename === undefined) {
    const normal = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;\s]+))/i.exec(value)
    if (normal) {
      const raw = normal[1] !== undefined ? normal[1].replace(/\\(.)/g, '$1') : (normal[2] ?? '')
      filename = raw
    }
  }
  return { name, filename }
}

interface PartState {
  field: string
  filename?: string
  mimeType: string
  chunks: Buffer[]
  size: number
}

export async function parseMultipart(
  req: IncomingMessage,
  opts: ParseMultipartOptions = {},
): Promise<MultipartResult> {
  const boundary = getBoundary(req.headers['content-type'])
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxFieldBytes = opts.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES

  const boundaryBuf = Buffer.from(`--${boundary}`, 'latin1')
  const sepBuf = Buffer.from(`\r\n--${boundary}`, 'latin1')

  return new Promise<MultipartResult>((resolve, reject) => {
    let settled = false
    let pending: Buffer = Buffer.alloc(0)
    let totalBytes = 0
    let state: 'preamble' | 'headers' | 'data' | 'afterBoundary' | 'done' = 'preamble'
    let current: PartState | null = null
    const fields: Record<string, string> = {}
    const files: MultipartFile[] = []
    let afterBoundaryNeed = 0

    const finishReject = (err: Error): void => {
      if (settled) return
      settled = true
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      // 继续排空剩余请求体，避免连接挂起
      try {
        req.resume()
      } catch {
        /* ignore */
      }
      reject(err)
    }

    const finishResolve = (): void => {
      if (settled) return
      settled = true
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      resolve({ fields, files })
    }

    const finalizePart = (): void => {
      if (!current) return
      const data = current.chunks.length === 1 ? current.chunks[0] : Buffer.concat(current.chunks, current.size)
      if (current.filename !== undefined) {
        files.push({
          field: current.field,
          filename: current.filename,
          mimeType: current.mimeType || 'application/octet-stream',
          buffer: data,
        })
      } else {
        fields[current.field] = data.toString('utf8')
      }
      current = null
    }

    const appendToPart = (chunk: Buffer): void => {
      if (!current || chunk.length === 0) return
      current.size += chunk.length
      if (current.filename !== undefined) {
        if (current.size > maxFileBytes) {
          throw new MultipartError(`单个文件超过大小上限（${maxFileBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE')
        }
      } else if (current.size > maxFieldBytes) {
        throw new MultipartError(`表单字段超过大小上限（${maxFieldBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE')
      }
      current.chunks.push(chunk)
    }

    const parseHeaders = (headerBuf: Buffer): void => {
      const text = headerBuf.toString('utf8')
      let disposition = ''
      let mimeType = 'application/octet-stream'
      for (const rawLine of text.split('\r\n')) {
        const idx = rawLine.indexOf(':')
        if (idx <= 0) continue
        const key = rawLine.slice(0, idx).trim().toLowerCase()
        const val = rawLine.slice(idx + 1).trim()
        if (key === 'content-disposition') disposition = val
        else if (key === 'content-type') mimeType = val || mimeType
      }
      if (!disposition) throw new MultipartError('表单分片缺少 Content-Disposition', 400)
      const parsed = parseContentDisposition(disposition)
      if (!parsed.name) throw new MultipartError('表单分片缺少字段名', 400)
      current = {
        field: parsed.name,
        filename: parsed.filename,
        mimeType,
        chunks: [],
        size: 0,
      }
    }

    const process = (): void => {
      for (;;) {
        if (state === 'preamble') {
          const idx = pending.indexOf(boundaryBuf)
          if (idx < 0) {
            // 保留可能被截断的 boundary 片段
            if (pending.length > boundaryBuf.length) {
              pending = pending.subarray(pending.length - boundaryBuf.length)
            }
            return
          }
          if (idx > 0) {
            // 首个 boundary 前的 preamble 可含 \r\n
          }
          const after = idx + boundaryBuf.length
          if (pending.length < after + 2) {
            pending = pending.subarray(idx)
            return
          }
          const next = pending.subarray(after, after + 2).toString('latin1')
          if (next === '--') {
            state = 'done'
            finishResolve()
            return
          }
          if (next === '\r\n') {
            pending = pending.subarray(after + 2)
            state = 'headers'
            continue
          }
          throw new MultipartError('multipart boundary 格式错误', 400)
        }

        if (state === 'headers') {
          const idx = pending.indexOf(Buffer.from('\r\n\r\n'))
          if (idx < 0) {
            if (pending.length > 64 * 1024) throw new MultipartError('表单分片请求头过大', 400)
            return
          }
          const headerBuf = pending.subarray(0, idx)
          pending = pending.subarray(idx + 4)
          parseHeaders(headerBuf)
          state = 'data'
          continue
        }

        if (state === 'data') {
          const idx = pending.indexOf(sepBuf)
          if (idx < 0) {
            const keep = sepBuf.length + 1
            const flushLen = pending.length > keep ? pending.length - keep : 0
            if (flushLen > 0) {
              appendToPart(pending.subarray(0, flushLen))
              pending = pending.subarray(flushLen)
            }
            return
          }
          if (idx > 0) appendToPart(pending.subarray(0, idx))
          finalizePart()
          pending = pending.subarray(idx + sepBuf.length)
          state = 'afterBoundary'
          afterBoundaryNeed = 2
          continue
        }

        if (state === 'afterBoundary') {
          if (pending.length < afterBoundaryNeed) return
          const next = pending.subarray(0, 2).toString('latin1')
          if (next === '--') {
            state = 'done'
            finishResolve()
            return
          }
          if (next === '\r\n') {
            pending = pending.subarray(2)
            state = 'headers'
            continue
          }
          throw new MultipartError('multipart 结束边界格式错误', 400)
        }

        if (state === 'done') {
          finishResolve()
          return
        }
      }
    }

    const onData = (chunk: Buffer | string): void => {
      if (settled) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      totalBytes += buf.length
      if (totalBytes > maxTotalBytes) {
        finishReject(new MultipartError(`上传内容总大小超过上限（${maxTotalBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
        return
      }
      pending = pending.length === 0 ? buf : Buffer.concat([pending, buf])
      try {
        process()
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)))
      }
    }

    const onEnd = (): void => {
      if (settled) return
      if (state === 'done') {
        finishResolve()
        return
      }
      try {
        process()
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      if ((state as string) === 'done') {
        finishResolve()
        return
      }
      finishReject(new MultipartError('multipart 请求体不完整', 400))
    }

    const onError = (err: Error): void => {
      finishReject(err)
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
  })
}

export { CRLF }
