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
  RadarCoverageReason,
  RadarDataItem,
  RadarExternalSourcesSettings,
  RadarSourceCoverage,
} from "@cognia/plugin-contract/types/radar/index"
import { getDb } from "@/lib/db/schema"
import { deviceTimeZone } from "@/lib/profile/timezone"
import {
  overdueFrom,
  parseCalendarEvents,
  parseMoment,
  planAgenda,
  type CalendarEvent,
} from "./calendar"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  findPersonalSourceMcpServer,
  normalizePersonalToolName,
  type PersonalDataSourceId,
} from "./presets"

const DEFAULT_SOURCE_TIMEOUT_MS = 5_000
const CALENDAR_LOOKAHEAD_MS = 48 * 60 * 60 * 1_000
/** What each service is asked for: conflicts and overdue work are looked for in all of it. */
const EVENTS_PER_READ = 50
const MAILS_PER_READ = 20
const TASK_LISTS_PER_READ = 20
const TASKS_PER_READ = 20
/** What reaches the briefing; the rest is counted, not dropped in silence. */
const MAX_EVENTS = 12
const MAX_MAILS_PER_SOURCE = 8
const MAX_TASKS_PER_SOURCE = 8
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
  /** The person's zone, for the times a summary names. Defaults to the device's. */
  timeZone?: string
  deps?: ExternalRadarSignalDeps
}

export interface ExternalRadarSignals {
  items: RadarDataItem[]
  /** One row per enabled source: what was read of it, and what was not. */
  sources: RadarSourceCoverage[]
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

const NOTHING_FOUND = /^(?:no\b|0 |none\b|there are no\b)/i

/**
 * The rows of one answer, or `null` for an answer this reader cannot make out:
 * a shape it does not know is not an empty calendar.
 */
function readRows(result: InvokeMcpToolResult | undefined): Record<string, unknown>[] | null {
  if (!result || result.isError) return null
  const payload = parseMcpToolPayload(result)
  if (typeof payload === "string" && !NOTHING_FOUND.test(payload)) return null
  return extractRecords(payload)
}

/** Whether the service says there is more than it returned. */
function hasMore(result: InvokeMcpToolResult | undefined): boolean {
  if (!result) return false
  const payload = asRecord(parseMcpToolPayload(result))
  if (!payload) return false
  return (
    Boolean(payload["@odata.nextLink"] ?? payload.nextPageToken) ||
    (Array.isArray(payload.partialFailures) && payload.partialFailures.length > 0)
  )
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
  }
  return ""
}

/** What one source gave: rows for the merged agenda, items of its own, and what it held back. */
interface SourceRead {
  events: CalendarEvent[]
  items: RadarDataItem[]
  /** One entry per read the source needed; `false` when that read failed. */
  reads: boolean[]
  omitted: number
  truncated: boolean
}

class SourceNotConnectedError extends Error {}

function emptyRead(): SourceRead {
  return { events: [], items: [], reads: [], omitted: 0, truncated: false }
}

function addMails(
  into: SourceRead,
  sourceId: PersonalDataSourceId,
  sourceLabel: string,
  rows: readonly Record<string, unknown>[],
  now: number
): void {
  const mails = rows.flatMap((row, idx) => {
    // Never fall back to raw message body `snippet`.
    const subject = pickString(row, ["subject", "title", "name"])
    if (!subject) return []
    const text = scrubExternalSummary(`Unread email awaiting reply (${sourceLabel}): ${subject}`)
    if (!text) return []
    const id = pickString(row, ["id", "threadId", "messageId"]) || `mail${idx}`
    const received = parseMoment(
      row.receivedDateTime ?? row.internalDate ?? row.date ?? row.receivedAt
    )
    const item: RadarDataItem = {
      id: `ext:${sourceId}:email:${stableExternalItemKey(id)}`,
      text,
      source: "external",
      at: received?.at ?? now,
      importance: 8,
      kind: "external-email",
      rev: "unread",
    }
    return [item]
  })
  into.items.push(...mails.slice(0, MAX_MAILS_PER_SOURCE))
  into.omitted += Math.max(0, mails.length - MAX_MAILS_PER_SOURCE)
}

