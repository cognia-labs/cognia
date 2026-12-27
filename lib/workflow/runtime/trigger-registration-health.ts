/**
 * In-memory diagnostics for trigger projections and the crash-resume mirror.
 * This package does not persist health across process restarts; startup
 * reconciliation rebuilds registration outcomes from authoritative workflows.
 *
 * `getWorkflowTriggerHealth` and `subscribeWorkflowTriggerHealth` feed the
 * Scheduler's workflow source (`lib/scheduler/sources/workflow-source.ts`) so
 * failed registrations drop out of `active` status, clear projected next-run
 * times, and surface in the Scheduler workbench's attention and detail panes.
 */

import type { FileWatchStatus } from "./tauri-bridge"

export interface TriggerRegistrationOutcome {
  workflowId: string
  triggerId: string
  /**
   * `paired-host`: this client arms nothing, the Host it is paired with does.
   * `unhosted`: nothing can arm it from here, so the schedule does not fire.
   */
  status: "registered" | "unregistered" | "skipped" | "failed" | "paired-host" | "unhosted"
  error?: string
  recordedAt: number
}

/** Whether this process receives the events its armed triggers fire. */
export type TriggerListenerHealth =
  | { status: "listening"; recordedAt: number }
  | { status: "failed"; error: string; recordedAt: number }

export interface MirrorPersistFailure {
  runId: string
  workflowId: string
  error: string
  recordedAt: number
}

const registrations = new Map<string, TriggerRegistrationOutcome>()
const listeners = new Set<() => void>()
/** Runs whose mirror failure was already reported; bounded, oldest first out. */
const reportedMirrorRuns = new Set<string>()
export const REPORTED_MIRROR_RUNS_CAP = 1024
let lastMirrorPersistFailure: MirrorPersistFailure | null = null
let listener: TriggerListenerHealth | null = null
const fileWatches = new Map<string, FileWatchStatus>()
let installListenerAgain: (() => Promise<void>) | null = null

function registrationKey(workflowId: string, triggerId: string): string {
  return JSON.stringify([workflowId, triggerId])
}

function notify(): void {
  for (const observer of listeners) {
    try {
      observer()
    } catch {
      // A diagnostic observer cannot change the outcome it is observing.
    }
  }
}

export function recordTriggerRegistration(
  outcome: Omit<TriggerRegistrationOutcome, "recordedAt">
): void {
  const key = registrationKey(outcome.workflowId, outcome.triggerId)
  registrations.set(key, { ...outcome, recordedAt: Date.now() })
  // What an earlier watch said is not about this one. An armed watch speaks
  // for itself, and may have done so before the registration returned.
  if (outcome.status !== "registered") fileWatches.delete(key)
  notify()
}

/** What the last attempt to arm this trigger came to; the same object until the next one. */
export function triggerRegistrationOf(
  workflowId: string,
  triggerId: string
): TriggerRegistrationOutcome | undefined {
  return registrations.get(registrationKey(workflowId, triggerId))
}

/** Keep what the native watch last said about itself. */
export function recordFileWatchStatus(status: FileWatchStatus): void {
  fileWatches.set(registrationKey(status.workflowId, status.triggerId), status)
  notify()
}

/** How an armed file watch is doing; the same object until it says something new. */
export function fileWatchStatusOf(
  workflowId: string,
  triggerId: string
): FileWatchStatus | undefined {
  return fileWatches.get(registrationKey(workflowId, triggerId))
}

/** Record the trigger event subscription: up, failed with `error`, or taken down (`null`). */
export function recordTriggerListener(outcome: "listening" | { error: unknown } | null): void {
  const recordedAt = Date.now()
  if (outcome === null) listener = null
  else if (outcome === "listening") listener = { status: "listening", recordedAt }
  else {
    const { error } = outcome
    listener = {
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
      recordedAt,
    }
  }
  notify()
}

/**
 * Offer a way to subscribe again after a failed install. The next registration
 * (a save, publish, pause or resume) takes it once. Returns a withdrawal.
 */
export function offerTriggerListenerRetry(install: () => Promise<void>): () => void {
  installListenerAgain = install
  return () => {
    if (installListenerAgain === install) installListenerAgain = null
  }
}

/** Subscribe again if the last install failed; the failure stays on record otherwise. */
export async function retryTriggerListener(): Promise<void> {
  const install = installListenerAgain
  if (!install) return
  // Taken first: concurrent registrations must not subscribe twice.
  installListenerAgain = null
  try {
    await install()
  } catch {
    installListenerAgain ??= install
  }
}

export function recordMirrorPersistFailure(
  runId: string,
  workflowId: string,
  error: unknown
): boolean {
  const firstFailure = !reportedMirrorRuns.has(runId)
  reportedMirrorRuns.add(runId)
  // A host whose mirror stays down fails every run; keep the newest ids only.
  // An evicted run reports once more, which beats unbounded growth.
  while (reportedMirrorRuns.size > REPORTED_MIRROR_RUNS_CAP) {
    const oldest = reportedMirrorRuns.values().next().value
    if (oldest === undefined) break
    reportedMirrorRuns.delete(oldest)
  }
  lastMirrorPersistFailure = {
    runId,
    workflowId,
    error: error instanceof Error ? error.message : String(error),
    recordedAt: Date.now(),
  }
  notify()
  return firstFailure
}

export function getWorkflowTriggerHealth() {
  return {
    registrations: [...registrations.values()],
    listener,
    lastMirrorPersistFailure,
  }
}

export function subscribeWorkflowTriggerHealth(observer: () => void): () => void {
  listeners.add(observer)
  return () => {
    listeners.delete(observer)
  }
}

export function resetWorkflowTriggerHealthForTest(): void {
  reportedMirrorRuns.clear()
  registrations.clear()
  fileWatches.clear()
  lastMirrorPersistFailure = null
  listener = null
  installListenerAgain = null
  listeners.clear()
}
