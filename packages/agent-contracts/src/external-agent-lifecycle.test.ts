import {
  EXTERNAL_AGENT_CREDENTIAL_SLOTS,
  EXTERNAL_AGENT_LIFECYCLE_ERROR_CODES,
  ExternalAgentLifecycleError,
  assessUnsandboxedConsent,
  isExternalAgentLifecycleError,
  isExternalAgentLifecycleErrorCode,
  type UnsandboxedLaunchConsent,
  type UnsandboxedLaunchIdentity,
} from "./external-agent-lifecycle"

describe("lifecycle error codes", () => {
  it("exposes every code the plan pins as stable", () => {
    expect([...EXTERNAL_AGENT_LIFECYCLE_ERROR_CODES]).toEqual([
      "runtime_missing",
      "version_unsupported",
      "integrity_failed",
      "credential_missing",
      "adapter_unavailable",
      "active_sessions",
      "consent_required",
      "platform_unsupported",
      // ADR-0216: per-configuration state roots and session limits.
      "state_isolation_unsupported",
      "session_limit_reached",
      "storage_failed",
    ])
  })

  it("recognizes only known codes", () => {
    expect(isExternalAgentLifecycleErrorCode("integrity_failed")).toBe(true)
    expect(isExternalAgentLifecycleErrorCode("kinda_broken")).toBe(false)
    expect(isExternalAgentLifecycleErrorCode(7)).toBe(false)
  })

  it("carries code and non-secret details on the error", () => {
    const error = new ExternalAgentLifecycleError("credential_missing", "no api key", {
      slot: "apiKey",
    })
    expect(error).toBeInstanceOf(Error)
    expect(isExternalAgentLifecycleError(error)).toBe(true)
    expect(error.code).toBe("credential_missing")
    expect(error.details).toEqual({ slot: "apiKey" })
    expect(error.message).toBe("no api key")
  })

  it("does not claim plain errors", () => {
    expect(isExternalAgentLifecycleError(new Error("nope"))).toBe(false)
  })
})

describe("credential slots", () => {
  it("covers every secret-bearing field the plan enumerates", () => {
    expect([...EXTERNAL_AGENT_CREDENTIAL_SLOTS]).toEqual([
      "apiKey",
      "bearerToken",
      "headers",
      "proxyAuth",
      "processEnv",
      // OpenCode's server password lives in the configuration's own keyring entry.
      "serverPassword",
    ])
  })
})

describe("assessUnsandboxedConsent", () => {
  const identity: UnsandboxedLaunchIdentity = {
    agentId: "agent-1",
    runtimeId: "codex-acp",
    executablePath: "C:\\tools\\codex.exe",
    executableDigest: "c".repeat(64),
    runtimeVersion: "1.0.0",
    commandDigest: "d".repeat(64),
    policyRevision: 1,
    hostId: "host-1",
  }
  const consent: UnsandboxedLaunchConsent = {
    ...identity,
    confirmedAt: "2026-08-22T00:00:00.000Z",
  }

  it("accepts consent that still matches what would launch", () => {
    expect(assessUnsandboxedConsent(consent, identity)).toEqual({ valid: true, reasons: [] })
  })

  it("refuses when no consent was ever recorded", () => {
    expect(assessUnsandboxedConsent(null, identity)).toEqual({ valid: false, reasons: [] })
    expect(assessUnsandboxedConsent(undefined, identity)).toEqual({ valid: false, reasons: [] })
  })

  it.each([
    ["agent-mismatch", { agentId: "agent-2" }],
    ["runtime-mismatch", { runtimeId: "other" }],
    ["executable-path-changed", { executablePath: "C:\\other\\codex.exe" }],
    ["executable-changed", { executableDigest: "e".repeat(64) }],
    ["version-changed", { runtimeVersion: "1.0.1" }],
    ["command-changed", { commandDigest: "f".repeat(64) }],
    ["policy-revised", { policyRevision: 2 }],
    ["host-changed", { hostId: "host-2" }],
  ])("invalidates consent on %s", (reason, patch) => {
    const result = assessUnsandboxedConsent(consent, { ...identity, ...patch })
    expect(result.valid).toBe(false)
    expect(result.reasons).toEqual([reason])
  })

  it("reports every reason at once so the disclosure can explain the change", () => {
    const result = assessUnsandboxedConsent(consent, {
      ...identity,
      runtimeVersion: "2.0.0",
      executableDigest: "0".repeat(64),
      policyRevision: 9,
    })
    expect(result.valid).toBe(false)
    expect(result.reasons).toEqual(["executable-changed", "version-changed", "policy-revised"])
  })
})
