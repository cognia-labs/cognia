/**
 * Issue trail → scheduler events, for issue wakeups.
 *
 * Subscribes `lib/issues/event-bus.ts` and publishes each entry as one
 * `issue:activity` scheduler event on `eventSource: "issue:<id>"`, so every
 * wakeup rule is an ordinary event-triggered task and the scheduler's
 * `[status+eventType]` index does the matching. Per entry it also:
 *
 *   - attributes the entry to the run that caused it (`attributeIssueEvent`)
 *     and forwards that run's wakeup lineage, which is what lets the fire
 *     gate suppress a rule's own echo and the executor see a loop;
 *   - publishes a derived `child_status_changed` / `child_stage_changed` on
 *     the PARENT's source, so a "wait for my sub-issues" rule watches one
 *     source however many children come and go, and a `child_removed` on the
 *     parent a child left (re-parented, detached, or deleted: a deleted child
 *     leaves no trail, so `lib/db` hands its departure in through
 *     {@link relayChildDepartures});
 *   - pauses the issue's own wakeups when it finishes (reopening does not
 *     resume them), and ensures the parent's platform rule when an issue
 *     gains a parent.
 *
 *   - releases what the issue's rules on other sources hold, once the issue
 *     can take it again (`isReleaseMoment`): the gate only hears the rules
 *     listening on the source that spoke.
 *
 * An entry is stored with a relay mark that is cleared once the scheduler's
 * rules have taken it. Installing the bridge replays what is still marked, so
 * an entry that committed just before a restart, a teardown or an account
 * switch is not lost; the gate and the executor drop one that was delivered.
 *
 * Entries are handled one at a time, as the bus delivers them. The bus only
 * publishes once the writer's transaction has committed, outside its zone
 * (`lib/db/issue-events.ts`), so the reads below see the committed rows and
 * an aborted write never reaches a rule. One at a time keeps a burst in
 * order, which the chain relies on.
 *
 * Before publishing, the bridge asks whether any active rule listens on the
 * issue (or its parent) at all, so an install with no wakeups pays two cheap
 * reads per trail entry (the issue row, the indexed listener lookup).
 */

import type {
  IssueActivityEventData,
  IssueEvent,
  IssueRun,
  IssueWakeupEventKind,
} from "@cognia/plugin-contract/types/issues/index"
import {
  ISSUE_ACTIVITY_EVENT,
  ISSUE_WAKEUP_TASK_TYPE,
  issueWakeupEventSource,
} from "@cognia/plugin-contract/types/issues/index"
import type { ChildDeparture } from "@/lib/db/issues"
import { onIssueEvent } from "@/lib/issues/event-bus"
import {
  actorOfPayload,
  attributeIssueEvent,
  isReleaseMoment,
  isTerminalIssueStatus,
  summarizeIssueEventPayload,
  type DepartedChild,
} from "./model"

/** Child trail kinds re-published on the parent's source, as their derived kind. */
const CHILD_KINDS: Partial<Record<string, IssueWakeupEventKind>> = {
  status_changed: "child_status_changed",
  stage_changed: "child_stage_changed",
}

/** Trail kinds that are records of a delivery, never inputs to another rule. */
const NOT_PUBLISHED: ReadonlySet<string> = new Set(["wakeup_fired"])

export interface IssueWakeupBridgeDeps {
  /** Sources that at least one active `issue:activity` task listens on. */
  listenedSources: () => Promise<Set<string>>
  publish: (data: IssueActivityEventData, source: string) => Promise<void>
  getIssue: (
    id: string
  ) => Promise<import("@cognia/plugin-contract/types/issues/index").Issue | undefined>
  listRuns: (issueId: string) => Promise<IssueRun[]>
  pauseWakeupsForIssue: (issueId: string) => Promise<unknown>
  ensureChildrenDoneWakeup: (parentId: string) => Promise<unknown>
  /** Send out what the issue's rules on other sources hold. */
  releaseHeld: (issueId: string) => Promise<unknown>
  /** Send out everything held that its issue can take now. */
  releaseAllHeld: () => Promise<unknown>
  /** Committed entries no bridge has handled yet, oldest first. */
  listUnrelayed: () => Promise<IssueEvent[]>
  markRelayed: (eventIds: readonly string[]) => Promise<void>
  onError: (error: unknown) => void
}

async function defaultListenedSources(): Promise<Set<string>> {
  const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
  const tasks = await schedulerDb.getActiveEventTasks(ISSUE_ACTIVITY_EVENT)
  const sources = new Set<string>()
  for (const task of tasks) {
    if (task.type !== ISSUE_WAKEUP_TASK_TYPE) {
      // A non-wakeup task listening on every issue (no source filter).
      if (!task.trigger.eventSource) sources.add("*")
      else sources.add(task.trigger.eventSource)
      continue
    }
    if (task.trigger.eventSource) sources.add(task.trigger.eventSource)
  }
  return sources
}

