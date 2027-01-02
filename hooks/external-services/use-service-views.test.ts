/** @jest-environment jsdom */

import "fake-indexeddb/auto"
import { act, renderHook, waitFor } from "@testing-library/react"

const mockRows = jest.fn()
const mockServers = jest.fn()
const mockCatalog = jest.fn()
const mockTest = jest.fn()
const mockReconcile = jest.fn()
const mockRouteListeners = new Set<() => void>()
let mockRevision = 1

jest.mock("@/lib/db/external-services", () => ({
  ...jest.requireActual("@/lib/db/external-services"),
  listServiceConnections: () => mockRows(),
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
  testMcpServer: (...args: unknown[]) => mockTest(...args),
}))
jest.mock("@/lib/external-services/lifecycle", () => ({
  reconcilePluginExternalServiceConnections: (...args: unknown[]) => mockReconcile(...args),
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({ plugins: { "figma-plugin": { manifest: { id: "figma-plugin" } } } }),
  },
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
  registerExternalCapabilities,
  registerExternalServices,
} from "@/lib/external-services/catalog"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { useServiceViews } from "./use-service-views"

/** What the shared test leaves in the catalog, and what it reports. */
function found(...names: string[]) {
  registerExternalCapabilities(
    "figma-plugin",
    "figma",
    "desktop",
    names.map((name) => ({
      pluginId: "figma-plugin",
      serviceId: "figma",
      providerId: "desktop",
      capabilityId: name,
      kind: "tool" as const,
      risk: "read" as const,
      policyKnown: true,
      surfaces: ["chat" as const],
    })),
    "replace"
  )
  return { ok: true }
}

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
  mockTest.mockReset()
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
  mockTest.mockReturnValue(first.promise)
  const { result } = renderHook(() => useServiceViews(true, "local"))
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(mockServers).toHaveBeenCalledWith(["server"])
  const original = result.current.serviceViews[0].providers[0]
  act(() => {
    void result.current.testProvider(original)
  })
  await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(1))
  act(() => {
    mockRevision++
    for (const f of mockRouteListeners) f()
  })
  expect(mockTest.mock.calls[0][1].signal.aborted).toBe(true)
  await act(async () => first.resolve({ ok: true }))
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.serviceViews[0].connected).toBe(false)
  expect(result.current.serviceViews[0].providers[0].mcp?.state).toBe("untested")
})

it("tests the saved server as the person at this computer and passes on a refusal", async () => {
  mockTest.mockResolvedValue({ ok: false, refusal: "identity-refused" })
  const { result } = renderHook(() => useServiceViews(true, "local"))
  await waitFor(() => expect(result.current.loading).toBe(false))
  await act(() => result.current.testProvider(result.current.serviceViews[0].providers[0]))
  expect(mockTest).toHaveBeenCalledWith(
    expect.objectContaining({ id: "server" }),
    expect.objectContaining({ credentialContext: { localAuthorization: LOCAL_PERSON_RUN } })
  )
  expect(result.current.serviceViews[0].providers[0].mcp).toMatchObject({
    state: "failed",
    refusal: "identity-refused",
  })
})

it("offers to set a deleted server up again, once the rows are read", async () => {
  mockRows.mockResolvedValue([])
  const { result } = renderHook(() => useServiceViews(true, "local"))
  expect(result.current.serviceViews[0].providers[0].action).toEqual({ kind: "none" })
  await waitFor(() => expect(result.current.loading).toBe(false))
  expect(result.current.serviceViews[0].providers[0].action).toEqual({ kind: "provision" })

  await act(() => result.current.provisionService("figma-plugin"))
  expect(mockReconcile).toHaveBeenCalledWith("figma-plugin", { id: "figma-plugin" })
  await expect(result.current.provisionService("gone")).rejects.toThrow(/not loaded/)
})

it("reports a failed read without claiming an empty service is connected", async () => {
  const error = new Error("Synthetic local store unavailable")
  mockRows.mockRejectedValueOnce(error)
  const { result } = renderHook(() => useServiceViews(true, "local"))
  await waitFor(() => expect(result.current.error).toBe(error))
  expect(result.current.serviceViews[0].connected).toBe(false)
  expect(mockServers).not.toHaveBeenCalled()
})

it("withdraws a previous success and aborts an in-flight refresh if local access disappears", async () => {
  mockTest.mockImplementationOnce(async () => found("test"))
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
  mockTest.mockReturnValueOnce(second.promise)
  act(() => {
    void check()
  })
  await waitFor(() => expect(mockTest).toHaveBeenCalledTimes(2))
  rerender({ local: false })
  expect(mockTest.mock.calls[1][1].signal.aborted).toBe(true)
  await act(async () => second.resolve({ ok: true }))
  rerender({ local: true })
  expect(result.current.serviceViews[0].connected).toBe(false)
})

it("follows what each test found", async () => {
  mockTest
    .mockImplementationOnce(async () => found("figma_context"))
    .mockImplementationOnce(async () => found())
    .mockImplementationOnce(async () => found("figma_context"))
    .mockResolvedValueOnce({ ok: false })
  const { result } = renderHook(() => useServiceViews(true, "local"))
  await waitFor(() => expect(result.current.loading).toBe(false))
  const check = () => result.current.testProvider(result.current.serviceViews[0].providers[0])
  for (const expected of ["verified", "empty", "verified", "failed"]) {
    await act(check)
    const view = result.current.serviceViews[0]
    expect(view.providers[0].mcp?.state).toBe(expected)
    expect(view.connected).toBe(expected === "verified")
  }
})
