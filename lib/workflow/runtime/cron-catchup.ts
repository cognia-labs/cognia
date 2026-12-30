/**
 * Workflow cron slot ledger: which slots of a published `trigger.cron` node
 * this Host has accepted, which it still owes, and what happens to the missed
 * ones.
 *
 * One rule decides every slot, live or replayed (`triggerCronState`):
 *
 *   1. Accept. In one transaction the watermark moves past the slot and the
 *      slot joins `owedSlots`. From then on a crash cannot lose it.
 *   2. Admit. `dispatchTrigger` reserves a run or a remote handoff; that
 *      durable reservation settles the slot. A run's completion settles
 *      nothing, so a long run never holds the next slot back.
 *   3. A slot still owed after a restart was missed, and goes through the
 *      trigger's `missedRunPolicy` like any other missed slot. Its `originAt`
 *      is unchanged, so `trigger-idempotency.ts` keeps a slot admitted just
 *      before the crash from running twice.
 *
 * Missed slots come from a restart (`reconcileWorkflowCronTriggers`, after the
 * native daemon is synced) or from a late wake (`reconcileLiveWorkflowCronEvent`,
 * called by `trigger-bridge.ts`). They are planned with the App Scheduler's
 * `planMissedRunSlots`, wait for the boot replay gate (ADR-0260 §4) and run one
 * after another per trigger. The slot the daemon delivers on time is judged on
 * its own and waits for none of that. A paused trigger accepts nothing, and
 * Execution Authority checks the pause once more when it admits.
 */

