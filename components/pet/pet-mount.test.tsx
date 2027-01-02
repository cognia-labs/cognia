import { act, render, waitFor } from "@testing-library/react"
import type { PetClickThroughRecovery } from "@/lib/tauri/pet-window"

const ensurePetAccountId = jest.fn().mockResolvedValue("acct-1")
const getWindowRole = jest.fn<"main" | "overlay" | "web", []>()
const usePlatform = jest.fn<"tauri" | "mobile" | "web", []>()
type PetCommandOpts = {
  windowTitle?: string
  cardTitle?: string
  conversationTitle?: string
  windowActionTitles?: Record<string, string>
}
const registerPetCommands = jest.fn<() => void, [PetCommandOpts?]>()
const petCommandsDispose = jest.fn()
const openPetWindow = jest.fn().mockResolvedValue(true)
const isPetWindowOpen = jest.fn().mockResolvedValue(false)
const setPetClickThrough = jest.fn().mockResolvedValue(true)
const setPetWindowSize = jest.fn().mockResolvedValue(null)
const closePetWindow = jest.fn().mockResolvedValue(true)
const destroyPetWindow = jest.fn().mockResolvedValue(true)
const startPetSettingsFollower = jest.fn<() => void, []>()
const followerDispose = jest.fn()
const updatePetSettings = jest.fn()
const petMainRuntimeProps = jest.fn()

jest.mock("@/lib/pet/commands", () => ({
  registerPetCommands: (opts?: PetCommandOpts) => registerPetCommands(opts),
}))
jest.mock("@/lib/pet/bones/account-id", () => ({
  ensurePetAccountId: (...args: unknown[]) => ensurePetAccountId(...args),
}))
jest.mock("@/stores/settings/view", () => ({ saveInstallUuid: jest.fn() }))
jest.mock("@/lib/platform/window-role", () => ({
  isBackgroundSmoke: jest.requireActual("@/lib/platform/window-role").isBackgroundSmoke,
  getWindowRole: () => getWindowRole(),
  isSecondaryOverlayRole: (role: string) => role === "overlay" || role === "island",
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(() => false),
}))
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => usePlatform() }))
// Mocked at the module boundary: the real module pulls in `@/lib/tauri`,
// whose transport probe calls the mocked `isTauri()` at import time (TDZ).
const onPetNativeStateChanged = jest.fn((_handler: unknown) => () => {})
const onPetClickThroughRecovery = jest.fn(
  (_handler: (outcome: PetClickThroughRecovery) => void) => () => {}
)
jest.mock("@/lib/tauri/pet-window", () => ({
  onPetClickThroughRecovery: (handler: (outcome: PetClickThroughRecovery) => void) =>
    onPetClickThroughRecovery(handler),
  onPetNativeStateChanged: (handler: unknown) => onPetNativeStateChanged(handler),
  openPetWindow: (opts: unknown) => openPetWindow(opts),
  isPetWindowOpen: () => isPetWindowOpen(),
  setPetClickThrough: (ignore: boolean) => setPetClickThrough(ignore),
  setPetWindowSize: (...args: unknown[]) => setPetWindowSize(...args),
  setPetShowOverFullscreen: (show: boolean) => setPetShowOverFullscreen(show),
  closePetWindow: () => closePetWindow(),
  destroyPetWindow: () => destroyPetWindow(),
}))
const setPetShowOverFullscreen = jest.fn().mockResolvedValue(true)
const destroyPetCard = jest.fn().mockResolvedValue(true)
jest.mock("@/lib/tauri/pet-card-window", () => ({
  destroyPetCard: () => destroyPetCard(),
}))
jest.mock("@/lib/pet/settings-sync", () => ({
  startPetSettingsFollower: () => startPetSettingsFollower(),
  updatePetSettings: (updater: unknown) => updatePetSettings(updater),
}))
jest.mock("./pet-main-runtime", () => ({
  PetMainRuntime: (props: unknown) => {
    petMainRuntimeProps(props)
    return null
  },
}))
const routerPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: routerPush }) }))

