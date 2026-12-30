import { readFile, stat } from 'node:fs/promises'
import { handleChatSend, type ChatMode, type InputMode } from '../../ai/chat-router.js'
import { getPendingDraft } from '../../ai/pending-draft-state.js'
import type { SessionUserRow } from '../../auth/session.js'
import type { ChatMessageRow, ChatSessionRow } from '../../ledger/types.js'
import { cachedStatement } from '../../perf/sqlite-stmt.js'
import type { ApiContext, AppContext, Router } from '../http.js'
import { parseMultipartToFiles } from '../multipart.js'

function parseIdParam(ctx: ApiContext, key = 'id'): number {
  const raw = ctx.params[key] ?? ''
  if (!/^\d+$/.test(raw)) throw ctx.fail(400, '无效的会话编号')
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id <= 0) throw ctx.fail(400, '无效的会话编号')
  return id
}

function safeParseArray(text: unknown): unknown[] {
  if (typeof text !== 'string' || !text.trim()) return []
  try {
    const parsed = JSON.parse(text)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function loadOwnedSession(ctx: ApiContext, user: SessionUserRow, sessionId: number): ChatSessionRow {
  const session = cachedStatement(ctx.db, `SELECT * FROM chat_sessions WHERE id = ?`).get(sessionId) as
    | ChatSessionRow
    | undefined
  if (!session) throw ctx.fail(404, '对话不存在')
  if (Number(session.user_id) !== Number(user.id)) throw ctx.fail(403, '无权访问该对话')
  return session
}

interface SendInput {
  sessionId?: number
  message: string
  file?: { buffer: Buffer; filename: string; mimeType: string } | null
  chatMode: ChatMode
  inputMode: InputMode
  departmentId: number | null
  department: string
  useDeptMemory: boolean
}

function parseInputMode(ctx: ApiContext, raw: unknown): InputMode {
  const v = String(raw ?? '').trim().toLowerCase()
  if (!v) return 'auto'
  if (v === 'auto' || v === 'entry' || v === 'query') return v
  throw ctx.fail(400, '无效的输入模式（仅支持 auto / entry / query）')
}

function parseChatMode(ctx: ApiContext, raw: unknown): ChatMode {
  const v = String(raw ?? '').trim().toLowerCase()
  if (!v) return 'strict_kb'
  if (v === 'strict_kb' || v === 'general_office' || v === 'auto') return v
  throw ctx.fail(400, '无效的对话模式（仅支持 strict_kb / general_office / auto）')
}

function parseDepartmentId(ctx: ApiContext, raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '无效的部门编号')
  return n
}

function parseUseDeptMemory(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === '') return true
  if (typeof raw === 'boolean') return raw
  const s = String(raw).trim().toLowerCase()
  return !(s === '0' || s === 'false' || s === 'no' || s === 'off')
}

const MAX_CHAT_FILE_BYTES = 20 * 1024 * 1024
const MAX_CHAT_TOTAL_BYTES = 24 * 1024 * 1024

