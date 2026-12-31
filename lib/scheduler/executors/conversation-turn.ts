/**
 * A scheduled run's hold on the conversation it speaks in.
 *
 * A second prompt makes the agent host restart a session whose turn is still
 * running, which cuts that turn off. So a run waits for whoever is speaking,
 * and keeps the others waiting while its own turn runs. The hold is the one
 * the chat and plugin turns take (`lib/execution/session-turn-lock.ts`).
 */

import { acquireSessionTurnLease, type SessionTurnLease } from "@/lib/execution/session-turn-lock"
import { unlessAborted } from "@/lib/utils/abort"
import { DEFAULT_EXECUTION_CONFIG, type ScheduledTask } from "@/types/scheduler"
import { holdExecutionClock } from "../execution-clock"

/**
 * Wait for the conversation. The wait is not the task running long. Past
 * `limitMs` it rejects: nothing was sent, so the run may be tried again.
 */
export async function takeConversation(
  sessionId: string,
  signal: AbortSignal,
  limitMs?: number
): Promise<SessionTurnLease | null> {
  const releaseClock = holdExecutionClock(signal)
  const lease = acquireSessionTurnLease(sessionId)
  const waited = new AbortController()
  const timer = limitMs
    ? setTimeout(
        () => waited.abort(new Error("The conversation was still busy with another turn")),
        limitMs
      )
    : undefined
  try {
    return await unlessAborted(lease, AbortSignal.any([signal, waited.signal]))
  } catch (error) {
    void lease.then((release) => release?.()).catch(() => undefined)
    throw error
  } finally {
    clearTimeout(timer)
    releaseClock()
  }
}

/**
 * How long a run waits for a conversation others use too: its time limit. The
 * turn it waits for may itself be waiting for this run.
 */
export function conversationWaitMs(task: ScheduledTask): number {
  return task.config?.timeout || DEFAULT_EXECUTION_CONFIG.timeout
}

/** Do `run` with the conversation to itself. */
export async function inConversation<T>(
  task: ScheduledTask,
  sessionId: string,
  signal: AbortSignal,
  run: () => Promise<T>
): Promise<T> {
  const release = await takeConversation(sessionId, signal, conversationWaitMs(task))
  try {
    return await run()
  } finally {
    void release?.()
  }
}
