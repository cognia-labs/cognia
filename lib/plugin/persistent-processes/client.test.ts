const mockInvoke = jest.fn<Promise<unknown>, [string, Record<string, unknown>?]>()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string, args?: Record<string, unknown>) => mockInvoke(command, args),
}))
const mockDesktop = jest.fn(() => true)
jest.mock("@/lib/native/utils", () => ({ canUseTauriInvoke: () => mockDesktop() }))

import {
  __resetPersistentProcessSupportForTesting,
  declarePersistentProcesses,
  isLiveProcessState,
  mayStopProcess,
  listNativePersistentProcesses,
  PersistentProcessError,
  persistentProcessesSupported,
  readPersistentProcessOutput,
  stopNativePersistentProcess,
  toPersistentProcessSnapshot,
  writePersistentProcessInput,
} from "./client"
import { processRecord } from "./test-record"

beforeEach(() => {
  mockInvoke.mockReset().mockResolvedValue(undefined)
  mockDesktop.mockReset().mockReturnValue(true)
  __resetPersistentProcessSupportForTesting()
})

describe("persistent process commands", () => {
  it("answers the system's support once, and asks again after a failure", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("not ready")).mockResolvedValue(true)
    await expect(persistentProcessesSupported()).resolves.toBe(false)
    await expect(persistentProcessesSupported()).resolves.toBe(true)
    await expect(persistentProcessesSupported()).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledTimes(2)
  })

  it("has none outside of the desktop app", async () => {
    mockDesktop.mockReturnValue(false)
    await expect(persistentProcessesSupported()).resolves.toBe(false)
    await expect(listNativePersistentProcesses()).rejects.toMatchObject({
      name: "PersistentProcessError",
      reason: "not_supported",
    })
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("keeps the reason that the Host gives, and knows a failure that is no refusal", async () => {
    mockInvoke.mockRejectedValueOnce({ reason: "limit_reached", detail: "at most 4" })
    const refused = await stopNativePersistentProcess("i1", "demo").catch((error) => error)
    expect(refused).toBeInstanceOf(PersistentProcessError)
    expect(refused).toMatchObject({ reason: "limit_reached", message: "at most 4" })

    mockInvoke.mockRejectedValueOnce({ reason: null, detail: "disk full" })
    const failed = await stopNativePersistentProcess("i1").catch((error) => error)
    expect(failed.reason).toBeUndefined()
    expect(failed.message).toBe("disk full")

    mockInvoke.mockRejectedValueOnce("channel closed")
    await expect(stopNativePersistentProcess("i1")).rejects.toThrow("channel closed")
  })

  it("names the plugin only for the plugin's own calls", async () => {
    await stopNativePersistentProcess("i1", "demo")
    await stopNativePersistentProcess("i1")
    expect(mockInvoke.mock.calls.map(([, args]) => args?.pluginId)).toEqual(["demo", null])
  })

  it("hands over declarations and network rules together", async () => {
    await declarePersistentProcesses("demo", [], [])
    expect(mockInvoke).toHaveBeenCalledWith("plugin_persistent_process_declare", {
      pluginId: "demo",
      declarations: [],
      networkRules: [],
    })
  })

  it("asks for output in whole, bounded numbers", async () => {
    await readPersistentProcessOutput("i1", { fromOffset: -4, maxBytes: 9e9 })
    await readPersistentProcessOutput("i1", { fromOffset: 10.7, maxBytes: Number.NaN })
    expect(mockInvoke.mock.calls.map(([, args]) => [args?.fromOffset, args?.maxBytes])).toEqual([
      [0, 262_144],
      [10, 262_144],
    ])
  })

  it("reads the log at once, unless the reader wants something else", async () => {
    await readPersistentProcessOutput("i1")
    await readPersistentProcessOutput("i1", { stream: "stdout", waitMs: 5_000.5 }, "demo")
    expect(mockInvoke.mock.calls.map(([, args]) => [args?.stream, args?.waitMs])).toEqual([
      ["log", 0],
      ["stdout", 5_000],
    ])
  })

  it("writes as the plugin that owns the process", async () => {
    await writePersistentProcessInput("demo", "i1", "status\n", false)
    expect(mockInvoke).toHaveBeenCalledWith("plugin_persistent_process_write", {
      pluginId: "demo",
      instanceId: "i1",
      text: "status\n",
      end: false,
    })
  })
})

describe("a snapshot", () => {
  it("shows the plugin what it may see", () => {
    const snapshot = toPersistentProcessSnapshot(
      processRecord({ key: "a", reason: "check_failed", detail: "500", state: "unhealthy" })
    )
    expect(snapshot).toEqual({
      instanceId: "i1",
      declarationId: "api",
      scope: "workspace",
      key: "a",
      root: "/work",
      state: "unhealthy",
      reason: "check_failed",
      detail: "500",
      ports: { http: 41001 },
      exposure: "loopback",
      startedAt: 1_000,
      readyAt: 2_000,
    })
  })

  it("does not call the plugin's own directory a workspace", () => {
    const snapshot = toPersistentProcessSnapshot(processRecord({ scope: "app", root: "/data" }))
    expect(snapshot).not.toHaveProperty("root")
    expect(snapshot).not.toHaveProperty("key")
  })

  it("counts a process that is on its way as live", () => {
    expect(
      (["starting", "ready", "unhealthy", "stopping"] as const).every(isLiveProcessState)
    ).toBe(true)
    expect((["stopped", "exited", "failed"] as const).some(isLiveProcessState)).toBe(false)
    expect(mayStopProcess({ state: "failed", reason: "stop_unconfirmed" })).toBe(true)
    expect(mayStopProcess({ state: "failed", reason: "port_in_use" })).toBe(false)
    expect(mayStopProcess({ state: "ready" })).toBe(true)
  })
})
