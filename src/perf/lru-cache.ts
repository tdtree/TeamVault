interface CacheEntry<V> {
  value: V
  expiresAt: number // 0 表示永不过期
}

// 基于 Map 插入顺序的 LRU + TTL 缓存；get 命中会刷新最近使用顺序
export class LruCache<K, V> {
  private readonly map = new Map<K, CacheEntry<V>>()
  private readonly maxEntries: number
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(maxEntries: number, ttlMs = 0, now: () => number = Date.now) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive integer')
    }
    this.maxEntries = maxEntries
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0
    this.now = now
  }

  private isExpired(entry: CacheEntry<V>, now: number): boolean {
    return entry.expiresAt !== 0 && entry.expiresAt <= now
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    if (this.isExpired(entry, this.now())) {
      this.map.delete(key)
      return undefined
    }
    // 刷新 LRU 顺序：删除后重新插入到末尾
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: K, value: V): void {
    const now = this.now()
    const expiresAt = this.ttlMs > 0 ? now + this.ttlMs : 0
    if (this.map.has(key)) this.map.delete(key)
    this.map.set(key, { value, expiresAt })
    this.pruneExpired(now)
    // 淘汰最久未访问项
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value as K
      this.map.delete(oldestKey)
    }
  }

  has(key: K): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    if (this.isExpired(entry, this.now())) {
      this.map.delete(key)
      return false
    }
    return true
  }

  delete(key: K): boolean {
    return this.map.delete(key)
  }

  clear(): void {
    this.map.clear()
  }

  get size(): number {
    this.pruneExpired()
    return this.map.size
  }

  pruneExpired(now: number = this.now()): number {
    let removed = 0
    for (const [key, entry] of this.map) {
      if (this.isExpired(entry, now)) {
        this.map.delete(key)
        removed++
      }
    }
    return removed
  }
}
