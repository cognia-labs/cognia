/**
 * Reads every queue that holds something waiting on the person, and keeps one
 * list of it for as long as anything shows it. The badge and the page share a
 * feed, so a change is read and put together once.
 *
 * Each queue is read, and can fail, on its own: rows it gave before stay in the
 * list, and `gaps` names it, as it does one that holds more than was read, so an
 * empty list is only ever "nothing waits" when every queue said so. Deadlines pass without a write, so the list also
 * recomputes at the next one, and when the app comes back to the front.
 */

import Dexie from "dexie"

import {
  getAttentionReadState,
  getAttentionSnapshot,
  retryAttentionRead,
  subscribeAttention,
} from "@/lib/attention/attention-store"
import {
  listInboundRecoveryJobs,
  onRemoteRecoveryResolved,
  type InboundRecoveryJob,
} from "@/lib/connectors/inbound-recovery"
import type { InboxWriteRoute } from "@/lib/connectors/inbox-writes/route"
import { getDb } from "@/lib/db/schema"
import type { RunApprovalSummary } from "@/lib/execution/run-approvals"
import { listPairedSuggestions } from "@/lib/radar/paired-suggestions"
import {
  dropSettledSuggestions,
  listOpenRadarSuggestions,
  type OpenRadarSuggestion,
} from "@/lib/radar/suggestions"
import { resolveOperationAvailability } from "@/lib/runtime/operation-availability"
import { getRuntimeSnapshot, subscribeRuntimeSnapshot } from "@/lib/runtime/runtime-snapshot-store"
import { isPage, walkPages, type Page } from "@/lib/tauri/companion-paging"
import { subscribePairedTaskChanges } from "@/lib/scheduler/scheduler-host-target"
import { onTransportChange, transport } from "@/lib/tauri/transport-instance"
import { subscribeActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { listApprovedWithFollowUp } from "@/lib/db/connector-drafts"
import { listAwaitingDeliveryVerdict, OUTBOUND_TERMINAL_RETENTION_MS } from "@/lib/db/outbound-jobs"
import { listHostHumanInputRequests } from "@/lib/db/workflow-human-input"
import {
  listPendingApprovals,
  listStoredApprovals,
  type PendingApproval,
} from "@/lib/workflow/runtime/approval-registry"
import {
  listFailedTasks,
  listOpenDrafts,
  listOverdueConversations,
  listStalledGoals,
  listStuckAgentTasks,
  nextConversationDeadline,
} from "@/lib/db/obligations"
import { listWaitingResults } from "@/lib/issues/waiting-results"
import {
  buildPersonalResponsibilities,
  nextDeadline,
  type FailedTask,
  type PersonalResponsibilityItem,
  type ResponsibilityInputs,
  type ResponsibilityKind,
  type WorkflowForm,
} from "@/lib/inbox/responsibilities"

/** The queues, by what they hold. */
export type ResponsibilitySource =
  | "drafts"
  /** Approved drafts that set off more than their message. */
  | "followUps"
  | "conversations"
  | "goals"
  | "tasks"
  | "recoveries"
  /** Messages this device sent without learning whether they arrived. */
  | "unknownDeliveries"
  /** Results of issues and board tasks no person has judged. */
  | "results"
  /** Board tasks whose dependency can no longer finish. */
  | "stuckTasks"
  | "suggestions"
  /** What this device itself asks: chats, squads and runs. */
  | "attention"
  /** The paired Host's run and bot approvals. */
  | "approvals"
  | "workflowApprovals"
  | "workflowForms"

/** A queue the list may lack something of. */
export interface ResponsibilityGap {
  source: ResponsibilitySource
  /**
   * `not-permitted`: the Host does not let this device read it. `not-supported`:
   * the Host is too old to be asked. `more`: it answered, and holds more.
   */
  reason: "failed" | "not-permitted" | "not-supported" | "more"
  /** When it last answered; its rows in the list are from then. */
  readAt?: number
}

export interface ResponsibilityList {
  items: readonly PersonalResponsibilityItem[]
  countsByKind: Readonly<Record<ResponsibilityKind, number>>
  /** Whether a queue has not answered at all yet. */
  loading: boolean
  gaps: readonly ResponsibilityGap[]
}

export interface ResponsibilityScope {
  /** The account database (`activeDatabaseEpoch`). */
  epoch: number
  route: InboxWriteRoute
  /** The paired Host on the `remote` route. */
  host: string
}

const NO_COUNTS: Readonly<Record<ResponsibilityKind, number>> = Object.freeze({
  outbound_draft: 0,
  hitl_approval: 0,
  sla_overdue: 0,
  blocked_commitment: 0,
  delivery_unknown: 0,
  result_verdict: 0,
  radar_suggestion: 0,
})

/** The list of a scope nobody has read yet. */
export const UNREAD_RESPONSIBILITIES: ResponsibilityList = Object.freeze({
  items: [],
  countsByKind: NO_COUNTS,
  loading: true,
  gaps: [],
})

/** The queues this feed reads itself; the attention store keeps its own. */
type ReadSource = Exclude<ResponsibilitySource, "attention">
type SourceRows = Required<Pick<ResponsibilityInputs, ReadSource>>

interface SourceRead<T> {
  /** `undefined` until it first answers. */
  rows?: T
  readAt?: number
  gap?: ResponsibilityGap["reason"]
}

type Reads = { [K in ReadSource]?: SourceRead<SourceRows[K]> }

const MAX_HOST_APPROVALS = 200
/** `setTimeout` holds a signed 32-bit delay; a longer one fires at once. */
const MAX_DELAY_MS = 2_147_483_647
/** How often a queue is asked for whose changes the Host does not announce. */
const HOST_REFRESH_MS = 30_000

/** A queue that was not read, for a reason other than a failure. */
class NotReadError extends Error {
  constructor(readonly gap: ResponsibilityGap["reason"]) {
    super(gap)
  }
}

/** What a queue answered; `more` when it holds rows beyond these. */
interface HostAnswer<T> {
  rows: T
  more?: boolean
}

/** Titles by conversation key; a title that cannot be read is not worth failing a queue for. */
async function readTitles(
  rows: readonly { conversationKey: string; sessionId?: string }[]
): Promise<ReadonlyMap<string, string>> {
  if (rows.length === 0) return new Map()
  try {
    const db = getDb()
    const sessionIds = new Map<string, string>()
    for (const row of rows) if (row.sessionId) sessionIds.set(row.conversationKey, row.sessionId)
    const unknown = rows.filter((row) => !row.sessionId).map((row) => row.conversationKey)
    if (unknown.length > 0) {
      const known = await db.conversationOverrides.where("conversationKey").anyOf(unknown).toArray()
      for (const row of known) sessionIds.set(row.conversationKey, row.sessionId)
    }
    const keys = [...sessionIds.keys()]
    const sessions = await db.sessions.bulkGet([...sessionIds.values()])
    return new Map(
      keys.flatMap((key, index) => {
        const title = sessions[index]?.title
        return title ? [[key, title] as const] : []
      })
    )
  } catch {
    return new Map()
  }
}

async function readHostApprovals(): Promise<HostAnswer<RunApprovalSummary[]>> {
  const { items, stoppedAt } = await walkPages(
    async (pageToken) => {
      const page = await transport.call(
        "execution_run_approval_list",
        pageToken ? { pageToken } : {}
      )
      return isPage(page) ? (page as Page<RunApprovalSummary>) : { items: [] }
    },
    { maxItems: MAX_HOST_APPROVALS }
  )
  return { rows: items, more: stoppedAt !== undefined }
}

async function readHostWorkflowApprovals(): Promise<HostAnswer<PendingApproval[]>> {
  const result = await transport.call<{ approvals?: PendingApproval[] } | null>(
    "workflow_approval_list",
    {}
  )
  return { rows: result?.approvals ?? [] }
}

async function readHostWorkflowForms(): Promise<HostAnswer<WorkflowForm[]>> {
  const result = await transport.call<{ requests?: WorkflowForm[] } | null>(
    "workflow_human_input_list",
    {}
  )
  return { rows: result?.requests ?? [] }
}

async function readHostRecoveries(): Promise<HostAnswer<InboundRecoveryJob[]>> {
  const result = await transport.call<{ jobs?: InboundRecoveryJob[] } | null>(
    "connector_inbound_recovery_get",
    { all: true }
  )
  return { rows: result?.jobs ?? [] }
}

async function readHostFailedTasks(): Promise<HostAnswer<FailedTask[]>> {
  const { pairedSchedulerDataSource } = await import("@/lib/scheduler/scheduler-data-source")
  return { rows: await pairedSchedulerDataSource.listFailedTasks() }
}

async function readHostSuggestions(): Promise<HostAnswer<OpenRadarSuggestion[]>> {
  const { suggestions, more } = await listPairedSuggestions()
  return { rows: suggestions, more }
}

interface HostSource<K extends ReadSource> {
  command: string
  read: () => Promise<HostAnswer<SourceRows[K]>>
  /** The Host's own announcements that this queue changed. Without any it is asked now and then. */
  events: readonly string[]
  /** A Host that cannot be asked may hold something all the same, and the person has to know. */
  mayHoldUnasked?: true
}

type HostSourceId =
  "approvals" | "workflowApprovals" | "workflowForms" | "recoveries" | "tasks" | "suggestions"

const HOST_SOURCES: { [K in HostSourceId]: HostSource<K> } = {
  approvals: {
    command: "execution_run_approval_list",
    read: readHostApprovals,
    events: ["run://approval-pending", "run://approval-resolved"],
  },
  workflowApprovals: {
    command: "workflow_approval_list",
    read: readHostWorkflowApprovals,
    events: ["workflow://approval-request", "workflow://approval-resolved"],
  },
  workflowForms: {
    command: "workflow_human_input_list",
    read: readHostWorkflowForms,
    events: ["workflow://human-input-request", "workflow://human-input-resolved"],
  },
  recoveries: {
    command: "connector_inbound_recovery_get",
    read: readHostRecoveries,
    events: [],
  },
  tasks: { command: "scheduled_task_list", read: readHostFailedTasks, events: [] },
  suggestions: {
    command: "radar_suggestion_list",
    read: readHostSuggestions,
    events: [],
    mayHoldUnasked: true,
  },
}
const HOST_SOURCE_IDS = Object.keys(HOST_SOURCES) as HostSourceId[]
const UNANNOUNCED = HOST_SOURCE_IDS.filter((id) => HOST_SOURCES[id].events.length === 0)

/** A Host too old for a queue holds nothing in it, unless it is one it only cannot tell of. */
async function askHost<K extends HostSourceId>(id: K): Promise<HostAnswer<SourceRows[K]>> {
  const { command, read, mayHoldUnasked }: HostSource<K> = HOST_SOURCES[id]
  const nothing = () => {
    if (mayHoldUnasked) throw new NotReadError("not-supported")
    return { rows: [] as unknown as SourceRows[K] }
  }
  const { state, reason } = resolveOperationAvailability({
    snapshot: getRuntimeSnapshot(),
    command,
  })
  if (state === "requires-grant") throw new NotReadError("not-permitted")
  if (reason === "operation-unavailable") return nothing()
  try {
    return await read()
  } catch (error) {
    const { isUnknownCommandError } = await import("@/lib/scheduler/scheduler-data-source")
    if (isUnknownCommandError(error)) return nothing()
    throw error
  }
}

class ResponsibilityFeed {
  snapshot: ResponsibilityList = UNREAD_RESPONSIBILITIES
  readonly listeners = new Set<() => void>()
  private readonly remote: boolean
  private readonly reads: Reads = {}
  private titles: ReadonlyMap<string, string> = new Map()
  private titledRows = ""
  private suggestions: readonly OpenRadarSuggestion[] = []
  private nextDueAt: number | undefined
  private now = Date.now()
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly queries = new Map<string, () => void>()
  /** The read of each queue that is under way. */
  private readonly hostTurns = new Map<HostSourceId, symbol>()
  /** Whether the approvals the desktop shell keeps are in the database, once it answered. */
  private nativeCopied: boolean | undefined
  private nativeTurn: symbol | undefined
  private hostEvents: (() => void)[] = []
  private cleanups: (() => void)[] = []

  constructor(scope: ResponsibilityScope) {
    this.remote = scope.route === "remote"
  }

  start(): void {
    this.readLocal()
    this.cleanups.push(subscribeAttention(() => this.rebuild()))
    const onVisible = () => {
      if (document.visibilityState !== "visible") return
      // Timers are held back in a hidden or sleeping window.
      this.advance()
      if (this.remote) void this.readHost()
      else void this.copyNativeApprovals()
    }
    document.addEventListener("visibilitychange", onVisible)
    this.cleanups.push(() => document.removeEventListener("visibilitychange", onVisible))
    if (this.remote) this.watchHost()
    else void this.copyNativeApprovals()
    this.rebuild()
  }

  stop(): void {
    clearTimeout(this.timer)
    this.hostTurns.clear()
    this.nativeTurn = undefined
    for (const off of [...this.queries.values(), ...this.hostEvents, ...this.cleanups]) off()
    this.queries.clear()
    this.hostEvents = []
    this.cleanups = []
  }

  /** Ask every queue again. */
  async refresh(): Promise<void> {
    this.advance()
    this.readLocal()
    retryAttentionRead()
    await (this.remote ? this.readHost() : this.copyNativeApprovals())
  }

  private query<T>(id: string, load: () => Promise<T>, receive: (rows: T | null) => void): void {
    this.queries.get(id)?.()
    let active = true
    // `Dexie.liveQuery`, not a named import: see `attention-store.ts`. A query
    // that throws ends its subscription, so the failure travels as a value and
    // the next write to what it read tries again.
    const subscription = Dexie.liveQuery(async () => {
      try {
        return { rows: await load() }
      } catch {
        return null
      }
    }).subscribe((result) => {
      if (active) receive(result && result.rows)
    })
    this.queries.set(id, () => {
      active = false
      subscription.unsubscribe()
    })
  }

  private settle<K extends ReadSource>(
    source: K,
    rows: SourceRows[K] | null,
    gap: ResponsibilityGap["reason"] | undefined = rows ? undefined : "failed"
  ): void {
    const before = this.reads[source] as SourceRead<SourceRows[K]> | undefined
    const next: SourceRead<SourceRows[K]> = {
      ...(rows ? { rows, readAt: Date.now() } : before),
      gap,
    }
    ;(this.reads as Record<K, SourceRead<SourceRows[K]>>)[source] = next
    this.rebuild()
  }

  /**
   * The desktop shell keeps approval steps outside the window's database too.
   * Reading them stores them, which the live query then reports. Until that is
   * done, none in the database does not mean that none waits.
   */
  private async copyNativeApprovals(): Promise<void> {
    const turn = Symbol()
    this.nativeTurn = turn
    const copied = await listPendingApprovals().then(
      () => true,
      () => false
    )
    if (this.nativeTurn !== turn) return
    this.nativeCopied = copied
    this.rebuild()
  }

  private readLocal(): void {
    this.query(
      "drafts",
      () => listOpenDrafts(this.now),
      (rows) => this.settle("drafts", rows)
    )
    this.query(
      "followUps",
      () => listApprovedWithFollowUp(this.now - OUTBOUND_TERMINAL_RETENTION_MS),
      (rows) => this.settle("followUps", rows)
    )
    this.readConversations()
    this.query("goals", listStalledGoals, (rows) => this.settle("goals", rows))
    this.query(
      "unknownDeliveries",
      () => listAwaitingDeliveryVerdict({ ofPairedHost: this.remote }),
      (rows) => this.settle("unknownDeliveries", rows)
    )
    this.query("results", listWaitingResults, (rows) => this.settle("results", rows))
    this.query("stuckTasks", listStuckAgentTasks, (rows) => this.settle("stuckTasks", rows))
    // The paired Host's schedule and briefings are not mirrored here, and are
    // asked for: this device's own would be another machine's answer.
    if (this.remote) return
    this.query("tasks", listFailedTasks, (rows) => this.settle("tasks", rows))
    this.query("workflowApprovals", listStoredApprovals, (rows) =>
      this.settle("workflowApprovals", rows)
    )
    this.query("workflowForms", listHostHumanInputRequests, (rows) =>
      this.settle("workflowForms", rows)
    )
    this.query(
      "recoveries",
      () => listInboundRecoveryJobs(),
      (rows) => this.settle("recoveries", rows)
    )
    this.query("suggestions", listOpenRadarSuggestions, (rows) => {
      if (!rows) return this.settle("suggestions", null)
      this.suggestions = rows
      this.readSettledSuggestions()
    })
  }

  /** Split from the reports, which are large: this one repeats on every change to what is owed. */
  private readSettledSuggestions(): void {
    const suggestions = this.suggestions
    this.query(
      "suggestions:open",
      () => dropSettledSuggestions(suggestions),
      (rows) => this.settle("suggestions", rows)
    )
  }

  /** Bound to the clock: the query itself asks for what is overdue now. */
  private readConversations(): void {
    const now = this.now
    this.query(
      "conversations",
      async () => ({
        rows: await listOverdueConversations(now),
        nextDueAt: await nextConversationDeadline(now),
      }),
      (result) => {
        this.nextDueAt = result?.nextDueAt
        this.settle("conversations", result && result.rows)
      }
    )
  }

  private readTitlesOf(rows: readonly { conversationKey: string; sessionId?: string }[]): void {
    const titled = rows.map((row) => `${row.conversationKey}\n${row.sessionId ?? ""}`).join("\n")
    if (titled === this.titledRows) return
    this.titledRows = titled
    this.query(
      "titles",
      () => readTitles(rows),
      (titles) => {
        this.titles = titles ?? this.titles
        this.rebuild()
      }
    )
  }

  private watchHost(): void {
    const bindEvents = () => {
      for (const off of this.hostEvents) off()
      const announced =
        typeof transport.subscribe === "function"
          ? HOST_SOURCE_IDS.flatMap((id) =>
              HOST_SOURCES[id].events.map((channel) =>
                transport.subscribe(channel, () => void this.readHostSource(id))
              )
            )
          : []
      // What this device changes in the Host's schedule, it need not wait to hear.
      const changed = subscribePairedTaskChanges(() => void this.readHostSource("tasks"))
      this.hostEvents = [...announced, changed]
    }
    const reconnect = () => {
      // Rows read over the previous link may be another Host's.
      for (const id of HOST_SOURCE_IDS) delete this.reads[id]
      this.rebuild()
      bindEvents()
      void this.readHost()
    }
    bindEvents()
    let online = getRuntimeSnapshot().connectionState === "online"
    const onLink = () => {
      const now = getRuntimeSnapshot().connectionState === "online"
      if (now && !online) void this.readHost()
      online = now
    }
    const interval = setInterval(() => {
      if (document.visibilityState !== "visible") return
      // One that has not answered yet is not asked a second time.
      for (const id of UNANNOUNCED) if (!this.hostTurns.has(id)) void this.readHostSource(id)
    }, HOST_REFRESH_MS)
    this.cleanups.push(
      onTransportChange(reconnect),
      subscribeActiveRemoteTransport(reconnect),
      subscribeRuntimeSnapshot(onLink),
      () => clearInterval(interval),
      onRemoteRecoveryResolved(() => void this.readHostSource("recoveries"))
    )
    void this.readHost()
  }

  private async readHost(): Promise<void> {
    await Promise.all(HOST_SOURCE_IDS.map((id) => this.readHostSource(id)))
  }

  private async readHostSource<K extends HostSourceId>(id: K): Promise<void> {
    const turn = Symbol()
    this.hostTurns.set(id, turn)
    let answer: HostAnswer<SourceRows[K]> | null = null
    let gap: ResponsibilityGap["reason"] | undefined
    try {
      answer = await askHost(id)
      if (answer.more) gap = "more"
    } catch (error) {
      gap = error instanceof NotReadError ? error.gap : "failed"
    }
    // A later read, another link or a closed feed has replaced this one.
    if (this.hostTurns.get(id) !== turn) return
    this.hostTurns.delete(id)
    this.settle(id, answer && answer.rows, gap)
  }

  /** What ran out makes room for what did not fit. */
  private readHeldBack(): void {
    for (const id of HOST_SOURCE_IDS) {
      if (this.reads[id]?.gap === "more") void this.readHostSource(id)
    }
  }

  /** Move the clock on: what ran out leaves, and what is newly overdue is asked for. */
  private advance(): void {
    this.now = Date.now()
    this.readConversations()
    this.rebuild()
  }

  private inputs(): ResponsibilityInputs {
    const { reads } = this
    return {
      now: this.now,
      titles: this.titles,
      drafts: reads.drafts?.rows,
      followUps: reads.followUps?.rows,
      conversations: reads.conversations?.rows,
      goals: reads.goals?.rows,
      tasks: reads.tasks?.rows,
      recoveries: reads.recoveries?.rows,
      unknownDeliveries: reads.unknownDeliveries?.rows,
      results: reads.results?.rows,
      stuckTasks: reads.stuckTasks?.rows,
      suggestions: reads.suggestions?.rows,
      attention: getAttentionSnapshot(),
      approvals: reads.approvals?.rows,
      workflowApprovals: reads.workflowApprovals?.rows,
      workflowForms: reads.workflowForms?.rows,
      origin: this.remote ? "remote" : "local",
    }
  }

  private expected(): ReadSource[] {
    const mirrored: ReadSource[] = [
      "drafts",
      "followUps",
      "unknownDeliveries",
      "conversations",
      "goals",
      "results",
      "stuckTasks",
    ]
    return this.remote
      ? [...mirrored, ...HOST_SOURCE_IDS]
      : [...mirrored, "tasks", "recoveries", "suggestions", "workflowApprovals", "workflowForms"]
  }

  private rebuild(): void {
    const inputs = this.inputs()
    const items = buildPersonalResponsibilities(inputs)
    const countsByKind = { ...NO_COUNTS }
    for (const item of items) countsByKind[item.kind] += 1
    const expected = this.expected()
    const attention = getAttentionReadState()
    const native = this.remote ? true : this.nativeCopied
    this.snapshot = {
      items,
      countsByKind,
      loading:
        attention === "loading" ||
        native === undefined ||
        expected.some((source) => !this.reads[source]),
      gaps: [
        ...(attention === "failed" ? [{ source: "attention", reason: "failed" } as const] : []),
        ...expected.flatMap((source) => {
          const { gap: own, readAt } = this.reads[source] ?? {}
          const gap = own ?? (source === "workflowApprovals" && native === false ? "failed" : null)
          return gap ? [{ source, reason: gap, ...(readAt !== undefined ? { readAt } : {}) }] : []
        }),
      ],
    }
    this.readTitlesOf([
      ...(inputs.drafts ?? []),
      ...(inputs.followUps ?? []),
      ...(inputs.conversations ?? []),
      ...[...(inputs.recoveries ?? []), ...(inputs.unknownDeliveries ?? [])].map(
        ({ conversationKey }) => ({ conversationKey })
      ),
    ])
    clearTimeout(this.timer)
    const deadline = nextDeadline(inputs, this.nextDueAt)
    if (deadline !== undefined) {
      const delay = Math.min(Math.max(deadline - Date.now(), 0) + 1, MAX_DELAY_MS)
      this.timer = setTimeout(() => {
        this.advance()
        if (this.remote) this.readHeldBack()
      }, delay)
    }
    for (const listener of [...this.listeners]) listener()
  }
}

const feeds = new Map<string, ResponsibilityFeed>()

const scopeKey = ({ epoch, route, host }: ResponsibilityScope) =>
  route === "remote" ? `${epoch}|remote|${host}` : `${epoch}|local`

/** The list of `scope` as it stands; `UNREAD_RESPONSIBILITIES` while nothing shows it. */
export function getResponsibilities(scope: ResponsibilityScope): ResponsibilityList {
  return feeds.get(scopeKey(scope))?.snapshot ?? UNREAD_RESPONSIBILITIES
}

/** Keep the list of `scope` read, and be told when it changes. */
export function subscribeResponsibilities(
  scope: ResponsibilityScope,
  listener: () => void
): () => void {
  const key = scopeKey(scope)
  const feed = feeds.get(key) ?? new ResponsibilityFeed(scope)
  feed.listeners.add(listener)
  if (!feeds.has(key)) {
    feeds.set(key, feed)
    feed.start()
  }
  return () => {
    if (!feed.listeners.delete(listener)) return
    if (feed.listeners.size > 0) return
    feed.stop()
    feeds.delete(key)
  }
}

/** Ask every queue of `scope` again. */
export async function refreshResponsibilities(scope: ResponsibilityScope): Promise<void> {
  await feeds.get(scopeKey(scope))?.refresh()
}
