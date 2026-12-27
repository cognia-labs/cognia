import { PLUGIN_INTERCEPTOR_REFUSED } from "@cognia/agent-config-types/plugin-interception"

import { SubscriptionAccountResolutionError } from "@/lib/ai/agent/execution/account-environment"
import { RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import { ProviderResolutionError } from "@/lib/ai/provider-resolution-error"
import { RunBudgetError } from "@/lib/execution/run-ledger"
import { RouterFusionRefusalError } from "@/lib/router-fusion/gate/faults"
import {
  attemptFailureOf,
  AttemptRefusedError,
  providerHttpMetaOf,
  sessionEndError,
} from "./attempt-failure"

const captured = (
  code: ConstructorParameters<typeof RunAndCaptureError>[1],
  meta?: ConstructorParameters<typeof RunAndCaptureError>[2]
) => new RunAndCaptureError("the turn ended", code, meta)

describe("attemptFailureOf", () => {
  it.each([
    ["a 503", Object.assign(new Error("bad gateway"), { statusCode: 503 }), "server-error"],
    ["a dropped connection", new Error("read ECONNRESET"), "network"],
    ["a refused key", captured("session_error", { httpStatus: 401 }), "auth"],
    ["a prompt that is too long", new Error("prompt is too long"), "context-window-exceeded"],
    ["a turn nobody answered in time", captured("session_error", { timedOut: true }), "timeout"],
    ["an answer without text", captured("no_assistant_text"), "unknown"],
    [
      "a stream that closed without an answer",
      Object.assign(new Error("no output"), { retryableFinishFailure: true }),
      "network",
    ],
  ])("holds %s against the provider", (_name, error, errorClass) => {
    expect(attemptFailureOf(error)).toMatchObject({ kind: "provider", errorClass })
  })

  it("keeps the wait the provider asked for", () => {
    expect(
      attemptFailureOf(captured("session_error", { httpStatus: 429, retryAfterMs: 1500 }))
    ).toEqual({
      kind: "provider",
      errorClass: "rate-limit",
      message: "the turn ended",
      httpStatus: 429,
      retryAfterMs: 1500,
    })
  })

  it.each([
    ["no key", new ProviderResolutionError({ reason: "no key", code: "missing_credential" })],
    ["a signed-out account", new SubscriptionAccountResolutionError("codex", "a", "signed out")],
    ["no price under a USD budget", new RunBudgetError("pricing_unknown")],
    ["a data class it may not see", new RouterFusionRefusalError("DATA_CLASS_NOT_ALLOWED", "no")],
  ])("passes over a candidate with %s", (_name, error) => {
    expect(attemptFailureOf(error).kind).toBe("unsent")
  })

  it.each([
    ["a stop", captured("aborted")],
    ["an abort", new DOMException("stopped", "AbortError")],
    ["a spent run budget", new RunBudgetError("budget_exhausted")],
    ["a spent ledger budget", new RouterFusionRefusalError("RUN_BUDGET_EXHAUSTED", "spent")],
    ["a plugin's refusal", captured("policy_refused")],
    ["a request the host would not send", new AttemptRefusedError("private data")],
    ["a lost runtime", captured("sidecar_exited")],
    ["a send whose fate is unknown", captured("send_failed")],
    [
      "a time limit reached mid-answer",
      captured("session_error", { timedOut: true, started: true }),
    ],
  ])("ends the turn on %s", (_name, error) => {
    expect(attemptFailureOf(error).kind).toBe("ended")
  })

  it("ends a turn its caller stopped, whatever the provider said meanwhile", () => {
    expect(attemptFailureOf(new Error("HTTP 503"), { aborted: true }).kind).toBe("ended")
  })
})

describe("sessionEndError", () => {
  it("reads a session's end as the captured turn's error", () => {
    expect(
      attemptFailureOf(sessionEndError({ error: "slow down", httpStatus: 429, retryAfterMs: 5 }))
    ).toMatchObject({ kind: "provider", errorClass: "rate-limit", retryAfterMs: 5 })
    expect(
      attemptFailureOf(sessionEndError({ error: "blocked", code: PLUGIN_INTERCEPTOR_REFUSED })).kind
    ).toBe("ended")
    // The organization's cap, which its gateway answers with a 429.
    expect(
      attemptFailureOf(
        sessionEndError({ error: "cap", code: "member_usage_cap_reached", httpStatus: 429 })
      )
    ).toEqual({ kind: "ended", message: "cap" })
  })
})

describe("providerHttpMetaOf", () => {
  it("reads statusCode, then status, through RetryError.lastError and Error.cause", () => {
    expect(providerHttpMetaOf({ statusCode: 429 })).toEqual({ httpStatus: 429 })
    expect(providerHttpMetaOf({ status: 503 })).toEqual({ httpStatus: 503 })
    expect(providerHttpMetaOf({ lastError: { statusCode: 401 } })).toEqual({ httpStatus: 401 })
    expect(providerHttpMetaOf(new Error("wrapped", { cause: { statusCode: 403 } }))).toEqual({
      httpStatus: 403,
    })
  })

  it("parses Retry-After as seconds or an HTTP date, case-insensitively", () => {
    const now = () => Date.parse("2026-09-30T00:00:00Z")
    expect(
      providerHttpMetaOf({ statusCode: 429, responseHeaders: { "retry-after": "1.5" } }, now)
    ).toEqual({ httpStatus: 429, retryAfterMs: 1500 })
    expect(
      providerHttpMetaOf(
        { statusCode: 429, responseHeaders: { "Retry-After": "Wed, 30 Sep 2026 00:00:10 GMT" } },
        now
      )
    ).toEqual({ httpStatus: 429, retryAfterMs: 10_000 })
    expect(
      providerHttpMetaOf({ statusCode: 429, responseHeaders: { "retry-after": "soon" } }, now)
    ).toEqual({ httpStatus: 429 })
  })

  it("returns nothing for a non-error status, a cycle, or a plain value", () => {
    expect(providerHttpMetaOf({ statusCode: 200 })).toEqual({})
    const cyclic: { cause?: unknown } = {}
    cyclic.cause = cyclic
    expect(providerHttpMetaOf(cyclic)).toEqual({})
    expect(providerHttpMetaOf("401")).toEqual({})
    expect(providerHttpMetaOf(undefined)).toEqual({})
  })
})
