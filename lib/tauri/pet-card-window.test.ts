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
jest.mock("@/lib/platform/detect", () => ({
  isTauri: () => mockIsTauri,
}))

import {
  decodePetCardAppearance,
  capturePetCardScreen,
  destroyPetCard,
  getPetCardWindowState,
  hidePetCard,
  isPetCardOpen,
  onPetCardAppearance,
  onPetCardMoved,
  onPetCardPinned,
  onPetCardVisibility,
  openPetCard,
  setPetCardPinned,
} from "./pet-card-window"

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

/** Let the dynamic `import()` and the chained `.then`s inside subscribe() settle. */
async function flush() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

describe("pet card window commands", () => {
  it("opens with the pin, the last position and focus", async () => {
    mockInvoke.mockResolvedValue(undefined)
    await expect(
      openPetCard({ pinned: true, lastPosition: { x: 10, y: 20 }, focus: true })
    ).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith("open_pet_card", {
      opts: { pinned: true, lastPosition: { x: 10, y: 20 }, focus: true },
    })
  })

  it("leaves out a missing or malformed last position", async () => {
    mockInvoke.mockResolvedValue(undefined)
    await openPetCard({ pinned: false, lastPosition: null })
    await openPetCard({ pinned: false, lastPosition: { x: Number.NaN, y: 1 } })
    expect(mockInvoke).toHaveBeenNthCalledWith(1, "open_pet_card", {
      opts: { pinned: false, focus: false },
    })
    expect(mockInvoke).toHaveBeenNthCalledWith(2, "open_pet_card", {
      opts: { pinned: false, focus: false },
    })
  })

  it.each([
    ["hidePetCard", () => hidePetCard(), "hide_pet_card", undefined],
    ["destroyPetCard", () => destroyPetCard(), "destroy_pet_card", undefined],
    ["setPetCardPinned", () => setPetCardPinned(true), "set_pet_card_pinned", { pinned: true }],
  ] as const)("%s invokes %s", async (_name, call, command, args) => {
    mockInvoke.mockResolvedValue(undefined)
    await expect(call()).resolves.toBe(true)
    expect(mockInvoke).toHaveBeenCalledWith(command, args)
  })

  it("returns the card's screenshot as a PNG file, or why there is none", async () => {
    mockInvoke.mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer)
    const shot = await capturePetCardScreen()
    expect(mockInvoke).toHaveBeenCalledWith("capture_pet_card_screen")
    expect(shot.ok && [shot.file.type, shot.file.size]).toEqual(["image/png", 3])
    expect(shot.ok && shot.file.name).toMatch(/^screenshot-[\d_-]+\.png$/)
    mockInvoke.mockRejectedValueOnce("permission")
    await expect(capturePetCardScreen()).resolves.toEqual({ ok: false, reason: "permission" })
    mockInvoke.mockRejectedValueOnce("failed")
    await expect(capturePetCardScreen()).resolves.toEqual({ ok: false, reason: "failed" })
  })

  it("turns a failed command into false and a warning", async () => {
    mockInvoke.mockRejectedValue(new Error("boom"))
    await expect(hidePetCard()).resolves.toBe(false)
    expect(warnSpy).toHaveBeenCalled()
  })

  it("does nothing off Tauri", async () => {
    mockIsTauri = false
    await expect(openPetCard({ pinned: false })).resolves.toBe(false)
    await expect(isPetCardOpen()).resolves.toBe(false)
    await expect(getPetCardWindowState()).resolves.toBeNull()
    expect(mockInvoke).not.toHaveBeenCalled()
  })

  it("reads whether the card is open", async () => {
    mockInvoke.mockResolvedValueOnce(true).mockResolvedValueOnce("yes")
    await expect(isPetCardOpen()).resolves.toBe(true)
    await expect(isPetCardOpen()).resolves.toBe(false)
    mockInvoke.mockRejectedValueOnce(new Error("gone"))
    await expect(isPetCardOpen()).resolves.toBe(false)
  })

  it("reads the window state strictly", async () => {
    mockInvoke.mockResolvedValueOnce({
      pinned: true,
      appearance: { material: "liquidGlass", reduceTransparency: false },
    })
    await expect(getPetCardWindowState()).resolves.toEqual({
      pinned: true,
      appearance: { material: "liquidGlass", reduceTransparency: false },
    })
    mockInvoke.mockResolvedValueOnce({
      pinned: true,
      appearance: { material: "acrylic", reduceTransparency: false },
    })
    await expect(getPetCardWindowState()).resolves.toBeNull()
    mockInvoke.mockResolvedValueOnce({ pinned: "no" })
    await expect(getPetCardWindowState()).resolves.toBeNull()
  })
})

