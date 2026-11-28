import type { HandlerPolicy, HookFailureKind, HookOutcome } from "./types"

/**
 * The failure contract (ADR-0040, 2026-11-24 amendment, D06).
 *
 * A handler that does not reach a decision — it timed out, could not start,
 * exited with an error, crashed, could not be reached, or cannot run on this
 * runner — reports a warning whose text names which of those happened. Under
 * a `managed` policy or `failClosed`, that failure blocks with the same text;
 * every other entry blocks only by exiting 2 or answering deny.
 *
 * The texts are shared with the Rust runner through
 * `hooks/failure-contract-conformance.json`, so the same failure reads the
 * same on every runner.
 */

function failed(kind: HookFailureKind, warning: string): HookOutcome {
  return { warning, failure: kind }
}

function withDetail(text: string, detail: unknown): string {
  const d = typeof detail === "string" ? detail.trim() : detail == null ? "" : String(detail)
  return d ? `${text}: ${d}` : text
}

export const hookFailure = {
  timeout: (ms: number) => failed("timeout", `hook did not finish within ${ms} ms`),
  notStarted: (detail: unknown) => failed("spawn", withDetail("hook could not be started", detail)),
  exit: (code: number, detail?: unknown) =>
    failed("exit", withDetail(`hook exited with code ${code}`, detail)),
  crash: (detail: unknown) => failed("crash", withDetail("hook crashed", detail)),
  aborted: () => failed("aborted", "hook was cancelled"),
  httpStatus: (status: number) => failed("http-status", `hook endpoint answered HTTP ${status}`),
  network: (detail: unknown) =>
    failed("network", withDetail("hook endpoint could not be reached", detail)),
  invalid: (detail: unknown) => failed("invalid", withDetail("hook entry is invalid", detail)),
  unavailable: (handlerType: string | undefined) =>
    failed("unavailable", `hook type ${handlerType ?? "unknown"} cannot run on this runner`),
} as const

export const MANAGED_FAILURE_PREFIX = "Managed hook failed closed"
export const FAIL_CLOSED_FAILURE_PREFIX = "Hook failed closed"

/**
 * Turn a failed outcome into a block when the entry's policy says failures
 * block. An outcome that already blocks, or that carries no warning, is
 * returned as is.
 */
export function applyFailureContract(policy: HandlerPolicy, outcome: HookOutcome): HookOutcome {
  if (!outcome.warning || outcome.block !== undefined) return outcome
  if (policy.policyClass === "managed") {
    return { ...outcome, block: `${MANAGED_FAILURE_PREFIX}: ${outcome.warning}` }
  }
  if (policy.failClosed) {
    return { ...outcome, block: `${FAIL_CLOSED_FAILURE_PREFIX}: ${outcome.warning}` }
  }
  return outcome
}

/**
 * A handler that personal egress kept from running. On `PreToolUse` that means
 * the guard could not be consulted, so the tool call is denied; on any other
 * event it is a failure like the rest.
 */
export function fencedHookOutcome(
  eventName: string | undefined,
  handlerType: string | undefined
): HookOutcome {
  const warning = `Hook ${handlerType ?? "unknown"} skipped: personal egress is fenced`
  return {
    warning,
    failure: "fenced",
    personalEgressSkipped: true,
    ...(eventName === "PreToolUse"
      ? { block: `${warning}; the guard could not be consulted` }
      : {}),
  }
}