function addTasks(
  into: SourceRead,
  sourceId: PersonalDataSourceId,
  sourceLabel: string,
  rows: readonly Record<string, unknown>[],
  now: number
): void {
  const tasks = rows.flatMap((row, idx) => {
    const summary = pickString(row, ["summary", "title", "subject", "name"])
    if (!summary) return []
    const due = parseMoment(row.due ?? row.dueDateTime ?? row.due_time ?? row.due_at ?? row.dueAt)
    const overdueAt = overdueFrom(due)
    const overdue = overdueAt !== undefined && overdueAt < now
    const label = overdue ? "Overdue external task" : "Pending external task"
    const text = scrubExternalSummary(
      `${label} (${sourceLabel}): ${summary}${due ? ` (due ${due.raw})` : ""}`
    )
    if (!text) return []
    const id = pickString(row, ["guid", "id", "taskId", "task_guid"]) || `task${idx}`
    const item: RadarDataItem = {
      id: `ext:${sourceId}:task:${stableExternalItemKey(id)}`,
      text,
      source: "external",
      at: overdue ? overdueAt : now,
      importance: overdue ? 9 : 8,
      kind: "external-task",
      rev: stableExternalItemKey(`${overdue}|${due?.raw ?? ""}`),
    }
    return [{ item, dueAt: overdueAt ?? Infinity }]
  })
  // The most overdue first, then the soonest due.
  tasks.sort((a, b) => a.dueAt - b.dueAt)
  into.items.push(...tasks.slice(0, MAX_TASKS_PER_SOURCE).map((task) => task.item))
  into.omitted += Math.max(0, tasks.length - MAX_TASKS_PER_SOURCE)
}

function isUsableMcpServer(server: McpServer | undefined): server is McpServer {
  if (!server || !server.enabled) return false
  const trustState = server.trust?.state ?? "legacy"
  return trustState === "trusted" || trustState === "legacy"
}

async function readLark(
  now: number,
  timeoutMs: number,
  deps: ExternalRadarSignalDeps
): Promise<SourceRead> {
  const exec = deps.execLarkCli ?? execLarkCli
  const read = emptyRead()
  const [agenda, tasks] = await Promise.all(
    [
      // `+agenda` covers today only unless it is given both ends.
      [
        "calendar",
        "+agenda",
        "--start",
        toRfc3339Seconds(now),
        "--end",
        toRfc3339Seconds(now + CALENDAR_LOOKAHEAD_MS),
      ],
      ["task", "+get-my-tasks", "--complete=false", "--page-limit", String(TASKS_PER_READ)],
    ].map((args) => exec({ args, identity: "user", timeoutMs }).catch(() => undefined))
  )
  read.reads.push(agenda?.status === "ok", tasks?.status === "ok")
  if (agenda?.status === "ok") {
    read.events.push(...parseCalendarEvents("lark", extractRecords(agenda.data)))
  }
  if (tasks?.status === "ok") {
    addTasks(read, "lark", "Lark", extractRecords(tasks.data), now)
  }
  return read
}

/** The MCP server a source goes through, ready to call its read-only tools. */
async function openMcpSource(
  sourceId: PersonalDataSourceId,
  now: number,
  timeoutMs: number,
  signal: AbortSignal,
  deps: ExternalRadarSignalDeps
) {
  const findServer = deps.findMcpServer ?? findPersonalSourceMcpServer
  const invoke = deps.invokeMcpTool ?? invokeMcpTool
  const listTools = deps.listCachedTools ?? ((srv: McpServer) => defaultListCachedTools(srv, now))
  const server = await findServer(sourceId)
  if (!isUsableMcpServer(server)) throw new SourceNotConnectedError()
  const advertised = await listTools(server).catch(() => [])
  const call = (candidates: readonly string[], args: Record<string, unknown>) =>
    invokeResolvedMcpTool(invoke, server, advertised, candidates, args, signal, timeoutMs).then(
      ({ res }) => res
    )
  return { advertised, call }
}

type McpSource = Awaited<ReturnType<typeof openMcpSource>>

async function readGmail(source: McpSource, now: number): Promise<SourceRead> {
  const read = emptyRead()
  const res = await source.call(["search_emails"], {
    query: "is:unread newer_than:7d",
    maxResults: MAILS_PER_READ,
  })
  const text = res && !res.isError ? parseMcpToolPayload(res) : undefined
  // This server writes its errors as ordinary text, so text without a single
  // message in it is not an empty inbox.
  const written = typeof text === "string" ? extractGmailTextRecords(text) : []
  const rows = written.length > 0 ? written : readRows(res)
  read.reads.push(rows !== null)
  addMails(read, "gmail", "Gmail", rows ?? [], now)
  read.truncated = (rows?.length ?? 0) >= MAILS_PER_READ
  return read
}

