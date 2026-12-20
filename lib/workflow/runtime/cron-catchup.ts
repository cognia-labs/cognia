/**
 * Workflow cron catch-up & watermark controller.
 *
 * Dedicated runtime module owning per-account durable watermarks
 * (`VisualWorkflow.triggerCronState`) and missed-slot reconciliation for
 * published `trigger.cron` nodes across BOTH:
 *
 *   1. Cold start / process restart (`reconcileWorkflowCronTriggers`, called by
 *      `projectWorkflowTriggerRegistrations` after syncing the native daemon).
 *   2. Live process late wake after OS sleep / stall (`reconcileLiveWorkflowCronEvent`,
 *      called from `trigger-bridge.ts:dispatchTrigger`).
 *
 * Uses the exact same `planMissedRunSlots` engine (`skip` | `latest` |
 * `bounded-all`) and workflow cron dialect (`getNextWorkflowCronTime` /
 * `getPreviousCronTime(..., "workflow")`) as the App Scheduler and Rust
 * `CronDaemon`. Dispatched catch-up events carry the canonical `originAt =
 * slot.getTime()`, so `trigger-idempotency.ts` deduplicates them deterministically.
 */

import { getDb } from "@/lib/db/schema"
import { resolveWorkflowDeployment } from "@/lib/db/workflow-deployments"
import { bootReplayAllowed, whenBootReplayAllowed } from "@/lib/runtime/boot-replay"
import {
  getNextWorkflowCronTime,
  getPreviousCronTime,
  validateWorkflowCronExpression,
} from "@/lib/scheduler/cron-parser"
import {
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

const MAX_MISSED_COUNT_WALK = 1_000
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
    | "replayed"
    | "held-for-boot-replay"
    | "paused"
    | "invalid"
  missedCount: number
  replayedSlots: number[]
}

export type LiveWorkflowCronDecision =
  | { kind: "passthrough" }
  | {
      kind: "dispatch"
      events: TriggerEvent[]
      /** Advance durable watermark after a planned slot is admitted (ADV-03). */
      onSlotDispatched?: (slotEvent: TriggerEvent) => Promise<void>
      /** Finalize watermark & missed summary once all planned slots succeed. */
      onComplete?: () => Promise<void>
    }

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

function countMissedSlots(config: WorkflowCronPolicyConfig, firstMissed: Date, now: Date): number {
  let count = 0
  let cursor: Date | null = firstMissed
  while (cursor && cursor.getTime() <= now.getTime() && count < MAX_MISSED_COUNT_WALK) {
    count += 1
    cursor = getNextWorkflowCronTime(config.cron, cursor, config.timezone)
  }
  return count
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
  if (expiredSlots.length > 0 && replayedSlots.length === 0 && skippedSlots.length === 0) {
    reason = "catchup-window-expired"
  } else if (plan.coalescedSlots.length > 0) {
    reason = "missed-run-coalesced"
  } else if (skippedSlots.length > 0) {
    reason = "missed-run-skipped"
  } else if (expiredSlots.length > 0) {
    reason = "catchup-window-expired"
  }
  return {
    at,
    policy: config.missedRunPolicy,
    missedCount,
    replayedSlots,
    expiredSlots,
    skippedSlots,
    ...(reason ? { reason } : {}),
  }
}

function planForWorkflowCron(
  config: WorkflowCronPolicyConfig,
  firstMissed: Date,
  now: Date
): MissedRunSlotPlan {
  return planMissedRunSlots({
    firstMissedSlot: firstMissed,
    now,
    policy: config.missedRunPolicy,
    catchupWindowMs: config.catchupWindowMs,
    maxMissedRuns: config.maxMissedRuns,
    nextSlotAfter: (slot) =>
      getNextWorkflowCronTime(config.cron, slot, config.timezone) ?? undefined,
    latestSlotAtOrBefore: (_from, at) =>
      getPreviousCronTime(config.cron, at, config.timezone, "workflow") ?? undefined,
  })
}

function tryGetDb() {
  try {
    return getDb()
  } catch {
    return undefined
  }
}

