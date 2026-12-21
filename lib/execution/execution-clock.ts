/**
 * Shared pausable execution clock for unattended runs (ADR-0224).
 *
 * Scheduled tasks and Bot runs both enforce an execution-time budget that must
 * not charge the time a human takes to answer a parked approval request
 * (`lib/ai/agent/execution/permissions/unattended-park.ts`).
 *
 * A clock can be addressed either by the run's `AbortSignal` (preserving the
 * scheduler's `(task, execution, signal)` signature) or by `runId` /
 * `parentRunId` (so derived signals like `AbortSignal.any` or plugin handlers
 * that omit `ctx.signal` still pause the enclosing clock). Holds nest via a
 * reference count, active execution time excludes held intervals, and an
 * optional `maxHoldMs` ceiling bounds cumulative approval-wait duration across
 * multiple tool requests within a single run segment.
 */

export interface ExecutionClock {
  /** Stop the clock until the returned release is called. */
  hold(): () => void
  /** Stop the clock for good (the execution is over). */
  clear(): void
}

export interface ManagedExecutionClock extends ExecutionClock {
  /** Unheld execution time accumulated so far (ms). */
  elapsedActiveMs(): number
  /** Held wait time accumulated so far (ms). */
  elapsedHoldMs(): number
  /** Remaining execution-time budget (ms), or undefined when unbounded. */
  remainingExecutionMs(): number | undefined
  /** Remaining cumulative hold budget (ms), or undefined when unbounded. */
  remainingHoldMs(): number | undefined
}

export interface StartManagedExecutionClockInput {
  controller: AbortController
  /** Optional owning run id so nested/derived-signal waits can find this clock. */
  runId?: string
  /** Execution-time budget in ms. Non-positive, non-finite, or omitted means unbounded. */
  timeoutMs?: number
  /** Cumulative hold-time ceiling in ms. Non-positive, non-finite, or omitted means unbounded. */
  maxHoldMs?: number
  /** Abort reason when the execution-time budget expires. */
  reason?: string
  /** Abort reason when the cumulative hold-time ceiling expires. */
  holdReason?: string
  /** Invoked immediately before aborting when execution time is exhausted. */
  onTimeout?: () => void
  /** Invoked immediately before aborting when cumulative hold time is exhausted. */
  onHoldBudgetExhausted?: () => void
  now?: () => number
}

export interface ExecutionClockHold {
  release: () => void
  /** Remaining cumulative hold budget at the moment the hold was acquired, when bounded. */
  remainingHoldMs?: number
}

const clocksBySignal = new WeakMap<AbortSignal, ManagedExecutionClock>()
const clocksByRunId = new Map<string, ManagedExecutionClock>()
const signalsByRunId = new Map<string, AbortSignal>()

/**
 * Start a managed execution clock tied to `controller` (and optionally `runId`).
 */
