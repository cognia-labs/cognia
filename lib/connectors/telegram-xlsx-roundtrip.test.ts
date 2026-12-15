/**
 * End-to-end integration tests for the Telegram -> same-host Agent -> origin
 * conversation XLSX round-trip (Gaps 1-5) and Telegram `delivery_unknown`
 * delivery contract.
 *
 * Uses a real SheetJS `.xlsx` workbook written to and read from a temporary
 * directory on disk, real Dexie `SessionAsset` + `outboundQueue` tables, the
 * real `parseTelegramUpdate` -> `enrichTelegramInboundMedia` ->
 * `persistInboundFileOriginals` -> `stageConnectorInboundFiles` ->
 * `deliver_file` -> `buildOutboundDeliverableGroups` -> `startOutboundRunner`
 * -> `createTelegramAdapter` pipeline.
 */

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as XLSX from "xlsx"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex } from "@noble/hashes/utils.js"
import { encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"

import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { enqueueOutbound } from "@/lib/db/outbound-jobs"
import { startOutboundRunner } from "@/lib/connectors/outbound-runner"
import { createTelegramAdapter } from "@/lib/connectors/adapters/telegram"
import { parseTelegramUpdate } from "@/lib/connectors/adapters/telegram/parse"
import { enrichTelegramInboundMedia } from "@/lib/connectors/adapters/telegram/inbound-media"
import { __resetInboundMediaOverCapMemo } from "@/lib/connectors/adapters/_shared/inbound-media"
import { listInboundOriginalRefs } from "@/lib/connectors/inbound-original-refs"
import {
  persistInboundFileOriginals,
  stageConnectorInboundFiles,
} from "@/lib/connectors/inbound-file-inputs"
import { buildOutboundDeliverableGroups } from "@/lib/connectors/outbound-deliverables"
import {
  __resetDeliverableScopesForTesting,
  openDeliverableTurnScope,
  type DeliverableWorkspaceIo,
} from "@/lib/execution/deliverables"
import { runDeliverableBuiltinTool } from "@/lib/execution/deliverable-agent-tool"
import type { RunFileUploadIo } from "@/lib/execution/run-file-inputs"
import {
  setConnectorCommandInvoker,
  type ConnectorMediaUploadRequest,
} from "@/lib/connectors/tauri/commands"
import { buildSessionAssetUri } from "@/types/execution/file-handoff"

const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

function buildXlsxBytes(rows: unknown[][], sheetName = "Sales"): Uint8Array {
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet(rows)
  XLSX.utils.book_append_sheet(wb, ws, sheetName)
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function makeRealFsUploadIo(): RunFileUploadIo {
  const handles = new Map<string, { fullPath: string; chunks: Uint8Array[] }>()
  let seq = 0
  return {
    open: async (root, relPath, opts) => {
      const handleId = `fs-h-${++seq}`
      handles.set(handleId, { fullPath: path.join(root, relPath), chunks: [] })
      return {
        handleId,
        path: relPath,
        expectedSize: opts.expectedSize,
        chunkBytes: 64 * 1024,
      }
    },
    write: async (handleId, offset, bytes) => {
      const entry = handles.get(handleId)
      if (!entry) throw new Error("missing upload handle")
      entry.chunks.push(new Uint8Array(bytes))
      return offset + bytes.byteLength
    },
    commit: async (handleId) => {
      const entry = handles.get(handleId)
      if (!entry) throw new Error("missing upload handle")
      handles.delete(handleId)
      const total = entry.chunks.reduce((sum, c) => sum + c.byteLength, 0)
      const merged = new Uint8Array(total)
      let pos = 0
      for (const c of entry.chunks) {
        merged.set(c, pos)
        pos += c.byteLength
      }
      fs.mkdirSync(path.dirname(entry.fullPath), { recursive: true })
      fs.writeFileSync(entry.fullPath, merged)
      return bytesToHex(sha256(merged))
    },
    abort: async (handleId) => {
      handles.delete(handleId)
    },
  }
}

function makeRealFsReadIo(): DeliverableWorkspaceIo {
  return {
    stat: async (root, relPath) => {
      const fullPath = path.join(root, relPath)
      try {
        const st = fs.lstatSync(fullPath)
        return {
          exists: true,
          isDir: st.isDirectory(),
          isSymlink: st.isSymbolicLink(),
          size: st.size,
          mtimeMs: st.mtimeMs,
        }
      } catch {
        return { exists: false, isDir: false, isSymlink: false, size: 0, mtimeMs: null }
      }
    },
    readChunk: async (root, relPath, offset, length) => {
      const fullPath = path.join(root, relPath)
      const all = fs.readFileSync(fullPath)
      const slice = all.subarray(offset, offset + length)
      return {
        dataBase64: encodeBase64(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength)),
        offset,
        bytesRead: slice.byteLength,
        size: all.byteLength,
        eof: offset + slice.byteLength >= all.byteLength,
        version: String(fs.statSync(fullPath).mtimeMs),
      }
    },
  }
}

async function seedSessionAndAdapter(
  adapterId: string,
  sessionId: string,
  conversationKey: string
) {
  const db = getDb()
  const now = Date.now()
  await db.sessions.put({
    id: sessionId,
    title: "Telegram XLSX test",
    createdAt: now,
    updatedAt: now,
    platformBinding: {
      platform: "telegram",
      adapterId,
      conversationKey,
      conversationRef: { platform: "telegram", adapterId, chatId: "555" },
    },
  } as never)
  await db.adapterInstances.put({
    id: adapterId,
    type: "telegram",
    displayName: "Test Telegram Bot",
    enabled: true,
    muted: false,
    transportMode: "longpoll",
    createdAt: now,
    updatedAt: now,
  } as never)
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 4_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error("Timed out waiting for outbound runner settlement")
}

const restoreDb = setupDbTestFixture({ seeded: false })

describe("Telegram -> same-host Agent -> origin conversation XLSX round-trip", () => {
  let tmpWorkspace: string
  let previousInvoker: ReturnType<typeof setConnectorCommandInvoker>

  beforeEach(async () => {
    __resetInboundMediaOverCapMemo()
    __resetDeliverableScopesForTesting()
    await restoreDb()
    tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "cognia-tg-xlsx-"))
    previousInvoker = setConnectorCommandInvoker(null)
  })

  afterEach(async () => {
    setConnectorCommandInvoker(previousInvoker)
    __resetDeliverableScopesForTesting()
    fs.rmSync(tmpWorkspace, { recursive: true, force: true })
  })

  it("round-trips a real openable .xlsx workbook end-to-end without leaving volatile paths in outboundQueue", async () => {
    const adapterId = "tg-xlsx"
    const sessionId = "sess-tg-xlsx"
    const conversationKey = `telegram:${adapterId}:555`
    await seedSessionAndAdapter(adapterId, sessionId, conversationKey)

    // 1. Build a genuine inbound .xlsx workbook.
    const inboundXlsx = buildXlsxBytes([
      ["Item", "Q1", "Q2"],
      ["Alpha", 100, 200],
    ])

    // 2. Parse Telegram inbound document update.
    const event = parseTelegramUpdate(adapterId, "999", {
      update_id: 1,
      message: {
        message_id: 42,
        from: { id: 777, is_bot: false, first_name: "Alice" },
        chat: { id: 555, type: "private" },
        date: 1_700_000_000,
        caption: "Add a Total column and append Beta (150, 350)",
        document: {
          file_id: "BQACAgIAAxkBAAIB",
          file_name: "sales.xlsx",
          mime_type: XLSX_MIME,
          file_size: inboundXlsx.byteLength,
        },
      },
    })
    expect(event).not.toBeNull()

    // 3. Simulate encrypted Rust attachment cache + Telegram getFile / sendDocument.
    const encryptedCache = new Map<string, Uint8Array>()
    const sentMessages: Array<{ url: string; body: Record<string, unknown> }> = []
    const sentUploads: ConnectorMediaUploadRequest[] = []

    setConnectorCommandInvoker(async (cmd, args = {}) => {
      if (cmd === "connectors_http_request") {
        const req = args.req as { url: string; method: string; body?: string }
        if (req.url.includes("/getFile?")) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ ok: true, result: { file_path: "documents/sales.xlsx" } }),
          } as never
        }
        if (req.url.endsWith("/sendMessage")) {
          sentMessages.push({ url: req.url, body: JSON.parse(req.body ?? "{}") })
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ ok: true, result: { message_id: 1001 } }),
          } as never
        }
        throw new Error(`unexpected http call: ${req.url}`)
      }
      if (cmd === "connectors_attachment_fetch") {
        const key = `${args.adapterId}:${args.remoteRef}`
        encryptedCache.set(key, inboundXlsx)
        return {
          cacheKey: bytesToHex(sha256(new TextEncoder().encode(key))),
          remoteRef: String(args.remoteRef),
          sizeBytes: inboundXlsx.byteLength,
          createdAt: Date.now(),
          lastAccessedAt: Date.now(),
          expiresAt: Date.now() + 86_400_000,
          cached: false,
        } as never
      }
      if (cmd === "connectors_attachment_read") {
        const key = `${args.adapterId}:${args.remoteRef}`
        const bytes = encryptedCache.get(key)
        if (!bytes || bytes.byteLength > Number(args.maxBytes)) return null as never
        return encodeBase64(bytes) as never
      }
      if (cmd === "connectors_attachment_enforce_budget") {
        return { deleted: [], freedBytes: 0, failed: [] } as never
      }
      if (cmd === "connectors_media_upload") {
        const req = args.req as ConnectorMediaUploadRequest
        sentUploads.push(req)
        return JSON.stringify({
          status: 200,
          headers: {},
          body: JSON.stringify({ ok: true, result: { message_id: 1002 } }),
        }) as never
      }
      throw new Error(`unexpected command: ${cmd}`)
    })

    // 4. Enrich inbound media (Gap 1: preserves original ref + indexes connectorAttachments).
    await enrichTelegramInboundMedia(event!, {
      botToken: async () => "BOT_TOKEN",
      enabled: true,
    })
    expect(listInboundOriginalRefs(event!)).toHaveLength(1)
    expect(await getDb().connectorAttachments.count()).toBe(1)

    // 5. Persist inbound original into SessionAsset and stage into workspace (Gaps 2 & 3).
    const persisted = await persistInboundFileOriginals(sessionId, event!)
    expect(persisted.failures).toEqual([])
    expect(persisted.items).toHaveLength(1)

    const staged = await stageConnectorInboundFiles({
      runId: "run-xlsx-1",
      root: tmpWorkspace,
      inputs: persisted.items,
      prompt: "Add a Total column and append Beta (150, 350)",
      io: makeRealFsUploadIo(),
    })
    expect(staged.staged).toHaveLength(1)
    expect(staged.prompt as string).toContain(".cognia/inbound-inputs/run-xlsx-1/sales.xlsx")

    // 6. Agent reads the REAL staged .xlsx from disk, updates it, writes output,
    //    and calls `deliver_file` (Gap 4).
    const stagedDiskPath = path.join(tmpWorkspace, staged.staged[0].relPath)
    const wb = XLSX.read(fs.readFileSync(stagedDiskPath), { type: "buffer" })
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets["Sales"], { header: 1 })
    const updatedRows = [
      [...(rows[0] as unknown[]), "Total"],
      [...(rows[1] as unknown[]), 300],
      ["Beta", 150, 350, 500],
    ]
    const updatedBytes = buildXlsxBytes(updatedRows, "Sales")
    const outRelPath = "output/sales-updated.xlsx"
    fs.mkdirSync(path.join(tmpWorkspace, "output"), { recursive: true })
    fs.writeFileSync(path.join(tmpWorkspace, outRelPath), updatedBytes)

    const scope = openDeliverableTurnScope({
      sessionId,
      executionRunId: "run-xlsx-1",
      cwd: tmpWorkspace,
      originConversationKey: conversationKey,
      io: makeRealFsReadIo(),
    })
    const registered = await runDeliverableBuiltinTool(
      { path: outRelPath, caption: "Updated Q1/Q2 sales workbook" },
      { sessionId, executionRunId: "run-xlsx-1" }
    )
    expect(registered).toMatchObject({ ok: true })
    const deliverables = scope.deliverables()
    scope.close()
    expect(deliverables).toHaveLength(1)

    // Delete the workspace file BEFORE enqueue/delivery to prove the queue uses
    // the frozen immutable SessionAsset snapshot, not the volatile workspace path.
    fs.unlinkSync(path.join(tmpWorkspace, outRelPath))

    // 7. Enqueue text + deliverable as separate atomic jobs and drain via real
    //    outbound runner + real Telegram adapter (Gap 5).
    const groups = buildOutboundDeliverableGroups({
      baseIdempotencyKey: "airun:xlsx-turn-1",
      replyGroups: [[{ type: "text", text: "Updated your workbook with Total and Beta." }]],
      deliverables,
    })
    expect(groups).toHaveLength(2)

    for (const group of groups) {
      await enqueueOutbound({
        adapterId,
        conversationKey,
        request: {
          conversationRef: event!.conversationRef,
          segments: group.segments,
          metadata: { idempotencyKey: group.idempotencyKey },
        },
        source: "ai-run",
      })
    }

    // Persisted queue row keeps compact cognia-session-asset:// URI (no giant base64).
    const queuedRows = await getDb().outboundQueue.toArray()
    const fileRow = queuedRows.find((r) => r.request.segments[0]?.type === "file")
    expect(fileRow).toBeDefined()
    expect((fileRow!.request.segments[0] as { url: string }).url).toMatch(
      /^cognia-session-asset:\/\//
    )

    const adapter = createTelegramAdapter({
      id: adapterId,
      displayName: "Test Telegram Bot",
      transport: "longpoll",
      botToken: async () => "BOT_TOKEN",
      selfId: "999",
    })
    const ac = new AbortController()
    const runnerPromise = startOutboundRunner({
      adapters: new Map([[adapterId, adapter]]),
      signal: ac.signal,
      pollIntervalMs: 25,
    })

    try {
      await waitForCondition(async () => {
        const rows = await getDb().outboundQueue.toArray()
        return rows.length === 2 && rows.every((r) => r.status === "sent")
      })
    } finally {
      ac.abort()
      await runnerPromise
    }

    // 8. Verify Telegram received both the text message AND an actual openable .xlsx!
    expect(sentMessages).toHaveLength(1)
    expect(sentUploads).toHaveLength(1)
    expect(sentUploads[0].uploadUrl).toBe("https://api.telegram.org/botBOT_TOKEN/sendDocument")
    expect(sentUploads[0].multipart?.fieldName).toBe("document")
    expect(sentUploads[0].multipart?.filename).toBe("sales-updated.xlsx")
    expect(sentUploads[0].sourceUrl).toMatch(/^data:.*;base64,/)

    const uploadedB64 = sentUploads[0].sourceUrl!.split(",")[1]
    const uploadedBytes = Buffer.from(uploadedB64, "base64")
    const reopened = XLSX.read(uploadedBytes, { type: "buffer" })
    expect(reopened.SheetNames).toContain("Sales")
    const reopenedRows = XLSX.utils.sheet_to_json<unknown[]>(reopened.Sheets["Sales"], {
      header: 1,
    })
    expect(reopenedRows).toEqual([
      ["Item", "Q1", "Q2", "Total"],
      ["Alpha", 100, 200, 300],
      ["Beta", 150, 350, 500],
    ])
  })

  it("marks Telegram sendDocument as delivery_unknown with ZERO blind retries when the ACK is lost", async () => {
    const adapterId = "tg-lost-ack"
    const sessionId = "sess-lost-ack"
    const conversationKey = `telegram:${adapterId}:555`
    await seedSessionAndAdapter(adapterId, sessionId, conversationKey)

    const xlsxBytes = buildXlsxBytes([["Col"], [1]])
    const outRelPath = "report.xlsx"
    fs.writeFileSync(path.join(tmpWorkspace, outRelPath), xlsxBytes)
    const scope = openDeliverableTurnScope({
      sessionId,
      executionRunId: "run-lost-ack",
      cwd: tmpWorkspace,
      originConversationKey: conversationKey,
      io: makeRealFsReadIo(),
    })
    await runDeliverableBuiltinTool(
      { path: outRelPath },
      { sessionId, executionRunId: "run-lost-ack" }
    )
    const deliverables = scope.deliverables()
    scope.close()

    let uploadCalls = 0
    setConnectorCommandInvoker(async (cmd) => {
      if (cmd === "connectors_media_upload") {
        uploadCalls += 1
        // Network disconnect after HTTP POST was dispatched — ambiguous remote outcome.
        throw new Error("media upload request failed: connection reset by peer")
      }
      throw new Error(`unexpected cmd: ${cmd}`)
    })

    const [fileGroup] = buildOutboundDeliverableGroups({
      baseIdempotencyKey: "airun:lost-ack",
      replyGroups: [],
      deliverables,
    })
    const job = await enqueueOutbound({
      adapterId,
      conversationKey,
      request: {
        conversationRef: { platform: "telegram", adapterId, chatId: "555" },
        segments: fileGroup.segments,
        metadata: { idempotencyKey: fileGroup.idempotencyKey },
      },
      source: "ai-run",
    })

    const adapter = createTelegramAdapter({
      id: adapterId,
      displayName: "Test Telegram Bot",
      transport: "longpoll",
      botToken: async () => "BOT_TOKEN",
      selfId: "999",
    })
    const ac = new AbortController()
    const runnerPromise = startOutboundRunner({
      adapters: new Map([[adapterId, adapter]]),
      signal: ac.signal,
      pollIntervalMs: 25,
    })
    try {
      await waitForCondition(async () => {
        const row = await getDb().outboundQueue.get(job.id)
        return row?.status === "delivery_unknown"
      })
      // Let several idle ticks pass to confirm no blind retry ever fires.
      await new Promise((r) => setTimeout(r, 120))
    } finally {
      ac.abort()
      await runnerPromise
    }

    expect(uploadCalls).toBe(1)
    const finalRow = await getDb().outboundQueue.get(job.id)
    expect(finalRow?.status).toBe("delivery_unknown")
  })

  it("dead-letters a missing deliverable asset as pre-send validation instead of delivery_unknown", async () => {
    const adapterId = "tg-missing-asset"
    const sessionId = "sess-missing-asset"
    const conversationKey = `telegram:${adapterId}:555`
    await seedSessionAndAdapter(adapterId, sessionId, conversationKey)

    let uploadCalls = 0
    setConnectorCommandInvoker(async (cmd) => {
      if (cmd === "connectors_media_upload") {
        uploadCalls += 1
      }
      throw new Error(`unexpected cmd: ${cmd}`)
    })

    const job = await enqueueOutbound({
      adapterId,
      conversationKey,
      request: {
        conversationRef: { platform: "telegram", adapterId, chatId: "555" },
        segments: [
          {
            type: "file",
            url: buildSessionAssetUri(sessionId, "missing-asset-id", "a".repeat(64)),
            name: "gone.xlsx",
            mimeType: XLSX_MIME,
            sizeBytes: 128,
          },
        ],
        metadata: { idempotencyKey: "airun:missing-asset" },
      },
      source: "ai-run",
    })

    const adapter = createTelegramAdapter({
      id: adapterId,
      displayName: "Test Telegram Bot",
      transport: "longpoll",
      botToken: async () => "BOT_TOKEN",
      selfId: "999",
    })
    const ac = new AbortController()
    const runnerPromise = startOutboundRunner({
      adapters: new Map([[adapterId, adapter]]),
      signal: ac.signal,
      pollIntervalMs: 25,
    })
    try {
      await waitForCondition(async () => {
        const row = await getDb().outboundQueue.get(job.id)
        return row?.status === "deadlettered"
      })
    } finally {
      ac.abort()
      await runnerPromise
    }

    expect(uploadCalls).toBe(0)
    const finalRow = await getDb().outboundQueue.get(job.id)
    expect(finalRow?.status).toBe("deadlettered")
    expect(finalRow?.lastErrorCode).toBe("validation")
  })
})
