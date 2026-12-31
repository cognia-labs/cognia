/**
 * The consumer of background job ends in one window (ADR-0249 §6, §7).
 *
 * Subscribes to the supervisor's `jobs://exited` and `jobs://monitor-fired`
 * (over the companion transport when a Host is paired) and hands every end an
 * agent's conversation is owed to the outbox. Events are lost across a
 * reload, a restart or a dropped connection, so it also reconciles: once at
 * start, and whenever the transport reports missed `jobs` events, it reads
 * every end the supervisor still keeps for a conversation and records them
 * too. Recording is idempotent by job id, so an end seen twice is delivered
 * once.
 *
 * It says in the same two ways which detached jobs are about to be stopped.
 */

import type { BackgroundTaskHost, BackgroundTaskJournalRecord } from "./registry-core"
import type {
  BackgroundJobExpiring,
  BackgroundJobRecord,
  BackgroundSettlementsPage,
} from "@/lib/jobs/background-jobs"
import {
  outboxRecordFromJobExit,
  outboxRecordFromMonitor,
  type BackgroundJobExitShape,
  type BackgroundMonitorSettlementShape,
} from "./job-settlement"

export const JOB_EXITED_EVENT = "jobs://exited"
export const MONITOR_FIRED_EVENT = "jobs://monitor-fired"
export const JOB_EXPIRING_EVENT = "jobs://expiring"

/** How long before the Host stops a detached job its user is told. */
export const JOB_EXPIRY_NOTICE_MS = 60 * 60 * 1000

export interface JobSettlementConsumerDeps {
  host: BackgroundTaskHost
  subscribe: <T>(event: string, handler: (payload: T) => void) => Promise<() => void>
  /** A page of the supervisor's kept ends (`background_job_settlements`). */
  listSettlements: (page: BackgroundSettlementsPage) => Promise<{
    jobs: readonly BackgroundJobExitShape[]
    monitors: readonly BackgroundMonitorSettlementShape[]
  }>
  /** The supervisor's jobs, to find those that are about to be stopped. */
  listJobs: () => Promise<
    ReadonlyArray<Pick<BackgroundJobRecord, "id" | "status" | "command" | "label" | "expiresAtMs">>
  >
  /** Record an owed end and deliver it (idempotent by job id). */
  onSettled: (record: BackgroundTaskJournalRecord) => Promise<void | boolean>
  /** Tell the user that a job is about to be stopped (idempotent by job and time). */
  onExpiring: (job: BackgroundJobExpiring) => Promise<void>
  /** Called with a resolver to run when the transport missed `jobs` events. */
  registerResync?: (domain: string, resolver: () => Promise<void>) => () => void
  now?: () => number
  warn?: (message: string, error: unknown) => void
}

export interface JobSettlementConsumer {
  /** Read what the supervisor keeps and record anything this window missed. */
  reconcile(): Promise<void>
  stop(): void
}

export function startJobSettlementConsumer(deps: JobSettlementConsumerDeps): JobSettlementConsumer {
  const now = deps.now ?? Date.now
  const warn = deps.warn ?? (() => undefined)
  const unsubscribers: Array<() => void> = []
  let stopped = false

  const record = (entry: BackgroundTaskJournalRecord | null) => {
    if (!entry || stopped) return Promise.resolve()
    return deps.onSettled(entry).catch((error) => warn("background job settlement failed", error))
  }

  const subscribe = <T>(event: string, handle: (payload: T) => Promise<unknown>) =>
    deps
      .subscribe<T>(event, (payload) => void handle(payload))
      .then((unsubscribe) => {
        if (stopped) unsubscribe()
        else unsubscribers.push(unsubscribe)
      })
      .catch((error) => warn(`subscribing to ${event} failed`, error))

  const tellExpiring = (job: BackgroundJobExpiring) => {
    if (stopped) return Promise.resolve()
    return deps
      .onExpiring(job)
      .catch((error) => warn("telling that a background job expires failed", error))
  }

  const reconcileEnds = async () => {
    const page: BackgroundSettlementsPage = {}
    while (!stopped) {
      const { jobs, monitors } = await deps.listSettlements({ ...page })
      if (jobs.length + monitors.length === 0) return
      for (const exit of jobs) await record(outboxRecordFromJobExit(exit, deps.host))
      for (const monitor of monitors) await record(outboxRecordFromMonitor(monitor, deps.host))
      const lastJob = jobs.at(-1)
      if (lastJob) page.jobsAfter = { atMs: lastJob.endedAtMs, id: lastJob.jobId }
      const lastMonitor = monitors.at(-1)
      if (lastMonitor)
        page.monitorsAfter = {
          atMs: lastMonitor.settledAtMs ?? lastMonitor.createdAtMs,
          id: lastMonitor.id,
        }
    }
  }

  const reconcileExpiring = async () => {
    for (const { id, status, command, label, expiresAtMs } of await deps.listJobs()) {
      if (status !== "running" || expiresAtMs === undefined) continue
      if (expiresAtMs - now() > JOB_EXPIRY_NOTICE_MS) continue
      await tellExpiring({ jobId: id, command, ...(label ? { label } : {}), expiresAtMs })
    }
  }

  const reconcile = async () => {
    if (stopped) return
    await Promise.all([reconcileEnds(), reconcileExpiring()])
  }

  // Subscribe first, then read what was kept: an end landing between the two
  // is seen by both, and recording it twice changes nothing.
  void Promise.all([
    subscribe<BackgroundJobExitShape>(JOB_EXITED_EVENT, (exit) =>
      record(outboxRecordFromJobExit(exit, deps.host))
    ),
    subscribe<BackgroundMonitorSettlementShape>(MONITOR_FIRED_EVENT, (monitor) =>
      record(outboxRecordFromMonitor(monitor, deps.host))
    ),
    subscribe<BackgroundJobExpiring>(JOB_EXPIRING_EVENT, tellExpiring),
  ]).then(() => reconcile().catch((error) => warn("background job reconciliation failed", error)))

  if (deps.registerResync) {
    try {
      unsubscribers.push(deps.registerResync("jobs", reconcile))
    } catch (error) {
      warn("registering the jobs resync failed", error)
    }
  }

  return {
    reconcile,
    stop() {
      stopped = true
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
    },
  }
}