export function startManagedExecutionClock(
  input: StartManagedExecutionClockInput
): ManagedExecutionClock {
  const {
    controller,
    runId,
    timeoutMs,
    maxHoldMs,
    reason = "execution-timeout",
    holdReason = "approval-wait-timeout",
    onTimeout,
    onHoldBudgetExhausted,
    now = () => Date.now(),
  } = input

  const executionEnabled =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
  const holdEnabled = typeof maxHoldMs === "number" && Number.isFinite(maxHoldMs) && maxHoldMs > 0

  let activeAccruedMs = 0
  let holdAccruedMs = 0
  let activeStartedAt: number | null = controller.signal.aborted ? null : now()
  let holdStartedAt: number | null = null
  let executionTimer: ReturnType<typeof setTimeout> | null = null
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  let holds = 0
  let cleared = false

  const currentActiveMs = (): number => {
    const running = activeStartedAt === null ? 0 : Math.max(0, now() - activeStartedAt)
    return activeAccruedMs + running
  }

  const currentHoldMs = (): number => {
    const waiting = holdStartedAt === null ? 0 : Math.max(0, now() - holdStartedAt)
    return holdAccruedMs + waiting
  }

  const remainingExec = (): number | undefined =>
    executionEnabled ? Math.max(0, timeoutMs - currentActiveMs()) : undefined

  const remainingHold = (): number | undefined =>
    holdEnabled ? Math.max(0, maxHoldMs - currentHoldMs()) : undefined

  const clearTimers = () => {
    if (executionTimer) {
      clearTimeout(executionTimer)
      executionTimer = null
    }
    if (holdTimer) {
      clearTimeout(holdTimer)
      holdTimer = null
    }
  }

  const freezeAccounting = () => {
    if (activeStartedAt !== null) {
      activeAccruedMs += Math.max(0, now() - activeStartedAt)
      activeStartedAt = null
    }
    if (holdStartedAt !== null) {
      holdAccruedMs += Math.max(0, now() - holdStartedAt)
      holdStartedAt = null
    }
    clearTimers()
  }

  const fireExecutionTimeout = () => {
    executionTimer = null
    if (cleared || controller.signal.aborted) return
    freezeAccounting()
    onTimeout?.()
    if (!controller.signal.aborted) controller.abort(reason)
  }

  const fireHoldBudgetExhausted = () => {
    holdTimer = null
    if (cleared || controller.signal.aborted) return
    freezeAccounting()
    onHoldBudgetExhausted?.()
    if (!controller.signal.aborted) controller.abort(holdReason)
  }

  const armExecution = () => {
    if (cleared || controller.signal.aborted) return
    if (activeStartedAt === null) activeStartedAt = now()
    if (!executionEnabled || executionTimer) return
    const left = remainingExec()!
    if (left <= 0) {
      fireExecutionTimeout()
      return
    }
    executionTimer = setTimeout(fireExecutionTimeout, left)
  }

  const armHold = () => {
    if (cleared || controller.signal.aborted) return
    if (holdStartedAt === null) holdStartedAt = now()
    if (!holdEnabled || holdTimer) return
    const left = remainingHold()!
    if (left <= 0) {
      fireHoldBudgetExhausted()
      return
    }
    holdTimer = setTimeout(fireHoldBudgetExhausted, left)
  }

  const pauseExecution = () => {
    if (executionTimer) {
      clearTimeout(executionTimer)
      executionTimer = null
    }
    if (activeStartedAt !== null) {
      activeAccruedMs += Math.max(0, now() - activeStartedAt)
      activeStartedAt = null
    }
  }

  const pauseHold = () => {
    if (holdTimer) {
      clearTimeout(holdTimer)
      holdTimer = null
    }
    if (holdStartedAt !== null) {
      holdAccruedMs += Math.max(0, now() - holdStartedAt)
      holdStartedAt = null
    }
  }

  const onAbort = () => {
    freezeAccounting()
  }
  controller.signal.addEventListener("abort", onAbort, { once: true })

  const clock: ManagedExecutionClock = {
    hold() {
      if (cleared || controller.signal.aborted) return () => undefined
      holds += 1
      if (holds === 1) {
        pauseExecution()
        armHold()
      }
      let released = false
      return () => {
        if (released) return
        released = true
        if (holds === 0) return
        holds -= 1
        if (holds === 0 && !cleared && !controller.signal.aborted) {
          pauseHold()
          armExecution()
        }
      }
    },
    clear() {
      if (cleared) return
      cleared = true
      controller.signal.removeEventListener("abort", onAbort)
      freezeAccounting()
      clocksBySignal.delete(controller.signal)
      if (runId && clocksByRunId.get(runId) === clock) {
        clocksByRunId.delete(runId)
        signalsByRunId.delete(runId)
      }
    },
    elapsedActiveMs: currentActiveMs,
    elapsedHoldMs: currentHoldMs,
    remainingExecutionMs: remainingExec,
    remainingHoldMs: remainingHold,
  }

  clocksBySignal.set(controller.signal, clock)
  if (runId) {
    clocksByRunId.set(runId, clock)
    signalsByRunId.set(runId, controller.signal)
  }
  armExecution()
  return clock
}

/** Return the live AbortSignal for an active managed execution clock by `runId`. */
export function getExecutionClockSignal(runId: string): AbortSignal | undefined {
  return signalsByRunId.get(runId)
}

/**
 * Abort `controller` with `reason` once `timeoutMs` of unheld time has passed.
 * A non-positive or non-finite timeout never fires.
 */
export function startExecutionClock(
  controller: AbortController,
  timeoutMs: number,
  reason: string = "execution-timeout",
  now: () => number = () => Date.now()
): ExecutionClock {
  return startManagedExecutionClock({ controller, timeoutMs, reason, now })
}

function findExecutionClock(target: {
  signal?: AbortSignal
  runId?: string
  parentRunId?: string
}): ManagedExecutionClock | undefined {
  if (target.signal) {
    const bySignal = clocksBySignal.get(target.signal)
    if (bySignal) return bySignal
  }
  if (target.runId) {
    const byRun = clocksByRunId.get(target.runId)
    if (byRun) return byRun
  }
  if (target.parentRunId) {
    const byParent = clocksByRunId.get(target.parentRunId)
    if (byParent) return byParent
  }
  return undefined
}

/**
 * Stop the execution clock behind `signal` until the returned release is
 * called. A signal with no clock (a test, a caller outside the scheduler)
 * gets a release that does nothing.
 */
export function holdExecutionClock(signal: AbortSignal | undefined): () => void {
  const clock = signal ? clocksBySignal.get(signal) : undefined
  return clock ? clock.hold() : () => undefined
}

/**
 * Stop the execution clock behind `signal`, `runId`, or `parentRunId` until
 * `release()` is called, and report any remaining cumulative hold budget.
 */
export function holdExecutionClockFor(target: {
  signal?: AbortSignal
  runId?: string
  parentRunId?: string
}): ExecutionClockHold {
  const clock = findExecutionClock(target)
  if (!clock) return { release: () => undefined }
  const remainingHoldMs = clock.remainingHoldMs()
  const release = clock.hold()
  return {
    release,
    ...(remainingHoldMs !== undefined ? { remainingHoldMs } : {}),
  }
}
