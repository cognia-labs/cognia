const mockHost = jest.fn()
jest.mock("@/lib/plugin/core/transport", () => ({
  invokePluginHost: (...args: unknown[]) => mockHost(...args),
}))
let mockDesktop = true
jest.mock("@/lib/native/utils", () => ({ isTauri: () => mockDesktop }))
jest.mock("@/lib/mcp/builtin/runtime-context", () => ({
  getBuiltinMcpRuntimeContext: async () => ({ sidecarDir: "/app/sidecar" }),
}))

import {
  completeEndpointSignIn,
  endpointAccessToken,
  endpointSignInStatus,
  needsSignIn,
  noteSignInNeeded,
  startEndpointSignIn,
} from "./sign-in"

const start = {
  pluginId: "demo",
  endpointId: "one",
  callback: { kind: "loopback", url: "http://127.0.0.1:5/callback" },
  deviceId: "phone",
} as const

beforeEach(() => {
  mockHost.mockReset()
  mockDesktop = true
})

describe("the sign-in of an endpoint", () => {
  it("returns what the browser needs", async () => {
    mockHost.mockResolvedValue({
      ok: true,
      status: "pending",
      message: "",
      attempt_id: "try",
      authorization_url: "https://a.example/authorize",
      expires_at_ms: 9,
    })
    await expect(startEndpointSignIn(start)).resolves.toEqual({
      status: "pending",
      attemptId: "try",
      authorizationUrl: "https://a.example/authorize",
      expiresAtMs: 9,
    })
    expect(mockHost).toHaveBeenCalledWith("plugin_endpoint_sign_in", {
      request: { op: "start", ...start },
      helperPath: "/app/sidecar/mcp-oauth-helper.mjs",
    })
  })

  it("clears the need when the service lets it in at once, and reports a refusal", async () => {
    noteSignInNeeded("one", true)
    mockHost.mockResolvedValue({ ok: true, status: "authorized", message: "" })
    await expect(startEndpointSignIn(start)).resolves.toEqual({ status: "authorized" })
    expect(needsSignIn("one")).toBe(false)
    mockHost.mockResolvedValue({ ok: false, status: "no-public-address", message: "none" })
    await expect(startEndpointSignIn(start)).resolves.toEqual({ status: "no-public-address" })
    mockHost.mockResolvedValue({ ok: false, status: "error", message: "no such server" })
    await expect(startEndpointSignIn(start)).rejects.toThrow("no such server")
  })

  it("clears the need once this sign-in is finished, here or by the public route", async () => {
    const pending = (attempt_id: string) => ({
      ok: true,
      status: "pending",
      message: "",
      attempt_id,
      authorization_url: "https://a.example/authorize",
      expires_at_ms: 9,
    })
    noteSignInNeeded("one", true)
    // An old token is still there while the sign-in is open.
    mockHost.mockResolvedValueOnce(pending("first"))
    await startEndpointSignIn(start)
    mockHost.mockResolvedValueOnce({ signedIn: true, expiresAtMs: 1, pendingAttemptId: "first" })
    await endpointSignInStatus("demo", "one")
    expect(needsSignIn("one")).toBe(true)
    mockHost.mockResolvedValueOnce({ signedIn: true, expiresAtMs: 9, pendingAttemptId: null })
    await endpointSignInStatus("demo", "one")
    expect(needsSignIn("one")).toBe(false)

    noteSignInNeeded("one", true)
    mockHost.mockResolvedValueOnce(pending("second"))
    await startEndpointSignIn(start)
    const code = { attemptId: "second", deviceId: "phone", code: "c", state: "s" }
    mockHost.mockRejectedValueOnce(new Error("refused"))
    await expect(completeEndpointSignIn(code)).rejects.toThrow("refused")
    expect(needsSignIn("one")).toBe(true)
    mockHost.mockResolvedValueOnce({ signedIn: true })
    await completeEndpointSignIn(code)
    expect(needsSignIn("one")).toBe(false)
  })

  it("leaves the helper to a Host without a desktop", async () => {
    mockDesktop = false
    mockHost.mockResolvedValue(null)
    await endpointAccessToken("demo", "one", true)
    expect(mockHost).toHaveBeenCalledWith("plugin_endpoint_sign_in", {
      request: { op: "access", pluginId: "demo", endpointId: "one", renew: true },
    })
  })
})
