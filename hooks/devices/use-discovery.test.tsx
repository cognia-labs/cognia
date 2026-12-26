/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { readKeyOf } from "@/lib/devices/discovery-view"
import type { DiscoveryOverview, DiscoverySource } from "@/lib/plugin/discovery/protocol"
import { usePluginStore } from "@/stores/plugin-runtime"

const mockOverview = jest.fn()
const mockRecords = jest.fn()
jest.mock("@/lib/plugin/discovery/client", () => ({
  readDiscovery: (...args: unknown[]) => mockOverview(...args),
  readDiscoveryRecordsOf: (...args: unknown[]) => mockRecords(...args),
}))

import { useDiscoveryOverview, useDiscoveryReads } from "./use-discovery"

const read = (readId: string, contactsOtherMachines = false) => ({
  sourceId: "s",
  readId,
  label: readId,
  records: [],
  contactsOtherMachines,
})
const source = (change: Partial<DiscoverySource> = {}): DiscoverySource => ({
  pluginId: "demo",
  pluginName: "Demo",
  declarationId: "tool",
  endpointId: "one",
  kind: "program",
  label: "Tool",
  target: "/bin/tool",
  state: "ready",
  isThisHost: true,
  reads: [read("all"), read("far", true)],
  actions: [],
  ...change,
})
const overview = (...sources: DiscoverySource[]): DiscoveryOverview => ({
  platform: "macos",
  supported: true,
  kinds: [],
  sources,
})
const signalOf = (call: number): AbortSignal => mockRecords.mock.calls[call][2].signal

beforeEach(() => {
  mockOverview.mockReset().mockResolvedValue(overview())
  mockRecords.mockReset().mockResolvedValue({ records: [], complete: true })
  usePluginStore.setState({ plugins: {} })
})

describe("useDiscoveryOverview", () => {
  it("asks once for a Host, again when told, and not for a row without one", async () => {
    const { result, rerender } = renderHook(
      ({ host }: { host: string | null | undefined }) => useDiscoveryOverview(host),
      { initialProps: { host: undefined as string | null | undefined } }
    )
    expect(mockOverview).not.toHaveBeenCalled()
    rerender({ host: "a" })
    await waitFor(() => expect(result.current.overview).toEqual(overview()))
    expect(mockOverview).toHaveBeenCalledWith("a", { op: "overview", locale: expect.any(String) })
    act(() => result.current.reload())
    await waitFor(() => expect(mockOverview).toHaveBeenCalledTimes(2))
  })

  it("never shows the answer of the Host before", async () => {
    let answerA: (value: DiscoveryOverview) => void = () => undefined
    mockOverview.mockImplementation((host) =>
      host === "a" ? new Promise((resolve) => (answerA = resolve)) : Promise.resolve(overview())
    )
    const { result, rerender } = renderHook(({ host }) => useDiscoveryOverview(host), {
      initialProps: { host: "a" },
    })
    rerender({ host: "b" })
    await waitFor(() => expect(result.current.overview).toEqual(overview()))
    await act(async () => answerA(overview(source())))
    expect(result.current.overview?.sources).toEqual([])
  })

  it("has nothing for a Host that refuses, and keeps the last answer when a later one fails", async () => {
    mockOverview.mockRejectedValueOnce(new Error("refused"))
    const { result } = renderHook(() => useDiscoveryOverview("a"))
    await waitFor(() => expect(mockOverview).toHaveBeenCalledTimes(1))
    expect(result.current.overview).toBeNull()
    act(() => result.current.reload())
    await waitFor(() => expect(result.current.overview).not.toBeNull())
    mockOverview.mockRejectedValueOnce(new Error("offline"))
    await act(async () => result.current.reload())
    expect(result.current.overview).not.toBeNull()
  })

  it("asks this desktop again when a plugin with an endpoint starts", async () => {
    renderHook(() => useDiscoveryOverview(null))
    await waitFor(() => expect(mockOverview).toHaveBeenCalledTimes(1))
    const start = (id: string, endpoints: unknown[]) =>
      act(() =>
        usePluginStore.setState(({ plugins }) => ({
          plugins: {
            ...plugins,
            [id]: { status: "enabled", manifest: { id, version: "1.0.0", endpoints } } as never,
          },
        }))
      )
    start("plain", [])
    expect(mockOverview).toHaveBeenCalledTimes(1)
    start("demo", [{ id: "tool" }])
    await waitFor(() => expect(mockOverview).toHaveBeenCalledTimes(2))
  })
})

describe("useDiscoveryReads", () => {
  const own = source()
  const key = readKeyOf(own, own.reads[0])
  const far = readKeyOf(own, own.reads[1])

  it("reads what may start by itself, and the rest only on a click", async () => {
    const seen = overview(own, source({ endpointId: "off", state: "missing" }))
    const { result } = renderHook(() => useDiscoveryReads("a", seen))
    await waitFor(() => expect(result.current.states.get(key)?.loading).toBe(false))
    expect(mockRecords).toHaveBeenCalledTimes(1)
    expect(mockRecords.mock.calls[0]).toEqual([
      "a",
      { pluginId: "demo", endpointId: "one", sourceId: "s", readId: "all" },
      { locale: "en", refresh: false, signal: expect.any(AbortSignal) },
    ])
    await act(async () => result.current.start(own, own.reads[1]))
    expect(result.current.states.get(far)?.answer).toBeDefined()
    await act(async () => result.current.refreshAll())
    expect(mockRecords).toHaveBeenCalledTimes(3)
    expect(mockRecords.mock.calls[2][2].refresh).toBe(true)
  })

  it("keeps the last rows while it reads again and when that fails", async () => {
    const answer = { records: [], complete: true, readAt: 1 }
    mockRecords.mockResolvedValueOnce(answer)
    const seen = overview(own)
    const { result } = renderHook(() => useDiscoveryReads("a", seen))
    await waitFor(() => expect(result.current.states.get(key)?.answer).toBe(answer))
    mockRecords.mockRejectedValueOnce(new Error("offline"))
    act(() => result.current.refresh(own))
    expect(result.current.states.get(key)).toMatchObject({ loading: true, answer })
    await waitFor(() =>
      expect(result.current.states.get(key)).toEqual({ loading: false, failed: true, answer })
    )
  })

  it("lets only the newest read land", async () => {
    let first: (value: unknown) => void = () => undefined
    mockRecords.mockImplementationOnce(() => new Promise((resolve) => (first = resolve)))
    const newest = { records: [], complete: true, readAt: 2 }
    mockRecords.mockResolvedValueOnce(newest)
    const seen = overview(own)
    const { result } = renderHook(() => useDiscoveryReads("a", seen))
    await act(async () => result.current.refresh(own))
    await act(async () => first({ records: [], complete: true, readAt: 1 }))
    expect(result.current.states.get(key)?.answer).toBe(newest)
  })

  it("stops its reads when the page goes", async () => {
    mockRecords.mockImplementation(() => new Promise(() => undefined))
    const seen = overview(own)
    const { unmount } = renderHook(() => useDiscoveryReads("a", seen))
    await waitFor(() => expect(mockRecords).toHaveBeenCalled())
    expect(signalOf(0).aborted).toBe(false)
    unmount()
    expect(signalOf(0).aborted).toBe(true)
  })
})
