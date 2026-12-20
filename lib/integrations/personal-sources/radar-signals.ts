/**
 * Controlled read-only external signal collection for Attention Radar (`F6`).
 *
 * Collects transient summaries from explicitly opted-in personal data sources
 * (Lark Calendar & Tasks, Gmail, Google Calendar, Outlook / Microsoft 365):
 *  - Only runs for sources enabled in `attentionRadar.externalSources`.
 *  - Bounded by the caller's `AbortSignal` and a per-source timeout budget so
 *    an offline or expired source never blocks local Radar generation.
 *  - Every extracted summary is scrubbed via `@cognia/redact` (`redactText` +
 *    `hasNoLeakingPii`). Raw email/calendar bodies are never persisted into
 *    `radarReports.sources` (only `{ id, source: "external", at }`, matching B1).
 */

import { sha256Hex } from "@cognia/agent"
import { hasNoLeakingPii, normalizeForRedaction, redactText } from "@cognia/redact"
import { runtimeFingerprint } from "@/lib/mcp/runtime-gateway"
import {
  execLarkCli,
  type ExecLarkCliInput,
  type LarkCliResult,
} from "@/lib/auth-providers/feishu/cli/exec-lark-cli"
import { invokeMcpTool, type InvokeMcpToolInput, type InvokeMcpToolResult } from "@/lib/mcp/invoke"
import type { McpServer } from "@cognia/agent-config-types"
import type {
  RadarDataItem,
  RadarExternalSourcesSettings,
} from "@cognia/plugin-contract/types/radar/index"
import { getDb } from "@/lib/db/schema"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  findPersonalSourceMcpServer,
  normalizePersonalToolName,
  type PersonalDataSourceId,
} from "./presets"

const DEFAULT_SOURCE_TIMEOUT_MS = 5_000
const CALENDAR_LOOKAHEAD_MS = 48 * 60 * 60 * 1_000
const MAX_ITEMS_PER_SIGNAL = 8
const MAX_SUMMARY_CHARS = 220

export interface ExternalRadarSignalDeps {
  execLarkCli?: (input: ExecLarkCliInput) => Promise<LarkCliResult>
  findMcpServer?: (sourceId: PersonalDataSourceId) => Promise<McpServer | undefined>
  invokeMcpTool?: (input: InvokeMcpToolInput) => Promise<InvokeMcpToolResult>
  /** Optional discovered tool names for a server (defaults to `db.mcpCapabilityCache`). */
  listCachedTools?: (server: McpServer) => Promise<readonly string[]>
}

async function defaultListCachedTools(
  server: McpServer,
  now: number = Date.now()
): Promise<readonly string[]> {
  if (typeof indexedDB === "undefined") return []
  try {
    const expectedFingerprint = runtimeFingerprint(server)
    const rows = await getDb().mcpCapabilityCache.where("serverId").equals(server.id).toArray()
    const fresh = rows.filter(
      (row) =>
        (row.expiresAt === undefined || row.expiresAt > now) &&
        (!row.fingerprint || row.fingerprint === expectedFingerprint)
    )
    if (fresh.length === 0) return []
    fresh.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    return fresh[0].tools
      .map((tool) => tool.name)
      .filter((name): name is string => typeof name === "string" && name.trim().length > 0)
  } catch {
    return []
  }
}

function resolveAdvertisedToolName(
  advertisedTools: readonly string[],
  candidates: readonly string[]
): { toolName: string; matchedFromCache: boolean } {
  const byNormalized = new Map<string, string>()
  for (const name of advertisedTools) {
    if (typeof name !== "string" || !name.trim()) continue
    byNormalized.set(normalizePersonalToolName(name), name)
  }
  for (const candidate of candidates) {
    const hit = byNormalized.get(normalizePersonalToolName(candidate))
    if (hit) return { toolName: hit, matchedFromCache: true }
  }
  return { toolName: candidates[0], matchedFromCache: false }
}

function alternateSeparatorName(name: string): string | null {
  if (name.includes("-")) return name.replace(/-/g, "_")
  if (name.includes("_")) return name.replace(/_/g, "-")
  return null
}

