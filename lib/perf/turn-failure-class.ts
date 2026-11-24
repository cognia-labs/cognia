/**
 * The failure class of a chat turn (ADR-0259 §6), shared by the client's
 * `chat.turn.measured` and the Host's `host_turn_observe`, so both budgets
 * count the same failures.
 *
 * | Class        | From                                                                          | Spends the budget |
 * | ------------ | ----------------------------------------------------------------------------- | ----------------- |
 * | `provider`   | rate-limit, provider timeout, server-error, context-window-exceeded, content-policy | no          |
 * | `credential` | auth                                                                          | no                |
 * | `quota`      | a Cognia usage cap (`member_usage_cap_reached`)                               | no                |
 * | `app`        | everything Cognia raised: admission refused, runtime crash, Host transport, invalid-request | yes |
 * | `unknown`    | unclassified, including a provider network failure                            | yes               |
 */
import { classifyProviderErrorInfo } from "@cognia/provider-routing/error-classifier"
import type { ProviderErrorClass } from "@cognia/provider-types/error-class"
import {
  INCOMPLETE_STOP_REASONS,
  PROVIDER_FAILURE_TERMINAL_REASONS,
} from "@cognia/agent-config-types/turn-outcome"

export const TURN_FAILURE_CLASSES = ["provider", "credential", "quota", "app", "unknown"] as const

export type TurnFailureClass = (typeof TURN_FAILURE_CLASSES)[number]

/** Classes reported apart from the availability budget: not Cognia's fault. */
export const BUDGET_EXEMPT_FAILURE_CLASSES: ReadonlySet<TurnFailureClass> = new Set([
  "provider",
  "credential",
  "quota",
])

/** Where a failure came from. */
export type TurnFailureSource =
  /** A provider's response failed the turn: its class from `classifyProviderErrorInfo`. */
  | { from: "provider"; errorClass: ProviderErrorClass }
  /** Cognia raised it, the organization gateway's own refusals included. */
  | { from: "cognia"; code: string }
  /** Nothing says who. */
  | { from: "unknown" }

/** Cognia's usage caps. A cap is the organization's policy, not an outage. */
export const QUOTA_FAILURE_CODES: ReadonlySet<string> = new Set(["member_usage_cap_reached"])

const PROVIDER_CLASSES: Readonly<Record<ProviderErrorClass, TurnFailureClass>> = {
  "rate-limit": "provider",
  timeout: "provider",
  "server-error": "provider",
  "context-window-exceeded": "provider",
  "content-policy": "provider",
  auth: "credential",
  // A request the provider refused as malformed is one Cognia built.
  "invalid-request": "app",
  // Between Cognia and the provider: not the provider's answer, and not a
  // fault Cognia can be sure is its own. §6 lists it under neither.
  network: "unknown",
  unknown: "unknown",
}

export function turnFailureClass(source: TurnFailureSource): TurnFailureClass {
  switch (source.from) {
    case "provider":
      return PROVIDER_CLASSES[source.errorClass]
    case "cognia":
      return QUOTA_FAILURE_CODES.has(source.code) ? "quota" : "app"
    case "unknown":
      return "unknown"
  }
}

/**
 * Codes that name a failure without saying who raised it: the runtime's
 * catch-alls. Their message decides.
 */
const GENERIC_FAILURE_CODES: ReadonlySet<string> = new Set([
  "error",
  "session_error",
  "error_during_execution",
  "turn_error",
  "chat_turn_failed",
  "external_error",
])

/** What a code says about the provider class when the message says nothing. */
const CODE_PROVIDER_CLASSES: Readonly<Record<string, ProviderErrorClass>> = {
  prompt_too_long: "context-window-exceeded",
  model_context_window_exceeded: "context-window-exceeded",
  refusal: "content-policy",
}

/**
 * The source of a runtime's `failure` event (`{ code, message }`), or of a
 * Host refusal that carries only a code.
 *
 * - A provider leg's code (`api_error`, `prompt_too_long`, an unfinished stop
 *   reason) is the provider's, classed from the message first.
 * - A catch-all code (`session_error`, `turn_error`, …) is the provider's when
 *   the message classifies, otherwise unknown.
 * - Any other code is one Cognia named (`member_usage_cap_reached`,
 *   `execution_isolation_unavailable`, `host_restarted`, …): Cognia raised it.
 */
export function runtimeFailureSource(code: string, message?: string): TurnFailureSource {
  const fromMessage = message ? classifyProviderErrorInfo(message).errorClass : "unknown"
  if (PROVIDER_FAILURE_TERMINAL_REASONS.has(code) || INCOMPLETE_STOP_REASONS.has(code)) {
    return {
      from: "provider",
      errorClass:
        fromMessage !== "unknown" ? fromMessage : (CODE_PROVIDER_CLASSES[code] ?? "unknown"),
    }
  }
  if (GENERIC_FAILURE_CODES.has(code) || code === "") {
    return fromMessage === "unknown"
      ? { from: "unknown" }
      : { from: "provider", errorClass: fromMessage }
  }
  return { from: "cognia", code }
}