const openPetConversation = jest.fn()
jest.mock("@/lib/pet/open-conversation", () => ({
  ...jest.requireActual("@/lib/pet/open-conversation"),
  openPetConversation: (deps: unknown) => openPetConversation(deps),
}))
const showMainWindow = jest.fn()
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: () => showMainWindow() }))
const toastError = jest.fn()
jest.mock("sonner", () => ({ toast: { error: (...args: unknown[]) => toastError(...args) } }))

let settingsValue: unknown = {}
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (selector: (s: unknown) => unknown) => selector(settingsValue),
  petSettingsView: { get: () => settingsValue, update: jest.fn() },
}))

import DefaultPetMount, { __resetPetMountAccountCutoverForTesting, PetMount } from "./pet-mount"
import { isTauri as isTauriDetect } from "@/lib/platform/detect"
import { saveInstallUuid } from "@/stores/settings/view"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { requestPetSettings } from "@/lib/pet/settings-panes"
import { requestPetConversation } from "@/lib/pet/open-conversation"

const isTauri = isTauriDetect as jest.Mock<boolean, []>

beforeEach(() => {
  openPetConversation.mockReset().mockResolvedValue("conversation")
  toastError.mockReset()
  __resetPetMountAccountCutoverForTesting()
  clearAccountDatabaseSelection()
  ensurePetAccountId.mockClear()
  getWindowRole.mockReset()
  getWindowRole.mockReturnValue("main")
  isTauri.mockReset()
  isTauri.mockReturnValue(false)
  usePlatform.mockReset()
  usePlatform.mockReturnValue("tauri")
  registerPetCommands.mockReset()
  petCommandsDispose.mockReset()
  openPetWindow.mockClear()
  setPetClickThrough.mockClear()
  isPetWindowOpen.mockReset()
  isPetWindowOpen.mockResolvedValue(false)
  registerPetCommands.mockReturnValue(petCommandsDispose)
  setPetWindowSize.mockClear()
  closePetWindow.mockClear()
  destroyPetWindow.mockClear()
  destroyPetCard.mockClear()
  setPetShowOverFullscreen.mockClear()
  followerDispose.mockReset()
  startPetSettingsFollower.mockReset()
  startPetSettingsFollower.mockReturnValue(followerDispose)
  updatePetSettings.mockReset()
  updatePetSettings.mockResolvedValue(undefined)
  petMainRuntimeProps.mockClear()
  routerPush.mockClear()
})

function desktopSettings(desktopPet: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    petSettings: {
      ...ENABLED_SETTINGS.petSettings,
      ...extra,
      desktopPet: { enabled: true, clickThrough: false, size: 128, position: null, ...desktopPet },
    },
  }
}

const ENABLED_SETTINGS = { petSettings: { enabled: true, motion: "auto" } }
const DISABLED_SETTINGS = { petSettings: { enabled: false, motion: "auto" } }

