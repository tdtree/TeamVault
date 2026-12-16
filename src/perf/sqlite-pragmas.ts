export interface PragmaDb {
  exec(sql: string): unknown
}

// SQLite 连接打开后统一执行：低内存 NAS 参数（WAL、页缓存、关闭 mmap、外键与忙等待）
export function applySqlitePragmas(db: PragmaDb): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -8000;
    PRAGMA mmap_size = 0;
    PRAGMA temp_store = FILE;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `)
}
