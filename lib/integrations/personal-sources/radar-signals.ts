/**
 * Controlled read-only external signal collection for Attention Radar (`F6`).
 *
 * Collects transient summaries from explicitly opted-in personal data sources
 * (Lark Calendar & Tasks, Gmail, Google Calendar, Outlook / Microsoft 365):
 *  - Only runs for sources enabled in `attentionRadar.externalSources`.
 *  - Bounded by the caller's `AbortSignal` and one deadline for each source, all
 *    its calls together, so an offline or expired source never blocks local
 *    Radar generation. What answers after it is not waited for or used.
 *  - Every extracted summary is scrubbed via `@cognia/redact` (`redactText` +
 *    `hasNoLeakingPii`). Raw email/calendar bodies are never persisted into
 *    `radarReports.sources` (only `{ id, source: "external", at }`, matching B1).
 */

import { sha256Hex } from "@cognia/agent"
import { boundedFanOut } from "@cognia/primitives/bounded-fan-out"
import { raceWithAbortSignal } from "@cognia/primitives/with-timeout"
import { hasNoLeakingPii, normalizeForRedaction, redactText } from "@cognia/redact"
import { runtimeFingerprint } from "@/lib/mcp/runtime-gateway"
import {
  execLarkCli,
  type ExecLarkCliInput,
  type LarkCliResult,
} from "@/lib/auth-providers/feishu/cli/exec-lark-cli"
import { invokeMcpTool, type InvokeMcpToolInput, type InvokeMcpToolResult } from "@/lib/mcp/invoke"
import {
  PersonalCredentialRefusedError,
  type PersonalCredentialContext,
} from "@/lib/execution/personal-credential"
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
  isEventRow,
  overdueFrom,
  parseCalendarEvents,
  parseMoment,
  planAgenda,
  type CalendarEvent,
} from "./calendar"
import {
  PERSONAL_DATA_SOURCE_PRESETS,
  findPersonalSourceMcpServer,
  isUsableMcpServer,
  normalizePersonalToolName,
  type PersonalDataSourceId,
} from "./presets"
import { readAnswer, readToolAnswer, saysSignIn, toolText, type SourceAnswer } from "./read-answer"

const DEFAULT_SOURCE_TIMEOUT_MS = 5_000
const CALENDAR_LOOKAHEAD_MS = 48 * 60 * 60 * 1_000
/** What each service is asked for: conflicts and overdue work are looked for in all of it. */
const EVENTS_PER_READ = 50
const MAILS_PER_READ = 20
const TASK_LISTS_PER_READ = 20
const TASKS_PER_READ = 20
/** On the desktop each call starts and ends a server process of its own. */
const TASK_LISTS_AT_ONCE = 4
/** lark-cli counts pages here, and reads them one after the other. */
const LARK_TASK_PAGES = 5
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
  return /unknown tool|tool.*not found|unrecognized tool|invalid tool|method not found/i.test(
    toolText(res)
  )
}

/** What became of one call: an answer, or the error it ended with. */
interface ToolOutcome {
  res?: InvokeMcpToolResult
  error?: unknown
}

type CallTool = (toolName: string, args: Record<string, unknown>) => Promise<ToolOutcome>

async function callResolvedTool(
  call: CallTool,
  advertisedTools: readonly string[],
  candidates: readonly string[],
  args: Record<string, unknown>,
  signal: AbortSignal
): Promise<ToolOutcome> {
  const resolved = resolveAdvertisedToolName(advertisedTools, candidates)
  const first = await call(resolved.toolName, args)
  if (!signal.aborted && !resolved.matchedFromCache && isUnknownToolError(first.res)) {
    const alt = alternateSeparatorName(resolved.toolName)
    if (alt && alt !== resolved.toolName) return call(alt, args)
  }
  return first
}

