# RapidOCR 本地算力切换指引（PC 存量回刷 → NAS 增量常驻）

TeamVault Phase 2 支持通过环境变量无状态切换本地 OCR 端点，**无需改代码或重建索引**。

## 1. 存量冷启动期：主力 Windows PC 加速刷库

1. 在主力电脑（Python 3.10+）安装并启动 `RapidOCRAPI`：

   ```powershell
   pip install rapidocr-api
   rapidocr_api -ip 0.0.0.0 -p 9003 -workers 4
   ```

2. 将 TeamVault `.env` / `compose.yaml` 指向主力电脑局域网 IP：

   ```env
   OCR_PROVIDER=rapidocr          # 或 hybrid（低置信度回退云端视觉模型）
   OCR_ENDPOINT=http://192.168.192.100:9003/ocr
   OCR_TIMEOUT_MS=30000
   OCR_CONCURRENCY=2
   OCR_FALLBACK_MIN_CONFIDENCE=0.75
   # 可选：存量期把 Embedding 也临时指向主力 PC（如 Ollama / TEI / vLLM）
   # EMBED_BASE_URL=http://192.168.192.100:11434/v1
   ```

3. 主力 PC 关机时，未完成的扫描页会标记为 `ocr_deferred`（**不计入永久毒丸**），下次端点恢复后点「立即同步」即可继续识别。

## 2. 日常增量期：切回 NAS 同网络轻量容器

1. 启动 `compose.yaml` 中的可选 `rapidocr` profile：

   ```bash
   docker compose --profile rapidocr up -d
   ```

2. 将 `OCR_ENDPOINT` 改为容器服务名并重启 `teamvault`：

   ```env
   OCR_PROVIDER=rapidocr
   OCR_ENDPOINT=http://rapidocr:9003/ocr
   ```

3. 该服务默认不随 `docker compose up -d` 启动，仅在显式携带 `--profile rapidocr` 时运行，且限制 `mem_limit: 1536m`。
