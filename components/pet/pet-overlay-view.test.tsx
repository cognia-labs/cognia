/**
 * @jest-environment jsdom
 */
import "@/components/interactions/test-pointer-polyfill"
import { act, fireEvent, render, screen } from "@testing-library/react"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

let animationState = "idle"
let oneShotValue: string | null = null
const animationArgs = jest.fn()
const mockActionEnd = jest.fn()
jest.mock("@/hooks/pet/use-pet-animation-state", () => ({
  usePetAnimationState: (...args: unknown[]) => {
    animationArgs(...args)
    return { state: animationState, oneShot: oneShotValue, onActionEnd: mockActionEnd }
  },
}))

const rendererProps = jest.fn()
jest.mock("./pet-renderer", () => ({
  PetRenderer: (props: { onHitTestChange: (test: () => string) => void }) => {
    rendererProps(props)
    props.onHitTestChange(() => "body")
    return <div data-testid="pet-renderer" />
  },
}))

let figureDeps: { onSnapshot: (snapshot: unknown) => void } | null = null
const requestDnd = jest.fn()
const openSettings = jest.fn()
const openCard = jest.fn()
const setHidden = jest.fn()
const toggleCard = jest.fn()
const bridgeDispose = jest.fn()
jest.mock("@/lib/pet/figure/bridge", () => ({
  startFigureBridge: (deps: { onSnapshot: (snapshot: unknown) => void }) => {
    figureDeps = deps
    return { requestDnd, openSettings, openCard, toggleCard, setHidden, dispose: bridgeDispose }
  },
}))

const showPetFigureMenu = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/pet/figure/context-menu", () => ({
  showPetFigureMenu: (...args: unknown[]) => showPetFigureMenu(...args),
}))

const hideDesktopPetWindow = jest.fn().mockResolvedValue(undefined)
const moveDesktopPetBy = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/pet/commands", () => ({
  hideDesktopPetWindow: () => hideDesktopPetWindow(),
  moveDesktopPetBy: (...args: number[]) => moveDesktopPetBy(...args),
}))

const getPetWindowPosition = jest.fn()
const getPetCursorPosition = jest.fn().mockResolvedValue(null)
const setPetWindowPosition = jest.fn()
let workAreaValue: unknown = { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 }
let suspendHandler: (() => void) | null = null
let resumeHandler: (() => void) | null = null
let workAreaHandler: (() => void) | null = null
let positionResetHandler: (() => void) | null = null
jest.mock("@/lib/tauri/pet-window", () => ({
  getPetWindowPosition: () => getPetWindowPosition(),
  getPetCursorPosition: () => getPetCursorPosition(),
  setPetWindowPosition: (...args: unknown[]) => setPetWindowPosition(...args),
  getPetWorkArea: () => Promise.resolve(workAreaValue),
  onPetPositionReset: (handler: () => void) => {
    positionResetHandler = handler
    return () => (positionResetHandler = null)
  },
  onPetSuspend: (handler: () => void) => {
    suspendHandler = handler
    return () => (suspendHandler = null)
  },
  onPetResume: (handler: () => void) => {
    resumeHandler = handler
    return () => (resumeHandler = null)
  },
  onPetWorkAreaChanged: (handler: () => void) => {
    workAreaHandler = handler
    return () => (workAreaHandler = null)
  },
}))

const scheduleOverlayWindowReveal = jest.fn(() => () => {})
jest.mock("@/lib/tauri/overlay-reveal", () => ({
  scheduleOverlayWindowReveal: () => scheduleOverlayWindowReveal(),
}))

jest.mock("@/lib/platform/os", () => ({ isMacOs: () => false }))

const locomotionArgs = jest.fn()
const beginThrow = jest.fn()
const cancelThrow = jest.fn()
jest.mock("@/hooks/pet/use-pet-locomotion", () => ({
  usePetLocomotion: (args: unknown) => {
    locomotionArgs(args)
    return { locomotion: { mode: "resting", facing: "right" }, beginThrow, cancelThrow }
  },
}))

const saveMock = jest.fn().mockResolvedValue(undefined)
let settingsValue: PetSettings
let delayPresentation = false
let sendPresentation: (value: PetSettings) => void
const followerDispose = jest.fn()
jest.mock("@/lib/pet/settings-sync", () => ({
  followPetPresentation: (applyLocal: (value: PetSettings) => void) => {
    sendPresentation = applyLocal
    if (!delayPresentation) applyLocal(settingsValue)
    return followerDispose
  },
  savePetRestingPosition: (sample: unknown) => saveMock(sample),
}))

