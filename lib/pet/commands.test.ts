const registerCommand = jest.fn()
jest.mock("@/lib/plugin/commands/registry", () => ({
  registerCommand: (reg: unknown) => registerCommand(reg),
}))

const closePetWindow = jest.fn()
const isPetWindowOpen = jest.fn()
const openPetWindow = jest.fn()
const getPetWindowPosition = jest.fn()
const getPetWorkArea = jest.fn()
const setPetClickThrough = jest.fn()
const setPetWindowPosition = jest.fn()
const resetPetWindowPosition = jest.fn()
jest.mock("@/lib/tauri/pet-window", () => ({
  closePetWindow: () => closePetWindow(),
  isPetWindowOpen: () => isPetWindowOpen(),
  queryPetWindowOpen: () => isPetWindowOpen(),
  openPetWindow: (opts: unknown) => openPetWindow(opts),
  getPetWindowPosition: () => getPetWindowPosition(),
  getPetWorkArea: () => getPetWorkArea(),
  setPetClickThrough: (ignore: boolean) => setPetClickThrough(ignore),
  setPetWindowPosition: (...args: unknown[]) => setPetWindowPosition(...args),
  resetPetWindowPosition: (size: unknown) => resetPetWindowPosition(size),
}))

jest.mock("@/lib/platform/detect", () => ({ isTauri: jest.fn(() => true) }))
const windowRole = jest.fn(() => "main")
jest.mock("@/lib/platform/window-role", () => ({ getWindowRole: () => windowRole() }))

const requestPetConversation = jest.fn(() => true)
jest.mock("@/lib/pet/open-conversation", () => ({
  requestPetConversation: () => requestPetConversation(),
}))
jest.mock("@/lib/platform/os", () => ({ isMacOs: () => true }))

