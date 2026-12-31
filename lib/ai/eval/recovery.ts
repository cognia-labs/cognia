import type { EvalExperimentState } from "@cognia/eval-core"
import { recoverInterruptedEvalWork, type EvalPersistenceScope } from "@/lib/db/eval-lab"
import { hasBrowserWindow, hostLockManager } from "@/lib/locks/ownership-claims"
import { acquireExclusiveWebLock } from "@/lib/runtime/exclusive-web-lock"

interface RecoveryCandidate {
  id: string
  state: EvalExperimentState
  updatedAt: number
}

export interface EvalStartupRecoveryDependencies {
  listCandidates(): Promise<RecoveryCandidate[]>
  recover(experimentId: string): ReturnType<typeof recoverInterruptedEvalWork>
}

/** The lock whoever runs evaluations on `databaseName` holds. */
export function evalExecutionLockName(databaseName: string): string {
  return `cognia:eval:${databaseName}`
}

/**
 * Reconcile renderer termination without silently repeating ambiguous spend.
 * Only tasks carrying a provider-verified idempotency key return to `queued`;
 * every other in-flight request becomes an explicit interrupted review item.
 *
 * Only for a caller that holds {@link evalExecutionLockName}: a running task
 * looks the same whether its window died or is still working on it.
 */
export async function recoverEvalQueueOnStartup(
  dependencies: EvalStartupRecoveryDependencies
): Promise<Array<{ experimentId: string; state: EvalExperimentState }>> {
  const candidates = (await dependencies.listCandidates()).sort(
    (left, right) => right.updatedAt - left.updatedAt
  )
  const recovered: Array<{ experimentId: string; state: EvalExperimentState }> = []
  for (const candidate of candidates) {
    if (candidate.state !== "running") {
      recovered.push({ experimentId: candidate.id, state: candidate.state })
      continue
    }
    const result = await dependencies.recover(candidate.id)
    recovered.push({
      experimentId: candidate.id,
      state: result.interruptedTaskIds.length > 0 ? "interrupted" : "queued",
    })
  }
  return recovered
}

/**
 * Recover what a dead window or process left running, for a caller that does
 * not run evaluations itself. Does nothing while somebody may still be running
 * one. Returns whether it owned the queue.
 */
export async function recoverUnownedEvalQueue(scope: EvalPersistenceScope): Promise<boolean> {
  const { db } = scope
  const lock = new AbortController()
  try {
    if (hostLockManager()) {
      const owned = await acquireExclusiveWebLock(evalExecutionLockName(db.name), lock.signal, {
        required: true,
        ifAvailable: true,
      })
      if (!owned) return false
    } else if (hasBrowserWindow()) {
      // Another window may be running one, and nothing here can tell.
      return false
    }
    // Without a window or a lock manager this is the headless Host, whose
    // process owns its database alone and cannot run an evaluation (that needs
    // the lock), so whatever is marked running outlived its process.
    scope.assertActive()
    await recoverEvalQueueOnStartup({
      listCandidates: () => db.evalExperiments.where("state").equals("running").toArray(),
      recover: (id) => recoverInterruptedEvalWork(id, scope),
    })
    return true
  } finally {
    lock.abort()
  }
}
