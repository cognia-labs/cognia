const registerCommand = jest.fn()
jest.mock("@/lib/plugin/commands/registry", () => ({
  registerCommand: (reg: unknown) => registerCommand(reg),
}))

const emitPetEvent = jest.fn()
jest.mock("@/lib/pet/events/pet-event-bus", () => ({
  emitPetEvent: (e: unknown) => emitPetEvent(e),
}))

const closePetWindow = jest.fn()
const isPetWindowOpen = jest.fn()
const openPetWindow = jest.fn()
const openPetPopup = jest.fn()
const getPetWindowPosition = jest.fn()
const getPetWorkArea = jest.fn()
const setPetClickThrough = jest.fn()
const setPetWindowPosition = jest.fn()
jest.mock("@/lib/tauri/pet-window", () => ({
  closePetWindow: () => closePetWindow(),
  isPetWindowOpen: () => isPetWindowOpen(),
  openPetWindow: (opts: unknown) => openPetWindow(opts),
  openPetPopup: (opts: unknown) => openPetPopup(opts),
  getPetWindowPosition: () => getPetWindowPosition(),
  getPetWorkArea: () => getPetWorkArea(),
  setPetClickThrough: (ignore: boolean) => setPetClickThrough(ignore),
  setPetWindowPosition: (x: number, y: number) => setPetWindowPosition(x, y),
}))

jest.mock("@/lib/platform/detect", () => {
  const isTauri = jest.fn(() => true)
  return {
    isTauri,
    // The access gate resolves availability from the platform too.
    detectPlatform: () => (isTauri() ? "tauri" : "web"),
  }
})
jest.mock("@/lib/platform/os", () => ({ isMacOs: () => true }))

const save = jest.fn()
let settingsValue: unknown = {}
jest.mock("@/lib/pet/settings", () => ({
  petSettingsView: { get: () => settingsValue, update: (patch: unknown) => save(patch) },
}))

const broadcastPetReposition = jest.fn()
jest.mock("@/lib/pet/events/cross-window-bridge", () => ({
  broadcastPetReposition: (x: number, y: number) => broadcastPetReposition(x, y),
}))

const updateDesktopPetSettingsSpy = jest.fn()
// The cross-window writer, reduced to its contract: apply the updater to the
// latest persisted record (this suite's `settingsValue` stands in for Dexie)
// and write it through `save` unless the updater changed nothing.
jest.mock("@/lib/pet/settings-sync", () => ({
  updatePetSettings: async (updater: (latest: unknown) => unknown) => {
    const { DEFAULT_PET_SETTINGS } = jest.requireActual("@cognia/plugin-contract/types/pet/index")
    const latest =
      (settingsValue as { petSettings?: unknown } | null)?.petSettings ?? DEFAULT_PET_SETTINGS
    const next = updater(latest)
    if (next === latest) return latest
    await save({ petSettings: next })
    return next
  },
  updateDesktopPetSettings: async (
    patch: (
      latest: Record<string, unknown>,
      pet: Record<string, unknown>
    ) => Record<string, unknown>,
    defaults: Record<string, unknown>
  ) => {
    updateDesktopPetSettingsSpy(patch)
    const { DEFAULT_PET_SETTINGS } = jest.requireActual("@cognia/plugin-contract/types/pet/index")
    const latest = ((settingsValue as { petSettings?: Record<string, unknown> } | null)
      ?.petSettings ?? DEFAULT_PET_SETTINGS) as Record<string, unknown>
    const desktop = (latest.desktopPet as Record<string, unknown> | undefined) ?? defaults
    const next = { ...latest, desktopPet: { ...desktop, ...patch(desktop, latest) } }
    await save({ petSettings: next })
    return next
  },
}))

const togglePetFocus = jest.fn()
jest.mock("@/lib/pet/focus/set-focus", () => ({
  togglePetFocus: () => togglePetFocus(),
}))

import { isTauri } from "@/lib/platform/detect"
import {
  hideDesktopPetWindow,
  moveDesktopPetBy,
  openDesktopPetPopup,
  openDesktopPetWindow,
  PET_INTERACTION_COMMAND_IDS,
  PET_KEYBOARD_MOVE_STEP_CSS,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
  registerPetCommands,
  registerPetInteractionCommands,
  registerPetWindowActionCommands,
  registerPetWindowCommand,
  resetDesktopPetPosition,
  toggleDesktopPetClickThrough,
  toggleDesktopPetFocus,
  toggleDesktopPetWindow,
} from "./commands"

