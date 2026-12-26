// 向量工具：L2 归一化、Float32 小端 base64 编解码、点积
import { endianness } from 'node:os'

const IS_LITTLE_ENDIAN = endianness() === 'LE'

export function toFloat32Normalized(vec: number[] | Float32Array): Float32Array {
  const out = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec)
  let sum = 0
  for (let i = 0; i < out.length; i++) {
    const v = out[i]
    sum += v * v
  }
  // 零向量（或非有限值）原样返回，避免除零产生 NaN
  if (!Number.isFinite(sum) || sum <= 0) return out
  const inv = 1 / Math.sqrt(sum)
  for (let i = 0; i < out.length; i++) {
    out[i] = out[i] * inv
  }
  return out
}

export function float32ToBlob(vec: Float32Array): Buffer {
  if (vec.length === 0) return Buffer.alloc(0)
  if (IS_LITTLE_ENDIAN) {
    return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength)
  }
  const buf = Buffer.allocUnsafe(vec.length * 4)
  for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i], i * 4)
  return buf
}

export function blobToFloat32(blob: Uint8Array, embedDim?: number): Float32Array {
  const byteDim = Math.floor(blob.byteLength / 4)
  const given = Number(embedDim)
  const dim = Number.isFinite(given) && given > 0 ? Math.min(Math.floor(given), byteDim) : byteDim
  if (dim <= 0) return new Float32Array(0)
  const out = new Float32Array(dim)
  if (IS_LITTLE_ENDIAN) {
    new Uint8Array(out.buffer).set(blob.subarray(0, dim * 4))
  } else {
    const view = new DataView(blob.buffer, blob.byteOffset, dim * 4)
    for (let i = 0; i < dim; i++) out[i] = view.getFloat32(i * 4, true)
  }
  return out
}

export function float32ToBase64(vec: Float32Array): string {
  if (vec.length === 0) return ''
  return float32ToBlob(vec).toString('base64')
}

export function base64ToFloat32(b64: string): Float32Array {
  if (typeof b64 !== 'string' || b64.length === 0) return new Float32Array(0)
  const buf = Buffer.from(b64, 'base64')
  const dim = Math.floor(buf.byteLength / 4)
  if (dim <= 0) return new Float32Array(0)
  const out = new Float32Array(dim)
  if (IS_LITTLE_ENDIAN) {
    new Uint8Array(out.buffer).set(buf.subarray(0, dim * 4))
  } else {
    for (let i = 0; i < dim; i++) out[i] = buf.readFloatLE(i * 4)
  }
  return out
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length)
  let sum = 0
  let i = 0
  for (; i + 3 < n; i += 4) {
    sum += a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2] + a[i + 3] * b[i + 3]
  }
  for (; i < n; i++) sum += a[i] * b[i]
  return sum
}