import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { bootReplayAllowed, whenBootReplayAllowed } from "@/lib/runtime/boot-replay"
import {
  countWorkflowCronTimes,
  getNextWorkflowCronTime,
  getPreviousCronTime,
  isWorkflowCronSlot,
  validateWorkflowCronExpression,
} from "@/lib/scheduler/cron-parser"
import {
  isSlotMissed,
  isSlotOutsideCatchupWindow,
  planMissedRunSlots,
  type MissedRunSlotPlan,
} from "@/lib/scheduler/runtime-policy"
import type { TaskMissedRunPolicy } from "@/types/scheduler"
import type {
  TriggerEvent,
  VisualWorkflow,
  WorkflowCronMissedSummary,
  WorkflowCronTriggerRuntimeState,
  WorkflowNode,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { WorkflowAdmissionCheck } from "./execution-authority"
import { isWorkflowTriggerPaused } from "./trigger-pauses"
import { deterministicTriggerIdempotencyKey } from "./trigger-idempotency"

/**
 * Missed slots are counted one by one up to here; past it the summary says "at
 * least". Only the count stops: the policy still finds its slots.
 */
const MAX_MISSED_COUNT = 100
const DEFAULT_WORKFLOW_MAX_MISSED_RUNS = 5

export interface WorkflowCronPolicyConfig {
  cron: string
  timezone?: string
  missedRunPolicy: TaskMissedRunPolicy
  catchupWindowMs?: number
  maxMissedRuns: number
}

export interface WorkflowCronReconcileOutcome {
  workflowId: string
  triggerId: string
  action:
    | "initialized"
    | "up-to-date"
    | "skipped"
    | "replaying"
    | "held-for-boot-replay"
    | "paused"
    | "invalid"
  missedCount: number
  /** Slots accepted for replay; each runs after this call returns. */
  replaySlots: number[]
}

/** How an accepted live slot reports what became of it. */
export interface WorkflowCronSlotTicket {
  event: TriggerEvent
  admissionCheck: WorkflowAdmissionCheck
  /** A run or a handoff is durably reserved for the slot. */
  admitted: () => Promise<void>
  /** The dispatch returned, or threw `error`. Answers whether the slot is still owed. */
  finished: (error?: unknown) => Promise<boolean>
}

export type LiveWorkflowCronDecision =
  /** Not a slot of a cron node deployed here: dispatch the event as it is. */
  | { kind: "passthrough" }
  | {
      kind: "slots"
      /** The slot this event delivered on time; absent when none may run now. */
      live?: WorkflowCronSlotTicket
      /** Run the owed missed slots, if any, in the background. */
      startReplay: () => void
    }

type SlotDispatch = (
  event: TriggerEvent,
  opts: { onAdmitted: () => Promise<void>; admissionCheck: WorkflowAdmissionCheck }
) => Promise<unknown>

function isMissedRunPolicy(value: unknown): value is TaskMissedRunPolicy {
  return value === "skip" || value === "latest" || value === "bounded-all"
}

/** Extract normalized cron schedule + catch-up policy from a `trigger.cron` node. */
export function extractWorkflowCronConfig(node: WorkflowNode): WorkflowCronPolicyConfig | null {
  if (node.type !== "trigger.cron" || node.data.disabled) return null
  const params = (node.data.params ?? {}) as Record<string, unknown>
  const cron = typeof params.cron === "string" ? params.cron.trim() : ""
  if (!cron || !validateWorkflowCronExpression(cron).valid) return null
  const timezone =
    typeof params.timezone === "string" && params.timezone.trim().length > 0
      ? params.timezone.trim()
      : undefined
  const missedRunPolicy: TaskMissedRunPolicy = isMissedRunPolicy(params.missedRunPolicy)
    ? params.missedRunPolicy
    : "skip"
  const catchupWindowMs =
    typeof params.catchupWindowMs === "number" &&
    Number.isFinite(params.catchupWindowMs) &&
    params.catchupWindowMs > 0
      ? Math.floor(params.catchupWindowMs)
      : undefined
  const maxMissedRuns =
    typeof params.maxMissedRuns === "number" && Number.isFinite(params.maxMissedRuns)
      ? Math.max(0, Math.min(100, Math.floor(params.maxMissedRuns)))
      : missedRunPolicy === "bounded-all"
        ? DEFAULT_WORKFLOW_MAX_MISSED_RUNS
        : 1

  return {
    cron,
    ...(timezone ? { timezone } : {}),
    missedRunPolicy,
    ...(catchupWindowMs !== undefined ? { catchupWindowMs } : {}),
    maxMissedRuns,
  }
}

export function workflowCronScheduleKey(
  config: Pick<WorkflowCronPolicyConfig, "cron" | "timezone">
): string {
  return `${config.cron}\0${config.timezone ?? ""}`
}

function buildMissedSummary(
  config: WorkflowCronPolicyConfig,
  plan: MissedRunSlotPlan,
  missedCount: number,
  at: number
): WorkflowCronMissedSummary {
  const replayedSlots = plan.dueSlots.map((slot) => slot.getTime())
  const expiredSlots = plan.expiredSlots.map((slot) => slot.getTime())
  const skippedSlots = [...plan.coalescedSlots, ...plan.skippedSlots, ...plan.overflowSlots].map(
    (slot) => slot.getTime()
  )
  let reason: WorkflowCronMissedSummary["reason"]
  if (plan.coalescedSlots.length > 0) reason = "missed-run-coalesced"
  else if (skippedSlots.length > 0) reason = "missed-run-skipped"
  else if (expiredSlots.length > 0) reason = "catchup-window-expired"
  return {
    at,
    policy: config.missedRunPolicy,
    missedCount,
    ...(missedCount >= MAX_MISSED_COUNT ? { missedCountIsLowerBound: true } : {}),
    replayedSlots,
    expiredSlots,
    skippedSlots,
    ...(reason ? { reason } : {}),
  }
}

/**
 * Plan the slots in `(watermark, until]` together with `leftover` ones an
 * earlier plan or process accepted and nobody is dispatching: one policy
 * decision over both, so a restart never adds a second allowance.
 */
function planMissed(
  config: WorkflowCronPolicyConfig,
  input: { watermark: number; until: number; leftover: readonly number[]; now: number }
): { plan: MissedRunSlotPlan; gapCount: number; missedCount: number } | undefined {
  const { watermark, until, leftover, now } = input
  const gapCount =
    until > watermark
      ? countWorkflowCronTimes(
          config.cron,
          new Date(watermark),
          new Date(until),
          config.timezone,
          MAX_MISSED_COUNT
        )
      : 0
  if (gapCount === 0 && leftover.length === 0) return undefined

  const nextInGap = (cursor: number): number | undefined => {
    const next = getNextWorkflowCronTime(
      config.cron,
      new Date(Math.max(cursor, watermark)),
      config.timezone,
      new Date(watermark)
    )
    return next && next.getTime() <= until ? next.getTime() : undefined
  }
  const nextSlotAfter = (cursor: Date): Date | undefined => {
    const owed = leftover.find((slot) => slot > cursor.getTime())
    const next = owed ?? nextInGap(cursor.getTime())
    return next === undefined ? undefined : new Date(next)
  }
  const firstMissedSlot = nextSlotAfter(new Date(0))
  if (!firstMissedSlot) return undefined
  const plan = planMissedRunSlots({
    firstMissedSlot,
    now: new Date(now),
    policy: config.missedRunPolicy,
    catchupWindowMs: config.catchupWindowMs,
    maxMissedRuns: config.maxMissedRuns,
    nextSlotAfter,
    latestSlotAtOrBefore: () => {
      if (gapCount === 0) return new Date(leftover[leftover.length - 1])
      return (
        getPreviousCronTime(
          config.cron,
          new Date(until),
          config.timezone,
          "workflow",
          new Date(watermark)
        ) ?? undefined
      )
    },
  })
  return { plan, gapCount, missedCount: Math.min(MAX_MISSED_COUNT, gapCount + leftover.length) }
}

type CronStates = Record<string, WorkflowCronTriggerRuntimeState>

function withCronStates(row: VisualWorkflow, states: CronStates): VisualWorkflow {
  const next: VisualWorkflow = { ...row, triggerCronState: states }
  if (Object.keys(states).length === 0) delete next.triggerCronState
  return next
}

/** Run `update` on one trigger's state inside a write transaction on its row. */
async function updateCronState<T>(
  workflowId: string,
  triggerId: string,
  update: (
    row: VisualWorkflow,
    state: WorkflowCronTriggerRuntimeState | undefined
  ) => { state?: WorkflowCronTriggerRuntimeState; result: T }
): Promise<T | undefined> {
  const db = getDb()
  return db.transaction("rw", db.workflows, async () => {
    const row = await db.workflows.get(workflowId)
    if (!row) return undefined
    const previous = row.triggerCronState?.[triggerId]
    const { state, result } = update(row, previous)
    if (state && state !== previous) {
      await db.workflows.put(withCronStates(row, { ...row.triggerCronState, [triggerId]: state }))
    }
    return result
  })
}

/** Remove stale cron state for triggers that no longer exist on the deployed workflow. */
async function pruneRemovedCronStates(
  workflowId: string,
  activeTriggerIds: ReadonlySet<string>
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.workflows, async () => {
    const row = await db.workflows.get(workflowId)
    if (!row?.triggerCronState) return
    const kept = Object.entries(row.triggerCronState).filter(([id]) => activeTriggerIds.has(id))
    if (kept.length === Object.keys(row.triggerCronState).length) return
    await db.workflows.put(withCronStates(row, Object.fromEntries(kept)))
  })
}