beforeEach(() => {
  registerCommand.mockReset()
  registerCommand.mockImplementation(() => jest.fn())
  emitPetEvent.mockClear()
  broadcastPetReposition.mockClear()
  updateDesktopPetSettingsSpy.mockClear()
  closePetWindow.mockReset()
  isPetWindowOpen.mockReset()
  openPetWindow.mockReset().mockResolvedValue(true)
  openPetPopup.mockReset().mockResolvedValue(true)
  getPetWindowPosition.mockReset().mockResolvedValue({ x: 100, y: 200 })
  getPetWorkArea
    .mockReset()
    .mockResolvedValue({ x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1 })
  setPetClickThrough.mockReset().mockResolvedValue(true)
  setPetWindowPosition.mockReset().mockResolvedValue(true)
  jest.mocked(isTauri).mockReturnValue(true)
  save.mockReset().mockResolvedValue(undefined)
  settingsValue = { petSettings: { enabled: true, anchor: "bottom-right", size: 96 } }
})

describe("hideDesktopPetWindow", () => {
  it("persists via updateDesktopPetSettings before closing so popup callers succeed (F52)", async () => {
    const order: string[] = []
    save.mockImplementation(async () => {
      order.push("save")
    })
    closePetWindow.mockImplementation(async () => {
      order.push("close")
      return true
    })
    await hideDesktopPetWindow()
    expect(updateDesktopPetSettingsSpy).toHaveBeenCalledTimes(1)
    expect(closePetWindow).toHaveBeenCalledTimes(1)
    expect(order).toEqual(["save", "close"])
    expect(save).toHaveBeenCalledWith({
      petSettings: expect.objectContaining({
        // The pet itself stays on: only the window intent is cleared.
        enabled: true,
        desktopPet: expect.objectContaining({ enabled: false }),
      }),
    })
  })

  it("still closes the window when settings sync rejects (F52)", async () => {
    save.mockRejectedValueOnce(new Error("Pet presentation is not ready"))
    await hideDesktopPetWindow()
    expect(closePetWindow).toHaveBeenCalledTimes(1)
  })

  it("is a no-op off Tauri", async () => {
    jest.mocked(isTauri).mockReturnValue(false)
    await hideDesktopPetWindow()
    expect(closePetWindow).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })
})

describe("toggleDesktopPetWindow", () => {
  it("is a no-op off Tauri", async () => {
    jest.mocked(isTauri).mockReturnValue(false)
    const result = await toggleDesktopPetWindow()
    expect(result).toBe(false)
    expect(isPetWindowOpen).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it("closes and persists disabled when the window is open", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    const result = await toggleDesktopPetWindow()
    expect(result).toBe(false)
    expect(closePetWindow).toHaveBeenCalledTimes(1)
    expect(openPetWindow).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        petSettings: expect.objectContaining({
          desktopPet: expect.objectContaining({ enabled: false }),
        }),
      })
    )
  })

  it("opens with the desktop-pet size/position/click-through and persists enabled", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    settingsValue = {
      petSettings: {
        enabled: true,
        anchor: "bottom-right",
        size: 96,
        desktopPet: {
          enabled: false,
          clickThrough: true,
          size: 160,
          position: { x: 5, y: 9, space: "desktop" },
        },
      },
    }
    const result = await toggleDesktopPetWindow()
    expect(result).toBe(true)
    // The saved position's space travels with it, so Rust knows it is
    // already in desktop units.
    expect(openPetWindow).toHaveBeenCalledWith(
      expect.objectContaining({ x: 5, y: 9, positionSpace: "desktop", clickThrough: true })
    )
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({
        petSettings: expect.objectContaining({
          desktopPet: expect.objectContaining({ enabled: true }),
        }),
      })
    )
  })

  it("falls back to DEFAULT_PET_SETTINGS/DEFAULT_PET_DESKTOP_OVERLAY when unset", async () => {
    settingsValue = {}
    isPetWindowOpen.mockResolvedValue(false)
    await toggleDesktopPetWindow()
    expect(openPetWindow).toHaveBeenCalledWith(expect.objectContaining({ clickThrough: true }))
  })

  it("keeps an explicitly saved click-through opt-out when opening", async () => {
    settingsValue = {
      petSettings: {
        enabled: true,
        desktopPet: { enabled: false, clickThrough: false, size: 128, position: null },
      },
    }
    isPetWindowOpen.mockResolvedValue(false)
    await toggleDesktopPetWindow()
    expect(openPetWindow).toHaveBeenCalledWith(expect.objectContaining({ clickThrough: false }))
  })

  it("closing hides the window but never switches the pet off", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    await toggleDesktopPetWindow()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0].petSettings.enabled).toBe(true)
  })
})

