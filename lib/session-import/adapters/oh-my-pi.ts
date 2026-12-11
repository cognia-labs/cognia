/**
 * Oh My Pi (`oh-my-pi`) session-history source (#19).
 *
 * Reads OMP's JSONL DAG format (versions 1–3) stored under
 * `~/.omp/agent/sessions`, XDG `$XDG_DATA_HOME/omp/[profiles/<p>/]sessions`
 * (`~/.local/share/omp/...`), or `$PI_CODING_AGENT_SESSION_DIR` /
 * `$OMP_PROFILE` / `$PI_CONFIG_DIR` via `VendorRoots`.
 *
 * Kept self-contained in `lib/session-import` without pulling in the
 * unregistered `@cognia/agent-omp` RPC package.
 */

import type { ImportedConversation } from "@/lib/data/importers/types"
import type {
  CanonicalHistoryEvent,
  CanonicalSessionGoal,
  CanonicalSessionRelationKind,
  SessionLossEntry,
} from "@cognia/agent-config-types/canonical-session"
import type {
  HistoryMessage,
  HistoryPart,
  HistoryToolPart,
  HistoryUsage,
  ParsedHistorySession,
} from "@cognia/agent-contracts/history"
import {
  deriveTitle,
  historyFile,
  historyReasoning,
  historyText,
  historyTool,
  stringifyToolResult,
} from "@cognia/agent-runtime-kit/history"
import { linearizeActiveLeaf } from "@cognia/agent-runtime-kit/history-dag"
import { joinPath } from "@/lib/agents/instructions/paths"
import { conversationToCanonical, type SessionCodec } from "../codec-types"
import { buildImportedSessionGraph } from "../graph"
import { historyMessagesToStored, historySummaryToSessionSummary } from "../history-to-stored"
import { findPickedFile, scanFileSummaries } from "../scan"
import { buildSession, importedSessionId } from "../to-parts"
import type {
  AgentSessionSourceAdapter,
  PickedSessionFile,
  SessionDetectVerdict,
  SessionRef,
  SessionScanInput,
  SessionSummary,
} from "../types"

export const OH_MY_PI_SOURCE_ID = "oh-my-pi"
const VERIFIED_VERSION = "18.22.2"
const VERIFIED_AT = "2026-11-18"
const SUPPORTED_VERSIONS = new Set([1, 2, 3])
const OMP_DISTINCTIVE_TYPES = new Set([
  "title",
  "title_change",
  "mode_change",
  "reset_boundary",
  "session_init",
  "model_usage",
])
const OMP_DISTINCTIVE_ROLES = new Set([
  "bashExecution",
  "pythonExecution",
  "custom",
  "hookMessage",
  "fileMention",
])
const SYSTEM_LIKE_MESSAGE_ROLES = new Set([
  "custom",
  "hookMessage",
  "developer",
  "branchSummary",
  "compactionSummary",
])
const BLOB_SHA256_RE = /^blob:sha256:([0-9a-f]{64})$/i

type RecordValue = Record<string, unknown>

function asRecord(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as RecordValue) : {}
}

function asStr(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asTime(value: unknown, fallback = 0): number {
  const n = typeof value === "number" ? value : Date.parse(asStr(value) ?? "")
  return Number.isFinite(n) && Math.abs(n) <= 8_640_000_000_000_000 ? n : fallback
}

function asNum(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && nOrZero(value) >= 0 ? value : 0
}

function nOrZero(value: number): number {
  return value
}

function normalizeSep(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "")
}

function isOmpNativePath(normalizedPath: string): boolean {
  return /(?:^|\/)(?:\.omp|omp\/(?:sessions|profiles))(?:\/|$)/.test(normalizedPath)
}

function parseParentId(value: unknown): string | undefined {
  const p = asStr(value)
  if (!p) return undefined
  if (!/[\\/]/.test(p)) return p
  const name = p
    .split(/[\\/]/)
    .pop()
    ?.replace(/\.jsonl$/i, "")
  return name?.includes("_") ? name.slice(name.lastIndexOf("_") + 1) : name
}

function resolveHeaderRelation(header: RecordValue): {
  relationKind?: CanonicalSessionRelationKind
  parentNativeSessionId?: string
} {
  const continuationParent = parseParentId(header.continuationOf)
  if (continuationParent) {
    return {
      relationKind: "continuation",
      parentNativeSessionId: continuationParent,
    }
  }
  if (asStr(header.continuationOf)?.trim()) {
    return {
      relationKind: "continuation",
      ...(parseParentId(header.parentSession)
        ? { parentNativeSessionId: parseParentId(header.parentSession) }
        : {}),
    }
  }
  const forkParent = parseParentId(header.parentSession)
  if (forkParent) {
    return {
      relationKind: "fork",
      parentNativeSessionId: forkParent,
    }
  }
  return {}
}

