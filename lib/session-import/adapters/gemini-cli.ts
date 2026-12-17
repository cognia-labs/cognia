// Gemini CLI session-history source (ADR-0062, T3).
//
// On disk: `~/.gemini/tmp/<projectHash>/chats/*.jsonl` (JSONL). The first line is
// a metadata record { sessionId, projectHash, startTime, lastUpdated, summary?,
// directories, kind }; each following line is a MessageRecord:
//   { id, timestamp, content: Part[], type: "user"|"gemini"|"info"|"error",
//     toolCalls?: [{ id, name, args, result, status }], thoughts?, tokens?, model? }
// where a Part is { text } | { functionCall:{name,args} } | { functionResponse }.
// `$set`, `$rewindTo` and `$patch` (Gemini 0.72+: content and tool-result
// updates, removals and reordering) are replayed with the same
// insertion-ordered semantics as Gemini's recording service. Official JSON
// content-array exports are also accepted; unlike JSONL recordings they do not
// carry resumable metadata.

import { joinPath } from "@/lib/agents/instructions/paths"
import type { ImportedConversation } from "@/lib/data/importers/types"
import type { StoredMessage } from "@cognia/agent-config-types"
import { walkFiles } from "../fs"
import { everyBudget, mapBounded } from "../pacing"
import { buildImportedSessionGraph } from "../graph"
import { pickedFileLocator } from "../scan"
import { importedUsageMetadata } from "../usage"
import {
  buildMessage,
  buildSession,
  deriveTitle,
  filePart,
  importedSessionId,
  reasoningPart,
  textPart,
  toolPart,
} from "../to-parts"
import type {
  AgentSessionSourceAdapter,
  PickedSessionFile,
  SessionRef,
  SessionScanInput,
  SessionSummary,
} from "../types"

type Part = StoredMessage["parts"][number]

interface GeminiToolCall {
  id?: string
  name?: string
  args?: unknown
  result?: unknown
  status?: string
  agentId?: string
  displayName?: string
  description?: string
  resultDisplay?: unknown
  renderOutputAsMarkdown?: boolean
}
interface GeminiRecord {
  sessionId?: string
  directories?: string[]
  startTime?: string
  lastUpdated?: string
  summary?: string
  // Current Gemini records a versioned object; older exports used text.
  memoryScratchpad?: string | Record<string, unknown> | null
  kind?: "main" | "subagent"
  messages?: GeminiRecord[]
  // message record:
  id?: string
  timestamp?: string
  content?: unknown
  displayContent?: unknown
  type?: string
  toolCalls?: GeminiToolCall[]
  thoughts?: Array<{ description?: string; subject?: string; text?: string }>
  tokens?: {
    input?: number
    output?: number
    total?: number
    cached?: number
    thoughts?: number
    tool?: number
  }
  model?: string
}

interface GeminiSetRecord {
  $set: Partial<GeminiRecord>
}

interface GeminiRewindRecord {
  $rewindTo: string
}

/** One message's update inside a `$patch` record (Gemini `MessagePatch`). */
interface GeminiMessagePatch {
  id?: unknown
  content?: unknown
  toolCalls?: unknown
}

/** Gemini 0.72+ `MessagePatchRecord`: written when the chat history is edited. */
interface GeminiPatchRecord {
  $patch: GeminiMessagePatch & {
    updates?: unknown
    removeIds?: unknown
    orderIds?: unknown
  }
}

interface GeminiExportContent {
  role?: string
  parts?: unknown[]
}

const ACCEPTED = [".jsonl", ".json"]

/** Concatenate the `text` of a Gemini `Part[]` (functionCall/Response ignored). */
function partsText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((p) => p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string")
    .map((p) => (p as { text: string }).text)
    .join("")
}