async function writeWorkflowCronState(
  workflowId: string,
  triggerId: string,
  updater: (
    prev: WorkflowCronTriggerRuntimeState | undefined
  ) => WorkflowCronTriggerRuntimeState | undefined
): Promise<void> {
  const db = tryGetDb()
  if (!db?.workflows || typeof db.transaction !== "function") return
  await db.transaction("rw", db.workflows, async () => {
    const row = await db.workflows.get(workflowId)
    if (!row) return
    const currentMap = { ...(row.triggerCronState ?? {}) }
    const nextEntry = updater(currentMap[triggerId])
    if (nextEntry) {
      currentMap[triggerId] = nextEntry
    } else {
      delete currentMap[triggerId]
    }
    const nextRow: VisualWorkflow = {
      ...row,
      triggerCronState: Object.keys(currentMap).length > 0 ? currentMap : undefined,
    }
    if (nextRow.triggerCronState === undefined) delete nextRow.triggerCronState
    await db.workflows.put(nextRow)
  })
}

/**
 * Advance a workflow cron trigger's watermark to `at` when an operator resumes
 * a previously paused trigger so intentional pause windows are not treated as
 * unplanned downtime.
 */
export async function advanceWorkflowCronWatermark(
  workflowId: string,
  triggerId: string,
  at: number = Date.now(),
  scheduleKey?: string
): Promise<void> {
  await writeWorkflowCronState(workflowId, triggerId, (prev) => {
    const resolvedKey = scheduleKey ?? prev?.scheduleKey
    if (!resolvedKey) return prev
    return {
      ...prev,
      watermarkAt: Math.max(prev?.watermarkAt ?? 0, at),
      scheduleKey: resolvedKey,
    }
  })
}

/** Remove stale cron watermarks for triggers that no longer exist on the deployed workflow. */
async function pruneRemovedCronStates(
  workflowId: string,
  activeTriggerIds: ReadonlySet<string>
): Promise<void> {
  const db = tryGetDb()
  if (!db?.workflows || typeof db.transaction !== "function") return
  await db.transaction("rw", db.workflows, async () => {
    const row = await db.workflows.get(workflowId)
    if (!row?.triggerCronState) return
    const nextMap: Record<string, WorkflowCronTriggerRuntimeState> = {}
    let changed = false
    for (const [triggerId, state] of Object.entries(row.triggerCronState)) {
      if (activeTriggerIds.has(triggerId)) nextMap[triggerId] = state
      else changed = true
    }
    if (!changed) return
    const nextRow: VisualWorkflow = {
      ...row,
      triggerCronState: Object.keys(nextMap).length > 0 ? nextMap : undefined,
    }
    if (nextRow.triggerCronState === undefined) delete nextRow.triggerCronState
    await db.workflows.put(nextRow)
  })
}

const heldCronReconciliations = new Set<string>()

export interface ReconcileWorkflowCronOptions {
  pausedTriggerIds?: ReadonlySet<string>
  now?: Date
  signal?: AbortSignal
  dispatch?: (event: TriggerEvent) => Promise<void>
  isBootReplayAllowed?: () => boolean
  awaitBootReplay?: () => Promise<void>
}

/**
 * Reconcile every enabled `trigger.cron` node of a deployed workflow against
 * its persisted watermark. Called on startup / projection after daemon sync.
 */