function isUnknownToolError(res: InvokeMcpToolResult | undefined): boolean {
  if (!res?.isError) return false
  const text = (res.content ?? [])
    .map((part) => {
      const rec =
        part && typeof part === "object" && !Array.isArray(part)
          ? (part as Record<string, unknown>)
          : undefined
      return typeof rec?.text === "string" ? rec.text : ""
    })
    .join(" ")
  return /unknown tool|tool.*not found|unrecognized tool|invalid tool|method not found/i.test(text)
}

async function invokeResolvedMcpTool(
  invoke: (input: InvokeMcpToolInput) => Promise<InvokeMcpToolResult>,
  server: McpServer,
  advertisedTools: readonly string[],
  candidates: readonly string[],
  args: Record<string, unknown>,
  signal: AbortSignal,
  timeoutMs: number
): Promise<{ res: InvokeMcpToolResult | undefined; toolName: string }> {
  const resolved = resolveAdvertisedToolName(advertisedTools, candidates)
  const first = await invoke({
    serverId: server.id,
    toolName: resolved.toolName,
    args,
    signal,
    surface: "workflow",
    interactive: false,
    deadlineMs: timeoutMs,
  }).catch(() => undefined)
  if (!signal.aborted && !resolved.matchedFromCache && isUnknownToolError(first)) {
    const alt = alternateSeparatorName(resolved.toolName)
    if (alt && alt !== resolved.toolName) {
      const retry = await invoke({
        serverId: server.id,
        toolName: alt,
        args,
        signal,
        surface: "workflow",
        interactive: false,
        deadlineMs: timeoutMs,
      }).catch(() => undefined)
      return { res: retry, toolName: alt }
    }
  }
  return { res: first, toolName: resolved.toolName }
}

export interface CollectExternalRadarOptions {
  enabledSources?: RadarExternalSourcesSettings
  now?: number
  signal?: AbortSignal
  timeoutMs?: number
  hostAvailable?: boolean
  deps?: ExternalRadarSignalDeps
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  if (signal.reason instanceof Error) throw signal.reason
  const err = new Error(
    typeof signal.reason === "string" && signal.reason
      ? signal.reason
      : "External radar signal collection aborted"
  )
  err.name = "AbortError"
  throw err
}

function createTimedSignal(
  parent: AbortSignal | undefined,
  timeoutMs: number
): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    const err = new Error("External personal source timed out")
    err.name = "TimeoutError"
    controller.abort(err)
  }, timeoutMs)
  const onParentAbort = () => controller.abort(parent?.reason)
  if (parent) {
    if (parent.aborted) {
      clearTimeout(timer)
      controller.abort(parent.reason)
    } else {
      parent.addEventListener("abort", onParentAbort, { once: true })
    }
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      parent?.removeEventListener("abort", onParentAbort)
    },
  }
}

function scrubExternalSummary(raw: string): string | null {
  const collapsed = raw.replace(/\s+/g, " ").trim()
  if (!collapsed) return null
  // Always run full redaction before `hasNoLeakingPii` so phone numbers and
  // credential file paths (e.g. ~/.ssh/...) never short-circuit past redactText.
  const redacted = redactText(normalizeForRedaction(collapsed)).redacted
  if (!hasNoLeakingPii(redacted)) return null
  const scrubbed = redacted.replace(/\s+/g, " ").trim().slice(0, MAX_SUMMARY_CHARS)
  return scrubbed || null
}

function stableExternalItemKey(rawId: string): string {
  return sha256Hex(rawId).slice(0, 16)
}

function toRfc3339Seconds(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z")
}

/**
 * Parse plain-text blocks returned by `@gongrzhe/server-gmail-autoauth-mcp`
 * (`ID: ...\nSubject: ...\nFrom: ...\nDate: ...`, A3.2).
 */
