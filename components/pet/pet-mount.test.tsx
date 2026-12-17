import { act, render, waitFor } from "@testing-library/react"
import { notifyPetResetCompleted } from "@/lib/pet/console-request"

const usePetEventBus = jest.fn()
const ensurePetAccountId = jest.fn().mockResolvedValue("acct-1")
const ensurePetProfile = jest.fn().mockResolvedValue(undefined)
const useActiveCharacterId = jest.fn<string | undefined, []>()
const getWindowRole = jest.fn<"main" | "overlay" | "popup" | "web", []>()
const usePlatform = jest.fn<"tauri" | "mobile" | "web", []>()
const startMainPetBridge = jest.fn<() => void, [unknown?]>()
const mainBridgeDispose = jest.fn()
type PetCommandOpts = {
  windowTitle?: string
  windowActionTitles?: Record<string, string>
  titles?: Record<string, string>
  onRefused?: (kind: string, refusal: { code: string; reason?: string }) => void
}
const registerPetCommands = jest.fn<() => void, [PetCommandOpts?]>()
const notifyPetInteractionUnavailable = jest.fn().mockResolvedValue(true)
const petCommandsDispose = jest.fn()
const openPetWindow = jest.fn().mockResolvedValue(true)
const isPetWindowOpen = jest.fn().mockResolvedValue(false)
const setPetClickThrough = jest.fn().mockResolvedValue(true)
const setPetWindowSize = jest.fn().mockResolvedValue(true)
const closePetWindow = jest.fn().mockResolvedValue(true)
const destroyPetWindow = jest.fn().mockResolvedValue(true)
const startPetSettingsFollower = jest.fn<() => void, []>()
const followerDispose = jest.fn()
const updatePetSettings = jest.fn()
const petMainRuntimeProps = jest.fn()

jest.mock("@/hooks/pet/use-pet-event-bus", () => ({
  usePetEventBus: (e: boolean, twinAwareness: unknown) => usePetEventBus(e, twinAwareness),
}))
jest.mock("@/lib/pet/commands", () => ({
  registerPetCommands: (opts?: PetCommandOpts) => registerPetCommands(opts),
}))
const startPetFocus = jest.fn().mockResolvedValue({ ok: true, focusUntil: 1 })
const endPetFocus = jest.fn().mockResolvedValue({ ok: true, focusUntil: null })
jest.mock("@/lib/pet/focus/set-focus", () => ({
  startPetFocus: (ms: number) => startPetFocus(ms),
  endPetFocus: () => endPetFocus(),
}))
const focusSessionInItsWorkspace = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/chat/focus-session", () => ({
  CHAT_ROUTE: "/chat",
  focusSessionInItsWorkspace: (id: string) => focusSessionInItsWorkspace(id),
}))
jest.mock("@/lib/pet/access/notify-unavailable", () => ({
  notifyPetInteractionUnavailable: (strings: unknown) => notifyPetInteractionUnavailable(strings),
}))
jest.mock("@/hooks/pet/use-active-character-id", () => ({
  useActiveCharacterId: () => useActiveCharacterId(),
}))
jest.mock("@/lib/pet/bones/account-id", () => ({
  ensurePetAccountId: (...args: unknown[]) => ensurePetAccountId(...args),
}))
jest.mock("@/stores/settings/view", () => ({ saveInstallUuid: jest.fn() }))
jest.mock("@/lib/pet/runtime/init-pet", () => ({
  ensurePetProfile: (accountId: string) => ensurePetProfile(accountId),
}))
jest.mock("@/lib/platform/window-role", () => ({
  getWindowRole: () => getWindowRole(),
  isSecondaryOverlayRole: (role: string) =>
    role === "overlay" || role === "popup" || role === "island",
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(() => false),
}))
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => usePlatform() }))
// Mocked at the module boundary: the real module pulls in `@/lib/tauri`,
// whose transport probe calls the mocked `isTauri()` at import time (TDZ).
const onPetNativeStateChanged = jest.fn((_handler: unknown) => () => {})
jest.mock("@/lib/tauri/pet-window", () => ({
  onPetNativeStateChanged: (handler: unknown) => onPetNativeStateChanged(handler),
  openPetWindow: (opts: unknown) => openPetWindow(opts),
  isPetWindowOpen: () => isPetWindowOpen(),
  setPetClickThrough: (ignore: boolean) => setPetClickThrough(ignore),
  setPetWindowSize: (w: number, h: number) => setPetWindowSize(w, h),
  closePetWindow: () => closePetWindow(),
  destroyPetWindow: () => destroyPetWindow(),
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
jest.mock("@/lib/pet/events/cross-window-bridge", () => ({
  startMainPetBridge: (deps: unknown) => startMainPetBridge(deps),
}))
const routerPush = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: routerPush }) }))

