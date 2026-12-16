import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const SALT_LEN = 16
const KEY_LEN = 64
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const MAX_MEM = 64 * 1024 * 1024

// 密码哈希格式：scrypt$<saltHex>$<hashHex>
export function hashPassword(pwd: string): string {
  const salt = randomBytes(SALT_LEN)
  const derived = scryptSync(pwd, salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_MEM,
  })
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`
}

export function verifyPassword(pwd: string, stored: string): boolean {
  try {
    if (typeof pwd !== 'string' || typeof stored !== 'string') return false
    const parts = stored.split('$')
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false
    const saltHex = parts[1] ?? ''
    const hashHex = parts[2] ?? ''
    if (!/^[0-9a-fA-F]{32}$/.test(saltHex)) return false
    if (!/^[0-9a-fA-F]+$/.test(hashHex) || hashHex.length % 2 !== 0) return false

    const salt = Buffer.from(saltHex, 'hex')
    const expected = Buffer.from(hashHex, 'hex')
    if (expected.length < 16) return false
    const actual = scryptSync(pwd, salt, expected.length, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: MAX_MEM,
    })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}