function extractGmailTextRecords(text: string): Record<string, unknown>[] {
  const blocks = text.split(/\n\s*\n+/)
  const out: Record<string, unknown>[] = []
  for (const block of blocks) {
    const rec: Record<string, unknown> = {}
    for (const line of block.split(/\r?\n/)) {
      const match = /^\s*(ID|Subject|Date|Received)\s*:\s*(.+?)\s*$/i.exec(line)
      if (!match) continue
      const key = match[1].toLowerCase()
      const val = match[2].trim()
      if (key === "id") rec.id = val
      else if (key === "subject") rec.subject = val
      else if (key === "date" || key === "received") rec.date = val
    }
    if (typeof rec.subject === "string" && rec.subject) out.push(rec)
  }
  return out
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function extractRecords(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row))
  }
  const obj = asRecord(data)
  if (!obj) return []
  for (const key of ["items", "events", "messages", "threads", "tasks", "value", "data", "list"]) {
    const nested = obj[key]
    if (Array.isArray(nested)) {
      return nested.map(asRecord).filter((row): row is Record<string, unknown> => Boolean(row))
    }
    const nestedObj = asRecord(nested)
    if (nestedObj) {
      for (const innerKey of ["items", "events", "messages", "tasks", "value", "list"]) {
        if (Array.isArray(nestedObj[innerKey])) {
          return (nestedObj[innerKey] as unknown[])
            .map(asRecord)
            .filter((row): row is Record<string, unknown> => Boolean(row))
        }
      }
    }
  }
  return []
}

function parseMcpToolPayload(result: InvokeMcpToolResult): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent
  for (const block of result.content) {
    const rec = asRecord(block)
    if (!rec) continue
    if (typeof rec.text === "string") {
      const trimmed = rec.text.trim()
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          return JSON.parse(trimmed)
        } catch {
          return trimmed
        }
      }
      if (trimmed) return trimmed
    }
  }
  return null
}

function pickString(rec: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === "string" && val.trim()) return val.trim()
    const nested = asRecord(val)
    if (nested) {
      for (const inner of ["dateTime", "date", "timestamp", "text", "name", "subject"]) {
        if (typeof nested[inner] === "string" && (nested[inner] as string).trim()) {
          return (nested[inner] as string).trim()
        }
      }
    }
  }
  return ""
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e11 ? value : value * 1000
  }
  if (typeof value === "string" && value.trim()) {
    const asNum = Number(value.trim())
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e11 ? asNum : asNum * 1000
    }
    const parsed = Date.parse(value.trim())
    if (!Number.isNaN(parsed)) return parsed
  }
  const nested = asRecord(value)
  if (nested) {
    return (
      parseTimestamp(nested.dateTime) ??
      parseTimestamp(nested.timestamp) ??
      parseTimestamp(nested.date)
    )
  }
  return undefined
}

function extractCalendarItems(
  sourceId: PersonalDataSourceId,
  sourceLabel: string,
  payload: unknown,
  now: number
): RadarDataItem[] {
  const rows = extractRecords(payload).slice(0, MAX_ITEMS_PER_SIGNAL)
  const parsed: Array<{
    id: string
    title: string
    startMs?: number
    endMs?: number
    when: string
  }> = []

  rows.forEach((row, idx) => {
    const title = pickString(row, ["summary", "subject", "title", "name"])
    if (!title) return
    const startMs = parseTimestamp(row.start ?? row.start_time ?? row.startTime)
    const endMs = parseTimestamp(row.end ?? row.end_time ?? row.endTime)
    const when = pickString(row, ["start", "start_time", "startTime"])
    const id = pickString(row, ["id", "event_id", "eventId"]) || `ev${idx}`
    parsed.push({ id, title, startMs, endMs, when })
  })

  // Detect overlapping meetings within the collected window.
  const conflictIds = new Set<string>()
  for (let i = 0; i < parsed.length; i += 1) {
    for (let j = i + 1; j < parsed.length; j += 1) {
      const a = parsed[i]
      const b = parsed[j]
      if (
        a.startMs !== undefined &&
        a.endMs !== undefined &&
        b.startMs !== undefined &&
        b.endMs !== undefined &&
        a.startMs < b.endMs &&
        b.startMs < a.endMs
      ) {
        conflictIds.add(a.id)
        conflictIds.add(b.id)
      }
    }
  }

  const out: RadarDataItem[] = []
  for (const entry of parsed) {
    const isConflict = conflictIds.has(entry.id)
    const prefix = isConflict
      ? `Calendar conflict (${sourceLabel})`
      : `Upcoming calendar event (${sourceLabel})`
    const text = scrubExternalSummary(
      entry.when ? `${prefix}: ${entry.title} at ${entry.when}` : `${prefix}: ${entry.title}`
    )
    if (!text) continue
    out.push({
      id: `ext:${sourceId}:calendar:${stableExternalItemKey(entry.id)}`,
      text,
      source: "external",
      at: entry.startMs && entry.startMs <= now ? entry.startMs : now,
      importance: isConflict ? 9 : 7,
      kind: isConflict ? "external-calendar-conflict" : "external-calendar",
    })
  }
  return out
}

