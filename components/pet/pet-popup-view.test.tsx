/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent, waitFor } from "@testing-library/react"

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values?.until ? `${key}:${String(values.until)}` : key,
  useFormatter: () => ({ dateTime: (date: Date) => date.toISOString() }),
}))

// Pet read model.
const mockUsePet = jest.fn()
jest.mock("@/hooks/pet/use-pet", () => ({ usePet: (id?: string | null) => mockUsePet(id) }))

// Active Live2D model resolution (drives the popup's effective preview skin).
const mockUseActiveLive2dModel = jest.fn()
const mockUseActiveSpritePack = jest.fn()
jest.mock("@/hooks/pet/use-active-sprite-pack", () => ({
  useActiveSpritePack: (...args: unknown[]) => mockUseActiveSpritePack(...args),
}))
jest.mock("@/hooks/pet/use-active-live2d-model", () => ({
  useActiveLive2dModel: () => mockUseActiveLive2dModel(),
}))

// Reused interaction panel — stubbed to surface the action callbacks so we can
// assert they reach the bridge. (The real panel is tested on its own.)
jest.mock("./pet-interaction-panel", () => ({
  PetInteractionPanel: ({
    onCare,
    onTalk,
    onOpenHatch,
    skinId,
    selection,
  }: {
    onCare: (kind: string) => void
    onTalk: (text?: string) => void
    onOpenHatch: () => void
    skinId?: string
    selection?: { skinId: string; modelId?: string; packId?: string }
  }) => (
    <div
      data-testid="pet-interaction-panel"
      data-skin={skinId ?? "default"}
      data-selection={
        selection?.skinId === "live2d"
          ? `${selection.skinId}:${selection.modelId}`
          : selection?.skinId === "sprite-v2" || selection?.skinId === "media"
            ? `${selection.skinId}:${selection.packId}`
            : selection?.skinId
      }
    >
      <button onClick={() => onCare("fed")}>feed</button>
      <button onClick={() => onCare("played")}>play</button>
      <button onClick={() => onCare("petted")}>pet</button>
      <button onClick={() => onTalk("hi pet")}>talk</button>
      <button onClick={() => onCare("slept")}>sleep</button>
      <button onClick={() => onCare("cleaned")}>clean</button>
      <button onClick={() => onCare("treated")}>treat</button>
      <button onClick={onOpenHatch}>open-hatch</button>
    </div>
  ),
}))

// The persisted "put away" (closes the window AND clears the intent).
const hideDesktopPetWindow = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/pet/commands", () => ({
  hideDesktopPetWindow: () => hideDesktopPetWindow(),
}))

// Cross-window bridge.
const bridgeDispose = jest.fn()
const bridgeSendInteraction = jest.fn()
const bridgeSendOpenConsole = jest.fn()
const bridgeSendFocus = jest.fn()
const bridgeSendOpenTask = jest.fn()
const startOverlayPetBridge = jest.fn(() => ({
  dispose: bridgeDispose,
  sendInteraction: bridgeSendInteraction,
  sendOpenConsole: bridgeSendOpenConsole,
  sendFocus: bridgeSendFocus,
  sendOpenTask: bridgeSendOpenTask,
}))
jest.mock("@/lib/pet/events/cross-window-bridge", () => ({
  startOverlayPetBridge: () => startOverlayPetBridge(),
}))

// First-paint reveal — deep-tested in lib/tauri/overlay-reveal.test.ts; here we assert
// the popup schedules it (with focus for blur-to-close) and cancels on unmount.
const revealCancel = jest.fn()
const scheduleOverlayWindowReveal = jest.fn((_opts?: unknown) => revealCancel)
jest.mock("@/lib/tauri/overlay-reveal", () => ({
  scheduleOverlayWindowReveal: (opts?: unknown) => scheduleOverlayWindowReveal(opts),
}))

