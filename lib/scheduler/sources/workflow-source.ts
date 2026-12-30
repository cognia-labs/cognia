/**
 * Workflow-source adapter: surfaces every workflow cron schedule as a unified
 * scheduled item.
 *
 * The list is DERIVED, never a second store:
 *
 *   - every enabled `trigger.cron` node of each workflow's ACTIVE production
 *     version — what the native cron daemon actually fires, whether the
 *     workflow was published from the editor or scheduled from here;
 *   - plus every enabled cron node that exists only in a workflow's draft,
 *     listed as awaiting publish (it cannot fire until a publish ships it).
 *
 * It used to list the `workflowTriggers` table, which only the Scheduler's own
 * quick-add ever wrote: a schedule published from the editor never showed up,
 * and a quick-added one showed as active while admission refused it.
 *
 * Mutations:
 *
 *   - `pause` / `resume` — a runtime override on the published trigger
 *     (`lib/workflow/runtime/trigger-pauses.ts`). It never edits the draft
 *     graph or a version, and every projection (publish, rollback, boot
 *     reconcile) keeps honouring it.
 *   - `runNow` — place a manual invocation of the selected cron node.
 *   - `create` / `update` / `delete` — NOT supported at this layer. The
 *     canonical write path is the workflow editor (and the quick-add dialog
 *     for a new draft cron node); the UI deep-links to the editor.
 */

