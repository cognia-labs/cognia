/**
 * The online-evaluation drain as a module runtime on the renderer hosts
 * (ADR-0250 §14 M2). It drains the queue the `eval-online` log transport
 * fills when a production trace finishes, so enqueued work gets scored and
 * settles into a terminal state the retention sweep can prune; without it the
 * queue only grows.
 *
 * The Eval Lab flag gates the scheduler. A Lab without enabled policies still
 * settles work left behind when the last policy was retired.
 */

import { isEvalLabEnabled } from "@/lib/ai/eval/feature-flags"

export async function start(): Promise<() => void> {
  if (!isEvalLabEnabled()) return () => {}
  const { startOnlineEvalScheduler } = await import("@/lib/ai/eval/online/scheduler")
  return startOnlineEvalScheduler()
}
