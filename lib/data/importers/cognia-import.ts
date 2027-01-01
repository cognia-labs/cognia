/**
 * Native Cognia conversation importers + deterministic import IDs.
 *
 * Supports lossless round-trip of:
 *   • Single-session JSON (`version: "cognia-next-1.0"`, produced by `exportToRichJSON`)
 *   • Archival per-message JSONL (`exportToJsonlPerMessage`, preserving branches)
 *   • Interop per-conversation JSONL (`exportToJsonlChat`, `{"messages":[...]}`)
 */

import type { ChatSession, StoredMessage } from "@cognia/agent-config-types"
import { parseMediaRef } from "@/lib/db/message-media"
import type { ChatImportOptions, ChatImportWarning, ImportedConversation } from "./types"

/**
 * Deterministic 64-bit FNV-1a pair encoded in base36 so re-importing the same
 * export file produces identical session and message IDs across runs.
 */
export function stableImportId(prefix: string, seed: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < seed.length; i++) {
    const code = seed.charCodeAt(i)
    h1 = Math.imul(h1 ^ code, 0x01000193)
    h2 = Math.imul(h2 ^ (code + i), 0x01000193 ^ 0x5bd1e995)
  }
  const part1 = (h1 >>> 0).toString(36).padStart(7, "0")
  const part2 = (h2 >>> 0).toString(36).padStart(7, "0")
  return `${prefix}${part1}${part2}`
}

/** Collect every `cognia-media:` sha256 hash referenced inside message parts. */
export function collectMediaRefsFromMessages(messages: readonly StoredMessage[]): Set<string> {
  const hashes = new Set<string>()
  const walk = (value: unknown) => {
    if (!value) return
    if (typeof value === "string") {
      const hash = parseMediaRef(value)
      if (hash) hashes.add(hash)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (typeof value === "object") {
      for (const v of Object.values(value as Record<string, unknown>)) walk(v)
    }
  }
  for (const m of messages) walk(m.parts)
  return hashes
}

// ---------------------------------------------------------------------------
// 1. Cognia Single-Session JSON (`cognia-next-1.0`)
// ---------------------------------------------------------------------------

interface CogniaJsonExport {
  version: string
  exportedAt?: string
  session: Partial<ChatSession> & { id?: string; title?: string }
  messages: Array<Partial<StoredMessage> & { role?: string; parts?: unknown[] }>
}

export function detectCogniaJson(data: unknown): data is CogniaJsonExport {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false
  const obj = data as Record<string, unknown>
  if (obj.version !== "cognia-next-1.0") return false
  if (!obj.session || typeof obj.session !== "object" || Array.isArray(obj.session)) return false
  return Array.isArray(obj.messages)
}

export async function parseCogniaJson(
  data: CogniaJsonExport,
  opts: ChatImportOptions = {}
): Promise<ImportedConversation[]> {
  const now = Date.now()
  const rawSession = data.session
  const title =
    (typeof rawSession.title === "string" && rawSession.title.trim()) ||
    stripExt(opts.sourceFileName) ||
    opts.defaultTitle ||
    "Imported Cognia conversation"

  const rawSessionId =
    typeof rawSession.id === "string" && rawSession.id.trim().length > 0
      ? rawSession.id.trim()
      : stableImportId(
          "s_cog_",
          `${title}:${rawSession.createdAt ?? ""}:${data.messages.length}:${opts.sourceFileName ?? ""}`
        )

  const createdAt =
    typeof rawSession.createdAt === "number" && Number.isFinite(rawSession.createdAt)
      ? rawSession.createdAt
      : (parseIsoMs(data.exportedAt) ?? now)
  const updatedAt =
    typeof rawSession.updatedAt === "number" && Number.isFinite(rawSession.updatedAt)
      ? rawSession.updatedAt
      : createdAt

  // Strip the device-local fields: an imported conversation must not bind to a
  // different machine's host registry, nor look for its source on that
  // machine's disk.
  const {
    hostBinding: _hostBinding,
    sharingAttempt: _sharingAttempt,
    importLocator: _importLocator,
    ...safeSession
  } = rawSession as ChatSession
  const messages: StoredMessage[] = []
  for (let i = 0; i < data.messages.length; i++) {
    const raw = data.messages[i]
    if (!raw || typeof raw !== "object") continue
    const role = normalizeRole(raw.role)
    const parts = Array.isArray(raw.parts) ? (raw.parts as StoredMessage["parts"]) : []
    if (parts.length === 0) continue
    const msgId =
      typeof raw.id === "string" && raw.id.trim().length > 0
        ? raw.id.trim()
        : stableImportId("m_cog_", `${rawSessionId}:${i}:${role}`)
    const msgCreatedAt =
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)
        ? raw.createdAt
        : createdAt + i
    messages.push({
      ...(raw as StoredMessage),
      id: msgId,
      sessionId: rawSessionId,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      role,
      parts,
      metadata: {
        ...((raw as StoredMessage).metadata ?? {}),
        importSourceOwned: true,
      },
      createdAt: msgCreatedAt,
    })
  }

  if (messages.length === 0) return []

  const session: ChatSession = {
    ...safeSession,
    id: rawSessionId,
    title,
    kind: safeSession.kind ?? "direct",
    createdAt,
    updatedAt: Math.max(updatedAt, messages[messages.length - 1]?.createdAt ?? updatedAt),
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
  }

  return [{ session, messages }]
}

