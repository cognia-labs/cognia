jest.mock("@/lib/mcp/credential-resolver", () => ({
  resolveMcpRuntimeCredential: jest.fn(async (server) => ({ server })),
}))
const mockSaved = jest.fn()
const mockFree = jest.fn()
jest.mock("@/lib/db/mcp-servers", () => ({ getMcpServer: async () => mockSaved() }))
jest.mock("@/lib/db/external-services", () => ({
  filterActiveMcpConnections: async (servers: unknown[]) => (mockFree() ? servers : []),
}))
import type { McpServer } from "@cognia/agent-config-types"

import { CogniaAcpDynamicMcpController } from "./acp-dynamic-mcp-controller"

const server = {
  id: "server-1",
  name: "server",
  enabled: true,
  transport: "stdio",
  config: { command: "mcp-server" },
  trust: { state: "trusted" },
} as McpServer

describe("CogniaAcpDynamicMcpController", () => {
  it("bridges requests, notifications, and server notifications with session ownership", async () => {
    const request = jest.fn(async () => ({ tools: [] }))
    const notification = jest.fn(async () => undefined)
    const close = jest.fn(async () => undefined)
    const client = { request, notification } as never
    const controller = new CogniaAcpDynamicMcpController({
      getServer: async () => server,
      open: async () => ({ client, transport: {}, close }),
      createConnectionId: () => "connection-1",
    })
    const notify = jest.fn()
    await expect(
      controller.connect(
        { serverId: "server-1" },
        { sessionId: "session-1", signal: new AbortController().signal, notify }
      )
    ).resolves.toEqual({ connectionId: "connection-1" })

    await expect(
      controller.message(
        { connectionId: "connection-1", method: "tools/list" },
        { sessionId: "session-1", notification: false }
      )
    ).resolves.toEqual({ tools: [] })
    await controller.message(
      { connectionId: "connection-1", method: "notifications/initialized" },
      { sessionId: "session-1", notification: true }
    )
    expect(notification).toHaveBeenCalledWith(
      { method: "notifications/initialized" },
      { signal: undefined }
    )

    await (
      client as { fallbackNotificationHandler: (value: unknown) => Promise<void> }
    ).fallbackNotificationHandler({ method: "notifications/tools/list_changed" })
    expect(notify).toHaveBeenCalledWith({
      connectionId: "connection-1",
      method: "notifications/tools/list_changed",
    })

    await expect(
      controller.message(
        { connectionId: "connection-1", method: "tools/list" },
        { sessionId: "other-session", notification: false }
      )
    ).rejects.toThrow("Unknown MCP-over-ACP connection")
    await controller.disconnect({ connectionId: "connection-1" }, { sessionId: "session-1" })
    expect(close).toHaveBeenCalled()
  })

  // A paused service's server keeps its own switch and trust, so those alone
  // would let an agent go on using it.
  it("refuses a server whose service is paused, also on an open connection", async () => {
    mockSaved.mockReturnValue(server)
    mockFree.mockReturnValue(true)
    const request = jest.fn(async () => ({ tools: [] }))
    const close = jest.fn(async () => undefined)
    const open = jest.fn(async () => ({ client: { request } as never, transport: {}, close }))
    const controller = new CogniaAcpDynamicMcpController({ open, createConnectionId: () => "c" })
    const session = { sessionId: "s", signal: new AbortController().signal, notify: jest.fn() }
    const connect = () => controller.connect({ serverId: "server-1" }, session)
    await connect()

    mockFree.mockReturnValue(false)
    await expect(
      controller.message(
        { connectionId: "c", method: "tools/list" },
        { sessionId: "s", notification: false }
      )
    ).rejects.toThrow("no longer available")
    expect(request).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
    await expect(connect()).rejects.toThrow("was not found")
    await expect(
      controller.statelessMessage(
        { serverId: "server-1", requestId: "r", method: "tools/list" } as never,
        { notify: jest.fn() }
      )
    ).rejects.toMatchObject({ code: -32002 })
    expect(open).toHaveBeenCalledTimes(1)
  })

  it("rejects disabled or missing registered servers", async () => {
    const controller = new CogniaAcpDynamicMcpController({
      getServer: async () => undefined,
    })
    await expect(
      controller.connect(
        { serverId: "missing" },
        { sessionId: "session-1", signal: new AbortController().signal, notify: jest.fn() }
      )
    ).rejects.toThrow("was not found")
  })

  describe("after connect", () => {
    async function connected(current: () => McpServer | undefined) {
      const request = jest.fn(async () => ({ ok: true }))
      const close = jest.fn(async () => undefined)
      const controller = new CogniaAcpDynamicMcpController({
        getServer: async () => current(),
        open: async () => ({ client: { request } as never, transport: {}, close }),
        createConnectionId: () => "connection-1",
      })
      await controller.connect(
        { serverId: "server-1" },
        { sessionId: "session-1", signal: new AbortController().signal, notify: jest.fn() }
      )
      const send = (method: string, params?: Record<string, unknown>) =>
        controller.message(
          { connectionId: "connection-1", method, ...(params ? { params } : {}) },
          { sessionId: "session-1", notification: false }
        )
      return { request, close, send }
    }

    it.each([
      ["disabled", { ...server, enabled: false }],
      ["blocked", { ...server, trust: { state: "blocked" as const } }],
      ["deleted", undefined],
    ])("ends the connection once the server is %s", async (_label, revoked) => {
      let current: McpServer | undefined = server
      const { request, close, send } = await connected(() => current)
      await send("tools/list")
      current = revoked as McpServer | undefined
      await expect(send("tools/list")).rejects.toThrow()
      expect(request).toHaveBeenCalledTimes(1)
      expect(close).toHaveBeenCalledTimes(1)
      await expect(send("tools/list")).rejects.toThrow("Unknown MCP-over-ACP connection")
    })

    it("refuses the open client once the definition is edited, even if re-trusted", async () => {
      let current: McpServer = server
      const { request, close, send } = await connected(() => current)
      current = {
        ...server,
        revision: 2,
        config: { command: "new-server" },
        trust: { state: "trusted" },
      } as McpServer
      await expect(send("tools/call", { name: "read_file", arguments: {} })).rejects.toThrow(
        /changed since this connection opened/
      )
      expect(request).not.toHaveBeenCalled()
      expect(close).toHaveBeenCalledTimes(1)
    })

    it("refuses a tools/call for a tool a saved rule denies, keeping the connection", async () => {
      const restricted = { ...server, disallowedToolPatterns: ["write_*"] }
      const { request, close, send } = await connected(() => restricted)
      await expect(send("tools/call", { name: "write_file", arguments: {} })).rejects.toThrow(
        /denied by a saved rule/
      )
      await send("tools/call", { name: "read_file", arguments: {} })
      expect(request).toHaveBeenCalledTimes(1)
      expect(close).not.toHaveBeenCalled()
    })
  })
})