export interface CollectExternalRadarOptions {
  enabledSources?: RadarExternalSourcesSettings
  now?: number
  signal?: AbortSignal
  timeoutMs?: number
  /** The person's zone, for the times a summary names. Defaults to the device's. */
  timeZone?: string
  /** On whose behalf it reads. A source behind a person's own login gives nothing without it. */
  credentialContext?: PersonalCredentialContext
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

/** The time one source has for everything it is asked. */
interface SourceBudget {
  signal: AbortSignal
  /** For a call that takes a duration: what is left, not the whole of it again. */
  leftMs: () => number
}

function createSourceBudget(
  parent: AbortSignal | undefined,
  timeoutMs: number
): SourceBudget & { dispose: () => void } {
  const controller = new AbortController()
  const deadline = Date.now() + timeoutMs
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
    leftMs: () => Math.max(1, deadline - Date.now()),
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
 * Messages from the text `@gongrzhe/server-gmail-autoauth-mcp` answers with:
 * a block of `ID:`, `Subject:`, `From:` and `Date:` lines for each, and no text
 * at all for a search without a hit. It writes its errors as ordinary text
 * too, so text with a block that is no message is `null`.
 */
function readGmailText(text: string): Record<string, unknown>[] | null {
  if (!text) return []
  const mails = text.split(/\n\s*\n+/).map((block) => {
    const rec: Record<string, unknown> = {}
    for (const line of block.split(/\r?\n/)) {
      const match = /^\s*(ID|Subject|Date|Received)\s*:\s*(.*?)\s*$/i.exec(line)
      if (!match) continue
      const key = match[1].toLowerCase()
      rec[key === "received" ? "date" : key] ??= match[2]
    }
    return rec
  })
  return mails.every((mail) => mail.id && mail.subject !== undefined) ? mails : null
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
  /** One entry per read the source needed: why it gave nothing, or `null` when it answered. */
  reads: (RadarCoverageReason | null)[]
  /** Things to do that were read and are not listed. */
  omitted: number
  /** The same for unread mail. */
  omittedMails: number
  /** It holds more than was read. */
  truncated: boolean
  moreMails: boolean
}

class SourceNotConnectedError extends Error {}

function emptyRead(): SourceRead {
  return {
    events: [],
    items: [],
    reads: [],
    omitted: 0,
    omittedMails: 0,
    truncated: false,
    moreMails: false,
  }
}

function whyFailed(error: unknown): RadarCoverageReason {
  if (error instanceof PersonalCredentialRefusedError) return "not-allowed"
  const message = error instanceof Error ? error.message : String(error ?? "")
  if (/^MCP execution (?:deny|ask)\b/.test(message)) return "not-allowed"
  if (saysSignIn(message)) return "sign-in"
  return /\btimed? ?out\b/i.test(message) ? "timeout" : "failed"
}

/** Enter one tool call into the read; `null` when it gave no answer that can be made out. */
function enter(
  into: SourceRead,
  { res, error }: ToolOutcome,
  readText?: Parameters<typeof readToolAnswer>[1]
): SourceAnswer | null {
  const answer = readToolAnswer(res, readText)
  into.reads.push(answer ? null : whyFailed(error ?? toolText(res)))
  return answer
}

function addEvents(
  into: SourceRead,
  sourceId: PersonalDataSourceId,
  answer: SourceAnswer | null
): void {
  if (!answer) return
  into.events.push(...parseCalendarEvents(sourceId, answer.rows))
  into.truncated ||= answer.partial || !answer.rows.every(isEventRow)
}

function addMails(
  into: SourceRead,
  sourceId: PersonalDataSourceId,
  sourceLabel: string,
  answer: SourceAnswer | null,
  now: number
): void {
  if (!answer) return
  const mails = answer.rows.flatMap((row, idx) => {
    // Never fall back to raw message body `snippet`.
    const subject = pickString(row, ["subject", "title", "name"])
    if (!subject) return []
    const text = scrubExternalSummary(`Unread email (${sourceLabel}): ${subject}`)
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
      importance: 5,
      kind: "external-email",
      rev: "unread",
    }
    return [item]
  })
  const listed = mails.slice(0, MAX_MAILS_PER_SOURCE)
  into.items.push(...listed)
  into.omittedMails += answer.rows.length - listed.length
  into.moreMails ||= answer.partial || answer.rows.length >= MAILS_PER_READ
}

function addTasks(
  into: SourceRead,
  sourceId: PersonalDataSourceId,
  sourceLabel: string,
  answer: SourceAnswer | null,
  now: number,
  timeZone: string
): void {
  if (!answer) return
  const tasks = answer.rows.flatMap((row, idx) => {
    const summary = pickString(row, ["summary", "title", "subject", "name"])
    if (!summary) return []
    const due = parseMoment(row.due ?? row.dueDateTime ?? row.due_time ?? row.due_at ?? row.dueAt)
    const overdueAt = overdueFrom(due, timeZone)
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
      rev: stableExternalItemKey(JSON.stringify([overdue, due?.raw, summary])),
    }
    return [{ item, dueAt: overdueAt ?? Infinity }]
  })
  // The most overdue first, then the soonest due.
  tasks.sort((a, b) => a.dueAt - b.dueAt)
  const listed = tasks.slice(0, MAX_TASKS_PER_SOURCE).map((task) => task.item)
  into.items.push(...listed)
  into.omitted += answer.rows.length - listed.length
  into.truncated ||= answer.partial
}

