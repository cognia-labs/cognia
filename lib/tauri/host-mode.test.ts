const invokeMock = jest.fn()
jest.mock("@/lib/tauri/transport-instance", () => ({
  localTransport: { call: (...args: unknown[]) => invokeMock(...args) },
}))

const isTauriMock = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauriMock() }))

const setAutostartMock = jest.fn().mockResolvedValue(undefined)
const isAutostartEnabledMock = jest.fn().mockResolvedValue(false)
jest.mock("@/lib/tauri/autostart", () => ({
  setAutostart: (...args: unknown[]) => setAutostartMock(...args),
  isAutostartEnabled: () => isAutostartEnabledMock(),
}))

const setCloseBehaviorMock = jest.fn().mockResolvedValue(undefined)
const getCloseBehaviorMock = jest.fn().mockResolvedValue("ask")
jest.mock("@/lib/tauri/close-behavior", () => ({
  setCloseBehavior: (...args: unknown[]) => setCloseBehaviorMock(...args),
  getCloseBehavior: () => getCloseBehaviorMock(),
}))

import {
  HOST_MODE_OFF,
  __resetHostModeForTests,
  hostModeLoaded,
  readHostMode,
  refreshHostMode,
  setHostMode,
  subscribeHostMode,
} from "./host-mode"

beforeEach(() => {
  jest.clearAllMocks()
  isTauriMock.mockReturnValue(true)
  __resetHostModeForTests()
})