import { PetOverlayView } from "./pet-overlay-view"
import { usePetStore } from "@/stores/pet/pet-store"

const BONES = { species: "cat" }
const LOOK = { bones: BONES, selection: { skinId: "svg" } }

/** Send what the main window publishes; idle and nothing unread unless the test says so. */
function sendSnapshot(snapshot: object | null) {
  act(() =>
    figureDeps?.onSnapshot(
      snapshot && { activity: "idle", unread: { count: 0, reply: null }, ...snapshot }
    )
  )
}

function lastRendererProps(): Record<string, unknown> {
  return rendererProps.mock.calls.at(-1)?.[0] as Record<string, unknown>
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

const rafCallbacks: FrameRequestCallback[] = []
let rafSpy: jest.SpyInstance
let cancelRafSpy: jest.SpyInstance

function flushRaf() {
  const cbs = [...rafCallbacks]
  rafCallbacks.length = 0
  for (const cb of cbs) cb(0)
}

beforeEach(() => {
  jest.clearAllMocks()
  usePetStore.getState().reset()
  delayPresentation = false
  figureDeps = null
  animationState = "idle"
  oneShotValue = null
  workAreaValue = { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, positionGeneration: 2 }
  getPetWindowPosition.mockResolvedValue({ x: 100, y: 200, positionGeneration: 2 })
  setPetWindowPosition.mockResolvedValue(true)
  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true })
  settingsValue = {
    ...DEFAULT_PET_SETTINGS,
    enabled: true,
    motion: "auto",
    desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, enabled: true, clickThrough: false, size: 160 },
  }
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

