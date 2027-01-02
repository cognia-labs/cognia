/**
 * @jest-environment jsdom
 */

const mockInvoke = jest.fn()
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

const mockListen = jest.fn()
jest.mock("@tauri-apps/api/event", () => ({
  listen: (...args: unknown[]) => mockListen(...args),
}))

let mockIsTauri = true
jest.mock("@/lib/tauri", () => ({
  isTauri: () => mockIsTauri,
}))

import {
  openPetWindow,
  closePetWindow,
  destroyPetWindow,
  setPetClickThrough,
  setPetShowOverFullscreen,
  setPetWindowPosition,
  resetPetWindowPosition,
  setPetWindowSize,
  getPetWindowPosition,
  getPetCursorPosition,
  getPetWorkArea,
  isPetWindowOpen,
  queryPetWindowOpen,
  onPetPositionReset,
  onPetNativeStateChanged,
  onPetClickThroughRecovery,
  onPetSuspend,
  onPetResume,
  onPetWorkAreaChanged,
} from "./pet-window"

let warnSpy: jest.SpyInstance

beforeEach(() => {
  mockInvoke.mockReset()
  mockListen.mockReset()
  mockIsTauri = true
  warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {})
})

afterEach(() => {
  warnSpy.mockRestore()
})

describe("lib/tauri/pet-window — happy path command mapping", () => {
  it("openPetWindow forwards opts and resolves true", async () => {
    mockInvoke.mockResolvedValue(undefined)
    const opts = { width: 128, height: 160, x: 10, y: 20, clickThrough: false }
    await expect(openPetWindow(opts)).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("open_pet_window", { opts: { ...opts, topInset: 160 } })
  })

  it("closePetWindow invokes close_pet_window", async () => {
    mockInvoke.mockResolvedValue(undefined)
    await expect(closePetWindow()).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("close_pet_window")
  })

  it("destroyPetWindow invokes destroy_pet_window", async () => {
    mockInvoke.mockResolvedValue(undefined)
    await expect(destroyPetWindow()).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("destroy_pet_window")
  })

  it("setPetClickThrough passes the camelCased ignore flag", async () => {
    mockInvoke.mockResolvedValue(true)
    await expect(setPetClickThrough(true)).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_set_ignore_cursor_events", { ignore: true })
  })

  it("does not treat an unconfirmed click-through request as applied", async () => {
    mockInvoke.mockResolvedValue(false)
    await expect(setPetClickThrough(false)).resolves.toBe(false)
  })

  it("setPetShowOverFullscreen passes the flag", async () => {
    mockInvoke.mockResolvedValue(undefined)
    await expect(setPetShowOverFullscreen(true)).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_set_show_over_fullscreen", { show: true })
  })

  it("setPetShowOverFullscreen warns and resolves false when the command fails", async () => {
    mockInvoke.mockRejectedValue(new Error("boom"))
    await expect(setPetShowOverFullscreen(false)).resolves.toBe(false)
  })

  it("setPetWindowPosition passes x/y", async () => {
    mockInvoke.mockResolvedValue(undefined)
    await expect(setPetWindowPosition(3, 4, 1)).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_set_position", {
      x: 3,
      y: 4,
      positionGeneration: 1,
    })
  })

  it("resets through native initial placement with the same logical headroom", async () => {
    mockInvoke.mockResolvedValue(undefined)
    await expect(resetPetWindowPosition({ width: 224, height: 288 })).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_set_position", {
      home: { width: 224, height: 288, topInset: 160 },
    })
    mockInvoke.mockRejectedValue(new Error("missing window"))
    await expect(resetPetWindowPosition({ width: 224, height: 288 })).resolves.toBe(false)
  })

  it("returns coordinates and generation from the same native sample", async () => {
    mockInvoke.mockResolvedValue({ x: 5, y: 6, positionGeneration: 2 })
    await expect(getPetWindowPosition()).resolves.toEqual({ x: 5, y: 6, positionGeneration: 2 })
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_get_position")
  })

  it("getPetCursorPosition invokes the least-privilege cursor command", async () => {
    mockInvoke.mockResolvedValue({ x: 320, y: 180 })
    await expect(getPetCursorPosition()).resolves.toEqual({ x: 320, y: 180 })
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_get_cursor_position")
  })

  it("getPetWorkArea returns the work-area DTO", async () => {
    const area = { x: 0, y: 0, width: 2560, height: 1400, scaleFactor: 1.25 }
    mockInvoke.mockResolvedValue(area)
    await expect(getPetWorkArea()).resolves.toEqual(area)
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_get_work_area", { topInset: 160 })
  })

  it("getPetWorkArea passes through a null (headless) result", async () => {
    mockInvoke.mockResolvedValue(null)
    await expect(getPetWorkArea()).resolves.toBeNull()
  })

  it("isPetWindowOpen returns the boolean result", async () => {
    mockInvoke.mockResolvedValue(true)
    await expect(isPetWindowOpen()).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("is_pet_window_open")
  })

  it("keeps failed visibility probes distinct from a closed window", async () => {
    mockInvoke.mockRejectedValueOnce(new Error("probe unavailable")).mockResolvedValueOnce(false)
    await expect(queryPetWindowOpen()).resolves.toBeNull()
    await expect(queryPetWindowOpen()).resolves.toBe(false)
  })

  it("forwards the prior saved geometry and the flight's native position generation", async () => {
    const previous = { x: -800, y: 200, width: 224, height: 288 }
    mockInvoke.mockResolvedValueOnce({ x: -864, y: 72 })
    await expect(setPetWindowSize(352, 416, previous)).resolves.toEqual({ x: -864, y: 72 })
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_set_size", {
      width: 352,
      height: 416,
      topInset: 160,
      previous,
    })
    await setPetWindowPosition(10, 20, 7)
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_set_position", {
      x: 10,
      y: 20,
      positionGeneration: 7,
    })
  })

  it("setPetWindowSize passes the logical width/height", async () => {
    mockInvoke.mockResolvedValue({ x: 120, y: -90 })
    await expect(setPetWindowSize(224, 288)).resolves.toEqual({ x: 120, y: -90 })
    expect(mockInvoke).toHaveBeenCalledWith("pet_window_set_size", {
      width: 224,
      height: 288,
      topInset: 160,
    })
  })
})