function contentParts(content: unknown, fallbackToolId: string): Part[] {
  if (typeof content === "string") return content ? [textPart(content)] : []
  if (!Array.isArray(content)) return []
  const parts: Part[] = []
  for (let index = 0; index < content.length; index++) {
    const value = content[index]
    if (!value || typeof value !== "object") continue
    const item = value as Record<string, unknown>
    if (typeof item.text === "string" && item.text) {
      parts.push(textPart(item.text))
      continue
    }
    const inline = item.inlineData
    if (inline && typeof inline === "object") {
      const data = inline as { mimeType?: unknown; data?: unknown }
      if (typeof data.mimeType === "string" && typeof data.data === "string") {
        parts.push(
          filePart({ mediaType: data.mimeType, url: `data:${data.mimeType};base64,${data.data}` })
        )
      }
      continue
    }
    const file = item.fileData
    if (file && typeof file === "object") {
      const data = file as { mimeType?: unknown; fileUri?: unknown }
      if (typeof data.fileUri === "string") {
        parts.push(
          filePart({
            mediaType:
              typeof data.mimeType === "string" ? data.mimeType : "application/octet-stream",
            url: data.fileUri,
          })
        )
      }
      continue
    }
    const call = item.functionCall
    if (call && typeof call === "object") {
      const data = call as { name?: unknown; args?: unknown; id?: unknown }
      const name = typeof data.name === "string" ? data.name : "tool"
      parts.push(
        toolPart({
          name,
          toolCallId: typeof data.id === "string" ? data.id : `${fallbackToolId}-${index}`,
          input: data.args ?? {},
        })
      )
      continue
    }
    const response = item.functionResponse
    if (response && typeof response === "object") {
      const data = response as { name?: unknown; response?: unknown; id?: unknown }
      const name = typeof data.name === "string" ? data.name : "tool"
      parts.push(
        toolPart({
          name,
          toolCallId: typeof data.id === "string" ? data.id : `${fallbackToolId}-${index}`,
          input: {},
          output: data.response ?? {},
        })
      )
    }
  }
  return parts
}

function resultToOutput(result: unknown): unknown {
  if (typeof result === "string") return result
  if (Array.isArray(result)) return partsText(result)
  return result ?? ""
}

function thoughtsText(thoughts: GeminiRecord["thoughts"]): string {
  if (!Array.isArray(thoughts)) return ""
  return thoughts
    .map((t) => t.text || t.description || t.subject || "")
    .filter(Boolean)
    .join("\n")
}

function tsToMs(ts: string | undefined, fallback: number): number {
  if (!ts) return fallback
  const n = Date.parse(ts)
  return Number.isNaN(n) ? fallback : n
}

interface ParsedSession {
  originalSessionId: string
  cwd?: string
  model?: string
  title: string
  messages: StoredMessage[]
  createdAt: number
  updatedAt: number
  kind?: "main" | "subagent"
  memoryScratchpad?: string
  summary?: string
}

function isSetRecord(record: unknown): record is GeminiSetRecord {
  return Boolean(
    record &&
    typeof record === "object" &&
    "$set" in record &&
    (record as GeminiSetRecord).$set &&
    typeof (record as GeminiSetRecord).$set === "object"
  )
}

function isRewindRecord(record: unknown): record is GeminiRewindRecord {
  return Boolean(
    record &&
    typeof record === "object" &&
    typeof (record as GeminiRewindRecord).$rewindTo === "string"
  )
}

function isPatchRecord(record: unknown): record is GeminiPatchRecord {
  const patch = record && typeof record === "object" && (record as GeminiPatchRecord).$patch
  return Boolean(patch && typeof patch === "object")
}

/**
 * Apply one message patch the way Gemini's loader does: an unknown id is
 * ignored, `content` replaces the message content, and a tool-call patch only
 * replaces the `result` of a tool call the gemini message already records.
 */
