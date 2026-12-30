import { act, renderHook, waitFor } from "@testing-library/react"

import {
  __resetRemoteDesktopProvidersForTests,
  registerRemoteDesktopProvider,
} from "@/lib/remote-desktop/provider-registry"

import { useRemoteDesktopProviders } from "./use-remote-desktop-providers"

const mockReleaseView = jest.fn()
const mockRetainViews = jest.fn(() => mockReleaseView)
const mockBootProviders = jest.fn(async (_key: string) => {})
const mockActivateProviders = jest.fn(async (_event: string) => {})
jest.mock("@/lib/boot/capabilities", () => ({
  ensureBootCapability: (key: string) => mockBootProviders(key),
}))
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({
    handleActivationEvent: mockActivateProviders,
    retainActivationViews: mockRetainViews,
  }),
}))

it("activates the viewer again on a live companion target change", async () => {
  const { setActiveRuntimeTargetContext, clearActiveRuntimeTargetContext } =
    await import("@/lib/runtime/runtime-target-context")
  setActiveRuntimeTargetContext("acct_viewer", "mobile-companion")
  const page = renderHook(() => useRemoteDesktopProviders())
  try {
    await waitFor(() => expect(mockActivateProviders).toHaveBeenCalledTimes(1))
    act(() => setActiveRuntimeTargetContext("acct_viewer", "host-2"))
    await waitFor(() => expect(mockActivateProviders).toHaveBeenCalledTimes(2))
    expect(mockBootProviders).toHaveBeenCalledTimes(2)
    expect(mockRetainViews).toHaveBeenCalledTimes(2)
    expect(mockRetainViews).toHaveBeenCalledWith("onView:remote-desktop")
    expect(mockReleaseView).toHaveBeenCalledTimes(1)
  } finally {
    page.unmount()
    clearActiveRuntimeTargetContext()
  }
})

afterEach(() => {
  jest.clearAllMocks()
  __resetRemoteDesktopProvidersForTests()
})

describe("useRemoteDesktopProviders", () => {
  it("waits for boot before activating providers, and skips activation after leaving", async () => {
    const gate = Promise.withResolvers<void>()
    mockBootProviders.mockReturnValueOnce(gate.promise)
    const { result, unmount } = renderHook(() => useRemoteDesktopProviders())
    expect(result.current.loading).toBe(true)
    expect(mockBootProviders).toHaveBeenCalledWith("plugin-runtime")
    expect(mockActivateProviders).not.toHaveBeenCalled()
    unmount()
    await act(async () => gate.resolve())
    expect(mockActivateProviders).not.toHaveBeenCalled()
  })

  it("keeps provider activation on the settled Host across a same-route rebind", async () => {
    const { runRuntimeTargetTransition } = await import("@/lib/runtime/runtime-target-lifecycle")
    const page = renderHook(() => useRemoteDesktopProviders())
    await waitFor(() => expect(page.result.current.loading).toBe(false))
    const gate = Promise.withResolvers<void>()
    let transition: Promise<void>
    try {
      act(() => {
        transition = runRuntimeTargetTransition(() => gate.promise)
      })
      expect(mockReleaseView).toHaveBeenCalledTimes(1)
      expect(mockBootProviders).toHaveBeenCalledTimes(1)
      expect(page.result.current.loading).toBe(true)
      await act(async () => {
        gate.resolve()
        await transition
      })
      await waitFor(() => expect(mockActivateProviders).toHaveBeenCalledTimes(2))
      expect(page.result.current.loading).toBe(false)
    } finally {
      gate.resolve()
      page.unmount()
    }
  })

  it("starts a new request when a failed viewer is reopened on the same route", async () => {
    mockBootProviders.mockRejectedValueOnce(new Error("boot failed"))
    const page = renderHook((active) => useRemoteDesktopProviders(active), { initialProps: true })
    await waitFor(() => expect(page.result.current.failed).toBe(true))
    page.rerender(false)
    expect(page.result.current.failed).toBe(false)
    page.rerender(true)
    expect(page.result.current.loading).toBe(true)
    expect(page.result.current.failed).toBe(false)
    await waitFor(() => expect(page.result.current.loading).toBe(false))
    expect(mockActivateProviders).toHaveBeenCalledTimes(1)
  })

  it("does not load plugins for an unreachable viewer", () => {
    const { result } = renderHook(() => useRemoteDesktopProviders(false))
    expect(result.current.loading).toBe(false)
    expect(mockBootProviders).not.toHaveBeenCalled()
  })

  it("distinguishes failed boot from a missing provider", async () => {
    mockBootProviders.mockRejectedValueOnce(new Error("boot failed"))
    const { result } = renderHook(() => useRemoteDesktopProviders())
    await waitFor(() => expect(result.current.failed).toBe(true))
    expect(result.current.loading).toBe(false)
  })

  it("follows registrations and disposals", async () => {
    const { result } = renderHook(() => useRemoteDesktopProviders())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(mockActivateProviders).toHaveBeenCalledWith("onView:remote-desktop")
    expect(result.current.providers).toHaveLength(0)
    let dispose = () => {}
    act(() => {
      dispose = registerRemoteDesktopProvider({
        providerId: "p.vnc",
        pluginId: "p",
        firstParty: true,
        definition: {
          id: "vnc",
          name: "VNC",
          integrationMode: "embedded",
          adapter: "vnc",
          defaultPort: 5900,
          capabilities: { viewOnlyPassword: true },
          viewer: { kind: "react", component: () => null },
        },
      })
    })
    expect(result.current.providers.map((entry) => entry.providerId)).toEqual(["p.vnc"])
    act(() => dispose())
    expect(result.current.providers).toHaveLength(0)
  })
})