function withOwedSlots(
  state: WorkflowCronTriggerRuntimeState,
  owed: Iterable<number>
): WorkflowCronTriggerRuntimeState {
  const { owedSlots: _previous, ...rest } = state
  void _previous
  const owedSlots = [...new Set(owed)].sort((a, b) => a - b)
  return owedSlots.length > 0 ? { ...rest, owedSlots } : rest
}

function triggerKey(workflowId: string, triggerId: string): string {
  return `${captureDatabaseScope().databaseEpoch}\0${workflowId}\0${triggerId}`
}

/** Slots this process is dispatching: owed, but not missed. */
const dispatchingSlots = new Map<string, Set<number>>()

function claimSlot(key: string, slot: number): boolean {
  const slots = dispatchingSlots.get(key) ?? new Set<number>()
  if (slots.has(slot)) return false
  dispatchingSlots.set(key, slots.add(slot))
  return true
}

function releaseSlot(key: string, slot: number): void {
  const slots = dispatchingSlots.get(key)
  slots?.delete(slot)
  if (slots?.size === 0) dispatchingSlots.delete(key)
}

type AcceptedSlots =
  | { kind: "paused" }
  | { kind: "up-to-date" }
  | { kind: "initialized" }
  | { kind: "accepted"; missedCount: number; replaySlots: number[] }

/**
 * Step 1 of the ledger: account for every slot up to now, or up to the live
 * slot, in one transaction.
 */
