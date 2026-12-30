/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"

const mockRows = jest.fn()
const mockServers = jest.fn()
const mockCatalog = jest.fn()
const mockDiscover = jest.fn()
const mockRouteListeners = new Set<() => void>()
let mockRevision = 1

jest.mock("@/lib/db/external-services", () => ({
  ...jest.requireActual("@/lib/db/external-services"),
  listServiceConnections: () => mockRows(),
  getServiceConnection: async () => (await mockRows())[0],
}))
jest.mock("@/lib/db/schema", () => ({
  getDb: () => ({ mcpServers: { bulkGet: (ids: string[]) => mockServers(ids) } }),
}))
jest.mock("@/lib/external-services/catalog", () => ({
  ...jest.requireActual("@/lib/external-services/catalog"),
  listExternalServices: () => mockCatalog(),
  getExternalServiceCatalogRevision: () => 1,
  subscribeExternalServiceCatalog: () => () => {},
}))
jest.mock("@/lib/mcp/discovery", () => ({
  discoverMcpServerViaSidecar: (...args: unknown[]) => mockDiscover(...args),
}))
jest.mock("@/lib/runtime/runtime-target-context", () => ({
  getRuntimeTargetContextRevision: () => mockRevision,
  subscribeRuntimeTargetContext: (fn: () => void) => {
    mockRouteListeners.add(fn)
    return () => mockRouteListeners.delete(fn)
  },
}))

import {
  __resetExternalServiceCatalogForTesting,
  registerExternalServices,
  listExternalCapabilities,
} from "@/lib/external-services/catalog"
import { useServiceViews } from "./use-service-views"

beforeEach(() => {
  mockRows.mockReset().mockResolvedValue([
    {
      id: "connection",
      pluginId: "figma-plugin",
      serviceId: "figma",
      providerId: "desktop",
      status: "pending",
      providerFingerprint: "fixture",
      providerRef: { kind: "mcp", serverId: "server" },
    },
  ])
  mockServers.mockReset().mockResolvedValue([
    {
      id: "server",
      name: "desktop",
      transport: "http",
      config: { url: "http://127.0.0.1:3845/mcp" },
      enabled: true,
      trust: { state: "trusted" },
      revision: 3,
      managedBy: {
        pluginId: "figma-plugin",
        serviceId: "figma",
        providerId: "desktop",
        specFingerprint: "fixture",
      },
    },
  ])
  mockCatalog.mockReset().mockReturnValue([
    {
      pluginId: "figma-plugin",
      definition: {
        id: "figma",
        label: "Figma",
        providers: [{ id: "desktop", kind: "mcp", priority: 1, surfaces: ["chat"] }],
      },
    },
  ])
  __resetExternalServiceCatalogForTesting()
  registerExternalServices("figma-plugin", [mockCatalog()[0].definition])
  mockCatalog.mockClear()
  mockDiscover.mockReset()
  mockRevision += 1
})

it("does no catalog or database work while its tab is inactive", async () => {
  const view = renderHook(() => useServiceViews(false))
  await waitFor(() => expect(view.result.current.loading).toBe(false))
  expect(mockRows).not.toHaveBeenCalled()
  expect(mockCatalog).not.toHaveBeenCalled()
  expect(mockRouteListeners.size).toBe(0)
  view.unmount()
})

it("joins only referenced servers and drops a late result after switching Host", async () => {
  const first = Promise.withResolvers<unknown>()
  mockDiscover.mockReturnValue(first.promise)
  const { result } = renderHook(() => useServiceViews(true, "local"))
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(mockServers).toHaveBeenCalledWith(["server"])
  const original = result.current.serviceViews[0].providers[0]
  act(() => {
    void result.current.testProvider(original)
  })
  await waitFor(() => expect(mockDiscover).toHaveBeenCalledTimes(1))
  act(() => {
    mockRevision++
    for (const f of mockRouteListeners) f()
  })
  expect(mockDiscover.mock.calls[0][1].aborted).toBe(true)
  await act(async () =>
    first.resolve({ ok: true, tools: [{ name: "test" }], resources: [], prompts: [] })
  )
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.serviceViews[0].connected).toBe(false)
  expect(result.current.serviceViews[0].providers[0].mcp?.state).toBe("untested")
  expect(listExternalCapabilities()).toEqual([])
})