describe("PetMount", () => {
  it("waits for settings, then persists the account seed the figure's bones grow from", () => {
    settingsValue = null
    const { rerender } = render(<PetMount />)
    expect(ensurePetAccountId).not.toHaveBeenCalled()
    expect(petMainRuntimeProps).not.toHaveBeenCalled()
    settingsValue = ENABLED_SETTINGS
    rerender(<PetMount />)
    expect(ensurePetAccountId).toHaveBeenCalledWith(ENABLED_SETTINGS, saveInstallUuid)
  })

  it("reports a failed seed write", async () => {
    const error = new Error("write failed")
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      ensurePetAccountId.mockRejectedValueOnce(error)
      settingsValue = ENABLED_SETTINGS
      render(<PetMount />)
      await waitFor(() =>
        expect(warn).toHaveBeenCalledWith("Pet account seed could not be saved", error)
      )
    } finally {
      warn.mockRestore()
    }
  })

  it("is the default export too, which the pet's effect entry loads", () => {
    // `components/pet/module.ui.ts` mounts it through `ModuleEffectsHost`.
    expect(DefaultPetMount).toBe(PetMount)
  })

  it("renders nothing and mounts no runtime when the pet is off", () => {
    settingsValue = DISABLED_SETTINGS
    const { container } = render(<PetMount />)
    expect(container.firstChild).toBeNull()
    expect(petMainRuntimeProps).not.toHaveBeenCalled()
    expect(ensurePetAccountId).not.toHaveBeenCalled()
    expect(startPetSettingsFollower).not.toHaveBeenCalled()
  })

  it("hands the main-window runtime the settings, rendering nothing itself", () => {
    settingsValue = ENABLED_SETTINGS
    const { container } = render(<PetMount />)
    expect(container).toBeEmptyDOMElement()
    expect(petMainRuntimeProps).toHaveBeenCalledWith({ settings: ENABLED_SETTINGS })
  })

  it("treats absent pet settings as the default, which is on", () => {
    settingsValue = {}
    render(<PetMount />)
    expect(petMainRuntimeProps).toHaveBeenCalled()
  })

  it("mounts no runtime in the figure's own window", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("overlay")
    isTauri.mockReturnValue(true)
    const { container } = render(<PetMount />)
    expect(container.firstChild).toBeNull()
    expect(petMainRuntimeProps).not.toHaveBeenCalled()
    expect(ensurePetAccountId).not.toHaveBeenCalled()
  })

  it("opens Settings → Pet on request from callers that cannot hold the router", () => {
    settingsValue = DISABLED_SETTINGS
    render(<PetMount />)
    act(() => {
      requestPetSettings({ pane: "dnd" })
    })
    expect(routerPush).toHaveBeenCalledWith("/settings?section=pet&petPane=dnd")
  })

  it("opens the pet conversation on request in the main desktop window, the pet on or off", () => {
    settingsValue = DISABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    act(() => {
      requestPetConversation()
    })
    expect(openPetConversation).toHaveBeenCalledTimes(1)
    const deps = openPetConversation.mock.calls[0][0] as {
      navigate: (href: string) => void
      showMainWindow: () => unknown
    }
    deps.navigate("/")
    expect(routerPush).toHaveBeenCalledWith("/")
    deps.showMainWindow()
    expect(showMainWindow).toHaveBeenCalled()
  })

  it("says so when the pet conversation cannot be opened", async () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    openPetConversation.mockRejectedValue(new Error("no model"))
    render(<PetMount />)
    act(() => {
      requestPetConversation()
    })
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("The pet conversation could not be opened", {
        description: "no model",
      })
    )
  })

  it("leaves conversation requests to the main desktop window", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(false)
    render(<PetMount />)
    act(() => {
      requestPetConversation()
    })
    expect(openPetConversation).not.toHaveBeenCalled()
  })

  it("leaves settings requests to the main window", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("overlay")
    render(<PetMount />)
    act(() => {
      requestPetSettings()
    })
    expect(routerPush).not.toHaveBeenCalled()
  })

  it("keeps the pet runtime without opening the overlay during background smoke reloads", async () => {
    settingsValue = desktopSettings({ showOverFullscreen: true })
    isTauri.mockReturnValue(true)
    Object.defineProperty(window, "__COGNIA_BACKGROUND_SMOKE__", {
      configurable: true,
      value: true,
    })
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { unmount } = render(<PetMount />)
        await act(async () => {})
        expect(petMainRuntimeProps).toHaveBeenCalledWith({ settings: settingsValue })
        expect(openPetWindow).not.toHaveBeenCalled()
        unmount()
        petMainRuntimeProps.mockClear()
      }
    } finally {
      Reflect.deleteProperty(window, "__COGNIA_BACKGROUND_SMOKE__")
    }
  })

  it("restores a persisted desktop-pet window when the Tauri main window starts", async () => {
    settingsValue = {
      petSettings: {
        ...ENABLED_SETTINGS.petSettings,
        desktopPet: {
          enabled: true,
          clickThrough: true,
          size: 160,
          position: { x: 120, y: 240, space: "desktop" },
        },
      },
    }
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)

    render(<PetMount />)

    await waitFor(() => {
      expect(isPetWindowOpen).toHaveBeenCalled()
      expect(openPetWindow).toHaveBeenCalledWith({
        width: 256,
        height: 320,
        x: 120,
        y: 240,
        positionSpace: "desktop",
        clickThrough: true,
        showOverFullscreen: false,
      })
    })
  })

  it("opens the figure over full-screen apps when the person asked for it", async () => {
    settingsValue = desktopSettings({ showOverFullscreen: true })
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    await waitFor(() =>
      expect(openPetWindow).toHaveBeenCalledWith(
        expect.objectContaining({ showOverFullscreen: true })
      )
    )
  })

  it("passes an unmarked position on without a space, which the native open ignores", async () => {
    settingsValue = {
      petSettings: {
        ...ENABLED_SETTINGS.petSettings,
        desktopPet: {
          enabled: true,
          clickThrough: false,
          size: 160,
          position: { x: 2400, y: 1400 },
        },
      },
    }
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)

    render(<PetMount />)

    await waitFor(() => {
      expect(openPetWindow).toHaveBeenCalledTimes(1)
    })
    const opts = openPetWindow.mock.calls[0][0] as Record<string, unknown>
    expect(opts).toMatchObject({ x: 2400, y: 1400 })
    expect(opts.positionSpace).toBeUndefined()
  })

  it("never re-opens an already-visible desktop-pet window", async () => {
    // The native existing-window branch reveals + raises the panel, so
    // re-opening on a settings write would order the overlay to the front and
    // restart its animation loops for no reason.
    settingsValue = {
      petSettings: {
        ...ENABLED_SETTINGS.petSettings,
        desktopPet: { enabled: true, clickThrough: false, size: 128, position: null },
      },
    }
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    isPetWindowOpen.mockResolvedValue(true)

    render(<PetMount />)

    await waitFor(() => expect(isPetWindowOpen).toHaveBeenCalled())
    expect(openPetWindow).not.toHaveBeenCalled()
  })

  it("reconciles click-through on an already-visible window without raising it", async () => {
    settingsValue = {
      petSettings: {
        ...ENABLED_SETTINGS.petSettings,
        desktopPet: { enabled: true, clickThrough: true, size: 128, position: null },
      },
    }
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    isPetWindowOpen.mockResolvedValue(true)

    render(<PetMount />)

    await waitFor(() => expect(setPetClickThrough).toHaveBeenCalledWith(true))
    expect(openPetWindow).not.toHaveBeenCalled()
  })

  it("does not restore the desktop-pet window after the mount is disposed", async () => {
    settingsValue = {
      petSettings: {
        ...ENABLED_SETTINGS.petSettings,
        desktopPet: { enabled: true, clickThrough: false, size: 128, position: null },
      },
    }
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    let resolveProbe!: (open: boolean) => void
    isPetWindowOpen.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveProbe = resolve
      })
    )

    const { unmount } = render(<PetMount />)
    await waitFor(() => expect(isPetWindowOpen).toHaveBeenCalled())
    unmount()
    resolveProbe(false)
    await Promise.resolve()

    expect(openPetWindow).not.toHaveBeenCalled()
  })

  it("registers the pet's commands on the main desktop window, disposing on unmount", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    const { unmount } = render(<PetMount />)
    expect(registerPetCommands).toHaveBeenCalledTimes(1)
    unmount()
    expect(petCommandsDispose).toHaveBeenCalledTimes(1)
  })

  it("keeps the desktop commands and settings bridge available while the pet is off", () => {
    settingsValue = DISABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    expect(registerPetCommands).toHaveBeenCalledTimes(1)
    expect(startPetSettingsFollower).toHaveBeenCalledTimes(1)
    expect(petMainRuntimeProps).not.toHaveBeenCalled()
  })

  it("localizes the command titles the tray and keybinding sheet show", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    const opts = registerPetCommands.mock.calls[0][0]
    expect(opts?.windowTitle).toBe("Toggle desktop pet")
    expect(opts?.cardTitle).toBe("Open or collapse the pet card")
    expect(opts?.conversationTitle).toBe("Talk to the pet")
    expect(Object.keys(opts?.windowActionTitles ?? {})).toEqual([
      "pet.toggle-click-through",
      "pet.toggle-dnd",
      "pet.reset-position",
      "pet.move-up",
      "pet.move-down",
      "pet.move-left",
      "pet.move-right",
    ])
    expect(opts?.windowActionTitles?.["pet.toggle-dnd"]).toBe("Toggle pet do not disturb")
  })

  it("registers no pet commands on a secondary window", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("overlay")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    expect(registerPetCommands).not.toHaveBeenCalled()
  })

  it("mounts nothing on the Capacitor mobile shell", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    usePlatform.mockReturnValue("mobile")
    const { container } = render(<PetMount />)
    expect(container.firstChild).toBeNull()
    expect(petMainRuntimeProps).not.toHaveBeenCalled()
    expect(ensurePetAccountId).not.toHaveBeenCalled()
  })
})

