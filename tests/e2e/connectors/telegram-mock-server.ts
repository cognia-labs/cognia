/**
 * Mock Telegram Bot API server for E2E connector tests — Task 113.
 *
 * Spins up a minimal HTTP server that implements the subset of the
 * Telegram Bot API used by the Telegram adapter:
 *
 *   GET /bot<token>/getMe            → static bot info
 *   GET /bot<token>/getUpdates       → queued updates (long-poll)
 *   POST /bot<token>/sendMessage     → capture sent messages
 *
 * Usage:
 *   const server = createTelegramMockServer()
 *   await server.start(9876)
 *   server.pushUpdate(makeTelegramMessage("hello"))
 *   const sent = await server.waitForSend()
 *   await server.stop()
 *
 * NOTE: Requires `express` (`pnpm add -D express @types/express`) and
 * `@playwright/test` (`pnpm add -D @playwright/test`) to be installed.
 * These are not yet in the project lockfile — install them before running
 * E2E tests:
 *
 *   pnpm add -D express @types/express @playwright/test
 *
 * Installation is deferred because Playwright browser downloads require
 * network access during CI setup.
 */

// Conditional import so the file can be parsed without express installed.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const createExpressApp = () => require("express")() as import("express").Application

import type { Server } from "http"

// ── Telegram Bot API shapes (minimal subset) ──────────────────────────────────

export interface TelegramUser {
  id: number
  is_bot: boolean
  first_name: string
  username?: string
}

export interface TelegramChat {
  id: number
  type: "private" | "group" | "supergroup" | "channel"
  title?: string
  username?: string
}

export interface TelegramDocument {
  file_id: string
  file_name?: string
  mime_type?: string
  file_size?: number
}

export interface TelegramMessage {
  message_id: number
  from: TelegramUser
  chat: TelegramChat
  date: number
  text?: string
  caption?: string
  document?: TelegramDocument
}

export interface TelegramUpdate {
  update_id: number
  message?: TelegramMessage
}

export interface SentMessage {
  chatId: number | string
  text: string
  params: Record<string, unknown>
}

export interface SentDocument {
  chatId: string
  filename: string
  contentType?: string
  caption?: string
  bytes: Buffer
  fields: Record<string, string>
}

function parseMultipartFormData(
  body: Buffer,
  contentTypeHeader: string
): {
  fields: Record<string, string>
  file?: { filename: string; contentType?: string; bytes: Buffer }
} {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentTypeHeader)
  if (!boundaryMatch) return { fields: {} }
  const boundary = `--${boundaryMatch[1] ?? boundaryMatch[2]}`
  const boundaryBuf = Buffer.from(boundary)
  const fields: Record<string, string> = {}
  let file: { filename: string; contentType?: string; bytes: Buffer } | undefined

  let pos = body.indexOf(boundaryBuf)
  while (pos >= 0) {
    const start = pos + boundaryBuf.length
    if (body.subarray(start, start + 2).toString() === "--") break
    const partStart = body.subarray(start, start + 2).toString() === "\r\n" ? start + 2 : start
    const nextBoundary = body.indexOf(boundaryBuf, partStart)
    if (nextBoundary < 0) break
    const partEnd =
      body.subarray(nextBoundary - 2, nextBoundary).toString() === "\r\n"
        ? nextBoundary - 2
        : nextBoundary
    const headerSep = body.indexOf(Buffer.from("\r\n\r\n"), partStart)
    if (headerSep > partStart && headerSep < partEnd) {
      const headersRaw = body.subarray(partStart, headerSep).toString("utf8")
      const content = body.subarray(headerSep + 4, partEnd)
      const nameMatch = /name="([^"]+)"/i.exec(headersRaw)
      const filenameMatch = /filename="([^"]*)"/i.exec(headersRaw)
      const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headersRaw)
      if (filenameMatch) {
        file = {
          filename: filenameMatch[1] || "document",
          ...(ctMatch ? { contentType: ctMatch[1].trim() } : {}),
          bytes: Buffer.from(content),
        }
      } else if (nameMatch) {
        fields[nameMatch[1]] = content.toString("utf8")
      }
    }
    pos = nextBoundary
  }
  return { fields, ...(file ? { file } : {}) }
}

// ── Server factory ────────────────────────────────────────────────────────────

