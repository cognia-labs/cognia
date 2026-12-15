/**
 * Turn-error classification. A failed turn used to collapse to a single raw
 * `✗ <message>` cell with no severity, no category, and no hint about what to do
 * next. This module buckets an error (by its `RunAndCaptureError.code` and/or its
 * message text) into a small set of categories and attaches a one-line
 * remediation hint — so the `ErrorCell` can render a "here's how to fix it" line
 * and the desktop notification can use a short, human title.
 *
 * Pure and dependency-free (regex + code switch) so it unit-tests trivially and
 * runs in the esbuild bundle.
 */

/** Coarse bucket a turn error falls into. Drives the hint + notification title. */
export type ErrorCategory =
  | "auth"
  | "billing"
  | "contextOverflow"
  | "modelNotFound"
  | "contentRefusal"
  | "rateLimit"
  | "network"
  | "timeout"
  | "sidecar"
  | "permission"
  | "generic"

export interface ClassifiedError {
  category: ErrorCategory
  /** Short human title (for the desktop notification / logs). */
  title: string
  /** One-line remediation hint (rendered dim under the error). Absent for the
   * generic bucket, where there is nothing specific to suggest. */
  hint?: string
}

export interface ClassifyErrorInput {
  /** The error's message (`(err as Error).message`). */
  message: string
  /** The `RunAndCaptureError.code`, when the error carried one. */
  code?: string
}

/**
 * Ordered matchers. The FIRST whose test passes wins, so put the most specific /
 * highest-signal buckets first (auth before the broader network catch, etc.).
 */
const MATCHERS: Array<{
  category: ErrorCategory
  title: string
  hint: string
  test: (m: string) => boolean
}> = [
  {
    category: "contextOverflow",
    title: "Context window full",
    hint: "Conversation exceeded the model's context limit — run /compact or /clear.",
    test: (m) =>
      /\b(context_length_exceeded|maximum context length|prompt is too long|context window|too many tokens|exceeds? (?:the )?(?:max|maximum) (?:context|input|token))\b/i.test(
        m
      ),
  },
  {
    category: "billing",
    title: "Insufficient balance",
    hint: "Account credit or billing quota exhausted — check /balance or /limits.",
    test: (m) =>
      /\b(insufficient_quota|insufficient balance|credit balance is too low|payment required|billing|out of credits)\b|(?:^|\b)(?:http|status|error)?\s*402\b/i.test(
        m
      ),
  },
  {
    category: "modelNotFound",
    title: "Model not found",
    hint: "The configured model is unavailable on this provider — switch with /model.",
    test: (m) =>
      /\b(model_not_found|model does not exist|unknown model|invalid model)\b|(?:^|\b)(?:http|status|error)?\s*404\b.*\bmodel\b|\bmodel\b.*(?:http|status|error)?\s*404\b/i.test(
        m
      ),
  },
  {
    category: "contentRefusal",
    title: "Content refused",
    hint: "The provider's safety policy refused this request — rephrase and retry.",
    test: (m) =>
      /\b(content_policy|content_filter|safety_filter|output blocked by content filtering|refused by safety)\b/i.test(
        m
      ),
  },
  {
    category: "auth",
    title: "Authentication failed",
    hint: "Check your API key or token — run /provider to re-authenticate.",
    test: (m) =>
      /\b(unauthorized|forbidden|invalid api key|incorrect api key|authentication(?: failed| error)?|invalid_api_key|api key (?:missing|invalid|required))\b|(?:^|\b)(?:http|status|error|code)?\s*(401|403)\b(?!\d)/i.test(
        m
      ) && !/\bexit(?:ed with)? code\s+(401|403)\b/i.test(m),
  },
  {
    category: "rateLimit",
    title: "Rate limited",
    hint: "Quota exhausted or overloaded — see /limits for the reset window.",
    test: (m) => /\b(429|529|rate[\s-]?limit|quota|too many requests|overloaded)\b/i.test(m),
  },
  {
    category: "timeout",
    title: "Request timed out",
    hint: "The response stalled — retry, or raise streamIdleTimeoutMs in settings.",
    test: (m) => /\b(timeout|timed out|etimedout|stream idle|idle timeout|read idle)\b/i.test(m),
  },
  {
    category: "network",
    title: "Network error",
    hint: "Can't reach the provider — check your connection or proxy.",
    test: (m) =>
      /\b(econnrefused|econnreset|enotfound|eai_again|epipe|socket hang up|fetch failed|network|dns)\b/i.test(
        m
      ),
  },
  {
    category: "permission",
    title: "Permission denied",
    hint: "A tool was blocked — adjust with /mode or approve it when prompted.",
    test: (m) => /\bpermission denied\b/i.test(m),
  },
]

/**
 * Classify a turn error into a {@link ClassifiedError}. `code` is checked first
 * (the sidecar-exit code is authoritative regardless of message), then the
 * message is run through the ordered matchers, falling back to `generic`.
 */
export function classifyError(input: ClassifyErrorInput): ClassifiedError {
  const message = input.message ?? ""
  if (input.code === "sidecar_exited") {
    return {
      category: "sidecar",
      title: "Backend stopped",
      hint: "The agent backend exited — it restarts automatically on your next message.",
    }
  }
  for (const matcher of MATCHERS) {
    if (matcher.test(message)) {
      return { category: matcher.category, title: matcher.title, hint: matcher.hint }
    }
  }
  return { category: "generic", title: "Error" }
}
