import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import type { PersistentProcessRecord } from "./client"

const mockSource = { executionRunId: "run" }
jest.mock("@/lib/plugin/core/invocation-identity", () => ({
  pluginEgressContextResolver: () => () => mockSource,
}))
const mockUsage = jest.fn()
jest.mock("@/lib/plugin/security/permission-guard", () => ({
  getPermissionGuard: () => ({ recordUsage: mockUsage }),
}))
const mockTabs = {
  open: jest.fn(),
  find: jest.fn(),
  show: jest.fn(async () => true),
  close: jest.fn(async () => true),
}
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) => (id === "plugin-page-tabs" ? mockTabs : null),
}))
const mockStart = jest.fn()
jest.mock("./start", () => ({
  PERSISTENT_PROCESS_PERMISSION: "process:persistent",
  startPersistentProcess: (...args: unknown[]) => mockStart(...args),
}))
const mockSupported = jest.fn(async () => true)
const mockList = jest.fn<Promise<PersistentProcessRecord[]>, [string?]>()
const mockStop = jest.fn<Promise<PersistentProcessRecord>, [string, string?]>()
const mockRead = jest.fn(async (..._args: unknown[]) => ({ text: "" }))
const mockWrite = jest.fn<Promise<void>, [string, string, string, boolean]>()
jest.mock("./client", () => ({
  ...jest.requireActual("./client"),
  persistentProcessesSupported: () => mockSupported(),
  listNativePersistentProcesses: (id?: string) => mockList(id),
  stopNativePersistentProcess: (id: string, owner?: string) => mockStop(id, owner),
  readPersistentProcessOutput: (...args: unknown[]) => mockRead(...args),
  writePersistentProcessInput: (id: string, instance: string, text: string, end: boolean) =>
    mockWrite(id, instance, text, end),
}))
jest.mock("@tauri-apps/api/event", () => ({ listen: jest.fn(async () => () => undefined) }))

import { createPersistentProcessesAPI, DEFAULT_READY_WAIT_MS } from "./api"
import { PROCESS_APPROVAL_TIMEOUT_MS } from "./approval"
import { __resetPersistentProcessStoreForTesting, noteProcessRecord } from "./store"
import { processRecord } from "./test-record"

const plugin = {
  id: "demo",
  path: "/plugins/demo",
  manifest: {
    persistentProcesses: [{ id: "api", preview: { port: "http", path: "/ui" } }],
  } as unknown as PluginManifest,
}

beforeEach(() => {
  jest.clearAllMocks()
  __resetPersistentProcessStoreForTesting()
  mockSupported.mockResolvedValue(true)
  mockList.mockReset().mockResolvedValue([processRecord()])
  mockStop.mockReset().mockResolvedValue(processRecord({ state: "stopped", revision: 2 }))
  mockWrite.mockReset().mockResolvedValue(undefined)
  mockStart.mockReset().mockResolvedValue(processRecord({ state: "starting" }))
})