// ---------------------------------------------------------------------------
// 2. Cognia JSONL (per-message archival OR per-conversation chat JSONL)
// ---------------------------------------------------------------------------

interface ArchivalJsonlRow {
  id?: string
  role: string
  createdAt?: number
  parts: StoredMessage["parts"]
  senderId?: string
  branchGroupId?: string
  branchIndex?: number
  branchOwnerId?: string
}

interface ChatJsonlRow {
  messages: Array<{ role: string; content: string }>
}

function parseJsonlLines(raw: string): { objects: unknown[]; invalidCount: number } {
  const lines = raw.split(/\r?\n/)
  const objects: unknown[] = []
  let invalidCount = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        objects.push(parsed)
      } else {
        invalidCount += 1
      }
    } catch {
      invalidCount += 1
    }
  }
  return { objects, invalidCount }
}

function isArchivalJsonlRow(obj: unknown): obj is ArchivalJsonlRow {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const rec = obj as Record<string, unknown>
  return typeof rec.role === "string" && Array.isArray(rec.parts)
}

function isChatJsonlRow(obj: unknown): obj is ChatJsonlRow {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false
  const rec = obj as Record<string, unknown>
  return (
    Array.isArray(rec.messages) &&
    rec.messages.every(
      (m) =>
        m &&
        typeof m === "object" &&
        typeof (m as Record<string, unknown>).role === "string" &&
        typeof (m as Record<string, unknown>).content === "string"
    )
  )
}

export function detectCogniaJsonl(data: unknown): data is string {
  if (typeof data !== "string") return false
  const trimmed = data.trim()
  if (!trimmed) return false
  const { objects } = parseJsonlLines(trimmed)
  if (objects.length === 0) return false
  return objects.some((o) => isArchivalJsonlRow(o) || isChatJsonlRow(o))
}

