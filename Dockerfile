# TeamVault 生产多阶段镜像（Node 22 LTS + better-sqlite3 + p7zip / poppler-utils）
FROM node:22-slim AS build
WORKDIR /app

# better-sqlite3 若无预编译包时用源码编译（仅构建阶段需要，不带入运行镜像）
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ ca-certificates \
  && apt-get clean \
  && find /var/lib/apt/lists -mindepth 1 -delete

COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NODE_OPTIONS="--max-old-space-size=192 --dns-result-order=ipv4first" \
    TZ=Asia/Shanghai \
    DATA_DIR=/app/data \
    PORT=3800

# 文档解析系统轻工具：7z 解压压缩包、pdftoppm 渲染扫描件
RUN apt-get update \
  && apt-get install -y --no-install-recommends p7zip-full poppler-utils smbclient tzdata ca-certificates \
  && apt-get clean \
  && find /var/lib/apt/lists -mindepth 1 -delete

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# 使用说明（GET /api/help 运行时读取 /app/docs/HELP.md）
COPY docs/HELP.md ./docs/HELP.md
COPY src/ui/assets ./src/ui/assets

RUN mkdir -p /app/data
VOLUME ["/app/data"]
EXPOSE 3800

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3800) + '/api/health').then(function(r){ process.exit(r.ok ? 0 : 1); }).catch(function(){ process.exit(1); })"

CMD ["node", "dist/index.js"]
