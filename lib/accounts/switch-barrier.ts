/**
 * 5-step atomic account switch & lock barrier (ADR-0272 §6 / §8.1 / P9-2).
 *
 * Guarantees consistent teardown across Web, Tauri, and Capacitor shells:
 *   1. Inspect active workloads (desktop streams, live subscriptions, background runs)
 *   2. Serialize concurrent `switchAccount` / `lock` calls through a FIFO mutex
 *   3. Invoke registered teardown hooks (abort streams/requests, clear snapshots & singletons)
 *   4. Execute the database/vault lock or switch transition
 *   5. Increment monotonic `accountEpoch` so late async callbacks are discarded
 */

export interface ActiveWorkloadSummary {
  activeDesktopStreams: number
  activeSubscriptions: number
  approvedBackgroundRuns: number
}

type TeardownHook = () => void | Promise<void>
type WorkloadProbe = () => Partial<ActiveWorkloadSummary>

let accountEpoch = 1
let barrierTail: Promise<void> = Promise.resolve()

const teardownHooks = new Map<string, TeardownHook>()
const workloadProbes = new Map<string, WorkloadProbe>()

/** Current monotonic account epoch; capture before async work and re-check on completion. */
export function getAccountEpoch(): number {
  return accountEpoch
}

/** True iff `capturedEpoch` still matches the active account identity epoch. */
export function isCurrentAccountEpoch(capturedEpoch: number): boolean {
  return capturedEpoch === accountEpoch
}

/** Advance the account epoch so any in-flight callback from the previous account is discarded. */
export function bumpAccountEpoch(): number {
  accountEpoch += 1
  return accountEpoch
}

/** Register a named teardown hook (e.g. remote-desktop streams, RuntimeSnapshot, singletons). */
export function registerAccountTeardownHook(name: string, hook: TeardownHook): () => void {
  teardownHooks.set(name, hook)
  return () => {
    if (teardownHooks.get(name) === hook) teardownHooks.delete(name)
  }
}

/** Register a probe reporting live streams/subscriptions before switching accounts. */
export function registerActiveWorkloadProbe(name: string, probe: WorkloadProbe): () => void {
  workloadProbes.set(name, probe)
  return () => {
    if (workloadProbes.get(name) === probe) workloadProbes.delete(name)
  }
}

/** Aggregate live workloads across all registered runtime surfaces for pre-switch warning. */
export function inspectActiveWorkloads(): ActiveWorkloadSummary {
  let activeDesktopStreams = 0
  let activeSubscriptions = 0
  let approvedBackgroundRuns = 0
  for (const probe of workloadProbes.values()) {
    try {
      const sample = probe()
      activeDesktopStreams += Math.max(0, sample.activeDesktopStreams ?? 0)
      activeSubscriptions += Math.max(0, sample.activeSubscriptions ?? 0)
      approvedBackgroundRuns += Math.max(0, sample.approvedBackgroundRuns ?? 0)
    } catch {
      // A failing workload probe must never block account lock/switch teardown.
    }
  }
  return { activeDesktopStreams, activeSubscriptions, approvedBackgroundRuns }
}

/** Run every registered teardown hook and return any errors without aborting remaining hooks. */
export async function runRegisteredAccountTeardownHooks(): Promise<Error[]> {
  const errors: Error[] = []
  for (const [name, hook] of [...teardownHooks.entries()]) {
    try {
      await hook()
    } catch (error) {
      errors.push(
        error instanceof Error
          ? error
          : new Error(`Account teardown hook "${name}" failed: ${String(error)}`)
      )
    }
  }
  return errors
}

/**
 * Serialize an account transition (`switchAccount` / `lock`) behind the process-wide
 * FIFO mutex so concurrent switches never interleave DB close, stream disconnect,
 * and vault unlock.
 */
export async function withAccountSwitchLock<T>(operation: () => Promise<T>): Promise<T> {
  const previous = barrierTail
  let release!: () => void
  barrierTail = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

/**
 * Execute the complete 5-step atomic switch barrier around `transition`:
 * bumps epoch before and after transition so late callbacks from the departing
 * account cannot commit state into the arriving account.
 */
export async function executeAtomicAccountBarrier<T>(
  transition: () => Promise<T>,
  options: { runTeardown?: boolean } = {}
): Promise<{ result: T; epoch: number; teardownErrors: Error[] }> {
  return withAccountSwitchLock(async () => {
    bumpAccountEpoch()
    const teardownErrors =
      options.runTeardown === false ? [] : await runRegisteredAccountTeardownHooks()
    try {
      const result = await transition()
      const epoch = bumpAccountEpoch()
      return { result, epoch, teardownErrors }
    } catch (error) {
      bumpAccountEpoch()
      throw error
    }
  })
}

/** Reset barrier registries between unit tests. */
export function __resetAccountSwitchBarrierForTests(): void {
  teardownHooks.clear()
  workloadProbes.clear()
  accountEpoch = 1
}
