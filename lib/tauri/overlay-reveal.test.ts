/**
 * @jest-environment jsdom
 */

// Platform probe — reveal is Tauri-only. Preserve the module's other exports.
let mockIsTauri = false
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: () => mockIsTauri,
}))

// `@/lib/tauri/os` transitively loads the heavy Tauri transport chain (which
// calls `isTauri()` at module init → a TDZ crash under this file's mock), so
// stub the one leaf reveal uses. It also lets us drive the macOS branch.
let mockIsMac = false
jest.mock("@/lib/tauri/os", () => ({ isMacPlatform: () => mockIsMac }))

const revealPetWindowMock = jest.fn().mockResolvedValue(true)
const revealIslandWindowMock = jest.fn().mockResolvedValue(true)
const revealPetCardMock = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/tauri/overlay-windows", () => ({
  revealPetWindow: (focus: boolean) => revealPetWindowMock(focus),
  revealIslandWindow: (focus: boolean) => revealIslandWindowMock(focus),
  revealPetCard: () => revealPetCardMock(),
}))

// Same rationale as the `@/lib/tauri/os` stub above: `@/lib/tauri/tray-panel`
// imports `@/lib/tauri`, whose transport picker calls `isTauri()` at module
// init → a TDZ crash under this file's mock.
const revealTrayPanelMock = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/tauri/tray-panel", () => ({
  revealTrayPanel: (focus: boolean) => revealTrayPanelMock(focus),
}))

let mockWindowRole: ReturnType<typeof import("@/lib/platform/window-role").getWindowRole> =
  "overlay"
jest.mock("@/lib/platform/window-role", () => ({
  getWindowRole: () => mockWindowRole,
  PET_WINDOW_LABEL: "pet",
  ISLAND_WINDOW_LABEL: "island",
}))

// Tauri window API reached via dynamic import inside the reveal.
const showMock = jest.fn().mockResolvedValue(undefined)
const setFocusMock = jest.fn().mockResolvedValue(undefined)
const innerSizeMock = jest.fn().mockResolvedValue({ width: 200, height: 240 })
const setSizeMock = jest.fn().mockResolvedValue(undefined)
const setResizableMock = jest.fn().mockResolvedValue(undefined)
const isVisibleMock = jest.fn().mockResolvedValue(true)
jest.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    show: showMock,
    isVisible: isVisibleMock,
    setFocus: setFocusMock,
    innerSize: innerSizeMock,
    setSize: setSizeMock,
    setResizable: setResizableMock,
  }),
}))
jest.mock("@tauri-apps/api/dpi", () => ({
  PhysicalSize: class {
    constructor(
      public width: number,
      public height: number
    ) {}
  },
}))

import { scheduleOverlayWindowReveal } from "./overlay-reveal"

const rafCallbacks: FrameRequestCallback[] = []
let rafSpy: jest.SpyInstance
let cancelRafSpy: jest.SpyInstance

/** Run every queued rAF callback (draining the queue snapshot taken first). */
function flushRaf() {
  const pending = rafCallbacks.splice(0, rafCallbacks.length)
  for (const cb of pending) cb(performance.now())
}

/** Let the reveal's dynamic imports + awaited window ops settle. */
async function flushAsync() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

beforeEach(() => {
  mockIsTauri = false
  mockIsMac = false
  mockWindowRole = "overlay"
  showMock.mockClear()
  setFocusMock.mockClear()
  innerSizeMock.mockClear()
  innerSizeMock.mockResolvedValue({ width: 200, height: 240 })
  setSizeMock.mockClear()
  setResizableMock.mockClear()
  revealPetWindowMock.mockClear()
  revealPetWindowMock.mockResolvedValue(true)
  revealIslandWindowMock.mockClear()
  revealPetCardMock.mockClear()
  revealPetCardMock.mockResolvedValue(true)
  isVisibleMock.mockClear()
  isVisibleMock.mockResolvedValue(true)
  rafCallbacks.length = 0
  rafSpy = jest.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafCallbacks.push(cb)
    return rafCallbacks.length
  })
  cancelRafSpy = jest.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
})

afterEach(() => {
  rafSpy.mockRestore()
  cancelRafSpy.mockRestore()
})