function patchMessage(existing: GeminiRecord, patch: GeminiMessagePatch): GeminiRecord {
  let next = existing
  if ("content" in patch && patch.content !== undefined) next = { ...next, content: patch.content }
  if (Array.isArray(patch.toolCalls) && next.type === "gemini" && next.toolCalls) {
    const results = new Map<string, unknown>()
    for (const toolPatch of patch.toolCalls) {
      if (toolPatch && typeof toolPatch === "object" && "result" in toolPatch) {
        const { id, result } = toolPatch as { id?: unknown; result?: unknown }
        if (typeof id === "string") results.set(id, result)
      }
    }
    if (results.size > 0) {
      next = {
        ...next,
        toolCalls: next.toolCalls.map((call) =>
          call.id !== undefined && results.has(call.id)
            ? { ...call, result: results.get(call.id) }
            : call
        ),
      }
    }
  }
  return next
}

function replayGeminiRecording(content: string): GeminiRecord[] {
  const trimmed = content.trim()
  if (!trimmed) return []

  try {
    const whole = JSON.parse(trimmed) as unknown
    if (Array.isArray(whole)) return exportContentsToRecords(whole as GeminiExportContent[])
    if (whole && typeof whole === "object" && Array.isArray((whole as GeminiRecord).messages)) {
      const record = whole as GeminiRecord
      return [{ ...record, messages: undefined }, ...(record.messages ?? [])]
    }
  } catch {
    // JSONL is intentionally not valid as one JSON document.
  }

  const metadata: GeminiRecord = {}
  const messages = new Map<string, GeminiRecord>()
  const orderedIds: string[] = []
  const positions = new Map<string, number>()
  const put = (id: string, value: GeminiRecord) => {
    if (!messages.has(id)) {
      positions.set(id, orderedIds.length)
      orderedIds.push(id)
    }
    messages.set(id, value)
  }
  const truncate = (from: number) => {
    while (orderedIds.length > from) {
      const id = orderedIds.pop()!
      messages.delete(id)
      positions.delete(id)
    }
  }
  const reindex = () => {
    positions.clear()
    orderedIds.forEach((id, index) => positions.set(id, index))
  }
  const applyPatch = (patch: GeminiMessagePatch) => {
    if (typeof patch.id !== "string") return
    const existing = messages.get(patch.id)
    if (existing) messages.set(patch.id, patchMessage(existing, patch))
  }
  const replayPatch = (patch: GeminiPatchRecord["$patch"]) => {
    applyPatch(patch)
    if (Array.isArray(patch.updates)) {
      for (const update of patch.updates) {
        if (update && typeof update === "object") applyPatch(update as GeminiMessagePatch)
      }
    }
    if (Array.isArray(patch.removeIds)) {
      const removed = new Set(
        patch.removeIds.filter((id): id is string => typeof id === "string" && messages.has(id))
      )
      if (removed.size > 0) {
        for (const id of removed) messages.delete(id)
        const kept = orderedIds.filter((id) => !removed.has(id))
        orderedIds.length = 0
        orderedIds.push(...kept)
        reindex()
      }
    }
    if (Array.isArray(patch.orderIds)) {
      // Messages the order does not name keep their place as a prefix; the
      // named ones follow in the given order (Gemini's loader).
      const ordered = [
        ...new Set(
          patch.orderIds.filter((id): id is string => typeof id === "string" && messages.has(id))
        ),
      ]
      const named = new Set(ordered)
      const prefix = orderedIds.filter((id) => !named.has(id))
      orderedIds.length = 0
      orderedIds.push(...prefix, ...ordered)
      reindex()
    }
  }
  let anonymousIndex = 0
  for (const line of content.split("\n")) {
    const lineText = line.trim()
    if (!lineText) continue
    let record: unknown
    try {
      record = JSON.parse(lineText)
    } catch {
      continue
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) continue
    if (isRewindRecord(record)) {
      truncate(positions.get(record.$rewindTo) ?? 0)
      continue
    }
    if (isPatchRecord(record)) {
      replayPatch(record.$patch)
      continue
    }
    if (isSetRecord(record)) {
      const update = record.$set
      if (Array.isArray(update.messages)) {
        truncate(0)
        for (const message of update.messages) {
          if (!message || typeof message !== "object") continue
          const id = message.id || `anonymous-${anonymousIndex++}`
          put(id, message)
        }
      }
      Object.assign(metadata, { ...update, messages: undefined })
      continue
    }
    const value = record as GeminiRecord
    if (value.type) {
      const id = value.id || `anonymous-${anonymousIndex++}`
      put(id, value)
    } else {
      Object.assign(metadata, value)
    }
  }
  return [metadata, ...orderedIds.map((id) => messages.get(id)!)]
}