function parseUsage(value: unknown): HistoryUsage | undefined {
  const u = asRecord(value)
  if (!Object.keys(u).length) return undefined
  const cost = asRecord(u.cost).total ?? u.cost
  return {
    inputTokens: asNum(u.input),
    outputTokens: asNum(u.output),
    cacheReadInputTokens: asNum(u.cacheRead),
    cacheCreationInputTokens: asNum(u.cacheWrite),
    ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0
      ? { totalCostUsd: cost }
      : {}),
    ...(typeof u.reasoning === "number" ? { reasoningTokens: asNum(u.reasoning) } : {}),
  }
}

interface ParsedFile {
  header: RecordValue
  entries: RecordValue[]
  title?: string
  corruptLines: number
  version: number
}

function parseOmpJsonl(content: string): ParsedFile {
  const entries: RecordValue[] = []
  let header: RecordValue | undefined
  let title: string | undefined
  let corruptLines = 0
  for (const line of content.split("\n")) {
    if (!line.trim()) continue
    try {
      const value: unknown = JSON.parse(line)
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        corruptLines++
        continue
      }
      const row = value as RecordValue
      if (row.type === "title") {
        title = asStr(row.title)
        continue
      }
      if (row.type === "session") {
        if (!header) header = row
        else corruptLines++
        continue
      }
      entries.push(row)
    } catch {
      corruptLines++
    }
  }
  if (!header) throw new Error("Missing oh-my-pi session header")
  const version = header.version ?? 1
  if (typeof version !== "number" || !SUPPORTED_VERSIONS.has(version)) {
    throw new Error(`Unsupported oh-my-pi session version: ${String(version)}`)
  }
  return { header, entries, title, corruptLines, version }
}

function hasOmpDistinctiveMarkers(parsed: ParsedFile): boolean {
  if (
    parsed.title !== undefined ||
    "continuationOf" in parsed.header ||
    "additionalDirectories" in parsed.header
  ) {
    return true
  }
  return parsed.entries.some((entry) => {
    if (OMP_DISTINCTIVE_TYPES.has(asStr(entry.type) ?? "")) return true
    if ("activeLeafId" in entry) return true
    const msg = asRecord(entry.message)
    if (OMP_DISTINCTIVE_ROLES.has(asStr(msg.role) ?? "")) return true
    if (
      Array.isArray(msg.content) &&
      msg.content.some((block) => asStr(asRecord(block).data)?.startsWith("blob:") === true)
    ) {
      return true
    }
    return false
  })
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => {
      const b = asRecord(block)
      return asStr(b.text) ?? ""
    })
    .filter(Boolean)
    .join("\n")
}

interface DagNode {
  uuid: string
  parentUuid: string | null
  timestamp?: string
  entry: RecordValue
}

function walkChain(leaf: DagNode | undefined, byId: ReadonlyMap<string, DagNode>): DagNode[] {
  const chain: DagNode[] = []
  const visited = new Set<string>()
  let cur = leaf
  while (cur && !visited.has(cur.uuid)) {
    visited.add(cur.uuid)
    chain.push(cur)
    cur = cur.parentUuid ? byId.get(cur.parentUuid) : undefined
  }
  return chain.reverse()
}

/**
 * Resolve active and alternate branches per upstream OMP `resolveActiveLeafId`
 * (`packages/coding-agent/src/session/session-entries.ts`):
 * - If the last entry carries `activeLeafId === null`, the active branch is empty.
 * - If the last entry carries `activeLeafId: "<id>"` matching a known entry, that
 *   entry (even an internal node) is the active leaf.
 * - Otherwise fall back to `linearizeActiveLeaf` (newest timestamp, breaking ties
 *   by last-appended order).
 */
function linearizeEntries(entries: RecordValue[]): {
  active: RecordValue[]
  alternateBranches: Array<{ leafId: string; entries: RecordValue[] }>
} {
  const hasIds = entries.some((e) => typeof e.id === "string")
  if (!hasIds) {
    return { active: entries, alternateBranches: [] }
  }
  const nodes: DagNode[] = entries.map((e, i) => ({
    uuid: asStr(e.id) ?? `line-${i}`,
    parentUuid: asStr(e.parentId) ?? null,
    timestamp: asStr(e.timestamp),
    entry: e,
  }))
  const byId = new Map(nodes.map((n) => [n.uuid, n]))
  const lastRaw = entries.at(-1)
  let activeNodes: DagNode[]
  let activeLeafId: string | null
  if (lastRaw && "activeLeafId" in lastRaw) {
    if (lastRaw.activeLeafId === null) {
      activeNodes = []
      activeLeafId = null
    } else if (typeof lastRaw.activeLeafId === "string" && byId.has(lastRaw.activeLeafId)) {
      const leaf = byId.get(lastRaw.activeLeafId)!
      activeNodes = walkChain(leaf, byId)
      activeLeafId = leaf.uuid
    } else {
      activeNodes = linearizeActiveLeaf(nodes)
      activeLeafId = activeNodes.at(-1)?.uuid ?? null
    }
  } else {
    activeNodes = linearizeActiveLeaf(nodes)
    activeLeafId = activeNodes.at(-1)?.uuid ?? null
  }

  const parents = new Set<string>()
  for (const n of nodes) {
    if (n.parentUuid && byId.has(n.parentUuid)) parents.add(n.parentUuid)
  }
  const alternateLeaves = nodes.filter((n) => !parents.has(n.uuid) && n.uuid !== activeLeafId)
  const alternateBranches = alternateLeaves.map((leaf) => ({
    leafId: leaf.uuid,
    entries: walkChain(leaf, byId).map((n) => n.entry),
  }))

  return {
    active: activeNodes.map((n) => n.entry),
    alternateBranches,
  }
}