export interface TelegramMockServer {
  /** Start listening on the given port. */
  start(port: number): Promise<void>
  /** Stop the server. */
  stop(): Promise<void>
  /** Push a synthetic update into the getUpdates queue. */
  pushUpdate(update: TelegramUpdate): void
  /** Register an inbound binary file downloadable via getFile + /file/bot<token>/<path>. */
  registerFile(fileId: string, filePath: string, bytes: Buffer): void
  /** Wait until at least one sendMessage call is captured, then return it. */
  waitForSend(timeoutMs?: number): Promise<SentMessage>
  /** Wait until at least one sendDocument upload is captured, then return it. */
  waitForDocument(timeoutMs?: number): Promise<SentDocument>
  /** All sendMessage payloads received so far. */
  readonly sentMessages: SentMessage[]
  /** All sendDocument uploads received so far. */
  readonly sentDocuments: SentDocument[]
  /** The port the server is listening on. */
  readonly port: number
}

export function createTelegramMockServer(): TelegramMockServer {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const app = createExpressApp() as any
  let server: Server | null = null
  let _port = 0
  const updateQueue: TelegramUpdate[] = []
  const sentMessages: SentMessage[] = []
  const sentDocuments: SentDocument[] = []
  const registeredFilesById = new Map<string, { filePath: string; bytes: Buffer }>()
  const registeredFilesByPath = new Map<string, Buffer>()
  let nextUpdateId = 1
  const sendResolvers: Array<(msg: SentMessage) => void> = []
  const docResolvers: Array<(doc: SentDocument) => void> = []

  // Static bot identity
  const BOT_INFO: TelegramUser = {
    id: 123456789,
    is_bot: true,
    first_name: "MockBot",
    username: "mock_cognia_bot",
  }

  // GET /bot<token>/getMe
  app.get("/bot:token/getMe", (_req: unknown, res: { json: (d: unknown) => void }) => {
    res.json({ ok: true, result: BOT_INFO })
  })

  // GET /bot<token>/getUpdates
  app.get("/bot:token/getUpdates", (_req: unknown, res: { json: (d: unknown) => void }) => {
    const updates = [...updateQueue]
    updateQueue.length = 0
    res.json({ ok: true, result: updates })
  })

  // POST /bot<token>/sendMessage
  app.post(
    "/bot:token/sendMessage",
    (req: { body: Record<string, unknown> }, res: { json: (d: unknown) => void }) => {
      const { chat_id, text, ...rest } = req.body as {
        chat_id: number | string
        text: string
        [k: string]: unknown
      }
      const sent: SentMessage = { chatId: chat_id, text, params: rest }
      sentMessages.push(sent)

      // Resolve any waiters
      const resolver = sendResolvers.shift()
      if (resolver) resolver(sent)

      res.json({
        ok: true,
        result: {
          message_id: Date.now(),
          from: BOT_INFO,
          chat: { id: chat_id, type: "private" },
          date: Math.floor(Date.now() / 1000),
          text,
        },
      })
    }
  )

  // GET /bot<token>/getFile?file_id=...
  app.get(
    "/bot:token/getFile",
    (
      req: { query?: { file_id?: string } },
      res: { status: (code: number) => { json: (d: unknown) => void }; json: (d: unknown) => void }
    ) => {
      const fileId = String(req.query?.file_id ?? "")
      const found = registeredFilesById.get(fileId)
      if (!found) {
        res.status(400).json({ ok: false, description: "Bad Request: invalid file_id" })
        return
      }
      res.json({
        ok: true,
        result: {
          file_id: fileId,
          file_size: found.bytes.byteLength,
          file_path: found.filePath,
        },
      })
    }
  )

  // GET /file/bot<token>/<filePath>
  app.get(
    "/file/bot:token/*filePath",
    (
      req: { params: { filePath?: string[] } },
      res: {
        status: (code: number) => { end: () => void }
        setHeader: (k: string, v: string) => void
        send: (b: Buffer) => void
      }
    ) => {
      const filePath = (req.params.filePath ?? []).join("/")
      const bytes = registeredFilesByPath.get(filePath)
      if (!bytes) {
        res.status(404).end()
        return
      }
      res.setHeader("Content-Type", "application/octet-stream")
      res.send(bytes)
    }
  )

  // POST /bot<token>/sendDocument (multipart/form-data)
  app.post(
    "/bot:token/sendDocument",
    (
      req: {
        headers: Record<string, string | undefined>
        on: (event: string, cb: (chunk?: Buffer) => void) => void
      },
      res: { json: (d: unknown) => void }
    ) => {
      const chunks: Buffer[] = []
      req.on("data", (chunk?: Buffer) => {
        if (chunk) chunks.push(chunk)
      })
      req.on("end", () => {
        const raw = Buffer.concat(chunks)
        const parsed = parseMultipartFormData(raw, req.headers["content-type"] ?? "")
        const doc: SentDocument = {
          chatId: parsed.fields["chat_id"] ?? "",
          filename: parsed.file?.filename ?? "document",
          ...(parsed.file?.contentType ? { contentType: parsed.file.contentType } : {}),
          ...(parsed.fields["caption"] ? { caption: parsed.fields["caption"] } : {}),
          bytes: parsed.file?.bytes ?? Buffer.alloc(0),
          fields: parsed.fields,
        }
        sentDocuments.push(doc)
        const resolver = docResolvers.shift()
        if (resolver) resolver(doc)
        res.json({
          ok: true,
          result: {
            message_id: Date.now(),
            from: BOT_INFO,
            chat: { id: doc.chatId, type: "private" },
            date: Math.floor(Date.now() / 1000),
            document: {
              file_id: `sent-${Date.now()}`,
              file_name: doc.filename,
              mime_type: doc.contentType,
              file_size: doc.bytes.byteLength,
            },
          },
        })
      })
    }
  )

  return {
    async start(port: number): Promise<void> {
      await new Promise<void>((resolve) => {
        server = app.listen(port, () => {
          _port = port
          resolve()
        })
      })
    },

    async stop(): Promise<void> {
      if (!server) return
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()))
      })
      server = null
    },

    pushUpdate(update: TelegramUpdate): void {
      updateQueue.push({ ...update, update_id: update.update_id ?? nextUpdateId++ })
    },

    registerFile(fileId: string, filePath: string, bytes: Buffer): void {
      registeredFilesById.set(fileId, { filePath, bytes })
      registeredFilesByPath.set(filePath, bytes)
    },

    waitForSend(timeoutMs = 5_000): Promise<SentMessage> {
      // Already have a sent message waiting
      if (sentMessages.length > 0) {
        return Promise.resolve(sentMessages[sentMessages.length - 1])
      }
      return new Promise<SentMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = sendResolvers.indexOf(resolve)
          if (idx !== -1) sendResolvers.splice(idx, 1)
          reject(new Error(`waitForSend timed out after ${timeoutMs} ms`))
        }, timeoutMs)

        sendResolvers.push((msg) => {
          clearTimeout(timer)
          resolve(msg)
        })
      })
    },

    waitForDocument(timeoutMs = 5_000): Promise<SentDocument> {
      if (sentDocuments.length > 0) {
        return Promise.resolve(sentDocuments[sentDocuments.length - 1])
      }
      return new Promise<SentDocument>((resolve, reject) => {
        const timer = setTimeout(() => {
          const idx = docResolvers.indexOf(resolve)
          if (idx !== -1) docResolvers.splice(idx, 1)
          reject(new Error(`waitForDocument timed out after ${timeoutMs} ms`))
        }, timeoutMs)

        docResolvers.push((doc) => {
          clearTimeout(timer)
          resolve(doc)
        })
      })
    },

    get sentMessages() {
      return sentMessages
    },

    get sentDocuments() {
      return sentDocuments
    },

    get port() {
      return _port
    },
  }
}

