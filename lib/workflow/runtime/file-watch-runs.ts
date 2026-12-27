/**
 * The runtime's side of `trigger.file.watch`: answer each occurrence the native
 * watch offers, and tell it when the run it waits for has ended.
 *
 * The watch fires nothing while that run is going, so its end is followed for
 * as long as it takes: queued, waiting for a person, or resumed by a later
 * process. The watch names the run it waits for whenever it is registered and
 * every minute, so a follower that was lost is replaced.
 */

import type { TriggerEvent } from "@cognia/plugin-contract/types/workflow/visual"
import { getDb } from "@/lib/db/schema"
import { waitForRunEnd } from "./await-run"
import { isRetryableWorkflowAdmissionError, WorkflowAdmissionError } from "./execution-authority"
import type { WorkflowAdmissionReceipt } from "./placed-trigger"
import { readRunFileWrites } from "./run-file-writes"
import { WorkflowLeaseLostError } from "./run-lease"
import { ackFileWatch, type FileWatchAnswer, type FileWatchStatus } from "./tauri-bridge"

/** An admitted run gets its row a moment later; until then it is not gone. */
const MISSING_RUN_GRACE_MS = 30_000

type Dispatch = (
  event: TriggerEvent,
  opts: { onAdmitted: (receipt: WorkflowAdmissionReceipt) => unknown }
) => Promise<{ kind: "admitted"; receipt: WorkflowAdmissionReceipt } | { kind: "ignored" }>

export interface FileWatchRuns {
  /** Dispatch one offered occurrence. Rejects when the dispatch does. */
  take(event: TriggerEvent, dispatch: Dispatch): Promise<void>
  /** Follow the run a watch says it waits for. */
  onStatus(status: FileWatchStatus): void
  /** Stop following. The runs go on. */
  dispose(): void
}

export interface FileWatchRunsDeps {
  ack: typeof ackFileWatch
  waitForEnd: typeof waitForRunEnd
  readWrites: typeof readRunFileWrites
}

export function createFileWatchRuns(
  deps: FileWatchRunsDeps = {
    ack: ackFileWatch,
    waitForEnd: waitForRunEnd,
    readWrites: readRunFileWrites,
  }
): FileWatchRuns {
  /** Per watch, the occurrence it offered last and what it was told about it. */
  const offers = new Map<string, { occurrenceKey: string; answer?: FileWatchAnswer }>()
  /** Runs being dispatched or followed here. */
  const known = new Set<string>()
  /** Runs without a row, and since when. */
  const missing = new Map<string, number>()
  const letGo = new AbortController()

  async function follow(workflowId: string, triggerId: string, runId: string): Promise<void> {
    if (known.has(runId) || letGo.signal.aborted) return
    known.add(runId)
    try {
      if (await getDb().workflowRuns.get(runId)) {
        missing.delete(runId)
        await deps.waitForEnd(runId, letGo.signal)
      } else {
        const since = missing.get(runId) ?? Date.now()
        missing.set(runId, since)
        if (Date.now() - since < MISSING_RUN_GRACE_MS) return
        missing.delete(runId)
      }
      const writes = await deps.readWrites(runId)
      await deps.ack(workflowId, triggerId, {
        state: "ended",
        runId,
        ...(writes ? { writes } : {}),
      })
    } catch (error) {
      // The watch names the run again in a minute.
      if (!letGo.signal.aborted) {
        console.warn(`file watch: cannot follow run ${runId}`, error)
      }
    } finally {
      known.delete(runId)
    }
  }

  return {
    async take(event, dispatch) {
      const { workflowId, triggerId, occurrenceKey } = event
      if (!triggerId || !occurrenceKey) {
        await dispatch(event, { onAdmitted: () => undefined })
        return
      }
      const watch = JSON.stringify([workflowId, triggerId])
      const earlier = offers.get(watch)
      if (earlier?.occurrenceKey === occurrenceKey) {
        // Offered again because the answer is still being worked out, or lost.
        if (earlier.answer) await deps.ack(workflowId, triggerId, earlier.answer)
        return
      }
      const offer: { occurrenceKey: string; answer?: FileWatchAnswer } = { occurrenceKey }
      offers.set(watch, offer)
      const answer = async (value: FileWatchAnswer) => {
        offer.answer = value
        await deps.ack(workflowId, triggerId, value)
      }
      let runId: string | undefined
      try {
        const outcome = await dispatch(event, {
          onAdmitted: async (receipt) => {
            if (receipt.kind === "run") {
              runId = receipt.runId
              known.add(runId)
            }
            await answer({ state: "admitted", occurrenceKey, ...(runId ? { runId } : {}) })
          },
        })
        if (outcome.kind === "ignored") await answer({ state: "skipped", occurrenceKey })
      } catch (error) {
        if (!offer.answer) {
          if (
            error instanceof WorkflowAdmissionError &&
            !isRetryableWorkflowAdmissionError(error)
          ) {
            await answer({ state: "skipped", occurrenceKey })
          } else if (offers.get(watch) === offer) {
            // Without an answer the watch offers it again.
            offers.delete(watch)
          }
        }
        throw error
      } finally {
        if (runId) {
          known.delete(runId)
          void follow(workflowId, triggerId, runId)
        }
      }
    },

    onStatus({ workflowId, triggerId, runId }) {
      if (runId) void follow(workflowId, triggerId, runId)
    },

    dispose() {
      letGo.abort(new WorkflowLeaseLostError("The file-watch bridge was closed"))
    },
  }
}