function collectBlobDigests(content: string): Set<string> {
  const digests = new Set<string>()
  const pattern = /"blob:sha256:([0-9a-f]{64})"/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(content)) !== null) {
    digests.add(match[1]!.toLowerCase())
  }
  return digests
}

function candidateBlobDirs(locator: string, input: SessionScanInput): string[] {
  const dirs: string[] = []
  const push = (dir: string | undefined) => {
    if (!dir) return
    const norm = normalizeSep(dir)
    if (norm && !dirs.includes(norm)) dirs.push(norm)
  }
  const normalizedLocator = normalizeSep(locator)
  const sessionsMarker = "/sessions/"
  const idx = normalizedLocator.lastIndexOf(sessionsMarker)
  if (idx > 0) {
    const parent = normalizedLocator.slice(0, idx)
    push(joinPath(parent, "blobs"))
    const profileIdx = parent.lastIndexOf("/profiles/")
    if (profileIdx > 0) push(joinPath(parent.slice(0, profileIdx), "blobs"))
  }
  if (input.roots?.ompSessionDir) {
    const ompSess = normalizeSep(input.roots.ompSessionDir)
    if (ompSess.endsWith("/sessions")) {
      const parent = ompSess.slice(0, -"/sessions".length)
      push(joinPath(parent, "blobs"))
      const profileIdx = parent.lastIndexOf("/profiles/")
      if (profileIdx > 0) push(joinPath(parent.slice(0, profileIdx), "blobs"))
    }
  }
  if (input.roots?.ompAgentDir) push(joinPath(input.roots.ompAgentDir, "blobs"))
  if (input.home) {
    push(joinPath(input.home, ".local/share/omp/blobs"))
    push(joinPath(input.home, ".omp/agent/blobs"))
  }
  return dirs
}

async function resolveExternalBlobs(
  content: string,
  locator: string,
  input: SessionScanInput
): Promise<ReadonlyMap<string, string>> {
  const resolved = new Map<string, string>()
  if (!input.fs.readBlobBase64) return resolved
  const digests = collectBlobDigests(content)
  if (digests.size === 0) return resolved
  const dirs = candidateBlobDirs(locator, input)
  for (const digest of digests) {
    for (const dir of dirs) {
      const base64 = await input.fs.readBlobBase64(joinPath(dir, digest)).catch(() => null)
      if (base64) {
        resolved.set(`blob:sha256:${digest}`, base64)
        break
      }
    }
  }
  return resolved
}