function extractEmailItems(
  sourceId: PersonalDataSourceId,
  sourceLabel: string,
  payload: unknown,
  now: number
): RadarDataItem[] {
  const parsedRows =
    typeof payload === "string" ? extractGmailTextRecords(payload) : extractRecords(payload)
  const rows = parsedRows.slice(0, MAX_ITEMS_PER_SIGNAL)
  const out: RadarDataItem[] = []
  rows.forEach((row, idx) => {
    // Never fall back to raw message body `snippet`.
    const subject = pickString(row, ["subject", "title", "name"])
    if (!subject) return
    const id = pickString(row, ["id", "threadId", "messageId"]) || `mail${idx}`
    const receivedMs =
      parseTimestamp(row.receivedDateTime ?? row.internalDate ?? row.date ?? row.receivedAt) ?? now
    const text = scrubExternalSummary(`Unread email awaiting reply (${sourceLabel}): ${subject}`)
    if (!text) return
    out.push({
      id: `ext:${sourceId}:email:${stableExternalItemKey(id)}`,
      text,
      source: "external",
      at: receivedMs,
      importance: 8,
      kind: "external-email",
    })
  })
  return out
}

function extractTaskItems(
  sourceId: PersonalDataSourceId,
  sourceLabel: string,
  payload: unknown,
  now: number
): RadarDataItem[] {
  const rows = extractRecords(payload).slice(0, MAX_ITEMS_PER_SIGNAL)
  const out: RadarDataItem[] = []
  rows.forEach((row, idx) => {
    const summary = pickString(row, ["summary", "title", "subject", "name"])
    if (!summary) return
    const id = pickString(row, ["guid", "id", "taskId", "task_guid"]) || `task${idx}`
    const dueStr = pickString(row, ["due", "dueDateTime", "due_time", "dueAt"])
    const dueMs = parseTimestamp(row.due ?? row.dueDateTime ?? row.due_time ?? row.dueAt)
    const overdue = dueMs !== undefined && dueMs < now
    const prefix = overdue
      ? `Overdue external task (${sourceLabel})`
      : `Pending external task (${sourceLabel})`
    const text = scrubExternalSummary(
      dueStr ? `${prefix}: ${summary} (due ${dueStr})` : `${prefix}: ${summary}`
    )
    if (!text) return
    out.push({
      id: `ext:${sourceId}:task:${stableExternalItemKey(id)}`,
      text,
      source: "external",
      at: dueMs && dueMs <= now ? dueMs : now,
      importance: overdue ? 9 : 8,
      kind: "external-task",
    })
  })
  return out
}

function isUsableMcpServer(server: McpServer | undefined): server is McpServer {
  if (!server || !server.enabled) return false
  const trustState = server.trust?.state ?? "legacy"
  return trustState === "trusted" || trustState === "legacy"
}

async function collectFromLark(
  now: number,
  timeoutMs: number,
  signal: AbortSignal,
  deps: ExternalRadarSignalDeps
): Promise<RadarDataItem[]> {
  const exec = deps.execLarkCli ?? execLarkCli
  const items: RadarDataItem[] = []
  const [agendaRes, taskRes] = await Promise.all([
    exec({
      args: ["calendar", "+agenda"],
      identity: "user",
      timeoutMs,
    }).catch(() => undefined),
    exec({
      args: ["task", "+get-my-tasks", "--complete=false", "--page-limit", "15"],
      identity: "user",
      timeoutMs,
    }).catch(() => undefined),
  ])
  if (signal.aborted) return items
  if (agendaRes?.status === "ok") {
    items.push(...extractCalendarItems("lark", "Lark", agendaRes.data, now))
  }
  if (taskRes?.status === "ok") {
    items.push(...extractTaskItems("lark", "Lark", taskRes.data, now))
  }
  return items
}