describe("scheduleOverlayWindowReveal", () => {
  it("is a no-op off Tauri (web / tests never open pet windows)", () => {
    const cancel = scheduleOverlayWindowReveal()
    expect(rafSpy).not.toHaveBeenCalled()
    cancel() // must be safe to call
    expect(cancelRafSpy).not.toHaveBeenCalled()
  })

  it("reveals through the native owner only after two rAFs, then forces a resize recomposite", async () => {
    mockIsTauri = true
    scheduleOverlayWindowReveal()

    // Not shown until BOTH rAFs (layout + post-commit) have run.
    expect(revealPetWindowMock).not.toHaveBeenCalled()
    flushRaf() // rAF #1 only schedules rAF #2
    expect(revealPetWindowMock).not.toHaveBeenCalled()
    flushRaf() // rAF #2 runs the reveal (dynamic import + native reveal)
    await flushAsync()

    // Off macOS the pet windows still go through the generation-guarded
    // native reveal, never a raw `show()` that a pending close cannot cancel.
    expect(revealPetWindowMock).toHaveBeenCalledWith(false)
    expect(showMock).not.toHaveBeenCalled()
    // No focus by default — the sprite overlay must never steal focus.
    expect(setFocusMock).not.toHaveBeenCalled()
    // Windows quirk workaround: +1px nudge, restore, re-pin resizable(false).
    expect(setResizableMock).toHaveBeenNthCalledWith(1, true)
    expect(setSizeMock).toHaveBeenCalledTimes(2)
    expect(setSizeMock.mock.calls[0][0]).toMatchObject({ width: 200, height: 241 })
    expect(setSizeMock.mock.calls[1][0]).toMatchObject({ width: 200, height: 240 })
    expect(setResizableMock).toHaveBeenNthCalledWith(2, false)
  })

  it("skips the resize nudge on macOS (protects the NSPanel style mask)", async () => {
    mockIsTauri = true
    mockIsMac = true
    scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf()
    await flushAsync()

    // Native NSPanel reveal uses `orderFrontRegardless`, so the pet remains
    // visible without activating Cognia or racing generic NSWindow.show().
    expect(revealPetWindowMock).toHaveBeenCalledWith(false)
    expect(showMock).not.toHaveBeenCalled()
    expect(setResizableMock).not.toHaveBeenCalled()
    expect(setSizeMock).not.toHaveBeenCalled()
  })

  it("does not wait for requestAnimationFrame before revealing a hidden macOS panel", async () => {
    mockIsTauri = true
    mockIsMac = true
    mockWindowRole = "island"

    scheduleOverlayWindowReveal()
    await flushAsync()

    expect(rafSpy).not.toHaveBeenCalled()
    expect(revealIslandWindowMock).toHaveBeenCalledWith(false)
  })

  it("routes the macOS island reveal to the island-specific NSPanel command", async () => {
    mockIsTauri = true
    mockIsMac = true
    mockWindowRole = "island"
    scheduleOverlayWindowReveal({ focus: true })
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(revealIslandWindowMock).toHaveBeenCalledWith(true)
    expect(revealPetWindowMock).not.toHaveBeenCalled()
    expect(showMock).not.toHaveBeenCalled()
    expect(setFocusMock).not.toHaveBeenCalled()
  })

  it("routes the macOS pet card reveal to its own native command", async () => {
    mockIsTauri = true
    mockIsMac = true
    mockWindowRole = "pet-card"
    scheduleOverlayWindowReveal()
    await flushAsync()

    expect(revealPetCardMock).toHaveBeenCalledTimes(1)
    expect(revealPetWindowMock).not.toHaveBeenCalled()
    expect(showMock).not.toHaveBeenCalled()
    expect(setSizeMock).not.toHaveBeenCalled()
  })

  it("reveals the pet card through its native owner off macOS and leaves it resizable", async () => {
    mockIsTauri = true
    mockWindowRole = "pet-card"
    scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(revealPetCardMock).toHaveBeenCalledTimes(1)
    expect(showMock).not.toHaveBeenCalled()
    expect(setSizeMock).toHaveBeenCalledTimes(2)
    // The person resizes the card, so the nudge restores resizable(true).
    expect(setResizableMock).toHaveBeenLastCalledWith(true)
  })

  it("skips the pet card nudge when its native owner refused the reveal", async () => {
    mockIsTauri = true
    mockWindowRole = "pet-card"
    revealPetCardMock.mockResolvedValueOnce(false)
    scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(revealPetCardMock).toHaveBeenCalledTimes(1)
    expect(setSizeMock).not.toHaveBeenCalled()
  })

  it("routes the macOS tray-panel reveal to its own NSPanel command", async () => {
    mockIsTauri = true
    mockIsMac = true
    mockWindowRole = "tray-panel"
    scheduleOverlayWindowReveal({ focus: true })
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(revealTrayPanelMock).toHaveBeenCalledWith(true)
    expect(revealPetWindowMock).not.toHaveBeenCalled()
    expect(revealIslandWindowMock).not.toHaveBeenCalled()
    expect(showMock).not.toHaveBeenCalled()
  })

  it("falls back to the generic show path for the tray panel off macOS", async () => {
    // Windows/Linux have no NSPanel — the shared show + resize-nudge path runs
    // for the tray panel exactly as it does for the pet windows.
    mockIsTauri = true
    mockIsMac = false
    mockWindowRole = "tray-panel"
    scheduleOverlayWindowReveal({ focus: true })
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(revealTrayPanelMock).not.toHaveBeenCalled()
    expect(showMock).toHaveBeenCalled()
  })

  it("hands a focus request for the pet figure to its native owner off macOS", async () => {
    mockIsTauri = true
    mockWindowRole = "overlay"
    scheduleOverlayWindowReveal({ focus: true })
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(revealPetWindowMock).toHaveBeenCalledWith(true)
    expect(showMock).not.toHaveBeenCalled()
    expect(setSizeMock).toHaveBeenCalledTimes(2)
  })

  it("skips the nudge when the native owner refused the reveal (a close won)", async () => {
    mockIsTauri = true
    // The generation check suppressed the show: the window stayed hidden.
    isVisibleMock.mockResolvedValue(false)
    scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(revealPetWindowMock).toHaveBeenCalledTimes(1)
    expect(setResizableMock).not.toHaveBeenCalled()
    expect(setSizeMock).not.toHaveBeenCalled()
  })

  it("skips the nudge when the native reveal command failed", async () => {
    mockIsTauri = true
    revealPetWindowMock.mockResolvedValue(false)
    scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf()
    await flushAsync()
    expect(isVisibleMock).not.toHaveBeenCalled()
    expect(setSizeMock).not.toHaveBeenCalled()
  })

  it("focuses after showing for non-pet windows on the generic path", async () => {
    mockIsTauri = true
    mockWindowRole = "tray-panel"
    scheduleOverlayWindowReveal({ focus: true })
    flushRaf()
    flushRaf()
    await flushAsync()

    expect(showMock).toHaveBeenCalledTimes(1)
    expect(setFocusMock).toHaveBeenCalledTimes(1)
    // Focus must land after show (an invisible window cannot take focus).
    expect(showMock.mock.invocationCallOrder[0]).toBeLessThan(
      setFocusMock.mock.invocationCallOrder[0]
    )
  })

  it("cancel before the rAFs fire prevents the reveal entirely", async () => {
    mockIsTauri = true
    const cancel = scheduleOverlayWindowReveal()
    cancel()
    expect(cancelRafSpy).toHaveBeenCalled()
    flushRaf()
    flushRaf()
    await flushAsync()
    expect(revealPetWindowMock).not.toHaveBeenCalled()
  })

  it("cancel while the dynamic import is in flight aborts before showing", async () => {
    mockIsTauri = true
    const cancel = scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf() // reveal kicked off; imports are pending microtasks
    cancel()
    await flushAsync()
    expect(revealPetWindowMock).not.toHaveBeenCalled()
  })

  it("cancel between show and the nudge skips the resize dance", async () => {
    mockIsTauri = true
    let cancel: () => void = () => {}
    innerSizeMock.mockImplementation(async () => {
      cancel() // flips the cancelled flag before the post-innerSize check
      return { width: 200, height: 240 }
    })
    cancel = scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf()
    await flushAsync()
    expect(revealPetWindowMock).toHaveBeenCalledTimes(1)
    expect(setResizableMock).not.toHaveBeenCalled()
    expect(setSizeMock).not.toHaveBeenCalled()
  })

  it("swallows window-op failures (best-effort reveal)", async () => {
    mockIsTauri = true
    mockWindowRole = "tray-panel"
    showMock.mockRejectedValueOnce(new Error("denied"))
    scheduleOverlayWindowReveal()
    flushRaf()
    flushRaf()
    await flushAsync()
    // No throw, and the nudge never ran.
    expect(setSizeMock).not.toHaveBeenCalled()
  })
})