function defaultDeps(onError: (error: unknown) => void): IssueWakeupBridgeDeps {
  return {
    listenedSources: defaultListenedSources,
    publish: async (data, source) => {
      const { emitSchedulerEvent } = await import("@/lib/scheduler/event-integration")
      await emitSchedulerEvent(ISSUE_ACTIVITY_EVENT, data, source)
    },
    getIssue: async (id) => (await import("@/lib/db/issues")).getIssue(id),
    listRuns: async (issueId) => (await import("@/lib/db/issue-runs")).listIssueRuns({ issueId }),
    pauseWakeupsForIssue: async (issueId) =>
      (await import("./service")).pauseWakeupsForIssue(issueId),
    ensureChildrenDoneWakeup: async (parentId) =>
      (await import("./service")).ensureChildrenDoneWakeup(parentId),
    releaseHeld: async (issueId) =>
      (await import("./executor")).releaseHeldIssueWakeupsForIssue(issueId),
    releaseAllHeld: async () => (await import("./executor")).releaseAllHeldIssueWakeups(),
    listUnrelayed: async () => (await import("@/lib/db/issue-events")).listUnrelayedIssueEvents(),
    markRelayed: async (eventIds) =>
      (await import("@/lib/db/issue-events")).markIssueEventsRelayed(eventIds),
    onError,
  }
}

/** The activity data one trail entry publishes on its own issue's source. */
export function buildActivityData(
  event: IssueEvent,
  run: IssueRun | undefined
): IssueActivityEventData {
  const payload = event.payload
  const actor = actorOfPayload(payload)
  const transition =
    payload.kind === "status_changed"
      ? { from: payload.from, to: payload.to }
      : payload.kind === "stage_changed"
        ? { fromStage: payload.from ?? null, toStage: payload.to ?? null }
        : payload.kind === "triage_changed"
          ? { triageTo: payload.to ?? null }
          : payload.kind === "pr_state_changed"
            ? { prTo: payload.to }
            : payload.kind === "pr_checks_changed"
              ? { ciTo: payload.to }
              : {}
  // A person acting resets the chain: a revisit after a human is legitimate.
  const chain = actor?.kind === "human" ? [] : (run?.wakeup?.chain ?? [])
  return {
    issueId: event.issueId,
    subjectId: event.issueId,
    kind: event.kind,
    eventId: event.id,
    ts: event.ts,
    ...(actor ? { actor } : {}),
    ...transition,
    ...(run ? { runId: run.id } : {}),
    ...(run?.wakeup ? { originTaskId: run.wakeup.taskId } : {}),
    chain: [...chain],
    summary: summarizeIssueEventPayload(payload),
  }
}

/** Handle one trail entry. Exported for tests; the installer queues these. */
export async function relayIssueEvent(
  event: IssueEvent,
  deps: IssueWakeupBridgeDeps,
  options: { replayed?: boolean } = {}
): Promise<void> {
  if (NOT_PUBLISHED.has(event.kind)) return
  const payload = event.payload

  const issue = await deps.getIssue(event.issueId)
  if (
    payload.kind === "status_changed" &&
    isTerminalIssueStatus(payload.to) &&
    // An entry from before a restart must not stop the rules of an issue
    // someone has reopened since.
    !(options.replayed && issue && !isTerminalIssueStatus(issue.status))
  ) {
    await deps.pauseWakeupsForIssue(event.issueId)
  }

  // Not awaited: a release lasts as long as its delivery does.
  if (isReleaseMoment(buildActivityData(event, undefined))) {
    void deps.releaseHeld(event.issueId).catch(deps.onError)
  }

  // Plan Phase 1: an issue that gains a parent gives the parent its
  // children-done rule. `created` covers a child filed with its parent set.
  const newParent =
    payload.kind === "parent_changed"
      ? payload.to
      : payload.kind === "created"
        ? issue?.parentId
        : undefined
  if (newParent) await deps.ensureChildrenDoneWakeup(newParent)

  const sources = await deps.listenedSources()
  const listened = (source: string) => sources.has("*") || sources.has(source)
  const ownSource = issueWakeupEventSource(event.issueId)
  const childKind = CHILD_KINDS[payload.kind]
  const parentId = childKind ? issue?.parentId : undefined
  const parentSource = parentId ? issueWakeupEventSource(parentId) : undefined
  // The parent this child just left, told the way a deleted child's is.
  const leftParentId = payload.kind === "parent_changed" ? payload.from : undefined
  const leftSource = leftParentId ? issueWakeupEventSource(leftParentId) : undefined
  const ownListened = listened(ownSource)
  const parentListened = parentSource ? listened(parentSource) : false
  const leftListened = leftSource && issue ? listened(leftSource) : false
  if (!ownListened && !parentListened && !leftListened) return

  const runs = await deps.listRuns(event.issueId)
  const run = attributeIssueEvent(event, runs, issue?.assignee)
  const data = buildActivityData(event, run)

  if (ownListened) await deps.publish(data, ownSource)
  if (parentListened && parentId && parentSource && childKind) {
    await deps.publish({ ...data, issueId: parentId, kind: childKind }, parentSource)
  }
  if (leftListened && leftParentId && leftSource && issue) {
    await deps.publish(
      {
        ...data,
        issueId: leftParentId,
        kind: "child_removed",
        from: issue.status,
        fromStage: issue.stage ?? null,
      },
      leftSource
    )
  }
}

