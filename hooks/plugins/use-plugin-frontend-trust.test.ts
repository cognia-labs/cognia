/**
 * @jest-environment jsdom
 */

import { act, renderHook, waitFor } from "@testing-library/react"

let mockOnHost = true
jest.mock("@/lib/plugin/core/mirrored-client", () => ({
  isMirroredPluginClient: () => mockOnHost,
}))

type Route = { kind: "host" } | { kind: "blocked"; reason: string }
let mockRoute: Route = { kind: "host" }
jest.mock("./use-plugin-package-route", () => ({
  usePluginPackageRoute: () => ({
    route: mockRoute,
    blockedText: mockRoute.kind === "blocked" ? mockRoute.reason : null,
  }),
}))
// A new function on every render, as the real one has when its texts reload.
jest.mock("./use-plugin-error-message", () => ({
  usePluginErrorMessage: () => (error: unknown) => `told: ${(error as Error).message}`,
}))

const mockLocalTrust = new Map<string, boolean>()
const mockSetLocal = jest.fn(async (_id: string, _next: boolean) => {})
jest.mock("@/lib/plugin/core/manager", () => ({
  getPluginManager: () => ({
    isFrontendTrusted: (id: string) => mockLocalTrust.get(id) ?? false,
    setFrontendTrust: (id: string, next: boolean) => mockSetLocal(id, next),
  }),
}))

const mockRead = jest.fn<Promise<boolean>, [string]>()
const mockSet = jest.fn<Promise<boolean>, [string, boolean]>()
jest.mock("@/lib/plugin/lifecycle/paired-host-packages", () => ({
  readFrontendTrustOnHost: (id: string) => mockRead(id),
  setFrontendTrustOnHost: (id: string, next: boolean) => mockSet(id, next),
}))

import { PluginInstallCancelledError } from "@/lib/plugin/lifecycle/install-cancellation"

import { usePluginFrontendTrust } from "./use-plugin-frontend-trust"

beforeEach(() => {
  jest.clearAllMocks()
  mockLocalTrust.clear()
  mockOnHost = true
  mockRoute = { kind: "host" }
  mockRead.mockResolvedValue(false)
  mockSet.mockImplementation(async (_id, next) => next)
})

describe("on this machine", () => {
  beforeEach(() => {
    mockOnHost = false
  })

  it("answers from this machine's list and changes it, without asking a Host", () => {
    mockLocalTrust.set("a", true)
    const { result } = renderHook(() => usePluginFrontendTrust("a", true))
    expect(result.current).toMatchObject({ trusted: true, onHost: false, blockedText: null })
    act(() => result.current.setTrusted(false))
    expect(mockSetLocal).toHaveBeenCalledWith("a", false)
    expect(result.current.trusted).toBe(false)
    expect(mockRead).not.toHaveBeenCalled()
    expect(mockSet).not.toHaveBeenCalled()
  })
})

describe("on a paired device", () => {
  it("does not know until the Host answers, then holds what the Host said", async () => {
    mockRead.mockResolvedValue(true)
    const { result } = renderHook(() => usePluginFrontendTrust("a", true))
    expect(result.current).toMatchObject({ trusted: null, onHost: true })
    await waitFor(() => expect(result.current.trusted).toBe(true))
    expect(mockRead).toHaveBeenCalledTimes(1)
  })

  it("is pending while the Host decides and takes the Host's answer", async () => {
    const { result } = renderHook(() => usePluginFrontendTrust("a", true))
    await waitFor(() => expect(result.current.trusted).toBe(false))
    let answer: (trusted: boolean) => void = () => {}
    mockSet.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    act(() => result.current.setTrusted(true))
    expect(result.current).toMatchObject({ pending: true, trusted: false })
    await act(async () => answer(true))
    expect(result.current).toMatchObject({ pending: false, trusted: true, error: null })
  })

  it("says why a change failed and keeps what the Host holds", async () => {
    const { result } = renderHook(() => usePluginFrontendTrust("a", true))
    await waitFor(() => expect(result.current.trusted).toBe(false))
    mockSet.mockRejectedValue(new Error("refused"))
    await act(async () => result.current.setTrusted(true))
    expect(result.current).toMatchObject({ trusted: false, pending: false, error: "told: refused" })
  })

  it("treats a closed approval as no failure", async () => {
    const { result } = renderHook(() => usePluginFrontendTrust("a", true))
    await waitFor(() => expect(result.current.trusted).toBe(false))
    mockSet.mockRejectedValue(new PluginInstallCancelledError())
    await act(async () => result.current.setTrusted(true))
    expect(result.current).toMatchObject({ trusted: false, pending: false, error: null })
  })

  it.each([
    ["notAllowed", 1],
    ["offline", 0],
  ])("reads the Host's trust when this device is %s: %i time(s)", async (reason, reads) => {
    mockRoute = { kind: "blocked", reason }
    const { result } = renderHook(() => usePluginFrontendTrust("a", true))
    await act(async () => {})
    expect(mockRead).toHaveBeenCalledTimes(reads)
    expect(result.current.blockedText).toBe(reason)
  })

  it("asks nothing for a plugin that needs no trust", async () => {
    const { result } = renderHook(() => usePluginFrontendTrust("a", false))
    await act(async () => {})
    expect(mockRead).not.toHaveBeenCalled()
    expect(result.current.trusted).toBeNull()
  })

  it("never shows one plugin's answer for another", async () => {
    mockRead.mockImplementation(async (id) => {
      if (id === "b") throw new Error("no answer for b")
      return true
    })
    const { result, rerender } = renderHook(({ id }) => usePluginFrontendTrust(id, true), {
      initialProps: { id: "a" },
    })
    await waitFor(() => expect(result.current.trusted).toBe(true))
    let answer: (trusted: boolean) => void = () => {}
    mockSet.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    act(() => result.current.setTrusted(false))

    rerender({ id: "b" })
    expect(result.current).toMatchObject({ trusted: null, pending: false })
    await waitFor(() => expect(result.current.error).toBe("told: no answer for b"))
    await act(async () => answer(false))
    expect(result.current).toMatchObject({ trusted: null, error: "told: no answer for b" })
  })
})