describe("ctx.persistentProcesses", () => {
  const api = createPersistentProcessesAPI(plugin)

  it("starts with the producer of the call and answers with a snapshot", async () => {
    const snapshot = await api.start("api", { params: { a: 1 } })
    expect(mockStart).toHaveBeenCalledWith(plugin, "api", { params: { a: 1 } }, mockSource)
    expect(snapshot).toMatchObject({ instanceId: "i1", state: "starting" })
    expect(snapshot).not.toHaveProperty("command")
  })

  it("lists and finds only what the Host gives to this plugin", async () => {
    await expect(api.list()).resolves.toHaveLength(1)
    await expect(api.get("i1")).resolves.toMatchObject({ declarationId: "api" })
    await expect(api.get("unknown")).resolves.toBeNull()
    expect(mockList.mock.calls.every(([id]) => id === "demo")).toBe(true)
  })

  it("has nothing where processes are not supported", async () => {
    mockSupported.mockResolvedValue(false)
    await expect(api.list()).resolves.toEqual([])
    expect(mockList).not.toHaveBeenCalled()
  })

  it("stops and reads as this plugin", async () => {
    await expect(api.stop("i1")).resolves.toMatchObject({ state: "stopped" })
    expect(mockStop).toHaveBeenCalledWith("i1", "demo")
    await api.readOutput("i1", { fromOffset: 3 })
    expect(mockRead).toHaveBeenCalledWith("i1", { fromOffset: 3 }, "demo")
  })

  describe("writing", () => {
    it("hands over one text after the other, also after a failure", async () => {
      const taken: (() => void)[] = []
      mockWrite.mockImplementation(() => new Promise((resolve) => taken.push(resolve)))
      const first = api.write("i1", "a")
      const second = api.write("i1", "b", { end: true })
      const other = api.write("i2", "c")
      await Promise.resolve()
      const texts = () => mockWrite.mock.calls.map(([, , text]) => text)
      expect(texts()).toEqual(["a", "c"])
      taken[0]()
      await first
      await Promise.resolve()
      expect(mockWrite.mock.calls[2]).toEqual(["demo", "i1", "b", true])
      taken.slice(1).forEach((done) => done())
      await Promise.all([second, other])

      mockWrite.mockReset().mockRejectedValueOnce(new Error("closed")).mockResolvedValue()
      const failed = api.write("i1", "d")
      const next = api.write("i1", "e")
      await expect(failed).rejects.toThrow("closed")
      await expect(next).resolves.toBeUndefined()
      expect(texts()).toEqual(["d", "e"])
    })
  })

  describe("waiting for a start", () => {
    const later = (...states: PersistentProcessRecord["state"][]) =>
      states.forEach((state, index) =>
        noteProcessRecord(processRecord({ state, revision: index + 2 }))
      )
    const turn = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve()
    }

    it("answers at once when the start is over already", async () => {
      await expect(api.waitUntilReady("i1")).resolves.toMatchObject({ state: "ready" })
      await expect(api.waitUntilReady("unknown")).rejects.toThrow("does not exist")
    })

    it("answers with the first state after the start, whatever it is", async () => {
      mockList.mockResolvedValue([processRecord({ state: "starting" })])
      const waiting = api.waitUntilReady("i1")
      await turn()
      noteProcessRecord(processRecord({ instanceId: "i2", state: "ready" }))
      later("starting", "failed")
      await expect(waiting).resolves.toMatchObject({ instanceId: "i1", state: "failed" })
    })

    it("does not miss a change while it looks", async () => {
      mockList.mockImplementation(async () => {
        later("ready")
        return [processRecord({ state: "starting" })]
      })
      await expect(api.waitUntilReady("i1")).resolves.toMatchObject({ state: "ready" })
    })

    it("gives up waiting, not the start", async () => {
      jest.useFakeTimers()
      try {
        mockList.mockResolvedValue([processRecord({ state: "starting" })])
        const waiting = api.waitUntilReady("i1", { timeoutMs: 1_000 })
        await turn()
        jest.advanceTimersByTime(1_000)
        await expect(waiting).resolves.toMatchObject({ state: "starting" })
        expect(mockStop).not.toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
      }
    })

    it("leaves a Python tool call enough time for the question before it", () => {
      expect(DEFAULT_READY_WAIT_MS + PROCESS_APPROVAL_TIMEOUT_MS).toBeLessThan(120_000)
    })
  })

  it("hears of its own processes only", () => {
    const heard: string[] = []
    const stop = api.onChange((snapshot) => heard.push(snapshot.instanceId))
    noteProcessRecord(processRecord({ instanceId: "mine" }))
    noteProcessRecord(processRecord({ instanceId: "theirs", ownerId: "other" }))
    stop()
    noteProcessRecord(processRecord({ instanceId: "later" }))
    expect(heard).toEqual(["mine"])
  })

  describe("the preview page", () => {
    const url = "http://127.0.0.1:41001/ui"
    const tab = { id: "pt-1", chatSessionId: "s1", url, active: false }
    beforeEach(() => {
      mockTabs.open.mockResolvedValue({ ...tab, active: true })
      mockTabs.find.mockResolvedValue([])
      mockTabs.close.mockResolvedValue(true)
    })

    it("opens the declared page in a tab, and says when there is none", async () => {
      await expect(api.openPreview("i1", { chatSessionId: "s1" })).resolves.toMatchObject({
        id: "pt-1",
      })
      expect(mockTabs.open).toHaveBeenCalledWith("demo", url, {
        subject: "i1",
        chatSessionId: "s1",
      })
      mockList.mockResolvedValue([processRecord({ state: "starting" })])
      await expect(api.openPreview("i1")).resolves.toBeNull()
      await expect(api.openPreview("unknown")).resolves.toBeNull()
      expect(mockTabs.open).toHaveBeenCalledTimes(1)
    })

    it("goes where the process is shown already, unless told another conversation", async () => {
      const stale = { ...tab, id: "pt-0", chatSessionId: "s0", url: "http://127.0.0.1:1/ui" }
      mockTabs.find.mockResolvedValue([stale, tab])
      await api.openPreview("i1")
      expect(mockTabs.open).toHaveBeenLastCalledWith("demo", url, {
        subject: "i1",
        chatSessionId: "s1",
      })
      await api.openPreview("i1", { chatSessionId: "s2" })
      expect(mockTabs.open).toHaveBeenLastCalledWith("demo", url, {
        subject: "i1",
        chatSessionId: "s2",
      })
    })

    it("closes every tab of the process, also after the process ended", async () => {
      mockList.mockResolvedValue([])
      await expect(api.getPreview("i1")).resolves.toBeNull()
      await expect(api.closePreview("i1")).resolves.toBe(false)
      mockTabs.find.mockResolvedValue([tab, { ...tab, id: "pt-2", chatSessionId: "s2" }])
      await expect(api.getPreview("i1")).resolves.toEqual(tab)
      await expect(api.closePreview("i1")).resolves.toBe(true)
      expect(mockTabs.close.mock.calls).toEqual([
        ["demo", "pt-1"],
        ["demo", "pt-2"],
      ])
    })
  })
})