async function collectFromGmail(
  now: number,
  timeoutMs: number,
  signal: AbortSignal,
  deps: ExternalRadarSignalDeps
): Promise<RadarDataItem[]> {
  const findServer = deps.findMcpServer ?? findPersonalSourceMcpServer
  const invoke = deps.invokeMcpTool ?? invokeMcpTool
  const listTools = deps.listCachedTools ?? ((srv: McpServer) => defaultListCachedTools(srv, now))
  const server = await findServer("gmail")
  if (!isUsableMcpServer(server)) return []
  const advertised = await listTools(server).catch(() => [])
  const { res } = await invokeResolvedMcpTool(
    invoke,
    server,
    advertised,
    ["search_emails"],
    { query: "is:unread newer_than:7d", maxResults: MAX_ITEMS_PER_SIGNAL },
    signal,
    timeoutMs
  )
  if (!res || res.isError) return []
  return extractEmailItems("gmail", "Gmail", parseMcpToolPayload(res), now)
}

async function collectFromGoogleCalendar(
  now: number,
  timeoutMs: number,
  signal: AbortSignal,
  deps: ExternalRadarSignalDeps
): Promise<RadarDataItem[]> {
  const findServer = deps.findMcpServer ?? findPersonalSourceMcpServer
  const invoke = deps.invokeMcpTool ?? invokeMcpTool
  const listTools = deps.listCachedTools ?? ((srv: McpServer) => defaultListCachedTools(srv, now))
  const server = await findServer("google-calendar")
  if (!isUsableMcpServer(server)) return []
  const advertised = await listTools(server).catch(() => [])
  const { res } = await invokeResolvedMcpTool(
    invoke,
    server,
    advertised,
    ["list-events"],
    {
      calendarId: "primary",
      timeMin: toRfc3339Seconds(now),
      timeMax: toRfc3339Seconds(now + CALENDAR_LOOKAHEAD_MS),
    },
    signal,
    timeoutMs
  )
  if (!res || res.isError) return []
  return extractCalendarItems("google-calendar", "Google Calendar", parseMcpToolPayload(res), now)
}

async function collectFromOutlook(
  now: number,
  timeoutMs: number,
  signal: AbortSignal,
  deps: ExternalRadarSignalDeps
): Promise<RadarDataItem[]> {
  const findServer = deps.findMcpServer ?? findPersonalSourceMcpServer
  const invoke = deps.invokeMcpTool ?? invokeMcpTool
  const listTools = deps.listCachedTools ?? ((srv: McpServer) => defaultListCachedTools(srv, now))
  const server = await findServer("outlook")
  if (!isUsableMcpServer(server)) return []
  const advertised = await listTools(server).catch(() => [])
  const startIso = new Date(now).toISOString()
  const endIso = new Date(now + CALENDAR_LOOKAHEAD_MS).toISOString()

  const calResolution = resolveAdvertisedToolName(advertised, [
    "get-calendar-view",
    "list-calendar-events",
  ])
  const usesCalendarView = normalizePersonalToolName(calResolution.toolName) === "get_calendar_view"
  const calArgs = usesCalendarView
    ? { startDateTime: startIso, endDateTime: endIso }
    : {
        filter: `start/dateTime ge '${startIso}' and start/dateTime le '${endIso}'`,
        top: MAX_ITEMS_PER_SIGNAL,
      }

  const invokeOutlookCalendar = async () => {
    const primary = await invokeResolvedMcpTool(
      invoke,
      server,
      advertised,
      ["get-calendar-view", "list-calendar-events"],
      calArgs,
      signal,
      timeoutMs
    )
    if (
      !signal.aborted &&
      usesCalendarView &&
      !calResolution.matchedFromCache &&
      isUnknownToolError(primary.res)
    ) {
      return invokeResolvedMcpTool(
        invoke,
        server,
        advertised,
        ["list-calendar-events"],
        {
          filter: `start/dateTime ge '${startIso}' and start/dateTime le '${endIso}'`,
          top: MAX_ITEMS_PER_SIGNAL,
        },
        signal,
        timeoutMs
      )
    }
    return primary
  }

  const [{ res: calRes }, { res: mailRes }, { res: listsRes }] = await Promise.all([
    invokeOutlookCalendar(),
    invokeResolvedMcpTool(
      invoke,
      server,
      advertised,
      ["list-mail-messages"],
      { filter: "isRead eq false", top: MAX_ITEMS_PER_SIGNAL },
      signal,
      timeoutMs
    ),
    invokeResolvedMcpTool(
      invoke,
      server,
      advertised,
      ["list-todo-task-lists"],
      { top: 5 },
      signal,
      timeoutMs
    ),
  ])

  const items: RadarDataItem[] = []
  if (calRes && !calRes.isError) {
    items.push(...extractCalendarItems("outlook", "Outlook", parseMcpToolPayload(calRes), now))
  }
  if (mailRes && !mailRes.isError) {
    items.push(...extractEmailItems("outlook", "Outlook", parseMcpToolPayload(mailRes), now))
  }
  if (listsRes && !listsRes.isError && !signal.aborted) {
    const taskListIds = extractRecords(parseMcpToolPayload(listsRes))
      .map((row) => pickString(row, ["id", "todoTaskListId"]))
      .filter((id): id is string => Boolean(id))
      .slice(0, 3)
    const taskResults = await Promise.all(
      taskListIds.map((todoTaskListId) =>
        invokeResolvedMcpTool(
          invoke,
          server,
          advertised,
          ["list-todo-tasks"],
          {
            todoTaskListId,
            filter: "status ne 'completed'",
            top: MAX_ITEMS_PER_SIGNAL,
          },
          signal,
          timeoutMs
        )
      )
    )
    for (const { res: taskRes } of taskResults) {
      if (taskRes && !taskRes.isError) {
        items.push(...extractTaskItems("outlook", "Outlook", parseMcpToolPayload(taskRes), now))
      }
    }
  }
  return items
}