export async function reconcileWorkflowCronTriggers(
  draft: VisualWorkflow,
  deployed: VisualWorkflow,
  options: ReconcileWorkflowCronOptions = {}
): Promise<WorkflowCronReconcileOutcome[]> {
  if (options.signal?.aborted) return []
  const paused = options.pausedTriggerIds ?? new Set<string>()
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const checkBootReplay = options.isBootReplayAllowed ?? bootReplayAllowed
  const waitBootReplay =
    options.awaitBootReplay ??
    (() => whenBootReplayAllowed("scheduler-catch-up", () => heldCronReconciliations.size))
  const cronNodes = deployed.nodes.filter(
    (node) => node.type === "trigger.cron" && !node.data.disabled
  )
  await pruneRemovedCronStates(deployed.id, new Set(cronNodes.map((node) => node.id)))

  const outcomes: WorkflowCronReconcileOutcome[] = []

  for (const node of cronNodes) {
    if (options.signal?.aborted) break
    if (paused.has(node.id)) {
      outcomes.push({
        workflowId: deployed.id,
        triggerId: node.id,
        action: "paused",
        missedCount: 0,
        replayedSlots: [],
      })
      continue
    }
    const config = extractWorkflowCronConfig(node)
    if (!config) {
      outcomes.push({
        workflowId: deployed.id,
        triggerId: node.id,
        action: "invalid",
        missedCount: 0,
        replayedSlots: [],
      })
      continue
    }
    const scheduleKey = workflowCronScheduleKey(config)
    const existing = draft.triggerCronState?.[node.id]
    if (!existing || existing.scheduleKey !== scheduleKey) {
      await writeWorkflowCronState(deployed.id, node.id, () => ({
        watermarkAt: nowMs,
        scheduleKey,
      }))
      outcomes.push({
        workflowId: deployed.id,
        triggerId: node.id,
        action: "initialized",
        missedCount: 0,
        replayedSlots: [],
      })
      continue
    }

    const firstMissed = getNextWorkflowCronTime(
      config.cron,
      new Date(existing.watermarkAt),
      config.timezone
    )
    if (!firstMissed || firstMissed.getTime() > nowMs) {
      outcomes.push({
        workflowId: deployed.id,
        triggerId: node.id,
        action: "up-to-date",
        missedCount: 0,
        replayedSlots: [],
      })
      continue
    }

    const missedCount = countMissedSlots(config, firstMissed, now)
    const plan = planForWorkflowCron(config, firstMissed, now)

    // Replaying missed slots is a boot replay (ADR-0260 §4); skipping them is
    // not, so `skip` and all-expired reconciliations advance right away.
    if (plan.dueSlots.length > 0 && !checkBootReplay()) {
      const holdKey = `${deployed.id}\0${node.id}`
      if (!heldCronReconciliations.has(holdKey)) {
        heldCronReconciliations.add(holdKey)
        void waitBootReplay()
          .then(async () => {
            heldCronReconciliations.delete(holdKey)
            if (options.signal?.aborted) return
            const db = tryGetDb()
            if (!db?.workflows) return
            const freshDraft = await db.workflows.get(deployed.id)
            const freshDeployed = await resolveWorkflowDeployment(deployed.id)
            if (!freshDraft || !freshDeployed) return
            await reconcileWorkflowCronTriggers(freshDraft, freshDeployed.workflow, {
              ...options,
              isBootReplayAllowed: () => true,
              now: options.now ?? new Date(),
            })
          })
          .catch(() => {
            heldCronReconciliations.delete(holdKey)
          })
      }
      outcomes.push({
        workflowId: deployed.id,
        triggerId: node.id,
        action: "held-for-boot-replay",
        missedCount,
        replayedSlots: [],
      })
      continue
    }

    if (plan.dueSlots.length === 0) {
      const lastMissed = buildMissedSummary(config, plan, missedCount, nowMs)
      await writeWorkflowCronState(deployed.id, node.id, (prev) => ({
        watermarkAt: Math.max(prev?.watermarkAt ?? 0, nowMs),
        scheduleKey,
        lastTriggeredSlotAt: prev?.lastTriggeredSlotAt,
        lastMissed,
      }))
      outcomes.push({
        workflowId: deployed.id,
        triggerId: node.id,
        action: "skipped",
        missedCount,
        replayedSlots: [],
      })
      continue
    }

    // Advance the watermark only AFTER each slot is durably dispatched so a
    // transient admission failure, abort, or crash leaves un-dispatched slots
    // recoverable on the next reconciliation (ADV-03).
    const dispatch = options.dispatch ?? (await import("./trigger-bridge")).dispatchTrigger
    const replayedSlots: number[] = []
    let aborted = false
    for (const slot of plan.dueSlots) {
      if (options.signal?.aborted) {
        aborted = true
        break
      }
      const slotMs = slot.getTime()
      await dispatch({
        workflowId: deployed.id,
        kind: "trigger.cron",
        triggerId: node.id,
        originAt: slotMs,
        payload: {
          triggerId: node.id,
          firedAt: nowMs,
          scheduledFor: slotMs,
          catchUp: true,
        },
      })
      replayedSlots.push(slotMs)
      await writeWorkflowCronState(deployed.id, node.id, (prev) => ({
        ...prev,
        watermarkAt: Math.max(prev?.watermarkAt ?? 0, slotMs),
        scheduleKey,
        lastTriggeredSlotAt: slotMs,
      }))
    }
    if (!aborted) {
      const lastMissed = buildMissedSummary(config, plan, missedCount, nowMs)
      const lastReplayed = replayedSlots[replayedSlots.length - 1]
      await writeWorkflowCronState(deployed.id, node.id, (prev) => ({
        watermarkAt: Math.max(prev?.watermarkAt ?? 0, nowMs),
        scheduleKey,
        lastTriggeredSlotAt: lastReplayed ?? prev?.lastTriggeredSlotAt,
        lastMissed,
      }))
    }
    outcomes.push({
      workflowId: deployed.id,
      triggerId: node.id,
      action: "replayed",
      missedCount,
      replayedSlots,
    })
  }

  return outcomes
}

