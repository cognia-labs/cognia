/**
 * What one turn left running on this machine (ADR-0255 §3).
 *
 * An agent that ends its turn has not proved that the turn is over: a command
 * it put in the background goes on writing. The difference between the agent's
 * processes before the prompt and after the answer is what the turn left.
 *
 * A helper the agent starts late, such as a tool server, looks the same and
 * holds the proof back until it ends. That costs an Undo; the other way round
 * would undo files that are still being written.
 */

import { listAgentProcesses } from "../agent-transport"

/** Waits between two looks. What ends with the turn is gone after the first few. */
const RECHECK_MS = [100, 250, 500, 1_000, 5_000, 15_000, 60_000]

export interface TurnProcesses {
  /**
   * `true` once nothing the turn started still runs, however long that takes.
   * `false` when this Host can no longer tell.
   */
  ended(): Promise<boolean>
}

/** Call before the prompt is sent. `undefined` when this Host cannot tell. */
export async function trackTurnProcesses(
  agentId: string,
  workspace?: string
): Promise<TurnProcesses | undefined> {
  const before = await listAgentProcesses({ agentId, workspace })
  if (!before) return undefined
  return {
    async ended() {
      let left: string[] = []
      for (let look = 0; ; look += 1) {
        const now = await listAgentProcesses({ agentId, workspace, known: left })
        if (!now) return false
        left = [...now].filter((id) => !before.has(id))
        if (left.length === 0) return true
        await pause(RECHECK_MS[Math.min(look, RECHECK_MS.length - 1)]!)
      }
    },
  }
}

/** Does not keep a process alive that has nothing else to do. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer: unknown = setTimeout(resolve, ms)
    ;(timer as { unref?: () => void }).unref?.()
  })
}
