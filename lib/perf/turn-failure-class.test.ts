import type { ProviderErrorClass } from "@cognia/provider-types/error-class"
import {
  BUDGET_EXEMPT_FAILURE_CLASSES,
  runtimeFailureSource,
  turnFailureClass,
  type TurnFailureClass,
} from "./turn-failure-class"

describe("turnFailureClass (ADR-0259 §6)", () => {
  it.each<[ProviderErrorClass, TurnFailureClass]>([
    ["rate-limit", "provider"],
    ["timeout", "provider"],
    ["server-error", "provider"],
    ["context-window-exceeded", "provider"],
    ["content-policy", "provider"],
    ["auth", "credential"],
    ["invalid-request", "app"],
    ["network", "unknown"],
    ["unknown", "unknown"],
  ])("a provider's %s is %s", (errorClass, expected) => {
    expect(turnFailureClass({ from: "provider", errorClass })).toBe(expected)
  })

  it("a Cognia usage cap is quota and anything else Cognia raised is app", () => {
    expect(turnFailureClass({ from: "cognia", code: "member_usage_cap_reached" })).toBe("quota")
    expect(turnFailureClass({ from: "cognia", code: "member_usage_unavailable" })).toBe("app")
    expect(turnFailureClass({ from: "cognia", code: "host_restarted" })).toBe("app")
    expect(turnFailureClass({ from: "unknown" })).toBe("unknown")
  })

  it("only the provider, credential and quota classes leave the budget", () => {
    expect([...BUDGET_EXEMPT_FAILURE_CLASSES].sort()).toEqual(["credential", "provider", "quota"])
  })
})

describe("runtimeFailureSource", () => {
  it("reads a provider leg's code from its message, then from the code", () => {
    expect(runtimeFailureSource("api_error", "HTTP 429: slow down")).toEqual({
      from: "provider",
      errorClass: "rate-limit",
    })
    expect(runtimeFailureSource("api_error", "HTTP 401: bad key")).toEqual({
      from: "provider",
      errorClass: "auth",
    })
    expect(runtimeFailureSource("prompt_too_long")).toEqual({
      from: "provider",
      errorClass: "context-window-exceeded",
    })
    expect(runtimeFailureSource("refusal", "")).toEqual({
      from: "provider",
      errorClass: "content-policy",
    })
    expect(runtimeFailureSource("model_error", "something odd")).toEqual({
      from: "provider",
      errorClass: "unknown",
    })
  })

  it("classes a catch-all code by its message, or leaves it unknown", () => {
    expect(runtimeFailureSource("session_error", "HTTP 503: overloaded")).toEqual({
      from: "provider",
      errorClass: "server-error",
    })
    expect(runtimeFailureSource("turn_error", "the sidecar went away")).toEqual({
      from: "unknown",
    })
    expect(runtimeFailureSource("chat_turn_failed")).toEqual({ from: "unknown" })
  })

  it("treats any other named code as Cognia's own, whatever its message says", () => {
    expect(
      runtimeFailureSource(
        "member_usage_cap_reached",
        'API Error: 429 {"error":{"code":"member_usage_cap_reached"}}'
      )
    ).toEqual({ from: "cognia", code: "member_usage_cap_reached" })
    expect(runtimeFailureSource("execution_isolation_unavailable", "HTTP 500")).toEqual({
      from: "cognia",
      code: "execution_isolation_unavailable",
    })
  })

  it("ends in the same class the budget uses", () => {
    expect(turnFailureClass(runtimeFailureSource("member_usage_cap_reached"))).toBe("quota")
    expect(turnFailureClass(runtimeFailureSource("api_error", "rate limit exceeded"))).toBe(
      "provider"
    )
    expect(turnFailureClass(runtimeFailureSource("host_state_session_not_found"))).toBe("app")
    expect(turnFailureClass(runtimeFailureSource("error", "?"))).toBe("unknown")
  })
})
