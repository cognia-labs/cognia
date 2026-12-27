/**
 * How long a `flow.join` that waits for all its branches keeps waiting.
 *
 * The clock starts when the first branch arrives. A join that proceeds on the
 * first arrival ("any", "race") therefore never waits on it. The scheduler and
 * each loop iteration keep one of these; a resumed run starts the clock again.
 */

import { setDeadlineTimer } from "@/lib/utils/long-timer"
import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

/** The join gave up on branches that had not arrived. */
export class JoinTimeoutError extends Error {
  readonly code = "join_timeout" as const
  readonly retryable = false

  constructor(joinId: string, timeoutMs: number, missing: readonly string[]) {
    super(`Join ${joinId} waited ${timeoutMs}ms and gave up on: ${missing.join(", ")}`)
    this.name = "JoinTimeoutError"
  }
}

/** The join's own time limit; 0 = wait as long as the run may. */
export function joinTimeoutMs(node: WorkflowNode | undefined): number {
  if (node?.type !== "flow.join") return 0
  const { timeoutMs } = node.data.params as { timeoutMs?: unknown }
  return typeof timeoutMs === "number" && timeoutMs > 0 ? timeoutMs : 0
}

export interface JoinWaits {
  /** Start the join's clock. Later calls for the same join change nothing. */
  start(joinId: string, timeoutMs: number): void
  /** Whether the join's time is up. */
  expired(joinId: string): boolean
  /** Settles when the next running clock ends; a scheduler races it. */
  nextExpiry(): Promise<void>
  /** Stop every clock. */
  dispose(): void
}

export function createJoinWaits(): JoinWaits {
  const cancels = new Map<string, () => void>()
  const over = new Set<string>()
  let wake: () => void = () => {}
  let next = new Promise<void>((resolve) => (wake = resolve))

  return {
    start(joinId, timeoutMs) {
      if (cancels.has(joinId)) return
      cancels.set(
        joinId,
        setDeadlineTimer(Date.now() + timeoutMs, () => {
          over.add(joinId)
          wake()
          next = new Promise<void>((resolve) => (wake = resolve))
        })
      )
    },
    expired: (joinId) => over.has(joinId),
    nextExpiry: () => next,
    dispose() {
      for (const cancel of cancels.values()) cancel()
    },
  }
}
