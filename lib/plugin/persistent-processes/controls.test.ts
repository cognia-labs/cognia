import type { PersistentProcessRecord } from "./client"
import { processRecord } from "./test-record"

const mockStop = jest.fn<Promise<PersistentProcessRecord>, [string]>()
jest.mock("./client", () => ({
  ...jest.requireActual("./client"),
  stopNativePersistentProcess: (id: string) => mockStop(id),
}))
const mockRepeat = jest.fn()
const mockMayRepeat = jest.fn()
jest.mock("./start", () => ({
  repeatPersistentProcess: (...args: unknown[]) => mockRepeat(...args),
  mayRepeatStart: (...args: unknown[]) => mockMayRepeat(...args),
}))
const mockBrowser = jest.fn()
jest.mock("@/lib/browser/open-url-request", () => ({
  requestBrowserUrl: (url: string) => mockBrowser(url),
}))
const mockExternal = jest.fn()
jest.mock("@/lib/tauri/opener", () => ({ openExternal: (url: string) => mockExternal(url) }))
const mockPlugins: Record<string, unknown> = {}
jest.mock("@/stores/plugin-runtime/plugin-store", () => ({
  usePluginStore: { getState: () => ({ plugins: mockPlugins }) },
}))

import {
  mayRestartProcess,
  openProcessPage,
  processPageUrl,
  restartProcess,
  stopProcess,
} from "./controls"
import { __resetPersistentProcessStoreForTesting, usePersistentProcessStore } from "./store"

const manifest = {
  persistentProcesses: [{ id: "api", preview: { port: "http", path: "/app" } }],
}
const demo = { id: "demo", manifest, path: "/plugins/demo" }

beforeEach(() => {
  jest.resetAllMocks()
  __resetPersistentProcessStoreForTesting()
  mockPlugins.demo = { status: "enabled", manifest, path: "/plugins/demo" }
  mockMayRepeat.mockReturnValue(true)
  mockStop.mockResolvedValue(processRecord({ state: "stopped", revision: 9 }))
})

describe("the Host's controls", () => {
  it("shows the stop at once", async () => {
    await stopProcess(processRecord())
    expect(mockStop).toHaveBeenCalledWith("i1")
    expect(usePersistentProcessStore.getState().records.i1.state).toBe("stopped")
  })

  it("stops a running process before it starts it again", async () => {
    const order: string[] = []
    mockStop.mockImplementation(async () => {
      order.push("stop")
      return processRecord({ state: "stopped", revision: 9 })
    })
    mockRepeat.mockImplementation(async () => order.push("start"))
    const record = processRecord()
    await restartProcess(record)
    expect(order).toEqual(["stop", "start"])
    expect(mockRepeat).toHaveBeenCalledWith(demo, record)

    mockStop.mockClear()
    await restartProcess(processRecord({ state: "exited" }))
    expect(mockStop).not.toHaveBeenCalled()
  })

  it("tries an unconfirmed stop again, and starts no second one while it stays that way", async () => {
    const left = processRecord({ state: "failed", reason: "stop_unconfirmed", detail: "pid 77" })
    mockStop.mockResolvedValue({ ...left, revision: 9 })
    await expect(stopProcess(left)).rejects.toMatchObject({ reason: "stop_unconfirmed" })
    expect(usePersistentProcessStore.getState().records.i1.revision).toBe(9)
    await expect(restartProcess(left)).rejects.toMatchObject({ reason: "stop_unconfirmed" })
    expect(mockRepeat).not.toHaveBeenCalled()

    mockStop.mockResolvedValue(processRecord({ state: "stopped", revision: 10 }))
    await restartProcess(left)
    expect(mockRepeat).toHaveBeenCalledTimes(1)
  })

  it("starts nothing for a plugin that is off", async () => {
    expect(mayRestartProcess(processRecord())).toBe(true)
    mockPlugins.demo = { status: "disabled", manifest, path: "/plugins/demo" }
    expect(mayRestartProcess(processRecord())).toBe(false)
    expect(processPageUrl(processRecord())).toBeUndefined()
    await expect(restartProcess(processRecord())).rejects.toMatchObject({ reason: "owner_removed" })
    expect(mockStop).not.toHaveBeenCalled()
  })

  it("opens the page beside the conversation, or else in the system's browser", async () => {
    const url = processPageUrl(processRecord())!
    expect(url).toBe("http://127.0.0.1:41001/app")
    mockBrowser.mockReturnValue(true)
    await openProcessPage(url)
    expect(mockExternal).not.toHaveBeenCalled()
    mockBrowser.mockReturnValue(false)
    await openProcessPage(url)
    expect(mockExternal).toHaveBeenCalledWith(url)
  })
})
