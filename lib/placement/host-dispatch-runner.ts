import {
  claimHostDispatch,
  completeHostDispatch,
  failHostDispatchFenced,
  listDueHostDispatch,
  markHostDispatchAwaitingResult,
  recoverStrandedHostDispatch,
  terminateHostDispatch,
  type HostDispatchLeaseFence,
} from "@/lib/db/host-dispatch-queue"
import {
  deliverHostDispatch,
  HostDispatchDeliveryError,
  type HostDispatchDeliveryOutcome,
} from "./host-dispatch-delivery"
import { recordHostDispatchFailure, type HostDispatchFailure } from "./dispatch-failure-audit"
import type { HostDispatchJobRow } from "@/types/placement/host-dispatch"

/**
 * How many due rows one look at the queue hands out. Short, so that a row which
 * falls due meanwhile, or an older one that is retried, waits for the rest of a
 * batch and not for a whole backlog.
 */
const DUE_BATCH_SIZE = 32

export interface HostDispatchRunnerOptions {
  accountId: string
  /** Restrict this runner to one enqueue when a caller only wants an eager kick. */
  jobId?: string
  now?: () => number
  leaseOwner?: string
  deliver?: (job: HostDispatchJobRow) => Promise<HostDispatchDeliveryOutcome>
  /**
   * Surface a terminal dispatch. Injected only so tests can assert on it —
   * the default is the real notification-center + run-event audit.
   */
  auditFailure?: (job: HostDispatchJobRow, failure: HostDispatchFailure) => Promise<void>
}

export interface HostDispatchRunner {
  kick(): Promise<void>
  stop(): Promise<void>
  isDraining(): boolean
}

/** Durable, single-claim runner shared by all Host→target delivery domains. */
export function createHostDispatchRunner(options: HostDispatchRunnerOptions): HostDispatchRunner {
  const now = options.now ?? Date.now
  const leaseOwner = options.leaseOwner ?? crypto.randomUUID()
  const deliver = options.deliver ?? deliverHostDispatch
  const auditFailure = options.auditFailure ?? recordHostDispatchFailure
  // A terminal outcome has to reach a human, but the audit is never on the
  // critical path: a failed notification must not strand the drain loop.
  const audit = async (job: HostDispatchJobRow, failure: HostDispatchFailure): Promise<void> => {
    try {
      await auditFailure(job, failure)
    } catch {
      // Best-effort by contract (see dispatch-failure-audit).
    }
  }
  let active: Promise<void> | null = null
  let dirty = false
  let stopped = false

  const kick = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (active) {
      dirty = true
      return active
    }
    let run: Promise<void> | null = null
    run = (async () => {
      try {
        do {
          dirty = false
          await recoverStrandedHostDispatch(options.accountId, now(), options.jobId)
          let queued: string[] = []
          while (!stopped) {
            const due = queued.shift()
            if (due === undefined) {
              queued = await listDueHostDispatch(options.accountId, now(), {
                limit: DUE_BATCH_SIZE,
                jobId: options.jobId,
              })
              if (queued.length === 0) break
              continue
            }
            // Claimed only when its turn comes: a lease taken for a whole batch
            // would run out while the rows before it are still being delivered.
            const job = await claimHostDispatch(due, options.accountId, now(), leaseOwner)
            if (!job) continue
            const lease: HostDispatchLeaseFence | undefined =
              job.leaseOwner !== undefined && job.leaseEpoch !== undefined
                ? { leaseOwner: job.leaseOwner, leaseEpoch: job.leaseEpoch }
                : undefined
            if (now() >= job.expiresAt) {
              const at = now()
              const applied = await terminateHostDispatch(
                job.id,
                "host dispatch deadline expired",
                "timeout",
                at,
                lease
              )
              if (applied) {
                await audit(job, {
                  kind: "failed",
                  code: "timeout",
                  error: "host dispatch deadline expired",
                  at,
                })
              }
              continue
            }
            try {
              const outcome = await deliver(job)
              if (outcome === "awaiting-result") {
                await markHostDispatchAwaitingResult(job.id, now(), lease)
              } else {
                await completeHostDispatch(job.id, now(), lease)
              }
            } catch (error) {
              const at = now()
              if (error instanceof HostDispatchDeliveryError && !error.retryable) {
                const applied = await terminateHostDispatch(
                  job.id,
                  error.message,
                  error.code,
                  at,
                  lease
                )
                if (applied) {
                  await audit(job, { kind: "failed", code: error.code, error: error.message, at })
                }
              } else {
                const message = error instanceof Error ? error.message : String(error)
                const { applied, status } = await failHostDispatchFenced(job.id, message, at, lease)
                // Only the attempt that exhausts the budget is terminal; the
                // retries before it are noise a human must not be paged for.
                if (applied && status === "deadletter") {
                  const code =
                    error instanceof HostDispatchDeliveryError ? error.code : "delivery_failed"
                  await audit(
                    { ...job, attempts: job.attempts + 1 },
                    { kind: "deadletter", code, error: message, at }
                  )
                }
              }
            }
          }
        } while (!stopped && dirty)
      } finally {
        if (active === run) active = null
      }
    })()
    active = run
    return run
  }

  return {
    kick,
    async stop() {
      stopped = true
      dirty = false
      await active?.catch(() => undefined)
    },
    isDraining: () => active !== null,
  }
}
