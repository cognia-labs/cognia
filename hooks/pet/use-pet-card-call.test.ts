/** @jest-environment jsdom */
import { act, renderHook, waitFor } from "@testing-library/react"
import { isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import { LiveVoiceCallError } from "@/lib/runtime/live-voice-call"
import type { LiveVoiceCallUpdate } from "@/lib/voice/live/call"
import type { ConnectLiveVoiceCallOptions } from "@/lib/voice/live/call-client"
import type { LiveVoiceController } from "@/lib/voice/live/controller"
import { createInitialLiveVoiceState, type LiveVoiceState } from "@/lib/voice/live/reducer"
import { usePetCardCall, type PetCardCallOptions } from "./use-pet-card-call"

const missing = { history: false, tools: false, droppedTools: 0, contextTruncated: false }

function fakeController() {
  let state: LiveVoiceState = { ...createInitialLiveVoiceState(), phase: "listening" }
  const listeners = new Set<() => void>()
  const controller = {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    getSnapshot: () => state,
    subscribeInputLevel: () => () => {},
    getInputLevelSnapshot: () => 0.5,
    getToolRecords: () => [],
    settleTurns: jest.fn(),
    setMuted: jest.fn(),
    beginPushToTalk: jest.fn(),
    endPushToTalk: jest.fn(),
    cancelPushToTalk: jest.fn(),
    retry: jest.fn(async () => undefined),
    stop: jest.fn(async () => undefined),
    silence: jest.fn(),
  }
  const set = (next: Partial<LiveVoiceState>) => {
    state = { ...state, ...next }
    for (const listener of listeners) listener()
  }
  return { controller, set }
}

function setup(over: Partial<PetCardCallOptions> = {}) {
  const live = fakeController()
  const request = jest.fn(async (_kind: string, _body?: unknown) => ({}))
  const listeners = new Set<(callId: string, update: LiveVoiceCallUpdate) => void>()
  let connecting: ConnectLiveVoiceCallOptions | null = null
  const options: PetCardCallOptions = {
    request: request as never,
    subscribeCall: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    conversationId: "s1",
    onFailed: jest.fn(),
    onUnsaved: jest.fn(),
    connect: jest.fn(async (opts: ConnectLiveVoiceCallOptions) => {
      connecting = opts
      opts.onController(live.controller as unknown as LiveVoiceController)
      return { missing }
    }),
    ...over,
  }
  const view = renderHook(() => usePetCardCall(options))
  const sent = (kind: string) =>
    request.mock.calls.filter(([name]) => name === kind).map(([, body]) => body as never)
  return {
    ...live,
    options,
    request,
    sent,
    view,
    call: () => view.result.current,
    publish: (update: LiveVoiceCallUpdate) => {
      const { callId } = sent("callReport")[0] as { callId: string }
      for (const listener of [...listeners]) listener(callId, update)
    },
    connecting: () => connecting!,
  }
}

const turn = { id: "t1", role: "user" as const, text: "Hi" }

it("runs a call: phases to the main window, each turn saved, all of it at the end", async () => {
  const t = setup()
  expect(t.call().active).toBe(false)
  await act(async () => t.call().start())
  expect(t.call()).toMatchObject({ active: true, inputLevel: 0.5, missing })
  expect(isLiveVoiceFocusActive()).toBe(true)
  expect(t.sent("callReport")).toEqual([
    expect.objectContaining({ report: { kind: "phase", phase: "listening" } }),
  ])
  await act(async () => t.set({ turns: [turn], phase: "thinking" }))
  expect(t.sent("callSave")).toEqual([
    expect.objectContaining({ transcript: { turns: [turn], tools: [] } }),
  ])
  await act(async () => t.call().hangUp())
  expect(t.controller.stop).toHaveBeenCalled()
  expect(t.sent("callEnd")).toEqual([
    expect.objectContaining({ transcript: { turns: [turn], tools: [] } }),
  ])
  expect(t.connecting().signal.aborted).toBe(true)
  expect(t.call().active).toBe(false)
  expect(isLiveVoiceFocusActive()).toBe(false)
  expect(t.options.onFailed).not.toHaveBeenCalled()
})

it("drives the controls", async () => {
  const t = setup()
  await act(async () => t.call().start())
  act(() => {
    t.call().start()
    t.call().toggleMute()
    t.call().pushToTalk("begin")
    t.call().pushToTalk("end")
    t.call().pushToTalk("cancel")
    t.call().retry()
  })
  expect(t.options.connect).toHaveBeenCalledTimes(1)
  expect(t.controller.setMuted).toHaveBeenCalledWith(true)
  expect(t.controller.beginPushToTalk).toHaveBeenCalled()
  expect(t.controller.endPushToTalk).toHaveBeenCalled()
  expect(t.controller.cancelPushToTalk).toHaveBeenCalled()
  expect(t.controller.retry).toHaveBeenCalled()
})

it("says why a call did not start, and tells the main window to let go", async () => {
  const connect = jest.fn(async () => {
    throw new LiveVoiceCallError("authentication")
  })
  const t = setup({ connect })
  await act(async () => t.call().start())
  expect(t.options.onFailed).toHaveBeenCalledWith("authentication")
  expect(t.call().active).toBe(false)
  expect(t.sent("callEnd")).toHaveLength(1)
  connect.mockRejectedValueOnce(new Error("odd") as never)
  await act(async () => t.call().start())
  expect(t.options.onFailed).toHaveBeenLastCalledWith("provider-error")
})

it("ends with the main window's call, asking nothing more of it", async () => {
  const t = setup()
  await act(async () => t.call().start())
  await act(async () => t.publish({ kind: "ended", code: "conversation-changed" }))
  expect(t.options.onFailed).toHaveBeenCalledWith("conversation-changed")
  expect(t.controller.stop).toHaveBeenCalled()
  expect(t.sent("callEnd")).toHaveLength(0)
})

it("offers a retry when the call could not be saved", async () => {
  const t = setup()
  await act(async () => t.call().start())
  await act(async () => t.set({ turns: [turn] }))
  t.request.mockImplementation(async (kind) => {
    if (kind === "callEnd") throw new Error("quota")
    return {}
  })
  await act(async () => t.call().hangUp())
  await waitFor(() => expect(t.options.onUnsaved).toHaveBeenCalledTimes(1))
  t.request.mockResolvedValue({})
  const retry = (t.options.onUnsaved as jest.Mock).mock.calls[0][0] as () => void
  await act(async () => retry())
  expect(t.sent("callEnd")).toHaveLength(2)
  expect(t.sent("callEnd")[1]).toMatchObject({ transcript: { turns: [turn] } })
  expect(t.options.onUnsaved).toHaveBeenCalledTimes(1)
})

it("keeps what was only complete when the call ended", async () => {
  const t = setup()
  await act(async () => t.call().start())
  t.controller.settleTurns.mockImplementation(() => t.set({ turns: [turn] }))
  // A controller that has stopped holds nothing any more.
  t.controller.stop.mockImplementation(async () => void t.set({ turns: [] }))
  await act(async () => t.call().hangUp())
  expect(t.sent("callEnd")[0]).toMatchObject({ transcript: { turns: [turn] } })
})

it("hangs up when the conversation leaves the card", async () => {
  const t = setup()
  await act(async () => t.call().start())
  t.view.unmount()
  expect(t.controller.stop).toHaveBeenCalled()
  expect(t.sent("callEnd")).toHaveLength(1)
  expect(isLiveVoiceFocusActive()).toBe(false)
})

it("stops the voice here and tells the main window to stop the rest", async () => {
  const t = setup()
  await act(async () => t.call().start())
  act(() => t.call().stop())
  expect(t.controller.silence).toHaveBeenCalledTimes(1)
  expect(t.sent("callReport").at(-1)).toMatchObject({ report: { kind: "stop" } })
  expect(t.call().active).toBe(true)
})

it("follows the call's tasks while it lasts", async () => {
  const t = setup()
  await act(async () => t.call().start())
  expect(t.call().tasks).toBeNull()
  act(() => t.publish({ kind: "tasks", tasks: { total: 2, asking: 1 } }))
  expect(t.call().tasks).toEqual({ total: 2, asking: 1 })
  act(() => t.publish({ kind: "tasks", tasks: { total: 0, asking: 0 } }))
  expect(t.call().tasks).toBeNull()
  act(() => t.publish({ kind: "tasks", tasks: { total: 1, asking: 0 } }))
  await act(async () => t.call().hangUp())
  expect(t.call().tasks).toBeNull()
})

it("knows the window for desktop tasks for as long as the call goes on", async () => {
  const { view, call, publish, set } = setup()
  act(() => view.result.current.start())
  await waitFor(() => expect(call().active).toBe(true))
  act(() => set({ phase: "listening" }))
  expect(call().desktop).toBeNull()
  act(() => publish({ kind: "desktop", window: null }))
  expect(call().desktop).toEqual({ window: null })
  act(() => publish({ kind: "desktop", window: "Notes" }))
  expect(call().desktop).toEqual({ window: "Notes" })
  act(() => call().hangUp())
  expect(call().desktop).toBeNull()
})