describe("PetOverlayView", () => {
  it("waits for the presentation before rendering an early snapshot with reduced motion", () => {
    delayPresentation = true
    render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: null })
    act(() => workAreaHandler?.())
    expect(moveDesktopPetBy).not.toHaveBeenCalled()
    expect(getPetCursorPosition).not.toHaveBeenCalled()
    expect(rendererProps).not.toHaveBeenCalled()
    act(() => sendPresentation({ ...settingsValue, motion: "reduced" }))
    expect(rendererProps.mock.calls[0][0]).toMatchObject({ size: 160, reducedMotion: true })
  })
  it("polls only while a visible, resting skin can actually use gaze", async () => {
    jest.useFakeTimers()
    try {
      const { unmount } = render(<PetOverlayView />)
      sendSnapshot({ look: { ...LOOK, selection: { skinId: "media", packId: "m" } } })
      await act(() => jest.advanceTimersByTimeAsync(2900))
      expect(getPetCursorPosition).toHaveBeenCalledTimes(0)
      sendSnapshot({ look: LOOK })
      await flush()
      expect(getPetCursorPosition).toHaveBeenCalledTimes(1)
      act(() => suspendHandler?.())
      await act(() => jest.advanceTimersByTimeAsync(300))
      expect(getPetCursorPosition).toHaveBeenCalledTimes(1)
      act(() => resumeHandler?.())
      await flush()
      expect(getPetCursorPosition).toHaveBeenCalledTimes(2)
      animationState = "thinking"
      sendSnapshot({ look: LOOK, activity: "thinking" })
      await act(() => jest.advanceTimersByTimeAsync(300))
      expect(getPetCursorPosition).toHaveBeenCalledTimes(2)
      unmount()
    } finally {
      jest.useRealTimers()
    }
  })

  it("paints through to the desktop and reveals after the first frame", () => {
    const { unmount } = render(<PetOverlayView />)
    expect(document.documentElement.dataset.petOverlay).toBe("1")
    expect(scheduleOverlayWindowReveal).toHaveBeenCalledTimes(1)
    unmount()
    expect(document.documentElement.dataset.petOverlay).toBeUndefined()
    expect(followerDispose).toHaveBeenCalled()
  })

  it("draws nothing until the main window sends the look, then the figure", () => {
    render(<PetOverlayView />)
    expect(screen.queryByTestId("pet-overlay-pet")).toBeNull()
    sendSnapshot({ look: LOOK, dndUntil: null })
    expect(screen.getByTestId("pet-overlay-pet")).toBeInTheDocument()
    expect(lastRendererProps()).toMatchObject({
      bones: BONES,
      selection: { skinId: "svg" },
      size: 160,
      paused: false,
    })
  })

  it("lets go of the figure when the main window does, and forgets it on unmount", () => {
    const { unmount } = render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: null })
    sendSnapshot(null)
    expect(screen.queryByTestId("pet-overlay-pet")).toBeNull()
    sendSnapshot({ look: LOOK, dndUntil: null })
    unmount()
    expect(bridgeDispose).toHaveBeenCalled()
    expect(usePetStore.getState().figure).toBeNull()
  })

  it("rests while do not disturb runs: sleeping, still and not following the cursor", () => {
    render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: Date.now() + 60_000 })
    expect(animationArgs).toHaveBeenLastCalledWith("sleeping", false, {
      suspended: false,
      speaking: false,
    })
    expect(lastRendererProps().paused).toBe(true)
    expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("data-dnd", "on")
    expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelResting")
  })

  it("lets the Live2D renderer finish its own one-shots", () => {
    render(<PetOverlayView />)
    sendSnapshot({
      look: { bones: BONES, selection: { skinId: "live2d", modelId: "m" } },
      dndUntil: null,
    })
    expect(animationArgs).toHaveBeenLastCalledWith("idle", false, {
      suspended: false,
      speaking: false,
    })
    expect(lastRendererProps().onActionEnd).toBe(mockActionEnd)
  })

  it("forces reduced motion when the preference says so", () => {
    settingsValue = { ...settingsValue, motion: "reduced" }
    render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: null })
    expect(lastRendererProps().reducedMotion).toBe(true)
    expect(locomotionArgs).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }))
  })

  it("pauses while click-through is on", () => {
    settingsValue = {
      ...settingsValue,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, enabled: true, clickThrough: true, size: 160 },
    }
    render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: null })
    expect(lastRendererProps().paused).toBe(true)
  })

  describe("native menu", () => {
    it("opens on right-click and routes its choices to the main window", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      fireEvent.contextMenu(screen.getByTestId("pet-overlay-root"))
      expect(showPetFigureMenu).toHaveBeenCalledTimes(1)
      const [dndActive, labels, actions] = showPetFigureMenu.mock.calls[0]
      expect(dndActive).toBe(false)
      expect(labels).toMatchObject({
        card: "menu.card",
        dnd: "menu.dnd",
        hide: "menu.hide",
      })
      actions.openCard()
      expect(openCard).toHaveBeenCalledTimes(1)
      actions.startDnd(1_800_000)
      expect(requestDnd).toHaveBeenCalledWith({ action: "start", durationMs: 1_800_000 })
      actions.endDnd()
      expect(requestDnd).toHaveBeenCalledWith({ action: "end" })
      actions.openSettings()
      expect(openSettings).toHaveBeenCalled()
      actions.hide()
      expect(hideDesktopPetWindow).toHaveBeenCalled()
    })

    it("knows do not disturb is running", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: Date.now() + 60_000 })
      fireEvent.contextMenu(screen.getByTestId("pet-overlay-root"))
      expect(showPetFigureMenu.mock.calls[0][0]).toBe(true)
    })

    it("opens from the keyboard and stays shut while the window is suspended", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      fireEvent.keyDown(screen.getByTestId("pet-overlay-pet"), { key: "Enter" })
      expect(showPetFigureMenu).toHaveBeenCalledTimes(1)
      act(() => suspendHandler?.())
      fireEvent.contextMenu(screen.getByTestId("pet-overlay-root"))
      expect(showPetFigureMenu).toHaveBeenCalledTimes(1)
    })
  })

  it("nudges with the arrow keys, farther with Shift", () => {
    render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: null })
    const pet = screen.getByTestId("pet-overlay-pet")
    fireEvent.keyDown(pet, { key: "ArrowLeft" })
    fireEvent.keyDown(pet, { key: "ArrowDown", shiftKey: true })
    expect(moveDesktopPetBy).toHaveBeenNthCalledWith(1, -16, 0, 160)
    expect(moveDesktopPetBy).toHaveBeenNthCalledWith(2, 0, 48, 160)
  })

  it("clamps itself back on screen when the work area changes", () => {
    render(<PetOverlayView />)
    act(() => workAreaHandler?.())
    expect(moveDesktopPetBy).toHaveBeenCalledWith(0, 0, 160)
    act(() =>
      sendPresentation({
        ...settingsValue,
        desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 384 },
      })
    )
    act(() => workAreaHandler?.())
    expect(moveDesktopPetBy).toHaveBeenLastCalledWith(0, 0, 384)
  })

  it("reports document occlusion to the tray even without a native suspend", () => {
    render(<PetOverlayView />)
    const visibility = jest.spyOn(document, "visibilityState", "get")
    try {
      visibility.mockReturnValue("hidden")
      fireEvent(document, new Event("visibilitychange"))
      expect(setHidden).toHaveBeenLastCalledWith(true)
      visibility.mockReturnValue("visible")
      fireEvent(document, new Event("visibilitychange"))
      expect(setHidden).toHaveBeenLastCalledWith(false)
    } finally {
      visibility.mockRestore()
    }
  })

  it("pauses while natively hidden and reveals again on resume", () => {
    render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: null })
    act(() => suspendHandler?.())
    expect(lastRendererProps().paused).toBe(true)
    act(() => resumeHandler?.())
    expect(lastRendererProps().paused).toBe(false)
    expect(scheduleOverlayWindowReveal).toHaveBeenCalledTimes(2)
  })

  describe("drag, throw and tap", () => {
    function pointer(type: "down" | "move" | "up", x: number, y: number) {
      const target = screen.getByTestId("pet-overlay-pet")
      const init = { pointerId: 1, button: 0, screenX: x, screenY: y, clientX: x, clientY: y }
      if (type === "down") fireEvent.pointerDown(target, init)
      else if (type === "move") fireEvent.pointerMove(target, init)
      else fireEvent.pointerUp(target, init)
    }

    it("does not move or persist a drag when its origin could not be read", async () => {
      getPetWindowPosition.mockResolvedValue(null)
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      pointer("move", 50, 40)
      pointer("up", 50, 40)
      await flush()
      expect(setPetWindowPosition).not.toHaveBeenCalled()
      expect(saveMock).not.toHaveBeenCalled()
    })

    it("rejects a drag started before reset even if the work area read finished after it", async () => {
      getPetWindowPosition.mockResolvedValue({ x: 100, y: 200, positionGeneration: 1 })
      setPetWindowPosition.mockImplementationOnce(async (_x, _y, generation) => generation === 2)
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      pointer("move", 50, 40)
      pointer("up", 50, 40)
      await flush()
      expect(setPetWindowPosition).toHaveBeenCalledWith(140, 230, 1)
      expect(saveMock).not.toHaveBeenCalled()
    })

    it("keeps the last saved placement on a refused drop or a late receipt after hide", async () => {
      let acknowledge!: (moved: boolean) => void
      setPetWindowPosition.mockResolvedValueOnce(false)
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      await flush()
      pointer("move", 50, 40)
      pointer("up", 50, 40)
      await flush()
      expect(setPetWindowPosition).toHaveBeenCalledWith(140, 230, 2)
      expect(saveMock).not.toHaveBeenCalled()
      setPetWindowPosition.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (acknowledge = resolve))
      )
      pointer("down", 10, 10)
      pointer("move", 50, 40)
      pointer("up", 50, 40)
      await flush()
      act(() => suspendHandler?.())
      await act(async () => acknowledge(true))
      expect(saveMock).not.toHaveBeenCalled()
    })

    it("ignores a late placement receipt after the figure was resized", async () => {
      let acknowledge!: (moved: boolean) => void
      setPetWindowPosition.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (acknowledge = resolve))
      )
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      pointer("move", 50, 40)
      pointer("up", 50, 40)
      await flush()
      act(() =>
        sendPresentation({
          ...settingsValue,
          desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, enabled: true, size: 280 },
        })
      )
      expect(lastRendererProps().size).toBe(280)
      await act(async () => acknowledge(true))
      expect(saveMock).not.toHaveBeenCalled()
    })

    it("keeps a tap usable when the native window did not report a drag origin", async () => {
      getPetWindowPosition.mockResolvedValue(null)
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      await flush()
      pointer("up", 10, 10)
      expect(toggleCard).toHaveBeenCalledTimes(1)
      expect(saveMock).not.toHaveBeenCalled()
    })

    it("moves the window with a drag and persists where it was put down", async () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      await flush()
      pointer("move", 50, 40)
      flushRaf()
      expect(setPetWindowPosition).toHaveBeenCalledWith(140, 230, 2)
      pointer("up", 50, 40)
      await flush()
      expect(saveMock).toHaveBeenCalledWith({ x: 140, y: 230, positionGeneration: 2 })
      expect(beginThrow).not.toHaveBeenCalled()
    })

    it("ignores an old drag receipt after a native reset", async () => {
      let acknowledge!: (moved: boolean) => void
      setPetWindowPosition.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (acknowledge = resolve))
      )
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      pointer("move", 50, 40)
      pointer("up", 50, 40)
      await flush()
      expect(setPetWindowPosition).toHaveBeenCalledWith(140, 230, 2)
      act(() => positionResetHandler?.())
      await act(async () => acknowledge(true))
      expect(saveMock).not.toHaveBeenCalled()
    })

    it.each([
      { characterId: "other", look: LOOK },
      {
        characterId: "current",
        look: { ...LOOK, selection: { skinId: "media", packId: "mp_new" } },
      },
    ])("cancels the old flight and pending press when switching to %o", (next) => {
      render(<PetOverlayView />)
      sendSnapshot({ characterId: "current", look: LOOK })
      pointer("down", 10, 10)
      cancelThrow.mockClear()
      sendSnapshot({ characterId: "current", look: LOOK, activity: "working" })
      expect(cancelThrow).not.toHaveBeenCalled()
      sendSnapshot(next)
      pointer("up", 10, 10)
      expect(toggleCard).not.toHaveBeenCalled()
      expect(usePetStore.getState().oneShotQueue).toHaveLength(0)
      expect(cancelThrow).toHaveBeenCalledTimes(1)
    })

    it.each(["waiting", "error"])(
      "opens the card during %s without spending the touch cooldown",
      (state) => {
        animationState = state
        render(<PetOverlayView />)
        sendSnapshot({ look: LOOK, activity: state })
        const apply = rendererProps.mock.calls.at(-1)?.[0].onCapabilitiesChange
        act(() => apply({ oneShots: true, actions: ["petted"] }, 5000))
        pointer("down", 10, 10)
        pointer("up", 10, 10)
        expect(toggleCard).toHaveBeenCalledTimes(1)
        expect(usePetStore.getState().oneShotQueue).toHaveLength(0)
        animationState = "idle"
        sendSnapshot({ look: LOOK, activity: "idle" })
        pointer("down", 10, 10)
        pointer("up", 10, 10)
        expect(usePetStore.getState().oneShotQueue[0]?.name).toBe("petted")
      }
    )

    it("does not carry the previous character's cooldown to another user of the same skin", () => {
      render(<PetOverlayView />)
      sendSnapshot({ characterId: "a", look: LOOK })
      const apply = rendererProps.mock.calls.at(-1)?.[0].onCapabilitiesChange
      act(() => apply({ oneShots: true, actions: ["petted"] }, 5000))
      pointer("down", 10, 10)
      pointer("up", 10, 10)
      expect(usePetStore.getState().oneShotQueue[0]?.name).toBe("petted")
      sendSnapshot({ characterId: "b", look: LOOK })
      pointer("down", 10, 10)
      pointer("up", 10, 10)
      expect(usePetStore.getState().oneShotQueue[0]?.name).toBe("petted")
    })

    it("cancels an in-flight throw on a native reset without moving again", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      act(() => positionResetHandler?.())
      expect(cancelThrow).toHaveBeenCalled()
      expect(setPetWindowPosition).not.toHaveBeenCalled()
    })

    it("catches a figure that is still flying", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      expect(cancelThrow).toHaveBeenCalled()
    })

    it("ignores transparent pixels before the gesture can capture a pointer", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      const change = lastRendererProps().onHitTestChange as (test: () => null) => void
      change(() => null)
      pointer("down", 1, 1)
      pointer("up", 1, 1)
      expect(getPetWindowPosition).not.toHaveBeenCalled()
      expect(toggleCard).not.toHaveBeenCalled()
      expect(usePetStore.getState().oneShotQueue).toHaveLength(0)
    })

    it("plays a flourish for a tap, toggles the pet card and moves nothing", async () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 80, 20)
      await flush()
      pointer("up", 80, 20)
      expect(usePetStore.getState().oneShotQueue).toHaveLength(1)
      expect(toggleCard).toHaveBeenCalledTimes(1)
      expect(openCard).not.toHaveBeenCalled()
      expect(saveMock).not.toHaveBeenCalled()
    })

    it("opens the card without queueing a reaction the loaded model cannot play", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: { ...LOOK, selection: { skinId: "live2d", modelId: "idle" } } })
      const update = rendererProps.mock.calls.at(-1)?.[0].onCapabilitiesChange
      act(() => update({ gaze: false, oneShots: false, actions: [] }))
      pointer("down", 80, 20)
      pointer("up", 80, 20)
      expect(toggleCard).toHaveBeenCalledTimes(1)
      expect(usePetStore.getState().oneShotQueue).toEqual([])
    })

    it("does not touch the card when the figure is dragged", async () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      await flush()
      pointer("move", 50, 40)
      flushRaf()
      pointer("up", 50, 40)
      await flush()
      expect(toggleCard).not.toHaveBeenCalled()
    })

    it("leaves right-button presses to the menu", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      fireEvent.pointerDown(screen.getByTestId("pet-overlay-pet"), { pointerId: 1, button: 2 })
      expect(cancelThrow).not.toHaveBeenCalled()
      expect(getPetWindowPosition).not.toHaveBeenCalled()
    })

    it("persists the landing without replacing an interaction with an unavailable action", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: { ...LOOK, selection: { skinId: "media", packId: "mp_touch" } } })
      const apply = rendererProps.mock.calls.at(-1)?.[0].onCapabilitiesChange
      act(() => apply({ oneShots: true, actions: ["love"] }))
      act(() => usePetStore.getState().enqueueOneShot("love"))
      const { onLand, onSettle } = locomotionArgs.mock.calls.at(-1)?.[0]
      act(() => {
        onSettle(302, 402, 2)
        onLand?.()
      })
      expect(saveMock).toHaveBeenCalledWith({ x: 302, y: 402, positionGeneration: 2 })
      expect(usePetStore.getState().oneShotQueue.map((item) => item.name)).toEqual(["love"])
    })

    it("persists where a throw lands and plays the landing", () => {
      render(<PetOverlayView />)
      const args = locomotionArgs.mock.calls.at(-1)?.[0] as {
        onSettle: (x: number, y: number, generation: number) => void
        onLand: () => void
      }
      act(() => args.onSettle(300, 400, 2))
      act(() => args.onLand())
      expect(saveMock).toHaveBeenCalledWith({ x: 300, y: 400, positionGeneration: 2 })
      expect(usePetStore.getState().oneShotQueue).toEqual([
        expect.objectContaining({ name: "land", source: "landing" }),
      ])
    })
  })
  describe("the pet conversation's expression", () => {
    it("keeps the badge without scheduling a wave the selected pack cannot play", () => {
      render(<PetOverlayView />)
      const look = { ...LOOK, selection: { skinId: "media", packId: "mp_touch" } }
      sendSnapshot({ look })
      const apply = rendererProps.mock.calls.at(-1)?.[0].onCapabilitiesChange
      act(() => apply({ oneShots: true, actions: ["love"] }))
      sendSnapshot({ look, unread: { count: 1, reply: null } })
      expect(screen.getByTestId("pet-figure-badge")).toHaveTextContent("1")
      expect(usePetStore.getState().oneShotQueue).toEqual([])
    })

    it("thinks while a turn runs and moves its mouth while the reply streams", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null, activity: "thinking" })
      expect(animationArgs).toHaveBeenLastCalledWith("thinking", false, {
        suspended: false,
        speaking: false,
      })
      expect(lastRendererProps().speaking).toBe(false)
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelThinking")

      sendSnapshot({ look: LOOK, dndUntil: null, activity: "speaking" })
      expect(animationArgs).toHaveBeenLastCalledWith("idle", false, {
        suspended: false,
        speaking: true,
      })
      expect(lastRendererProps().speaking).toBe(true)
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelSpeaking")
    })

    it("waits on an approval and shows a failed turn", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null, activity: "waiting" })
      expect(animationArgs).toHaveBeenLastCalledWith("waiting", false, {
        suspended: false,
        speaking: false,
      })
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelWaiting")
      sendSnapshot({ look: LOOK, dndUntil: null, activity: "error" })
      expect(animationArgs).toHaveBeenLastCalledWith("error", false, {
        suspended: false,
        speaking: false,
      })
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelError")
    })

    it("rests under do not disturb whatever the conversation does", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: Date.now() + 60_000, activity: "speaking" })
      expect(animationArgs).toHaveBeenLastCalledWith("sleeping", false, {
        suspended: false,
        speaking: false,
      })
      expect(lastRendererProps().speaking).toBe(false)
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelResting")
    })

    it("waves when a new unread message arrives", () => {
      render(<PetOverlayView />)
      const reply = (count: number) => ({ count, reply: { at: count, text: `reply ${count}` } })
      sendSnapshot({ look: LOOK, dndUntil: null, unread: reply(1) })
      expect(usePetStore.getState().oneShotQueue).toEqual([])
      sendSnapshot({ look: LOOK, dndUntil: null, unread: reply(2) })
      expect(usePetStore.getState().oneShotQueue).toEqual([
        expect.objectContaining({ name: "wave", source: "unread" }),
      ])
    })
  })

  describe("unread pet conversation", () => {
    const unread = { count: 3, reply: { at: 5, text: "Your build finished." } }

    it("opens the displayed reply from either control without toggling the card", () => {
      render(<PetOverlayView />)
      const target = { conversationId: "c", messageId: "m" }
      sendSnapshot({ look: LOOK, unread: { ...unread, target } })
      fireEvent.click(screen.getByTestId("pet-figure-bubble-open"))
      expect(openCard).toHaveBeenLastCalledWith(target)
      const latest = { ...target, messageId: "m2" }
      sendSnapshot({ look: LOOK, unread: { ...unread, target: latest } })
      fireEvent.click(screen.getByRole("button", { name: "unread" }))
      expect(openCard).toHaveBeenLastCalledWith(latest)
      expect(toggleCard).not.toHaveBeenCalled()
    })

    it("shows the count on the figure and the latest message above it", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null, unread })
      expect(screen.getByTestId("pet-figure-badge")).toHaveTextContent("3")
      expect(screen.getByTestId("pet-figure-bubble")).toHaveTextContent("Your build finished.")
      fireEvent.click(screen.getByTestId("pet-figure-bubble-open"))
      expect(openCard).toHaveBeenCalledTimes(1)
    })

    it("holds the bubble back during do not disturb and keeps the badge", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: Date.now() + 60_000, unread })
      expect(screen.getByTestId("pet-figure-badge")).toBeInTheDocument()
      expect(screen.queryByTestId("pet-figure-bubble")).toBeNull()
    })

    it("draws neither once the conversation is read", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null, unread })
      sendSnapshot({ look: LOOK, dndUntil: null })
      expect(screen.queryByTestId("pet-figure-badge")).toBeNull()
      expect(screen.queryByTestId("pet-figure-bubble")).toBeNull()
    })
  })
})