function buildBranchSession(
  header: RecordValue,
  branchEntries: RecordValue[],
  fileTitle: string | undefined,
  corruptLines: number,
  fallbackId: string,
  blobs?: ReadonlyMap<string, string>
): ParsedHistorySession {
  const losses: SessionLossEntry[] = []
  if (corruptLines > 0) {
    losses.push({
      path: "jsonl.corruptLines",
      kind: "dropped",
      detail: `Skipped ${corruptLines} unreadable JSONL line(s).`,
    })
  }
  const additionalDirs = Array.isArray(header.additionalDirectories)
    ? header.additionalDirectories.filter(
        (dir): dir is string => typeof dir === "string" && dir.trim().length > 0
      )
    : []
  if (additionalDirs.length > 0) {
    losses.push({
      path: "header.additionalDirectories",
      kind: "dropped",
      detail: `Single-root session model omitted ${additionalDirs.length} additional workspace director${additionalDirs.length === 1 ? "y" : "ies"}: ${additionalDirs.join(", ")}.`,
    })
  }

  const createdAt = asTime(header.timestamp)
  let updatedAt = createdAt
  let model = asStr(header.model)
  let currentTitle = fileTitle ?? asStr(header.title)
  const messages: HistoryMessage[] = []
  const history: CanonicalHistoryEvent[] = []
  const goals: CanonicalSessionGoal[] = []
  const pendingTools = new Map<string, HistoryToolPart>()
  let sawSessionInit = false
  let droppedModeChanges = 0
  let resetBoundariesCount = 0
  let resetClearedMessages = 0

  const resolveImageBlock = (block: RecordValue): HistoryPart | null => {
    const rawData = asStr(block.data)
    if (!rawData) return null
    const mimeType = asStr(block.mimeType) ?? "image/png"
    if (rawData.startsWith("blob:")) {
      const normalizedRef = BLOB_SHA256_RE.test(rawData) ? rawData.toLowerCase() : rawData
      const resolvedBase64 = blobs?.get(normalizedRef) ?? blobs?.get(rawData)
      if (!resolvedBase64) {
        losses.push({
          path: "entries.image.blob",
          kind: "dropped",
          detail: `Externalized oh-my-pi image (${rawData.slice(0, 28)}…) could not be resolved from the blob store.`,
        })
        return null
      }
      return historyFile({
        url: `data:${mimeType};base64,${resolvedBase64}`,
        mediaType: mimeType,
        filename: asStr(block.name) ?? "image",
      })
    }
    return historyFile({
      url: rawData.startsWith("data:") ? rawData : `data:${mimeType};base64,${rawData}`,
      mediaType: mimeType,
      filename: asStr(block.name) ?? "image",
    })
  }

  const extractContentParts = (content: unknown): HistoryPart[] => {
    if (typeof content === "string") {
      return content ? [historyText(content)] : []
    }
    if (!Array.isArray(content)) return []
    const parts: HistoryPart[] = []
    for (const raw of content) {
      const block = asRecord(raw)
      if (block.type === "text" && typeof block.text === "string" && block.text) {
        parts.push(historyText(block.text))
      } else if (block.type === "image") {
        const imagePart = resolveImageBlock(block)
        if (imagePart) parts.push(imagePart)
      }
    }
    return parts
  }

  for (const entry of branchEntries) {
    const ts = asTime(entry.timestamp, updatedAt)
    if (ts > updatedAt) updatedAt = ts

    if (entry.type === "title_change" && fileTitle === undefined) {
      currentTitle = asStr(entry.title) ?? currentTitle
      continue
    }
    if (entry.type === "model_change") {
      const provider = asStr(entry.provider)
      const modelId = asStr(entry.modelId) ?? asStr(entry.model)
      if (modelId) model = provider ? `${provider}/${modelId}` : modelId
      continue
    }
    if (entry.type === "reset_boundary") {
      resetBoundariesCount++
      for (const prior of messages) {
        if (prior.annotations?.contextCleared !== true) {
          prior.annotations = { ...prior.annotations, contextCleared: true }
          resetClearedMessages++
        }
      }
      history.push({
        historyId: asStr(entry.id) ?? `reset-${history.length}`,
        kind: "rewind",
        ...(asStr(entry.timestamp) ? { at: asStr(entry.timestamp) } : {}),
        summary: "Context cleared (/clear)",
      })
      continue
    }
    if (entry.type === "session_init") {
      sawSessionInit = true
      losses.push({
        path: "entries.session_init",
        kind: "dropped",
        detail: "Subagent session_init systemPrompt/tool metadata is not a visible chat turn.",
      })
      continue
    }
    if (entry.type === "mode_change") {
      const goal = asRecord(asRecord(entry.data).goal)
      if (typeof goal.objective === "string" && typeof goal.id === "string") {
        const status =
          goal.status === "complete"
            ? "completed"
            : goal.status === "dropped"
              ? "cancelled"
              : goal.status === "paused" || goal.status === "budget-limited"
                ? "blocked"
                : "active"
        const item: CanonicalSessionGoal = {
          goalId: goal.id,
          description: goal.objective,
          status,
          updatedAt: new Date(asTime(goal.updatedAt, ts)).toISOString(),
        }
        const existingIdx = goals.findIndex((g) => g.goalId === goal.id)
        if (existingIdx < 0) goals.push(item)
        else goals[existingIdx] = item
      } else {
        droppedModeChanges++
      }
      continue
    }
    if (entry.type === "custom") {
      losses.push({
        path: `entries.custom.${asStr(entry.customType) ?? "state"}`,
        kind: "dropped",
        detail: "Extension state entry is not a visible chat turn.",
      })
      continue
    }
    if (entry.type === "compaction") {
      const summary = asStr(entry.summary)
      if (summary) {
        messages.push({
          role: "system",
          createdAt: ts,
          parts: [historyText(`[Compaction summary]\n${summary}`)],
        })
      }
      history.push({
        historyId: asStr(entry.id) ?? `compaction-${history.length}`,
        kind: "compaction",
        ...(asStr(entry.timestamp) ? { at: asStr(entry.timestamp) } : {}),
        ...(summary ? { summary } : {}),
        ...(asStr(entry.firstKeptEntryId) ? { toTurnId: asStr(entry.firstKeptEntryId) } : {}),
      })
      continue
    }
    if (entry.type === "branch_summary") {
      const summary = asStr(entry.summary)
      if (summary) {
        messages.push({
          role: "system",
          createdAt: ts,
          parts: [historyText(`[Branch summary]\n${summary}`)],
        })
      }
      continue
    }
    if (entry.type === "custom_message") {
      if (entry.display === false) {
        losses.push({
          path: "entries.custom_message",
          kind: "dropped",
          detail: `Omitted hidden extension custom_message (${asStr(entry.customType) ?? "custom"}) with display=false from visible chat turns.`,
        })
        continue
      }
      const parts = extractContentParts(entry.content)
      if (parts.length > 0) {
        messages.push({
          role: entry.attribution === "user" ? "user" : "system",
          createdAt: ts,
          parts,
        })
      }
      continue
    }
    if (entry.type !== "message") continue

    const msg = asRecord(entry.message)
    const role = asStr(msg.role)
    const msgTs = asTime(msg.timestamp, ts)
    if (msgTs > updatedAt) updatedAt = msgTs

    if (role === "toolResult") {
      const callId = asStr(msg.toolCallId) ?? asStr(msg.id)
      const contentParts = Array.isArray(msg.content) ? extractContentParts(msg.content) : []
      const textOutput = Array.isArray(msg.content)
        ? contentParts
            .filter((part): part is Extract<HistoryPart, { type: "text" }> => part.type === "text")
            .map((part) => part.text)
            .join("\n")
        : stringifyToolResult(msg.content ?? msg.output ?? "")
      const attachments = contentParts.filter((part) => part.type === "file")
      const isError = msg.isError === true
      const existing = callId ? pendingTools.get(callId) : undefined
      if (existing) {
        existing.result = isError
          ? { ok: false, errorText: textOutput }
          : { ok: true, output: textOutput }
        existing.status = isError ? "failed" : "completed"
      } else if (textOutput || attachments.length > 0) {
        messages.push({
          role: "assistant",
          createdAt: msgTs,
          parts: [...(textOutput ? [historyText(textOutput)] : []), ...attachments],
        })
        losses.push({
          path: "entries.toolResult",
          kind: "approximated",
          detail: "Orphan toolResult rendered as assistant output.",
        })
      }
      continue
    }

    if (role === "bashExecution" || role === "pythonExecution") {
      const command = asStr(msg.command) ?? asStr(msg.code) ?? ""
      const output = asStr(msg.output) ?? ""
      const exitCode = typeof msg.exitCode === "number" ? msg.exitCode : undefined
      const isError = (exitCode !== undefined && exitCode !== 0) || msg.cancelled === true
      const toolPart = historyTool({
        toolCallId: asStr(entry.id) ?? `exec-${messages.length}`,
        name: role === "bashExecution" ? "bash" : "python",
        input: { command },
        result: isError
          ? { ok: false, errorText: output || `exit ${String(exitCode ?? "cancelled")}` }
          : { ok: true, output },
        status: isError ? "failed" : "completed",
      })
      const imageParts = Array.isArray(msg.images)
        ? msg.images
            .map((raw) => resolveImageBlock(asRecord(raw)))
            .filter((part): part is HistoryPart => part !== null)
        : []
      messages.push({ role: "assistant", createdAt: msgTs, parts: [toolPart, ...imageParts] })
      continue
    }

    if (role === "fileMention") {
      const files = Array.isArray(msg.files) ? msg.files : []
      for (const rawFile of files) {
        const file = asRecord(rawFile)
        const parts: HistoryPart[] = []
        const text = asStr(file.content) ?? (asStr(file.path) ? `[File: ${asStr(file.path)}]` : "")
        if (text) parts.push(historyText(text))
        if (file.image) {
          const img = resolveImageBlock(asRecord(file.image))
          if (img) parts.push(img)
        }
        if (parts.length > 0) {
          messages.push({ role: "system", createdAt: msgTs, parts })
        }
      }
      continue
    }

    if (role && SYSTEM_LIKE_MESSAGE_ROLES.has(role)) {
      const parts = extractContentParts(msg.content ?? msg.summary)
      if (parts.length > 0) {
        messages.push({ role: "system", createdAt: msgTs, parts })
      }
      continue
    }

    if (role === "user") {
      const parts = extractContentParts(msg.content)
      if (parts.length > 0) {
        messages.push({ role: "user", createdAt: msgTs, parts })
      }
      continue
    }

    if (role === "assistant") {
      const msgModel = asStr(msg.model)
      const msgProvider = asStr(msg.provider)
      if (msgModel) model = msgProvider ? `${providerPrefix(msgProvider, msgModel)}` : msgModel

      const parts: HistoryPart[] = []
      if (typeof msg.content === "string") {
        if (msg.content) parts.push(historyText(msg.content))
      } else if (Array.isArray(msg.content)) {
        for (const raw of msg.content) {
          const block = asRecord(raw)
          if (block.type === "text" && typeof block.text === "string" && block.text) {
            parts.push(historyText(block.text))
          } else if (block.type === "thinking" && typeof block.thinking === "string") {
            parts.push(historyReasoning(block.thinking))
          } else if (block.type === "toolCall") {
            const callId = asStr(block.id) ?? `call-${parts.length}`
            const toolPart = historyTool({
              toolCallId: callId,
              name: asStr(block.name) ?? "tool",
              input: asRecord(block.arguments),
            })
            pendingTools.set(callId, toolPart)
            parts.push(toolPart)
          } else if (block.type === "image") {
            const imagePart = resolveImageBlock(block)
            if (imagePart) parts.push(imagePart)
          }
        }
      }
      const usage = parseUsage(msg.usage)
      if (parts.length > 0 || usage) {
        messages.push({
          role: "assistant",
          createdAt: msgTs,
          parts,
          ...(msgModel ? { usageModel: msgModel } : {}),
          ...(usage ? { usage } : {}),
        })
      }
      continue
    }

    if (role) {
      losses.push({
        path: `entries.message.${role}`,
        kind: "dropped",
        detail: `Unmapped oh-my-pi message role "${role}" omitted.`,
      })
    }
  }

  if (resetBoundariesCount > 0) {
    losses.push({
      path: "entries.reset_boundary",
      kind: "approximated",
      detail: `Excluded ${resetClearedMessages} pre-clear message(s) across ${resetBoundariesCount} /clear reset boundar${resetBoundariesCount === 1 ? "y" : "ies"} from continuation context while retaining them in the transcript.`,
    })
  }
  if (droppedModeChanges > 0 && messages.length === 0) {
    losses.push({
      path: "entries.mode_change",
      kind: "dropped",
      detail: `Omitted ${droppedModeChanges} mode_change metadata record(s) from empty transcript.`,
    })
  }

  const firstUserText =
    messages
      .find((m) => m.role === "user" && m.annotations?.contextCleared !== true)
      ?.parts.map((p) => (p.type === "text" ? p.text : ""))
      .join(" ") ||
    messages
      .find((m) => m.role === "user")
      ?.parts.map((p) => (p.type === "text" ? p.text : ""))
      .join(" ") ||
    ""

  const headerRelation = resolveHeaderRelation(header)
  const relationKind =
    headerRelation.relationKind ?? (sawSessionInit ? ("subagent" as const) : undefined)
  const parentNativeSessionId = headerRelation.parentNativeSessionId

  return {
    sourceId: OH_MY_PI_SOURCE_ID,
    originalSessionId: asStr(header.id) ?? fallbackId,
    title: currentTitle ?? deriveTitle(firstUserText, "oh-my-pi session"),
    ...(model ? { model } : {}),
    ...(asStr(header.cwd) ? { cwd: asStr(header.cwd) } : {}),
    createdAt,
    updatedAt,
    messages,
    goals,
    plans: [],
    tasks: [],
    history,
    interAgentMessages: [],
    recordedEvents: [],
    losses,
    sourceVersion: String(header.version ?? 1),
    ...(relationKind ? { relationKind } : {}),
    ...(parentNativeSessionId ? { parentNativeSessionId } : {}),
  }
}

