/**
 * The span predicates every trace view shares.
 *
 * The dashboard KPIs, the Explore trace list, the breakdown panels and the
 * `lib/db/agent-traces.ts` summaries each used to carry a private copy of
 * "is this an error" and "is this a tool call", and the copies had drifted: the
 * same three tool spans (one still running, one reaped, one ended with only
 * `status: "error"`) counted as 1 call / 1 failure on the KPI strip, 3 / 0 in
 * the DB summary and 0 errors in Explore (audit A11). One definition, read
 * everywhere, is the only way the views can agree.
 */

import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"

/** A span that ended in failure: an error code, an error message, or an `error` status. */
export function isErrorSpan(span: AgentTraceSpan): boolean {
  return Boolean(span.errorType || span.errorMessage) || span.status === "error"
}

/** Still running, or reaped unfinished: neither is a settled measurement. */
export function isUnsettledSpan(span: AgentTraceSpan): boolean {
  return span.status === "pending" || span.status === "incomplete"
}

/** A tool call that finished, one way or the other. Running or reaped is not a call yet. */
export function isSettledToolCall(span: AgentTraceSpan): boolean {
  return span.operationName === "execute_tool" && !isUnsettledSpan(span)
}

/** `invoke_agent` spans that record orchestration bookkeeping, not a run. */
const NON_TURN_AGENT_ROLES: ReadonlySet<string> = new Set(["squad-review", "squad-recovery"])

/**
 * True for the root span of one AGENT TURN.
 *
 * Every trace has a root, but not every root is a turn. A standalone
 * retrieval, an embedding batch, an MCP call, a workflow run or a model call
 * made outside any agent loop (a title, a summary) are roots of their own
 * traces. The turn rate, turn error rate and turn latency used to take any
 * root, so one successful chat turn beside one failed standalone retrieval
 * read as "2 turns, 50% failed", and online evaluation queued the retrieval as
 * a conversation to score (audit F02).
 *
 * An agent turn is the `invoke_agent` span a rail opens around one run of an
 * agent: the chat send path, the Agent-SDK RPC host, an external agent, a
 * workflow agent-turn node, a child run, a Squad run. Two Squad spans share the
 * operation without being a run of anything — the review gate's wait and a
 * recovery decision recorded after a restart — and are excluded by their
 * `metadata.role`.
 */
export function isAgentTurnRoot(span: AgentTraceSpan): boolean {
  if (span.parentSpanId) return false
  if (span.operationName !== "invoke_agent") return false
  const role = span.metadata?.role
  return typeof role !== "string" || !NON_TURN_AGENT_ROLES.has(role)
}