it.each(["suspended", "resumed"])(
  "drops late capabilities when a %s connection has changed before live-query delivery",
  async (status) => {
    const response = Promise.withResolvers<unknown>()
    mockDiscover.mockReturnValue(response.promise)
    const { result } = renderHook(() => useServiceViews(true, "local"))
    await waitFor(() => expect(result.current.loading).toBe(false))
    const provider = result.current.serviceViews[0].providers[0]
    let running: Promise<void>
    act(() => {
      running = result.current.testProvider(provider)
    })
    await waitFor(() => expect(mockDiscover).toHaveBeenCalledTimes(1))
    mockRows.mockResolvedValue([
      {
        ...provider.connection,
        status: status === "suspended" ? "suspended" : "pending",
        updatedAt: "later",
      },
    ])
    await act(async () => {
      response.resolve({ ok: true, tools: [{ name: "old" }], resources: [], prompts: [] })
      await running
    })
    expect(listExternalCapabilities()).toEqual([])
    expect(result.current.serviceViews[0].connected).toBe(false)
  }
)

it("reports a failed read without claiming an empty service is connected", async () => {
  const error = new Error("Synthetic local store unavailable")
  mockRows.mockRejectedValueOnce(error)
  const { result } = renderHook(() => useServiceViews(true, "local"))
  await waitFor(() => expect(result.current.error).toBe(error))
  expect(result.current.serviceViews[0].connected).toBe(false)
  expect(mockServers).not.toHaveBeenCalled()
})

it("withdraws a previous success and aborts an in-flight refresh if local access disappears", async () => {
  mockDiscover.mockResolvedValueOnce({
    ok: true,
    tools: [{ name: "test" }],
    prompts: [],
    resources: [],
  })
  const { result, rerender } = renderHook(
    ({ local }) => useServiceViews(true, local ? "local" : "paired"),
    { initialProps: { local: true } }
  )
  await waitFor(() => expect(result.current.loading).toBe(false))
  const check = () => result.current.testProvider(result.current.serviceViews[0].providers[0])
  await act(check)
  expect(result.current.serviceViews[0].connected).toBe(true)
  rerender({ local: false })
  expect(result.current.serviceViews[0].connected).toBe(false)
  rerender({ local: true })
  expect(result.current.serviceViews[0].connected).toBe(false)

  const second = Promise.withResolvers<unknown>()
  mockDiscover.mockReturnValueOnce(second.promise)
  act(() => {
    void check()
  })
  await waitFor(() => expect(mockDiscover).toHaveBeenCalledTimes(2))
  rerender({ local: false })
  expect(mockDiscover.mock.calls[1][1].aborted).toBe(true)
  await act(async () =>
    second.resolve({ ok: true, tools: [{ name: "old" }], prompts: [], resources: [] })
  )
  rerender({ local: true })
  expect(result.current.serviceViews[0].connected).toBe(false)
})

it("keeps connected status and chat routes in step after success, empty discovery, and failure", async () => {
  const sample = { ok: true, tools: [{ name: "figma_context" }], prompts: [], resources: [] }
  mockDiscover
    .mockResolvedValueOnce(sample)
    .mockResolvedValueOnce({ ...sample, tools: [] })
    .mockResolvedValueOnce(sample)
    .mockResolvedValueOnce({ ...sample, ok: false })
  const { result } = renderHook(() => useServiceViews(true, "local"))
  await waitFor(() => expect(result.current.loading).toBe(false))
  const check = () => result.current.testProvider(result.current.serviceViews[0].providers[0])
  for (const expected of ["verified", "empty", "verified", "failed"]) {
    await act(check)
    const view = result.current.serviceViews[0]
    expect(view.providers[0].mcp?.state).toBe(expected)
    expect(view.connected).toBe(expected === "verified")
    expect(
      listExternalCapabilities({ surface: "chat" }).map((entry) => entry.capabilityId)
    ).toEqual(expected === "verified" ? ["figma_context"] : [])
  }
})