function providerPrefix(provider: string, modelId: string): string {
  return modelId.startsWith(`${provider}/`) ? modelId : `${provider}/${modelId}`
}

function countVisibleSummaryEntry(entry: RecordValue): number {
  if (entry.type === "compaction" || entry.type === "branch_summary") {
    return asStr(entry.summary) ? 1 : 0
  }
  if (entry.type === "custom_message") {
    if (entry.display === false) return 0
    return extractTextFromContent(entry.content) || Array.isArray(entry.content) ? 1 : 0
  }
  if (entry.type !== "message") return 0
  const msg = asRecord(entry.message)
  const role = asStr(msg.role)
  if (!role || role === "toolResult") return 0
  if (role === "bashExecution" || role === "pythonExecution") return 1
  if (role === "fileMention") {
    return Array.isArray(msg.files) ? msg.files.length : 0
  }
  if (role === "user" || role === "assistant" || SYSTEM_LIKE_MESSAGE_ROLES.has(role)) {
    if (role === "assistant" && parseUsage(msg.usage)) return 1
    const content = msg.content ?? msg.summary
    if (typeof content === "string") return content.length > 0 ? 1 : 0
    if (Array.isArray(content)) return content.length > 0 ? 1 : 0
  }
  return 0
}

export function summarizeOhMyPiFile(
  content: string,
  locator: string,
  options?: { requireDistinctive?: boolean }
): SessionSummary | null {
  try {
    const parsed = parseOmpJsonl(content)
    if (options?.requireDistinctive && !hasOmpDistinctiveMarkers(parsed)) {
      return null
    }
    const { active } = linearizeEntries(parsed.entries)
    let first = ""
    let messageCount = 0
    let updatedAt = asTime(parsed.header.timestamp)
    let currentTitle = parsed.title ?? asStr(parsed.header.title)

    for (const entry of active) {
      updatedAt = Math.max(updatedAt, asTime(entry.timestamp))
      if (entry.type === "title_change" && parsed.title === undefined) {
        currentTitle = asStr(entry.title) ?? currentTitle
      }
      messageCount += countVisibleSummaryEntry(entry)
      const msg = asRecord(entry.message)
      if (!first && entry.type === "message" && msg.role === "user") {
        first = extractTextFromContent(msg.content)
      }
    }

    if (messageCount === 0) return null

    const headerRelation = resolveHeaderRelation(parsed.header)
    return historySummaryToSessionSummary(
      {
        sourceId: OH_MY_PI_SOURCE_ID,
        originalSessionId: asStr(parsed.header.id) ?? locator,
        title: currentTitle ?? deriveTitle(first, "oh-my-pi session"),
        messageCount,
        updatedAt,
        ...(asStr(parsed.header.cwd) ? { cwd: asStr(parsed.header.cwd) } : {}),
        sourceVersion: String(parsed.header.version ?? 1),
        ...(headerRelation.relationKind ? { relationKind: headerRelation.relationKind } : {}),
        ...(headerRelation.parentNativeSessionId
          ? { parentNativeSessionId: headerRelation.parentNativeSessionId }
          : {}),
      },
      locator
    )
  } catch {
    return null
  }
}

