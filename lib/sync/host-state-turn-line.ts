/**
 * One turn at a time per conversation on the owner's rail of a Host (chat
 * composer audit F05).
 *
 * The sidecar does not queue a send that arrives while a turn of the same
 * conversation is in flight: it closes the running session and starts a new
 * one with that send (`restartReason`, "turn still active"), so a paired
 * device's `message.enqueue` sent mid-turn cut the running turn short. The
 * desktop's own chat controller never sends mid-turn (it steers or queues), so
 * only the HostState dispatcher needs the line.
 *
 * A send admitted here starts once nothing runs before it: every send admitted
 * earlier has had its turn end, and the Host's record of the conversation
 * (HostState `activeTurn`) shows no turn running that this line did not start
 * (the desktop's own, or one a previous dispatcher left). It then holds the
 * line until the runtime reports the turn it started has ended, so the next
 * send cannot follow before that turn's start is even on record.
 *
 * In memory only: a Host restart drops what waits here, and the restart
 * recovery ends the messages still queued in HostState.
 */

export interface OwnerTurnLineDeps {
  /** A turn of the conversation runs now, by the Host's own record. */
  turnRunning: () => Promise<boolean>
  /**
   * Call `onEnd` at each end of a turn of `sessionId` the runtime reports (a
   * turn that ended, one refused, the runtime gone). Resolves once listening,
   * with the way to stop.
   */
  watchTurnEnds: (sessionId: string, onEnd: () => void) => Promise<() => void>
  /** How often to look again while a turn this line did not start runs. */
  pollMs?: number
  /** Upper bound on waiting for an external turn to finish before failing cleanly (default 10 min). */
  maxWaitMs?: number
  /** Ends the send while it waits, whatever it waits for. */
  signal?: AbortSignal
  /** Told when the send starts and stops waiting behind another turn. */
  setWaiting?: (waiting: boolean) => void
}

export interface OwnerTurnAdmission {
  /** Something runs before this send: it waits, and its client should be told. */
  queued: boolean
  /** Settles when the send was handed to the runtime, or rejects when it was not. */
  started: Promise<void>
}

const DEFAULT_POLL_MS = 500
const DEFAULT_MAX_WAIT_MS = 10 * 60 * 1000

/** Per conversation, the end of the last send admitted. */
const lines = new Map<string, Promise<void>>()

/**
 * Admit one send. With nothing before it, `start` runs now; otherwise once
 * everything before it has ended, in the order sends were admitted. `start`
 * is told whether the send waited, as `queued` reported.
 *
 * `prepare` is work the turn needs first and that can take minutes (the setup
 * of a project environment). A send with one always waits, so its caller does
 * not. It runs once nothing runs before the send, and the send is not handed
 * over when it rejects.
 */
export async function admitOwnerTurn(
  sessionId: string,
  start: (waited: boolean) => Promise<void>,
  deps: OwnerTurnLineDeps,
  prepare?: () => Promise<void>
): Promise<OwnerTurnAdmission> {
  const ahead = lines.get(sessionId)
  let release!: () => void
  const ended = new Promise<void>((resolve) => {
    release = resolve
  })
  lines.set(sessionId, ended)
  void ended.then(() => {
    if (lines.get(sessionId) === ended) lines.delete(sessionId)
  })
  let queued = ahead !== undefined || prepare !== undefined
  if (!queued) {
    try {
      queued = await deps.turnRunning()
    } catch (error) {
      release()
      throw error
    }
  }
  const started = (async () => {
    if (ahead) {
      deps.setWaiting?.(true)
      await orAborted(ahead, deps.signal)
    }
    await untilNoTurnRuns(deps)
    if (prepare) {
      await prepare()
      // A turn typed on the Host may have started meanwhile.
      await untilNoTurnRuns(deps)
    }
    // Listening before the send, so a turn that ends at once still frees the line.
    let finished = false
    let stop: (() => void) | null = null
    const end = () => {
      if (finished) return
      finished = true
      stop?.()
      release()
    }
    stop = await deps.watchTurnEnds(sessionId, end)
    if (finished) stop()
    try {
      await start(queued)
    } catch (error) {
      // Never handed to the runtime, so no end will come for it.
      end()
      throw error
    }
  })()
  // Behind the sends still ahead of it, so the next one does not pass them.
  started.catch(() => (ahead ? ahead.then(release) : release()))
  return { queued, started }
}

async function untilNoTurnRuns(deps: OwnerTurnLineDeps): Promise<void> {
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS
  const maxWaitMs = deps.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
  const deadline = Date.now() + maxWaitMs
  while (await deps.turnRunning()) {
    deps.setWaiting?.(true)
    if (Date.now() >= deadline) {
      throw new Error(`Owner turn line timed out waiting for running turn after ${maxWaitMs}ms`)
    }
    const waitMs = Math.min(pollMs, Math.max(1, deadline - Date.now()))
    await orAborted(new Promise<void>((resolve) => setTimeout(resolve, waitMs)), deps.signal)
  }
  deps.setWaiting?.(false)
  deps.signal?.throwIfAborted()
}

/** `waiting`, or the abort's reason as soon as there is one. */
async function orAborted(waiting: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return waiting
  signal.throwIfAborted()
  let stop!: () => void
  const aborted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener("abort", stop, { once: true })
  })
  try {
    await Promise.race([waiting, aborted])
  } finally {
    signal.removeEventListener("abort", stop)
  }
}

/** Test seam: forget every line. */
export function __resetOwnerTurnLinesForTesting(): void {
  lines.clear()
}
