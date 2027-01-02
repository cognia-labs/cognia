/**
 * Run event log — the durable per-step record that the editor + Runs UI
 * read live via `useLiveQuery`. Append-only writer over `workflowRunEvents`,
 * with a small batching wrapper so the orchestrator can emit many events
 * in a row without producing N separate Dexie transactions.
 */

import { nanoid } from "nanoid"
import { getDb } from "@/lib/db/schema"
import { recordWorkflowStepUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import { trackEvent } from "@/lib/telemetry/events/track-event"
import { stepCostUsd, unbookedStepUsage, type HostStepUsage } from "@/lib/workflow/runs/step-cost"
import type { StepErrorDetail } from "./step-event-payload"
import type { StepRouting } from "@/lib/durable/idempotency"
import type {
  LoopItemError,
  RunEventLogLevel,
  RunEventType,
  RunStatus,
  StepUsage,
  WorkflowRunEventRow,
  WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

export interface AppendEventInput {
  runId: string
  type: RunEventType
  stepId?: string
  level?: RunEventLogLevel
  payload?: unknown
}

// Monotonic ts watermark: two events of one executor never share a timestamp,
// so what reads by time (a timeline spanning several runs) keeps their order.
// Within a run `sequence` is the order; see `listRunEvents`.
let lastTs = 0

function nextTs(): number {
  const now = Date.now()
  lastTs = now > lastTs ? now : lastTs + 1
  return lastTs
}

async function nextRunSequence(
  table: ReturnType<typeof getDb>["workflowRunEvents"],
  runId: string
): Promise<number> {
  const latest = await table
    .where("[runId+sequence]")
    .between([runId, 0], [runId, Number.MAX_SAFE_INTEGER])
    .last()
  return (latest?.sequence ?? 0) + 1
}

/** Append a single event. Use `appendEvents` for batches in a hot path. */
export async function appendEvent(input: AppendEventInput): Promise<WorkflowRunEventRow> {
  const row: WorkflowRunEventRow = {
    id: "evt_" + nanoid(10),
    runId: input.runId,
    ts: nextTs(),
    type: input.type,
    stepId: input.stepId,
    level: input.level,
    payload: input.payload,
  }
  const db = getDb()
  await db.transaction("rw", db.workflowRunEvents, async () => {
    row.sequence = await nextRunSequence(db.workflowRunEvents, input.runId)
    await db.workflowRunEvents.put(row)
  })
  return row
}

/** Append many events in a single transaction. Preserves the input order. */
export async function appendEvents(inputs: AppendEventInput[]): Promise<void> {
  if (inputs.length === 0) return
  const rows: WorkflowRunEventRow[] = inputs.map((i) => ({
    id: "evt_" + nanoid(10),
    runId: i.runId,
    // nextTs() is strictly increasing, so input order is preserved even when
    // the whole batch lands in one millisecond.
    ts: nextTs(),
    type: i.type,
    stepId: i.stepId,
    level: i.level,
    payload: i.payload,
  }))
  const db = getDb()
  await db.transaction("rw", db.workflowRunEvents, async () => {
    const nextByRun = new Map<string, number>()
    for (const row of rows) {
      let sequence = nextByRun.get(row.runId)
      if (sequence === undefined) {
        sequence = await nextRunSequence(db.workflowRunEvents, row.runId)
      }
      row.sequence = sequence
      nextByRun.set(row.runId, sequence + 1)
    }
    await db.workflowRunEvents.bulkPut(rows)
  })
}

// ── Coalescing writer ──────────────────────────────────────────────────────
// The orchestrator emits many events per step (started + completed + optional
// stream/usage). Writing each through its own awaited `put` is one IndexedDB
// transaction per event. This queue assigns each event's `ts` synchronously at
// enqueue time (so order is fixed regardless of flush timing), then coalesces
// every event enqueued within the same microtask into ONE `bulkPut`. The
// returned promise still resolves only after the row is durably written, so
// awaiting callers keep their durability guarantee.
interface PendingRunEvent {
  row: WorkflowRunEventRow
  resolve: (row: WorkflowRunEventRow) => void
  reject: (err: unknown) => void
}

let pendingEvents: PendingRunEvent[] = []
let flushScheduled = false

async function flushRunEvents(): Promise<void> {
  flushScheduled = false
  if (pendingEvents.length === 0) return
  const batch = pendingEvents
  pendingEvents = []

  // Group by runId and write one bulkPut per run so a rejection from one run's
  // rows only fails that run's awaiting callers — concurrent healthy runs that
  // happened to coalesce into the same microtask are not aborted.
  const byRun = new Map<string, PendingRunEvent[]>()
  for (const p of batch) {
    const group = byRun.get(p.row.runId)
    if (group) group.push(p)
    else byRun.set(p.row.runId, [p])
  }

  await Promise.all(
    Array.from(byRun.values()).map(async (group) => {
      try {
        const db = getDb()
        await db.transaction("rw", db.workflowRunEvents, async () => {
          let sequence = await nextRunSequence(db.workflowRunEvents, group[0].row.runId)
          for (const pending of group) {
            pending.row.sequence = sequence
            sequence += 1
          }
          await db.workflowRunEvents.bulkPut(group.map((pending) => pending.row))
        })
        for (const p of group) p.resolve(p.row)
      } catch (err) {
        for (const p of group) p.reject(err)
      }
    })
  )
}

/**
 * Enqueue an event into the coalescing writer. `ts` is assigned now (order-
 * stable); events enqueued in the same microtask flush together in one
 * `bulkPut`. The promise resolves once the row is durably written.
 */
export function enqueueRunEvent(input: AppendEventInput): Promise<WorkflowRunEventRow> {
  const row: WorkflowRunEventRow = {
    id: "evt_" + nanoid(10),
    runId: input.runId,
    ts: nextTs(),
    type: input.type,
    stepId: input.stepId,
    level: input.level,
    payload: input.payload,
  }
  return new Promise<WorkflowRunEventRow>((resolve, reject) => {
    pendingEvents.push({ row, resolve, reject })
    if (!flushScheduled) {
      flushScheduled = true
      queueMicrotask(() => void flushRunEvents())
    }
  })
}

/** Test hook — flush the coalescing queue synchronously. */
export async function __flushRunEvents(): Promise<void> {
  await flushRunEvents()
}

/**
 * The events of a run in the order they were written: all of them for the run
 * timeline, or one type. The durable `sequence` is that order. A timestamp is
 * not: a run resumed after the clock was set back writes smaller ones.
 *
 * Name the type wherever only that type matters. A run's log also holds every
 * streamed chunk and resolved input, and reading by type leaves those on disk.
 */
export async function listRunEvents(
  runId: string,
  type?: RunEventType
): Promise<WorkflowRunEventRow[]> {
  const { workflowRunEvents } = getDb()
  return type === undefined
    ? workflowRunEvents
        .where("[runId+sequence]")
        .between([runId, 0], [runId, Number.MAX_SAFE_INTEGER])
        .toArray()
    : workflowRunEvents.where("[runId+type]").equals([runId, type]).sortBy("sequence")
}

/** The result a step took over from an earlier run instead of running. */
export interface ReusedStepResult extends StepRouting {
  output: unknown
}

/**
 * The result an event settles its step with: what a completion returned, or
 * what a skipped step took over from an earlier run. `undefined` for a step
 * that has none.
 */
export function stepResultOf(
  event: Pick<WorkflowRunEventRow, "type" | "payload">
): ReusedStepResult | undefined {
  const payload = event.payload as (ReusedStepResult & { reused?: ReusedStepResult }) | undefined
  if (event.type === "step_skipped") return payload?.reused
  return event.type === "step_completed" && payload && "output" in payload ? payload : undefined
}

/** What each step of a run returned or reused and how it led on; the last completion wins. */
export async function readStepResults(runId: string): Promise<Record<string, ReusedStepResult>> {
  const [completed, skipped] = await Promise.all([
    listRunEvents(runId, "step_completed"),
    listRunEvents(runId, "step_skipped"),
  ])
  const results: Record<string, ReusedStepResult> = {}
  for (const event of [...skipped, ...completed]) {
    const result = stepResultOf(event)
    if (event.stepId && result) results[event.stepId] = result
  }
  return results
}

/**
 * Iteration provenance attached to step events emitted from inside a loop
 * container body. Carried in the event PAYLOAD (the stepId stays the plain
 * child node id so the timeline UI groups by node); the idempotency cache
 * uses it to reconstruct per-iteration keys on resume.
 */
export interface StepIterationMeta {
  loopId: string
  iterationIndex: number
}

/**
 * Identity of one execution instance of a step, carried in the payload of
 * every event that instance emits (started, stream, commentary, log, usage,
 * retrying, failed, completed). One `stepExecutionId` per attempt; loop
 * iterations add their `loopId` / `iterationIndex`. The inspector groups a
 * step's events by it so retries and iterations are never mixed.
 */
export type StepEventMeta = Partial<StepIterationMeta> & {
  stepExecutionId?: string
  attempt?: number
}

/**
 * What a resumed run needs to replay a completion faithfully, written in the
 * SAME event as the output so a crash can never keep one without the other:
 * the routing the step chose and the exact memo key it ran under.
 */
export interface StepCompletionReplay extends StepRouting {
  cacheKey?: string
}

function replayFields(replay: StepCompletionReplay | undefined): StepCompletionReplay {
  if (!replay) return {}
  return {
    ...(replay.decision !== undefined ? { decision: replay.decision } : {}),
    ...(replay.route !== undefined ? { route: replay.route } : {}),
    ...(replay.cacheKey !== undefined ? { cacheKey: replay.cacheKey } : {}),
  }
}

/** What a `step_started` records besides the execution identity. */
export interface StepStartDetail {
  /** The resolved inputs the executor received (redacted, bounded). */
  inputs?: unknown
  /** Set when `inputs` is a preview of a larger serialized value. */
  inputsTruncatedBytes?: number
  /** The node did not run: its pinned data stands in for the output. */
  pinned?: boolean
  /** The key the step runs under, when that is not its node id (a loop body). */
  cacheKey?: string
}

/** What a `step_failed` records besides the execution identity. */
export interface StepFailureDetail extends Partial<StepErrorDetail> {
  message: string
  code?: string
  retryable?: boolean
  /**
   * The step must not do its work again. A resumed run takes this failure over
   * instead of running the step once more.
   */
  final?: true
}

/**
 * Correlation sampling key shared by every `workflow.run.*` lifecycle event
 * for one logical run so start and terminal events receive the same sampling
 * decision across wait/resume and process restarts (WT-03).
 */
export function workflowRunSamplingKey(runId: string): string {
  return `workflow.run:${runId}`
}

/**
 * Whether a run is the published workflow at work: admitted against its
 * production deployment, and not on behalf of a test. Only such a run emits
 * `workflow.run.*` product telemetry (WT-02, WT-08) and tells others that the
 * workflow ended. Editor drafts, previews and what they call, staging runs,
 * catch sub-runs and partial draft runs do neither.
 */
export function isFormalProductionWorkflowRun(
  run: Pick<WorkflowRunRow, "executionBinding" | "draftScope" | "lineage">
): boolean {
  const { executionBinding: binding } = run
  return (
    binding !== undefined &&
    (binding.environment ?? "production") === "production" &&
    !run.draftScope &&
    !run.lineage?.preview
  )
}

export interface RunLoggerOptions {
  /**
   * Whether lifecycle methods mirror events into `workflow.run.*` product
   * behavior telemetry. Defaults to `true` for standalone callers; the
   * orchestrator updates it once it knows whether the run is formal.
   */
  emitProductTelemetry?: boolean
  /** Logical run start timestamp preserved across wait/resume boundaries. */
  startedAt?: number
}

/**
 * Convenience scoped logger — captures runId once so nodes don't re-pass it.
 * Emits through the coalescing writer (`enqueueRunEvent`), so events emitted in
 * the same microtask land in a single `bulkPut` instead of N transactions.
 */
export function createRunLogger(runId: string, options: RunLoggerOptions = {}) {
  let emitProductTelemetry = options.emitProductTelemetry ?? true
  let behaviorStartedAt = options.startedAt
  const durationMs = () =>
    behaviorStartedAt === undefined ? 0 : Math.max(0, Date.now() - behaviorStartedAt)
  const telemetryOptions = { correlationSamplingKey: workflowRunSamplingKey(runId) }
  /**
   * Mirror an end the run's row and log already record into product telemetry.
   * For a caller that commits both itself.
   */
  const reportOutcome = (status: RunStatus, errorCode?: string): void => {
    if (!emitProductTelemetry) return
    const detail = { runId, durationMs: durationMs() }
    if (status === "succeeded") {
      void trackEvent("workflow.run.completed", detail, telemetryOptions)
    } else if (status === "failed") {
      void trackEvent(
        "workflow.run.failed",
        { ...detail, ...(errorCode ? { errorCode } : {}) },
        telemetryOptions
      )
    } else if (status === "cancelled") {
      void trackEvent("workflow.run.cancelled", detail, telemetryOptions)
    }
  }

  return {
    reportOutcome,
    configureTelemetry: (config: RunLoggerOptions) => {
      if (config.emitProductTelemetry !== undefined) {
        emitProductTelemetry = config.emitProductTelemetry
      }
      if (config.startedAt !== undefined) {
        behaviorStartedAt = config.startedAt
      }
    },
    runStarted: async (payload?: unknown, startOptions?: { emitProductTelemetry?: boolean }) => {
      if (behaviorStartedAt === undefined) behaviorStartedAt = Date.now()
      const trigger =
        payload && typeof payload === "object" && "trigger" in payload
          ? (payload as { trigger?: unknown }).trigger
          : undefined
      const triggerKind =
        trigger && typeof trigger === "object" && "kind" in trigger
          ? String((trigger as { kind?: unknown }).kind ?? "unknown")
          : "unknown"
      const row = await enqueueRunEvent({ runId, type: "run_started", payload })
      if (emitProductTelemetry && startOptions?.emitProductTelemetry !== false) {
        void trackEvent("workflow.run.started", { runId, trigger: triggerKind }, telemetryOptions)
      }
      return row
    },
    runCompleted: async (output?: unknown) => {
      const row = await enqueueRunEvent({ runId, type: "run_completed", payload: output })
      reportOutcome("succeeded")
      return row
    },
    runFailed: async (error: {
      message: string
      stack?: string
      nodeId?: string
      code?: string
    }) => {
      const row = await enqueueRunEvent({
        runId,
        type: "run_failed",
        level: "error",
        payload: error,
      })
      reportOutcome("failed", error.code)
      return row
    },
    stepStarted: (stepId: string, detail?: StepStartDetail, meta?: StepEventMeta) =>
      enqueueRunEvent({ runId, type: "step_started", stepId, payload: { ...detail, ...meta } }),
    stepCompleted: (
      stepId: string,
      output: unknown,
      meta?: StepEventMeta,
      replay?: StepCompletionReplay
    ) =>
      enqueueRunEvent({
        runId,
        type: "step_completed",
        stepId,
        payload: { output, ...replayFields(replay), ...meta },
      }),
    stepFailed: (stepId: string, error: StepFailureDetail, meta?: StepEventMeta) =>
      enqueueRunEvent({
        runId,
        type: "step_failed",
        level: "error",
        stepId,
        payload: { ...error, ...meta },
      }),
    /** A loop item the loop's own policy settled; a resumed run keeps the outcome. */
    loopItemFailed: (loopId: string, failure: LoopItemError, cacheKey: string) =>
      enqueueRunEvent({
        runId,
        type: "loop_item_failed",
        level: "warn",
        stepId: loopId,
        payload: { ...failure, cacheKey },
      }),
    stepSkipped: (stepId: string, reason: string) =>
      enqueueRunEvent({
        runId,
        type: "step_skipped",
        stepId,
        payload: { reason },
      }),
    /**
     * A step that did not run because an earlier run's result stands in for it.
     * The result is recorded with it, so this run's own log answers for it when
     * it resumes, when it is itself retried, and after the earlier log is gone.
     */
    stepReused: (stepId: string, reused: ReusedStepResult) =>
      enqueueRunEvent({
        runId,
        type: "step_skipped",
        stepId,
        payload: { reason: "Reused the result of an earlier run", reused },
      }),
    /**
     * One throttled chunk of streaming LLM output. `seq` is the sink's
     * monotonic flush counter so the UI can order chunks deterministically
     * even when several land in the same millisecond.
     */
    stepStream: (stepId: string, delta: string, seq: number, meta?: StepEventMeta) =>
      enqueueRunEvent({
        runId,
        type: "step_stream",
        stepId,
        payload: { delta, seq, ...meta },
      }),
    stepCommentary: (stepId: string, delta: string, seq: number, meta?: StepEventMeta) =>
      enqueueRunEvent({
        runId,
        type: "step_commentary",
        stepId,
        payload: { delta, seq, ...meta },
      }),
    /** Token/cost usage snapshot for one step (payload = StepUsage). */
    stepUsage: (stepId: string, reported: StepUsage, meta?: StepEventMeta) => {
      const { bookedElsewhere: _booked, ...usage } = reported as HostStepUsage
      const cost = stepCostUsd(usage)
      const snapshot = { ...usage, costUsd: cost, costKnown: cost !== undefined }
      // Shadow-write into the unified billing table so workflow spend reaches
      // the Subscription → Usage tab — only the part no ledger booked as its
      // own rows. A node's `costUsd` is its estimate (StepUsage), not a bill,
      // so the row carries tokens and the usage ledger prices them against
      // the user's rates; nothing here is frozen as a provider figure.
      // Fire-and-forget: never block or fail the durable event append.
      const billable = unbookedStepUsage(reported as HostStepUsage)
      if (billable)
        swallowUsageWrite(
          recordWorkflowStepUsage({
            runId,
            stepId,
            stepExecutionId: usage.stepExecutionId,
            usage: {
              ...billable,
              model: usage.modelId,
              providerId: usage.providerId,
            },
          })
        )
      return enqueueRunEvent({
        runId,
        type: "step_usage",
        stepId,
        // The runtime's identity wins over anything the executor reported.
        payload: { ...snapshot, ...meta },
      })
    },
    /** Emitted before each retry backoff wait (attempt = the one that failed). */
    stepRetrying: (
      stepId: string,
      payload: { attempt: number; maxAttempts: number; delayMs: number; error: string },
      meta?: StepEventMeta
    ) =>
      enqueueRunEvent({
        runId,
        type: "step_retrying",
        level: "warn",
        stepId,
        payload: { ...payload, ...meta },
      }),
    log: (
      level: RunEventLogLevel,
      message: string,
      payload?: unknown,
      stepId?: string,
      meta?: StepEventMeta
    ) =>
      enqueueRunEvent({
        runId,
        type: "run_log",
        level,
        stepId,
        payload: { message, data: payload, ...meta },
      }),
  }
}

export type RunLogger = ReturnType<typeof createRunLogger>