async function parseSendInput(ctx: ApiContext): Promise<SendInput> {
  const contentType = String(ctx.req.headers['content-type'] ?? '').toLowerCase()
  if (contentType.includes('multipart/form-data')) {
    let parsed
    try {
      parsed = await parseMultipartToFiles(ctx.req, {
        maxFileBytes: MAX_CHAT_FILE_BYTES,
        maxTotalBytes: MAX_CHAT_TOTAL_BYTES,
      })
    } catch (err: any) {
      const status = Number(err?.status) || 400
      throw ctx.fail(status, String(err?.message ?? '上传表单解析失败'))
    }
    try {
      const fields = parsed.fields
      const message = String(fields.message ?? fields.text ?? fields.prompt ?? '').trim()
      const sessionRaw = String(fields.sessionId ?? fields.session_id ?? '').trim()
      let sessionId: number | undefined
      if (sessionRaw) {
        const n = Number(sessionRaw)
        if (Number.isInteger(n) && n > 0) sessionId = n
      }
      const fileEntry = parsed.files.find((f) => f.field === 'file') ?? parsed.files[0]
      let file: SendInput['file'] = null
      if (fileEntry) {
        const st = await stat(fileEntry.tmpPath)
        if (st.size > MAX_CHAT_FILE_BYTES) {
          throw ctx.fail(413, `单个文件超过大小上限（${MAX_CHAT_FILE_BYTES} 字节）`)
        }
        const buffer = await readFile(fileEntry.tmpPath)
        file = { buffer, filename: fileEntry.filename, mimeType: fileEntry.mimeType }
      }
      if (!message && !file) throw ctx.fail(400, '请输入消息内容或上传文件')
      const chatMode = parseChatMode(ctx, fields.chatMode ?? fields.chat_mode)
      const inputMode = parseInputMode(ctx, fields.inputMode ?? fields.input_mode)
      const departmentId = parseDepartmentId(ctx, fields.departmentId ?? fields.department_id)
      const department = String(fields.department ?? '').trim()
      const useDeptMemory = parseUseDeptMemory(fields.useDeptMemory ?? fields.use_dept_memory)
      return { sessionId, message: message || '请识别并解析该文件内容', file, chatMode, inputMode, departmentId, department, useDeptMemory }
    } finally {
      await parsed.cleanup()
    }
  }

  const body = await ctx.readJson()
  const message = String(body?.message ?? body?.text ?? body?.prompt ?? '').trim()
  const sessionRaw = body?.sessionId ?? body?.session_id
  let sessionId: number | undefined
  if (sessionRaw !== undefined && sessionRaw !== null && sessionRaw !== '') {
    const n = Number(sessionRaw)
    if (!Number.isInteger(n) || n <= 0) throw ctx.fail(400, '无效的会话编号')
    sessionId = n
  }
  if (!message) throw ctx.fail(400, '请输入消息内容')
  const chatMode = parseChatMode(ctx, body?.chatMode ?? body?.chat_mode)
  const inputMode = parseInputMode(ctx, body?.inputMode ?? body?.input_mode)
  const departmentId = parseDepartmentId(ctx, body?.departmentId ?? body?.department_id)
  const department = String(body?.department ?? '').trim()
  const useDeptMemory = parseUseDeptMemory(body?.useDeptMemory ?? body?.use_dept_memory)
  return { sessionId, message, file: null, chatMode, inputMode, departmentId, department, useDeptMemory }
}

const MAX_SSE_BUFFER_BYTES = 4 * 1024 * 1024
const MAX_SSE_TOTAL_BYTES = 16 * 1024 * 1024

interface SseWriter {
  write(event: string, data: unknown): boolean
  dispose(): void
}

function createSseWriter(ctx: ApiContext, onOverflow: () => void): SseWriter {
  const res = ctx.res
  let waitingDrain = false
  let bytesSent = 0
  let closed = false

  const onDrain = (): void => {
    waitingDrain = false
  }

  const dispose = (): void => {
    if (closed) return
    closed = true
    if (waitingDrain) {
      waitingDrain = false
      res.off('drain', onDrain)
    }
  }

  const write = (event: string, data: unknown): boolean => {
    if (closed || res.writableEnded || res.destroyed) return false
    try {
      const chunk = `event: ${event || 'message'}\ndata: ${JSON.stringify(data ?? null)}\n\n`
      const chunkBytes = Buffer.byteLength(chunk, 'utf8')
      if (bytesSent + chunkBytes > MAX_SSE_TOTAL_BYTES || res.writableLength > MAX_SSE_BUFFER_BYTES) {
        dispose()
        onOverflow()
        return false
      }
      bytesSent += chunkBytes
      const ok = res.write(chunk)
      if (!ok && !waitingDrain && !res.destroyed && !res.writableEnded) {
        waitingDrain = true
        res.once('drain', onDrain)
      }
      return true
    } catch {
      dispose()
      onOverflow()
      return false
    }
  }

  return { write, dispose }
}