function whyLarkFailed(res: Extract<LarkCliResult, { status: "error" }>): RadarCoverageReason {
  switch (res.reason) {
    case "timeout":
      return "timeout"
    case "binary_not_found":
      return "not-connected"
    case "auth_unavailable":
      switch (res.authReason) {
        case "personal_access_refused":
          return "not-allowed"
        case "no_adapter":
        case "invalid_adapter":
        case "ambiguous_adapter":
        case "adapter_disabled":
          return "not-connected"
        default:
          return "sign-in"
      }
    default:
      return saysSignIn(`${res.message} ${res.stderr ?? ""}`) ? "sign-in" : "failed"
  }
}

async function readLark(
  now: number,
  budget: SourceBudget,
  timeZone: string,
  credentialContext: PersonalCredentialContext | undefined,
  deps: ExternalRadarSignalDeps
): Promise<SourceRead> {
  const exec = deps.execLarkCli ?? execLarkCli
  const read = emptyRead()
  const ask = async (args: readonly string[]): Promise<SourceAnswer | null> => {
    const res = await raceWithAbortSignal(
      exec({
        args,
        identity: "user",
        timeoutMs: budget.leftMs(),
        signal: budget.signal,
        credentialContext,
      }),
      budget.signal
    ).catch(() => undefined)
    const answer = res?.status === "ok" ? readAnswer(res.data) : null
    read.reads.push(answer ? null : res?.status === "error" ? whyLarkFailed(res) : "failed")
    return answer
  }
  const [agenda, tasks] = await Promise.all([
    // `+agenda` covers today only unless it is given both ends.
    ask([
      "calendar",
      "+agenda",
      "--start",
      toRfc3339Seconds(now),
      "--end",
      toRfc3339Seconds(now + CALENDAR_LOOKAHEAD_MS),
    ]),
    ask(["task", "+get-my-tasks", "--complete=false", "--page-limit", String(LARK_TASK_PAGES)]),
  ])
  addEvents(read, "lark", agenda)
  addTasks(read, "lark", "Lark", tasks, now, timeZone)
  return read
}

/** The MCP server a source goes through, ready to call its read-only tools. */
async function openMcpSource(
  sourceId: PersonalDataSourceId,
  now: number,
  { signal, leftMs }: SourceBudget,
  credentialContext: PersonalCredentialContext | undefined,
  deps: ExternalRadarSignalDeps
) {
  const findServer = deps.findMcpServer ?? findPersonalSourceMcpServer
  const invoke = deps.invokeMcpTool ?? invokeMcpTool
  const listTools = deps.listCachedTools ?? ((srv: McpServer) => defaultListCachedTools(srv, now))
  const server = await findServer(sourceId)
  if (!isUsableMcpServer(server)) throw new SourceNotConnectedError()
  const advertised = await listTools(server).catch(() => [])
  const callTool: CallTool = (toolName, args) =>
    raceWithAbortSignal(
      invoke({
        serverId: server.id,
        toolName,
        args,
        signal,
        surface: "workflow",
        interactive: false,
        deadlineMs: leftMs(),
        credentialContext,
      }),
      signal
    ).then(
      (res) => ({ res }),
      (error: unknown) => ({ error })
    )
  const call = (candidates: readonly string[], args: Record<string, unknown>) =>
    callResolvedTool(callTool, advertised, candidates, args, signal)
  return { advertised, call }
}

type McpSource = Awaited<ReturnType<typeof openMcpSource>>

async function readGmail(source: McpSource, now: number): Promise<SourceRead> {
  const read = emptyRead()
  const outcome = await source.call(["search_emails"], {
    query: "is:unread newer_than:7d",
    maxResults: MAILS_PER_READ,
  })
  addMails(read, "gmail", "Gmail", enter(read, outcome, readGmailText), now)
  return read
}

async function readGoogleCalendar(source: McpSource, now: number): Promise<SourceRead> {
  const read = emptyRead()
  const outcome = await source.call(["list-events"], {
    calendarId: "primary",
    timeMin: toRfc3339Seconds(now),
    timeMax: toRfc3339Seconds(now + CALENDAR_LOOKAHEAD_MS),
  })
  addEvents(read, "google-calendar", enter(read, outcome))
  return read
}

