# TeamVault 混合架构 Dockerfile、Compose 护栏与 Node-Rust 接入规范

> 设计目标：适配高频迭代的团队开发节奏（改 TS 秒级重构建，不重复编译 Rust）与低功耗 NAS 硬件（N5105 级别 CPU，容器 RSS 严控 1GB 内）。

---

## 1. 多阶段 `Dockerfile`（带 Cargo 依赖层缓存）

```dockerfile
# ==========================================
# Stage 1: 编译 Rust tv-worker 静态二进制
# 只有 crates/tv-worker 变更时才会触发本阶段重编
# ==========================================
FROM rust:1.83-slim-bookworm AS rust-builder
WORKDIR /build/tv-worker

# 1) 先只拷清单文件，利用 BuildKit 缓存依赖编译层
COPY crates/tv-worker/Cargo.toml crates/tv-worker/Cargo.lock ./
RUN mkdir -p src && echo 'fn main() {}' > src/main.rs \
    && cargo build --release \
    && rm -rf src

# 2) 拷入真实源码编译（增量仅数秒）
COPY crates/tv-worker/src ./src
RUN touch src/main.rs && cargo build --release --locked \
    && strip target/release/tv-worker

# ==========================================
# Stage 2: 构建 Node 22 + TypeScript 应用
# ==========================================
FROM node:22-bookworm-slim AS node-builder
WORKDIR /app

# better-sqlite3 若无预编译包时兜底需要基础构建链
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ==========================================
# Stage 3: 极简运行时镜像
# ==========================================
FROM node:22-bookworm-slim AS runtime
WORKDIR /app

# 仅安装短命 C/CLI 工具：poppler-utils (pdfinfo/pdftotext/pdftoppm) + p7zip-full (7z/rar列表)
RUN apt-get update && apt-get install -y --no-install-recommends \
    poppler-utils \
    p7zip-full \
    ca-certificates \
    tzdata \
    && rm -rf /var/lib/apt/lists/*

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=192" \
    MALLOC_ARENA_MAX=2 \
    TV_WORKER_BIN="/usr/local/bin/tv-worker" \
    TV_WORKER_MAX_CONCURRENCY=2 \
    TV_TMP_DIR="/tmp/tv-work"

COPY --from=rust-builder /build/tv-worker/target/release/tv-worker /usr/local/bin/tv-worker
COPY --from=node-builder /app/package.json ./
COPY --from=node-builder /app/node_modules ./node_modules
COPY --from=node-builder /app/dist ./dist

RUN chmod +x /usr/local/bin/tv-worker && mkdir -p /tmp/tv-work /app/data

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('[http://127.0.0.1:3000/api/health').then(r=](http://127.0.0.1:3000/api/health').then(r=)>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]

```

---

## 2. `compose.yaml` 内存护栏与 NAS 挂载规范

```yaml
services:
  teamvault:
    build:
      context: .
      dockerfile: Dockerfile
    container_name: teamvault
    restart: unless-stopped
    # 容器级硬上限：防止堆外 Buffer / 子进程异常拖垮宿主机 NAS
    mem_limit: 1024m
    memswap_limit: 1536m
    cpus: "2.0"
    init: true # Tini 回收孤儿短命子进程，杜绝僵尸进程
    environment:
      - NODE_ENV=production
      - NODE_OPTIONS=--max-old-space-size=192
      - MALLOC_ARENA_MAX=2
      - TV_WORKER_BIN=/usr/local/bin/tv-worker
      - TV_WORKER_MAX_CONCURRENCY=2
      - TV_SCAN_MIN_AGE_MS=3000
      - TV_MAX_PDF_SCAN_MB=20
      - TV_MAX_PREVIEW_BYTES=33554432
    tmpfs:
      # 上传流式落盘、单条压缩包解压、PDF单页渲染全走内存盘，零磁盘碎片与磨损
      - /tmp/tv-work:rw,noexec,nosuid,size=256m
    volumes:
      - ./data:/app/data
      - /nas/finance:/mnt/nas/finance:ro
      - /nas/design:/mnt/nas/design:ro
      - /nas/zbjy:/mnt/nas/zbjy:ro
    ports:
      - "3000:3000"

```

---

## 3. Node 22 短命子进程桥接规范（`src/perf/worker-bridge.ts`）

所有对 `tv-worker` 和 `poppler-utils` 的调用必须收口到单一桥接模块，禁止在业务路由里零散 `exec` / `execFile`：

### 3.1 必须实现的 4 项护栏

