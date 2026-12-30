/**
 * The end of a turn, as memory sees it: queue what there is to learn, then
 * start on it. Fire-and-forget at the call site and never throws, because
 * memory must never break a send.
 */

import { useSettingsStore } from "@/stores/settings"
import {
  enqueueTurnMemory,
  type EnqueueTurnMemoryInput,
} from "@/lib/memory/lifecycle/enqueue-turn-memory"
import { drainMemoryJobsAfterTurn } from "@/lib/memory/lifecycle/job-worker"

export async function runTurnMemory(
  sessionId: string,
  turn: Omit<EnqueueTurnMemoryInput, "sessionId" | "settings"> = {}
): Promise<void> {
  try {
    const settings = useSettingsStore.getState().settings
    const result = await enqueueTurnMemory({
      sessionId,
      ...turn,
      ...(settings ? { settings } : {}),
    })
    // One job, right now, so a user does not wait up to the worker interval to
    // see what the turn learned. The backlog stays the interval worker's.
    if (result.enqueued) await drainMemoryJobsAfterTurn()
  } catch (err) {
    console.warn("runTurnMemory failed", err)
  }
}