function exportContentsToRecords(contents: GeminiExportContent[]): GeminiRecord[] {
  return contents
    .filter((content) => content && typeof content === "object")
    .map((content, index) => ({
      id: `export-${index}`,
      type: content.role === "model" ? "gemini" : "user",
      content: content.parts ?? [],
    }))
}

export function parseGeminiChat(
  content: string,
  locatorId: string,
  projectId?: string
): ParsedSession {
  const records = replayGeminiRecording(content)

  let sessionId = ""
  let cwd: string | undefined
  let model: string | undefined
  let firstUserText = ""
  let createdAt = 0
  let updatedAt = 0
  let kind: ParsedSession["kind"]
  let memoryScratchpad: string | undefined
  let summary: string | undefined
  const messages: StoredMessage[] = []
  let counter = 0
  const finalId = () => importedSessionId("gemini-cli", sessionId || locatorId)

  for (const rec of records) {
    if (rec.sessionId && !sessionId) sessionId = rec.sessionId
    if (rec.directories?.[0]) cwd = rec.directories[0]
    if (rec.model) model = rec.model
    if (rec.kind) kind = rec.kind
    if (rec.memoryScratchpad !== undefined) {
      memoryScratchpad =
        typeof rec.memoryScratchpad === "string"
          ? rec.memoryScratchpad
          : rec.memoryScratchpad &&
              typeof rec.memoryScratchpad === "object" &&
              !Array.isArray(rec.memoryScratchpad)
            ? JSON.stringify(rec.memoryScratchpad, null, 2)
            : undefined
    }
    if (rec.summary !== undefined) summary = rec.summary
    const ms = tsToMs(rec.timestamp || rec.startTime || rec.lastUpdated, updatedAt || Date.now())
    if (rec.timestamp || rec.startTime || rec.lastUpdated) {
      if (!createdAt) createdAt = ms
      updatedAt = Math.max(updatedAt, ms)
    }

    if (rec.type === "user") {
      const text = partsText(rec.content)
      if (!firstUserText) firstUserText = text
      const parts = contentParts(rec.displayContent ?? rec.content, rec.id || `user-${counter}`)
      if (parts.length === 0) continue
      messages.push(
        buildMessage({
          sessionId: finalId(),
          projectId,
          index: counter++,
          role: "user",
          parts,
          createdAt: ms,
        })
      )
      continue
    }

    if (rec.type === "gemini") {
      const parts: Part[] = []
      const thoughts = thoughtsText(rec.thoughts)
      if (thoughts) parts.push(reasoningPart(thoughts))
      parts.push(...contentParts(rec.displayContent ?? rec.content, rec.id || `gemini-${counter}`))
      for (const tc of rec.toolCalls ?? []) {
        const isError = tc.status === "error"
        const hasResult = tc.result !== undefined || isError
        const tool = toolPart({
          name: tc.name || "tool",
          toolCallId: tc.id || `call-${counter}-${parts.length}`,
          input: tc.args ?? {},
          ...(hasResult ? { output: resultToOutput(tc.result), isError } : {}),
        }) as Part & Record<string, unknown>
        if (tc.agentId) tool.agentId = tc.agentId
        if (tc.displayName) tool.displayName = tc.displayName
        if (tc.description) tool.description = tc.description
        if (tc.resultDisplay !== undefined) tool.resultDisplay = tc.resultDisplay
        if (tc.renderOutputAsMarkdown !== undefined) {
          tool.renderOutputAsMarkdown = tc.renderOutputAsMarkdown
        }
        parts.push(tool)
      }
      if (parts.length === 0) continue
      const usage = rec.tokens
        ? {
            ...importedUsageMetadata(
              {
                inputTokens: rec.tokens.input ?? 0,
                outputTokens: rec.tokens.output ?? 0,
                cacheReadInputTokens: rec.tokens.cached,
                reasoningTokens: rec.tokens.thoughts,
              },
              model
            ),
            geminiTokens: { tool: rec.tokens.tool, total: rec.tokens.total },
          }
        : model
          ? importedUsageMetadata({}, model)
          : undefined
      messages.push(
        buildMessage({
          sessionId: finalId(),
          projectId,
          index: counter++,
          role: "assistant",
          parts,
          createdAt: ms,
          ...(usage ? { metadata: usage } : {}),
        })
      )
      continue
    }

    if (rec.type === "info" || rec.type === "error" || rec.type === "warning") {
      const text = partsText(rec.content)
      if (!text) continue
      messages.push(
        buildMessage({
          sessionId: finalId(),
          projectId,
          index: counter++,
          role: "system",
          parts: [textPart(text)],
          createdAt: ms,
        })
      )
    }
  }

  const now = Date.now()
  return {
    originalSessionId: sessionId || locatorId,
    cwd,
    model,
    title: deriveTitle(firstUserText, "Gemini CLI session"),
    messages,
    createdAt: createdAt || now,
    updatedAt: updatedAt || now,
    kind,
    memoryScratchpad,
    summary,
  }
}

