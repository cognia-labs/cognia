import type { RuntimeInvokeInput } from "@/lib/mcp/runtime-gateway"

const mockInvokeApi = jest.fn()
jest.mock("@/lib/plugin/core/transport", () => ({
  ...jest.requireActual("@/lib/plugin/core/transport"),
  invokePluginApi: (...args: unknown[]) => mockInvokeApi(...args),
}))
const mockGateway = jest.fn<Promise<unknown>, [RuntimeInvokeInput]>()
const mockClose = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/mcp/runtime-gateway", () => ({
  ...jest.requireActual("@/lib/mcp/runtime-gateway"),
  defaultMcpRuntimeGateway: {
    invoke: (input: RuntimeInvokeInput) => mockGateway(input),
    closeServer: (...args: unknown[]) => mockClose(...args),
  },
}))
const mockToken = jest.fn<Promise<string | null>, [string, string, boolean?]>()
jest.mock("./sign-in", () => ({
  ...jest.requireActual("./sign-in"),
  endpointAccessToken: (...args: [string, string, boolean?]) => mockToken(...args),
}))

import { loggers } from "@/lib/plugin/core/logger"

import { callEndpointTool, IDLE_CLOSE_MS } from "./call-tool"
import { needsSignIn, noteSignInNeeded } from "./sign-in"

const call = (options = {}) =>
  callEndpointTool("demo", "one", "list", { cursor: 1 }, options, {
    executionRunId: "run",
  } as never)
const unauthorized = () =>
  Object.assign(new Error("http://secret.internal said no"), { status: 401 })

beforeEach(() => {
  mockInvokeApi.mockReset().mockResolvedValue({
    url: "http://127.0.0.1:7001/mcp",
    label: "Service",
    scopes: ["read"],
    readOnly: true,
  })
  mockGateway.mockReset().mockResolvedValue({ isError: false, content: [] })
  mockToken.mockReset().mockResolvedValue("token-1")
  noteSignInNeeded("one", false)
})

describe("calling a tool of an endpoint", () => {
  it("calls what the native layer allowed, with the token and the one trusted origin", async () => {
    mockGateway.mockResolvedValue({
      isError: false,
      content: [{ type: "text", text: "two" }, { type: "image" }],
      structuredContent: { items: 2 },
    })
    await expect(call({ actionRunId: "act", timeoutMs: 500_000 })).resolves.toEqual({
      structured: { items: 2 },
      text: "two",
    })
    expect(mockInvokeApi).toHaveBeenCalledWith("demo", "endpoint:authorizeTool", {
      endpointId: "one",
      tool: "list",
      actionRunId: "act",
    })
    const input = mockGateway.mock.calls[0][0]
    expect(input).toMatchObject({
      scopeId: "plugin:demo",
      toolName: "list",
      args: { cursor: 1 },
      surface: "plugin",
      interactive: false,
      deadlineMs: 120_000,
      server: {
        id: "endpoint:one",
        transport: "http",
        config: {
          url: "http://127.0.0.1:7001/mcp",
          trustedOrigin: "http://127.0.0.1:7001",
          headers: { Authorization: "Bearer token-1" },
        },
      },
    })
  })

  it("sends nothing when the native layer refuses the tool", async () => {
    mockInvokeApi.mockRejectedValue(Object.assign(new Error("no"), { code: "TARGET_NOT_ALLOWED" }))
    await expect(call()).rejects.toMatchObject({ code: "TARGET_NOT_ALLOWED" })
    expect(mockToken).not.toHaveBeenCalled()
    expect(mockGateway).not.toHaveBeenCalled()
  })

  it("asks for a sign-in after a refusal, and a success clears it", async () => {
    // Without a token there is nothing to renew.
    mockToken.mockResolvedValue(null)
    mockGateway.mockRejectedValue(unauthorized())
    await expect(call()).rejects.toMatchObject({ code: "SIGN_IN_REQUIRED" })
    expect(mockGateway.mock.calls[0][0].refreshAuth).toBeUndefined()
    expect(needsSignIn("one")).toBe(true)
    mockGateway.mockResolvedValue({ isError: false, content: [] })
    await call()
    expect(needsSignIn("one")).toBe(false)
  })

  it("renews the token once, and asks for a sign-in when that is not possible", async () => {
    mockGateway.mockImplementation(async (input) => {
      const renewed = await input.refreshAuth!()
      return {
        isError: false,
        content: [],
        structuredContent: (renewed as { server: { config: unknown } }).server.config,
      }
    })
    mockToken.mockImplementation(async (_plugin, _endpoint, renew) => (renew ? "token-2" : "old"))
    await expect(call()).resolves.toMatchObject({
      structured: { headers: { Authorization: "Bearer token-2" } },
    })
    mockToken.mockImplementation(async (_plugin, _endpoint, renew) => (renew ? null : "old"))
    await expect(call()).rejects.toMatchObject({ code: "SIGN_IN_REQUIRED" })
  })

  it("names the cause without the address", async () => {
    const stop = new AbortController()
    for (const [error, code] of [
      [new Error("connect ECONNREFUSED http://127.0.0.1:7001"), "UNAVAILABLE"],
      [new Error("MCP tool call timed out"), "TIMEOUT"],
    ] as const) {
      mockGateway.mockRejectedValue(error)
      const failure = await call().catch((caught) => caught)
      expect(failure.code).toBe(code)
      expect(failure.message).not.toContain("7001")
    }
    stop.abort()
    await expect(call({ signal: stop.signal })).rejects.toMatchObject({ code: "CANCELLED" })
  })

  it("connects again after a failure, and tells only the log what went wrong", async () => {
    const warn = jest.spyOn(loggers.manager, "warn").mockImplementation(() => undefined)
    mockClose.mockClear()
    mockGateway.mockRejectedValue(new Error("session not found at http://127.0.0.1:7001"))
    await expect(call()).rejects.toMatchObject({ code: "UNAVAILABLE" })
    expect(mockClose.mock.calls).toEqual([["endpoint:one"]])
    expect(warn.mock.calls[0][0]).toContain("session not found at http://127.0.0.1:7001")
    warn.mockRestore()
  })

  it("closes the connection when nobody has used it for a minute", async () => {
    jest.useFakeTimers()
    try {
      mockClose.mockClear()
      await call()
      await jest.advanceTimersByTimeAsync(IDLE_CLOSE_MS - 1)
      let answer: (value: unknown) => void = () => undefined
      mockGateway.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)))
      const slow = call()
      await call()
      await jest.advanceTimersByTimeAsync(IDLE_CLOSE_MS * 2)
      expect(mockClose).not.toHaveBeenCalled()
      answer({ isError: false, content: [] })
      await slow
      await jest.advanceTimersByTimeAsync(IDLE_CLOSE_MS)
      expect(mockClose.mock.calls).toEqual([["endpoint:one"]])
    } finally {
      jest.useRealTimers()
    }
  })

  it("rejects with the text of a tool that failed", async () => {
    mockGateway.mockResolvedValue({
      isError: true,
      content: [{ type: "text", text: "capability_denied" }],
    })
    await expect(call()).rejects.toMatchObject({
      code: "TOOL_FAILED",
      message: "capability_denied",
    })
  })
})
