import { TextDecoder } from 'node:util'
import * as zlib from 'node:zlib'
import { fromBuffer as yauzlFromBuffer, type Entry, type ZipFile } from 'yauzl'
import { assertSafeArchiveEntryPath } from '../auth/permissions.js'

export interface ZipEntryInput {
  name: string
  data: Buffer
  method?: 'store' | 'deflate'
}

export interface ZipEntryData {
  name: string
  data: Buffer
  method: number
}

export interface ZipReadOptions {
  maxEntries?: number
  maxTotalBytes?: number
  maxEntryBytes?: number
  /** 可选条目过滤：返回 false 时跳过解压（避免为图片/样式等无关条目分配内存） */
  filter?: (name: string) => boolean
}

export interface ZipReadStreamOptions extends ZipReadOptions {
  /** 逐条处理已解压条目；返回 false 可提前结束并关闭 ZIP */
  onEntry: (entry: ZipEntryData) => boolean | void | Promise<boolean | void>
}

const DEFAULT_MAX_ENTRIES = 4096
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024

const SIG_LOCAL = 0x04034b50
const SIG_CENTRAL = 0x02014b50
const SIG_EOCD = 0x06054b50
const UTF8_FLAG = 0x0800
const METHOD_STORE = 0
const METHOD_DEFLATE = 8

let crcTable: Uint32Array | null = null

function fallbackCrc32(data: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c >>> 0
    }
  }
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i++) {
    crc = (crcTable[(crc ^ data[i]) & 0xff] ^ (crc >>> 8)) >>> 0
  }
  return (crc ^ 0xffffffff) >>> 0
}

const nativeCrc32 = (zlib as unknown as { crc32?: (data: Buffer) => number }).crc32

function crc32Of(data: Buffer): number {
  return typeof nativeCrc32 === 'function' ? nativeCrc32(data) >>> 0 : fallbackCrc32(data)
}

// 生成标准 ZIP（store / deflate），条目名强制 UTF-8 且经过路径安全校验
export function createZipBuffer(entries: ZipEntryInput[]): Buffer {
  if (!Array.isArray(entries)) throw new Error('ZIP 条目列表必须是数组')
  if (entries.length > 0xffff) throw new Error('ZIP 条目数量超过上限（65535）')

  const localChunks: Buffer[] = []
  const centralChunks: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string') throw new Error('ZIP 条目名称无效')
    if (/[\\/]$/.test(entry.name)) throw new Error(`ZIP 条目名不能为目录：${entry.name}`)
    const safeName = assertSafeArchiveEntryPath(entry.name)
    if (safeName.endsWith('/')) throw new Error(`ZIP 条目名不能以 / 结尾：${entry.name}`)
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '')
    const method = entry.method === 'store' ? METHOD_STORE : METHOD_DEFLATE
    const compressed = method === METHOD_STORE ? data : zlib.deflateRawSync(data, { level: 6 })
    const crc = crc32Of(data)
    const nameBuf = Buffer.from(safeName, 'utf8')
    const nameLen = nameBuf.length
    if (nameLen > 0xffff) throw new Error(`ZIP 条目名过长：${safeName}`)
    if (data.length > 0xffffffff || compressed.length > 0xffffffff) {
      throw new Error(`ZIP 条目超过 4GB 限制：${safeName}`)
    }
    if (offset > 0xffffffff) throw new Error('ZIP 文件超过 4GB 限制')

    const local = Buffer.alloc(30)
    local.writeUInt32LE(SIG_LOCAL, 0)
    local.writeUInt16LE(20, 4) // version needed to extract: 2.0
    local.writeUInt16LE(UTF8_FLAG, 6) // UTF-8 文件名标记
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(0, 10) // DOS time
    local.writeUInt16LE(0, 12) // DOS date
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameLen, 26)
    local.writeUInt16LE(0, 28) // extra length
    localChunks.push(local, nameBuf, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(SIG_CENTRAL, 0)
    central.writeUInt16LE(20, 4) // version made by
    central.writeUInt16LE(20, 6) // version needed
    central.writeUInt16LE(UTF8_FLAG, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(0, 12)
    central.writeUInt16LE(0, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameLen, 28)
    central.writeUInt16LE(0, 30) // extra length
    central.writeUInt16LE(0, 32) // comment length
    central.writeUInt16LE(0, 34) // disk number start
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0, 38) // external attrs
    central.writeUInt32LE(offset, 42) // local header offset
    centralChunks.push(central, nameBuf)

    offset += local.length + nameBuf.length + compressed.length
  }

  const centralSize = centralChunks.reduce((sum, buf) => sum + buf.length, 0)
  if (offset + centralSize > 0xffffffff) throw new Error('ZIP 文件超过 4GB 限制')

  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(SIG_EOCD, 0)
  eocd.writeUInt16LE(0, 4) // disk number
  eocd.writeUInt16LE(0, 6) // disk with central directory
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20) // comment length

  const totalLen = offset + centralSize + eocd.length
  const out = Buffer.allocUnsafe(totalLen)
  let pos = 0
  for (let i = 0; i < localChunks.length; i++) {
    pos += localChunks[i].copy(out, pos)
  }
  for (let i = 0; i < centralChunks.length; i++) {
    pos += centralChunks[i].copy(out, pos)
  }
  eocd.copy(out, pos)
  return out
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
let gbkDecoder: TextDecoder | null = null