async function readGoogleCalendar(source: McpSource, now: number): Promise<SourceRead> {
  const read = emptyRead()
  const res = await source.call(["list-events"], {
    calendarId: "primary",
    timeMin: toRfc3339Seconds(now),
    timeMax: toRfc3339Seconds(now + CALENDAR_LOOKAHEAD_MS),
  })
  const rows = readRows(res)
  read.reads.push(rows !== null)
  read.events.push(...parseCalendarEvents("google-calendar", rows ?? []))
  read.truncated = hasMore(res)
  return read
}

async function readOutlook(
  source: McpSource,
  now: number,
  signal: AbortSignal
): Promise<SourceRead> {
  const read = emptyRead()
  const startIso = new Date(now).toISOString()
  const endIso = new Date(now + CALENDAR_LOOKAHEAD_MS).toISOString()
  const view = resolveAdvertisedToolName(source.advertised, [
    "get-calendar-view",
    "list-calendar-events",
  ])
  const listEvents = () =>
    source.call(["list-calendar-events"], {
      // Whatever still runs at `now` counts too, so the end is compared.
      filter: `end/dateTime ge '${startIso}' and start/dateTime le '${endIso}'`,
      top: EVENTS_PER_READ,
    })
  const readCalendar = async () => {
    if (normalizePersonalToolName(view.toolName) !== "get_calendar_view") return listEvents()
    const res = await source.call(["get-calendar-view"], {
      startDateTime: startIso,
      endDateTime: endIso,
      top: EVENTS_PER_READ,
    })
    return !signal.aborted && !view.matchedFromCache && isUnknownToolError(res) ? listEvents() : res
  }

  const [calendar, mail, lists] = await Promise.all([
    readCalendar(),
    source.call(["list-mail-messages"], { filter: "isRead eq false", top: MAILS_PER_READ }),
    source.call(["list-todo-task-lists"], { top: TASK_LISTS_PER_READ }),
  ])

  const events = readRows(calendar)
  const mails = readRows(mail)
  const taskLists = readRows(lists)
  read.reads.push(events !== null, mails !== null, taskLists !== null)
  read.events.push(...parseCalendarEvents("outlook", events ?? []))
  addMails(read, "outlook", "Outlook", mails ?? [], now)

  const listIds = (taskLists ?? [])
    .map((row) => pickString(row, ["id", "todoTaskListId"]))
    .filter(Boolean)
  const perList = signal.aborted
    ? []
    : await Promise.all(
        listIds.map((todoTaskListId) =>
          source.call(["list-todo-tasks"], {
            todoTaskListId,
            filter: "status ne 'completed'",
            top: TASKS_PER_READ,
          })
        )
      )
  const tasks = perList.map(readRows)
  if (tasks.length > 0) read.reads.push(tasks.every((rows) => rows !== null))
  addTasks(
    read,
    "outlook",
    "Outlook",
    tasks.flatMap((rows) => rows ?? []),
    now
  )
  read.truncated = [calendar, mail, lists, ...perList].some(hasMore)
  return read
}

function agendaItems(
  events: readonly CalendarEvent[],
  now: number,
  timeZone: string
): { items: RadarDataItem[]; omitted: Map<PersonalDataSourceId, number> } {
  const omitted = new Map<PersonalDataSourceId, number>()
  const items: RadarDataItem[] = []
  for (const event of planAgenda(events, now, timeZone)) {
    const [sourceId] = event.sources
    if (items.length >= MAX_EVENTS) {
      omitted.set(sourceId, (omitted.get(sourceId) ?? 0) + 1)
      continue
    }
    const conflict = event.overlaps.length > 0
    const label = conflict ? "Calendar conflict" : "Upcoming calendar event"
    const others = event.overlaps.slice(0, 2).join(" and ")
    const more = event.overlaps.length - 2
    const text = scrubExternalSummary(
      `${label} (${event.sources.map((id) => SOURCE_LABELS[id]).join(", ")}): ${event.title}` +
        (event.when ? ` at ${event.when}` : "") +
        (conflict ? `, overlaps ${others}${more > 0 ? ` and ${more} more` : ""}` : "")
    )
    if (!text) continue
    items.push({
      id: `ext:${sourceId}:calendar:${stableExternalItemKey(event.id)}`,
      text,
      source: "external",
      at: event.startsAt !== undefined && event.startsAt <= now ? event.startsAt : now,
      importance: conflict ? 9 : 7,
      kind: conflict ? "external-calendar-conflict" : "external-calendar",
      rev: stableExternalItemKey(JSON.stringify([event.when, event.overlaps])),
    })
  }
  return { items, omitted }
}

