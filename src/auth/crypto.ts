import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const KEY_LEN = 32
const IV_LEN = 12
const TAG_LEN = 16
const KEY_FILE_NAME = '.secret.key'
const CIPHER_VERSION = 'v1'

function decodeKeyFile(raw: string): Buffer | null {
  const text = raw.trim()
  if (!text) return null
  // 支持 64 位 hex 或 base64 两种 32 字节密钥文本
  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    return Buffer.from(text, 'hex')
  }
  try {
    const buf = Buffer.from(text, 'base64')
    if (buf.length === KEY_LEN && buf.toString('base64').replace(/=+$/, '') === text.replace(/=+$/, '')) {
      return buf
    }
  } catch {
    // ignore
  }
  return null
}

// 加载独立于 SQLite 的主密钥：优先 env.APP_SECRET 派生，否则读取/生成 data/.secret.key
export function loadOrCreateSecretKey(dataDir: string): Buffer {
  const envSecret = process.env.APP_SECRET
  if (typeof envSecret === 'string' && envSecret.length > 0) {
    return createHash('sha256').update(envSecret, 'utf8').digest()
  }

  mkdirSync(dataDir, { recursive: true })
  const keyPath = join(dataDir, KEY_FILE_NAME)

  let raw: string | null = null
  try {
    raw = readFileSync(keyPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }

  if (raw !== null) {
    const existing = decodeKeyFile(raw)
    if (!existing) {
      throw new Error(`密钥文件格式非法：${keyPath}`)
    }
    return existing
  }

  const generated = randomBytes(KEY_LEN)
  try {
    writeFileSync(keyPath, generated.toString('base64'), { flag: 'wx', mode: 0o600 })
    return generated
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = decodeKeyFile(readFileSync(keyPath, 'utf8'))
      if (!raced) throw new Error(`密钥文件格式非法：${keyPath}`)
      return raced
    }
    throw err
  }
}

// 便捷入口；同一 dataDir / APP_SECRET 始终得到同一把密钥
export function getSecretKey(dataDir: string): Buffer {
  return loadOrCreateSecretKey(resolve(dataDir))
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_LEN) {
    throw new Error('AES-256-GCM 需要 32 字节密钥')
  }
}

export function encryptSecret(plaintext: string, key: Buffer): string {
  assertKey(key)
  if (plaintext === '') return ''
  if (typeof plaintext !== 'string') throw new Error('待加密内容必须是字符串')

  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN })
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${CIPHER_VERSION}:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`
}

export function decryptSecret(ciphertext: string, key: Buffer): string {
  assertKey(key)
  if (ciphertext === '') return ''
  if (typeof ciphertext !== 'string') throw new Error('密文格式非法')

  const parts = ciphertext.split(':')
  if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) {
    throw new Error('密文格式非法')
  }
  const [, ivB64, tagB64, dataB64] = parts
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('密文格式非法')
  }
  const iv = Buffer.from(ivB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  const data = Buffer.from(dataB64, 'base64')
  if (iv.length !== IV_LEN || tag.length !== TAG_LEN) {
    throw new Error('密文格式非法')
  }

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_LEN })
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  } catch {
    throw new Error('密文校验失败（内容被篡改或密钥不匹配）')
  }
}

export function isEncryptedSecret(value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false
  const parts = value.split(':')
  if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) return false
  const [, ivB64, tagB64, dataB64] = parts
  if (!ivB64 || !tagB64 || !dataB64) return false
  const iv = Buffer.from(ivB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  return iv.length === IV_LEN && tag.length === TAG_LEN
}

// 敏感信息脱敏展示：保留前 3 后 4，中间固定 4 个星号
export function maskSecret(plain: string): string {
  if (!plain) return ''
  if (plain.length <= 7) return '*'.repeat(plain.length)
  return `${plain.slice(0, 3)}****${plain.slice(-4)}`
}