function decodeZipEntryName(entry: Entry): string {
  const raw = entry.fileName as unknown
  if (typeof raw === 'string') return raw
  const buf = raw as Buffer
  if ((entry.generalPurposeBitFlag & UTF8_FLAG) !== 0) return buf.toString('utf8')
  try {
    return utf8Decoder.decode(buf)
  } catch {
    try {
      if (!gbkDecoder) gbkDecoder = new TextDecoder('gbk')
      return gbkDecoder.decode(buf)
    } catch {
      return buf.toString('latin1')
    }
  }
}

// 按需流式读取 ZIP 条目：支持 filter 跳过无关条目、逐条消费即释放，避免整包解压常驻堆内
export function readZipEntriesStream(buffer: Buffer, opts: ZipReadStreamOptions): Promise<void> {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxTotalBytes = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
  const maxEntryBytes = opts.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES
  const filter = opts.filter
  const onEntry = opts.onEntry

  return new Promise((resolve, reject) => {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      reject(new Error('ZIP 数据为空'))
      return
    }
    yauzlFromBuffer(
      buffer,
      { lazyEntries: true, autoClose: true, decodeStrings: false, validateEntrySizes: false },
      (err: Error | null, zipfile: ZipFile | undefined) => {
        if (err || !zipfile) {
          reject(err ?? new Error('无法打开 ZIP 数据'))
          return
        }
        let matchedCount = 0
        let totalBytes = 0
        let pending = 0
        let settled = false

        const closeZip = (): void => {
          try {
            zipfile.close()
          } catch {
            /* ignore */
          }
        }
        const fail = (failure: Error): void => {
          if (settled) return
          settled = true
          closeZip()
          reject(failure)
        }
        const finish = (): void => {
          if (settled || pending > 0) return
          settled = true
          closeZip()
          resolve()
        }

        zipfile.on('error', (e: Error) => fail(e))
        zipfile.on('end', () => finish())
        zipfile.on('entry', (entry: Entry) => {
          if (settled) return
          const rawName = decodeZipEntryName(entry)
          const isDirectory = rawName.endsWith('/') || (entry.externalFileAttributes & 0x10) !== 0
          if (isDirectory) {
            zipfile.readEntry()
            return
          }
          if ((entry.generalPurposeBitFlag & 1) !== 0 || entry.isEncrypted()) {
            fail(new Error(`ZIP 条目已加密，无法读取：${rawName}`))
            return
          }
          let safeName: string
          try {
            safeName = assertSafeArchiveEntryPath(rawName)
          } catch (pathErr: any) {
            fail(new Error(String(pathErr?.message ?? pathErr)))
            return
          }
          if (filter && !filter(safeName)) {
            zipfile.readEntry()
            return
          }
          if (matchedCount + pending >= maxEntries) {
            fail(new Error(`ZIP 条目数量超过上限（${maxEntries}）`))
            return
          }
          if (entry.uncompressedSize > maxEntryBytes) {
            fail(new Error(`ZIP 条目超过大小上限（${maxEntryBytes} 字节）：${safeName}`))
            return
          }
          const method = entry.compressionMethod
          if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
            fail(new Error(`不支持的 ZIP 压缩方式（${method}）：${safeName}`))
            return
          }

          pending++
          zipfile.openReadStream(entry, (streamErr: Error | null, stream) => {
            if (settled) return
            if (streamErr || !stream) {
              pending--
              fail(streamErr ?? new Error(`无法读取 ZIP 条目：${safeName}`))
              return
            }
            const chunks: Buffer[] = []
            let entryBytes = 0
            let streamDone = false
            stream.on('data', (chunk: Buffer) => {
              if (settled || streamDone) return
              entryBytes += chunk.length
              if (entryBytes > maxEntryBytes) {
                streamDone = true
                stream.destroy()
                pending--
                fail(new Error(`ZIP 条目超过大小上限（${maxEntryBytes} 字节）：${safeName}`))
                return
              }
              chunks.push(chunk)
            })
            stream.on('error', (streamError: Error) => {
              if (settled || streamDone) return
              streamDone = true
              pending--
              fail(streamError)
            })
            stream.on('end', () => {
              if (settled || streamDone) return
              streamDone = true
              totalBytes += entryBytes
              if (totalBytes > maxTotalBytes) {
                pending--
                fail(new Error(`ZIP 解压总大小超过上限（${maxTotalBytes} 字节）`))
                return
              }
              const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, entryBytes)
              matchedCount++
              Promise.resolve()
                .then(() => onEntry({ name: safeName, data, method }))
                .then((cont) => {
                  pending--
                  if (settled) return
                  if (cont === false) {
                    settled = true
                    closeZip()
                    resolve()
                    return
                  }
                  if (pending === 0) zipfile.readEntry()
                })
                .catch((cbErr) => {
                  pending--
                  fail(cbErr instanceof Error ? cbErr : new Error(String(cbErr)))
                })
            })
          })
        })
        zipfile.readEntry()
      },
    )
  })
}

// 安全读取 ZIP 全部条目：路径穿越拦截 + 条目数/单条/总大小上限，防 Zip Bomb
export async function readZipEntries(buffer: Buffer, opts: ZipReadOptions = {}): Promise<ZipEntryData[]> {
  const results: ZipEntryData[] = []
  await readZipEntriesStream(buffer, {
    ...opts,
    onEntry(entry) {
      results.push(entry)
    },
  })
  return results
}
