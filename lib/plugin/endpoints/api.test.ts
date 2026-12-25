const mockInvokeApi = jest.fn()
let mockAvailable = true
jest.mock("@/lib/plugin/core/transport", () => ({
  ...jest.requireActual("@/lib/plugin/core/transport"),
  invokePluginApi: (...args: unknown[]) => mockInvokeApi(...args),
  isPluginGatewayAvailable: () => mockAvailable,
}))
const mockCheck = jest.fn(() => true)
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  getPermissionGuard: () => ({ check: (...args: unknown[]) => mockCheck(...(args as [])) }),
}))
const mockCallTool = jest.fn(async (..._args: unknown[]) => ({ text: "ok" }))
jest.mock("./call-tool", () => ({
  callEndpointTool: (...args: unknown[]) => mockCallTool(...args),
}))

import type { PluginEndpointDef } from "@cognia/plugin-contract/types/plugin/plugin-endpoint"

import { createEndpointsAPI } from "./api"
import { answerEndpointRequest, mountEndpointRequestHost, useEndpointRequestStore } from "./request"
import { noteSignInNeeded } from "./sign-in"

const endpoints: PluginEndpointDef[] = [
  {
    id: "server",
    kind: "http",
    label: "Server",
    requests: [{ method: "GET", path: "/", risk: "read" }],
  },
]
const api = () => createEndpointsAPI({ id: "demo", manifest: { endpoints } })
const added = { id: "one", declarationId: "server", kind: "http", label: "Server", state: "ready" }

beforeEach(() => {
  mockInvokeApi.mockReset().mockResolvedValue([added])
  mockCheck.mockReset().mockReturnValue(true)
  mockCallTool.mockClear()
  mockAvailable = true
  noteSignInNeeded("one", false)
})

describe("ctx.endpoints", () => {
  it("passes calls to the native layer with an id that can stop them", async () => {
    mockInvokeApi.mockResolvedValue({ exitCode: 0, stdout: "{}", stderr: "" })
    await api().run("one", ["list", "--json"], { timeoutMs: 5, actionRunId: "act" })
    await api().fetch("one", "/v1/models")
    expect(mockInvokeApi.mock.calls).toEqual([
      [
        "demo",
        "endpoint:run",
        {
          endpointId: "one",
          args: ["list", "--json"],
          callId: expect.any(String),
          timeoutMs: 5,
          actionRunId: "act",
        },
      ],
      [
        "demo",
        "endpoint:fetch",
        { endpointId: "one", path: "/v1/models", method: "GET", callId: expect.any(String) },
      ],
    ])
  })

  it("stops a running call, and starts none that was already stopped", async () => {
    const stop = new AbortController()
    let finish = () => {}
    mockInvokeApi.mockImplementation((_plugin, op) =>
      op === "endpoint:run"
        ? new Promise((_resolve, reject) => {
            finish = () => reject(Object.assign(new Error("stopped"), { code: "CANCELLED" }))
          })
        : (finish(), Promise.resolve(null))
    )
    const running = api().run("one", [], { signal: stop.signal })
    while (mockInvokeApi.mock.calls.length === 0) await Promise.resolve()
    stop.abort()
    await expect(running).rejects.toMatchObject({ code: "CANCELLED" })
    const [started, cancelled] = mockInvokeApi.mock.calls
    expect(cancelled).toEqual(["demo", "endpoint:cancel", { callId: started[2].callId }])

    // Stopped while the call was still being prepared.
    mockInvokeApi.mockClear()
    const early = new AbortController()
    const unsent = api().run("one", [], { signal: early.signal })
    early.abort()
    await expect(unsent).rejects.toMatchObject({ code: "CANCELLED" })
    expect(mockInvokeApi.mock.calls.map(([, op]) => op)).not.toContain("endpoint:run")

    mockInvokeApi.mockClear()
    await expect(api().fetch("one", "/", {}, { signal: stop.signal })).rejects.toMatchObject({
      code: "CANCELLED",
    })
    await expect(api().callTool("one", "t", {}, { signal: stop.signal })).rejects.toMatchObject({
      code: "CANCELLED",
    })
    expect(mockInvokeApi).not.toHaveBeenCalled()
    expect(mockCallTool).not.toHaveBeenCalled()
  })

  it("marks an endpoint that the service has refused", async () => {
    noteSignInNeeded("one", true)
    await expect(api().list("server")).resolves.toEqual([{ ...added, state: "sign-in-required" }])
    expect(mockInvokeApi).toHaveBeenCalledWith("demo", "endpoint:list", { declarationId: "server" })
  })

  it("asks the user, and answers with what was added", async () => {
    const unmount = mountEndpointRequestHost()
    try {
      const wanted = api().request("server")
      const [question] = useEndpointRequestStore.getState().queue
      expect(question).toMatchObject({ pluginId: "demo", declarationId: "server" })
      answerEndpointRequest(question.id, "one")
      await expect(wanted).resolves.toEqual(added)

      const declined = api().request("server")
      answerEndpointRequest(useEndpointRequestStore.getState().queue[0].id, null)
      await expect(declined).resolves.toBeNull()
    } finally {
      unmount()
    }
  })

  it("does not ask for what cannot be answered", async () => {
    await expect(api().request("server")).rejects.toMatchObject({ code: "NOT_SUPPORTED" })
    await expect(api().request("other")).rejects.toMatchObject({ code: "INVALID_REQUEST" })
    mockCheck.mockReturnValue(false)
    await expect(api().request("server")).rejects.toMatchObject({ code: "PERMISSION_DENIED" })
    expect(mockCheck).toHaveBeenCalledWith("demo", "endpoint:http")
    mockAvailable = false
    await expect(api().list()).resolves.toEqual([])
    await expect(api().run("one", [])).rejects.toMatchObject({ code: "NOT_SUPPORTED" })
  })
})