describe("openDesktopPetWindow (summon ⇒ enable, ADR-0058 D9)", () => {
  // `save` mirrors the real store: the next `getState()` sees what was saved.
  beforeEach(() => {
    save.mockImplementation(async (patch: { petSettings: unknown }) => {
      settingsValue = { ...(settingsValue as object), petSettings: patch.petSettings }
    })
  })

  it("switches a disabled pet on BEFORE opening, holding its window intent closed", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    settingsValue = {
      petSettings: { enabled: false, desktopPet: { enabled: false, clickThrough: false } },
    }
    const result = await openDesktopPetWindow()
    expect(result).toBe(true)
    expect(save).toHaveBeenCalledTimes(2)
    // Phase 1: only the master switch, so PetMount's cold-start reconcile
    // cannot race this call into a second open.
    expect(save.mock.calls[0][0].petSettings).toMatchObject({
      enabled: true,
      desktopPet: { enabled: false },
    })
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(openPetWindow.mock.invocationCallOrder[0])
    // Phase 2: both flags, after the window exists.
    expect(save.mock.calls[1][0].petSettings).toMatchObject({
      enabled: true,
      desktopPet: { enabled: true },
    })
    expect(openPetWindow.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[1])
  })

  it.each([true, false])(
    "does not let default visibility race a summon when window opening returns %s",
    async (opened) => {
      settingsValue = { petSettings: { enabled: false } }
      isPetWindowOpen.mockResolvedValue(false)
      openPetWindow.mockImplementation(async () => {
        expect(settingsValue).toMatchObject({
          petSettings: { enabled: true, desktopPet: { enabled: false } },
        })
        return opened
      })
      expect(await openDesktopPetWindow()).toBe(opened)
      expect(settingsValue).toMatchObject({
        petSettings: { enabled: true, desktopPet: { enabled: opened } },
      })
    }
  )

  it("saves once when the pet is already on", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    await openDesktopPetWindow()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0].petSettings).toMatchObject({
      enabled: true,
      desktopPet: { enabled: true },
    })
  })

  it("switches the pet on without re-opening a window that is already there", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    settingsValue = { petSettings: { enabled: false } }
    expect(await openDesktopPetWindow()).toBe(true)
    expect(openPetWindow).not.toHaveBeenCalled()
    // Enabling the controller must not transiently hide an existing window:
    // PetMount follows the persisted visibility intent.
    expect(save.mock.calls[0][0].petSettings.desktopPet.enabled).toBe(true)
    expect((settingsValue as { petSettings: { enabled: boolean } }).petSettings.enabled).toBe(true)
  })

  it("does not persist desktopPet.enabled for a window that failed to open", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    openPetWindow.mockResolvedValue(false)
    settingsValue = { petSettings: { enabled: false, desktopPet: { enabled: false } } }
    expect(await openDesktopPetWindow()).toBe(false)
    const saved = (settingsValue as { petSettings: { desktopPet: { enabled: boolean } } })
      .petSettings
    expect(saved.desktopPet.enabled).toBe(false)
  })

  it("persists from the store's latest state, not the snapshot it started with", async () => {
    // The native `pet://state-changed` echo lands between the two phases and
    // saves its own patch; phase 2 must build on it rather than clobber it.
    isPetWindowOpen.mockResolvedValue(false)
    settingsValue = { petSettings: { enabled: true, mutedBubbles: false } }
    openPetWindow.mockImplementation(async () => {
      settingsValue = { petSettings: { enabled: true, mutedBubbles: true } }
      return true
    })
    await openDesktopPetWindow()
    expect(save.mock.calls.at(-1)![0].petSettings).toMatchObject({
      mutedBubbles: true,
      desktopPet: { enabled: true },
    })
  })

  it("is a no-op off Tauri", async () => {
    jest.mocked(isTauri).mockReturnValue(false)
    expect(await openDesktopPetWindow()).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })
})

