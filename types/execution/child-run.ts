/**
 * What every child run reports back to whoever launched it (ADR-0252 §3).
 *
 * `launchChildRun` (`lib/execution/launch-child-run.ts`) settles the child's
 * `executionRuns` row from this outcome and hands it to the caller. The text
 * and the error are for the caller (a model's tool result, a delegation
 * record): like a background task's `resultText`, they never enter the run
 * journal, which is projected to phones and IM cards.
 */

export type ChildRunOutcomeStatus = "completed" | "failed" | "cancelled" | "waiting"

export interface ChildRunWaitingState {
  reason: "input-required" | "auth-required"
  taskId?: string
  contextId?: string
  message?: string
  /** External agent config id on this host that owns the paused remote task (O1). */
  agentId?: string
  /** Adapter session id for resuming or cancelling the paused remote task (O1). */
  externalSessionId?: string
}

/**
 * Host-side extension of `PluginSubagentDispatchResult` carrying structured
 * external pause metadata without modifying the frozen plugin contract (ADV05).
 */
export type SubagentDispatchResultWithPause =
  import("@cognia/plugin-contract/types/plugin/plugin-agent-sdk").PluginSubagentDispatchResult & {
    taskPause?: ChildRunWaitingState
    /** Immutable files produced and registered by the child via `deliver_file`. */
    deliverables?: import("@/types/execution/file-handoff").FileHandoffItem[]
  }

export interface ChildRunOutcome {
  status: ChildRunOutcomeStatus
  /** The child's answer, when it produced one. */
  text?: string
  /** Why it failed or was cancelled, in words the caller can show. */
  error?: string
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number }
  /** The engine's own deadline ended it, not a person or the parent. */
  timedOut?: boolean
  /** Cancelled here, while the external agent did not confirm that its task ended. */
  stopUnconfirmed?: boolean
  /** Structured remote pause metadata when `status === "waiting"`. */
  waiting?: ChildRunWaitingState
  /** True when the run finished but its report could not be read due to transient storage error. */
  reportUnavailable?: boolean
  /** Immutable files produced by the child run for parent inspection / relay. */
  deliverables?: import("@/types/execution/file-handoff").FileHandoffItem[]
}

/** A started engine: its settlement, and how to stop it early. */
export interface StartedChildEngine {
  outcome: Promise<ChildRunOutcome>
  /** Ask the engine to stop. The outcome still settles, as `cancelled`. */
  stop(reason?: string): void
}