it("supports stateless ACP v1.24+ mcp/message with outcome carrier and ACP binding error codes", async () => {
  const request = jest
    .fn()
    .mockResolvedValueOnce({ tools: [{ name: "echo" }] })
    .mockRejectedValueOnce(Object.assign(new Error("Unknown tool"), { code: -32602 }))
  const close = jest.fn(async () => undefined)
  const controller = new CogniaAcpDynamicMcpController({
    getServer: async (id) => (id === "server-1" ? server : undefined),
    open: async () => ({ client: { request } as never, transport: {}, close }),
  })
  const notify = jest.fn()

  await expect(
    controller.statelessMessage(
      {
        serverId: "server-1",
        requestId: "mcp-req-1",
        method: "tools/list",
        sessionId: "session-1",
      },
      { sessionId: "session-1", notify }
    )
  ).resolves.toEqual({ result: { tools: [{ name: "echo" }] } })
  expect(close).toHaveBeenCalledTimes(1)

  // Inner MCP error is returned inside the `{ error }` carrier (outer ACP success).
  await expect(
    controller.statelessMessage(
      {
        serverId: "server-1",
        requestId: "mcp-req-2",
        method: "tools/call",
        params: { name: "missing" },
        sessionId: "session-1",
        toolCallId: "tc-1",
      },
      { sessionId: "session-1", toolCallId: "tc-1", notify }
    )
  ).resolves.toEqual({ error: { code: -32602, message: "Unknown tool" } })

  // Unknown server fails with outer ACP binding error -32002 (Resource not found).
  await expect(
    controller.statelessMessage(
      { serverId: "missing-server", requestId: "mcp-req-3", method: "tools/list" },
      { notify }
    )
  ).rejects.toMatchObject({ code: -32002 })
})

it("does not open a personal OAuth connection for an external engine", async () => {
  const { resolveMcpRuntimeCredential } = await import("@/lib/mcp/credential-resolver")
  const resolve = jest.mocked(resolveMcpRuntimeCredential)
  const open = jest.fn()
  resolve.mockRejectedValueOnce(new Error("external-engine"))
  const controller = new CogniaAcpDynamicMcpController({
    getServer: async () => ({ ...server, transport: "http", config: { url: "https://x" } }),
    open,
  })
  await expect(
    controller.connect(
      { serverId: server.id },
      { sessionId: "external", signal: new AbortController().signal, notify: jest.fn() }
    )
  ).rejects.toThrow("external-engine")
  expect(resolve).toHaveBeenLastCalledWith(expect.anything(), {
    credentialContext: { sessionId: "external", externalEngine: true },
  })
  expect(open).not.toHaveBeenCalled()
})
