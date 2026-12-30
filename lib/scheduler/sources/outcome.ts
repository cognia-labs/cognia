import type { ScheduledSourceRunResult } from "./types"

/**
 * A source write resolves `void` on success, so a backend that ANSWERS "no"
 * (`false` for "nothing to pause", `null` for "no such task") has to become a
 * throw at the source boundary. Without it every caller, the page's action
 * handlers and the bulk toolbar alike, saw a refused pause as a done pause:
 * they only report failures that reject.
 */
export function requireSourceOutcome(result: unknown, failure: string): void {
  if (result === false || result === null) throw new Error(failure)
}

export function sourceRunOutcome(execution: unknown): ScheduledSourceRunResult {
  if (execution === null || execution === false) return { status: "failed" }
  if (typeof execution !== "object" || !("status" in execution)) return { status: "accepted" }
  const reason =
    "error" in execution && typeof execution.error === "string"
      ? execution.error
      : "terminalReason" in execution && typeof execution.terminalReason === "string"
        ? execution.terminalReason
        : undefined
  switch (execution.status) {
    case "completed":
      return { status: "completed" }
    case "skipped":
      return { status: "skipped", reason }
    case "cancelled":
    case "failed":
      return { status: "failed", reason }
    default:
      return { status: "accepted" }
  }
}