describe("registerPetCommands", () => {
  it("registers all fifteen pet commands under the Pet category", () => {
    registerPetCommands()
    const ids = registerCommand.mock.calls.map(([reg]) => reg.id)
    expect(ids).toEqual([
      "pet.toggle-window",
      "pet.open-popup",
      "pet.toggle-click-through",
      "pet.toggle-focus",
      "pet.reset-position",
      "pet.move-up",
      "pet.move-down",
      "pet.move-left",
      "pet.move-right",
      "pet.feed",
      "pet.play",
      "pet.pet",
      "pet.sleep",
      "pet.clean",
      "pet.treat",
    ])
    for (const [reg] of registerCommand.mock.calls) {
      expect(reg.pluginId).toBeNull()
      expect(reg.category).toBe("Pet")
    }
  })

  it("interaction command handlers emit the matching interaction event", () => {
    registerPetCommands()
    const byId = Object.fromEntries(
      registerCommand.mock.calls.map(([reg]) => [reg.id, reg.handler])
    ) as Record<string, () => void>

    byId["pet.feed"]()
    expect(emitPetEvent).toHaveBeenCalledWith({ source: "user", kind: "fed" })
    byId["pet.play"]()
    expect(emitPetEvent).toHaveBeenCalledWith({ source: "user", kind: "played" })
    byId["pet.pet"]()
    expect(emitPetEvent).toHaveBeenCalledWith({ source: "user", kind: "petted" })
    byId["pet.sleep"]()
    expect(emitPetEvent).toHaveBeenCalledWith({ source: "user", kind: "slept" })
    byId["pet.clean"]()
    expect(emitPetEvent).toHaveBeenCalledWith({ source: "user", kind: "cleaned" })
    byId["pet.treat"]()
    expect(emitPetEvent).toHaveBeenCalledWith({ source: "user", kind: "treated" })
  })

  it("refuses the interaction when the pet is switched off", async () => {
    // The regression pin: a chord bound to pet.feed used to reach the bus with
    // no checks at all, so a hotkey could nurture a pet the user had disabled.
    settingsValue = { petSettings: { enabled: false } }
    registerPetCommands()
    const feed = registerCommand.mock.calls.find((c) => c[0].id === "pet.feed")![0]
    await feed.handler()
    expect(emitPetEvent).not.toHaveBeenCalled()
  })

  it("pet.toggle-window handler delegates to toggleDesktopPetWindow", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    registerPetCommands()
    const toggleHandler = registerCommand.mock.calls.find(
      ([reg]) => reg.id === "pet.toggle-window"
    )![0].handler
    await toggleHandler()
    expect(openPetWindow).toHaveBeenCalledTimes(1)
  })

  it("forwards localized titles to both registrations", () => {
    registerPetCommands({ windowTitle: "切换桌宠", titles: { "pet.feed": "喂宠物" } })
    const byId = Object.fromEntries(registerCommand.mock.calls.map(([reg]) => [reg.id, reg.title]))
    expect(byId["pet.toggle-window"]).toBe("切换桌宠")
    expect(byId["pet.feed"]).toBe("喂宠物")
  })

  it("returns a dispose function that unregisters all fifteen commands", () => {
    const disposeFns = Array.from({ length: 15 }, () => jest.fn())
    let call = 0
    registerCommand.mockImplementation(() => disposeFns[call++])
    const disposeAll = registerPetCommands()
    disposeAll()
    for (const fn of disposeFns) expect(fn).toHaveBeenCalledTimes(1)
  })
})