export async function parseCogniaJsonl(
  raw: string,
  opts: ChatImportOptions = {}
): Promise<ImportedConversation[]> {
  const { objects, invalidCount } = parseJsonlLines(raw)
  if (objects.length === 0) return []

  const archivalRows = objects.filter(isArchivalJsonlRow)
  const chatRows = objects.filter(isChatJsonlRow)
  const baseTitle = stripExt(opts.sourceFileName) || opts.defaultTitle || "Imported JSONL"
  const now = Date.now()
  const warnings: ChatImportWarning[] = []
  if (invalidCount > 0) {
    warnings.push({ code: "invalid-lines-skipped", count: invalidCount })
  }

  // Per-message archival JSONL → one conversation preserving branches & parts.
  if (archivalRows.length >= chatRows.length && archivalRows.length > 0) {
    const firstId = archivalRows[0]?.id ?? "0"
    const firstTs = archivalRows[0]?.createdAt ?? 0
    const sessionId = stableImportId(
      "s_jsonl_",
      `${opts.sourceFileName ?? baseTitle}:${firstId}:${firstTs}:${archivalRows.length}`
    )
    const messages: StoredMessage[] = archivalRows.map((row, idx) => {
      const metadata: Record<string, unknown> = { importSourceOwned: true }
      if (typeof row.branchGroupId === "string") metadata.branchGroupId = row.branchGroupId
      if (typeof row.branchIndex === "number") metadata.branchIndex = row.branchIndex
      if (typeof row.branchOwnerId === "string") metadata.branchOwnerId = row.branchOwnerId
      return {
        id:
          typeof row.id === "string" && row.id.trim().length > 0
            ? row.id.trim()
            : stableImportId("m_jsonl_", `${sessionId}:${idx}:${row.role}`),
        sessionId,
        ...(opts.projectId ? { projectId: opts.projectId } : {}),
        role: normalizeRole(row.role),
        parts: row.parts,
        ...(row.senderId ? { senderId: row.senderId } : {}),
        metadata,
        createdAt:
          typeof row.createdAt === "number" && Number.isFinite(row.createdAt)
            ? row.createdAt
            : now + idx,
      }
    })
    const createdAt = messages[0]?.createdAt ?? now
    const updatedAt = messages[messages.length - 1]?.createdAt ?? createdAt
    const session: ChatSession = {
      id: sessionId,
      title: baseTitle,
      kind: "direct",
      createdAt,
      updatedAt,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
    }
    return [{ session, messages, ...(warnings.length > 0 ? { warnings } : {}) }]
  }

  // Per-conversation interop JSONL (`{"messages":[{role,content}]}`) → one session per line.
  const out: ImportedConversation[] = []
  let emptySkipped = 0
  for (let lineIdx = 0; lineIdx < chatRows.length; lineIdx++) {
    const row = chatRows[lineIdx]!
    const nonEmpty = row.messages.filter((m) => m.content.trim().length > 0)
    if (nonEmpty.length === 0) {
      emptySkipped += 1
      continue
    }
    const firstUser = nonEmpty.find((m) => normalizeRole(m.role) === "user")?.content
    const title = firstUser
      ? truncate(firstUser.trim(), 50)
      : chatRows.length > 1
        ? `${baseTitle} (${lineIdx + 1})`
        : baseTitle
    const sessionId = stableImportId(
      "s_cjsonl_",
      `${opts.sourceFileName ?? baseTitle}:${lineIdx}:${nonEmpty[0]!.content.slice(0, 64)}:${nonEmpty.length}`
    )
    const messages: StoredMessage[] = nonEmpty.map((m, idx) => ({
      id: stableImportId("m_cjsonl_", `${sessionId}:${idx}:${m.role}:${m.content.slice(0, 64)}`),
      sessionId,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
      role: normalizeRole(m.role),
      parts: [{ type: "text", text: m.content }],
      metadata: { importSourceOwned: true },
      createdAt: now + lineIdx * 1000 + idx,
    }))
    const session: ChatSession = {
      id: sessionId,
      title,
      kind: "direct",
      createdAt: messages[0]!.createdAt,
      updatedAt: messages[messages.length - 1]!.createdAt,
      ...(opts.projectId ? { projectId: opts.projectId } : {}),
    }
    const lineWarnings: ChatImportWarning[] = []
    if (out.length === 0 && warnings.length > 0) lineWarnings.push(...warnings)
    out.push({
      session,
      messages,
      ...(lineWarnings.length > 0 ? { warnings: lineWarnings } : {}),
    })
  }
  if (emptySkipped > 0 && out.length > 0) {
    const first = out[0]!
    first.warnings = [
      ...(first.warnings ?? []),
      { code: "empty-conversations-skipped", count: emptySkipped },
    ]
  }
  return out
}

function normalizeRole(role: unknown): StoredMessage["role"] {
  if (role === "user" || role === "assistant" || role === "system") return role
  if (role === "human") return "user"
  return "assistant"
}

function stripExt(filename: string | undefined): string {
  if (!filename) return ""
  const base = filename.split(/[\\/]/).pop() ?? filename
  return base.replace(/(\.chat)?\.(json|jsonl|zip)$/i, "").trim()
}

function parseIsoMs(value: string | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}
