import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export type BlobSource =
  | NodeJS.ReadableStream
  | AsyncIterable<Uint8Array | Buffer | string>
  | { getReader(): unknown }

export interface SaveBlobStreamOptions {
  maxBytes?: number
  signal?: AbortSignal
}

export interface SaveBlobStreamResult {
  hash: string
  path: string
  deduped: boolean
}

// 统一流来源为 Node Readable，保留背压
function toReadable(source: BlobSource): NodeJS.ReadableStream {
  if (source instanceof Readable) return source
  if (typeof (source as { getReader?: unknown }).getReader === 'function') {
    return Readable.fromWeb(source as Parameters<typeof Readable.fromWeb>[0])
  }
  return Readable.from(source as AsyncIterable<Uint8Array>)
}

function isValidHexHash(value: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(value)
}

export function sha256Buffer(buf: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  const stream = createReadStream(filePath)
  for await (const chunk of stream) {
    hash.update(chunk as Buffer)
  }
  return hash.digest('hex')
}

// 校验 hash 仅 hex 并解析到 <dataDir>/blobs/<前2位>/<hash>，防止路径穿越
export function resolveBlobPath(dataDir: string, hash: string): string {
  if (typeof hash !== 'string' || !isValidHexHash(hash)) {
    throw new Error('非法文件哈希（仅允许 64 位十六进制）')
  }
  const normalized = hash.toLowerCase()
  return join(dataDir, 'blobs', normalized.slice(0, 2), normalized)
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile()
  } catch {
    return false
  }
}

// 流式写临时文件并算 sha256，完成后按哈希原子归档；已存在同哈希直接复用
export async function saveBlobStream(
  readable: BlobSource,
  dataDir: string,
  opts: SaveBlobStreamOptions = {},
): Promise<SaveBlobStreamResult> {
  const { maxBytes, signal } = opts
  const blobsDir = join(dataDir, 'blobs')
  const tmpDir = join(blobsDir, '.tmp')
  await mkdir(tmpDir, { recursive: true })

  const tmpPath = join(tmpDir, `${process.pid}-${randomUUID()}.part`)
  const hash = createHash('sha256')
  let bytes = 0
  let overflow = false

  const hashPass = new Transform({
    transform(chunk: Buffer | string, _enc, cb) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      bytes += buf.length
      if (maxBytes !== undefined && bytes > maxBytes) {
        overflow = true
        cb(new Error(`stream exceeds maxBytes=${maxBytes}`))
        return
      }
      hash.update(buf)
      cb(null, buf)
    },
  })

  try {
    await pipeline(toReadable(readable), hashPass, createWriteStream(tmpPath), { signal })
    const digest = hash.digest('hex')
    const destPath = resolveBlobPath(dataDir, digest)

    if (await pathExists(destPath)) {
      await unlink(tmpPath).catch(() => {})
      return { hash: digest, path: destPath, deduped: true }
    }

    await mkdir(dirname(destPath), { recursive: true })
    try {
      await rename(tmpPath, destPath)
      return { hash: digest, path: destPath, deduped: false }
    } catch (err) {
      // 并发写入或 Windows 目标已存在：若目标已经落盘则视为去重复用
      if (await pathExists(destPath)) {
        await unlink(tmpPath).catch(() => {})
        return { hash: digest, path: destPath, deduped: true }
      }
      throw err
    }
  } catch (err) {
    await unlink(tmpPath).catch(() => {})
    if (overflow) throw new Error(`stream exceeds maxBytes=${maxBytes}`, { cause: err })
    throw err
  }
}