describe("lib/tauri/pet-window — off Tauri", () => {
  beforeEach(() => {
    mockIsTauri = false
  })

  it("never invokes and returns benign defaults", async () => {
    await expect(openPetWindow({ width: 1, height: 1, clickThrough: false })).resolves.toBe(false)
    await expect(closePetWindow()).resolves.toBe(false)
    await expect(destroyPetWindow()).resolves.toBe(false)
    await expect(setPetClickThrough(true)).resolves.toBe(false)
    await expect(setPetShowOverFullscreen(true)).resolves.toBe(false)
    await expect(setPetWindowPosition(1, 1, 1)).resolves.toBe(false)
    await expect(setPetWindowSize(1, 1)).resolves.toBeNull()
    await expect(getPetWindowPosition()).resolves.toBeNull()
    await expect(getPetCursorPosition()).resolves.toBeNull()
    await expect(getPetWorkArea()).resolves.toBeNull()
    await expect(isPetWindowOpen()).resolves.toBe(false)
    expect(mockInvoke).not.toHaveBeenCalled()
  })
})

describe("lib/tauri/pet-window — native event subscriptions", () => {
  /** Flush the dynamic `import()` + the two chained `.then`s inside subscribe(). */
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

  it.each([
    ["onPetSuspend", onPetSuspend, "pet://suspend"],
    ["onPetResume", onPetResume, "pet://resume"],
    ["onPetPositionReset", onPetPositionReset, "pet://position-reset"],
    ["onPetWorkAreaChanged", onPetWorkAreaChanged, "pet://work-area-changed"],
  ])("%s listens on %s and invokes the handler", async (_name, subscribeFn, event) => {
    mockListen.mockResolvedValue(jest.fn())
    const handler = jest.fn()
    subscribeFn(handler)
    await flush()

    expect(mockListen).toHaveBeenCalledWith(event, expect.any(Function))
    mockListen.mock.calls[0][1]({ payload: undefined })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it("onPetNativeStateChanged forwards a well-formed payload", async () => {
    mockListen.mockResolvedValue(jest.fn())
    const handler = jest.fn()
    onPetNativeStateChanged(handler)
    await flush()

    expect(mockListen).toHaveBeenCalledWith("pet://state-changed", expect.any(Function))
    mockListen.mock.calls[0][1]({ payload: { open: true, clickThrough: false } })
    expect(handler).toHaveBeenCalledWith({ open: true, clickThrough: false })
    mockListen.mock.calls[0][1]({ payload: { open: true, clickThrough: null } })
    expect(handler).toHaveBeenCalledWith({ open: true, clickThrough: null })
  })

  it("reports tray intent separately from applied, rejected, or absent native windows", async () => {
    mockListen.mockResolvedValue(jest.fn())
    const handler = jest.fn()
    onPetClickThroughRecovery(handler)
    await flush()
    expect(mockListen).toHaveBeenCalledWith("pet://click-through-recovery", expect.any(Function))
    for (const payload of ["applied", "rejected", "absent", "unconfirmed", "unknown", undefined]) {
      mockListen.mock.calls[0][1]({ payload })
    }
    expect(handler.mock.calls).toEqual([["applied"], ["rejected"], ["absent"], ["unconfirmed"]])
  })

  it.each([
    ["null", null],
    ["a partial payload", { open: true }],
    ["a mistyped payload", { open: "yes", clickThrough: false }],
  ])("onPetNativeStateChanged drops %s", async (_label, payload) => {
    mockListen.mockResolvedValue(jest.fn())
    const handler = jest.fn()
    onPetNativeStateChanged(handler)
    await flush()

    mockListen.mock.calls[0][1]({ payload })
    expect(handler).not.toHaveBeenCalled()
  })

  it("returns an inert disposer and never listens off Tauri", async () => {
    mockIsTauri = false
    const dispose = onPetSuspend(jest.fn())
    await flush()

    expect(mockListen).not.toHaveBeenCalled()
    expect(() => dispose()).not.toThrow()
  })

  it("unlistens on dispose", async () => {
    const off = jest.fn()
    mockListen.mockResolvedValue(off)
    const dispose = onPetSuspend(jest.fn())
    await flush()

    dispose()
    expect(off).toHaveBeenCalledTimes(1)
  })

  it("unlistens immediately when disposed before listen resolves", async () => {
    const off = jest.fn()
    mockListen.mockResolvedValue(off)
    const dispose = onPetSuspend(jest.fn())
    dispose() // dispose before the dynamic import settles
    await flush()

    expect(off).toHaveBeenCalledTimes(1)
  })

  it("warns and stays inert when listen() itself rejects", async () => {
    mockListen.mockRejectedValue(new Error("listen boom"))
    const dispose = onPetSuspend(jest.fn())
    await flush()

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("subscribe(pet://suspend) failed"),
      expect.anything(),
      expect.objectContaining({ error: expect.objectContaining({ message: "listen boom" }) })
    )
    expect(() => dispose()).not.toThrow()
  })

  // Regression: Tauri's async `_unlisten` evaluates `listeners[eventId].handlerId`
  // and rejects when the registration eval has not landed (StrictMode remount).
  // The disposer must swallow it — a floating `unlisten()` surfaced it as an
  // unhandled rejection that crashed the renderer.
  it("does not surface an unhandled rejection when the unlisten rejects on dispose", async () => {
    const onUnhandled = jest.fn()
    process.on("unhandledRejection", onUnhandled)
    try {
      const off = jest.fn(() => Promise.reject(new TypeError("listeners[eventId].handlerId")))
      mockListen.mockResolvedValue(off)
      const dispose = onPetSuspend(jest.fn())
      await flush()

      expect(() => dispose()).not.toThrow()
      await flush()
      expect(off).toHaveBeenCalledTimes(1)
      expect(onUnhandled).not.toHaveBeenCalled()
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })

  // Same race, early-dispose branch: `if (disposed) off()` floated its rejection
  // past the trailing `.catch`, because the promise was never returned.
  it("does not surface an unhandled rejection when the early-dispose unlisten rejects", async () => {
    const onUnhandled = jest.fn()
    process.on("unhandledRejection", onUnhandled)
    try {
      const off = jest.fn(() => Promise.reject(new TypeError("listeners[eventId].handlerId")))
      mockListen.mockResolvedValue(off)
      const dispose = onPetSuspend(jest.fn())
      dispose()
      await flush()

      expect(off).toHaveBeenCalledTimes(1)
      expect(onUnhandled).not.toHaveBeenCalled()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      process.off("unhandledRejection", onUnhandled)
    }
  })
})

describe("lib/tauri/pet-window — command rejection is swallowed", () => {
  it("each wrapper warns and returns a benign value when invoke rejects", async () => {
    mockInvoke.mockRejectedValue(new Error("boom"))
    await expect(openPetWindow({ width: 1, height: 1, clickThrough: false })).resolves.toBe(false)
    await expect(closePetWindow()).resolves.toBe(false)
    await expect(destroyPetWindow()).resolves.toBe(false)
    await expect(setPetClickThrough(true)).resolves.toBe(false)
    await expect(setPetWindowPosition(1, 1, 1)).resolves.toBe(false)
    await expect(setPetWindowSize(1, 1)).resolves.toBeNull()
    await expect(getPetWindowPosition()).resolves.toBeNull()
    await expect(getPetWorkArea()).resolves.toBeNull()
    await expect(isPetWindowOpen()).resolves.toBe(false)
    expect(warnSpy).toHaveBeenCalledTimes(9)
  })
})