1. **分组信号量（Semaphore）**：
* `scan` 通道并发 = `1`（避免多空间同时扫盘打爆 NAS 机械盘 IOPS）。
* `extract`（Excel/压缩包/PDF 文本）通道并发 = `TV_WORKER_MAX_CONCURRENCY`（默认 `2`）。
* `preview`（快速预览 `text-head` / `excel-preview` / `pdftoppm`）通道并发 = `3`（保障前端交互不被后台扫描饿死）。


2. **严格进程生命周期管理**：
* 使用 `spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })`，禁止 `shell: true`（防命令注入与特殊中文文件名转义灾难）。
* 支持 `AbortSignal`（透传自 HTTP `req.close` 或超时定时器）；触发中止时先 `SIGKILL` 杀掉子进程并释放信号量。


3. **输出与错误有界化**：
* `stderr` 只保留最后 16KB（环形截断），避免损坏 PDF 狂刷 warning 打爆 Node 堆。
* `runWorkerJson` 对 `stdout` 设硬上限（默认 `4MB`），超限立即杀进程并抛 `WORKER_OUTPUT_TOO_LARGE`。


4. **JSONL 流式背压消费**：
* `runWorkerJsonl` 接收 `onRecord: (obj) => Promise<void> | void`，基于 `readline.createInterface({ input: child.stdout })` 的 `for await (const line of rl)` 天然反压：Node 批量写 SQLite 期间，OS 管道自动暂停 Rust 进程写入，保证零内存堆积。



### 3.2 标准 TypeScript 接口契约

```ts
export type WorkerPool = 'scan' | 'extract' | 'preview';

export interface WorkerExecOptions {
  pool: WorkerPool;
  timeoutMs: number;
  signal?: AbortSignal;
  maxStdoutBytes?: number; // 仅 runWorkerJson 生效，默认 4 * 1024 * 1024
}

export interface WorkerResult<T> {
  data: T;
  durationMs: number;
}

// 1) 单次 JSON 输出（用于 excel-preview / archive-list / text-head / hash / pdfinfo）
export async function runWorkerJson<T>(
  args: string[],
  opts: WorkerExecOptions
): Promise<WorkerResult<T>>;

// 2) 流式 JSONL 消费（用于 scan / excel-to-jsonl），自带背压
export async function runWorkerJsonl<T>(
  args: string[],
  opts: WorkerExecOptions,
  onBatch: (items: T[]) => Promise<void> | void,
  batchSize?: number // 默认 500
): Promise<{ total: number; durationMs: number }>;

// 3) 通用外部 CLI（poppler: pdfinfo / pdftotext / pdftoppm）
export async function runExternalCli(
  bin: 'pdfinfo' | 'pdftotext' | 'pdftoppm' | '7z',
  args: string[],
  opts: WorkerExecOptions
): Promise<{ stdout: Buffer; stderr: string; durationMs: number }>;

```

### 3.3 高频增量扫盘的零内存 Diff 范式（替代 `scanner.ts` 全树数组）

Node 端消费 `tv-worker scan` 时，**严禁把文件列表存进 JS `Array` 或 `Map`**：

1. 扫描开始前在 SQLite 创建会话级临时表：
```sql
CREATE TEMP TABLE IF NOT EXISTS _scan_seen (
  rel_path TEXT PRIMARY KEY,
  file_size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  ext TEXT NOT NULL,
  tier TEXT NOT NULL
);
DELETE FROM _scan_seen;

```


2. `runWorkerJsonl(['scan', rootReal, '--min-age-ms', '3000'], { pool: 'scan', timeoutMs: 600_000 }, batch => { ... }, 500)`：每收到 500 条，开一个极短同步事务 `INSERT OR REPLACE INTO _scan_seen`。
3. 扫完后用 3 条纯 SQL 完成增量 Diff（全程在 SQLite 盘上执行，JS 堆占用 < 2MB）：
* **新增/变更文件**：`SELECT s.* FROM _scan_seen s LEFT JOIN indexed_files f ON f.space_id=? AND f.rel_path=s.rel_path WHERE f.id IS NULL OR f.file_size != s.file_size OR f.mtime_ms != s.mtime_ms LIMIT 500`（游标循环入库并按 `tier` + `index_mode` 投递解析队列）。
* **已删除文件**：`DELETE FROM indexed_files WHERE space_id=? AND NOT EXISTS (SELECT 1 FROM _scan_seen s WHERE s.rel_path = indexed_files.rel_path)`（跳过状态为 `deferred_writing` 的半写文件）。


4. 结束后 `DROP TABLE IF EXISTS _scan_seen`。
