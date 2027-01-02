/**
 * @jest-environment jsdom
 */

jest.mock("@cognia/logging", () => ({
  loggers: { mcp: { info: jest.fn(), error: jest.fn() } },
}))

jest.mock("@/lib/tauri", () => ({ isTauri: jest.fn(() => true) }))

let mockRows: unknown[] | undefined = []
jest.mock("dexie-react-hooks", () => ({ useLiveQuery: () => mockRows }))
jest.mock("@/lib/db/schema", () => ({ getDb: () => ({ mcpCapabilityCache: {} }) }))

const testMcpServer = jest.fn()
jest.mock("@/lib/mcp/discovery", () => ({
  testMcpServer: (...a: unknown[]) => testMcpServer(...a),
}))

import { act, renderHook, waitFor } from "@testing-library/react"
import { useMcpServerTools } from "./use-mcp-server-tools"
import { isTauri } from "@/lib/tauri"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import type { McpServer } from "@cognia/agent-config-types"

const mockIsTauri = isTauri as jest.Mock

const server = {
  id: "mcp_1",
  name: "fs",
  transport: "stdio",
  config: { command: "x" },
  enabled: true,
  createdAt: 0,
  updatedAt: 0,
} as McpServer

beforeEach(() => {
  mockIsTauri.mockReturnValue(true)
  mockRows = []
  testMcpServer.mockReset()
})

describe("useMcpServerTools", () => {
  it("reports an empty, never-discovered server", () => {
    const { result } = renderHook(() => useMcpServerTools(server))
    expect(result.current.tools).toEqual([])
    expect(result.current.discoveredAt).toBeNull()
    expect(result.current.loading).toBe(false)
  })

  it("flags the query as loading until the live query resolves", () => {
    mockRows = undefined
    const { result } = renderHook(() => useMcpServerTools(server))
    expect(result.current.loading).toBe(true)
  })

  it("takes the freshest cache row and sorts its tools by name", () => {
    mockRows = [
      {
        serverId: "mcp_1",
        updatedAt: 1,
        tools: [{ name: "stale" }],
        resources: [],
        prompts: [],
      },
      {
        serverId: "mcp_1",
        updatedAt: 2,
        tools: [{ name: "write_file" }, { name: "read_file", description: "r" }],
        resources: [
          { uri: "file://z", name: "Zebra" },
          { uri: "file://a", name: "Alpha", mimeType: "text/plain" },
        ],
        prompts: [
          { name: "zeta" },
          { name: "alpha", arguments: [{ name: "arg", required: true }] },
        ],
      },
    ]
    const { result } = renderHook(() => useMcpServerTools(server))
    expect(result.current.tools.map((t) => t.name)).toEqual(["read_file", "write_file"])
    expect(result.current.resources.map((r) => r.uri)).toEqual(["file://a", "file://z"])
    expect(result.current.prompts.map((p) => p.name)).toEqual(["alpha", "zeta"])
    expect(result.current.resourceCount).toBe(2)
    expect(result.current.promptCount).toBe(2)
    expect(result.current.discoveredAt).toBe(2)
  })

  it("keeps an expired row's tool names", () => {
    mockRows = [
      {
        serverId: "mcp_1",
        updatedAt: 5,
        expiresAt: 0,
        tools: [{ name: "still_known" }],
        resources: [],
        prompts: [],
      },
    ]
    // An expiry means "re-discover before connecting", not "forget the names";
    // dropping them would silently un-expand every glob deny rule.
    const { result } = renderHook(() => useMcpServerTools(server))
    expect(result.current.tools.map((t) => t.name)).toEqual(["still_known"])
  })

  it("runs the shared server test as the person at this computer", async () => {
    testMcpServer.mockResolvedValue({
      ok: true,
      toolCount: 1,
      tools: [{ name: "a" }],
      resources: [],
      prompts: [],
      durationMs: 1,
    })
    const { result } = renderHook(() => useMcpServerTools(server))
    await act(() => result.current.discover())
    expect(testMcpServer).toHaveBeenCalledWith(server, {
      credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
    })
    expect(result.current.error).toBeNull()
  })

  it("surfaces a failed discovery and scopes errors to serverId", async () => {
    testMcpServer.mockResolvedValue({
      ok: false,
      toolCount: 0,
      tools: [],
      resources: [],
      prompts: [],
      error: "spawn ENOENT",
      durationMs: 1,
    })
    const { result, rerender } = renderHook(({ s }: { s: McpServer }) => useMcpServerTools(s), {
      initialProps: { s: server },
    })
    await act(() => result.current.discover())
    await waitFor(() => expect(result.current.error).toBe("spawn ENOENT"))

    // Switching to another server clears the previous server's error without remounting.
    rerender({ s: { ...server, id: "mcp_2", name: "other" } })
    expect(result.current.error).toBeNull()
  })

  it("surfaces a thrown discovery", async () => {
    testMcpServer.mockRejectedValue(new Error("gateway down"))
    const { result } = renderHook(() => useMcpServerTools(server))
    await act(() => result.current.discover())
    await waitFor(() => expect(result.current.error).toBe("gateway down"))
  })

  it("explains a refusal in the user's language", async () => {
    testMcpServer.mockResolvedValue({ ok: false, error: "internal", refusal: "changed" })
    const { result } = renderHook(() => useMcpServerTools(server))
    await act(() => result.current.discover())
    await waitFor(() => expect(result.current.error).toMatch(/Test it again/))
  })

  it("does not ask a server whose service is off", async () => {
    const { result } = renderHook(() => useMcpServerTools(server, "paused"))
    expect(result.current).toMatchObject({ canDiscover: false, hold: "paused" })
    await act(() => result.current.discover())
    expect(testMcpServer).not.toHaveBeenCalled()
  })

  it("no-ops off the desktop", async () => {
    mockIsTauri.mockReturnValue(false)
    const { result } = renderHook(() => useMcpServerTools(server))
    expect(result.current.canDiscover).toBe(false)
    await act(() => result.current.discover())
    expect(testMcpServer).not.toHaveBeenCalled()
  })

  it("no-ops with no server", async () => {
    const { result } = renderHook(() => useMcpServerTools(undefined))
    expect(result.current.canDiscover).toBe(false)
    await act(() => result.current.discover())
    expect(testMcpServer).not.toHaveBeenCalled()
  })
})
