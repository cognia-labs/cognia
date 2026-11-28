/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"

import { remoteEventResyncCoordinator } from "@/lib/tauri/resync-coordinator"

import { __resetHostStartupStatusForTesting, useHostStartupStatus } from "./use-host-startup-status"

type Handler = (payload: unknown) => void

interface FakeTransport {
  call: jest.Mock
  subscribe: jest.Mock
  onConnectionStateChange: jest.Mock
  handlers: Map<string, Set<Handler>>
  stateHandlers: Set<(state: string) => void>
}

function fakeTransport(): FakeTransport {
  const handlers = new Map<string, Set<Handler>>()
  const stateHandlers = new Set<(state: string) => void>()
  return {
    handlers,
    stateHandlers,
    call: jest.fn(),
    subscribe: jest.fn((event: string, handler: Handler) => {
      const set = handlers.get(event) ?? new Set<Handler>()
      set.add(handler)
      handlers.set(event, set)
      return () => set.delete(handler)
    }),
    onConnectionStateChange: jest.fn((handler: (state: string) => void) => {
      stateHandlers.add(handler)
      return () => stateHandlers.delete(handler)
    }),
  }
}

const mockTransport: { current: FakeTransport } = { current: fakeTransport() }
const mockSwapHandlers = new Set<() => void>()
jest.mock("@/lib/tauri/transport-instance", () => ({
  get transport() {
    return mockTransport.current
  },
  onTransportChange: (handler: () => void) => {
    mockSwapHandlers.add(handler)
    return () => mockSwapHandlers.delete(handler)
  },
}))

const EVENT = "recovery://startup-changed"
const decision = {
  bootId: "",
  revision: 1,
  mode: "normal",
  skipUserPlugins: false,
  plugins: [],
  replaysHeld: false,
}
const answer = (revision: number) => ({
  revision,
  untrusted: false,
  next: { ...decision, revision },
  plugins: {},
})

function emit(transport: FakeTransport, event: string) {
  for (const handler of transport.handlers.get(event) ?? []) handler({})
}

describe("useHostStartupStatus", () => {
  beforeEach(() => {
    __resetHostStartupStatusForTesting()
    mockSwapHandlers.clear()
    mockTransport.current = fakeTransport()
  })

  it("reads and subscribes nothing off a paired client", async () => {
    const { result } = renderHook(() => useHostStartupStatus(false))
    await act(async () => {})
    expect(result.current).toEqual({ status: null, loaded: false, unavailable: null, error: null })
    expect(mockTransport.current.call).not.toHaveBeenCalled()
    expect(mockTransport.current.subscribe).not.toHaveBeenCalled()
  })

  it("shares one read and reads again when the Host says its start changed", async () => {
    const transport = mockTransport.current
    transport.call.mockResolvedValueOnce(answer(1)).mockResolvedValueOnce(answer(2))
    const first = renderHook(() => useHostStartupStatus(true))
    const second = renderHook(() => useHostStartupStatus(true))
    await waitFor(() => expect(first.result.current.status?.revision).toBe(1))
    expect(second.result.current.status?.revision).toBe(1)
    expect(transport.call).toHaveBeenCalledTimes(1)
    expect(transport.call).toHaveBeenCalledWith("recovery_startup_status", {})
    expect(transport.subscribe).toHaveBeenCalledTimes(1)

    act(() => emit(transport, EVENT))
    await waitFor(() => expect(first.result.current.status?.revision).toBe(2))
    expect(second.result.current.status?.revision).toBe(2)

    first.unmount()
    second.unmount()
    expect(transport.handlers.get(EVENT)?.size).toBe(0)
  })

  it("reads again when the link comes back, a gap is resynced, or the transport is replaced", async () => {
    const transport = mockTransport.current
    transport.call.mockResolvedValue(answer(1))
    const { result } = renderHook(() => useHostStartupStatus(true))
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(transport.call).toHaveBeenCalledTimes(1)

    act(() => {
      for (const handler of transport.stateHandlers) handler("reconnecting")
    })
    act(() => {
      for (const handler of transport.stateHandlers) handler("connected")
    })
    await waitFor(() => expect(transport.call).toHaveBeenCalledTimes(2))

    await act(() => remoteEventResyncCoordinator.resolve(["recovery"]))
    expect(transport.call).toHaveBeenCalledTimes(3)

    const replacement = fakeTransport()
    replacement.call.mockResolvedValue(answer(5))
    mockTransport.current = replacement
    act(() => {
      for (const handler of mockSwapHandlers) handler()
    })
    await waitFor(() => expect(result.current.status?.revision).toBe(5))
    expect(replacement.subscribe).toHaveBeenCalledWith(EVENT, expect.any(Function))
    expect(transport.handlers.get(EVENT)?.size).toBe(0)
  })

  it("says why a Host cannot report, and keeps the last read when it cannot be reached", async () => {
    const transport = mockTransport.current
    transport.call
      .mockResolvedValueOnce(answer(3))
      .mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "network" }))
      .mockRejectedValueOnce(Object.assign(new Error("old"), { code: "unknown_command" }))
    const { result } = renderHook(() => useHostStartupStatus(true))
    await waitFor(() => expect(result.current.status?.revision).toBe(3))

    act(() => emit(transport, EVENT))
    await waitFor(() => expect(result.current.error).toContain("offline"))
    expect(result.current.status?.revision).toBe(3)

    act(() => emit(transport, EVENT))
    await waitFor(() => expect(result.current.unavailable).toBe("outdated"))
    expect(result.current.status).toBeNull()
  })
})
