/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react"

const engine = {
  activity: jest.fn(),
  tick: jest.fn(async () => {}),
  taskDue: jest.fn(async () => {}),
  stop: jest.fn(),
}
let engineDeps: { agenda(): Promise<unknown> } | null = null
jest.mock("@/lib/pet/push/engine", () => ({
  createPetPushEngine: (deps: typeof engineDeps) => {
    engineDeps = deps
    return engine
  },
}))
jest.mock("@/lib/pet/push/live", () => ({ petPushDeps: {} }))
type Run = { taskId: string; status: string; triggerSource: string }
let run: ((event: { execution: Run }) => void) | null = null
const stopRuns = jest.fn()
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  subscribeToTaskExecutions: (handler: typeof run) => {
    run = handler
    return stopRuns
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
  agenda: async () => ({ planned: [], ran: [], waiting: [] }),
} as never
const began = (triggerSource: string, status = "running") =>
  run!({ execution: { taskId: "t1", status, triggerSource } })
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
    renderHook(() => usePetPushes([], deps))
    window.dispatchEvent(new Event("keydown"))
    window.dispatchEvent(new Event("pointerdown"))
    expect(engine.activity).toHaveBeenCalledTimes(1)
    now += 5_000
    card!(false)
    expect(engine.activity).toHaveBeenCalledTimes(1)
    card!(true)
    expect(engine.activity).toHaveBeenCalledTimes(2)
  })

  it("reminds of planned runs the scheduler began, and of nothing else it records", async () => {
    renderHook(() => usePetPushes([], deps))
    await act(async () => {})
    for (const source of ["event", "run-now", "retry", "dependency", "backfill"]) began(source)
    began("schedule", "skipped")
    began("schedule", "completed")
    expect(engine.taskDue).not.toHaveBeenCalled()
    began("schedule")
    expect(engine.taskDue).toHaveBeenLastCalledWith("t1")
    began("catch-up")
    expect(engine.taskDue).toHaveBeenLastCalledWith("t1", { catchUp: true })
  })

  it("hands the greeting what waits on the person now", async () => {
    const { rerender } = renderHook(({ waiting }) => usePetPushes(waiting, deps), {
      initialProps: { waiting: ["Review"] },
    })
    await expect(engineDeps!.agenda()).resolves.toMatchObject({ waiting: ["Review"] })
    rerender({ waiting: ["Ship it"] })
    await expect(engineDeps!.agenda()).resolves.toMatchObject({ waiting: ["Ship it"] })
  })

  it("looks every minute and once the pet's turn is over", async () => {
    const { unmount } = renderHook(() => usePetPushes([], deps))
    await act(async () => {})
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
    expect(stopRuns).toHaveBeenCalled()
    expect(engine.stop).toHaveBeenCalled()
    expect(stopCard).toHaveBeenCalled()
    now += 60_000
    window.dispatchEvent(new Event("keydown"))
    jest.advanceTimersByTime(60_000)
    expect(engine.activity).not.toHaveBeenCalled()
    expect(engine.tick).toHaveBeenCalledTimes(2)
  })
})