function coverageOf(
  source: PersonalDataSourceId,
  read: SourceRead,
  omitted: number,
  timedOut: boolean
): RadarSourceCoverage {
  const failed = read.reads.filter((ok) => !ok).length
  const reason: RadarCoverageReason | undefined =
    failed > 0 ? (timedOut ? "timeout" : "failed") : read.truncated ? "truncated" : undefined
  return {
    source,
    status:
      failed > 0 && failed === read.reads.length
        ? "unavailable"
        : reason || omitted > 0
          ? "partial"
          : "ok",
    ...(reason ? { reason } : {}),
    ...(omitted > 0 ? { omitted } : {}),
  }
}

/**
 * Read calendars, unread mail and tasks from the sources the person opted in.
 * One that cannot be read never blocks the others, and is reported as such: an
 * empty answer and no answer are different things to a briefing.
 */
export async function collectExternalRadarSignals(
  options: CollectExternalRadarOptions = {}
): Promise<ExternalRadarSignals> {
  throwIfAborted(options.signal)
  const enabled = options.enabledSources ?? {}
  const activeSources = PERSONAL_DATA_SOURCE_PRESETS.map((preset) => preset.id).filter(
    (id) => enabled[id] === true
  )
  const now = options.now ?? Date.now()
  const timeoutMs = options.timeoutMs ?? DEFAULT_SOURCE_TIMEOUT_MS
  const deps = options.deps ?? {}

  const results = await Promise.all(
    activeSources.map(async (sourceId) => {
      const timed = createTimedSignal(options.signal, timeoutMs)
      try {
        let read: SourceRead
        if (sourceId === "lark") {
          read = await readLark(now, timeoutMs, deps)
        } else {
          const source = await openMcpSource(sourceId, now, timeoutMs, timed.signal, deps)
          read =
            sourceId === "gmail"
              ? await readGmail(source, now)
              : sourceId === "google-calendar"
                ? await readGoogleCalendar(source, now)
                : await readOutlook(source, now, timed.signal)
        }
        return { sourceId, read, timedOut: timed.signal.aborted }
      } catch (err) {
        if (options.signal?.aborted) throw err
        const failure: RadarCoverageReason =
          err instanceof SourceNotConnectedError
            ? "not-connected"
            : timed.signal.aborted
              ? "timeout"
              : "failed"
        return { sourceId, failure }
      } finally {
        timed.dispose()
      }
    })
  )
  throwIfAborted(options.signal)

  const reads = results.flatMap(({ read }) => (read ? [read] : []))
  const agenda = agendaItems(
    reads.flatMap((read) => read.events),
    now,
    options.timeZone ?? deviceTimeZone()
  )
  return {
    items: [...agenda.items, ...reads.flatMap((read) => read.items)],
    sources: results.map(({ sourceId, read, timedOut, failure }) =>
      read
        ? coverageOf(
            sourceId,
            read,
            read.omitted + (agenda.omitted.get(sourceId) ?? 0),
            timedOut === true
          )
        : { source: sourceId, status: "unavailable", reason: failure }
    ),
  }
}

const SOURCE_LABELS: Record<PersonalDataSourceId, string> = {
  lark: "Lark",
  gmail: "Gmail",
  "google-calendar": "Google Calendar",
  outlook: "Outlook / Microsoft 365",
}

export type ExternalRadarItemKind = "calendar" | "email" | "task"

const ITEM_KINDS: ReadonlySet<string> = new Set<ExternalRadarItemKind>([
  "calendar",
  "email",
  "task",
])

/**
 * What a stored external reference points at: the service and the kind of item.
 * Nothing of its content is kept (B1 zero-copy invariant), so there is no more
 * to say about it here.
 */
export function parseExternalRadarSource(
  id: string
): { sourceId: PersonalDataSourceId; kind: ExternalRadarItemKind } | null {
  const [prefix, sourceId, kind, key] = id.split(":")
  if (prefix !== "ext" || !key || !(sourceId in SOURCE_LABELS) || !ITEM_KINDS.has(kind)) return null
  return { sourceId: sourceId as PersonalDataSourceId, kind: kind as ExternalRadarItemKind }
}
