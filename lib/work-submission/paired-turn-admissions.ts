/**
 * The turns of paired devices that this Host has taken but not yet handed to a
 * runtime: one being admitted, or one taken from the HostState queue.
 *
 * Either may first set up the project's environment, which can take minutes.
 * Until the handover no runtime knows the turn, so an interrupt sent there would
 * miss it and the turn would start after the person stopped it. The signal here
 * ends it instead, and lives until the handover: before it a stopped turn is
 * never sent, after it the runtime answers the stop. Kept apart from the adapter
 * so that `interruptSession` can reach it synchronously.
 */

/** The error code of a turn that was stopped before it started. */
export const TURN_STOPPED = "turn_stopped"

interface PairedTurnAdmissionEntry {
  sessionId: string
  controller: AbortController
  waiting: boolean
}

export interface PairedTurnTracking {
  /** Aborted with an error whose `code` says why the turn must not start. */
  signal: AbortSignal
  /** End the turn for a reason of the Host's own (a lost lease). */
  abort: (reason: Error) => void
  /** Whether the turn waits behind another one of its conversation. */
  setWaiting: (waiting: boolean) => void
  /** The turn was handed over, or will not be. Runs however it finishes. */
  end: () => void
}

const admissions = new Map<string, PairedTurnAdmissionEntry>()

/** Track one turn until it is handed to a runtime. */
export function beginPairedTurnAdmission(runId: string, sessionId: string): PairedTurnTracking {
  const entry: PairedTurnAdmissionEntry = {
    sessionId,
    controller: new AbortController(),
    waiting: false,
  }
  admissions.set(runId, entry)
  return {
    signal: entry.controller.signal,
    abort: (reason) => entry.controller.abort(reason),
    setWaiting: (waiting) => {
      entry.waiting = waiting
    },
    end: () => {
      if (admissions.get(runId) === entry) admissions.delete(runId)
    },
  }
}

/**
 * Stop one turn, or the one a conversation is about to start. A message that
 * waits behind a running turn is left alone by the latter: that Stop is for the
 * running turn, and the message keeps its place. False when none was stopped.
 */
export function stopPairedTurnAdmissions(
  target: { runId: string } | { sessionId: string }
): boolean {
  let stopped = false
  for (const [runId, entry] of admissions) {
    const wanted =
      "runId" in target
        ? runId === target.runId
        : entry.sessionId === target.sessionId && !entry.waiting
    if (!wanted) continue
    entry.controller.abort(Object.assign(new Error(TURN_STOPPED), { code: TURN_STOPPED }))
    stopped = true
  }
  return stopped
}