export function detectOhMyPiSession(files: readonly PickedSessionFile[]): SessionDetectVerdict {
  if (!files.length) return "no"
  let native = 0
  let ambiguous = 0
  for (const file of files) {
    if (!file.name.toLowerCase().endsWith(".jsonl")) continue
    const normalized = file.path.replace(/\\/g, "/")
    if (normalized.includes("/.pi/")) continue
    try {
      const parsed = parseOmpJsonl(file.content)
      if (isOmpNativePath(normalized) || hasOmpDistinctiveMarkers(parsed)) native++
      else ambiguous++
    } catch {
      /* Not an OMP JSONL transcript. */
    }
  }
  return native === files.length ? "match" : native + ambiguous > 0 ? "maybe" : "no"
}

async function readFile(input: SessionScanInput, locator: string): Promise<string> {
  const picked = input.pickedFiles ? findPickedFile(input.pickedFiles, locator) : undefined
  if (picked) return picked.content
  return input.fs.readTextFile(locator)
}

function ohMyPiResumeBinding(parsed: ParsedHistorySession) {
  return {
    presetId: "oh-my-pi",
    nativeSessionId: parsed.originalSessionId,
    cwd: parsed.cwd,
    resumeMethod: "api" as const,
    verifiedAt: VERIFIED_AT,
  }
}

