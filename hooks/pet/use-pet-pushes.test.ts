/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

const engine = {
  activity: jest.fn(),
  tick: jest.fn(async () => {}),
  taskDue: jest.fn(async () => {}),
}
jest.mock("@/lib/pet/push/engine", () => ({ createPetPushEngine: () => engine }))
jest.mock("@/lib/pet/push/live", () => ({ petPushDeps: {} }))
let due: ((event: { taskId: string }) => void) | null = null
const stopDue = jest.fn()
jest.mock("@/lib/scheduler/daemon-bridge", () => ({
  listenTaskDue: async (handler: typeof due) => {
    due = handler
    return stopDue
  },
}))
let card: ((open: boolean) => void) | null = null
const stopCard = jest.fn()
jest.mock("@/lib/tauri/pet-card-window", () => ({
  onPetCardVisibility: (handler: typeof card) => {
    card = handler
    return stopCard
  },
}))
jest.mock("@/stores/chat/chat-store", () => {
  const { create } = jest.requireActual<typeof import("zustand")>("zustand")
  return { useChatStore: create(() => ({ sessions: {} as Record<string, { status: string }> })) }
})

import { useChatStore } from "@/stores/chat/chat-store"
import { usePetPushes } from "./use-pet-pushes"

let now = 100_000
const deps = {
  now: () => now,
  conversationId: () => "c1",
  isBusy: (id: string) => useChatStore.getState().sessions[id]?.status === "streaming",
} as never
const status = (id: string, value: string) =>
  act(() => useChatStore.setState({ sessions: { [id]: { status: value } } } as never))

beforeEach(() => {
  jest.useFakeTimers()
  jest.clearAllMocks()
  now += 60_000
})
afterEach(() => jest.useRealTimers())

describe("usePetPushes", () => {
  it("tells the engine the person is there, not every keystroke", () => {
    renderHook(() => usePetPushes(deps))
    window.dispatchEvent(new Event("keydown"))
    window.dispatchEvent(new Event("pointerdown"))
    expect(engine.activity).toHaveBeenCalledTimes(1)
    now += 5_000
    card!(false)
    expect(engine.activity).toHaveBeenCalledTimes(1)
    card!(true)
    expect(engine.activity).toHaveBeenCalledTimes(2)
  })

  it("looks every minute, when a task is due and once the pet's turn is over", async () => {
    const { unmount } = renderHook(() => usePetPushes(deps))
    await act(async () => {})
    due!({ taskId: "t1" })
    expect(engine.taskDue).toHaveBeenCalledWith("t1")
    status("c1", "streaming")
    status("other", "idle")
    engine.tick.mockClear()
    status("c1", "streaming")
    expect(engine.tick).not.toHaveBeenCalled()
    status("c1", "idle")
    expect(engine.tick).toHaveBeenCalledTimes(1)
    jest.advanceTimersByTime(60_000)
    expect(engine.tick).toHaveBeenCalledTimes(2)

    unmount()
    expect(stopDue).toHaveBeenCalled()
    expect(stopCard).toHaveBeenCalled()
    now += 60_000
    window.dispatchEvent(new Event("keydown"))
    jest.advanceTimersByTime(60_000)
    expect(engine.activity).not.toHaveBeenCalled()
    expect(engine.tick).toHaveBeenCalledTimes(2)
  })
})