// ── Factory helpers ───────────────────────────────────────────────────────────

/** Build a realistic-looking Telegram text message update. */
export function makeTelegramUpdate(text: string, chatId = 100, fromId = 200): TelegramUpdate {
  return {
    update_id: 0, // overwritten by pushUpdate
    message: {
      message_id: Math.floor(Math.random() * 100_000),
      from: {
        id: fromId,
        is_bot: false,
        first_name: "TestUser",
        username: "testuser",
      },
      chat: {
        id: chatId,
        type: "private",
      },
      date: Math.floor(Date.now() / 1000),
      text,
    },
  }
}

/** Build a realistic-looking Telegram document message update (e.g. XLSX). */
export function makeTelegramDocumentUpdate(input: {
  fileId: string
  fileName: string
  mimeType: string
  fileSize: number
  caption?: string
  chatId?: number
  fromId?: number
}): TelegramUpdate {
  return {
    update_id: 0,
    message: {
      message_id: Math.floor(Math.random() * 100_000),
      from: {
        id: input.fromId ?? 200,
        is_bot: false,
        first_name: "TestUser",
        username: "testuser",
      },
      chat: {
        id: input.chatId ?? 100,
        type: "private",
      },
      date: Math.floor(Date.now() / 1000),
      ...(input.caption ? { caption: input.caption } : {}),
      document: {
        file_id: input.fileId,
        file_name: input.fileName,
        mime_type: input.mimeType,
        file_size: input.fileSize,
      },
    },
  }
}
