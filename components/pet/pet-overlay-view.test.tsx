/**
 * @jest-environment jsdom
 */
import "@/components/interactions/test-pointer-polyfill"
import { act, fireEvent, render, screen } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

let animationState = "idle"
let oneShotValue: string | null = null
const animationArgs = jest.fn()
jest.mock("@/hooks/pet/use-pet-animation-state", () => ({
  usePetAnimationState: (...args: unknown[]) => {
    animationArgs(...args)
    return { state: animationState, oneShot: oneShotValue }
  },
}))

const rendererProps = jest.fn()
jest.mock("./pet-renderer", () => ({
  PetRenderer: (props: unknown) => {
    rendererProps(props)
    return <div data-testid="pet-renderer" />
  },
}))

let figureDeps: { onSnapshot: (snapshot: unknown) => void } | null = null
const requestDnd = jest.fn()
const openSettings = jest.fn()
const openCard = jest.fn()
const toggleCard = jest.fn()
const bridgeDispose = jest.fn()
jest.mock("@/lib/pet/figure/bridge", () => ({
  startFigureBridge: (deps: { onSnapshot: (snapshot: unknown) => void }) => {
    figureDeps = deps
    return { requestDnd, openSettings, openCard, toggleCard, dispose: bridgeDispose }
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
  moveDesktopPetBy: (dx: number, dy: number) => moveDesktopPetBy(dx, dy),
}))

const getPetWindowPosition = jest.fn()
const setPetWindowPosition = jest.fn()
let workAreaValue: unknown = { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 }
let suspendHandler: (() => void) | null = null
let resumeHandler: (() => void) | null = null
let workAreaHandler: (() => void) | null = null
jest.mock("@/lib/tauri/pet-window", () => ({
  getPetWindowPosition: () => getPetWindowPosition(),
  getPetCursorPosition: jest.fn().mockResolvedValue(null),
  setPetWindowPosition: (x: number, y: number) => setPetWindowPosition(x, y),
  getPetWorkArea: () => Promise.resolve(workAreaValue),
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
let settingsValue: unknown = {}
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) => select(settingsValue),
}))
const followerDispose = jest.fn()
jest.mock("@/lib/pet/settings-sync", () => ({
  startPetSettingsFollower: () => followerDispose,
  updateDesktopPetSettings: async (patch: () => Record<string, unknown>) => {
    await saveMock(patch())
  },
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
  figureDeps = null
  animationState = "idle"
  oneShotValue = null
  workAreaValue = { x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 }
  getPetWindowPosition.mockResolvedValue({ x: 100, y: 200 })
  setPetWindowPosition.mockResolvedValue(true)
  Object.defineProperty(window, "devicePixelRatio", { value: 1, configurable: true })
  settingsValue = {
    petSettings: {
      enabled: true,
      motion: "auto",
      desktopPet: { enabled: true, clickThrough: false, size: 160, position: null },
    },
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
    expect(animationArgs).toHaveBeenLastCalledWith("sleeping", false, {})
    expect(lastRendererProps().paused).toBe(true)
    expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("data-dnd", "on")
    expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelResting")
  })

  it("holds Live2D one-shots long enough to finish", () => {
    render(<PetOverlayView />)
    sendSnapshot({
      look: { bones: BONES, selection: { skinId: "live2d", modelId: "m" } },
      dndUntil: null,
    })
    expect(animationArgs).toHaveBeenLastCalledWith("idle", false, {
      holdFloorMs: expect.any(Number),
    })
  })

  it("forces reduced motion when the preference says so", () => {
    settingsValue = { petSettings: { enabled: true, motion: "reduced" } }
    render(<PetOverlayView />)
    sendSnapshot({ look: LOOK, dndUntil: null })
    expect(lastRendererProps().reducedMotion).toBe(true)
    expect(locomotionArgs).toHaveBeenLastCalledWith(expect.objectContaining({ enabled: false }))
  })

  it("pauses while click-through is on", () => {
    settingsValue = {
      petSettings: {
        enabled: true,
        motion: "auto",
        desktopPet: { enabled: true, clickThrough: true, size: 160 },
      },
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
    expect(moveDesktopPetBy).toHaveBeenNthCalledWith(1, -16, 0)
    expect(moveDesktopPetBy).toHaveBeenNthCalledWith(2, 0, 48)
  })

  it("clamps itself back on screen when the work area changes", () => {
    render(<PetOverlayView />)
    act(() => workAreaHandler?.())
    expect(moveDesktopPetBy).toHaveBeenCalledWith(0, 0)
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

    it("moves the window with a drag and persists where it was put down", async () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      await flush()
      pointer("move", 50, 40)
      flushRaf()
      expect(setPetWindowPosition).toHaveBeenCalledWith(140, 230)
      pointer("up", 50, 40)
      await flush()
      expect(saveMock).toHaveBeenCalledWith({ position: { x: 140, y: 230, space: "desktop" } })
      expect(beginThrow).not.toHaveBeenCalled()
    })

    it("catches a figure that is still flying", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null })
      pointer("down", 10, 10)
      expect(cancelThrow).toHaveBeenCalled()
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

    it("persists where a throw lands and plays the landing", () => {
      render(<PetOverlayView />)
      const args = locomotionArgs.mock.calls.at(-1)?.[0] as {
        onSettle: (x: number, y: number) => void
        onLand: () => void
      }
      act(() => args.onSettle(300, 400))
      act(() => args.onLand())
      expect(saveMock).toHaveBeenCalledWith({ position: { x: 300, y: 400, space: "desktop" } })
      expect(usePetStore.getState().oneShotQueue).toContain("land")
    })
  })
  describe("the pet conversation's expression", () => {
    it("thinks while a turn runs and moves its mouth while the reply streams", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null, activity: "thinking" })
      expect(animationArgs).toHaveBeenLastCalledWith("thinking", false, {})
      expect(lastRendererProps().speaking).toBe(false)
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelThinking")

      sendSnapshot({ look: LOOK, dndUntil: null, activity: "speaking" })
      expect(animationArgs).toHaveBeenLastCalledWith("idle", false, {})
      expect(lastRendererProps().speaking).toBe(true)
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelSpeaking")
    })

    it("waits on an approval and shows a failed turn", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: null, activity: "waiting" })
      expect(animationArgs).toHaveBeenLastCalledWith("waiting", false, {})
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelWaiting")
      sendSnapshot({ look: LOOK, dndUntil: null, activity: "error" })
      expect(animationArgs).toHaveBeenLastCalledWith("error", false, {})
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelError")
    })

    it("rests under do not disturb whatever the conversation does", () => {
      render(<PetOverlayView />)
      sendSnapshot({ look: LOOK, dndUntil: Date.now() + 60_000, activity: "speaking" })
      expect(animationArgs).toHaveBeenLastCalledWith("sleeping", false, {})
      expect(lastRendererProps().speaking).toBe(false)
      expect(screen.getByTestId("pet-overlay-pet")).toHaveAttribute("aria-label", "labelResting")
    })

    it("waves when a new unread message arrives", () => {
      render(<PetOverlayView />)
      const reply = (count: number) => ({ count, reply: { at: count, text: `reply ${count}` } })
      sendSnapshot({ look: LOOK, dndUntil: null, unread: reply(1) })
      expect(usePetStore.getState().oneShotQueue).toEqual([])
      sendSnapshot({ look: LOOK, dndUntil: null, unread: reply(2) })
      expect(usePetStore.getState().oneShotQueue).toEqual(["wave"])
    })
  })

  describe("unread pet conversation", () => {
    const unread = { count: 3, reply: { at: 5, text: "Your build finished." } }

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
