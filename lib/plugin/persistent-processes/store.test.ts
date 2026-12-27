import type { PersistentProcessRecord } from "./client"

let mockEmit: ((event: { payload: PersistentProcessRecord }) => void) | undefined
const mockListen = jest.fn(async (_event: string, handler: typeof mockEmit) => {
  mockEmit = handler
  return () => undefined
})
jest.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, handler: typeof mockEmit) => mockListen(event, handler),
}))
const mockSupported = jest.fn(async () => true)
const mockList = jest.fn<Promise<PersistentProcessRecord[]>, []>(async () => [])
jest.mock("./client", () => ({
  ...jest.requireActual("./client"),
  persistentProcessesSupported: () => mockSupported(),
  listNativePersistentProcesses: () => mockList(),
}))

import {
  __resetPersistentProcessStoreForTesting,
  clearPersistentProcesses,
  followPersistentProcesses,
  hasLivePersistentProcess,
  noteProcessRecord,
  onProcessRecord,
  processRecordsOf,
  refreshPersistentProcesses,
  usePersistentProcessStore,
} from "./store"
import { processRecord } from "./test-record"

const shown = () => usePersistentProcessStore.getState().records

beforeEach(() => {
  __resetPersistentProcessStoreForTesting()
  mockEmit = undefined
  mockListen.mockClear()
  mockSupported.mockReset().mockResolvedValue(true)
  mockList.mockReset().mockResolvedValue([])
})

describe("persistent process records", () => {
  it("follows the Host's events once, and never goes back to an older one", async () => {
    await Promise.all([followPersistentProcesses(), followPersistentProcesses()])
    expect(mockListen).toHaveBeenCalledTimes(1)
    const heard: string[] = []
    const stop = onProcessRecord((record) => heard.push(record.state))
    mockEmit?.({ payload: processRecord({ state: "ready", revision: 3 }) })
    mockEmit?.({ payload: processRecord({ state: "starting", revision: 2 }) })
    expect(shown().i1.state).toBe("ready")
    stop()
    mockEmit?.({ payload: processRecord({ state: "stopped", revision: 4 }) })
    expect(shown().i1.state).toBe("stopped")
    expect(heard).toEqual(["ready"])
  })

  it("lets one failing listener not silence the others", () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
    const heard = jest.fn()
    onProcessRecord(() => {
      throw new Error("broken")
    })
    onProcessRecord(heard)
    noteProcessRecord(processRecord())
    expect(heard).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it("drops what the Host no longer lists", async () => {
    noteProcessRecord(processRecord({ instanceId: "gone" }))
    mockList.mockResolvedValue([processRecord({ instanceId: "kept" })])
    await refreshPersistentProcesses()
    expect(Object.keys(shown())).toEqual(["kept"])
  })

  it("keeps a change that arrives while the Host still answers", async () => {
    mockList.mockImplementation(async () => {
      noteProcessRecord(processRecord({ instanceId: "new" }))
      noteProcessRecord(processRecord({ instanceId: "old", state: "stopped", revision: 9 }))
      return [processRecord({ instanceId: "old", revision: 8 })]
    })
    await refreshPersistentProcesses()
    expect(shown().new).toBeDefined()
    expect(shown().old.state).toBe("stopped")
  })

  it("does not show one account's processes to the next", async () => {
    mockList.mockImplementation(async () => {
      clearPersistentProcesses()
      return [processRecord()]
    })
    await refreshPersistentProcesses()
    expect(shown()).toEqual({})
  })

  it("has nothing to follow where processes are not supported", async () => {
    mockSupported.mockResolvedValue(false)
    await expect(refreshPersistentProcesses()).resolves.toEqual([])
    expect(mockListen).not.toHaveBeenCalled()
    expect(mockList).not.toHaveBeenCalled()
  })

  it("knows whether a plugin still has something running", () => {
    noteProcessRecord(processRecord({ instanceId: "a", state: "exited" }))
    expect(hasLivePersistentProcess("demo")).toBe(false)
    noteProcessRecord(processRecord({ instanceId: "b", state: "starting" }))
    noteProcessRecord(processRecord({ instanceId: "c", ownerId: "other" }))
    expect(hasLivePersistentProcess("demo")).toBe(true)
    expect(processRecordsOf("demo").map((record) => record.instanceId)).toEqual(["a", "b"])
  })
})