// Tauri window wrappers.
const closePetPopup = jest.fn().mockResolvedValue(true)
const closePetWindow = jest.fn().mockResolvedValue(true)
const resizePetPopup = jest.fn().mockResolvedValue(true)
const setPetClickThrough = jest.fn().mockResolvedValue(true)
const showMainWindow = jest.fn().mockResolvedValue(true)
let popupShownHandler: (() => void) | null = null
const popupShownDispose = jest.fn()
jest.mock("@/lib/tauri/pet-window", () => ({
  closePetPopup: () => closePetPopup(),
  closePetWindow: () => closePetWindow(),
  onPetPopupHidden: jest.fn(() => jest.fn()),
  onPetPopupShown: (handler: () => void) => {
    popupShownHandler = handler
    return popupShownDispose
  },
  resizePetPopup: (w: number, h: number) => resizePetPopup(w, h),
  setPetClickThrough: (v: boolean) => setPetClickThrough(v),
}))
jest.mock("@/lib/tauri/overlay-windows", () => ({
  showMainWindow: () => showMainWindow(),
}))

// Settings store (selector form).
const saveMock = jest.fn().mockResolvedValue(undefined)
let settingsValue: unknown = {
  petSettings: { enabled: true, desktopPet: { enabled: true, clickThrough: false, size: 160 } },
}
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (select: (s: unknown) => unknown) => select(settingsValue),
  petSettingsView: { get: () => settingsValue, update: (patch: unknown) => saveMock(patch) },
}))

// The cross-window pet-settings writer, reduced to its contract: merge into
// the latest persisted record (`settingsValue` stands in for Dexie) and write
// it through the store's `save`.
const followerDispose = jest.fn()
const startPetSettingsFollower = jest.fn(() => followerDispose)
jest.mock("@/lib/pet/settings-sync", () => ({
  startPetSettingsFollower: () => startPetSettingsFollower(),
  updateDesktopPetSettings: async (
    patch: (latest: Record<string, unknown>) => Record<string, unknown>,
    defaults: Record<string, unknown>
  ) => {
    const latest = ((settingsValue as { petSettings?: Record<string, unknown> }).petSettings ??
      {}) as Record<string, unknown>
    const desktop = (latest.desktopPet as Record<string, unknown> | undefined) ?? defaults
    const next = { ...latest, desktopPet: { ...desktop, ...patch(desktop) } }
    await saveMock({ petSettings: next })
    return next
  },
}))

import { PetPopupView } from "./pet-popup-view"
import { usePetStore } from "@/stores/pet/pet-store"

const PROFILE = { stage: "baby" }
const VIEW = { effectiveBones: { eyes: "dot" }, needs: { energy: 80, mood: 70, bond: 60 } }

it("keeps the mirrored media selection in the popup preview", () => {
  usePetStore.getState().setAppearanceSelection({ skinId: "media", packId: "mp_whale" })
  render(<PetPopupView />)
  expect(screen.getByTestId("pet-interaction-panel")).toHaveAttribute(
    "data-selection",
    "media:mp_whale"
  )
})

// ResizeObserver shim that runs the callback once on observe (jsdom lacks it).
class MockResizeObserver {
  constructor(private cb: ResizeObserverCallback) {}
  observe() {
    this.cb([], this as unknown as ResizeObserver)
  }
  disconnect() {}
  unobserve() {}
}

let offsetWidthSpy: PropertyDescriptor | undefined
let offsetHeightSpy: PropertyDescriptor | undefined

beforeEach(() => {
  mockUsePet.mockReset()
  mockUsePet.mockReturnValue({ profile: PROFILE, view: VIEW, loading: false })
  mockUseActiveLive2dModel.mockReset()
  // Default: no active Live2D model → the popup preview resolves to SVG.
  mockUseActiveLive2dModel.mockReturnValue({ modelId: undefined, row: undefined, coreReady: false })
  mockUseActiveSpritePack.mockReset()
  mockUseActiveSpritePack.mockReturnValue({ packId: undefined, row: undefined })
  usePetStore.getState().setAppearanceSelection(null)
  bridgeDispose.mockReset()
  bridgeSendInteraction.mockReset()
  startOverlayPetBridge.mockClear()
  bridgeSendOpenConsole.mockClear()
  bridgeSendFocus.mockClear()
  bridgeSendOpenTask.mockClear()
  usePetStore.setState({ taskList: null })
  revealCancel.mockClear()
  scheduleOverlayWindowReveal.mockClear()
  closePetPopup.mockClear()
  closePetWindow.mockClear()
  hideDesktopPetWindow.mockClear()
  resizePetPopup.mockClear()
  setPetClickThrough.mockClear()
  showMainWindow.mockClear()
  saveMock.mockClear()
  startPetSettingsFollower.mockClear()
  followerDispose.mockClear()
  popupShownHandler = null
  popupShownDispose.mockClear()
  settingsValue = {
    petSettings: { enabled: true, desktopPet: { enabled: true, clickThrough: false, size: 160 } },
  }
  delete document.documentElement.dataset.petOverlay
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver
  // Non-zero measured size so the fit() path reports a real window size.
  offsetWidthSpy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")
  offsetHeightSpy = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get: () => 300,
  })
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get: () => 400,
  })
})