async function readOutlook(
  source: McpSource,
  now: number,
  timeZone: string,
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
    const outcome = await source.call(["get-calendar-view"], {
      startDateTime: startIso,
      endDateTime: endIso,
      top: EVENTS_PER_READ,
    })
    return !signal.aborted && !view.matchedFromCache && isUnknownToolError(outcome.res)
      ? listEvents()
      : outcome
  }

  const [calendar, mail, lists] = await Promise.all([
    readCalendar(),
    source.call(["list-mail-messages"], { filter: "isRead eq false", top: MAILS_PER_READ }),
    source.call(["list-todo-task-lists"], { top: TASK_LISTS_PER_READ }),
  ])
  addEvents(read, "outlook", enter(read, calendar))
  addMails(read, "outlook", "Outlook", enter(read, mail), now)

  const taskLists = enter(read, lists)
  read.truncated ||= taskLists?.partial === true
  const listIds = (taskLists?.rows ?? [])
    .map((row) => pickString(row, ["id", "todoTaskListId"]))
    .filter(Boolean)
    // The service may answer with more than it was asked for.
    .slice(0, TASK_LISTS_PER_READ)
  // Without its id a list's tasks cannot be asked for.
  read.truncated ||= listIds.length < (taskLists?.rows.length ?? 0)
  if (listIds.length === 0) return read
  const perList = await boundedFanOut(
    listIds,
    (todoTaskListId) =>
      source.call(["list-todo-tasks"], {
        todoTaskListId,
        filter: "status ne 'completed'",
        top: TASKS_PER_READ,
      }),
    { concurrency: TASK_LISTS_AT_ONCE, signal }
  )
  const tasks = perList.flatMap((list) => {
    if (list.status === "fulfilled") return enter(read, list.value) ?? []
    // The time was up before this list was read.
    read.reads.push("timeout")
    return []
  })
  // Together, so the most pressing of all lists come first.
  addTasks(
    read,
    "outlook",
    "Outlook",
    { rows: tasks.flatMap(({ rows }) => rows), partial: tasks.some(({ partial }) => partial) },
    now,
    timeZone
  )
  return read
}

function agendaItems(
  events: readonly CalendarEvent[],
  now: number,
  timeZone: string
): { items: RadarDataItem[]; omitted: Map<PersonalDataSourceId, number> } {
  const omitted = new Map<PersonalDataSourceId, number>()
  const leaveOut = (sourceId: PersonalDataSourceId) =>
    omitted.set(sourceId, (omitted.get(sourceId) ?? 0) + 1)
  const items: RadarDataItem[] = []
  for (const event of planAgenda(events, now, timeZone)) {
    const [sourceId] = event.sources
    if (items.length >= MAX_EVENTS) {
      leaveOut(sourceId)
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
    if (!text) {
      leaveOut(sourceId)
      continue
    }
    items.push({
      id: `ext:${sourceId}:calendar:${stableExternalItemKey(event.id)}`,
      text,
      source: "external",
      at: event.startsAt !== undefined && event.startsAt <= now ? event.startsAt : now,
      importance: conflict ? 9 : 7,
      kind: conflict ? "external-calendar-conflict" : "external-calendar",
      rev: stableExternalItemKey(JSON.stringify([event.when, event.overlaps, event.title])),
    })
  }
  return { items, omitted }
}

/** Of several failures the one the person can do something about is named. */
const REASON_ORDER: readonly RadarCoverageReason[] = [
  "not-allowed",
  "sign-in",
  "not-connected",
  "timeout",
  "failed",
]

function coverageOf(
  source: PersonalDataSourceId,
  read: SourceRead,
  omittedEvents: number,
  timedOut: boolean
): RadarSourceCoverage {
  const failures = read.reads.flatMap((why) =>
    why === null ? [] : [why === "failed" && timedOut ? "timeout" : why]
  )
  const missesWork = failures.length > 0 || read.truncated || read.omitted + omittedEvents > 0
  const reason =
    REASON_ORDER.find((why) => failures.includes(why)) ??
    (read.truncated || read.moreMails ? "truncated" : undefined)
  const omitted = read.omitted + read.omittedMails + omittedEvents
  const partial = Boolean(reason) || omitted > 0
  return {
    source,
    status:
      failures.length > 0 && failures.length === read.reads.length
        ? "unavailable"
        : partial
          ? "partial"
          : "ok",
    ...(reason ? { reason } : {}),
    ...(omitted > 0 ? { omitted } : {}),
    ...(partial && !missesWork ? { onlyMail: true as const } : {}),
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
  const timeZone = options.timeZone ?? deviceTimeZone()
  const { credentialContext, deps = {} } = options

  const results = await Promise.all(
    activeSources.map(async (sourceId) => {
      const timed = createSourceBudget(options.signal, timeoutMs)
      try {
        let read: SourceRead
        if (sourceId === "lark") {
          read = await readLark(now, timed, timeZone, credentialContext, deps)
        } else {
          const source = await raceWithAbortSignal(
            openMcpSource(sourceId, now, timed, credentialContext, deps),
            timed.signal
          )
          read =
            sourceId === "gmail"
              ? await readGmail(source, now)
              : sourceId === "google-calendar"
                ? await readGoogleCalendar(source, now)
                : await readOutlook(source, now, timeZone, timed.signal)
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
    timeZone
  )
  return {
    items: [...agenda.items, ...reads.flatMap((read) => read.items)],
    sources: results.map(({ sourceId, read, timedOut, failure }) =>
      read
        ? coverageOf(sourceId, read, agenda.omitted.get(sourceId) ?? 0, timedOut === true)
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
