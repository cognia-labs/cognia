/**
 * Trigger bridge — converts Tauri-emitted `workflow:trigger` events into
 * orchestrator runs. Mounts once on app boot via `installTriggerBridge`;
 * cleans up via the returned disposer.
 *
 * The Rust side (cron daemon, eventual webhook receiver, connector inbound
 * tap) emits a fully-typed `TriggerEvent`. The bridge admits the event through
 * Execution Authority, which pins the active production artifact before the
 * orchestrator starts. Failures never crash the listener.
 */

import type {
  TriggerEvent,
  WorkflowTriggeredFrom,
} from "@cognia/plugin-contract/types/workflow/visual"
import { getPluginEventHooks } from "@/lib/plugin/messaging/hooks-system"
import { WorkflowAdmissionError } from "./execution-authority"
import { reconcileLiveWorkflowCronEvent, type WorkflowCronSlotTicket } from "./cron-catchup"
import { WORKFLOW_TRIGGER_PAUSED_CODE } from "./trigger-pauses"
import { dispatchPlacedWorkflowTrigger, type WorkflowAdmissionReceipt } from "./placed-trigger"
import { deterministicTriggerIdempotencyKey } from "./trigger-idempotency"
import { createFileWatchRuns, type FileWatchRuns } from "./file-watch-runs"
import { listenFileWatchStatus, listenTriggerEvents } from "./tauri-bridge"
import { recordFileWatchStatus, recordTriggerListener } from "./trigger-registration-health"
import { webhookAdmissionAck } from "./webhook-admission"

export type TriggerBridgeDisposer = () => void

/** What became of a trigger occurrence. */
export type TriggerDispatchOutcome =
  | { kind: "admitted"; receipt: WorkflowAdmissionReceipt }
  /** Nothing ran, and that is the workflow's own state rather than a failure. */
  | { kind: "ignored"; reason: TriggerIgnoredReason }

export type TriggerIgnoredReason =
  /** The workflow has no active published version. */
  | "not-deployed"
  /** The published version has no such trigger. */
  | "trigger-binding-invalid"
  /** The trigger or its workflow is paused. */
  | "paused"
  /** An earlier fire already took this schedule slot. */
  | "slot-taken"

/** Origin of a run nobody started by hand: a trigger occurrence. */
export const AUTOMATIC_TRIGGER_ORIGIN: WorkflowTriggeredFrom = Object.freeze({
  source: "trigger",
})

export interface TriggerBridgeDeps {
  dispatchPlaced: typeof dispatchPlacedWorkflowTrigger
  /** The webhook admission receipt channel; injected so tests avoid the native plane. */
  admissionAck?: typeof webhookAdmissionAck
  /** Accepts live `trigger.cron` slots and separates the missed ones. */
  reconcileLiveCron?: typeof reconcileLiveWorkflowCronEvent
}

export interface TriggerBridgeInstallDeps {
  listen: typeof listenTriggerEvents
  listenFileWatches: typeof listenFileWatchStatus
  dispatch: typeof dispatchTrigger
  fileWatchRuns: () => FileWatchRuns
}

const defaultTriggerBridgeDeps: TriggerBridgeDeps = {
  dispatchPlaced: dispatchPlacedWorkflowTrigger,
}

const defaultInstallDeps: TriggerBridgeInstallDeps = {
  listen: listenTriggerEvents,
  listenFileWatches: listenFileWatchStatus,
  dispatch: dispatchTrigger,
  fileWatchRuns: createFileWatchRuns,
}

/**
 * Subscribe to `workflow:trigger` events and to what file watches say about
 * themselves. Returns a disposer. A failed subscription rejects and stays
 * visible in the trigger health.
 */
