import type { BrowserMutationResult } from "@/lib/browser/agent-engine"

/** What to say when an action went out and left the page waiting for an answer, else null. */
export function waitingForAnswer(
  result: Pick<BrowserMutationResult, "dialogPending" | "dialog"> | void
): string | null {
  if (!result?.dialogPending) return null
  const question = result.dialog?.message
  return `Action sent, and the page is waiting for an answer${question ? `: ${question}` : "."}`
}

/** An action the page did not take, or one whose effect the page has yet to confirm. */
export class BrowserActionError extends Error {
  /** Never repeated by itself: the page may already have been changed. */
  readonly retryable = false

  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = "BrowserActionError"
  }
}

/** Throws unless the page took the action and is done with it. */
export function requireBrowserAction(result: BrowserMutationResult | void, what: string): void {
  const waiting = waitingForAnswer(result)
  if (waiting) throw new BrowserActionError("browser_action_unconfirmed", `${what}: ${waiting}`)
  if (result && !result.ok)
    throw new BrowserActionError(
      ("code" in result && typeof result.code === "string" && result.code) ||
        "browser_action_failed",
      `${what} failed${result.error ? `: ${result.error}` : "."}`
    )
}