/**
 * Collect read-only external calendar, unread mail, and task signals for the
 * sources opted into Attention Radar. Fails soft per source so an expired token
 * or offline server never blocks local Radar generation.
 */
export async function collectExternalRadarSignals(
  options: CollectExternalRadarOptions = {}
): Promise<RadarDataItem[]> {
  throwIfAborted(options.signal)
  if (options.hostAvailable === false) return []
  const enabled = options.enabledSources
  if (!enabled) return []

  const activeSources = PERSONAL_DATA_SOURCE_PRESETS.map((preset) => preset.id).filter(
    (id) => enabled[id] === true
  )
  if (activeSources.length === 0) return []

  const now = options.now ?? Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS
  const deps = options.deps ?? {}

  const batches = await Promise.all(
    activeSources.map(async (sourceId) => {
      const timed = createTimedSignal(options.signal, timeoutMs)
      try {
        switch (sourceId) {
          case "lark":
            return await collectFromLark(now, timeoutMs, timed.signal, deps)
          case "gmail":
            return await collectFromGmail(now, timeoutMs, timed.signal, deps)
          case "google-calendar":
            return await collectFromGoogleCalendar(now, timeoutMs, timed.signal, deps)
          case "outlook":
            return await collectFromOutlook(now, timeoutMs, timed.signal, deps)
        }
      } catch (err) {
        if (options.signal?.aborted) throw err
        return []
      } finally {
        timed.dispose()
      }
    })
  )

  throwIfAborted(options.signal)
  return batches.flat()
}

const SOURCE_LABELS: Record<PersonalDataSourceId, string> = {
  lark: "Lark",
  gmail: "Gmail",
  "google-calendar": "Google Calendar",
  outlook: "Outlook / Microsoft 365",
}

const KIND_LABELS: Record<string, string> = {
  calendar: "calendar event",
  email: "unread email",
  task: "task",
}

/**
 * Describe an external Radar source reference without storing or re-displaying
 * cached message/event bodies (B1 zero-copy invariant).
 */
export function describeExternalRadarSource(id: string): string | null {
  const parts = id.split(":")
  if (parts.length < 4 || parts[0] !== "ext") return null
  const sourceId = parts[1] as PersonalDataSourceId
  const kind = parts[2]
  const sourceLabel = SOURCE_LABELS[sourceId]
  const kindLabel = KIND_LABELS[kind]
  if (!sourceLabel || !kindLabel) return null
  return `${sourceLabel} ${kindLabel} (live external source; open ${sourceLabel} to inspect current content)`
}
