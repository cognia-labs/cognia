/**
 * Waiting for a session to get ready, for as long as the turn still wants it.
 *
 * Getting ready takes seconds: the plugin runtime, the sidecar or the external
 * agent, attachments, twin context. A cancelled turn, or one past its deadline,
 * must not sit through that. It stops waiting here, and the owner of what was
 * started (`close()`) ends the start itself.
 */
import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import { unlessAborted } from "@/lib/utils/abort"

/** Run one step of the start. Nothing is begun for a turn that already stopped. */
export async function beforeTurnStops<T>(
  signal: AbortSignal | undefined,
  step: () => Promise<T>
): Promise<T> {
  const stopped = () =>
    new RunAndCaptureError("The turn was stopped before the agent started", "aborted")
  if (signal?.aborted) throw stopped()
  return unlessAborted(step(), signal, stopped)
}