afterEach(() => {
  if (offsetWidthSpy) Object.defineProperty(HTMLElement.prototype, "offsetWidth", offsetWidthSpy)
  if (offsetHeightSpy) Object.defineProperty(HTMLElement.prototype, "offsetHeight", offsetHeightSpy)
})

describe("PetPopupView", () => {
  it("marks <html> transparent on mount and clears on unmount", () => {
    const { unmount } = render(<PetPopupView />)
    expect(document.documentElement.dataset.petOverlay).toBe("1")
    unmount()
    expect(document.documentElement.dataset.petOverlay).toBeUndefined()
  })

  it("schedules the focused first-paint reveal on mount and cancels on unmount", () => {
    const { unmount } = render(<PetPopupView />)
    expect(scheduleOverlayWindowReveal).toHaveBeenCalledTimes(1)
    expect(scheduleOverlayWindowReveal).toHaveBeenCalledWith({ focus: true })
    expect(revealCancel).not.toHaveBeenCalled()
    unmount()
    expect(revealCancel).toHaveBeenCalledTimes(1)
  })

  it("follows pet-settings writes from the other windows and stops on unmount", () => {
    const { unmount } = render(<PetPopupView />)
    expect(startPetSettingsFollower).toHaveBeenCalledTimes(1)
    unmount()
    expect(followerDispose).toHaveBeenCalledTimes(1)
  })

  it("starts the bridge on mount and disposes on unmount", () => {
    const { unmount } = render(<PetPopupView />)
    expect(startOverlayPetBridge).toHaveBeenCalledTimes(1)
    unmount()
    expect(bridgeDispose).toHaveBeenCalledTimes(1)
  })

  it("renders the reused interaction panel when the profile is loaded", () => {
    render(<PetPopupView />)
    expect(screen.getByTestId("pet-interaction-panel")).toBeInTheDocument()
  })

  it("resolves the preview skin to SVG with no active model, Live2D when ready", () => {
    const { unmount } = render(<PetPopupView />)
    expect(screen.getByTestId("pet-interaction-panel").dataset.skin).toBe("svg")
    unmount()

    settingsValue = {
      petSettings: {
        enabled: true,
        skinId: "live2d",
        activeLive2dModelId: "m1",
        desktopPet: { enabled: true, clickThrough: false, size: 160 },
      },
    }
    mockUseActiveLive2dModel.mockReturnValue({ modelId: "m1", row: undefined, coreReady: true })
    render(<PetPopupView />)
    expect(screen.getByTestId("pet-interaction-panel").dataset.skin).toBe("live2d")
    expect(screen.getByTestId("pet-interaction-panel").dataset.selection).toBe("live2d:m1")
  })

  it("uses the bridged per-character sprite selection instead of the global appearance", () => {
    usePetStore.getState().setAppearanceSelection({ skinId: "sprite-v2", packId: "character-pack" })
    mockUseActiveSpritePack.mockReturnValue({
      packId: "character-pack",
      row: { id: "character-pack" },
    })

    render(<PetPopupView />)

    expect(screen.getByTestId("pet-interaction-panel").dataset.skin).toBe("sprite-v2")
    expect(screen.getByTestId("pet-interaction-panel").dataset.selection).toBe(
      "sprite-v2:character-pack"
    )
  })

  it("omits the panel while the profile is still loading (actions still present)", () => {
    mockUsePet.mockReturnValue({ profile: undefined, view: undefined, loading: true })
    render(<PetPopupView />)
    expect(screen.queryByTestId("pet-interaction-panel")).not.toBeInTheDocument()
    expect(screen.getByText("hideDesktopPet")).toBeInTheDocument()
  })

  it("shows an arriving profile and clears care UI when the controller clears the snapshot", () => {
    mockUsePet.mockReturnValue({ profile: undefined, view: undefined, loading: true })
    const { rerender } = render(<PetPopupView />)
    expect(screen.queryByTestId("pet-interaction-panel")).not.toBeInTheDocument()
    mockUsePet.mockReturnValue({ profile: PROFILE, view: VIEW, loading: false })
    rerender(<PetPopupView />)
    expect(screen.getByTestId("pet-interaction-panel")).toBeInTheDocument()
    mockUsePet.mockReturnValue({ profile: undefined, view: undefined, loading: true })
    rerender(<PetPopupView />)
    expect(screen.queryByTestId("pet-interaction-panel")).not.toBeInTheDocument()
    expect(screen.getByText("hideDesktopPet")).toBeInTheDocument()
  })

  it("routes panel actions to the bridge (talk carries text)", () => {
    render(<PetPopupView />)
    fireEvent.click(screen.getByText("feed"))
    fireEvent.click(screen.getByText("play"))
    fireEvent.click(screen.getByText("pet"))
    fireEvent.click(screen.getByText("talk"))
    fireEvent.click(screen.getByText("sleep"))
    fireEvent.click(screen.getByText("clean"))
    fireEvent.click(screen.getByText("treat"))
    expect(bridgeSendInteraction).toHaveBeenCalledWith("fed", undefined)
    expect(bridgeSendInteraction).toHaveBeenCalledWith("played", undefined)
    expect(bridgeSendInteraction).toHaveBeenCalledWith("petted", undefined)
    expect(bridgeSendInteraction).toHaveBeenCalledWith("talked", "hi pet")
    expect(bridgeSendInteraction).toHaveBeenCalledWith("slept", undefined)
    expect(bridgeSendInteraction).toHaveBeenCalledWith("cleaned", undefined)
    expect(bridgeSendInteraction).toHaveBeenCalledWith("treated", undefined)
  })

  it("click-through enables the OS flag, persists clickThrough=true, and closes the popup", async () => {
    render(<PetPopupView />)
    fireEvent.click(screen.getByText("clickThrough"))
    await waitFor(() => expect(setPetClickThrough).toHaveBeenCalledWith(true))
    expect(saveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        petSettings: expect.objectContaining({
          desktopPet: expect.objectContaining({ clickThrough: true }),
        }),
      })
    )
    await waitFor(() => expect(closePetPopup).toHaveBeenCalledTimes(1))
  })

  it("keeps mouse input enabled if the owning account rejects the write", async () => {
    saveMock.mockRejectedValueOnce(new Error("account changed"))
    render(<PetPopupView />)
    fireEvent.click(screen.getByText("clickThrough"))
    await waitFor(() => expect(closePetPopup).toHaveBeenCalledTimes(1))
    expect(setPetClickThrough).not.toHaveBeenCalled()
  })

  it("puts the pet away the same persisted way as every other control", () => {
    render(<PetPopupView />)
    fireEvent.click(screen.getByText("hideDesktopPet"))
    expect(hideDesktopPetWindow).toHaveBeenCalledTimes(1)
    // A bare window close came back on the next launch.
    expect(closePetWindow).not.toHaveBeenCalled()
  })

  it("routes an egg to the main hatch screen without dispatching a care action", () => {
    mockUsePet.mockReturnValue({ profile: { stage: "egg" }, view: VIEW, loading: false })
    render(<PetPopupView />)
    fireEvent.click(screen.getByRole("button", { name: "open-hatch" }))
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(bridgeSendOpenConsole).toHaveBeenCalledWith("home")
    expect(closePetPopup).toHaveBeenCalledTimes(1)
    expect(bridgeSendInteraction).not.toHaveBeenCalled()
  })

  it("opens the pet page in the main window and closes the popup", () => {
    render(<PetPopupView />)
    fireEvent.click(screen.getByText("openConsole"))
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(bridgeSendOpenConsole).toHaveBeenCalledWith("home")
    expect(closePetPopup).toHaveBeenCalledTimes(1)
  })

  it("lays the window actions out as one labelled group of four", () => {
    render(<PetPopupView />)
    const group = screen.getByTestId("pet-popup-window-actions")
    expect(group).toHaveAttribute("role", "group")
    expect(group).toHaveAttribute("aria-label", "windowActions")
    const ids = Array.from(group.querySelectorAll("[data-window-action]")).map((el) =>
      el.getAttribute("data-window-action")
    )
    expect(ids).toEqual(["click-through", "hide", "console", "appearance"])
    // Click-through explains how to undo it before the user loses the pointer.
    expect(group.querySelector('[data-window-action="click-through"]')).toHaveAttribute(
      "title",
      "clickThroughDescription"
    )
  })

  it("opens Appearance & settings in the main window and closes the popup", () => {
    render(<PetPopupView />)
    fireEvent.click(screen.getByText("openAppearance"))
    expect(showMainWindow).toHaveBeenCalledTimes(1)
    expect(bridgeSendOpenConsole).toHaveBeenCalledWith("appearance")
    expect(closePetPopup).toHaveBeenCalledTimes(1)
  })

  it("re-fits an unchanged card when the native window is shown again", () => {
    render(<PetPopupView />)
    expect(resizePetPopup).toHaveBeenCalledTimes(1)
    // Rust reset the re-shown window to the estimate; the card did not change.
    popupShownHandler?.()
    expect(resizePetPopup).toHaveBeenCalledTimes(2)
    expect(resizePetPopup).toHaveBeenLastCalledWith(316, 416)
  })

  it("stops listening for re-shows on unmount", () => {
    const { unmount } = render(<PetPopupView />)
    unmount()
    expect(popupShownDispose).toHaveBeenCalledTimes(1)
  })

  it("Esc closes the popup", () => {
    render(<PetPopupView />)
    fireEvent.keyDown(window, { key: "Escape" })
    expect(closePetPopup).toHaveBeenCalledTimes(1)
  })

  it("fits the window to the measured card size (Rust re-places it)", () => {
    render(<PetPopupView />)
    // 300x400 measured + 16 shadow margin.
    expect(resizePetPopup).toHaveBeenCalledWith(316, 416)
  })

  it("falls back gracefully when settings.petSettings is absent", async () => {
    settingsValue = {}
    render(<PetPopupView />)
    fireEvent.click(screen.getByText("clickThrough"))
    await waitFor(() => expect(setPetClickThrough).toHaveBeenCalledWith(true))
    // Persists against the default desktop overlay shape.
    expect(saveMock).toHaveBeenCalled()
  })

  it("dismisses on Escape only, not other keys", () => {
    render(<PetPopupView />)
    fireEvent.keyDown(window, { key: "a" })
    expect(closePetPopup).not.toHaveBeenCalled()
  })

  it("asks the main window to start a one-hour focus and closes like a menu item", () => {
    render(<PetPopupView />)
    const button = screen.getByTestId("pet-popup-focus")
    expect(button).toHaveTextContent("focus.start")
    expect(button).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(button)
    expect(bridgeSendFocus).toHaveBeenCalledWith({ action: "start", durationMs: 3_600_000 })
    expect(closePetPopup).toHaveBeenCalledTimes(1)
  })

  it("offers to end a running session, showing when it ends", () => {
    const until = new Date(Date.now() + 30 * 60_000).toISOString()
    mockUsePet.mockReturnValue({
      profile: { ...PROFILE, focusUntil: until },
      view: VIEW,
      loading: false,
    })
    render(<PetPopupView />)
    const button = screen.getByTestId("pet-popup-focus")
    expect(button).toHaveTextContent(`focus.end:${until}`)
    expect(button).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(button)
    expect(bridgeSendFocus).toHaveBeenCalledWith({ action: "end" })
  })

  it("offers no focus toggle before the pet profile arrives", () => {
    mockUsePet.mockReturnValue({ profile: undefined, view: undefined, loading: true })
    render(<PetPopupView />)
    expect(screen.queryByTestId("pet-popup-focus")).toBeNull()
  })

  it("shows the mirrored task list and opens a row in the main window (F35)", () => {
    usePetStore.setState({
      taskList: {
        rows: [
          {
            id: "chat:s1",
            state: "done",
            title: "Write docs",
            at: 1,
            target: { source: "chat", sessionId: "s1" },
          },
        ],
        total: 1,
      },
    })
    render(<PetPopupView />)
    // This suite's next-intl stub returns keys, so find the row by its text.
    fireEvent.click(screen.getByText("Write docs").closest("button")!)
    expect(showMainWindow).toHaveBeenCalled()
    expect(bridgeSendOpenTask).toHaveBeenCalledWith({ source: "chat", sessionId: "s1" })
    expect(closePetPopup).toHaveBeenCalled()
  })

  it("has no task list while no main window publishes one", () => {
    render(<PetPopupView />)
    expect(screen.queryByTestId("pet-task-list")).toBeNull()
  })
})