async function acceptSlots(
  workflowId: string,
  triggerId: string,
  config: WorkflowCronPolicyConfig,
  input: {
    now: number
    signal?: AbortSignal
    /** The slot delivered on time; it joins the ledger outside the missed plan. */
    live?: number
    /** Where a trigger seen for the first time starts counting missed slots. */
    since?: number
  }
): Promise<AcceptedSlots | undefined> {
  const { now, live } = input
  const scheduleKey = workflowCronScheduleKey(config)
  const dispatching = dispatchingSlots.get(triggerKey(workflowId, triggerId))
  return updateCronState<AcceptedSlots>(workflowId, triggerId, (row, stored) => {
    if (input.signal?.aborted) return { result: { kind: "up-to-date" } }
    if (isWorkflowTriggerPaused(row, triggerId)) return { result: { kind: "paused" } }
    const previous = stored?.scheduleKey === scheduleKey ? stored : undefined
    if (live !== undefined && previous && live <= previous.watermarkAt) {
      return {
        result: previous.owedSlots?.includes(live)
          ? { kind: "accepted", missedCount: 0, replaySlots: [] }
          : { kind: "up-to-date" },
      }
    }
    const accountedTo = live ?? now
    const watermark = previous?.watermarkAt ?? input.since ?? accountedTo
    const base: WorkflowCronTriggerRuntimeState = {
      ...previous,
      watermarkAt: Math.max(watermark, accountedTo),
      scheduleKey,
    }
    const owed = previous?.owedSlots ?? []
    const inFlight = owed.filter((slot) => dispatching?.has(slot))
    const leftover = owed.filter((slot) => !dispatching?.has(slot) && slot !== live)
    const missed = planMissed(config, {
      watermark,
      until: live === undefined ? now : live - 1,
      leftover,
      now,
    })
    const replaySlots = missed?.plan.dueSlots.map((slot) => slot.getTime()) ?? []
    const state = withOwedSlots(base, [
      ...inFlight,
      ...replaySlots,
      ...(live === undefined ? [] : [live]),
    ])
    // Replanning the same leftovers changes nothing worth reporting again.
    const unchanged =
      missed?.gapCount === 0 &&
      replaySlots.length === leftover.length &&
      replaySlots.every((slot, index) => slot === leftover[index])
    if (missed && !unchanged) {
      state.lastMissed = buildMissedSummary(config, missed.plan, missed.missedCount, now)
    }
    if (!previous && !missed && live === undefined) {
      return { state, result: { kind: "initialized" } }
    }
    return {
      state,
      result: {
        kind: "accepted",
        missedCount: missed && !unchanged ? missed.missedCount : 0,
        replaySlots,
      },
    }
  })
}

/** Take a slot off the ledger: it was admitted, or will never be. */
async function settleSlot(
  workflowId: string,
  triggerId: string,
  scheduleKey: string,
  slot: number,
  admitted: boolean
): Promise<void> {
  await updateCronState(workflowId, triggerId, (_row, state) => {
    if (state?.scheduleKey !== scheduleKey || !state.owedSlots?.includes(slot))
      return { result: undefined }
    const next = withOwedSlots(
      state,
      state.owedSlots.filter((owed) => owed !== slot)
    )
    if (admitted) next.lastTriggeredSlotAt = Math.max(next.lastTriggeredSlotAt ?? 0, slot)
    return { state: next, result: undefined }
  })
}

/** Whether a dispatch that admitted nothing was the last word on its slot. */
async function isDecided(error: unknown, retryWhenBusy: boolean): Promise<boolean> {
  if (error === undefined) return true
  const { isRetryableWorkflowAdmissionError, WorkflowAdmissionError } =
    await import("./execution-authority")
  if (!(error instanceof WorkflowAdmissionError)) return false
  return !(retryWhenBusy && isRetryableWorkflowAdmissionError(error))
}

/**
 * Claim one accepted slot for dispatch. `finished` keeps it owed only when it
 * may still be admitted later: the dispatch failed for a reason that says
 * nothing about the slot, or (a replay) the workflow is busy. A live slot the
 * workflow is too busy for is refused for good: that is its overflow policy.
 */