it("offers only supported local actions and keeps card clicks independent of keyboard steps", async () => {
  render(<PetOverlayView />)
  sendSnapshot({
    look: { ...LOOK, selection: { skinId: "media", packId: "mp_stride" } },
    characterId: "first",
  })
  const apply = rendererProps.mock.calls.at(-1)?.[0].onCapabilitiesChange
  act(() => apply({ gaze: false, walking: true, oneShots: true, actions: ["love"] }))
  const surface = screen.getByTestId("pet-overlay-root")
  fireEvent.contextMenu(surface)
  const menu = showPetFigureMenu.mock.calls.at(-1)?.[2].interact
  expect(menu.choices.map((c: { id: string }) => c.id)).toEqual(["love", "runLeft", "runRight"])
  act(() => menu.choices[1].action())
  expect(usePetStore.getState().oneShotQueue[0].name).toBe("runLeft")
  expect(toggleCard).not.toHaveBeenCalled()
  act(() => usePetStore.getState().clearOneShots())
  fireEvent.keyDown(screen.getByTestId("pet-overlay-pet"), { key: "ArrowRight" })
  await flush()
  expect(usePetStore.getState().oneShotQueue[0].name).toBe("runRight")
  sendSnapshot({ look: LOOK, characterId: "second" })
  act(() => menu.choices[2].action())
  expect(usePetStore.getState().oneShotQueue).toEqual([])
})