describe("keyboard desktop pet window actions (F11)", () => {
  it("openDesktopPetPopup opens the popup anchored to the live pet overlay", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    expect(await openDesktopPetPopup()).toBe(true)
    expect(openPetPopup).toHaveBeenCalledWith(
      expect.objectContaining({
        anchor: expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }),
      })
    )
  })

  it("toggleDesktopPetClickThrough flips persisted click-through and updates open window", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    settingsValue = {
      petSettings: {
        enabled: true,
        desktopPet: { enabled: true, clickThrough: true, size: 128, position: null },
      },
    }
    expect(await toggleDesktopPetClickThrough()).toBe(false)
    expect(setPetClickThrough).toHaveBeenCalledWith(false)
    expect(save).toHaveBeenCalledWith({
      petSettings: expect.objectContaining({
        desktopPet: expect.objectContaining({ clickThrough: false }),
      }),
    })
  })

  it("resetDesktopPetPosition clears saved coordinates and moves an open overlay back to ground", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    settingsValue = {
      petSettings: {
        enabled: true,
        desktopPet: {
          enabled: true,
          clickThrough: false,
          size: 128,
          position: { x: 10, y: 20, space: "desktop" },
        },
      },
    }
    expect(await resetDesktopPetPosition()).toBe(true)
    expect(save).toHaveBeenCalledWith({
      petSettings: expect.objectContaining({
        desktopPet: expect.objectContaining({ position: null }),
      }),
    })
    expect(setPetWindowPosition).toHaveBeenCalledWith(1440 - (128 + 96), 900 - (128 + 160))
    expect(broadcastPetReposition).toHaveBeenCalledWith(1440 - (128 + 96), 900 - (128 + 160))
  })

  it("moveDesktopPetBy nudges, clamps to work area, persists, and syncs overlay locomotion (F56)", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    getPetWindowPosition.mockResolvedValue({ x: 100, y: 200 })
    getPetWorkArea.mockResolvedValue({ x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1 })
    expect(await moveDesktopPetBy(PET_KEYBOARD_MOVE_STEP_CSS, -PET_KEYBOARD_MOVE_STEP_CSS)).toBe(
      true
    )
    expect(setPetWindowPosition).toHaveBeenCalledWith(
      100 + PET_KEYBOARD_MOVE_STEP_CSS,
      200 - PET_KEYBOARD_MOVE_STEP_CSS
    )
    expect(broadcastPetReposition).toHaveBeenCalledWith(
      100 + PET_KEYBOARD_MOVE_STEP_CSS,
      200 - PET_KEYBOARD_MOVE_STEP_CSS
    )
    expect(save).toHaveBeenCalledWith({
      petSettings: expect.objectContaining({
        desktopPet: expect.objectContaining({
          position: {
            x: 100 + PET_KEYBOARD_MOVE_STEP_CSS,
            y: 200 - PET_KEYBOARD_MOVE_STEP_CSS,
            space: "desktop",
          },
        }),
      }),
    })

    // Clamps to the top-left boundary instead of pushing the pet off-screen.
    getPetWindowPosition.mockResolvedValue({ x: 5, y: 10 })
    expect(await moveDesktopPetBy(-100, -100)).toBe(true)
    expect(setPetWindowPosition).toHaveBeenLastCalledWith(0, 0)
  })

  it("moveDesktopPetBy is a no-op when the pet window is closed (F56)", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    expect(await moveDesktopPetBy(32, 0)).toBe(false)
    expect(setPetWindowPosition).not.toHaveBeenCalled()
    expect(broadcastPetReposition).not.toHaveBeenCalled()
  })

  it("registerPetWindowActionCommands registers all action ids in canonical order", () => {
    registerPetWindowActionCommands()
    expect(registerCommand.mock.calls.map(([reg]) => reg.id)).toEqual([
      ...PET_WINDOW_ACTION_COMMAND_IDS,
    ])
  })
})