let settingsValue: unknown = {}
jest.mock("@/lib/pet/settings", () => ({
  usePetSettingsView: (selector: (s: unknown) => unknown) => selector(settingsValue),
  petSettingsView: { get: () => settingsValue, update: jest.fn() },
}))

import DefaultPetMount, { __resetPetMountAccountCutoverForTesting, PetMount } from "./pet-mount"
import { isTauri as isTauriDetect } from "@/lib/platform/detect"
import { saveInstallUuid } from "@/stores/settings/view"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"

const isTauri = isTauriDetect as jest.Mock<boolean, []>

beforeEach(() => {
  __resetPetMountAccountCutoverForTesting()
  clearAccountDatabaseSelection()
  usePetEventBus.mockClear()
  ensurePetAccountId.mockClear()
  ensurePetProfile.mockClear()
  useActiveCharacterId.mockReset()
  useActiveCharacterId.mockReturnValue(undefined)
  getWindowRole.mockReset()
  getWindowRole.mockReturnValue("main")
  isTauri.mockReset()
  isTauri.mockReturnValue(false)
  usePlatform.mockReset()
  usePlatform.mockReturnValue("tauri")
  startMainPetBridge.mockReset()
  mainBridgeDispose.mockReset()
  startMainPetBridge.mockReturnValue(mainBridgeDispose)
  registerPetCommands.mockReset()
  notifyPetInteractionUnavailable.mockClear()
  petCommandsDispose.mockReset()
  openPetWindow.mockClear()
  setPetClickThrough.mockClear()
  isPetWindowOpen.mockReset()
  isPetWindowOpen.mockResolvedValue(false)
  registerPetCommands.mockReturnValue(petCommandsDispose)
  setPetWindowSize.mockClear()
  closePetWindow.mockClear()
  destroyPetWindow.mockClear()
  followerDispose.mockReset()
  startPetSettingsFollower.mockReset()
  startPetSettingsFollower.mockReturnValue(followerDispose)
  updatePetSettings.mockReset()
  updatePetSettings.mockResolvedValue(undefined)
  petMainRuntimeProps.mockClear()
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

const ENABLED_SETTINGS = {
  petSettings: {
    enabled: true,
    anchor: "bottom-right",
    motion: "auto",
    mutedBubbles: false,
    size: 96,
  },
}

describe("PetMount", () => {
  it("waits for settings and seeds a fresh profile through the installation identity writer", async () => {
    settingsValue = null
    const { rerender } = render(<PetMount />)
    expect(ensurePetAccountId).not.toHaveBeenCalled()
    settingsValue = ENABLED_SETTINGS
    rerender(<PetMount />)
    expect(ensurePetAccountId).toHaveBeenCalledWith(ENABLED_SETTINGS, saveInstallUuid)
    await waitFor(() => expect(ensurePetProfile).toHaveBeenCalledWith("acct-1"))
  })

  it("reports a failed seed write without initializing a transient profile", async () => {
    const error = new Error("write failed")
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      ensurePetAccountId.mockRejectedValueOnce(error)
      settingsValue = ENABLED_SETTINGS
      render(<PetMount />)
      await waitFor(() =>
        expect(warn).toHaveBeenCalledWith("Pet profile initialization failed", error)
      )
      expect(ensurePetProfile).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it("is the default export too, which the pet's effect entry loads", () => {
    // `components/pet/module.ui.ts` mounts it through `ModuleEffectsHost`.
    expect(DefaultPetMount).toBe(PetMount)
  })

  it("renders nothing and stays disabled when pet is off", () => {
    settingsValue = {
      petSettings: {
        enabled: false,
        anchor: "bottom-right",
        motion: "auto",
        mutedBubbles: false,
        size: 96,
      },
    }
    const { container } = render(<PetMount />)
    expect(container.firstChild).toBeNull()
    expect(usePetEventBus).toHaveBeenCalledWith(false, undefined)
  })

  it("initializes the pet without rendering a widget in the main window", () => {
    settingsValue = {
      petSettings: {
        enabled: true,
        anchor: "bottom-right",
        motion: "auto",
        mutedBubbles: false,
        size: 96,
      },
    }
    const { container } = render(<PetMount />)
    expect(container).toBeEmptyDOMElement()
    expect(petMainRuntimeProps).toHaveBeenCalled()
    expect(usePetEventBus).toHaveBeenCalledWith(true, undefined)
  })

  it("threads the active character id into the headless main-window runtime", () => {
    settingsValue = {
      petSettings: {
        enabled: true,
        anchor: "bottom-right",
        motion: "auto",
        mutedBubbles: false,
        size: 96,
      },
    }
    useActiveCharacterId.mockReturnValue("char-7")
    render(<PetMount />)
    expect(petMainRuntimeProps).toHaveBeenCalledWith(
      expect.objectContaining({ activeCharacterId: "char-7" })
    )
  })

  it("defaults settings when petSettings is absent", () => {
    settingsValue = {}
    render(<PetMount />)
    expect(usePetEventBus).toHaveBeenCalledWith(true, undefined) // DEFAULT_PET_SETTINGS.enabled
  })

  it("renders nothing and disables the controller in the overlay window role", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("overlay")
    const { container } = render(<PetMount />)
    expect(container.firstChild).toBeNull()
    // Controller (event bus) stays off so XP is never double-awarded.
    expect(usePetEventBus).toHaveBeenCalledWith(false, undefined)
    expect(ensurePetAccountId).not.toHaveBeenCalled()
    expect(startMainPetBridge).not.toHaveBeenCalled()
  })

  it("renders nothing and disables the controller in the popup window role", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("popup")
    isTauri.mockReturnValue(true)
    const { container } = render(<PetMount />)
    expect(container.firstChild).toBeNull()
    // The click popup is a secondary window: no controller, no second bridge,
    // so XP is never double-awarded.
    expect(usePetEventBus).toHaveBeenCalledWith(false, undefined)
    expect(ensurePetAccountId).not.toHaveBeenCalled()
    expect(startMainPetBridge).not.toHaveBeenCalled()
  })

  it("does not start the main bridge off Tauri", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(false)
    render(<PetMount />)
    expect(startMainPetBridge).not.toHaveBeenCalled()
  })

  it("starts the main bridge in the main window under Tauri and disposes on unmount", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    const { unmount } = render(<PetMount />)
    expect(startMainPetBridge).toHaveBeenCalledTimes(1)
    unmount()
    expect(mainBridgeDispose).toHaveBeenCalledTimes(1)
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
      })
    })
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

  it("routes the popup's open-console request to the console's canonical href", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    const deps = startMainPetBridge.mock.calls[0][0] as {
      onOpenConsole?: (tab: string) => void
    }
    expect(deps.onOpenConsole).toBeDefined()
    deps.onOpenConsole?.("shop")
    expect(routerPush).toHaveBeenCalledWith("/settings?section=pet&petTab=shop")
    // The earlier layout's ids still land, on the place they now mean.
    deps.onOpenConsole?.("customize")
    expect(routerPush).toHaveBeenLastCalledWith("/settings?section=pet&petView=appearance")
  })

  it("opens a task row's own place, even while other items are pending (F35)", async () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    const deps = startMainPetBridge.mock.calls[0][0] as {
      onOpenTask?: (target: Record<string, string>) => void
    }
    deps.onOpenTask?.({ source: "run", runId: "run 1" })
    expect(routerPush).toHaveBeenLastCalledWith("/agent-runs?run=run%201")
    deps.onOpenTask?.({ source: "team", teamId: "t1" })
    expect(routerPush).toHaveBeenLastCalledWith("/squads?id=t1")
    deps.onOpenTask?.({ source: "team" })
    expect(routerPush).toHaveBeenLastCalledWith("/squads")
    deps.onOpenTask?.({ source: "fleet", sessionId: "f1" })
    expect(routerPush).toHaveBeenLastCalledWith("/agent-runs?fleet=f1")
    deps.onOpenTask?.({ source: "chat", sessionId: "s_done" })
    await waitFor(() => expect(focusSessionInItsWorkspace).toHaveBeenCalledWith("s_done"))
    await waitFor(() => expect(routerPush).toHaveBeenLastCalledWith("/chat"))
  })

  it("writes the popup's focus request in this window (ADR-0058 D18)", async () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    const deps = startMainPetBridge.mock.calls[0][0] as {
      onFocus?: (request: { action: "start"; durationMs: number } | { action: "end" }) => void
    }
    deps.onFocus?.({ action: "start", durationMs: 1_800_000 })
    await waitFor(() => expect(startPetFocus).toHaveBeenCalledWith(1_800_000))
    deps.onFocus?.({ action: "end" })
    await waitFor(() => expect(endPetFocus).toHaveBeenCalledTimes(1))
  })

  it("routes overlay open-attention bubble actions straight to the target run, team, or fleet session (F6, F34)", async () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    const deps = startMainPetBridge.mock.calls[0][0] as {
      onOpenAttention?: (target: {
        kind: "open-attention"
        source: "chat" | "team" | "run" | "fleet"
        attentionId?: string
        sessionId?: string
        teamId?: string
        runId?: string
      }) => void
    }
    deps.onOpenAttention?.({ kind: "open-attention", source: "run", runId: "run_7" })
    await waitFor(() => expect(routerPush).toHaveBeenLastCalledWith("/agent-runs?run=run_7"))
    deps.onOpenAttention?.({ kind: "open-attention", source: "team", teamId: "team_3" })
    await waitFor(() => expect(routerPush).toHaveBeenLastCalledWith("/squads?id=team_3"))
    deps.onOpenAttention?.({ kind: "open-attention", source: "fleet", sessionId: "fleet_42" })
    await waitFor(() => expect(routerPush).toHaveBeenLastCalledWith("/agent-runs?fleet=fleet_42"))
    deps.onOpenAttention?.({
      kind: "open-attention",
      source: "chat",
      attentionId: "chat:resolved-1",
      sessionId: "stale-session",
    })
    await waitFor(() =>
      expect(routerPush).toHaveBeenLastCalledWith("/settings?section=pet&petTab=journal")
    )
  })

  it("registers the window + interaction commands while enabled on the main desktop window, disposing on unmount", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    const { unmount } = render(<PetMount />)
    expect(registerPetCommands).toHaveBeenCalledTimes(1)
    unmount()
    expect(petCommandsDispose).toHaveBeenCalledTimes(1)
  })

  it("keeps the toggle-window command registered while disabled so its hotkey stays live", () => {
    settingsValue = {
      petSettings: {
        enabled: false,
        anchor: "bottom-right",
        motion: "auto",
        mutedBubbles: false,
        size: 96,
      },
    }
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    // Every pet command stays registered while the pet is off, so a bound
    // chord is never reserved at the OS level yet dispatching to nothing. The
    // interaction handlers go through the access gate, which refuses.
    expect(registerPetCommands).toHaveBeenCalledTimes(1)
  })

  it("localizes the command titles the tray and keybinding sheet show", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    expect(registerPetCommands.mock.calls[0][0]?.windowTitle).toBe("Toggle desktop pet")
    expect(registerPetCommands.mock.calls[0][0]?.windowActionTitles?.["pet.toggle-focus"]).toBe(
      "Toggle pet focus"
    )
    expect(registerPetCommands.mock.calls[0][0]?.titles).toEqual({
      "pet.feed": "Feed the pet",
      "pet.play": "Play with the pet",
      "pet.pet": "Pet the pet",
      "pet.sleep": "Put the pet to sleep",
      "pet.clean": "Clean the pet",
      "pet.treat": "Give the pet a treat",
    })
  })

  it("answers a shortcut pressed while the pet is off with a notification, and only that refusal", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    const onRefused = registerPetCommands.mock.calls[0][0]!.onRefused!
    onRefused("fed", { code: "rate-limited" })
    onRefused("fed", { code: "unavailable", reason: "unsupported-host" })
    expect(notifyPetInteractionUnavailable).not.toHaveBeenCalled()
    onRefused("fed", { code: "unavailable", reason: "disabled" })
    expect(notifyPetInteractionUnavailable).toHaveBeenCalledWith({
      title: "Your pet is switched off",
      body: "Turn it on in Settings → Pet to use pet shortcuts.",
    })
  })

  it("registers no pet commands on a secondary window or mobile", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("overlay")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    expect(registerPetCommands).not.toHaveBeenCalled()
  })

  it("renders nothing and disables the controller on the Capacitor mobile shell", () => {
    settingsValue = ENABLED_SETTINGS
    getWindowRole.mockReturnValue("main")
    usePlatform.mockReturnValue("mobile")
    const { container } = render(<PetMount />)
    // The floating widget would cover bottom-right action buttons on mobile, so
    // the whole subsystem is excluded there (mirrors the Perf HUD).
    expect(container.firstChild).toBeNull()
    expect(usePetEventBus).toHaveBeenCalledWith(false, undefined)
    expect(ensurePetAccountId).not.toHaveBeenCalled()
    expect(startMainPetBridge).not.toHaveBeenCalled()
  })

  it("passes petSettings.twinAwareness through to the event bus", () => {
    settingsValue = {
      petSettings: {
        enabled: true,
        anchor: "bottom-right",
        motion: "auto",
        mutedBubbles: false,
        size: 96,
        twinAwareness: { enabled: true, twinId: "tw_1" },
      },
    }
    render(<PetMount />)
    expect(usePetEventBus).toHaveBeenCalledWith(true, { enabled: true, twinId: "tw_1" })
  })

  it("does not start the bridge when pet is disabled", () => {
    settingsValue = {
      petSettings: {
        enabled: false,
        anchor: "bottom-right",
        motion: "auto",
        mutedBubbles: false,
        size: 96,
      },
    }
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
    render(<PetMount />)
    expect(startMainPetBridge).not.toHaveBeenCalled()
  })
})

