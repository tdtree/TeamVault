# TeamVault 混合架构多阶段镜像（Rust tv-worker + Node 22 + poppler-utils / p7zip-full）
# ==========================================
# Stage 1: 编译 Rust tv-worker 静态二进制
# 只有 crates/tv-worker 变更时才会触发本阶段重编
# ==========================================
FROM rust:1-slim-bookworm AS rust-builder
WORKDIR /build/tv-worker

ARG CARGO_MIRROR=""
ENV CARGO_NET_RETRY=6 \
    CARGO_HTTP_TIMEOUT=120 \
    CARGO_HTTP_MULTIPLEXING=false
RUN if [ "$CARGO_MIRROR" = "ustc" ]; then \
      mkdir -p /usr/local/cargo && \
      printf '[source.crates-io]\nreplace-with = "ustc"\n\n[source.ustc]\nregistry = "sparse+https://mirrors.ustc.edu.cn/crates.io-index/"\n' > /usr/local/cargo/config.toml; \
    elif [ "$CARGO_MIRROR" = "rsproxy" ]; then \
      mkdir -p /usr/local/cargo && \
      printf '[source.crates-io]\nreplace-with = "rsproxy-sparse"\n\n[source.rsproxy-sparse]\nregistry = "sparse+https://rsproxy.cn/index/"\n' > /usr/local/cargo/config.toml; \
    fi

# 1) 先只拷清单文件，利用 BuildKit 缓存依赖编译层（改 TS 不触发 Rust 重编）
COPY crates/tv-worker/Cargo.toml crates/tv-worker/Cargo.lock ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
  mkdir -p src && echo 'fn main() {}' > src/main.rs \
  && cargo build --release \
  && rm -rf src

# 2) 拷入真实源码编译（增量仅数秒）
COPY crates/tv-worker/src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
  touch src/main.rs && cargo build --release --locked \
  && strip target/release/tv-worker

# ==========================================
# Stage 2: 构建 Node 22 + TypeScript 应用
# ==========================================
FROM node:22-bookworm-slim AS node-builder
WORKDIR /app

# better-sqlite3 若无预编译包时兜底需要基础构建链（仅构建阶段需要，不带入运行镜像）
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && apt-get clean \
  && find /var/lib/apt/lists -mindepth 1 -delete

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

# 仅安装短命 C/CLI 工具：poppler-utils (pdfinfo/pdftotext/pdftoppm) + p7zip-full (7z/rar 列表) + smbclient (SMB 共享浏览)
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    poppler-utils \
    p7zip-full \
    smbclient \
    ca-certificates \
    tzdata \
  && apt-get clean \
  && find /var/lib/apt/lists -mindepth 1 -delete

ENV TZ=Asia/Shanghai \
    NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=192 --dns-result-order=ipv4first" \
    MALLOC_ARENA_MAX=2 \
    DATA_DIR=/app/data \
    PORT=3800 \
    TV_WORKER_BIN="/usr/local/bin/tv-worker" \
    TV_WORKER_MAX_CONCURRENCY=2 \
    TV_TMP_DIR="/tmp/tv-work" \
    TMPDIR="/tmp/tv-work"

COPY --from=rust-builder /build/tv-worker/target/release/tv-worker /usr/local/bin/tv-worker
COPY --from=node-builder /app/package.json ./package.json
COPY --from=node-builder /app/node_modules ./node_modules
COPY --from=node-builder /app/dist ./dist
# 使用说明（GET /api/help 运行时读取 /app/docs/HELP.md）与静态资源
COPY docs/HELP.md ./docs/HELP.md
COPY src/ui/assets ./src/ui/assets

RUN chmod +x /usr/local/bin/tv-worker && mkdir -p /tmp/tv-work /app/data

VOLUME ["/app/data"]
EXPOSE 3800

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3800) + '/api/health').then(function(r){ process.exit(r.ok ? 0 : 1); }).catch(function(){ process.exit(1); })"

CMD ["node", "dist/index.js"]