function summarize(parsed: ParsedSession, locator: string): SessionSummary {
  return {
    ref: { sourceId: "gemini-cli", originalSessionId: parsed.originalSessionId, locator },
    title: parsed.title,
    sourceId: "gemini-cli",
    messageCount: parsed.messages.length,
    updatedAt: parsed.updatedAt,
    cwd: parsed.cwd,
    relationKind: parsed.kind === "subagent" ? "subagent" : undefined,
    sourceVersion: geminiCliSessionSource.verifiedVersion,
  }
}

function inferParentNativeSessionId(locator: string, parsed: ParsedSession): string | undefined {
  if (parsed.kind !== "subagent") return undefined
  const normalized = locator.replace(/\\/g, "/")
  const pieces = normalized.split("/").filter(Boolean)
  return pieces.length > 1 ? pieces[pieces.length - 2] : undefined
}

function toConversation(parsed: ParsedSession, locator: string): ImportedConversation {
  const id = importedSessionId("gemini-cli", parsed.originalSessionId)
  const parentNativeSessionId = inferParentNativeSessionId(locator, parsed)
  const session = buildSession({
    id,
    title: parsed.title,
    model: parsed.model,
    workingDir: parsed.cwd,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    seedMessages: parsed.messages,
    kind: parsed.kind === "subagent" ? "subagent" : "direct",
    suppressSeed: parsed.kind === "subagent",
  })
  session.importRuntimeBinding = {
    presetId: "gemini-cli",
    nativeSessionId: parsed.originalSessionId,
    cwd: parsed.cwd,
  }
  if (parsed.memoryScratchpad) session.scratchpad = parsed.memoryScratchpad
  if (parsed.summary) {
    session.importCanonicalState = {
      history: [
        {
          historyId: `summary:${parsed.originalSessionId}`,
          kind: "compaction",
          summary: parsed.summary,
        },
      ],
    }
  }
  if (parentNativeSessionId) {
    session.parentSessionId = importedSessionId("gemini-cli", parentNativeSessionId)
    session.importRelation = {
      kind: "subagent",
      parentNativeSessionId,
    }
  }
  return { session, messages: parsed.messages }
}