function attachCanonicalState(
  session: ImportedConversation["session"],
  parsed: ParsedHistorySession
): void {
  if (parsed.goals.length > 0 || parsed.history.length > 0) {
    session.importCanonicalState = {
      ...session.importCanonicalState,
      ...(parsed.goals.length > 0 ? { goals: parsed.goals } : {}),
      ...(parsed.history.length > 0 ? { history: parsed.history } : {}),
    }
  }
}

function ohMyPiConversation(
  ref: SessionRef,
  content: string,
  blobs?: ReadonlyMap<string, string>
): { conversation: ImportedConversation; losses: Map<string, SessionLossEntry[]> } {
  const parsed = parseOmpJsonl(content)
  const { active, alternateBranches } = linearizeEntries(parsed.entries)
  const main = buildBranchSession(
    parsed.header,
    active,
    parsed.title,
    parsed.corruptLines,
    ref.originalSessionId,
    blobs
  )
  const sessionId = importedSessionId(OH_MY_PI_SOURCE_ID, main.originalSessionId)
  const losses = new Map<string, SessionLossEntry[]>([[sessionId, main.losses]])

  const messages = historyMessagesToStored(sessionId, main.messages)
  const seedMessages = messages.filter((message) => message.metadata?.contextCleared !== true)
  const session = buildSession({
    id: sessionId,
    title: main.title,
    ...(main.model ? { model: main.model } : {}),
    ...(main.cwd ? { workingDir: main.cwd } : {}),
    createdAt: main.createdAt,
    updatedAt: main.updatedAt,
    seedMessages,
  })
  session.importRuntimeBinding = ohMyPiResumeBinding(main)
  attachCanonicalState(session, main)
  if (main.relationKind) {
    session.importRelation = {
      kind: main.relationKind,
      ...(main.parentNativeSessionId ? { parentNativeSessionId: main.parentNativeSessionId } : {}),
    }
    if (main.relationKind === "subagent") session.kind = "subagent"
  }

  const nested: ImportedConversation[] = []
  for (const branch of alternateBranches) {
    const branchSessionId = `${sessionId}:branch:${branch.leafId}`
    const branchParsed = buildBranchSession(
      parsed.header,
      branch.entries,
      parsed.title,
      0,
      `${main.originalSessionId}:branch:${branch.leafId}`,
      blobs
    )
    if (branchParsed.messages.length === 0 && branchParsed.goals.length === 0) continue
    // OMP ACP session/load, session/resume, and session/fork address only the
    // file's active leaf (`header.id`), never an archived `leafId`. Leave
    // `importRuntimeBinding` unset so archived branches continue contextually
    // via `branchSeed` instead of silently resuming the active branch.
    branchParsed.losses.push({
      path: "runtimeBinding.leafId",
      kind: "approximated",
      detail: `Archived branch leaf "${branch.leafId}" cannot be addressed over ACP session resume; continuation uses transcript context.`,
    })
    const branchMessages = historyMessagesToStored(branchSessionId, branchParsed.messages)
    const branchSeedMessages = branchMessages.filter(
      (message) => message.metadata?.contextCleared !== true
    )
    const branchSession = buildSession({
      id: branchSessionId,
      title: branchParsed.title,
      ...(branchParsed.model ? { model: branchParsed.model } : {}),
      ...(branchParsed.cwd ? { workingDir: branchParsed.cwd } : {}),
      createdAt: branchParsed.createdAt,
      updatedAt: branchParsed.updatedAt,
      seedMessages: branchSeedMessages,
    })
    branchSession.parentSessionId = sessionId
    branchSession.importRelation = {
      kind: "branch",
      parentNativeSessionId: main.originalSessionId,
    }
    attachCanonicalState(branchSession, branchParsed)
    nested.push({ session: branchSession, messages: branchMessages })
    losses.set(branchSessionId, branchParsed.losses)
  }

  return {
    conversation: { session, messages, ...(nested.length > 0 ? { nested } : {}) },
    losses,
  }
}

