import express from "express"
import { createServer, type Server } from "node:http"
import { closeHttpServer } from "../../../scripts/e2e/close-http-server.mjs"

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
  messageId: number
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
  /** Queue an update and return its assigned update_id. */
  pushUpdate(update: TelegramUpdate): number
  /** Highest offset requested by getUpdates. Only earlier updates are confirmed. */
  readonly confirmedOffset: number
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

function waitForCapture<T>(
  captures: T[],
  pending: Array<(value?: T) => void>,
  timeoutMs: number,
  action: string
): Promise<T> {
  if (captures.length) return Promise.resolve(captures[captures.length - 1])
  return new Promise<T>((resolve, reject) => {
    const finish = (value?: T) => {
      clearTimeout(timer)
      if (value === undefined) reject(new Error("Telegram mock stopped"))
      else resolve(value)
    }
    const timer = setTimeout(() => {
      const index = pending.indexOf(finish)
      if (index !== -1) pending.splice(index, 1)
      reject(new Error(`${action} timed out after ${timeoutMs} ms`))
    }, timeoutMs)
    pending.push(finish)
  })
}

export function createTelegramMockServer(): TelegramMockServer {
  const app = express()
  app.use(express.json())
  let server: Server | null = null
  let _port = 0
  let updateQueue: TelegramUpdate[] = []
  let confirmedOffset = 0
  const sentMessages: SentMessage[] = []
  const sentDocuments: SentDocument[] = []
  const registeredFilesById = new Map<string, { filePath: string; bytes: Buffer }>()
  const registeredFilesByPath = new Map<string, Buffer>()
  let nextUpdateId = 1
  let nextMessageId = 1
  const polls = new Set<() => void>()
  const sendResolvers: Array<(msg?: SentMessage) => void> = []
  const docResolvers: Array<(doc?: SentDocument) => void> = []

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

  app.get("/bot:token/getUpdates", (req, res) => {
    const offset = Number(req.query.offset ?? 0)
    if (Number.isSafeInteger(offset) && offset > confirmedOffset) {
      confirmedOffset = offset
      updateQueue = updateQueue.filter((update) => update.update_id >= offset)
    }
    const reply = () => res.json({ ok: true, result: updateQueue })
    if (updateQueue.length || !Number(req.query.timeout)) {
      reply()
      return
    }
    const finish = () => {
      polls.delete(finish)
      clearTimeout(timer)
      reply()
    }
    const timer = setTimeout(finish, 1000)
    polls.add(finish)
    res.once("close", () => {
      clearTimeout(timer)
      polls.delete(finish)
    })
  })

  app.post(["/bot:token/sendChatAction", "/bot:token/setMessageReaction"], (_req, res) => {
    res.json({ ok: true, result: true })
  })

  // POST /bot<token>/sendMessage
  app.post(["/bot:token/sendMessage", "/bot:token/editMessageText"], (req, res) => {
    const { chat_id, text, ...rest } = req.body as {
      chat_id: number | string
      message_id?: number
      text: string
      [k: string]: unknown
    }
    const messageId = rest.message_id ?? nextMessageId++
    const sent: SentMessage = { chatId: chat_id, messageId, text, params: rest }
    sentMessages.push(sent)

    // Resolve any waiters
    const resolver = sendResolvers.shift()
    if (resolver) resolver(sent)

    res.json({
      ok: true,
      result: {
        message_id: messageId,
        from: BOT_INFO,
        chat: { id: chat_id, type: "private" },
        date: Math.floor(Date.now() / 1000),
        text,
      },
    })
  })

  // GET /bot<token>/getFile?file_id=...
  app.get("/bot:token/getFile", (req, res) => {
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
  })

  // GET /file/bot<token>/<filePath>
  app.get("/file/bot:token/*filePath", (req, res) => {
    const filePath = (req.params.filePath ?? []).join("/")
    const bytes = registeredFilesByPath.get(filePath)
    if (!bytes) {
      res.status(404).end()
      return
    }
    res.setHeader("Content-Type", "application/octet-stream")
    res.send(bytes)
  })

  // POST /bot<token>/sendDocument (multipart/form-data)
  app.post("/bot:token/sendDocument", (req, res) => {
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
  })

  return {
    async start(port: number): Promise<void> {
      const listener = createServer(app)
      await new Promise<void>((resolve, reject) => {
        listener.once("error", reject)
        listener.listen(port, "127.0.0.1", () => {
          listener.off("error", reject)
          resolve()
        })
      })
      const address = listener.address()
      if (!address || typeof address === "string") throw new Error("Expected TCP loopback listener")
      server = listener
      _port = address.port
    },

    async stop(): Promise<void> {
      const listener = server
      if (!listener) return
      server = null
      for (const reply of polls) reply()
      for (const close of [...sendResolvers.splice(0), ...docResolvers.splice(0)]) close()
      await closeHttpServer(listener)
    },

    pushUpdate(update: TelegramUpdate): number {
      const id = update.update_id || nextUpdateId
      nextUpdateId = Math.max(nextUpdateId, id + 1)
      if (id < confirmedOffset) return id
      updateQueue.push({ ...update, update_id: id })
      polls.values().next().value?.()
      return id
    },

    get confirmedOffset() {
      return confirmedOffset
    },

    registerFile(fileId: string, filePath: string, bytes: Buffer): void {
      registeredFilesById.set(fileId, { filePath, bytes })
      registeredFilesByPath.set(filePath, bytes)
    },

    waitForSend(timeoutMs = 5_000): Promise<SentMessage> {
      return waitForCapture(sentMessages, sendResolvers, timeoutMs, "waitForSend")
    },

    waitForDocument(timeoutMs = 5_000): Promise<SentDocument> {
      return waitForCapture(sentDocuments, docResolvers, timeoutMs, "waitForDocument")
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