/** Children deleted together from one parent. */
interface ParentDepartures {
  parentId: string
  children: readonly DepartedChild[]
  ts: number
}

/**
 * Publish deleted children's departure on their parent's source, as one event
 * however many went together. Their trail went with them, so the activity is
 * built from what they were when they left.
 */
export async function relayParentDepartures(
  { parentId, children, ts }: ParentDepartures,
  deps: Pick<IssueWakeupBridgeDeps, "listenedSources" | "publish" | "getIssue">
): Promise<void> {
  const [first] = children
  if (!first) return
  const parent = await deps.getIssue(parentId)
  if (!parent) return
  const sources = await deps.listenedSources()
  const source = issueWakeupEventSource(parentId)
  if (!sources.has("*") && !sources.has(source)) return
  await deps.publish(
    {
      issueId: parentId,
      subjectId: first.id,
      kind: "child_removed",
      ts,
      from: first.status,
      fromStage: first.stage ?? null,
      departed: [...children],
      chain: [],
      summary:
        children.length === 1
          ? `sub-issue deleted while ${first.status}`
          : `${children.length} sub-issues deleted while ${[...new Set(children.map((child) => child.status))].join(", ")}`,
    },
    source
  )
}

type BridgeItem = { event: IssueEvent; replayed?: boolean } | { departures: ParentDepartures }

let enqueue: ((item: BridgeItem) => void) | null = null

/**
 * Hand deleted children's departures to the installed bridge, in order with
 * the trail entries around them. Nothing listens before the bridge is
 * installed, so there is nothing to tell then.
 */
export function relayChildDepartures(departures: readonly ChildDeparture[]): void {
  if (!enqueue) return
  const ts = Date.now()
  const byParent = new Map<string, DepartedChild[]>()
  for (const { parentId, childId, status, stage } of departures) {
    const children = byParent.get(parentId) ?? []
    children.push({ id: childId, status, ...(stage !== undefined ? { stage } : {}) })
    byParent.set(parentId, children)
  }
  for (const [parentId, children] of byParent) enqueue({ departures: { parentId, children, ts } })
}

let installed: { dispose: () => void; replay: () => void } | null = null

/**
 * Subscribe the bus and replay what no bridge has handled. Idempotent; returns
 * the disposer. Installing again (an account switch) replays the database that
 * is active now.
 */
export function installIssueWakeupBridge(
  options: { onError?: (error: unknown) => void; deps?: Partial<IssueWakeupBridgeDeps> } = {}
): () => void {
  if (installed) {
    installed.replay()
    return installed.dispose
  }
  const onError = options.onError ?? (() => {})
  const deps: IssueWakeupBridgeDeps = { ...defaultDeps(onError), ...options.deps }
  const queue: BridgeItem[] = []
  /** Entries queued or being handled, so a replay does not queue one twice. */
  const taken = new Set<string>()
  let draining = false
  let disposed = false

  const drain = async () => {
    if (draining) return
    draining = true
    const handled: string[] = []
    try {
      while (!disposed && queue.length > 0) {
        const item = queue.shift()!
        try {
          if ("event" in item) {
            await relayIssueEvent(item.event, deps, { replayed: item.replayed === true })
            handled.push(item.event.id)
          } else await relayParentDepartures(item.departures, deps)
        } catch (error) {
          // Still marked, so the next install tries it again.
          if ("event" in item) taken.delete(item.event.id)
          deps.onError(error)
        }
      }
    } finally {
      draining = false
    }
    if (handled.length === 0) return
    try {
      await deps.markRelayed(handled)
    } catch (error) {
      deps.onError(error)
    }
    for (const id of handled) taken.delete(id)
  }

  const push = (item: BridgeItem) => {
    if (disposed) return
    if ("event" in item) {
      if (taken.has(item.event.id)) return
      taken.add(item.event.id)
    }
    queue.push(item)
    void drain()
  }
  const replay = () => {
    // What is held already goes out on its own; an entry replayed below that
    // the gate finds held is left to this release.
    void deps.releaseAllHeld().catch(deps.onError)
    void (async () => {
      for (const event of await deps.listUnrelayed()) push({ event, replayed: true })
    })().catch(deps.onError)
  }
  const unsubscribe = onIssueEvent((event) => push({ event }))
  enqueue = push

  const dispose = () => {
    if (disposed) return
    disposed = true
    queue.length = 0
    unsubscribe()
    if (enqueue === push) enqueue = null
    installed = null
  }
  installed = { dispose, replay }
  replay()
  return dispose
}
