// SQLite 预处理语句缓存：每连接独立 WeakMap + 上限 64 条 LRU，配合 json_each(?) 固定 SQL 占位符
import type Database from 'better-sqlite3'

export type StmtDb = Database.Database

const MAX_CACHED_STATEMENTS = 64
const stmtCache = new WeakMap<object, Map<string, Database.Statement>>()

export function cachedStatement(db: StmtDb, sql: string): Database.Statement {
  let map = stmtCache.get(db)
  if (!map) {
    map = new Map()
    stmtCache.set(db, map)
  }
  const existing = map.get(sql)
  if (existing) {
    // 刷新 LRU 顺序
    map.delete(sql)
    map.set(sql, existing)
    return existing
  }
  if (map.size >= MAX_CACHED_STATEMENTS) {
    const oldestKey = map.keys().next().value
    if (oldestKey !== undefined) map.delete(oldestKey)
  }
  const stmt = db.prepare(sql)
  map.set(sql, stmt)
  return stmt
}

export function clearStatementCache(db?: StmtDb): void {
  if (db && typeof db === 'object') {
    const map = stmtCache.get(db)
    if (map) {
      map.clear()
      stmtCache.delete(db)
    }
  }
}

// 配合 WHERE id IN (SELECT value FROM json_each(?)) 使用，保持 SQL 模板固定可复用
export function idListJson(ids: number[]): string {
  return JSON.stringify(ids)
}