describe("toggleDesktopPetFocus", () => {
  beforeEach(() => togglePetFocus.mockReset())

  it("reports whether the pet is focusing after the toggle (ADR-0058 D18)", async () => {
    togglePetFocus.mockResolvedValueOnce({ ok: true, focusUntil: 123 })
    expect(await toggleDesktopPetFocus()).toBe(true)
    togglePetFocus.mockResolvedValueOnce({ ok: true, focusUntil: null })
    expect(await toggleDesktopPetFocus()).toBe(false)
    togglePetFocus.mockResolvedValueOnce({ ok: false, reason: "no-profile" })
    expect(await toggleDesktopPetFocus()).toBe(false)
  })

  it("leaves a switched-off pet alone", async () => {
    settingsValue = { petSettings: { enabled: false } }
    expect(await toggleDesktopPetFocus()).toBe(false)
    expect(togglePetFocus).not.toHaveBeenCalled()
  })

  it("is the pet.toggle-focus handler", async () => {
    togglePetFocus.mockResolvedValue({ ok: true, focusUntil: 1 })
    registerPetWindowActionCommands()
    const reg = registerCommand.mock.calls.find(([r]) => r.id === "pet.toggle-focus")?.[0]
    expect(reg.title).toBe("Toggle pet focus")
    await expect(reg.handler()).resolves.toBe(true)
  })
})

describe("registerPetWindowCommand", () => {
  it("registers only pet.toggle-window and disposes it", () => {
    const dispose = jest.fn()
    registerCommand.mockImplementation(() => dispose)
    const disposeWindow = registerPetWindowCommand()
    const ids = registerCommand.mock.calls.map(([reg]) => reg.id)
    expect(ids).toEqual(["pet.toggle-window"])
    disposeWindow()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it("takes a localized title, falling back to English without one", () => {
    registerPetWindowCommand({ title: "切换桌宠" })
    registerPetWindowCommand()
    expect(registerCommand.mock.calls.map(([reg]) => reg.title)).toEqual([
      "切换桌宠",
      "Toggle desktop pet",
    ])
    expect(registerCommand.mock.calls[0][0].id).toBe(PET_WINDOW_COMMAND_ID)
  })

  it("delegates to toggleDesktopPetWindow", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    registerPetWindowCommand()
    const handler = registerCommand.mock.calls[0][0].handler as () => Promise<unknown>
    await handler()
    expect(openPetWindow).toHaveBeenCalledTimes(1)
  })
})

describe("registerPetInteractionCommands", () => {
  it("registers all six interaction commands, without the window toggle", () => {
    registerPetInteractionCommands()
    const ids = registerCommand.mock.calls.map(([reg]) => reg.id)
    expect(ids).toEqual(["pet.feed", "pet.play", "pet.pet", "pet.sleep", "pet.clean", "pet.treat"])
    // The exported id list is what the shortcut sheet offers; it must be the
    // exact set that is registered, in the same order.
    expect(ids).toEqual([...PET_INTERACTION_COMMAND_IDS])
  })

  it("uses the localized titles it is given and English for the rest", () => {
    registerPetInteractionCommands({ titles: { "pet.feed": "喂宠物" } })
    const byId = Object.fromEntries(registerCommand.mock.calls.map(([reg]) => [reg.id, reg.title]))
    expect(byId["pet.feed"]).toBe("喂宠物")
    expect(byId["pet.play"]).toBe("Play with the pet")
  })

  it("reports a refusal, so a chord pressed while the pet is off gets an answer", async () => {
    settingsValue = { petSettings: { enabled: false } }
    const onRefused = jest.fn()
    registerPetInteractionCommands({ onRefused })
    const feed = registerCommand.mock.calls.find(([reg]) => reg.id === "pet.feed")![0]
    const result = await feed.handler()
    expect(result).toEqual({ ok: false, refusal: { code: "unavailable", reason: "disabled" } })
    expect(onRefused).toHaveBeenCalledWith("fed", { code: "unavailable", reason: "disabled" })
    expect(emitPetEvent).not.toHaveBeenCalled()
  })

  it("stays quiet on success", async () => {
    const onRefused = jest.fn()
    registerPetInteractionCommands({ onRefused })
    const play = registerCommand.mock.calls.find(([reg]) => reg.id === "pet.play")![0]
    const result = await play.handler()
    expect(result).toMatchObject({ ok: true })
    expect(onRefused).not.toHaveBeenCalled()
    expect(emitPetEvent).toHaveBeenCalledWith({ source: "user", kind: "played" })
  })

  it("returns a dispose function that unregisters the six commands", () => {
    const disposeFns = Array.from({ length: 6 }, () => jest.fn())
    let call = 0
    registerCommand.mockImplementation(() => disposeFns[call++])
    registerPetInteractionCommands()()
    for (const fn of disposeFns) expect(fn).toHaveBeenCalledTimes(1)
  })
})