import Dexie from "dexie"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { captureDatabaseScope, getDb } from "@/lib/db/schema"
import {
  isWorkflowTriggerPaused,
  setWorkflowTriggerPaused,
} from "@/lib/workflow/runtime/trigger-pauses"
import {
  getWorkflowTriggerHealth,
  subscribeWorkflowTriggerHealth,
  type TriggerListenerHealth,
  type TriggerRegistrationOutcome,
} from "@/lib/workflow/runtime/trigger-registration-health"
import type {
  VisualWorkflow,
  WorkflowCronMissedSummary,
  WorkflowNode,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"
import type { TaskMissedRunPolicy } from "@/types/scheduler"
import {
  makeUnifiedId,
  type UnifiedScheduledItem,
  type UnifiedItemStatus,
} from "@/types/scheduler/unified"
import type {
  ListRunsOptions,
  ScheduledItemSource,
  ScheduledItemSourceObserver,
  ScheduledItemSubscription,
} from "./types"
import { getNextWorkflowCronTime } from "@/lib/scheduler/cron-parser"
import { resolveWorkflowScheduleOwnership, toUnifiedFromWorkflowRun } from "./run-mappers"
import { parseWorkflowScheduleSourceId, workflowScheduleSourceId } from "./workflow-schedule-id"

export class WorkflowSourceWriteNotSupportedError extends Error {
  constructor(action: string) {
    super(
      `Workflow trigger ${action} is not supported from the scheduler page — open the workflow editor.`
    )
    this.name = "WorkflowSourceWriteNotSupportedError"
  }
}

/** One workflow cron schedule as the Scheduler shows it. */
export interface WorkflowScheduleEntry {
  workflowId: string
  workflowName?: string
  triggerId: string
  cron: string
  timezone?: string
  missedRunPolicy: TaskMissedRunPolicy
  catchupWindowMs?: number
  maxMissedRuns?: number
  /** In the active deployment's version (it fires), or only in the draft. */
  published: boolean
  /** Operator pause override on the published trigger. */
  paused: boolean
  /** Latest runtime daemon registration health observed on this host, when known. */
  registration?: TriggerRegistrationOutcome
  /** Most recent missed-slot reconciliation summary persisted on the workflow row. */
  lastMissed?: WorkflowCronMissedSummary
}

interface RegistrationHealth {
  registrations: readonly TriggerRegistrationOutcome[]
  listener?: TriggerListenerHealth | null
}

/** An armed trigger whose events nobody receives is a failed one. */
function indexRegistrationHealth({
  registrations,
  listener,
}: RegistrationHealth): Map<string, TriggerRegistrationOutcome> {
  const byKey = new Map<string, TriggerRegistrationOutcome>()
  for (const outcome of registrations) {
    byKey.set(
      workflowScheduleSourceId(outcome.workflowId, outcome.triggerId),
      listener?.status === "failed" && outcome.status === "registered"
        ? { ...outcome, ...listener }
        : outcome
    )
  }
  return byKey
}

function attachRegistrationHealth(
  entry: WorkflowScheduleEntry,
  byKey: ReadonlyMap<string, TriggerRegistrationOutcome>
): WorkflowScheduleEntry {
  if (entry.registration) return entry
  const outcome = byKey.get(workflowScheduleSourceId(entry.workflowId, entry.triggerId))
  return outcome ? { ...entry, registration: outcome } : entry
}

function extractProjectionFailure(result: unknown): string | null {
  if (!result || typeof result !== "object") return null
  const candidate = result as { ok?: unknown; error?: unknown }
  if (candidate.ok !== false) return null
  return typeof candidate.error === "string" && candidate.error.trim().length > 0
    ? candidate.error
    : "Failed to sync workflow trigger registration with the runtime"
}

function cronNodes(nodes: readonly WorkflowNode[]): WorkflowNode[] {
  return nodes.filter((node) => node.type === "trigger.cron" && !node.data.disabled)
}

function cronParams(node: WorkflowNode): {
  cron: string
  timezone?: string
  missedRunPolicy: TaskMissedRunPolicy
  catchupWindowMs?: number
  maxMissedRuns?: number
} {
  const params = (node.data.params ?? {}) as {
    cron?: unknown
    timezone?: unknown
    missedRunPolicy?: unknown
    catchupWindowMs?: unknown
    maxMissedRuns?: unknown
  }
  const missedRunPolicy: TaskMissedRunPolicy =
    params.missedRunPolicy === "skip" ||
    params.missedRunPolicy === "latest" ||
    params.missedRunPolicy === "bounded-all"
      ? params.missedRunPolicy
      : "skip"
  return {
    cron: typeof params.cron === "string" ? params.cron.trim() : "",
    ...(typeof params.timezone === "string" && params.timezone.trim()
      ? { timezone: params.timezone.trim() }
      : {}),
    missedRunPolicy,
    ...(typeof params.catchupWindowMs === "number" && params.catchupWindowMs > 0
      ? { catchupWindowMs: params.catchupWindowMs }
      : {}),
    ...(typeof params.maxMissedRuns === "number" && params.maxMissedRuns >= 0
      ? { maxMissedRuns: params.maxMissedRuns }
      : {}),
  }
}

/**
 * Derive every schedule from the active deployments and the draft rows. Under
 * `Dexie.liveQuery` this observes `workflowDeployments`, `workflowVersions`
 * and `workflows`, so a publish, an unpublish, a rollback, a draft save or a
 * pause all re-emit.
 */
export async function listWorkflowSchedules(): Promise<WorkflowScheduleEntry[]> {
  const db = getDb()
  const localAccountId = getActiveAccountId()
  const [drafts, deployments] = await Promise.all([
    db.workflows.toArray(),
    db.workflowDeployments.where("status").equals("active").toArray(),
  ])
  const live = deployments.filter(
    (deployment) =>
      deployment.accountId === localAccountId && deployment.environment === "production"
  )
  const versions = await db.workflowVersions.bulkGet(live.map((deployment) => deployment.versionId))
  const deployedDefinitions = new Map<string, VisualWorkflow>()
  live.forEach((deployment, index) => {
    const version = versions[index]
    if (
      version &&
      version.workflowId === deployment.workflowId &&
      version.accountId === localAccountId
    ) {
      deployedDefinitions.set(deployment.workflowId, version.definition)
    }
  })
  return deriveWorkflowSchedules(drafts, deployedDefinitions)
}

/** The pure half of {@link listWorkflowSchedules}. */
export function deriveWorkflowSchedules(
  drafts: readonly VisualWorkflow[],
  deployed: ReadonlyMap<string, VisualWorkflow>
): WorkflowScheduleEntry[] {
  const entries: WorkflowScheduleEntry[] = []
  const draftsById = new Map(drafts.map((draft) => [draft.id, draft]))
  const workflowIds = new Set([...draftsById.keys(), ...deployed.keys()])
  for (const workflowId of [...workflowIds].sort()) {
    const draft = draftsById.get(workflowId)
    if (draft?.isTemplate || draft?.isBuiltIn) continue
    const definition = deployed.get(workflowId)
    const name = draft?.name ?? definition?.name
    const publishedIds = new Set<string>()
    for (const node of cronNodes(definition?.nodes ?? [])) {
      publishedIds.add(node.id)
      const lastMissed = draft?.triggerCronState?.[node.id]?.lastMissed
      entries.push({
        workflowId,
        ...(name ? { workflowName: name } : {}),
        triggerId: node.id,
        ...cronParams(node),
        published: true,
        paused: isWorkflowTriggerPaused(draft, node.id),
        ...(lastMissed ? { lastMissed } : {}),
      })
    }
    for (const node of cronNodes(draft?.nodes ?? [])) {
      if (publishedIds.has(node.id)) continue
      entries.push({
        workflowId,
        ...(name ? { workflowName: name } : {}),
        triggerId: node.id,
        ...cronParams(node),
        published: false,
        paused: false,
      })
    }
  }
  return entries
}

export interface WorkflowRunInput {
  workflowId: string
  triggerId: string
}

export interface WorkflowRawObservable {
  subscribe(observer: { next(rows: WorkflowScheduleEntry[]): void; error?(err: unknown): void }): {
    unsubscribe(): void
  }
}

/**
 * Only formal scheduled workflow runs (deployed Cron fires and Scheduler
 * "Run now" invocations) belong in Scheduler history & success-rate metrics.
 * Draft previews and unrelated manual/webhook/chat runs are excluded (WTA-07).
 */
export function isScheduledWorkflowRun(row: WorkflowRunRow): boolean {
  if (!row.executionBinding || row.draftScope) return false
  return resolveWorkflowScheduleOwnership(row) !== undefined
}

export interface WorkflowSourceDeps {
  list?: () => Promise<WorkflowScheduleEntry[]>
  setPaused?: (workflowId: string, triggerId: string, paused: boolean) => Promise<unknown>
  run?: (input: WorkflowRunInput) => Promise<unknown>
  observe?: (querier: () => Promise<WorkflowScheduleEntry[]>) => WorkflowRawObservable
  listRuns?: (limit: number, options?: ListRunsOptions) => Promise<WorkflowRunRow[]>
  getRegistrationHealth?: () => RegistrationHealth
  subscribeRegistrationHealth?: (listener: () => void) => () => void
  now?: () => number
}

export function createWorkflowSource(
  deps: WorkflowSourceDeps = {}
): ScheduledItemSource<never, Partial<{ enabled: boolean; cron: string }>> {
  const list = deps.list ?? listWorkflowSchedules
  const setPaused = deps.setPaused ?? setWorkflowTriggerPaused
  // `Dexie.liveQuery`, not a named `liveQuery` import: dexie's CJS build makes
  // `liveQuery` non-enumerable, so SWC's wildcard interop drops it the moment a
  // module also imports the `Dexie` default. See `lib/db/outbound-jobs.ts`.
  const observe = deps.observe ?? ((querier) => Dexie.liveQuery(querier))
  const listRuns =
    deps.listRuns ??
    ((limit: number, options?: ListRunsOptions) => {
      if (options?.since !== undefined) {
        return getDb()
          .workflowRuns.where("startedAt")
          .aboveOrEqual(options.since)
          .reverse()
          .filter(isScheduledWorkflowRun)
          .toArray()
      }
      return getDb()
        .workflowRuns.orderBy("startedAt")
        .reverse()
        .filter(isScheduledWorkflowRun)
        .limit(limit)
        .toArray()
    })
  const getRegistrationHealth = deps.getRegistrationHealth ?? getWorkflowTriggerHealth
  const subscribeRegistrationHealth =
    deps.subscribeRegistrationHealth ?? subscribeWorkflowTriggerHealth
  const now = deps.now ?? Date.now
  const mapRows = (rows: WorkflowScheduleEntry[]) => {
    const byKey = indexRegistrationHealth(getRegistrationHealth())
    const timestamp = now()
    return rows.map((entry) => toUnifiedTrigger(attachRegistrationHealth(entry, byKey), timestamp))
  }

  async function find(sourceId: string): Promise<WorkflowScheduleEntry | undefined> {
    const key = parseWorkflowScheduleSourceId(sourceId)
    if (!key) return undefined
    const found = (await list()).find(
      (entry) => entry.workflowId === key.workflowId && entry.triggerId === key.triggerId
    )
    if (!found) return undefined
    const byKey = indexRegistrationHealth(getRegistrationHealth())
    return attachRegistrationHealth(found, byKey)
  }

  /** A pause is an override on what runs: a draft-only schedule has nothing to pause. */
  async function publishedOrThrow(sourceId: string): Promise<WorkflowScheduleEntry> {
    const entry = await find(sourceId)
    if (!entry) throw new Error(`Workflow trigger ${sourceId} was not found.`)
    if (!entry.published) {
      throw new Error(
        `Workflow trigger ${sourceId} is not published yet; publish the workflow first.`
      )
    }
    return entry
  }

  return {
    kind: "workflow",
    liveRuns: !deps.listRuns,

    subscribe(observer: ScheduledItemSourceObserver): ScheduledItemSubscription {
      let latestRows: WorkflowScheduleEntry[] | null = null
      const sub = observe(list).subscribe({
        next: (rows: WorkflowScheduleEntry[]) => {
          latestRows = rows
          observer.next(mapRows(rows))
        },
        error: (err: unknown) => {
          latestRows = null
          observer.error?.(err)
        },
      })
      const unsubscribeHealth = subscribeRegistrationHealth(() => {
        if (latestRows !== null) observer.next(mapRows(latestRows))
      })
      return {
        unsubscribe: () => {
          unsubscribeHealth()
          sub.unsubscribe()
        },
      }
    },

    async list(): Promise<UnifiedScheduledItem[]> {
      return mapRows(await list())
    },

    async listRuns(limit, options) {
      const rows = options !== undefined ? await listRuns(limit, options) : await listRuns(limit)
      const scheduled = rows.filter(isScheduledWorkflowRun)
      const windowed =
        options?.since !== undefined
          ? scheduled.filter((row) => row.startedAt >= options.since!)
          : scheduled
      return windowed.map(toUnifiedFromWorkflowRun)
    },

    async get(sourceId: string): Promise<UnifiedScheduledItem | undefined> {
      const entry = await find(sourceId)
      return entry ? toUnifiedTrigger(entry, now()) : undefined
    },

    create(): Promise<UnifiedScheduledItem> {
      return Promise.reject(new WorkflowSourceWriteNotSupportedError("create"))
    },

    async update(sourceId, input): Promise<void> {
      // The cron expression is part of the graph; editing it here would be a
      // draft edit the running version never sees. Only the pause override
      // is the Scheduler's to change.
      if (typeof input.cron === "string") throw new WorkflowSourceWriteNotSupportedError("update")
      if (typeof input.enabled !== "boolean") return
      const { assertActive } = captureDatabaseScope()
      const entry = await publishedOrThrow(sourceId)
      assertActive()
      const result = await setPaused(entry.workflowId, entry.triggerId, !input.enabled)
      const failure = extractProjectionFailure(result)
      if (failure) throw new Error(failure)
    },

    delete(): Promise<void> {
      return Promise.reject(new WorkflowSourceWriteNotSupportedError("delete"))
    },

    async pause(sourceId: string): Promise<void> {
      await this.update(sourceId, { enabled: false })
    },

    async resume(sourceId: string): Promise<void> {
      await this.update(sourceId, { enabled: true })
    },

    async runNow(sourceId: string): Promise<void> {
      // Returning quietly here read as "it ran" to every caller.
      const { assertActive } = captureDatabaseScope()
      const { workflowId, triggerId } = await publishedOrThrow(sourceId)
      assertActive()
      if (deps.run) {
        await deps.run({ workflowId, triggerId })
        return
      }
      const { dispatchPlacedWorkflowTrigger } =
        await import("@/lib/workflow/runtime/placed-trigger")
      assertActive()
      const firedAt = now()
      // In at the schedule's own trigger, as a fired slot goes in, but on no
      // slot: it names none, takes none, and every click is a run.
      await dispatchPlacedWorkflowTrigger({
        caller: "scheduler:run-now",
        admissionCheck: async () => {
          assertActive()
          return assertActive
        },
        event: {
          workflowId,
          kind: "trigger.cron",
          triggerId,
          payload: { triggerId, firedAt },
          originAt: firedAt,
        },
        triggeredBy: { source: "ui" },
      })
    },
  }
}

export function toUnifiedTrigger(
  entry: WorkflowScheduleEntry,
  now: number = Date.now()
): UnifiedScheduledItem {
  const configuredStatus = configuredWorkflowStatus(entry)
  const next =
    entry.published && !entry.paused && !cannotFire(entry) && entry.cron
      ? getNextWorkflowCronTime(entry.cron, new Date(now), entry.timezone)
      : null
  return {
    unifiedId: makeUnifiedId(
      "workflow",
      workflowScheduleSourceId(entry.workflowId, entry.triggerId)
    ),
    kind: "workflow",
    sourceId: workflowScheduleSourceId(entry.workflowId, entry.triggerId),
    name: `${entry.workflowName ?? entry.workflowId} · ${entry.cron || "trigger.cron"}`,
    ...(entry.published
      ? { description: "trigger.cron" }
      : { descriptionKey: "workflowTriggerAwaitingPublish" }),
    status: mapWorkflowStatus(entry, next),
    triggerSummary: {
      type: "cron",
      cron: entry.cron,
      cronDialect: "workflow",
      eventType: "trigger.cron",
      ...(entry.timezone ? { timezone: entry.timezone } : {}),
    },
    ...(next ? { nextRunAt: next.getTime() } : {}),
    origin: {
      deepLinkHref: `/workflows/editor?id=${encodeURIComponent(entry.workflowId)}`,
    },
    capabilities: {
      runNow: entry.published,
      pause: entry.published,
      edit: false, // edit happens in the workflow editor
      delete: false,
    },
    ...(entry.published && entry.registration
      ? {
          registration: {
            configuredStatus,
            state: entry.registration.status,
            ...(entry.registration.error ? { error: entry.registration.error } : {}),
            recordedAt: entry.registration.recordedAt,
          },
        }
      : {}),
    ...(entry.published && entry.lastMissed
      ? {
          missedSummary: {
            at: entry.lastMissed.at,
            policy: entry.lastMissed.policy,
            missedCount: entry.lastMissed.missedCount,
            ...(entry.lastMissed.missedCountIsLowerBound ? { missedCountIsLowerBound: true } : {}),
            replayedCount: entry.lastMissed.replayedSlots.length,
            expiredCount: entry.lastMissed.expiredSlots.length,
            skippedCount: entry.lastMissed.skippedSlots.length,
            ...(entry.lastMissed.reason ? { reason: entry.lastMissed.reason } : {}),
          },
        }
      : {}),
  }
}

/** The registration says this schedule fires nowhere, whatever is configured. */
function cannotFire(entry: WorkflowScheduleEntry): boolean {
  return entry.registration?.status !== "registered" && entry.registration?.status !== "paired-host"
}

function configuredWorkflowStatus(entry: WorkflowScheduleEntry): "active" | "paused" | "disabled" {
  if (!entry.published) return "disabled"
  return entry.paused ? "paused" : "active"
}

function mapWorkflowStatus(entry: WorkflowScheduleEntry, next: Date | null): UnifiedItemStatus {
  if (!entry.published) return "disabled"
  if (entry.registration?.status === "failed") return "unknown"
  if (entry.paused) return "paused"
  return next ? "active" : "unknown"
}
