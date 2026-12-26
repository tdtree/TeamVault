// 零依赖代理请求工具：URL 脱敏、代理校验、Gemini 旁路与 HTTP/HTTPS 代理隧道（仅用 Node 22 内置模块）
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Socket } from 'node:net'

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:', 'socks5h:'])

export function maskUrlSecrets(raw: string): string {
  return String(raw ?? '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^@\s/]+(@)/gi, '$1***$2')
    .replace(/\b(api_key|apikey|access_token|token|key)=([^&\s"'<>]+)/gi, '$1=***')
}
export function validateProxyUrl(raw?: string | null): string {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  let u: URL
  try { u = new URL(text) } catch { throw new Error('代理地址格式不正确') }
  if (!PROXY_PROTOCOLS.has(u.protocol.toLowerCase())) {
    throw new Error('代理地址仅支持 http://、https://、socks4://、socks5://、socks5h:// 协议')
  }
  return text
}
export function resolveEffectiveProxy(
  endpointUrl: string,
  providerProxyUrl?: string,
  geminiBypass?: { enabled?: boolean; proxyUrl?: string },
): string {
  let host = ''
  try { host = new URL(String(endpointUrl ?? '')).hostname.toLowerCase() } catch { host = '' }
  const isGemini = host === 'generativelanguage.googleapis.com' || host.includes('vertexai') || host.includes('aiplatform')
  if (geminiBypass?.enabled && isGemini) return validateProxyUrl(geminiBypass.proxyUrl)
  return validateProxyUrl(providerProxyUrl)
}
function plainHeaders(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {}
  if (init?.headers) new Headers(init.headers).forEach((v, k) => { out[k] = v })
  return out
}
function plainBody(body: any): Buffer | string | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string' || Buffer.isBuffer(body)) return body
  return body instanceof Uint8Array || body instanceof ArrayBuffer ? Buffer.from(body as any) : String(body)
}
function toResponse(res: http.IncomingMessage): Response {
  const status = Number(res.statusCode ?? 200)
  const headers = new Headers()
  for (const [k, v] of Object.entries(res.headers)) {
    if (Array.isArray(v)) v.forEach((x) => headers.append(k, x))
    else if (v !== undefined) headers.set(k, v)
  }
  if ([204, 205, 304].includes(status)) {
    res.resume()
    return new Response(null, { status, statusText: res.statusMessage, headers })
  }
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      let closed = false
      res.on('data', (chunk) => {
        if (closed) return
        try {
          c.enqueue(new Uint8Array(chunk))
          // 背压：下游缓冲已满时暂停上游 socket 读取
          if (c.desiredSize !== null && c.desiredSize <= 0) res.pause()
        } catch {
          closed = true
          res.destroy()
        }
      })
      res.on('end', () => {
        if (closed) return
        closed = true
        try { c.close() } catch { /* ignore */ }
      })
      res.on('error', (e) => {
        if (closed) return
        closed = true
        try { c.error(e) } catch { /* ignore */ }
      })
    },
    pull() {
      if (!res.destroyed) res.resume()
    },
    cancel() {
      res.destroy()
    },
  })
  return new Response(stream, { status, statusText: res.statusMessage, headers })
}
function abortOn(signal: AbortSignal | null | undefined, destroy: () => void): void {
  if (!signal) return
  signal.aborted ? destroy() : signal.addEventListener('abort', destroy, { once: true })
}
async function proxyFetch(targetUrl: string, init: RequestInit, proxyUrl: string): Promise<Response> {
  const target = new URL(targetUrl)
  const proxy = new URL(proxyUrl)
  const method = String(init.method ?? 'GET').toUpperCase()
  const headers = plainHeaders(init)
  const body = plainBody(init.body)
  const proxyAuth = proxy.username
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
    : ''
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80)
  const signal = init.signal ?? undefined
  if (target.protocol === 'http:') {
    const mod = proxy.protocol === 'https:' ? https : http
    return await new Promise<Response>((resolve, reject) => {
      const req = mod.request({
        host: proxy.hostname, port: proxyPort, method, path: target.href,
        headers: { ...headers, host: target.host, ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}) },
      }, (res) => resolve(toResponse(res)))
      abortOn(signal, () => req.destroy(new Error('请求已取消或超时')))
      req.on('error', reject)
      req.end(body)
    })
  }
  if (target.protocol !== 'https:') throw new Error(`不支持的请求协议：${target.protocol}`)
  const connectMod = proxy.protocol === 'https:' ? https : http
  const targetPort = Number(target.port) || 443
  const tunnel = await new Promise<Socket>((resolve, reject) => {
    const req = connectMod.request({
      host: proxy.hostname, port: proxyPort, method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: { host: `${target.hostname}:${targetPort}`, ...(proxyAuth ? { 'proxy-authorization': proxyAuth } : {}) },
    })
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) { socket.destroy(); reject(new Error(`代理 CONNECT 失败（HTTP ${res.statusCode ?? '未知'}）`)) }
      else resolve(socket)
    })
    req.on('error', reject)
    req.end()
  })
  const secure = tls.connect({ socket: tunnel, servername: target.hostname })
  await new Promise<void>((resolve, reject) => { secure.once('secureConnect', () => resolve()); secure.once('error', reject) })
  return await new Promise<Response>((resolve, reject) => {
    const req = http.request({
      host: target.hostname, port: targetPort, method,
      path: `${target.pathname}${target.search}`, headers: { ...headers, host: target.host },
      agent: false, createConnection: () => secure,
    }, (res) => resolve(toResponse(res)))
    abortOn(signal, () => req.destroy(new Error('请求已取消或超时')))
    req.on('error', reject)
    req.end(body)
  })
}
export async function fetchWithOptionalProxy(
  url: string,
  init?: RequestInit,
  opts: { proxyUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<Response> {
  const custom = opts.fetchImpl
  if (custom && custom !== globalThis.fetch) return custom(url, init)
  const reqInit: RequestInit = { ...(init ?? {}) }
  if (opts.timeoutMs && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
    const timeoutSignal = AbortSignal.timeout(opts.timeoutMs)
    reqInit.signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal
  }
  const proxyUrl = validateProxyUrl(opts.proxyUrl)
  if (!proxyUrl) return fetch(url, reqInit)
  if (new URL(proxyUrl).protocol.toLowerCase().startsWith('socks')) {
    throw new Error('零依赖模式仅支持 HTTP/HTTPS 代理，暂不支持 SOCKS 代理，请改用 http:// 或 https:// 代理地址')
  }
  return proxyFetch(url, reqInit, proxyUrl)
}