describe("decodePetCardAppearance", () => {
  it("takes the four materials and nothing else", () => {
    for (const material of ["liquidGlass", "hudWindow", "mica", "opaque"]) {
      expect(decodePetCardAppearance({ material, reduceTransparency: true })).toEqual({
        material,
        reduceTransparency: true,
      })
    }
    expect(decodePetCardAppearance({ material: "acrylic", reduceTransparency: false })).toBeNull()
    expect(decodePetCardAppearance({ material: "mica" })).toBeNull()
    expect(decodePetCardAppearance(null)).toBeNull()
  })
})

describe("pet card window events", () => {
  function captureListener(event: string) {
    let captured: ((e: { payload: unknown }) => void) | null = null
    const unlisten = jest.fn()
    mockListen.mockImplementation((name: string, handler: (e: { payload: unknown }) => void) => {
      if (name === event) captured = handler
      return Promise.resolve(unlisten)
    })
    return {
      emit: (payload: unknown) => captured?.({ payload }),
      unlisten,
    }
  }

  it("passes on visibility changes and ignores malformed ones", async () => {
    const source = captureListener("pet-card://visibility")
    const handler = jest.fn()
    const dispose = onPetCardVisibility(handler)
    await flush()
    source.emit({ open: true })
    source.emit({ open: "yes" })
    source.emit({ open: false })
    expect(handler.mock.calls).toEqual([[true], [false]])
    dispose()
    expect(source.unlisten).toHaveBeenCalled()
  })

  it("passes on moves with finite coordinates only", async () => {
    const source = captureListener("pet-card://moved")
    const handler = jest.fn()
    onPetCardMoved(handler)
    await flush()
    source.emit({ x: 4, y: 5 })
    source.emit({ x: Number.POSITIVE_INFINITY, y: 5 })
    expect(handler.mock.calls).toEqual([[{ x: 4, y: 5 }]])
  })

  it("passes on pin changes", async () => {
    const source = captureListener("pet-card://pinned")
    const handler = jest.fn()
    onPetCardPinned(handler)
    await flush()
    source.emit({ pinned: true })
    source.emit({})
    expect(handler.mock.calls).toEqual([[true]])
  })

  it("passes on decoded appearances", async () => {
    const source = captureListener("pet-card://appearance")
    const handler = jest.fn()
    onPetCardAppearance(handler)
    await flush()
    source.emit({ material: "opaque", reduceTransparency: true })
    source.emit({ material: "glass", reduceTransparency: true })
    expect(handler.mock.calls).toEqual([[{ material: "opaque", reduceTransparency: true }]])
  })

  it("unlistens at once when disposed before listen resolves", async () => {
    const unlisten = jest.fn()
    mockListen.mockReturnValue(Promise.resolve(unlisten))
    const dispose = onPetCardPinned(jest.fn())
    dispose()
    await flush()
    expect(unlisten).toHaveBeenCalled()
  })

  it("never listens off Tauri", async () => {
    mockIsTauri = false
    const dispose = onPetCardVisibility(jest.fn())
    await flush()
    expect(mockListen).not.toHaveBeenCalled()
    dispose()
  })
})