export interface ReconcileLiveCronOptions {
  now?: Date
  resolveDeployment?: typeof resolveWorkflowDeployment
  getDraft?: (workflowId: string) => Promise<VisualWorkflow | undefined>
}

/**
 * Intercept a live `trigger.cron` event from the Rust daemon inside
 * `trigger-bridge.ts:dispatchTrigger` so OS sleep / late wake applies the exact
 * same `missedRunPolicy` (`skip` | `latest` | `bounded-all`) and advances the
 * durable watermark.
 *
 * Returns `{ kind: "passthrough" }` when the event is already a catch-up replay
 * or when no deployed cron node is present in Dexie (preserving isolated tests).
 */
export async function reconcileLiveWorkflowCronEvent(
  event: TriggerEvent,
  options: ReconcileLiveCronOptions = {}
): Promise<LiveWorkflowCronDecision> {
  if (event.kind !== "trigger.cron" || !event.triggerId) {
    return { kind: "passthrough" }
  }
  const rawPayload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : {}
  if (rawPayload.catchUp === true) {
    return { kind: "passthrough" }
  }

  const resolveDeploymentFn = options.resolveDeployment ?? resolveWorkflowDeployment
  const getDraftFn =
    options.getDraft ??
    (async (workflowId: string) => {
      const db = getDb()
      if (!db?.workflows) return undefined
      return db.workflows.get(workflowId)
    })

  let deployed: Awaited<ReturnType<typeof resolveWorkflowDeployment>> | undefined
  let draft: VisualWorkflow | undefined
  try {
    ;[deployed, draft] = await Promise.all([
      resolveDeploymentFn(event.workflowId),
      getDraftFn(event.workflowId),
    ])
  } catch {
    return { kind: "passthrough" }
  }

  if (!deployed) return { kind: "passthrough" }
  const node = deployed.workflow.nodes.find((candidate) => candidate.id === event.triggerId)
  const config = node ? extractWorkflowCronConfig(node) : null
  if (!config) return { kind: "passthrough" }

  const scheduleKey = workflowCronScheduleKey(config)
  const existing = draft?.triggerCronState?.[event.triggerId]
  const scheduledForMs =
    typeof rawPayload.scheduledFor === "number" && Number.isFinite(rawPayload.scheduledFor)
      ? rawPayload.scheduledFor
      : event.originAt
  // Real daemon emissions always include `firedAt` alongside `scheduledFor`.
  // When a synthetic caller omits `firedAt`, treat the fire as on-time at
  // `scheduledFor` rather than inventing a wake gap against wall-clock `now`.
  const firedAtMs =
    typeof rawPayload.firedAt === "number" && Number.isFinite(rawPayload.firedAt)
      ? rawPayload.firedAt
      : options.now
        ? options.now.getTime()
        : scheduledForMs

  const scheduledForDate = new Date(scheduledForMs)
  const firedAtDate = new Date(firedAtMs)

  // Check if any intermediate slots passed between the daemon's cached slot and
  // actual wake time, or if the cached slot already aged past `catchupWindowMs`.
  const nextAfterScheduled = getNextWorkflowCronTime(config.cron, scheduledForDate, config.timezone)
  const missedMoreSlots = nextAfterScheduled !== null && nextAfterScheduled.getTime() <= firedAtMs
  const outsideWindow = isSlotOutsideCatchupWindow(
    scheduledForDate,
    firedAtDate,
    config.catchupWindowMs
  )

  let firstMissed: Date = scheduledForDate
  let gapBeforeScheduled = false
  if (existing && existing.scheduleKey === scheduleKey && existing.watermarkAt < scheduledForMs) {
    const afterWatermark = getNextWorkflowCronTime(
      config.cron,
      new Date(existing.watermarkAt),
      config.timezone
    )
    if (afterWatermark && afterWatermark.getTime() < scheduledForMs) {
      firstMissed = afterWatermark
      gapBeforeScheduled = true
    }
  }

  // Normal on-time fire: defer watermark advance until dispatch succeeds (ADV-03).
  const triggerId = event.triggerId
  if (!missedMoreSlots && !outsideWindow && !gapBeforeScheduled) {
    return {
      kind: "dispatch",
      events: [event],
      onSlotDispatched: async () => {
        await writeWorkflowCronState(event.workflowId, triggerId, (prev) => ({
          ...prev,
          watermarkAt: Math.max(prev?.watermarkAt ?? 0, scheduledForMs),
          scheduleKey,
          lastTriggeredSlotAt: scheduledForMs,
        }))
      },
    }
  }

  const missedCount = countMissedSlots(config, firstMissed, firedAtDate)
  const plan = planForWorkflowCron(config, firstMissed, firedAtDate)
  const lastMissed = buildMissedSummary(config, plan, missedCount, firedAtMs)
  const lastReplayed =
    plan.dueSlots.length > 0 ? plan.dueSlots[plan.dueSlots.length - 1].getTime() : undefined

  if (plan.dueSlots.length === 0) {
    await writeWorkflowCronState(event.workflowId, triggerId, (prev) => ({
      watermarkAt: Math.max(prev?.watermarkAt ?? 0, firedAtMs),
      scheduleKey,
      lastTriggeredSlotAt: prev?.lastTriggeredSlotAt,
      lastMissed,
    }))
    return { kind: "dispatch", events: [] }
  }

  const events: TriggerEvent[] = plan.dueSlots.map((slot) => ({
    ...event,
    originAt: slot.getTime(),
    payload: {
      ...rawPayload,
      triggerId,
      firedAt: firedAtMs,
      scheduledFor: slot.getTime(),
      catchUp: true,
    },
  }))

  return {
    kind: "dispatch",
    events,
    onSlotDispatched: async (slotEvent) => {
      const slotMs = slotEvent.originAt
      await writeWorkflowCronState(event.workflowId, triggerId, (prev) => ({
        ...prev,
        watermarkAt: Math.max(prev?.watermarkAt ?? 0, slotMs),
        scheduleKey,
        lastTriggeredSlotAt: slotMs,
      }))
    },
    onComplete: async () => {
      await writeWorkflowCronState(event.workflowId, triggerId, (prev) => ({
        watermarkAt: Math.max(prev?.watermarkAt ?? 0, firedAtMs),
        scheduleKey,
        lastTriggeredSlotAt: lastReplayed ?? prev?.lastTriggeredSlotAt,
        lastMissed,
      }))
    },
  }
}

/** Reset held-reconciliation tracking in unit tests. */
export function resetWorkflowCronCatchupForTest(): void {
  heldCronReconciliations.clear()
}