function openTicket(
  event: TriggerEvent,
  triggerId: string,
  options: { retryWhenBusy: boolean; scheduleKey: string; signal?: AbortSignal }
): WorkflowCronSlotTicket | undefined {
  const { workflowId, originAt: slot } = event
  const key = triggerKey(workflowId, triggerId)
  if (!claimSlot(key, slot)) return undefined
  const scope = captureDatabaseScope()
  let decided = false
  let persisted = false
  const settle = async (admitted: boolean) => {
    if (decided) return
    decided = true
    let failure: unknown
    for (const delay of [0, 25, 100]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
      if (!scope.isActive()) return
      try {
        await settleSlot(workflowId, triggerId, options.scheduleKey, slot, admitted)
        persisted = true
        return
      } catch (error) {
        failure = error
      }
    }
    console.warn("workflow cron: could not settle a slot", { workflowId, slot, error: failure })
  }
  return {
    event,
    admissionCheck: async () => {
      scope.assertActive()
      const row = await getDb().workflows.get(workflowId)
      const state = row?.triggerCronState?.[triggerId]
      const assertOwner = () => {
        scope.assertActive()
        if (
          options.signal?.aborted ||
          state?.scheduleKey !== options.scheduleKey ||
          !state.owedSlots?.includes(slot)
        )
          throw new DOMException("Cron slot no longer belongs to this dispatch", "AbortError")
      }
      assertOwner()
      return assertOwner
    },
    admitted: () => settle(true),
    finished: async (error) => {
      try {
        if (!decided && !options.signal?.aborted && (await isDecided(error, options.retryWhenBusy)))
          await settle(false)
        return !persisted
      } finally {
        releaseSlot(key, slot)
      }
    },
  }
}

export interface ReconcileWorkflowCronOptions {
  now?: Date
  signal?: AbortSignal
  registeredTriggerIds?: ReadonlySet<string>
  dispatch?: SlotDispatch
  isBootReplayAllowed?: () => boolean
  awaitBootReplay?: () => Promise<void>
}

/** Triggers whose missed slots wait for the boot replay gate. */
const heldReplays = new Set<string>()

/** One replay loop per trigger; `again` is set when slots arrive while it runs. */
const replays = new Map<
  string,
  { again: boolean; options: ReconcileWorkflowCronOptions; done: Promise<void> }
>()