export function registerChatRoutes(router: Router, _appCtx: AppContext): void {
  // ---------- 会话列表 ----------
  router.add('GET', '/api/chat/sessions', async (ctx) => {
    const user = ctx.requireUser()
    const rawLimit = Number(ctx.query.get('limit') ?? '200')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200
    const rawOffset = Number(ctx.query.get('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const uid = Number(user.id)
    const totalRow = cachedStatement(ctx.db, `SELECT COUNT(*) AS c FROM chat_sessions WHERE user_id = ?`).get(uid) as
      | { c?: number }
      | undefined
    const rows = cachedStatement(
      ctx.db,
      `SELECT s.*,
         (SELECT content FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.id DESC LIMIT 1) AS last_message,
         (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) AS message_count
       FROM chat_sessions s
       WHERE s.user_id = ?
       ORDER BY s.updated_at DESC, s.id DESC
       LIMIT ? OFFSET ?`,
    ).all(uid, limit, offset) as unknown[]
    const total = Number(totalRow?.c ?? 0)
    ctx.res.setHeader('X-Total-Count', String(total))
    ctx.res.setHeader('X-Has-More', String(offset + rows.length < total))
    ctx.ok(rows)
  })

  // ---------- 新建会话 ----------
  router.add('POST', '/api/chat/sessions', async (ctx) => {
    const user = ctx.requireUser()
    const body = await ctx.readJson()
    const title = String(body?.title ?? '').trim() || '新对话'
    const now = ctx.nowMs()
    const info = cachedStatement(
      ctx.db,
      `INSERT INTO chat_sessions (user_id, title, updated_at, created_at) VALUES (?, ?, ?, ?)`,
    ).run(Number(user.id), title, now, now)
    const session = cachedStatement(ctx.db, `SELECT * FROM chat_sessions WHERE id = ?`).get(
      Number(info.lastInsertRowid),
    ) as ChatSessionRow
    ctx.ok(session)
  })

  // ---------- 删除会话（仅本人） ----------
  router.add('DELETE', '/api/chat/sessions/:id', async (ctx) => {
    const user = ctx.requireUser()
    const sessionId = parseIdParam(ctx)
    loadOwnedSession(ctx, user, sessionId)
    cachedStatement(ctx.db, `DELETE FROM chat_sessions WHERE id = ?`).run(sessionId)
    ctx.ok({ deleted: true, id: sessionId })
  })

  // ---------- 会话消息 ----------
  router.add('GET', '/api/chat/sessions/:id/messages', async (ctx) => {
    const user = ctx.requireUser()
    const sessionId = parseIdParam(ctx)
    loadOwnedSession(ctx, user, sessionId)
    const rawLimit = Number(ctx.query.get('limit') ?? '200')
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(1000, Math.floor(rawLimit)) : 200
    const rawOffset = Number(ctx.query.get('offset') ?? '0')
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
    const totalRow = cachedStatement(
      ctx.db,
      `SELECT COUNT(*) AS c FROM chat_messages WHERE session_id = ?`,
    ).get(sessionId) as { c?: number } | undefined
    const rows = (
      cachedStatement(
        ctx.db,
        `SELECT * FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`,
      ).all(sessionId, limit, offset) as ChatMessageRow[]
    ).reverse()
    const total = Number(totalRow?.c ?? 0)
    ctx.res.setHeader('X-Total-Count', String(total))
    ctx.res.setHeader('X-Has-More', String(offset + rows.length < total))
    const messages = rows.map((row) => ({
      ...row,
      citations: safeParseArray(row.citations_json),
      cards: safeParseArray(row.cards_json),
    }))
    ctx.ok(messages)
  })

  // ---------- 会话当前短期草稿态（TTL 10 分钟） ----------
  router.add('GET', '/api/chat/sessions/:id/pending-draft', async (ctx) => {
    const user = ctx.requireUser()
    const sessionId = parseIdParam(ctx)
    loadOwnedSession(ctx, user, sessionId)
    ctx.ok(getPendingDraft(ctx.db, sessionId, ctx.nowMs()))
  })

  // ---------- 发送消息（支持 JSON 与 multipart，支持 SSE） ----------
  router.add('POST', '/api/chat/send', async (ctx) => {
    const user = ctx.requireUser()
    const input = await parseSendInput(ctx)
    if (input.sessionId !== undefined) {
      loadOwnedSession(ctx, user, input.sessionId)
    }

    const accept = String(ctx.req.headers.accept ?? '')
    const wantSse = accept.includes('text/event-stream')

    const sendArgs: Record<string, any> = {
      db: ctx.db,
      dataDir: ctx.dataDir,
      secretKey: ctx.secretKey,
      llm: ctx.llm,
      fetchImpl: ctx.fetchImpl,
      nowMs: ctx.nowMs,
      user,
      username: user.username,
      sessionId: input.sessionId,
      message: input.message,
      text: input.message,
      file: input.file,
      fileBuffer: input.file?.buffer,
      filename: input.file?.filename,
      mimeType: input.file?.mimeType,
      chatMode: input.chatMode,
      inputMode: input.inputMode,
      departmentId: input.departmentId,
      department: input.department,
      useDeptMemory: input.useDeptMemory,
    }

    // 会话记下本轮所选模式与部门，便于下次继续同一工作台
    const persistSessionMeta = (sessionId: unknown): void => {
      const id = Number(sessionId)
      if (!Number.isInteger(id) || id <= 0) return
      try {
        cachedStatement(
          ctx.db,
          `UPDATE chat_sessions SET department_id = ?, chat_mode = ? WHERE id = ?`,
        ).run(input.departmentId, input.chatMode, id)
      } catch {
        /* 旧库缺列时忽略（不影响对话） */
      }
    }

    if (!wantSse) {
      try {
        const result: any = await handleChatSend(sendArgs as any)
        persistSessionMeta(result?.sessionId ?? result?.session_id ?? input.sessionId)
        ctx.ok(result)
      } catch (err: any) {
        const status = typeof err?.status === 'number' ? err.status : 400
        throw ctx.fail(status, String(err?.message ?? '对话处理失败'))
      } finally {
        sendArgs.file = null
        sendArgs.fileBuffer = null
        input.file = null
      }
      return
    }

    // SSE 模式
    ctx.res.statusCode = 200
    ctx.res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    ctx.res.setHeader('Cache-Control', 'no-cache')
    ctx.res.setHeader('Connection', 'keep-alive')
    ctx.res.setHeader('X-Accel-Buffering', 'no')
    if (typeof (ctx.res as any).flushHeaders === 'function') (ctx.res as any).flushHeaders()

    const abortController = new AbortController()
    let clientClosed = false
    const onClientClose = (): void => {
      if (clientClosed) return
      clientClosed = true
      abortController.abort()
    }
    const sseWriter = createSseWriter(ctx, onClientClose)
    ctx.req.on('close', onClientClose)
    ctx.res.on('close', onClientClose)
    sendArgs.signal = abortController.signal
    sendArgs.retainEvents = false

    let eventCount = 0
    let sawDone = false
    const emit = (event: string, data: unknown): void => {
      if (clientClosed) return
      eventCount++
      if (event === 'done') sawDone = true
      sseWriter.write(event, data)
    }

    sendArgs.onEvent = (ev: { event?: string; data?: any } | string, maybeData?: any): void => {
      if (typeof ev === 'string') emit(ev, maybeData)
      else if (ev && typeof ev === 'object') emit(String(ev.event ?? 'message'), ev.data)
    }

    try {
      const result: any = await handleChatSend(sendArgs as any)
      persistSessionMeta(result?.sessionId ?? result?.session_id ?? input.sessionId)
      // 兼容：若实现只返回 events 而未回调 onEvent，则补发事件
      if (eventCount === 0 && result && Array.isArray(result.events)) {
        for (const raw of result.events) {
          if (raw && typeof raw === 'object' && typeof raw.event === 'string') {
            emit(raw.event, raw.data)
          }
        }
      }
      if (!sawDone && !clientClosed) {
        emit('done', {
          messageId: result?.messageId ?? result?.message_id ?? null,
          sessionId: result?.sessionId ?? result?.session_id ?? input.sessionId ?? null,
        })
      }
      if (!ctx.res.writableEnded) ctx.res.end()
    } catch (err: any) {
      const message = String(err?.message ?? '对话处理失败')
      if (!clientClosed) emit('error', { error: message })
      if (!ctx.res.writableEnded) {
        try {
          ctx.res.end()
        } catch {
          /* ignore */
        }
      }
    } finally {
      sendArgs.file = null
      sendArgs.fileBuffer = null
      input.file = null
      sseWriter.dispose()
      ctx.req.off('close', onClientClose)
      ctx.res.off('close', onClientClose)
    }
  })

  // ---------- 回答反馈 ----------
  router.add('POST', '/api/chat/feedback', async (ctx) => {
    const user = ctx.requireUser()
    const body = await ctx.readJson()
    const messageRaw = body?.messageId ?? body?.message_id
    const messageId = Number(messageRaw)
    if (!Number.isInteger(messageId) || messageId <= 0) throw ctx.fail(400, '无效的消息编号')
    const rating = String(body?.rating ?? '').trim()
    if (rating !== 'up' && rating !== 'down') throw ctx.fail(400, '反馈类型只能为 up 或 down')
    const note = String(body?.note ?? '').trim()

    const message = cachedStatement(ctx.db, `SELECT * FROM chat_messages WHERE id = ?`).get(messageId) as
      | ChatMessageRow
      | undefined
    if (!message) throw ctx.fail(404, '消息不存在')
    // 校验消息所属会话归当前用户所有，防跨用户反馈或复制他人提问
    loadOwnedSession(ctx, user, Number(message.session_id))

    const prev = cachedStatement(
      ctx.db,
      `SELECT content FROM chat_messages
       WHERE session_id = ? AND id < ? AND role = 'user'
       ORDER BY id DESC LIMIT 1`,
    ).get(Number(message.session_id), messageId) as { content: string } | undefined
    const question = String(prev?.content ?? note ?? '')

    const now = ctx.nowMs()
    const info = cachedStatement(
      ctx.db,
      `INSERT INTO qa_feedback (message_id, username, question, rating, note, resolved, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?)`,
    ).run(messageId, user.username, question, rating, note, now)
    const row = cachedStatement(ctx.db, `SELECT * FROM qa_feedback WHERE id = ?`).get(
      Number(info.lastInsertRowid),
    )
    ctx.ok(row)
  })
}
