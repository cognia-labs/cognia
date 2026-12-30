/**
 * @jest-environment jsdom
 */
import { act, renderHook } from "@testing-library/react"

interface FakeStore {
  tasks: unknown[]
  executions: unknown[]
  statistics: unknown
  selectedTaskId: string | null
  selectedTask: unknown
  schedulerStatus: string
  filter: string
  isLoading: boolean
  error: string | null
  isInitialized: boolean
  hasMoreExecutions: boolean
  autoRefreshInterval: number
  initialize: jest.Mock
  refreshAll: jest.Mock
  createTask: jest.Mock
  updateTask: jest.Mock
  deleteTask: jest.Mock
  pauseTask: jest.Mock
  resumeTask: jest.Mock
  runTaskNow: jest.Mock
  selectTask: jest.Mock
  setFilter: jest.Mock
  clearFilter: jest.Mock
  clearError: jest.Mock
  loadMoreExecutions: jest.Mock
  cleanupOldExecutions: jest.Mock
  exportTasks: jest.Mock
  previewBackfill: jest.Mock
  previewTaskImport: jest.Mock
  importTasks: jest.Mock
  cloneTask: jest.Mock
}

let mockScope = "a"
let mockEpoch = 0
jest.mock("@/lib/db/schema", () => ({ activeDatabaseName: () => mockScope }))
jest.mock("@/hooks/db/use-active-database-epoch", () => ({
  useActiveDatabaseEpoch: () => mockEpoch,
}))
let storeRef: FakeStore = makeStore()

function makeStore(): FakeStore {
  return {
    tasks: [],
    executions: [],
    statistics: null,
    selectedTaskId: null,
    selectedTask: null,
    schedulerStatus: "stopped",
    filter: "all",
    isLoading: false,
    error: null,
    isInitialized: false,
    hasMoreExecutions: false,
    autoRefreshInterval: 0,
    initialize: jest.fn(async () => undefined),
    refreshAll: jest.fn(async () => undefined),
    createTask: jest.fn(),
    updateTask: jest.fn(),
    deleteTask: jest.fn(),
    pauseTask: jest.fn(),
    resumeTask: jest.fn(),
    runTaskNow: jest.fn(),
    selectTask: jest.fn(),
    setFilter: jest.fn(),
    clearFilter: jest.fn(),
    clearError: jest.fn(),
    loadMoreExecutions: jest.fn(),
    cleanupOldExecutions: jest.fn(),
    exportTasks: jest.fn(),
    previewBackfill: jest.fn(),
    previewTaskImport: jest.fn(),
    importTasks: jest.fn(),
    cloneTask: jest.fn(),
  }
}

jest.mock("@/stores/scheduler", () => ({
  useSchedulerStore: <T>(selector?: (s: FakeStore) => T): T | FakeStore =>
    selector ? selector(storeRef) : storeRef,
  selectTasks: (s: FakeStore) => s.tasks,
  selectExecutions: (s: FakeStore) => s.executions,
  selectStatistics: (s: FakeStore) => s.statistics,
  selectSelectedTaskId: (s: FakeStore) => s.selectedTaskId,
  selectSelectedTask: (s: FakeStore) => s.selectedTask,
  selectSchedulerStatus: (s: FakeStore) => s.schedulerStatus,
  selectFilter: (s: FakeStore) => s.filter,
  selectIsLoading: (s: FakeStore) => s.isLoading,
  selectError: (s: FakeStore) => s.error,
  selectIsInitialized: (s: FakeStore) => s.isInitialized,
}))

import { useScheduler } from "./use-scheduler"

beforeEach(() => {
  storeRef = makeStore()
  jest.useRealTimers()
})

