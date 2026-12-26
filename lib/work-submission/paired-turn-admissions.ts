/**
 * The turns of paired devices that this Host is still admitting.
 *
 * Admission runs the setup of the project's environment, which can take
 * minutes. Until it ends no runtime knows the turn, so an interrupt sent there
 * would miss it and the turn would start after the person stopped it. Kept
 * apart from the adapter so that `interruptSession` can reach it synchronously.
 */

interface PairedTurnAdmissionEntry {
  sessionId: string
  controller: AbortController
}

const admissions = new Map<string, PairedTurnAdmissionEntry>()

/** Track one admission. `end` must run however it finishes. */
export function beginPairedTurnAdmission(
  runId: string,
  sessionId: string
): { signal: AbortSignal; end: () => void } {
  const entry: PairedTurnAdmissionEntry = { sessionId, controller: new AbortController() }
  admissions.set(runId, entry)
  return {
    signal: entry.controller.signal,
    end: () => {
      if (admissions.get(runId) === entry) admissions.delete(runId)
    },
  }
}

/** Stop one admission, or all of a conversation. False when none was running. */
export function stopPairedTurnAdmissions(
  target: { runId: string } | { sessionId: string }
): boolean {
  let stopped = false
  for (const [runId, entry] of admissions) {
    const wanted = "runId" in target ? runId === target.runId : entry.sessionId === target.sessionId
    if (!wanted) continue
    entry.controller.abort()
    stopped = true
  }
  return stopped
}
