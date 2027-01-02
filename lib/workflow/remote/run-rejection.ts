/**
 * How a Host says "this run (or publication, or change of a workflow) will not
 * happen", and how a client reads it back.
 *
 * The Host's workflow commands (`./host-commands.ts`) throw a
 * {@link WorkflowRunRejectedError}, whose message starts with
 * {@link WORKFLOW_RUN_REJECTED_SENTINEL}. The companion RPC maps that onto a
 * 422 `workflow_run_rejected` with the sentinel stripped
 * (`crates/cognia-companion-rpc/src/rpc.rs`), so a queued run that cannot
 * happen is given up on instead of retried, and a client can tell a refusal
 * (a reason to show) from a transport failure (something to retry).
 *
 * Kept apart from the commands themselves so a client surface can read a
 * refusal without loading the orchestrator.
 */

export const WORKFLOW_RUN_REJECTED_SENTINEL = "[WORKFLOW_RUN_REJECTED]"

/** The RPC error code a refused workflow run arrives under. */
export const WORKFLOW_RUN_REJECTED_CODE = "workflow_run_rejected"

/** Why the Host did not do it. Admission codes pass through verbatim. */
export type WorkflowRunRejectionReason =
  | "workflow_not_found"
  | "workflow_invalid"
  | "step_not_found"
  | "step_in_loop"
  | "run_not_started"
  | "invalid_request"
  | "draft_changed"
  | "deletion_scope_changed"
  | "upstream_unconfirmed"
  | "publish_blocked"
  | (string & {})

export class WorkflowRunRejectedError extends Error {
  readonly retryable = false

  constructor(
    readonly reason: WorkflowRunRejectionReason,
    readonly detail: string
  ) {
    super(`${WORKFLOW_RUN_REJECTED_SENTINEL} ${reason}: ${detail}`)
    this.name = "WorkflowRunRejectedError"
  }
}

/** The workflow is not the one the caller saw: somebody else changed it on the Host. */
export function draftChangedRefusal(workflowId: string): WorkflowRunRejectedError {
  return new WorkflowRunRejectedError(
    "draft_changed",
    `Workflow ${workflowId} on this Host is not the definition the caller has`
  )
}

/**
 * The refusal of a queued change of a workflow because the Host's is not the one
 * it was made from, read from the error the queue keeps. Sending it again cannot
 * succeed.
 */
export function workflowChangedRefusal(
  command: string,
  error: string | undefined
): "draft_changed" | "deletion_scope_changed" | undefined {
  if (!error || (command !== "workflow_update" && command !== "workflow_delete")) return undefined
  const reason = parseWorkflowRunRejection(error)?.reason
  if (reason === "draft_changed") return "draft_changed"
  return reason === "deletion_scope_changed" ? "deletion_scope_changed" : undefined
}

/**
 * Read a refusal back out of whatever message reached the client: the raw
 * sentinel message (an in-process call) or the 422 detail the RPC carried,
 * which has the sentinel trimmed off.
 */
export function parseWorkflowRunRejection(
  message: string
): { reason: WorkflowRunRejectionReason; detail: string } | null {
  const body = message.startsWith(WORKFLOW_RUN_REJECTED_SENTINEL)
    ? message.slice(WORKFLOW_RUN_REJECTED_SENTINEL.length).trim()
    : message.trim()
  const match = /^([a-z][a-z0-9_-]*): ([\s\S]*)$/.exec(body)
  if (!match) return null
  return { reason: match[1], detail: match[2] }
}

/**
 * A refusal the Host answered, or `null` for anything else (a transport
 * failure, a bug). Over the companion plane it is the 422 error code; in
 * process it is the sentinel message.
 */
export function workflowRunRefusalOf(error: unknown): { reason: string; detail: string } | null {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: unknown } | null)?.code
  if (code !== WORKFLOW_RUN_REJECTED_CODE && !message.startsWith(WORKFLOW_RUN_REJECTED_SENTINEL)) {
    return null
  }
  return parseWorkflowRunRejection(message) ?? { reason: "run_not_started", detail: message }
}

/** The steps before a step that is to run alone, by what becomes of them. */
export interface SingleStepUpstream {
  /** They have no data and would run for real. */
  runs: string[]
  /** Their pinned data is used. */
  pinned: string[]
  /** Their output of the latest run is used. */
  reused: string[]
}

/**
 * Running one step alone would run earlier steps for real, and nobody agreed to
 * these. The refusal carries the list, so a client can ask about what the Host,
 * which has the run history, is going to do.
 */
export class UpstreamUnconfirmedError extends WorkflowRunRejectedError {
  constructor({ runs, pinned, reused }: SingleStepUpstream) {
    super("upstream_unconfirmed", JSON.stringify({ runs, pinned, reused }))
    this.name = "UpstreamUnconfirmedError"
  }
}

/** The list an {@link UpstreamUnconfirmedError} carries, or undefined for any other refusal. */
export function unconfirmedUpstreamOf(refusal: {
  reason: string
  detail: string
}): SingleStepUpstream | undefined {
  if (refusal.reason !== "upstream_unconfirmed") return undefined
  return JSON.parse(refusal.detail) as SingleStepUpstream
}
