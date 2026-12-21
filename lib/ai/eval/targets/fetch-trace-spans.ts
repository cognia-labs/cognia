import Dexie from "dexie"
import { queryByTrace } from "@/lib/db/agent-traces"
import type { EvalPersistenceScope } from "@/lib/db/eval-lab"
import type { AgentTraceSpan } from "@cognia/agent-trace"
import { waitForEvalTracePersistence } from "./trace-persistence"

/** Flush trace persistence and load spans for `traceId` within the active eval scope. */
export async function fetchEvalSpansByTrace(
  traceId: string,
  scope?: EvalPersistenceScope
): Promise<AgentTraceSpan[]> {
  scope?.assertActive()
  await waitForEvalTracePersistence()
  scope?.assertActive()
  const spans = await (scope
    ? scope.db.agentTraces
        .where("[traceId+startTime]")
        .between([traceId, Dexie.minKey], [traceId, Dexie.maxKey])
        .toArray()
    : queryByTrace(traceId))
  scope?.assertActive()
  return spans
}
