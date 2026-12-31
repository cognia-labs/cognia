import {
  BackgroundTaskRegistry,
  backgroundTaskInterruptedMessage,
  type BackgroundTaskControls,
  type BackgroundTaskJournalProjection,
  type BackgroundTaskJournalRecord,
  type BackgroundTaskJournalWriter,
  type BackgroundTaskSettleInfo,
  type BackgroundTaskUsage,
  type BackgroundTaskStartMeta,
} from "@/lib/background-tasks/registry-core"
import {
  createDexieBackgroundTaskJournal,
  getBackgroundTaskRecord,
  interruptBackgroundTasksOnBoot,
  type BackgroundTaskJournalRow,
} from "@/lib/db/background-tasks"
import type {
  PluginDispatchErrorEnvelope,
  PluginSubagentDispatchResult,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import type { SubagentDispatchResultWithPause } from "@/types/execution/child-run"

const journal = createDexieBackgroundTaskJournal()

/**
 * Settle listener seam (inversion so this lib module never imports stores or
 * hooks — same pattern as the steer runtime). The chat-side background-result
 * runtime registers itself here to drive completion re-injection +
 * notifications when a background run settles.
 */
export type RendererBackgroundSettleListener = (
  runId: string,
  meta: BackgroundTaskStartMeta,
  settle: BackgroundTaskSettleInfo
) => void

let settleListener: RendererBackgroundSettleListener | undefined

export function setRendererBackgroundSettleListener(
  listener: RendererBackgroundSettleListener | undefined
): void {
  settleListener = listener
}

export type RendererBackgroundLifecycleEvent =
  | {
      type: "started"
      runId: string
      taskKind: BackgroundTaskStartMeta["kind"]
    }
  | {
      type: "settled"
      runId: string
      status: BackgroundTaskSettleInfo["status"] | "interrupted"
    }

export type RendererBackgroundLifecycleListener = (event: RendererBackgroundLifecycleEvent) => void

const lifecycleListeners = new Set<RendererBackgroundLifecycleListener>()

/**
 * Subscribe to the low-frequency background-run lifecycle. Payloads are
 * deliberately metadata-only: prompts, results, errors, and session ids never
 * cross this observation seam.
 */
export function subscribeRendererBackgroundLifecycle(
  listener: RendererBackgroundLifecycleListener
): () => void {
  lifecycleListeners.add(listener)
  return () => lifecycleListeners.delete(listener)
}

function emitLifecycle(event: RendererBackgroundLifecycleEvent): void {
  for (const listener of lifecycleListeners) {
    try {
      listener(event)
    } catch {
      // Observers are best-effort and must never break task execution.
    }
  }
}

/**
 * Journal projection shared by background (registry) and foreground (journal-
 * only) dispatch tracking. A failed run keeps its partial output as
 * `resultText` and its envelope message as `error` — "mark failed but keep the
 * last output" (Claude Code background-error parity). Cancelled/rejected runs
 * are error rows too, so boot reconciliation never mistakes them for running.
 */
function projectDispatchResult(
  value: PluginSubagentDispatchResult
): BackgroundTaskJournalProjection {
  const waiting = value.finishReason === "waiting"
  const interrupted = value.finishReason === "cancelled" || value.finishReason === "interrupted"
  const failed = interrupted || value.finishReason === "error" || value.finishReason === "rejected"
  return {
    text: value.errorEnvelope?.partialText ?? value.text,
    ...(value.usage ? { usage: value.usage } : {}),
    ...(waiting ? { waiting: true } : {}),
    ...(failed
      ? { error: value.errorEnvelope?.message || value.text || value.finishReason || "error" }
      : {}),
    ...(interrupted ? { interrupted: true } : {}),
  }
}

const registry = new BackgroundTaskRegistry<PluginSubagentDispatchResult>({
  journal,
  projectForJournal: projectDispatchResult,
  resultOfSettlement: recordedResult,
  onDiscard: (runId) => emitLifecycle({ type: "settled", runId, status: "error" }),
  onSettle: (runId, meta, settle) => {
    try {
      settleListener?.(runId, meta, settle)
    } catch {
      // Delivery and lifecycle observers are independent best-effort paths.
    }
    emitLifecycle({
      type: "settled",
      runId,
      status: settle.interrupted ? "interrupted" : settle.status,
    })
  },
})

export type RendererBackgroundTaskMeta = BackgroundTaskStartMeta & { host: "renderer" }

export function startRendererBackgroundRun(
  runId: string,
  meta: RendererBackgroundTaskMeta,
  promise: Promise<PluginSubagentDispatchResult>,
  controls?: BackgroundTaskControls
): void {
  registry.start(runId, { ...meta, mode: "background" }, promise, controls)
  emitLifecycle({ type: "started", runId, taskKind: meta.kind })
}

/** Track an admitted dispatch through the existing result/delivery registry. */
export function startAcceptedRendererBackgroundRun(
  runId: string,
  meta: RendererBackgroundTaskMeta,
  promise: Promise<PluginSubagentDispatchResult>,
  journal: BackgroundTaskJournalWriter,
  controls?: BackgroundTaskControls
): void {
  registry.startAccepted(runId, { ...meta, mode: "background" }, promise, journal, controls)
  emitLifecycle({ type: "started", runId, taskKind: meta.kind })
}

/**
 * Journal-only tracking for a FOREGROUND dispatch: writes the same Dexie rows
 * as a background run (so a renderer reload reconciles it to `interrupted` on
 * boot) but never enters the in-memory collectable registry — foreground
 * results are awaited inline by the parent turn, never collected.
 */
const foregroundRegistry = new BackgroundTaskRegistry<PluginSubagentDispatchResult>({
  journal,
  projectForJournal: projectDispatchResult,
})

export async function journalRendererForegroundRun(
  runId: string,
  meta: RendererBackgroundTaskMeta,
  promise: Promise<PluginSubagentDispatchResult>,
  controls?: BackgroundTaskControls
): Promise<PluginSubagentDispatchResult> {
  try {
    foregroundRegistry.start(runId, { ...meta, mode: "foreground" }, promise, controls)
    const result = await foregroundRegistry.collect(runId)
    if (!result) throw new Error("Foreground run no longer available")
    return result
  } catch (error) {
    return errorResult(runId, errorMessage(error), { code: "unknown", retryable: false })
  }
}

export function hasRendererBackgroundRun(runId: string): boolean {
  return registry.has(runId)
}

/** Non-consuming metadata peek for execution-tree ownership checks. */
export function getRendererBackgroundRunMeta(runId: string): BackgroundTaskStartMeta | undefined {
  return registry.peekMeta(runId)
}

export interface CollectRendererBackgroundOptions {
  /**
   * Optional ownership gate checked BEFORE consuming a live entry or marking a
   * journal record collected. Returning `false` leaves state untouched.
   */
  authorize?: (target: {
    meta?: BackgroundTaskStartMeta
    record?: BackgroundTaskJournalRow
  }) => boolean | Promise<boolean>
}

/**
 * Collect a background run's result. IDEMPOTENT: after the live entry is
 * consumed, every later collect answers from the journal (results stay
 * collectable until pruned) — a model that re-collects, or collects after a
 * completion notice, always gets the result instead of "not found". A run that
 * waits at an external agent answers `finishReason: "waiting"`, which is no
 * collect: the result comes with a later call.
 */
export async function collectRendererBackgroundResult(
  runId: string,
  options?: CollectRendererBackgroundOptions
): Promise<PluginSubagentDispatchResult | undefined> {
  const liveMeta = registry.peekMeta(runId)
  if (liveMeta) {
    if (options?.authorize && !(await options.authorize({ meta: liveMeta }))) {
      return undefined
    }
    try {
      const live = await registry.collect(
        runId,
        options?.authorize ? { authorize: (meta) => options.authorize!({ meta }) } : undefined
      )
      if (live) {
        if (live.finishReason !== "waiting") markCollected(runId)
        return live
      }
    } catch (err) {
      markCollected(runId)
      return errorResult(runId, errorMessage(err), { code: "unknown", retryable: false })
    }
  }

  let record: Awaited<ReturnType<typeof getBackgroundTaskRecord>>
  try {
    record = await getBackgroundTaskRecord(runId)
  } catch {
    return undefined
  }
  // Only subagent rows are collectable through dispatch_agent — plugin-agent /
  // team-delegation journal rows share the table but are never model-facing.
  if (!record || record.host !== "renderer" || record.kind !== "subagent") return undefined
  if (options?.authorize && !(await options.authorize({ record }))) return undefined
  if (record.status === "running") return pausedResult(runId)
  markCollected(runId)
  return recordedResult(runId, record)
}

/** A settled run's result as its record tells it. */
function recordedResult(
  runId: string,
  record: Pick<BackgroundTaskJournalRecord, "status" | "resultText" | "error" | "usage">
): PluginSubagentDispatchResult {
  const partial = record.resultText ? { partialText: record.resultText } : {}
  if (record.status === "error") {
    return errorResult(runId, record.error ?? record.resultText ?? "Background run failed.", {
      code: "unknown",
      retryable: false,
      ...partial,
    })
  }
  if (record.status === "interrupted") {
    return errorResult(runId, backgroundTaskInterruptedMessage(runId), {
      code: "interrupted",
      retryable: false,
      ...partial,
    })
  }
  const usage = pluginUsage(record.usage)
  return {
    text: record.resultText ?? "",
    channel: "text",
    toolsAvailable: false,
    runId,
    ...(usage ? { usage } : {}),
  }
}

/** A run whose process is gone while its task waits at an external agent. */
async function pausedResult(runId: string): Promise<SubagentDispatchResultWithPause | undefined> {
  const [{ getDb }, { childJobExecutionRunId, readExternalTaskPause }] = await Promise.all([
    import("@/lib/db/schema"),
    import("@/lib/execution/launch-child-run"),
  ])
  const questions = await getDb()
    .executionRunInterrupts.where("[runId+status]")
    .equals([childJobExecutionRunId(runId), "pending"])
    .toArray()
  const taskPause = questions.map((row) => readExternalTaskPause(row.subject)).find(Boolean)
  return taskPause
    ? {
        text: taskPause.message ?? "",
        channel: "external",
        toolsAvailable: false,
        runId,
        finishReason: "waiting",
        taskPause,
      }
    : undefined
}

/** Best-effort bookkeeping: stamp the latest successful collect. */
function markCollected(runId: string): void {
  swallow(() => journal.update(runId, { collectedAt: Date.now() }))
}

export function listRendererBackgroundRuns() {
  return registry.list()
}

export function countRunningRendererBackgroundRuns(): number {
  return registry.countRunning()
}

export function cancelRendererBackgroundRun(runId: string): boolean {
  return registry.cancel(runId)
}

/** Await persisted cancellation before showing a successful stop receipt. */
export function cancelRendererBackgroundRunAndWait(runId: string): Promise<boolean> {
  return registry.cancelAndWait(runId)
}

/** Sync an in-memory waiting background run when its parked external job settles (ADV05/O1). */
export function settleWaitingRendererBackgroundRun(
  runId: string,
  patch: { status: "done" | "error"; resultText?: string; error?: string; interrupted?: boolean }
): boolean {
  return registry.settleWaiting(runId, patch)
}

/**
 * Interrupt the renderer's orphaned runs and settle each one's child run as
 * `cancelled`: the work did not go wrong, its host went away. The run row is
 * the launcher's (`execution:job:<runId>`), and the launcher that would have
 * settled it died with its host, so nothing else will.
 */
export async function interruptRendererBackgroundTasksOnBoot(options: { now?: () => number } = {}) {
  return interruptBackgroundTasksOnBoot({
    ...options,
    host: "renderer",
    isLive: (runId) => registry.has(runId),
    recoverInterrupted: true,
    onInterrupted: settleInterruptedChildRuns,
  })
}

async function settleInterruptedChildRuns(rows: readonly { runId: string }[]): Promise<void> {
  const [{ finishToolExecutionRun }, { childJobExecutionRunId }] = await Promise.all([
    import("@/lib/execution/acting-authority"),
    import("@/lib/execution/launch-child-run"),
  ])
  await Promise.all(
    rows.map((row) =>
      finishToolExecutionRun(childJobExecutionRunId(row.runId), "cancelled").catch(() => undefined)
    )
  )
}

export function __clearRendererBackgroundRunsForTesting(): void {
  registry.__clearForTesting()
  foregroundRegistry.__clearForTesting()
  settleListener = undefined
  lifecycleListeners.clear()
}

/** Reconstruct an error-shaped result (journal fallback / thrown collect). */
function errorResult(
  runId: string,
  text: string,
  envelope: Omit<PluginDispatchErrorEnvelope, "message">
): PluginSubagentDispatchResult {
  return {
    text,
    channel: "text",
    toolsAvailable: false,
    runId,
    finishReason: "error",
    errorEnvelope: { ...envelope, message: text },
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function swallow(write: () => void | Promise<void>): void {
  try {
    const maybe = write()
    if (maybe && typeof (maybe as Promise<void>).catch === "function") {
      ;(maybe as Promise<void>).catch(() => undefined)
    }
  } catch {
    // Journal writes are best-effort.
  }
}

function pluginUsage(
  usage: BackgroundTaskUsage | undefined
): PluginSubagentDispatchResult["usage"] | undefined {
  if (
    usage?.inputTokens === undefined ||
    usage.outputTokens === undefined ||
    usage.totalTokens === undefined
  ) {
    return undefined
  }
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
  }
}