function isAcceptedFile(name: string): boolean {
  const lower = name.toLowerCase()
  return ACCEPTED.some((extension) => lower.endsWith(extension))
}

interface PickedCorpus {
  byPath: Map<string, ParsedSession>
  children: Map<string, Array<{ path: string; parsed: ParsedSession }>>
}

const pickedCorpora = new WeakMap<SessionScanInput, Promise<PickedCorpus>>()

function pickedCorpus(input: SessionScanInput): Promise<PickedCorpus> {
  const cached = pickedCorpora.get(input)
  if (cached) return cached
  const pending = (async () => {
    const byPath = new Map<string, ParsedSession>()
    const children: PickedCorpus["children"] = new Map()
    const pace = everyBudget()
    const pickedFiles = input.pickedFiles ?? []
    for (let index = 0; index < pickedFiles.length; index += 1) {
      const file = pickedFiles[index]!
      if (!isAcceptedFile(file.name)) continue
      await pace()
      const locator = pickedFileLocator(file, index, pickedFiles)
      const parsed = parseGeminiChat(file.content, locator)
      if (!byPath.has(locator)) byPath.set(locator, parsed)
      const parent = inferParentNativeSessionId(locator, parsed)
      if (parent) {
        const siblings = children.get(parent) ?? []
        siblings.push({ path: locator, parsed })
        children.set(parent, siblings)
      }
    }
    return { byPath, children }
  })()
  pickedCorpora.set(input, pending)
  void pending.catch(() => pickedCorpora.delete(input))
  return pending
}

