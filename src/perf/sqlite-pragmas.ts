export interface PragmaDb {
  exec(sql: string): unknown
}

// SQLite 连接打开后统一执行：低内存 NAS 参数（WAL、4MB 页缓存、日志上限、关闭 mmap、外键与忙等待）
export function applySqlitePragmas(db: PragmaDb): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA cache_size = -4000;
    PRAGMA journal_size_limit = 67108864;
    PRAGMA wal_autocheckpoint = 512;
    PRAGMA mmap_size = 0;
    PRAGMA temp_store = FILE;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
  `)
}

// 每日运维维护：统计信息优化 + 截断回收 WAL（吞掉并发锁异常以免影响主流程）
export function runSqliteMaintenance(db: PragmaDb): void {
  try {
    db.exec(`PRAGMA optimize; PRAGMA wal_checkpoint(TRUNCATE);`)
  } catch {
    /* ignore */
  }
}