describe("refreshHostMode", () => {
  it("reads the status from Rust and publishes it", async () => {
    invokeMock.mockResolvedValueOnce({ enabled: true, bootHidden: true })
    const listener = jest.fn()
    subscribeHostMode(listener)
    expect(readHostMode()).toEqual(HOST_MODE_OFF)
    expect(hostModeLoaded()).toBe(false)
    await expect(refreshHostMode()).resolves.toEqual({ enabled: true, bootHidden: true })
    expect(invokeMock).toHaveBeenCalledWith("host_mode_get")
    expect(readHostMode()).toEqual({ enabled: true, bootHidden: true })
    expect(hostModeLoaded()).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("shares one request between concurrent callers", async () => {
    invokeMock.mockResolvedValueOnce({ enabled: false, bootHidden: false })
    await Promise.all([refreshHostMode(), refreshHostMode()])
    expect(invokeMock).toHaveBeenCalledTimes(1)
  })

  it("announces the first read even when it is off, then only changes", async () => {
    invokeMock.mockResolvedValue({ enabled: false, bootHidden: false })
    const listener = jest.fn()
    subscribeHostMode(listener)
    await refreshHostMode()
    expect(listener).toHaveBeenCalledTimes(1)
    expect(hostModeLoaded()).toBe(true)
    await refreshHostMode()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("reads as off outside the desktop shell without calling Rust", async () => {
    isTauriMock.mockReturnValue(false)
    await expect(refreshHostMode()).resolves.toEqual(HOST_MODE_OFF)
    expect(invokeMock).not.toHaveBeenCalled()
  })
})

describe("setHostMode", () => {
  it("turning it on also registers launch at login and closes to the tray", async () => {
    invokeMock.mockResolvedValueOnce({ enabled: true, bootHidden: false })
    await expect(setHostMode(true)).resolves.toEqual({ enabled: true, bootHidden: false })
    expect(invokeMock).toHaveBeenCalledWith("host_mode_set", { enabled: true })
    expect(setAutostartMock).toHaveBeenCalledWith(true)
    expect(setCloseBehaviorMock).toHaveBeenCalledWith("tray")
    expect(readHostMode().enabled).toBe(true)
  })

  it("turning it off leaves launch at login and the close button alone", async () => {
    invokeMock.mockResolvedValueOnce({ enabled: false, bootHidden: false })
    await setHostMode(false)
    expect(invokeMock).toHaveBeenCalledWith("host_mode_set", { enabled: false })
    expect(setAutostartMock).not.toHaveBeenCalled()
    expect(setCloseBehaviorMock).not.toHaveBeenCalled()
  })

  it("does not touch autostart when Rust could not persist the mode", async () => {
    invokeMock.mockRejectedValueOnce("could not save host mode")
    await expect(setHostMode(true)).rejects.toBe("could not save host mode")
    expect(setAutostartMock).not.toHaveBeenCalled()
    expect(readHostMode()).toEqual(HOST_MODE_OFF)
  })

  it("is a no-op outside the desktop shell", async () => {
    isTauriMock.mockReturnValue(false)
    await expect(setHostMode(true)).resolves.toEqual(HOST_MODE_OFF)
    expect(invokeMock).not.toHaveBeenCalled()
  })

  it("rolls back host_mode_set on Rust and keeps enabled=false when OS rejects autostart (P04)", async () => {
    const listener = jest.fn()
    subscribeHostMode(listener)
    invokeMock
      .mockResolvedValueOnce({ enabled: true, bootHidden: false }) // initial host_mode_set(true)
      .mockResolvedValueOnce({ enabled: false, bootHidden: false }) // rollback host_mode_set(false)
    setAutostartMock.mockRejectedValueOnce(new Error("OS denied login item"))

    await expect(setHostMode(true)).rejects.toThrow("OS denied login item")
    expect(invokeMock).toHaveBeenNthCalledWith(1, "host_mode_set", { enabled: true })
    expect(invokeMock).toHaveBeenNthCalledWith(2, "host_mode_set", { enabled: false })
    expect(setCloseBehaviorMock).not.toHaveBeenCalled()
    expect(readHostMode().enabled).toBe(false)
    // Never published an enabled=true state while autostart failed.
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("compensates autostart and host_mode_set if setCloseBehavior fails after autostart succeeded (P04)", async () => {
    isAutostartEnabledMock.mockResolvedValueOnce(false)
    getCloseBehaviorMock.mockResolvedValueOnce("ask")
    invokeMock
      .mockResolvedValueOnce({ enabled: true, bootHidden: false })
      .mockResolvedValueOnce({ enabled: false, bootHidden: false })
    setCloseBehaviorMock.mockRejectedValueOnce(new Error("tray store failed"))

    await expect(setHostMode(true)).rejects.toThrow("tray store failed")
    expect(setAutostartMock).toHaveBeenNthCalledWith(1, true)
    expect(setAutostartMock).toHaveBeenNthCalledWith(2, false)
    expect(invokeMock).toHaveBeenNthCalledWith(2, "host_mode_set", { enabled: false })
    expect(readHostMode().enabled).toBe(false)
  })

  it("ignores a late stale refreshHostMode read that started before setHostMode(true) (#5)", async () => {
    let resolveStaleGet!: (status: { enabled: boolean; bootHidden: boolean }) => void
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "host_mode_get") {
        return new Promise((resolve) => {
          resolveStaleGet = resolve
        })
      }
      if (cmd === "host_mode_set") {
        return Promise.resolve({ enabled: true, bootHidden: false })
      }
      throw new Error(`Unexpected command ${cmd}`)
    })

    const listener = jest.fn()
    subscribeHostMode(listener)

    // 1. Kick off an earlier read that stays in flight.
    const staleRead = refreshHostMode()
    // Let toggleQueue.then(...) dispatch host_mode_get.
    await Promise.resolve()
    expect(invokeMock).toHaveBeenCalledWith("host_mode_get")

    // 2. User enables Host Mode and that write finishes first.
    await expect(setHostMode(true)).resolves.toEqual({ enabled: true, bootHidden: false })
    expect(readHostMode()).toEqual({ enabled: true, bootHidden: false })
    const callsAfterWrite = listener.mock.calls.length

    // 3. The older read finally lands with the stale `enabled: false` value.
    resolveStaleGet({ enabled: false, bootHidden: false })
    await expect(staleRead).resolves.toEqual({ enabled: true, bootHidden: false })

    // Snapshot and UI subscribers must remain ON.
    expect(readHostMode()).toEqual({ enabled: true, bootHidden: false })
    expect(listener).toHaveBeenCalledTimes(callsAfterWrite)
  })

  it("does not let a second refreshHostMode caller join a pre-write stale read (#5)", async () => {
    let resolveFirstGet!: (status: { enabled: boolean; bootHidden: boolean }) => void
    let getCalls = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "host_mode_get") {
        getCalls += 1
        if (getCalls === 1) {
          return new Promise((resolve) => {
            resolveFirstGet = resolve
          })
        }
        return Promise.resolve({ enabled: true, bootHidden: false })
      }
      if (cmd === "host_mode_set") {
        return Promise.resolve({ enabled: true, bootHidden: false })
      }
      throw new Error(`Unexpected command ${cmd}`)
    })

    const firstRead = refreshHostMode()
    await Promise.resolve()
    const write = setHostMode(true)
    const afterWriteRead = refreshHostMode()

    await write
    await expect(afterWriteRead).resolves.toEqual({ enabled: true, bootHidden: false })
    resolveFirstGet({ enabled: false, bootHidden: false })
    await expect(firstRead).resolves.toEqual({ enabled: true, bootHidden: false })
    expect(readHostMode()).toEqual({ enabled: true, bootHidden: false })
  })
})