it("does not mount or initialize any pet runtime on web with saved enabled settings", () => {
  settingsValue = ENABLED_SETTINGS
  usePlatform.mockReturnValue("web")
  getWindowRole.mockReturnValue("web")
  const { container } = render(<PetMount />)
  expect(container).toBeEmptyDOMElement()
  expect(usePetEventBus).toHaveBeenCalledWith(false, undefined)
  expect(ensurePetAccountId).not.toHaveBeenCalled()
  expect(ensurePetProfile).not.toHaveBeenCalled()
  expect(registerPetCommands).not.toHaveBeenCalled()
  expect(startMainPetBridge).not.toHaveBeenCalled()
  expect(openPetWindow).not.toHaveBeenCalled()
})

describe("PetMount — desktop surfaces and window lifecycle", () => {
  beforeEach(() => {
    getWindowRole.mockReturnValue("main")
    isTauri.mockReturnValue(true)
  })

  it("keeps the main-window runtime mounted without a widget", () => {
    settingsValue = ENABLED_SETTINGS
    useActiveCharacterId.mockReturnValue("char-3")
    render(<PetMount />)
    expect(petMainRuntimeProps).toHaveBeenCalledWith(
      expect.objectContaining({ activeCharacterId: "char-3" })
    )
  })

  it("keeps the runtime while the pet is out on the desktop", () => {
    settingsValue = desktopSettings({ enabled: true })
    render(<PetMount />)
    // The runtime still speaks for the overlay over the bridge.
    expect(petMainRuntimeProps).toHaveBeenCalled()
  })

  it("keeps a hidden desktop pet hidden without an in-app fallback", () => {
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

  it("does not fall back to an in-app pet when the native window cannot open", async () => {
    settingsValue = desktopSettings({ enabled: true })
    openPetWindow.mockResolvedValueOnce(false)
    const { container } = render(<PetMount />)
    await waitFor(() => expect(openPetWindow).toHaveBeenCalled())
    expect(container).toBeEmptyDOMElement()
  })

  it("follows pet-settings writes from the other windows and stops on unmount", () => {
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

  type NativeHandler = (state: { open: boolean; clickThrough: boolean }) => void
  type Updater = (latest: Record<string, unknown>) => Record<string, unknown>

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
    unmount()

    // Account B mounts with desktopPet.enabled = false while a stale native window
    // still reports open → post-cutover reconcile closes it.
    closePetWindow.mockClear()
    settingsValue = desktopSettings({ enabled: false })
    render(<PetMount />)
    await waitFor(() => expect(closePetWindow).toHaveBeenCalledTimes(1))
    clearAccountDatabaseSelection()
  })

  it("re-seeds a fresh egg after resetPet completes while settings stay stable (F21)", async () => {
    settingsValue = desktopSettings({ enabled: true, clickThrough: false })
    render(<PetMount />)
    await waitFor(() => expect(ensurePetProfile).toHaveBeenCalledTimes(1))

    act(() => {
      notifyPetResetCompleted("cognia-claude")
    })
    await waitFor(() => expect(ensurePetProfile).toHaveBeenCalledTimes(2))
  })
})