describe("useScheduler", () => {
  it("calls initialize on first mount when not initialized", () => {
    renderHook(() => useScheduler())
    expect(storeRef.initialize).toHaveBeenCalledTimes(1)
  })

  it("retries a failed core on manual refresh and keeps its error available", async () => {
    storeRef.initialize.mockRejectedValueOnce(new Error("clock unavailable"))
    storeRef.error = "Failed to initialize scheduler"
    const { result } = renderHook(() => useScheduler())
    await act(async () => {
      await result.current.refresh()
    })
    expect(storeRef.initialize).toHaveBeenCalledTimes(2)
    expect(storeRef.refreshAll).not.toHaveBeenCalled()
    expect(result.current.error).toBe(storeRef.error)
  })

  it("does not initialize when already initialized", () => {
    storeRef.isInitialized = true
    renderHook(() => useScheduler())
    expect(storeRef.initialize).not.toHaveBeenCalled()
  })

  it("subscribes to execution updates for the active account only", () => {
    const channels: { name: string; close: jest.Mock }[] = []
    const original = globalThis.BroadcastChannel
    class Channel {
      close = jest.fn()
      constructor(readonly name: string) {
        channels.push(this)
      }
    }
    globalThis.BroadcastChannel = Channel as unknown as typeof BroadcastChannel
    storeRef.isInitialized = true
    const { rerender, unmount } = renderHook(() => useScheduler())
    try {
      mockScope = "b"
      mockEpoch++
      rerender()
      expect(channels[0].close).toHaveBeenCalledTimes(1)
      expect(channels[1].name).not.toBe(channels[0].name)
    } finally {
      unmount()
      globalThis.BroadcastChannel = original
      mockScope = "a"
      mockEpoch = 0
    }
  })
  it("exposes store actions verbatim", () => {
    storeRef.isInitialized = true
    const { result } = renderHook(() => useScheduler())
    expect(result.current.createTask).toBe(storeRef.createTask)
    expect(result.current.updateTask).toBe(storeRef.updateTask)
    expect(result.current.deleteTask).toBe(storeRef.deleteTask)
    expect(result.current.pauseTask).toBe(storeRef.pauseTask)
    expect(result.current.resumeTask).toBe(storeRef.resumeTask)
    expect(result.current.runTaskNow).toBe(storeRef.runTaskNow)
    expect(result.current.selectTask).toBe(storeRef.selectTask)
    expect(result.current.refresh).toBe(storeRef.refreshAll)
    expect(result.current.clearError).toBe(storeRef.clearError)
    expect(result.current.exportTasks).toBe(storeRef.exportTasks)
    expect(result.current.previewTaskImport).toBe(storeRef.previewTaskImport)
    expect(result.current.importTasks).toBe(storeRef.importTasks)
    expect(result.current.previewBackfill).toBe(storeRef.previewBackfill)
    expect(result.current.cloneTask).toBe(storeRef.cloneTask)
  })

  it("BroadcastChannel: debounced execution-update triggers refreshAll", async () => {
    storeRef.isInitialized = true
    const channels: Array<{
      onmessage?: (e: { data: { type: string } }) => void
      close: jest.Mock
    }> = []
    class FakeBC {
      onmessage?: (e: { data: { type: string } }) => void
      close = jest.fn()
      constructor() {
        channels.push(
          this as unknown as {
            onmessage?: (e: { data: { type: string } }) => void
            close: jest.Mock
          }
        )
      }
    }
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      writable: true,
      value: FakeBC,
    })
    jest.useFakeTimers()
    renderHook(() => useScheduler())
    expect(channels.length).toBe(1)
    channels[0].onmessage?.({ data: { type: "execution-update" } })
    channels[0].onmessage?.({ data: { type: "execution-update" } })
    // Only the trailing call after the debounce should fire.
    await act(async () => {
      jest.advanceTimersByTime(300)
    })
    expect(storeRef.refreshAll).toHaveBeenCalledTimes(1)
  })

  it("BroadcastChannel: ignores unknown event types", async () => {
    storeRef.isInitialized = true
    const channels: Array<{
      onmessage?: (e: { data: { type: string } }) => void
      close: jest.Mock
    }> = []
    class FakeBC {
      onmessage?: (e: { data: { type: string } }) => void
      close = jest.fn()
      constructor() {
        channels.push(
          this as unknown as {
            onmessage?: (e: { data: { type: string } }) => void
            close: jest.Mock
          }
        )
      }
    }
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      writable: true,
      value: FakeBC,
    })
    jest.useFakeTimers()
    renderHook(() => useScheduler())
    channels[0].onmessage?.({ data: { type: "noise" } })
    await act(async () => {
      jest.advanceTimersByTime(500)
    })
    expect(storeRef.refreshAll).not.toHaveBeenCalled()
  })

  it("BroadcastChannel: missing API doesn't throw", () => {
    storeRef.isInitialized = true
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      writable: true,
      value: undefined,
    })
    expect(() => renderHook(() => useScheduler())).not.toThrow()
  })

  it("polling starts when autoRefreshInterval > 0 and tab visible", async () => {
    storeRef.isInitialized = true
    storeRef.autoRefreshInterval = 1
    Object.defineProperty(document, "hidden", {
      configurable: true,
      writable: true,
      value: false,
    })
    jest.useFakeTimers()
    renderHook(() => useScheduler())
    await act(async () => {
      jest.advanceTimersByTime(1500)
    })
    expect(storeRef.refreshAll).toHaveBeenCalled()
  })

  it("polling stops when document becomes hidden and resumes on visible", async () => {
    storeRef.isInitialized = true
    storeRef.autoRefreshInterval = 1
    Object.defineProperty(document, "hidden", {
      configurable: true,
      writable: true,
      value: false,
    })
    jest.useFakeTimers()
    renderHook(() => useScheduler())
    storeRef.refreshAll.mockClear()
    Object.defineProperty(document, "hidden", { value: true })
    document.dispatchEvent(new Event("visibilitychange"))
    await act(async () => {
      jest.advanceTimersByTime(2000)
    })
    expect(storeRef.refreshAll).not.toHaveBeenCalled()
    Object.defineProperty(document, "hidden", { value: false })
    document.dispatchEvent(new Event("visibilitychange"))
    expect(storeRef.refreshAll).toHaveBeenCalled()
  })

  it("polling skipped when autoRefreshInterval is zero", () => {
    storeRef.isInitialized = true
    storeRef.autoRefreshInterval = 0
    jest.useFakeTimers()
    renderHook(() => useScheduler())
    jest.advanceTimersByTime(5000)
    expect(storeRef.refreshAll).not.toHaveBeenCalled()
  })

  it("does not recreate BroadcastChannel or reset polling when unrelated store fields update", async () => {
    storeRef.isInitialized = true
    storeRef.autoRefreshInterval = 5
    Object.defineProperty(document, "hidden", {
      configurable: true,
      writable: true,
      value: false,
    })
    const created: Array<{ close: jest.Mock }> = []
    class FakeChannel {
      onmessage: ((e: MessageEvent) => void) | null = null
      close = jest.fn()
      constructor() {
        created.push(this)
      }
    }
    Object.defineProperty(globalThis, "BroadcastChannel", {
      configurable: true,
      writable: true,
      value: FakeChannel,
    })
    jest.useFakeTimers()

    const { rerender } = renderHook(() => useScheduler())
    expect(created).toHaveLength(1)

    // Simulate a Zustand state update producing a new store snapshot object
    // while keeping action references stable.
    await act(async () => {
      jest.advanceTimersByTime(3000)
    })
    storeRef = { ...storeRef, selectedTaskId: "task-2", isLoading: true }
    rerender()

    expect(created).toHaveLength(1)
    expect(created[0].close).not.toHaveBeenCalled()

    // Polling timer was not reset at t=3000ms, so 2000ms more hits the 5s tick.
    await act(async () => {
      jest.advanceTimersByTime(2000)
    })
    expect(storeRef.refreshAll).toHaveBeenCalledTimes(1)
  })
})