const save = jest.fn()
let settingsValue: unknown = {}
jest.mock("@/lib/pet/settings", () => ({
  petSettingsView: { get: () => settingsValue, update: (patch: unknown) => save(patch) },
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
    const next = await updater(latest)
    if (next === latest) return latest
    await save({ petSettings: next })
    return next
  },
  savePetRestingPosition: async (sample: { x: number; y: number; positionGeneration: number }) => {
    const { x, y, positionGeneration } = sample
    expect(positionGeneration).toBe(7)
    await save({ petSettings: { desktopPet: { position: { x, y, space: "desktop" } } } })
    return true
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

const togglePetDnd = jest.fn()
jest.mock("@/lib/pet/set-dnd", () => ({
  togglePetDnd: () => togglePetDnd(),
}))

const togglePetCardWindow = jest.fn<Promise<boolean>, [unknown]>().mockResolvedValue(true)
jest.mock("@/lib/pet/card/window", () => ({
  togglePetCardWindow: (options: unknown) => togglePetCardWindow(options),
}))

import { isTauri } from "@/lib/platform/detect"
import {
  hideDesktopPetWindow,
  moveDesktopPetBy,
  openDesktopPetWindow,
  PET_CONVERSATION_COMMAND_ID,
  PET_CARD_COMMAND_ID,
  PET_KEYBOARD_MOVE_STEP_CSS,
  PET_WINDOW_ACTION_COMMAND_IDS,
  PET_WINDOW_COMMAND_ID,
  registerPetCardCommand,
  registerPetCommands,
  registerPetConversationCommand,
  registerPetWindowActionCommands,
  registerPetWindowCommand,
  resetDesktopPetPosition,
  toggleDesktopPetClickThrough,
  toggleDesktopPetDnd,
  toggleDesktopPetWindow,
} from "./commands"

beforeEach(() => {
  requestPetConversation.mockClear()
  registerCommand.mockReset()
  registerCommand.mockImplementation(() => jest.fn())
  updateDesktopPetSettingsSpy.mockClear()
  closePetWindow.mockReset()
  isPetWindowOpen.mockReset()
  openPetWindow.mockReset().mockResolvedValue(true)
  getPetWindowPosition.mockReset().mockResolvedValue({ x: 100, y: 200, positionGeneration: 7 })
  getPetWorkArea
    .mockReset()
    .mockResolvedValue({ x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1 })
  setPetClickThrough.mockReset().mockResolvedValue(true)
  setPetWindowPosition.mockReset().mockResolvedValue(true)
  resetPetWindowPosition.mockReset().mockResolvedValue(true)
  togglePetDnd.mockReset()
  jest.mocked(isTauri).mockReturnValue(true)
  save.mockReset().mockResolvedValue(undefined)
  settingsValue = { petSettings: { enabled: true } }
})

describe("registerPetCommands", () => {
  it("registers the window toggle, the card, the conversation and the seven window actions under the Pet category", () => {
    registerPetCommands()
    const ids = registerCommand.mock.calls.map(([reg]) => reg.id)
    expect(ids).toEqual([
      "pet.toggle-window",
      "pet.toggle-card",
      "pet.open-conversation",
      "pet.toggle-click-through",
      "pet.toggle-dnd",
      "pet.reset-position",
      "pet.move-up",
      "pet.move-down",
      "pet.move-left",
      "pet.move-right",
    ])
    expect(ids).toEqual([
      PET_WINDOW_COMMAND_ID,
      PET_CARD_COMMAND_ID,
      PET_CONVERSATION_COMMAND_ID,
      ...PET_WINDOW_ACTION_COMMAND_IDS,
    ])
    for (const [reg] of registerCommand.mock.calls) {
      expect(reg.pluginId).toBeNull()
      expect(reg.category).toBe("Pet")
    }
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

  it("pet.toggle-card toggles the card with its composer focused", async () => {
    registerPetCommands()
    const handler = registerCommand.mock.calls.find(([reg]) => reg.id === "pet.toggle-card")![0]
      .handler
    await expect(handler()).resolves.toBe(true)
    expect(togglePetCardWindow).toHaveBeenCalledWith({ focus: true })
  })

  it("pet.open-conversation asks the main window to open the pet conversation", () => {
    registerPetCommands()
    const handler = registerCommand.mock.calls.find(
      ([reg]) => reg.id === "pet.open-conversation"
    )![0].handler
    expect(handler()).toBe(true)
    expect(requestPetConversation).toHaveBeenCalledTimes(1)
  })

  it("forwards localized titles to every registration", () => {
    registerPetCommands({
      windowTitle: "切换桌宠",
      cardTitle: "打开或收起桌宠卡片",
      conversationTitle: "与桌宠对话",
      windowActionTitles: { "pet.toggle-dnd": "切换桌宠勿扰" },
    })
    const byId = Object.fromEntries(registerCommand.mock.calls.map(([reg]) => [reg.id, reg.title]))
    expect(byId["pet.toggle-window"]).toBe("切换桌宠")
    expect(byId["pet.toggle-card"]).toBe("打开或收起桌宠卡片")
    expect(byId["pet.open-conversation"]).toBe("与桌宠对话")
    expect(byId["pet.toggle-dnd"]).toBe("切换桌宠勿扰")
    // An action without a localized title keeps its English fallback.
    expect(byId["pet.reset-position"]).toBe("Reset desktop pet position")
  })

  it("returns a dispose function that unregisters all ten commands", () => {
    const disposeFns = Array.from({ length: 10 }, () => jest.fn())
    let call = 0
    registerCommand.mockImplementation(() => disposeFns[call++])
    const disposeAll = registerPetCommands()
    disposeAll()
    for (const fn of disposeFns) expect(fn).toHaveBeenCalledTimes(1)
  })

  it("registerPetWindowCommand falls back to the English title", () => {
    registerPetWindowCommand()
    expect(registerCommand.mock.calls[0][0].title).toBe("Toggle desktop pet")
  })

  it("registerPetCardCommand falls back to the English title", () => {
    registerPetCardCommand()
    expect(registerCommand.mock.calls[0][0].title).toBe("Open or collapse the pet card")
  })

  it("registerPetConversationCommand falls back to the English title", () => {
    registerPetConversationCommand()
    expect(registerCommand.mock.calls[0][0].title).toBe("Talk to the pet")
  })
})

describe("hideDesktopPetWindow", () => {
  it("persists via updateDesktopPetSettings before closing so the figure window can call it (F52)", async () => {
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
    // Click-through is off by default (ADR-0273 §4): right-click must reach the figure.
    expect(openPetWindow).toHaveBeenCalledWith(expect.objectContaining({ clickThrough: false }))
  })

  it("keeps an explicitly saved click-through opt-in when opening", async () => {
    settingsValue = {
      petSettings: {
        enabled: true,
        desktopPet: { enabled: false, clickThrough: true, size: 128, position: null },
      },
    }
    isPetWindowOpen.mockResolvedValue(false)
    await toggleDesktopPetWindow()
    expect(openPetWindow).toHaveBeenCalledWith(expect.objectContaining({ clickThrough: true }))
  })

  it("closing hides the window but never switches the pet off", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    await toggleDesktopPetWindow()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0][0].petSettings.enabled).toBe(true)
  })
})

describe("openDesktopPetWindow (summon ⇒ enable, ADR-0058 D9)", () => {
  it("keeps full-screen visibility and the default placement on successive summons", async () => {
    settingsValue = {
      petSettings: {
        enabled: true,
        desktopPet: { enabled: false, clickThrough: false, showOverFullscreen: true, size: 128 },
      },
    }
    isPetWindowOpen.mockResolvedValue(false)
    for (let cycle = 0; cycle < 2; cycle++) {
      await openDesktopPetWindow()
      expect(openPetWindow).toHaveBeenLastCalledWith({
        x: undefined,
        y: undefined,
        positionSpace: undefined,
        width: 224,
        height: 288,
        clickThrough: false,
        showOverFullscreen: true,
      })
      await hideDesktopPetWindow()
    }
  })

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
    settingsValue = { petSettings: { enabled: true, motion: "auto" } }
    openPetWindow.mockImplementation(async () => {
      settingsValue = { petSettings: { enabled: true, motion: "reduced" } }
      return true
    })
    await openDesktopPetWindow()
    expect(save.mock.calls.at(-1)![0].petSettings).toMatchObject({
      motion: "reduced",
      desktopPet: { enabled: true },
    })
  })

  it("is a no-op off Tauri", async () => {
    jest.mocked(isTauri).mockReturnValue(false)
    expect(await openDesktopPetWindow()).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })
})

