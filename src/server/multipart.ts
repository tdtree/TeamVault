import { randomUUID } from 'node:crypto'
import { createWriteStream, mkdirSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import busboy from 'busboy'

// 流式 multipart/form-data 解析（基于 busboy）：
// - parseMultipartToFiles：文件直接流式落盘至临时目录（默认 /tmp/teamvault），避免大文件进 V8 堆
// - parseMultipart：向后兼容的内存版本（适合小文件/对话单附件），同样由 busboy 流式切分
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

export interface MultipartDiskFile {
  field: string
  filename: string
  mimeType: string
  tmpPath: string
  size: number
}

export interface MultipartDiskResult {
  fields: Record<string, string>
  files: MultipartDiskFile[]
  cleanup: () => Promise<void>
}

export interface ParseMultipartOptions {
  maxFileBytes?: number
  maxTotalBytes?: number
  maxFieldBytes?: number
  tmpDir?: string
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

function assertMultipartHeader(contentType: string | undefined): void {
  if (!contentType || typeof contentType !== 'string') {
    throw new MultipartError('缺少 multipart/form-data 请求头', 400)
  }
  if (!/multipart\/form-data/i.test(contentType)) {
    throw new MultipartError('请求类型不是 multipart/form-data', 400)
  }
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = (match?.[1] ?? match?.[2] ?? '').trim()
  if (!boundary) throw new MultipartError('缺少 multipart boundary', 400)
}

function defaultTmpDir(): string {
  return join(tmpdir(), 'teamvault')
}

async function unlinkSingleFiles(paths: string[]): Promise<void> {
  for (const p of paths) {
    if (!p) continue
    try {
      await unlink(p)
    } catch (err: any) {
      if (err?.code === 'EBUSY' || err?.code === 'EPERM') {
        await new Promise((r) => setTimeout(r, 30))
        await unlink(p).catch(() => {})
      }
    }
  }
}

function makeCleanup(paths: string[]): () => Promise<void> {
  const pending = new Set(paths)
  return async () => {
    if (pending.size === 0) return
    const list = [...pending]
    pending.clear()
    await unlinkSingleFiles(list)
  }
}

export async function parseMultipartToFiles(
  req: IncomingMessage,
  opts: ParseMultipartOptions = {},
): Promise<MultipartDiskResult> {
  assertMultipartHeader(req.headers['content-type'])
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxFieldBytes = opts.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES
  const tmpRoot = opts.tmpDir ?? defaultTmpDir()
  mkdirSync(tmpRoot, { recursive: true })

  return new Promise<MultipartDiskResult>((resolve, reject) => {
    let settled = false
    let totalBytes = 0
    let parserFinished = false
    let inFlightWrites = 0
    let failureErr: Error | null = null
    const fields: Record<string, string> = {}
    const files: MultipartDiskFile[] = []
    const createdPaths: string[] = []
    const activeWriteStreams = new Set<ReturnType<typeof createWriteStream>>()
    const writeClosePromises: Array<Promise<void>> = []

    let bb: ReturnType<typeof busboy>
    try {
      bb = busboy({
        headers: req.headers,
        defCharset: 'utf8',
        defParamCharset: 'utf8',
        limits: {
          fileSize: maxFileBytes,
          fieldSize: maxFieldBytes,
          files: 100,
          fields: 200,
          parts: 300,
        },
      })
    } catch (err: any) {
      reject(new MultipartError(String(err?.message ?? 'multipart 请求头非法'), 400))
      return
    }

    const detach = (): void => {
      try {
        req.unpipe(bb)
      } catch {
        /* ignore */
      }
      req.removeListener('error', onReqError)
      req.removeListener('aborted', onReqAborted)
      req.removeListener('close', onReqClose)
    }

    const fail = (err: Error): void => {
      if (failureErr) return
      failureErr = err
      if (settled) return
      settled = true
      detach()
      for (const ws of activeWriteStreams) {
        try {
          ws.destroy()
        } catch {
          /* ignore */
        }
      }
      activeWriteStreams.clear()
      try {
        req.resume()
      } catch {
        /* ignore */
      }
      void Promise.allSettled(writeClosePromises)
        .then(() => unlinkSingleFiles(createdPaths))
        .finally(() => reject(err))
    }

    const tryResolve = (): void => {
      if (settled || failureErr) return
      if (!parserFinished || inFlightWrites > 0) return
      settled = true
      detach()
      const cleanup = makeCleanup(createdPaths)
      resolve({ fields, files, cleanup })
    }

    const onReqError = (err: Error): void => {
      fail(err)
    }
    const onReqAborted = (): void => {
      fail(new MultipartError('上传请求已中断', 400, 'MULTIPART_ABORTED'))
    }
    const onReqClose = (): void => {
      if (!parserFinished && !settled && !req.complete && !req.readableEnded) {
        fail(new MultipartError('multipart 请求体不完整', 400))
      }
    }

    bb.on('field', (name, value, info) => {
      if (failureErr) return
      if (info.valueTruncated) {
        fail(new MultipartError(`表单字段超过大小上限（${maxFieldBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
        return
      }
      totalBytes += Buffer.byteLength(value, 'utf8')
      if (totalBytes > maxTotalBytes) {
        fail(new MultipartError(`上传内容总大小超过上限（${maxTotalBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
        return
      }
      fields[name] = value
    })

    bb.on('file', (fieldName, stream, info) => {
      if (failureErr) {
        stream.resume()
        return
      }
      const tmpPath = join(tmpRoot, `tv-up-${process.pid}-${randomUUID()}.part`)
      createdPaths.push(tmpPath)
      const ws = createWriteStream(tmpPath)
      activeWriteStreams.add(ws)
      writeClosePromises.push(
        new Promise<void>((resClose) => {
          ws.once('close', () => resClose())
        }),
      )
      inFlightWrites++

      let fileSize = 0
      let writeClosed = false

      const finishWrite = (err?: Error | null): void => {
        if (writeClosed) return
        writeClosed = true
        activeWriteStreams.delete(ws)
        inFlightWrites--
        if (err) {
          fail(err)
          return
        }
        tryResolve()
      }

      stream.on('data', (chunk: Buffer) => {
        if (failureErr) return
        fileSize += chunk.length
        totalBytes += chunk.length
        if (totalBytes > maxTotalBytes) {
          stream.destroy()
          ws.destroy()
          fail(new MultipartError(`上传内容总大小超过上限（${maxTotalBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
        }
      })

      stream.on('limit', () => {
        stream.destroy()
        ws.destroy()
        fail(new MultipartError(`单个文件超过大小上限（${maxFileBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
      })

      stream.on('error', (err) => {
        ws.destroy()
        finishWrite(err instanceof Error ? err : new Error(String(err)))
      })

      ws.on('error', (err) => {
        stream.destroy()
        finishWrite(err instanceof Error ? err : new Error(String(err)))
      })

      ws.on('close', () => {
        if (!failureErr) {
          files.push({
            field: fieldName,
            filename: info.filename || 'upload.bin',
            mimeType: info.mimeType || 'application/octet-stream',
            tmpPath,
            size: fileSize,
          })
        }
        finishWrite(null)
      })

      stream.pipe(ws)
    })

    bb.on('error', (err) => {
      fail(new MultipartError(String(err?.message ?? 'multipart 解析失败'), 400))
    })

    bb.on('close', () => {
      parserFinished = true
      tryResolve()
    })

    req.on('error', onReqError)
    req.on('aborted', onReqAborted)
    req.on('close', onReqClose)
    req.pipe(bb)
  })
}

export async function parseMultipart(
  req: IncomingMessage,
  opts: ParseMultipartOptions = {},
): Promise<MultipartResult> {
  assertMultipartHeader(req.headers['content-type'])
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxFieldBytes = opts.maxFieldBytes ?? DEFAULT_MAX_FIELD_BYTES

  return new Promise<MultipartResult>((resolve, reject) => {
    let settled = false
    let totalBytes = 0
    let parserFinished = false
    let inFlightFiles = 0
    let failureErr: Error | null = null
    const fields: Record<string, string> = {}
    const files: MultipartFile[] = []

    let bb: ReturnType<typeof busboy>
    try {
      bb = busboy({
        headers: req.headers,
        defCharset: 'utf8',
        defParamCharset: 'utf8',
        limits: {
          fileSize: maxFileBytes,
          fieldSize: maxFieldBytes,
          files: 100,
          fields: 200,
          parts: 300,
        },
      })
    } catch (err: any) {
      reject(new MultipartError(String(err?.message ?? 'multipart 请求头非法'), 400))
      return
    }

    const detach = (): void => {
      try {
        req.unpipe(bb)
      } catch {
        /* ignore */
      }
      req.removeListener('error', onReqError)
      req.removeListener('aborted', onReqAborted)
      req.removeListener('close', onReqClose)
    }

    const fail = (err: Error): void => {
      if (failureErr) return
      failureErr = err
      if (settled) return
      settled = true
      detach()
      try {
        req.resume()
      } catch {
        /* ignore */
      }
      reject(err)
    }

    const tryResolve = (): void => {
      if (settled || failureErr) return
      if (!parserFinished || inFlightFiles > 0) return
      settled = true
      detach()
      resolve({ fields, files })
    }

    const onReqError = (err: Error): void => fail(err)
    const onReqAborted = (): void => fail(new MultipartError('上传请求已中断', 400, 'MULTIPART_ABORTED'))
    const onReqClose = (): void => {
      if (!parserFinished && !settled && !req.complete && !req.readableEnded) {
        fail(new MultipartError('multipart 请求体不完整', 400))
      }
    }

    bb.on('field', (name, value, info) => {
      if (failureErr) return
      if (info.valueTruncated) {
        fail(new MultipartError(`表单字段超过大小上限（${maxFieldBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
        return
      }
      totalBytes += Buffer.byteLength(value, 'utf8')
      if (totalBytes > maxTotalBytes) {
        fail(new MultipartError(`上传内容总大小超过上限（${maxTotalBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
        return
      }
      fields[name] = value
    })

    bb.on('file', (fieldName, stream, info) => {
      if (failureErr) {
        stream.resume()
        return
      }
      inFlightFiles++
      const chunks: Buffer[] = []
      let size = 0
      let done = false

      const finishFile = (err?: Error | null): void => {
        if (done) return
        done = true
        inFlightFiles--
        if (err) {
          fail(err)
          return
        }
        tryResolve()
      }

      stream.on('data', (chunk: Buffer) => {
        if (failureErr) return
        size += chunk.length
        totalBytes += chunk.length
        if (totalBytes > maxTotalBytes) {
          stream.destroy()
          fail(new MultipartError(`上传内容总大小超过上限（${maxTotalBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
          return
        }
        chunks.push(chunk)
      })

      stream.on('limit', () => {
        stream.destroy()
        fail(new MultipartError(`单个文件超过大小上限（${maxFileBytes} 字节）`, 413, 'PAYLOAD_TOO_LARGE'))
      })

      stream.on('error', (err) => {
        finishFile(err instanceof Error ? err : new Error(String(err)))
      })

      stream.on('end', () => {
        if (!failureErr) {
          const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size)
          files.push({
            field: fieldName,
            filename: info.filename || 'upload.bin',
            mimeType: info.mimeType || 'application/octet-stream',
            buffer,
          })
        }
        finishFile(null)
      })
    })

    bb.on('error', (err) => {
      fail(new MultipartError(String(err?.message ?? 'multipart 解析失败'), 400))
    })

    bb.on('close', () => {
      parserFinished = true
      tryResolve()
    })

    req.on('error', onReqError)
    req.on('aborted', onReqAborted)
    req.on('close', onReqClose)
    req.pipe(bb)
  })
}

export { CRLF }