export const geminiCliSessionSource: AgentSessionSourceAdapter = {
  id: "gemini-cli",
  displayName: "Gemini CLI",
  labelKey: "gemini-cli",
  // Captured with the official recorder and independently loaded by upstream
  // (scripts/smoke/gemini-history-smoke.ts); v0.74.0 chatRecordingService.ts
  // is byte-identical to v0.72.0 (sha256 27c6da526bf46a97...).
  verifiedVersion: "0.74.0",
  verifiedAt: "2026-12-16",
  acceptedExtensions: ACCEPTED,

  // `roots.geminiDir` first: it comes from the Rust resolver, which is the one
  // place in the app allowed to know where a vendor's tree really lives. This
  // adapter used to join onto a bare `home` — one of only two that still did.
  scanRoots(home, roots) {
    const base = roots?.geminiDir || (home ? joinPath(home, ".gemini") : "")
    return base ? [joinPath(base, "tmp")] : []
  },

  detect(files: PickedSessionFile[]) {
    if (files.length === 0) return "no"
    const hinted = files.filter((f) => f.path.replace(/\\/g, "/").includes(".gemini/tmp"))
    if (hinted.length > 0) return hinted.length === files.length ? "match" : "maybe"
    const looks = files.some((f) => {
      try {
        const whole: unknown = JSON.parse(f.content)
        if (Array.isArray(whole)) {
          return (
            whole.length > 0 &&
            whole.every(
              (entry) =>
                entry &&
                (entry.role === "user" || entry.role === "model") &&
                Array.isArray(entry.parts)
            )
          )
        }
        if (whole && typeof whole === "object" && "messages" in whole) {
          const rec = whole as GeminiRecord & { projectHash?: unknown }
          if (
            typeof rec.sessionId === "string" &&
            Array.isArray(rec.messages) &&
            (typeof rec.projectHash === "string" ||
              rec.messages.some((message) => message?.type === "gemini"))
          )
            return true
        }
      } catch {
        // Fall through to the JSONL metadata header.
      }
      const first = f.content.split("\n").find((l) => l.trim())
      if (!first) return false
      try {
        const rec = JSON.parse(first) as GeminiRecord
        if (!rec || typeof rec.sessionId !== "string") return false
        if ("projectHash" in rec) return true
        // Nested recordings may omit the project hash. Their metadata and
        // direct Gemini content records still distinguish them from other JSONL.
        if (rec.kind === "subagent" || rec.kind === "main") {
          return f.content.split("\n").some((line) => {
            try {
              const row = JSON.parse(line) as GeminiRecord | null
              return (row?.type === "user" || row?.type === "gemini") && Array.isArray(row.content)
            } catch {
              return false
            }
          })
        }
        return false
      } catch {
        return false
      }
    })
    return looks ? "maybe" : "no"
  },

  async listSessions(input: SessionScanInput) {
    if (input.pickedFiles?.length) {
      const picked = input.pickedFiles
      return picked
        .flatMap((f, index) => {
          if (!isAcceptedFile(f.name)) return []
          const locator = pickedFileLocator(f, index, picked)
          return [summarize(parseGeminiChat(f.content, f.name), locator)]
        })
        .filter((s) => s.messageCount > 0 && s.relationKind !== "subagent")
    }
    const summaries: SessionSummary[] = []
    for (const root of this.scanRoots(input.home, input.roots)) {
      const files = await walkFiles(input.fs, root, isAcceptedFile)
      const scanned = await mapBounded(files, 8, async (file) => {
        try {
          const parsed = parseGeminiChat(await input.fs.readTextFile(file), file)
          const summary = summarize(parsed, file)
          if (parsed.messages.length > 0 && summary.relationKind !== "subagent") {
            return summary
          }
        } catch {
          // Skip unreadable chat.
        }
        return undefined
      })
      for (const summary of scanned) if (summary) summaries.push(summary)
    }
    return summaries.sort((a, b) => b.updatedAt - a.updatedAt)
  },

  async parseSession(ref: SessionRef, input: SessionScanInput) {
    // A single picked history has no sibling corpus to index. Avoid retaining
    // and cloning a second complete copy of a long conversation.
    if (input.pickedFiles?.length === 1) {
      const file = input.pickedFiles[0]
      const locator = pickedFileLocator(file, 0, input.pickedFiles)
      return toConversation(
        parseGeminiChat(
          locator === ref.locator || file.path === ref.locator ? file.content : "",
          ref.locator
        ),
        ref.locator
      )
    }
    if (input.pickedFiles?.length) {
      const corpus = await pickedCorpus(input)
      const parsed = corpus.byPath.get(ref.locator) ?? parseGeminiChat("", ref.locator)
      const conversation = toConversation(structuredClone(parsed), ref.locator)
      if (parsed.kind !== "subagent") {
        const nested = (corpus.children.get(parsed.originalSessionId) ?? [])
          .filter((child) => child.path !== ref.locator)
          .map((child) => toConversation(structuredClone(child.parsed), child.path))
        if (nested.length) conversation.nested = nested
      }
      return conversation
    }
    const content = await input.fs.readTextFile(ref.locator)
    const parsed = parseGeminiChat(content, ref.locator)
    const conversation = toConversation(parsed, ref.locator)
    const nested: ImportedConversation[] = []
    if (parsed.kind !== "subagent") {
      {
        const chatDir = ref.locator.replace(/[\\/][^\\/]+$/, "")
        const childDir = joinPath(chatDir, parsed.originalSessionId)
        if (await input.fs.exists(childDir)) {
          const childFiles = await walkFiles(input.fs, childDir, isAcceptedFile)
          for (const file of childFiles) {
            try {
              const child = parseGeminiChat(await input.fs.readTextFile(file), file)
              if (child.kind === "subagent") nested.push(toConversation(child, file))
            } catch {
              // Keep a readable parent even when one child artifact is corrupt.
            }
          }
        }
      }
    }
    return nested.length > 0 ? { ...conversation, nested } : conversation
  },
  async parseGraph(ref: SessionRef, input: SessionScanInput) {
    return buildImportedSessionGraph(await this.parseSession(ref, input), {
      sourceRuntime: this.id,
      sourceVersion: this.verifiedVersion,
      verifiedAt: this.verifiedAt,
      importFidelity: "structured",
    })
  },
}