/** Run a trigger's owed missed slots in the background, oldest first. */
function startReplay(
  workflowId: string,
  triggerId: string,
  options: ReconcileWorkflowCronOptions
): void {
  const key = triggerKey(workflowId, triggerId)
  const running = replays.get(key)
  if (running) {
    // A caller that went away (a remounted provider) hands its loop over.
    running.again = true
    running.options = options
    return
  }
  const replay = { again: true, options, done: Promise.resolve() }
  replays.set(key, replay)
  replay.done = (async () => {
    while (replay.again) {
      replay.again = false
      try {
        await replayOwedSlots(workflowId, triggerId, () => replay.options)
      } catch (error) {
        console.warn("workflow cron: catch-up stopped; the remaining slots stay owed", {
          workflowId,
          triggerId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    replays.delete(key)
  })()
}

async function replayOwedSlots(
  workflowId: string,
  triggerId: string,
  current: () => ReconcileWorkflowCronOptions
): Promise<void> {
  const key = triggerKey(workflowId, triggerId)
  const scope = captureDatabaseScope()
  if (!(current().isBootReplayAllowed ?? bootReplayAllowed)()) {
    heldReplays.add(key)
    try {
      await (current().awaitBootReplay?.() ??
        whenBootReplayAllowed("scheduler-catch-up", () => heldReplays.size))
    } finally {
      heldReplays.delete(key)
    }
  }
  while (scope.isActive() && !current().signal?.aborted) {
    const owner = current()
    const { signal } = owner
    const firedAt = (owner.now ?? new Date()).getTime()
    const pending = await nextReplayEvent(workflowId, triggerId, firedAt, signal)
    if (!pending || !scope.isActive() || signal?.aborted || owner !== current()) return
    const { event, scheduleKey, recovered } = pending
    const dispatch: SlotDispatch =
      owner.dispatch ?? (await import("./trigger-bridge")).dispatchTrigger
    if (!scope.isActive() || signal?.aborted || owner !== current()) return
    // A slot someone else is dispatching settles there.
    const ticket = openTicket(event, triggerId, { retryWhenBusy: true, signal, scheduleKey })
    if (!ticket) return
    try {
      if (recovered) await ticket.admitted()
      else
        await dispatch(event, {
          onAdmitted: ticket.admitted,
          admissionCheck: ticket.admissionCheck,
        })
      if (await ticket.finished()) return
    } catch (error) {
      if (await ticket.finished(error)) throw error
      // Refused for good, or admitted and failed (its run row says how).
      console.warn("workflow cron: a catch-up slot did not run through", {
        workflowId,
        triggerId,
        scheduledFor: event.originAt,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/** The oldest owed slot that may still run under the current deployment. */
async function nextReplayEvent(
  workflowId: string,
  triggerId: string,
  firedAt: number,
  signal?: AbortSignal
): Promise<{ event: TriggerEvent; scheduleKey: string; recovered: boolean } | undefined> {
  const scope = captureDatabaseScope()
  const deployed = await resolveWorkflowDeployment(workflowId)
  if (!deployed || !scope.isActive() || signal?.aborted) return
  const node = deployed.workflow.nodes.find((candidate) => candidate.id === triggerId)
  const config = node ? extractWorkflowCronConfig(node) : null
  if (!config) return undefined
  const scheduleKey = workflowCronScheduleKey(config)
  const dispatching = dispatchingSlots.get(triggerKey(workflowId, triggerId))
  const slot = await updateCronState<number | undefined>(workflowId, triggerId, (row, state) => {
    if (signal?.aborted || !scope.isActive()) return { result: undefined }
    if (!state?.owedSlots || state.scheduleKey !== scheduleKey) return { result: undefined }
    if (isWorkflowTriggerPaused(row, triggerId)) return { result: undefined }
    const waiting = state.owedSlots.filter((owed) => !dispatching?.has(owed))
    // The gate or an earlier replay may have outlasted the catch-up window.
    const expired = waiting.filter((owed) =>
      isSlotOutsideCatchupWindow(new Date(owed), new Date(firedAt), config.catchupWindowMs)
    )
    const result = waiting.find((owed) => !expired.includes(owed))
    if (expired.length === 0) return { result }
    const next = withOwedSlots(
      state,
      state.owedSlots.filter((owed) => !expired.includes(owed))
    )
    if (next.lastMissed) {
      next.lastMissed = {
        ...next.lastMissed,
        replayedSlots: next.lastMissed.replayedSlots.filter((owed) => !expired.includes(owed)),
        expiredSlots: [...next.lastMissed.expiredSlots, ...expired],
      }
    }
    return { state: next, result }
  })
  if (slot === undefined || signal?.aborted || !scope.isActive()) return undefined
  const event: TriggerEvent = {
    workflowId,
    kind: "trigger.cron",
    triggerId,
    originAt: slot,
    payload: { triggerId, firedAt, scheduledFor: slot, catchUp: true },
  }
  const key = deterministicTriggerIdempotencyKey({
    workflowId,
    triggerKind: event.kind,
    triggerId,
    originAt: slot,
  })
  const { findOccurrenceAdmission, triggerOccurrence } = await import("./placed-trigger")
  scope.assertActive()
  const receipt =
    key && (await findOccurrenceAdmission(triggerOccurrence(deployed.deployment, event.kind, key)))
  return { event, scheduleKey, recovered: !!receipt }
}

/**
 * Account for the slots every enabled `trigger.cron` node of a deployed
 * workflow missed while this Host was away. Returns as soon as the slots to
 * replay are durably owed; they run in the background, so one slow workflow
 * never holds up the start of the others.
 */
export async function reconcileWorkflowCronTriggers(
  deployed: VisualWorkflow,
  options: ReconcileWorkflowCronOptions = {}
): Promise<WorkflowCronReconcileOutcome[]> {
  if (options.signal?.aborted) return []
  const scope = captureDatabaseScope()
  const now = (options.now ?? new Date()).getTime()
  const cronNodes = deployed.nodes.filter(
    (node) => node.type === "trigger.cron" && !node.data.disabled
  )
  await pruneRemovedCronStates(deployed.id, new Set(cronNodes.map((node) => node.id)))

  const outcomes: WorkflowCronReconcileOutcome[] = []
  for (const node of cronNodes) {
    if (options.signal?.aborted || !scope.isActive()) break
    if (options.registeredTriggerIds && !options.registeredTriggerIds.has(node.id)) continue
    const report = (
      action: WorkflowCronReconcileOutcome["action"],
      missedCount = 0,
      replaySlots: number[] = []
    ) =>
      outcomes.push({
        workflowId: deployed.id,
        triggerId: node.id,
        action,
        missedCount,
        replaySlots,
      })
    const config = extractWorkflowCronConfig(node)
    if (!config) {
      report("invalid")
      continue
    }
    const accepted = await acceptSlots(deployed.id, node.id, config, {
      now,
      signal: options.signal,
    })
    if (!accepted || options.signal?.aborted || !scope.isActive()) continue
    if (accepted.kind !== "accepted") {
      report(accepted.kind)
      continue
    }
    const { missedCount, replaySlots } = accepted
    if (replaySlots.length === 0) {
      report(missedCount > 0 ? "skipped" : "up-to-date", missedCount)
      continue
    }
    const open = (options.isBootReplayAllowed ?? bootReplayAllowed)()
    report(open ? "replaying" : "held-for-boot-replay", missedCount, replaySlots)
    startReplay(deployed.id, node.id, options)
  }
  return outcomes
}

/**
 * Accept a `trigger.cron` event from the native daemon. The slot it names runs
 * now when it was delivered before the next one came due; otherwise the Host
 * slept through it, and it is a missed slot with all the others.
 *
 * An event whose slot the active deployment does not schedule comes from a
 * registration an earlier version left behind. It accepts nothing: the version
 * running today never asked for that time.
 */
export async function reconcileLiveWorkflowCronEvent(
  event: TriggerEvent,
  options: ReconcileWorkflowCronOptions = {}
): Promise<LiveWorkflowCronDecision> {
  const { workflowId, triggerId } = event
  const payload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : {}
  const slot = payload.scheduledFor
  // Every daemon emission names its slot; a replayed one is on the ledger already.
  if (event.kind !== "trigger.cron" || !triggerId) return { kind: "passthrough" }
  if (typeof slot !== "number" || payload.catchUp === true) return { kind: "passthrough" }

  const nothing: LiveWorkflowCronDecision = { kind: "slots", startReplay: () => undefined }
  const scope = captureDatabaseScope()
  const deployed = await resolveWorkflowDeployment(workflowId)
  if (!scope.isActive() || options.signal?.aborted) return nothing
  const node = deployed?.workflow.nodes.find((candidate) => candidate.id === triggerId)
  const config = node ? extractWorkflowCronConfig(node) : null
  // Execution Authority says why it refuses an undeployed or removed trigger.
  if (!config) return { kind: "passthrough" }

  if (!isWorkflowCronSlot(config.cron, new Date(slot), config.timezone)) {
    console.warn("workflow cron: ignoring a slot the active version does not schedule", {
      workflowId,
      triggerId,
      scheduledFor: slot,
    })
    return nothing
  }

  const firedAt = typeof payload.firedAt === "number" ? payload.firedAt : slot
  const next = getNextWorkflowCronTime(config.cron, new Date(slot), config.timezone)
  const missed =
    // The daemon that delivers it was armed for it, so its start is no bound here.
    isSlotMissed({
      slot: new Date(slot),
      nextSlot: next ?? undefined,
      now: new Date(firedAt),
      clockStartedAtMs: 0,
    }) || isSlotOutsideCatchupWindow(new Date(slot), new Date(firedAt), config.catchupWindowMs)

  const accepted = await acceptSlots(workflowId, triggerId, config, {
    now: firedAt,
    signal: options.signal,
    ...(missed ? { since: slot - 1 } : { live: slot }),
  })
  if (accepted?.kind !== "accepted" || options.signal?.aborted || !scope.isActive()) return nothing

  const live = missed
    ? undefined
    : openTicket({ ...event, originAt: slot }, triggerId, {
        retryWhenBusy: false,
        scheduleKey: workflowCronScheduleKey(config),
        signal: options.signal,
      })
  const replaying = accepted.replaySlots.length > 0
  return {
    kind: "slots",
    ...(live ? { live } : {}),
    startReplay: () => {
      if (replaying && scope.isActive() && !options.signal?.aborted)
        startReplay(workflowId, triggerId, options)
    },
  }
}

/** Wait until no catch-up loop is running. */
export async function settleWorkflowCronReplaysForTest(): Promise<void> {
  while (replays.size > 0) await Promise.all([...replays.values()].map((replay) => replay.done))
}

/** Reset in-process slot tracking in unit tests. */
export function resetWorkflowCronCatchupForTest(): void {
  heldReplays.clear()
  dispatchingSlots.clear()
  replays.clear()
}
