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

import { gateTextForModel } from "@cognia/redact"
import {
  execLarkCli,
  type ExecLarkCliInput,
  type LarkCliResult,
} from "@/lib/auth-providers/feishu/cli/exec-lark-cli"
import { invokeMcpTool, type InvokeMcpToolInput, type InvokeMcpToolResult } from "@/lib/mcp/invoke"
import type { McpServer } from "@cognia/agent-config-types"
import type { RadarDataItem, RadarExternalSourcesSettings } from "@/types/radar"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  findPersonalSourceMcpServer,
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
  const gated = gateTextForModel(collapsed)
  if (!gated.ok) return null
  const scrubbed = gated.text.replace(/\s+/g, " ").trim().slice(0, MAX_SUMMARY_CHARS)
  return scrubbed || null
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
      id: `ext:${sourceId}:calendar:${entry.id}`,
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
  const rows = extractRecords(payload).slice(0, MAX_ITEMS_PER_SIGNAL)
  const out: RadarDataItem[] = []
  rows.forEach((row, idx) => {
    const subject = pickString(row, ["subject", "title", "snippet", "name"])
    if (!subject) return
    const id = pickString(row, ["id", "threadId", "messageId"]) || `mail${idx}`
    const receivedMs =
      parseTimestamp(row.receivedDateTime ?? row.internalDate ?? row.date ?? row.receivedAt) ?? now
    const text = scrubExternalSummary(`Unread email awaiting reply (${sourceLabel}): ${subject}`)
    if (!text) return
    out.push({
      id: `ext:${sourceId}:email:${id}`,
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
      id: `ext:${sourceId}:task:${id}`,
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
  const server = await findServer("gmail")
  if (!isUsableMcpServer(server)) return []
  const res = await invoke({
    serverId: server.id,
    toolName: "search_emails",
    args: { query: "is:unread newer_than:7d", maxResults: MAX_ITEMS_PER_SIGNAL },
    signal,
    surface: "automation",
    interactive: false,
    deadlineMs: timeoutMs,
  })
  if (res.isError) return []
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
  const server = await findServer("google-calendar")
  if (!isUsableMcpServer(server)) return []
  const res = await invoke({
    serverId: server.id,
    toolName: "list-events",
    args: {
      calendarId: "primary",
      timeMin: new Date(now).toISOString(),
      timeMax: new Date(now + CALENDAR_LOOKAHEAD_MS).toISOString(),
    },
    signal,
    surface: "automation",
    interactive: false,
    deadlineMs: timeoutMs,
  })
  if (res.isError) return []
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
  const server = await findServer("outlook")
  if (!isUsableMcpServer(server)) return []
  const startIso = new Date(now).toISOString()
  const endIso = new Date(now + CALENDAR_LOOKAHEAD_MS).toISOString()

  const [calRes, mailRes, taskRes] = await Promise.all([
    invoke({
      serverId: server.id,
      toolName: "list-calendar-events",
      args: { startDateTime: startIso, endDateTime: endIso },
      signal,
      surface: "automation",
      interactive: false,
      deadlineMs: timeoutMs,
    }).catch(() => undefined),
    invoke({
      serverId: server.id,
      toolName: "list-mail-messages",
      args: { filter: "isRead eq false", top: MAX_ITEMS_PER_SIGNAL },
      signal,
      surface: "automation",
      interactive: false,
      deadlineMs: timeoutMs,
    }).catch(() => undefined),
    invoke({
      serverId: server.id,
      toolName: "list-todo-tasks",
      args: { filter: "status ne 'completed'", top: MAX_ITEMS_PER_SIGNAL },
      signal,
      surface: "automation",
      interactive: false,
      deadlineMs: timeoutMs,
    }).catch(() => undefined),
  ])

  const items: RadarDataItem[] = []
  if (calRes && !calRes.isError) {
    items.push(...extractCalendarItems("outlook", "Outlook", parseMcpToolPayload(calRes), now))
  }
  if (mailRes && !mailRes.isError) {
    items.push(...extractEmailItems("outlook", "Outlook", parseMcpToolPayload(mailRes), now))
  }
  if (taskRes && !taskRes.isError) {
    items.push(...extractTaskItems("outlook", "Outlook", parseMcpToolPayload(taskRes), now))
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