describe("keyboard desktop pet window actions (F11)", () => {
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

  it("toggleDesktopPetClickThrough leaves a closed window alone", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    expect(await toggleDesktopPetClickThrough()).toBe(true)
    expect(setPetClickThrough).not.toHaveBeenCalled()
  })

  it("resetDesktopPetPosition clears saved coordinates and moves an open figure back to ground", async () => {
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
    expect(resetPetWindowPosition).toHaveBeenCalledWith({ width: 224, height: 288 })
  })

  it("preserves the saved position if an open window rejects the reset", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    resetPetWindowPosition.mockResolvedValue(false)
    expect(await resetDesktopPetPosition()).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })

  it("leaves the saved position intact when the native visibility probe fails", async () => {
    isPetWindowOpen.mockResolvedValue(null)
    settingsValue = {
      petSettings: { enabled: true, desktopPet: { enabled: true, position: { x: 12, y: 42 } } },
    }
    expect(await resetDesktopPetPosition()).toBe(false)
    expect(resetPetWindowPosition).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it("uses the same default size for home and summon on a legacy desktop record", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    settingsValue = {
      petSettings: { enabled: true, desktopPet: { enabled: true, clickThrough: false } },
    }
    expect(await resetDesktopPetPosition()).toBe(true)
    expect(resetPetWindowPosition).toHaveBeenCalledWith({ width: 352, height: 416 })
  })

  it("clears a hidden custom position without revealing or moving its window", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    settingsValue = {
      petSettings: { enabled: true, desktopPet: { enabled: false, position: { x: 12, y: 42 } } },
    }
    expect(await resetDesktopPetPosition()).toBe(true)
    expect(resetPetWindowPosition).not.toHaveBeenCalled()
    expect(save.mock.calls[0][0].petSettings.desktopPet).toMatchObject({
      enabled: false,
      position: null,
    })
  })

  it.each([-32, 0])("keeps legal headroom with a horizontal movement of %d", async (dx) => {
    isPetWindowOpen.mockResolvedValue(true)
    getPetWindowPosition.mockResolvedValue({ x: 100, y: -130, positionGeneration: 7 })
    getPetWorkArea.mockResolvedValue({ x: 0, y: 25, width: 1440, height: 900, scaleFactor: 1 })
    expect(await moveDesktopPetBy(dx, 0)).toBe(true)
    expect(setPetWindowPosition).toHaveBeenCalledWith(100 + dx, -130, 7)
  })

  it("reclamps in the overlay using only the figure's own window commands", async () => {
    windowRole.mockReturnValueOnce("overlay")
    getPetWindowPosition.mockResolvedValue({ x: 100, y: -130, positionGeneration: 7 })
    isPetWindowOpen.mockResolvedValue(false)
    expect(await moveDesktopPetBy(0, 0)).toBe(true)
    expect(isPetWindowOpen).not.toHaveBeenCalled()
    expect(setPetWindowPosition).toHaveBeenCalledWith(100, -130, 7)
  })

  it.each([
    [384, 0, 960, 356],
    [128, 16, 1216, 612],
  ])("clamps the projected %d px figure even with no local settings", async (size, dx, x, y) => {
    windowRole.mockReturnValueOnce("overlay")
    settingsValue = {}
    getPetWindowPosition.mockResolvedValue({ x: 1210, y: 800, positionGeneration: 7 })
    getPetWorkArea.mockResolvedValue({ x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1 })
    expect(await moveDesktopPetBy(dx, 0, size)).toBe(true)
    expect(setPetWindowPosition).toHaveBeenCalledWith(x, y, 7)
  })

  it("moveDesktopPetBy nudges, clamps to the work area and persists (F56)", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    getPetWindowPosition.mockResolvedValue({ x: 100, y: 200, positionGeneration: 7 })
    getPetWorkArea.mockResolvedValue({ x: 0, y: 0, width: 1440, height: 900, scaleFactor: 1 })
    expect(await moveDesktopPetBy(PET_KEYBOARD_MOVE_STEP_CSS, -PET_KEYBOARD_MOVE_STEP_CSS)).toBe(
      true
    )
    expect(setPetWindowPosition).toHaveBeenCalledWith(
      100 + PET_KEYBOARD_MOVE_STEP_CSS,
      200 - PET_KEYBOARD_MOVE_STEP_CSS,
      7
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
    getPetWindowPosition.mockResolvedValue({ x: 5, y: 10, positionGeneration: 7 })
    expect(await moveDesktopPetBy(-100, -200)).toBe(true)
    expect(setPetWindowPosition).toHaveBeenLastCalledWith(0, -160, 7)
  })

  it("moveDesktopPetBy is a no-op when the pet window is closed (F56)", async () => {
    isPetWindowOpen.mockResolvedValue(false)
    expect(await moveDesktopPetBy(32, 0)).toBe(false)
    expect(setPetWindowPosition).not.toHaveBeenCalled()
  })

  it.each([7, 8, null])(
    "keeps the original position generation when the work area returns %s",
    async (areaGeneration) => {
      isPetWindowOpen.mockResolvedValue(true)
      getPetWorkArea.mockResolvedValue(
        areaGeneration === null
          ? null
          : {
              x: 0,
              y: 0,
              width: 1440,
              height: 900,
              scaleFactor: 1,
              positionGeneration: areaGeneration,
            }
      )
      setPetWindowPosition.mockImplementation(async (_x, _y, generation) => generation === 8)
      expect(await moveDesktopPetBy(16, 0)).toBe(false)
      expect(setPetWindowPosition).toHaveBeenCalledWith(116, 200, 7)
      expect(save).not.toHaveBeenCalled()
    }
  )
  it("uses the new monitor when reset completes during the origin read", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    let display = 1800
    getPetWindowPosition.mockImplementationOnce(async () => {
      await Promise.resolve()
      display = 0
      return { x: 1520, y: 586, positionGeneration: 7 }
    })
    getPetWorkArea.mockImplementationOnce(async () => ({
      x: display,
      y: 0,
      width: 1800,
      height: 1200,
      scaleFactor: 1,
    }))
    settingsValue = { petSettings: { desktopPet: { size: 128 } } }
    expect(await moveDesktopPetBy(16, 0)).toBe(true)
    expect(setPetWindowPosition).toHaveBeenCalledWith(1536, 586, 7)
  })
  it("does not announce a step or save when an arrow key points past the edge", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    getPetWindowPosition.mockResolvedValue({ x: 0, y: 100, positionGeneration: 7 })
    getPetWorkArea.mockResolvedValue({
      x: 0,
      y: 0,
      width: 1440,
      height: 900,
      scaleFactor: 1,
      positionGeneration: 7,
    })
    expect(await moveDesktopPetBy(-16, 0)).toBe(false)
    expect(setPetWindowPosition).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })
  it("moveDesktopPetBy does not persist a move the window refused", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    setPetWindowPosition.mockResolvedValue(false)
    expect(await moveDesktopPetBy(32, 0)).toBe(false)
    expect(save).not.toHaveBeenCalled()
  })

  it("the move commands nudge by one step in their direction", async () => {
    isPetWindowOpen.mockResolvedValue(true)
    registerPetWindowActionCommands()
    const byId = Object.fromEntries(
      registerCommand.mock.calls.map(([reg]) => [reg.id, reg.handler])
    ) as Record<string, () => Promise<boolean>>
    await byId["pet.move-right"]()
    expect(setPetWindowPosition).toHaveBeenLastCalledWith(100 + PET_KEYBOARD_MOVE_STEP_CSS, 200, 7)
    await byId["pet.move-down"]()
    expect(setPetWindowPosition).toHaveBeenLastCalledWith(100, 200 + PET_KEYBOARD_MOVE_STEP_CSS, 7)
  })

  it("registerPetWindowActionCommands registers all action ids in canonical order", () => {
    registerPetWindowActionCommands()
    expect(registerCommand.mock.calls.map(([reg]) => reg.id)).toEqual([
      ...PET_WINDOW_ACTION_COMMAND_IDS,
    ])
  })
})

describe("toggleDesktopPetDnd", () => {
  it("reports whether do not disturb covers now after the toggle (ADR-0273 §9)", async () => {
    togglePetDnd.mockResolvedValueOnce({ ok: true, dndUntil: 123 })
    expect(await toggleDesktopPetDnd()).toBe(true)
    togglePetDnd.mockResolvedValueOnce({ ok: true, dndUntil: null })
    expect(await toggleDesktopPetDnd()).toBe(false)
    togglePetDnd.mockResolvedValueOnce({ ok: false, reason: "invalid-duration" })
    expect(await toggleDesktopPetDnd()).toBe(false)
  })

  it("is the pet.toggle-dnd handler", async () => {
    togglePetDnd.mockResolvedValue({ ok: true, dndUntil: 1 })
    registerPetWindowActionCommands()
    const reg = registerCommand.mock.calls.find(([r]) => r.id === "pet.toggle-dnd")?.[0]
    expect(reg.title).toBe("Toggle pet do not disturb")
    await expect(reg.handler()).resolves.toBe(true)
  })
})