export async function installTriggerBridge(
  deps: TriggerBridgeInstallDeps = defaultInstallDeps
): Promise<TriggerBridgeDisposer> {
  const fileWatchRuns = deps.fileWatchRuns()
  const onEvent = async (raw: unknown) => {
    if (!isTriggerEvent(raw)) {
      console.warn("workflow trigger bridge: discarding malformed event", raw)
      return
    }
    try {
      if (raw.kind === "trigger.file.watch") await fileWatchRuns.take(raw, deps.dispatch)
      else await deps.dispatch(raw)
    } catch (err) {
      console.error("workflow trigger bridge: dispatch failed", {
        workflowId: raw.workflowId,
        kind: raw.kind,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  const [events, statuses] = await Promise.allSettled([
    deps.listen(onEvent),
    deps.listenFileWatches((status) => {
      recordFileWatchStatus(status)
      fileWatchRuns.onStatus(status)
    }),
  ])
  const stop = () => {
    fileWatchRuns.dispose()
    if (events.status === "fulfilled") events.value()
    if (statuses.status === "fulfilled") statuses.value()
  }
  const failed = [events, statuses].find((result) => result.status === "rejected")
  if (failed) {
    stop()
    recordTriggerListener({ error: failed.reason })
    throw failed.reason
  }
  recordTriggerListener("listening")
  return () => {
    recordTriggerListener(null)
    stop()
  }
}

/**
 * Admit the trigger against the production deployment and see its run through.
 * Resolves with what became of the occurrence; `opts.onAdmitted` reports the
 * receipt as soon as there is one, without waiting for the run.
 */
export async function dispatchTrigger(
  event: TriggerEvent,
  opts?: {
    /**
     * Run origin persisted onto `WorkflowRunRow.triggeredBy` (ADR-0060) —
     * lets companion-originated manual triggers record `source: "api"` +
     * the caller `deviceId`, and the library Run button `"desktop"`.
     * Absent means an automatic trigger occurrence, recorded as
     * {@link AUTOMATIC_TRIGGER_ORIGIN}: before, it fell through to the
     * orchestrator's `"ui"` default, so a cron or webhook run with a risky
     * node waited for an interactive approval locally while the same
     * occurrence forwarded to another Host failed closed as `"api"`.
     */
    triggeredBy?: WorkflowTriggeredFrom
    /**
     * Awaited as soon as admission reserves a local run or remote handoff
     * (R02-05), before the run starts.
     */
    onAdmitted?: (receipt: WorkflowAdmissionReceipt) => unknown
  },
  deps: TriggerBridgeDeps = defaultTriggerBridgeDeps
): Promise<TriggerDispatchOutcome> {
  const triggerId = resolveTriggerId(event)
  const normalizedEvent =
    triggerId && event.triggerId !== triggerId ? { ...event, triggerId } : event

  // The slot ledger is for the schedule's own fires, not for a run someone
  // starts from a cron node.
  if (normalizedEvent.kind === "trigger.cron" && !opts?.triggeredBy) {
    const decision = await (deps.reconcileLiveCron ?? reconcileLiveWorkflowCronEvent)(
      normalizedEvent,
      { dispatch: (event, slotOpts) => dispatchTrigger(event, slotOpts, deps) }
    )
    if (decision.kind === "slots") {
      const { live } = decision
      try {
        return live
          ? await dispatchAcceptedSlot(live, opts, deps)
          : { kind: "ignored", reason: "slot-taken" }
      } finally {
        // After the live run: missed slots never take its concurrency slot.
        decision.startReplay()
      }
    }
  }

  return dispatchSingleTrigger(normalizedEvent, opts, deps)
}

async function dispatchAcceptedSlot(
  ticket: WorkflowCronSlotTicket,
  opts: { onAdmitted?: (receipt: WorkflowAdmissionReceipt) => unknown } | undefined,
  deps: TriggerBridgeDeps
): Promise<TriggerDispatchOutcome> {
  let outcome: TriggerDispatchOutcome
  try {
    outcome = await dispatchSingleTrigger(
      ticket.event,
      {
        onAdmitted: async (receipt) => {
          await ticket.admitted()
          await opts?.onAdmitted?.(receipt)
        },
      },
      deps
    )
  } catch (error) {
    await ticket.finished(error)
    throw error
  }
  await ticket.finished()
  return outcome
}

async function dispatchSingleTrigger(
  normalizedEvent: TriggerEvent,
  opts:
    | {
        triggeredBy?: WorkflowTriggeredFrom
        onAdmitted?: (receipt: WorkflowAdmissionReceipt) => unknown
      }
    | undefined,
  deps: TriggerBridgeDeps
): Promise<TriggerDispatchOutcome> {
  // Single canonical fan-in for every trigger path (cron / webhook / connector
  // / chat / plugin all route through here). Resume does NOT call this, so a
  // resumed run correctly does not re-fire the trigger hook.
  // Without a key the ledger lookup in `execution-authority` is skipped
  // outright (`existingInvocation` is only read when one is present), so a
  // redelivered event or a slot reached twice ran twice.
  const idempotencyKey = deterministicTriggerIdempotencyKey({
    workflowId: normalizedEvent.workflowId,
    triggerKind: normalizedEvent.kind,
    ...(normalizedEvent.triggerId ? { triggerId: normalizedEvent.triggerId } : {}),
    ...(typeof normalizedEvent.originAt === "number" ? { originAt: normalizedEvent.originAt } : {}),
    ...(normalizedEvent.occurrenceKey ? { occurrenceKey: normalizedEvent.occurrenceKey } : {}),
  })
  // A webhook request is held by the router until admission is confirmed:
  // its 2xx must name a durably reserved run (or handoff), and a refusal
  // must reach the sender instead of a success it never earned.
  const ack = (deps.admissionAck ?? webhookAdmissionAck)(normalizedEvent)
  let admitted: WorkflowAdmissionReceipt | undefined
  try {
    const placed = await deps.dispatchPlaced({
      event: normalizedEvent,
      triggeredBy: opts?.triggeredBy ?? AUTOMATIC_TRIGGER_ORIGIN,
      idempotencyKey,
      onAdmitted: async (receipt) => {
        // A redelivered occurrence joins the run its first delivery started;
        // the trigger fired once.
        if (!receipt.reused) {
          getPluginEventHooks().dispatchWorkflowTriggerFired(
            normalizedEvent.workflowId,
            normalizedEvent.kind,
            normalizedEvent.payload
          )
        }
        if (!admitted) {
          admitted = receipt
          await opts?.onAdmitted?.(receipt)
        }
        await ack?.admitted(receipt)
      },
    })
    // Every admission path reports through `onAdmitted`; this only covers a
    // placement that returned without it, and is a no-op otherwise.
    const fallbackReceipt: WorkflowAdmissionReceipt =
      placed.kind === "local"
        ? { kind: "run", runId: placed.runId }
        : { kind: "handoff", dispatchId: placed.dispatchId, targetRef: placed.targetRef }
    if (!admitted) {
      admitted = fallbackReceipt
      await opts?.onAdmitted?.(fallbackReceipt)
    }
    await ack?.admitted(fallbackReceipt)
    return { kind: "admitted", receipt: admitted }
  } catch (error) {
    await ack?.rejected(error)
    if (error instanceof WorkflowAdmissionError && error.code === "deployment-not-found") {
      console.warn(
        `workflow trigger bridge: workflow ${normalizedEvent.workflowId} not deployed; ignoring`
      )
      return { kind: "ignored", reason: "not-deployed" }
    }
    if (
      error instanceof WorkflowAdmissionError &&
      (error.code === "trigger-binding-invalid" || error.code === WORKFLOW_TRIGGER_PAUSED_CODE)
    ) {
      console.warn(`workflow trigger bridge: ${error.message}; ignoring`)
      return {
        kind: "ignored",
        reason: error.code === WORKFLOW_TRIGGER_PAUSED_CODE ? "paused" : "trigger-binding-invalid",
      }
    }
    throw error
  }
}

function resolveTriggerId(event: TriggerEvent): string | undefined {
  if (typeof event.triggerId === "string" && event.triggerId.length > 0) return event.triggerId
  if (!event.payload || typeof event.payload !== "object") return undefined
  const legacyTriggerId = (event.payload as Record<string, unknown>).triggerId
  return typeof legacyTriggerId === "string" && legacyTriggerId.length > 0
    ? legacyTriggerId
    : undefined
}

/**
 * Type predicate for the raw event payload. Validates the minimum shape
 * the orchestrator needs before invoking; strict-checking belongs in zod
 * land and isn't worth the bundle weight here.
 */
export function isTriggerEvent(value: unknown): value is TriggerEvent {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return (
    typeof v.workflowId === "string" &&
    typeof v.kind === "string" &&
    typeof v.originAt === "number" &&
    (v.triggerId === undefined || typeof v.triggerId === "string") &&
    (v.occurrenceKey === undefined || typeof v.occurrenceKey === "string")
  )
}