export function parseOhMyPiSession(
  ref: SessionRef,
  content: string,
  blobs?: ReadonlyMap<string, string>
): ImportedConversation {
  return ohMyPiConversation(ref, content, blobs).conversation
}

/** Import-only structured codec (no materialize; reverse replay is not declared). */
export const ohMyPiCodec: SessionCodec = {
  importFidelity: "structured",
  toCanonical(conversation: ImportedConversation) {
    return conversationToCanonical(conversation, {
      sourceRuntime: OH_MY_PI_SOURCE_ID,
      importFidelity: "structured",
    })
  },
}

export const ohMyPiSessionSource: AgentSessionSourceAdapter = {
  id: OH_MY_PI_SOURCE_ID,
  displayName: "oh-my-pi",
  labelKey: "oh-my-pi",
  verifiedVersion: VERIFIED_VERSION,
  verifiedAt: VERIFIED_AT,
  acceptedExtensions: [".jsonl"],

  scanRoots(home, roots) {
    const out: string[] = []
    const push = (candidate: string | undefined) => {
      if (!candidate) return
      const trimmed = candidate.replace(/[\\/]+$/, "")
      if (trimmed && !out.includes(trimmed)) out.push(trimmed)
    }
    const sharedExplicitOverride = Boolean(
      roots?.ompSessionDir &&
      roots.piSessionDir &&
      normalizeSep(roots.ompSessionDir) === normalizeSep(roots.piSessionDir)
    )
    push(roots?.ompSessionDir || (home ? joinPath(home, ".omp/agent/sessions") : ""))
    if (!sharedExplicitOverride && roots?.ompAgentDir) {
      push(joinPath(roots.ompAgentDir, "sessions"))
    }
    if (!sharedExplicitOverride && home) {
      const normAgent = roots?.ompAgentDir ? normalizeSep(roots.ompAgentDir) : ""
      const profileMatch = normAgent.match(/\/profiles\/([^/]+)\/agent$/)
      if (profileMatch?.[1]) {
        push(joinPath(home, `.local/share/omp/profiles/${profileMatch[1]}/sessions`))
      } else if (!roots || normAgent === normalizeSep(joinPath(home, ".omp/agent"))) {
        push(joinPath(home, ".local/share/omp/sessions"))
      }
    }
    return out
  },

  detect(files: PickedSessionFile[]): SessionDetectVerdict {
    return detectOhMyPiSession(files)
  },

  async listSessions(input: SessionScanInput): Promise<SessionSummary[]> {
    const sharedPiRoot = input.roots?.piSessionDir ? normalizeSep(input.roots.piSessionDir) : ""
    return scanFileSummaries(
      input,
      this.scanRoots(input.home, input.roots),
      (path) => path.endsWith(".jsonl"),
      (content, locator) => {
        const normLocator = normalizeSep(locator)
        const inSharedPiRoot = Boolean(
          !input.pickedFiles &&
          sharedPiRoot &&
          (normLocator === sharedPiRoot || normLocator.startsWith(`${sharedPiRoot}/`))
        )
        return summarizeOhMyPiFile(content, locator, { requireDistinctive: inSharedPiRoot })
      }
    )
  },

  async parseSession(ref: SessionRef, input: SessionScanInput): Promise<ImportedConversation> {
    const content = await readFile(input, ref.locator)
    const blobs = await resolveExternalBlobs(content, ref.locator, input)
    return parseOhMyPiSession(ref, content, blobs)
  },

  async parseGraph(ref: SessionRef, input: SessionScanInput) {
    const content = await readFile(input, ref.locator)
    const blobs = await resolveExternalBlobs(content, ref.locator, input)
    const { conversation, losses } = ohMyPiConversation(ref, content, blobs)
    const graph = buildImportedSessionGraph(conversation, {
      sourceRuntime: this.id,
      sourceVersion: this.verifiedVersion,
      verifiedAt: this.verifiedAt,
      importFidelity: this.codec?.importFidelity ?? "structured",
      codec: this.codec,
    })
    for (const node of graph.nodes) {
      const nodeLosses = losses.get(node.conversation.session.id) ?? []
      node.loss.losses.push(...nodeLosses.map((loss) => ({ ...loss })))
    }
    return graph
  },

  summarizeFile: (content, locator) => summarizeOhMyPiFile(content, locator),
  codec: ohMyPiCodec,
}
