interface CacheEntry<V> {
  value: V
  bytes: number
  expiresAt: number // 0 表示永不过期
}

export interface LruCacheOptions<K, V> {
  /** 字节总预算（>0 时按字节淘汰，单条超过预算直接跳过缓存） */
  maxBytes?: number
  /** 估算单条缓存占用字节数；未提供时按 0 计 */
  sizeOf?: (value: V, key: K) => number
}

// 基于 Map 插入顺序的 LRU + TTL + 字节预算缓存；get 命中会刷新最近使用顺序
export class LruCache<K, V> {
  private readonly map = new Map<K, CacheEntry<V>>()
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly sizeOf?: (value: V, key: K) => number
  private readonly ttlMs: number
  private readonly now: () => number
  private currentBytes = 0

  constructor(
    maxEntries: number,
    ttlMs = 0,
    now: () => number = Date.now,
    options?: LruCacheOptions<K, V>,
  ) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('maxEntries must be a positive integer')
    }
    this.maxEntries = maxEntries
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 0
    this.now = now
    const maxB = Number(options?.maxBytes ?? 0)
    this.maxBytes = Number.isFinite(maxB) && maxB > 0 ? Math.floor(maxB) : 0
    this.sizeOf = options?.sizeOf
  }

  private estimateBytes(value: V, key: K): number {
    if (!this.sizeOf) return 0
    const raw = Number(this.sizeOf(value, key))
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
  }

  private isExpired(entry: CacheEntry<V>, now: number): boolean {
    return entry.expiresAt !== 0 && entry.expiresAt <= now
  }

  private dropEntry(key: K, entry: CacheEntry<V>): void {
    this.map.delete(key)
    this.currentBytes = Math.max(0, this.currentBytes - entry.bytes)
  }

  get(key: K): V | undefined {
    const entry = this.map.get(key)
    if (!entry) return undefined
    if (this.isExpired(entry, this.now())) {
      this.dropEntry(key, entry)
      return undefined
    }
    // 刷新 LRU 顺序：删除后重新插入到末尾
    this.map.delete(key)
    this.map.set(key, entry)
    return entry.value
  }

  set(key: K, value: V): void {
    const now = this.now()
    const bytes = this.maxBytes > 0 ? this.estimateBytes(value, key) : 0
    const existing = this.map.get(key)
    if (existing) this.dropEntry(key, existing)
    this.pruneExpired(now)
    // 单条超过字节预算时跳过写入，防止缓存瞬时穿透
    if (this.maxBytes > 0 && bytes > this.maxBytes) return
    const expiresAt = this.ttlMs > 0 ? now + this.ttlMs : 0
    this.map.set(key, { value, bytes, expiresAt })
    this.currentBytes += bytes
    // 淘汰最久未访问项（同时满足条数上限与字节预算）
    while (
      this.map.size > this.maxEntries ||
      (this.maxBytes > 0 && this.currentBytes > this.maxBytes)
    ) {
      const oldest = this.map.entries().next().value as [K, CacheEntry<V>] | undefined
      if (!oldest) break
      this.dropEntry(oldest[0], oldest[1])
    }
  }

  has(key: K): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    if (this.isExpired(entry, this.now())) {
      this.dropEntry(key, entry)
      return false
    }
    return true
  }

  delete(key: K): boolean {
    const entry = this.map.get(key)
    if (!entry) return false
    this.dropEntry(key, entry)
    return true
  }

  clear(): void {
    this.map.clear()
    this.currentBytes = 0
  }

  get size(): number {
    this.pruneExpired()
    return this.map.size
  }

  get bytes(): number {
    this.pruneExpired()
    return this.currentBytes
  }

  pruneExpired(now: number = this.now()): number {
    let removed = 0
    for (const [key, entry] of this.map) {
      if (this.isExpired(entry, now)) {
        this.dropEntry(key, entry)
        removed++
      }
    }
    return removed
  }
}