it("does not mount or initialize any pet runtime on web with saved enabled settings", () => {
  settingsValue = ENABLED_SETTINGS
  usePlatform.mockReturnValue("web")
  getWindowRole.mockReturnValue("web")
  const { container } = render(<PetMount />)
  expect(container).toBeEmptyDOMElement()
  expect(petMainRuntimeProps).not.toHaveBeenCalled()
  expect(ensurePetAccountId).not.toHaveBeenCalled()
  expect(registerPetCommands).not.toHaveBeenCalled()
  expect(openPetWindow).not.toHaveBeenCalled()
})

describe("PetMount — desktop surfaces and window lifecycle", () => {
  beforeEach(() => {
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
  })

  it("keeps the main-window runtime mounted without rendering anything", () => {
    settingsValue = ENABLED_SETTINGS
    const { container } = render(<PetMount />)
    expect(container).toBeEmptyDOMElement()
    expect(petMainRuntimeProps).toHaveBeenCalledWith({ settings: ENABLED_SETTINGS })
  })

  it("keeps the runtime while the pet is out on the desktop", () => {
    settingsValue = desktopSettings({ enabled: true })
    render(<PetMount />)
    // The runtime still feeds the figure over its bridge.
    expect(petMainRuntimeProps).toHaveBeenCalled()
  })

  it("keeps a hidden figure hidden", () => {
    settingsValue = desktopSettings({ enabled: false })
    const { container } = render(<PetMount />)
    expect(container).toBeEmptyDOMElement()
    expect(openPetWindow).not.toHaveBeenCalled()
    expect(petMainRuntimeProps).toHaveBeenCalled()
  })

  it("opens the independent window by default when the pet is enabled", async () => {
    settingsValue = ENABLED_SETTINGS
    const { container } = render(<PetMount />)
    await waitFor(() => expect(openPetWindow).toHaveBeenCalledTimes(1))
    expect(container).toBeEmptyDOMElement()
  })

  it("renders nothing in the app when the native window cannot open", async () => {
    settingsValue = desktopSettings({ enabled: true })
    openPetWindow.mockResolvedValueOnce(false)
    const { container } = render(<PetMount />)
    await waitFor(() => expect(openPetWindow).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it("owns the desktop settings bridge while mounted and disposes it on unmount", () => {
    settingsValue = ENABLED_SETTINGS
    const { unmount } = render(<PetMount />)
    expect(startPetSettingsFollower).toHaveBeenCalledTimes(1)
    unmount()
    expect(followerDispose).toHaveBeenCalledTimes(1)
  })

  it("does not follow settings off the desktop shell", () => {
    settingsValue = ENABLED_SETTINGS
    isTauri.mockReturnValue(false)
    render(<PetMount />)
    expect(startPetSettingsFollower).not.toHaveBeenCalled()
  })

  it("resizes an open overlay live when the size changes, never on first render", async () => {
    settingsValue = desktopSettings({ size: 128 })
    isPetWindowOpen.mockResolvedValue(true)
    const { rerender } = render(<PetMount />)
    await waitFor(() => expect(isPetWindowOpen).toHaveBeenCalled())
    expect(setPetWindowSize).not.toHaveBeenCalled()

    settingsValue = desktopSettings({ size: 192 })
    rerender(<PetMount />)
    await waitFor(() => expect(setPetWindowSize).toHaveBeenCalledWith(192 + 96, 192 + 160))
    expect(openPetWindow).not.toHaveBeenCalled()
  })

  it.each([true, false])(
    "does not re-anchor the first hydrated saved frame (enabled %s)",
    async (enabled) => {
      settingsValue = null
      const { rerender } = render(<PetMount />)
      const position = { x: 500, y: 420, space: "desktop" }
      settingsValue = desktopSettings({ enabled, size: 128, position })
      rerender(<PetMount />)
      await act(async () => {})
      expect(setPetWindowSize).not.toHaveBeenCalled()
      if (enabled) {
        expect(openPetWindow).toHaveBeenCalledWith(
          expect.objectContaining({ width: 224, height: 288, x: 500, y: 420 })
        )
      } else expect(openPetWindow).not.toHaveBeenCalled()
    }
  )

  it("projects the saved frame from its previous size when no native overlay remains", async () => {
    const position = { x: 500, y: 420, space: "desktop" }
    settingsValue = desktopSettings({ enabled: false, size: 128, position })
    setPetWindowSize.mockResolvedValueOnce({ x: 436, y: 292 })
    const { rerender } = render(<PetMount />)
    const next = desktopSettings({ enabled: false, size: 256, position })
    settingsValue = next
    rerender(<PetMount />)
    await waitFor(() => expect(updatePetSettings).toHaveBeenCalled())
    expect(setPetWindowSize).toHaveBeenCalledWith(352, 416, {
      x: 500,
      y: 420,
      width: 224,
      height: 288,
    })
    const patch = updatePetSettings.mock.calls.at(-1)![0]
    expect(patch(next.petSettings).desktopPet.position).toEqual({
      x: 436,
      y: 292,
      space: "desktop",
    })
    expect(openPetWindow).not.toHaveBeenCalled()
  })

  it("persists the native resized anchor without undoing newer placements", async () => {
    const position = { x: 500, y: 420, space: "desktop" }
    settingsValue = desktopSettings({ size: 128, position })
    isPetWindowOpen.mockResolvedValue(true)
    setPetWindowSize.mockResolvedValueOnce({ x: 436, y: 292 })
    const { rerender } = render(<PetMount />)
    const next = desktopSettings({ size: 256, position })
    settingsValue = next
    rerender(<PetMount />)
    await waitFor(() => expect(updatePetSettings).toHaveBeenCalled())
    const patch = updatePetSettings.mock.calls.at(-1)![0]
    expect(patch(next.petSettings).desktopPet).toMatchObject({
      size: 256,
      position: { x: 436, y: 292, space: "desktop" },
    })
    const moved = desktopSettings({ size: 256, position: { ...position, y: 50 } }).petSettings
    expect(patch(moved)).toBe(moved)
    const reset = desktopSettings({ size: 256, position: null }).petSettings
    expect(patch(reset)).toBe(reset)
  })

  it("applies the full-screen setting to an open figure live, never on first render", async () => {
    settingsValue = desktopSettings({ showOverFullscreen: false })
    isPetWindowOpen.mockResolvedValue(true)
    const { rerender } = render(<PetMount />)
    await waitFor(() => expect(isPetWindowOpen).toHaveBeenCalled())
    expect(setPetShowOverFullscreen).not.toHaveBeenCalled()

    settingsValue = desktopSettings({ showOverFullscreen: true })
    rerender(<PetMount />)
    await waitFor(() => expect(setPetShowOverFullscreen).toHaveBeenCalledWith(true))
    expect(openPetWindow).not.toHaveBeenCalled()
  })

  it("does not resize a window that is not open", async () => {
    settingsValue = desktopSettings({ size: 128 })
    const { rerender } = render(<PetMount />)
    settingsValue = desktopSettings({ size: 160 })
    rerender(<PetMount />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(setPetWindowSize).not.toHaveBeenCalled()
  })

  it("destroys the overlay when the pet is switched off by any route", async () => {
    settingsValue = desktopSettings({ enabled: true })
    isPetWindowOpen.mockResolvedValue(true)
    const { rerender } = render(<PetMount />)
    // A settings reset / import / sync flips the master switch.
    settingsValue = desktopSettings({ enabled: true }, { enabled: false })
    rerender(<PetMount />)
    await waitFor(() => expect(destroyPetWindow).toHaveBeenCalledTimes(1))
    // The card has nothing to show without the pet's runtime.
    expect(destroyPetCard).toHaveBeenCalledTimes(1)
  })

  it("hides the overlay when only the desktop intent is turned off", async () => {
    settingsValue = desktopSettings({ enabled: true })
    isPetWindowOpen.mockResolvedValue(true)
    const { rerender } = render(<PetMount />)
    settingsValue = desktopSettings({ enabled: false })
    rerender(<PetMount />)
    await waitFor(() => expect(closePetWindow).toHaveBeenCalledTimes(1))
    expect(destroyPetWindow).not.toHaveBeenCalled()
  })

  it("never closes the window on a steady off state (a summon is mid-flight)", async () => {
    // Summon phase 1 switched the pet on but has not persisted the desktop
    // intent yet while the window is already opening.
    settingsValue = desktopSettings({ enabled: false }, { enabled: false })
    isPetWindowOpen.mockResolvedValue(true)
    const { rerender } = render(<PetMount />)
    settingsValue = desktopSettings({ enabled: false })
    rerender(<PetMount />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(closePetWindow).not.toHaveBeenCalled()
    expect(destroyPetWindow).not.toHaveBeenCalled()
  })

  it("does not hide a summon while enabling a legacy pet without desktop preferences", async () => {
    settingsValue = {
      petSettings: { ...ENABLED_SETTINGS.petSettings, enabled: false },
    }
    const { rerender } = render(<PetMount />)
    // Summon holds the new window's intent off until its native open finishes.
    // A native probe can resolve after that open has claimed the window.
    isPetWindowOpen.mockResolvedValue(true)
    settingsValue = desktopSettings({ enabled: false })
    rerender(<PetMount />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(closePetWindow).not.toHaveBeenCalled()
    expect(destroyPetWindow).not.toHaveBeenCalled()
  })

  type NativeHandler = (state: { open: boolean; clickThrough: boolean | null }) => void
  type Updater = (latest: Record<string, unknown>) => Record<string, unknown>

  it.each(["applied", "rejected", "absent", "unconfirmed"] as const)(
    "remembers a tray recovery with native result %s while hidden",
    async (applied) => {
      settingsValue = desktopSettings({ enabled: false, clickThrough: true })
      render(<PetMount />)
      const handler = onPetClickThroughRecovery.mock.calls.at(-1)![0]
      await act(async () => handler(applied))
      const updater = updatePetSettings.mock.calls[0][0] as Updater
      const latest = desktopSettings({ enabled: false, clickThrough: true }).petSettings
      expect(updater(latest)).toEqual({
        ...latest,
        desktopPet: { ...latest.desktopPet, clickThrough: false },
      })
      expect(openPetWindow).not.toHaveBeenCalled()
      expect(toastError).toHaveBeenCalledTimes(
        applied === "rejected" || applied === "unconfirmed" ? 1 : 0
      )
    }
  )

  it("keeps click-through intent when the platform cannot confirm the applied flag", () => {
    settingsValue = desktopSettings({ enabled: false, clickThrough: true })
    render(<PetMount />)
    const handler = onPetNativeStateChanged.mock.calls.at(-1)![0] as NativeHandler
    handler({ open: true, clickThrough: null })
    const updater = updatePetSettings.mock.calls[0][0] as Updater
    const latest = desktopSettings({ enabled: false, clickThrough: true }).petSettings
    expect(updater(latest)).toMatchObject({ desktopPet: { enabled: true, clickThrough: true } })
  })

  it("syncs a native open/close and an open window's click-through", () => {
    settingsValue = desktopSettings({ enabled: false, clickThrough: false })
    render(<PetMount />)
    const handler = onPetNativeStateChanged.mock.calls.at(-1)![0] as NativeHandler
    handler({ open: true, clickThrough: true })
    const updater = updatePetSettings.mock.calls[0][0] as Updater
    const latest = desktopSettings({ enabled: false, clickThrough: false }).petSettings
    expect(updater(latest)).toEqual({
      ...latest,
      desktopPet: { ...latest.desktopPet, enabled: true, clickThrough: true },
    })
  })

  it("keeps the click-through preference when the window is hidden", () => {
    settingsValue = desktopSettings({ enabled: true, clickThrough: true })
    render(<PetMount />)
    const handler = onPetNativeStateChanged.mock.calls.at(-1)![0] as NativeHandler
    // Hiding resets the native flag; that must not erase the preference.
    handler({ open: false, clickThrough: false })
    const updater = updatePetSettings.mock.calls[0][0] as Updater
    const latest = desktopSettings({ enabled: true, clickThrough: true }).petSettings
    expect(updater(latest)).toEqual({
      ...latest,
      desktopPet: { ...latest.desktopPet, enabled: false, clickThrough: true },
    })
  })

  it("writes nothing when the native state already matches", () => {
    settingsValue = desktopSettings({ enabled: true, clickThrough: false })
    render(<PetMount />)
    const handler = onPetNativeStateChanged.mock.calls.at(-1)![0] as NativeHandler
    handler({ open: true, clickThrough: false })
    const updater = updatePetSettings.mock.calls[0][0] as Updater
    const latest = desktopSettings({ enabled: true, clickThrough: false }).petSettings
    expect(updater(latest)).toBe(latest)
  })

  it("persists native close even on fresh profiles without a petSettings slice yet (F52)", () => {
    settingsValue = {}
    render(<PetMount />)
    const handler = onPetNativeStateChanged.mock.calls.at(-1)![0] as NativeHandler
    handler({ open: false, clickThrough: false })
    expect(updatePetSettings).toHaveBeenCalledTimes(1)
    const updater = updatePetSettings.mock.calls[0][0] as Updater
    const latest = desktopSettings({ enabled: true, clickThrough: false }).petSettings
    expect(updater(latest)).toEqual({
      ...latest,
      desktopPet: { ...latest.desktopPet, enabled: false, clickThrough: false },
    })
  })

  it("destroys native overlay on account DB cutover and reconciles next account hidden setting (F54)", async () => {
    activateAccountDatabase("acct_a")
    settingsValue = desktopSettings({ enabled: true })
    isPetWindowOpen.mockResolvedValue(true)
    const { unmount } = render(<PetMount />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Account switch triggers active database change → tears down Account A's window.
    act(() => {
      activateAccountDatabase("acct_b")
    })
    await waitFor(() => expect(destroyPetWindow).toHaveBeenCalledTimes(1))
    // Account A's conversation never stays on screen in the card either.
    expect(destroyPetCard).toHaveBeenCalledTimes(1)
    unmount()

    // Account B mounts with desktopPet.enabled = false while a stale native window
    // still reports open → post-cutover reconcile closes it.
    closePetWindow.mockClear()
    settingsValue = desktopSettings({ enabled: false })
    render(<PetMount />)
    await waitFor(() => expect(closePetWindow).toHaveBeenCalledTimes(1))
    clearAccountDatabaseSelection()
  })
})
