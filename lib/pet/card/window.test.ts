let mockIsTauri = true
jest.mock("@/lib/platform/detect", () => ({ isTauri: () => mockIsTauri }))
jest.mock("@/lib/pet/settings", () => ({ petSettingsView: { get: () => null } }))
jest.mock("@/lib/pet/settings-sync", () => ({ updatePetSettings: jest.fn() }))
jest.mock("@/lib/shortcuts/registry", () => ({ useShortcutStore: { getState: jest.fn() } }))
jest.mock("@/lib/tauri/pet-card-window", () => ({
  hidePetCard: jest.fn(),
  isPetCardOpen: jest.fn(),
  onPetCardMoved: jest.fn(),
  onPetCardPinned: jest.fn(),
  openPetCard: jest.fn(),
}))

import {
  DEFAULT_PET_CARD,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"
import type { PetCardPosition } from "@/lib/tauri/pet-card-window"
import {
  openPetCardWindow,
  patchPetCardSettings,
  petCardSettingsOf,
  petCardShortcutOfferPending,
  PET_CARD_POSITION_SETTLE_MS,
  startPetCardWindowSync,
  takePetCardMessageTarget,
  togglePetCardWindow,
  type PetCardWindowDeps,
  type PetCardWindowSyncDeps,
} from "./window"

/** A persisted record and the writer contract `updatePetSettings` keeps. */
function store(initial: PetSettings) {
  let current = initial
  const writes: PetSettings[] = []
  return {
    get: () => current,
    writes,
    update: jest.fn(async (updater: (latest: PetSettings) => PetSettings) => {
      const next = updater(current)
      if (next !== current) {
        current = next
        writes.push(next)
      }
      return current
    }),
  }
}

function windowDeps(record: ReturnType<typeof store>, open = false) {
  return {
    settings: record.get,
    update: record.update,
    isOpen: jest.fn(async () => open),
    open: jest.fn(async (): Promise<boolean> => true),
    hide: jest.fn(async () => true),
  } satisfies PetCardWindowDeps
}

beforeEach(() => {
  mockIsTauri = true
})

describe("petCardSettingsOf", () => {
  it("defaults a record without a card", () => {
    expect(petCardSettingsOf(DEFAULT_PET_SETTINGS)).toEqual(DEFAULT_PET_CARD)
    expect(
      petCardSettingsOf({ ...DEFAULT_PET_SETTINGS, card: { ...DEFAULT_PET_CARD, pinned: true } })
        .pinned
    ).toBe(true)
  })
})

describe("patchPetCardSettings", () => {
  it("merges into the latest card record", async () => {
    const record = store({ ...DEFAULT_PET_SETTINGS, card: { ...DEFAULT_PET_CARD, pinned: true } })
    await patchPetCardSettings({ shortcutOffered: true }, record)
    expect(record.get().card).toEqual({ ...DEFAULT_PET_CARD, pinned: true, shortcutOffered: true })
  })

  it("writes nothing for a patch that changes nothing", async () => {
    const record = store({
      ...DEFAULT_PET_SETTINGS,
      card: { ...DEFAULT_PET_CARD, lastPosition: { x: 1, y: 2, space: "desktop" } },
    })
    await patchPetCardSettings({ pinned: false }, record)
    await patchPetCardSettings({ lastPosition: { x: 1, y: 2, space: "desktop" } }, record)
    expect(record.writes).toHaveLength(0)
    await patchPetCardSettings({ lastPosition: { x: 1, y: 3, space: "desktop" } }, record)
    expect(record.writes).toHaveLength(1)
  })
})

describe("petCardShortcutOfferPending", () => {
  const offered = { ...DEFAULT_PET_SETTINGS, card: { ...DEFAULT_PET_CARD, shortcutOffered: true } }

  it("offers until the person answers or binds a chord", () => {
    expect(
      petCardShortcutOfferPending({
        settings: () => DEFAULT_PET_SETTINGS,
        bindings: () => ({ "pet.toggle-window": "Ctrl+Alt+P" }),
      })
    ).toBe(true)
    expect(petCardShortcutOfferPending({ settings: () => offered, bindings: () => ({}) })).toBe(
      false
    )
    expect(
      petCardShortcutOfferPending({
        settings: () => DEFAULT_PET_SETTINGS,
        bindings: () => ({ "pet.toggle-card": "Ctrl+Alt+Space" }),
      })
    ).toBe(false)
  })

  it("makes no offer before the saved chords are back", () => {
    expect(
      petCardShortcutOfferPending({ settings: () => DEFAULT_PET_SETTINGS, bindings: () => null })
    ).toBe(false)
  })
})

describe("openPetCardWindow", () => {
  it("delivers a figure's target once on either a cold or repeated open", async () => {
    const deps = windowDeps(store({ ...DEFAULT_PET_SETTINGS, enabled: true }))
    const target = { conversationId: "c", messageId: "m1" }
    deps.open.mockImplementationOnce(async () => {
      expect(takePetCardMessageTarget("c")).toBe("m1")
      return true
    })
    await openPetCardWindow({ focus: true, target }, deps)
    expect(takePetCardMessageTarget("c")).toBeNull()
    await openPetCardWindow({ target: { ...target, messageId: "m2" } }, deps)
    expect(takePetCardMessageTarget("c")).toBe("m2")
    expect(takePetCardMessageTarget("c")).toBeNull()
  })

  it("never replays a target after a failed open, ordinary reopen or change of conversation", async () => {
    const deps = windowDeps(store(DEFAULT_PET_SETTINGS))
    const target = { conversationId: "c", messageId: "m" }
    deps.open.mockResolvedValueOnce(false)
    await openPetCardWindow({ target }, deps)
    expect(takePetCardMessageTarget("c")).toBeNull()
    await openPetCardWindow({ target }, deps)
    await openPetCardWindow({}, deps)
    expect(takePetCardMessageTarget("c")).toBeNull()
    await openPetCardWindow({ target }, deps)
    expect(takePetCardMessageTarget("other")).toBeNull()
    expect(takePetCardMessageTarget("c")).toBeNull()
  })
  it("opens with the remembered pin and spot", async () => {
    const record = store({
      ...DEFAULT_PET_SETTINGS,
      card: { pinned: true, lastPosition: { x: 5, y: 6, space: "desktop" }, shortcutOffered: true },
    })
    const deps = windowDeps(record)
    await expect(openPetCardWindow({ focus: true }, deps)).resolves.toBe(true)
    expect(deps.open).toHaveBeenCalledWith({
      pinned: true,
      lastPosition: { x: 5, y: 6 },
      focus: true,
    })
    expect(record.writes).toHaveLength(0)
  })

  it("switches a switched-off pet on before it opens", async () => {
    const record = store({ ...DEFAULT_PET_SETTINGS, enabled: false })
    const deps = windowDeps(record)
    await openPetCardWindow({}, deps)
    expect(record.get().enabled).toBe(true)
    expect(deps.open).toHaveBeenCalledWith({ pinned: false, lastPosition: null, focus: false })
  })

  it("does nothing off Tauri", async () => {
    mockIsTauri = false
    const deps = windowDeps(store(DEFAULT_PET_SETTINGS))
    await expect(openPetCardWindow({}, deps)).resolves.toBe(false)
    expect(deps.open).not.toHaveBeenCalled()
  })
})

describe("togglePetCardWindow", () => {
  it("collapses a showing card", async () => {
    const deps = windowDeps(store(DEFAULT_PET_SETTINGS), true)
    await expect(togglePetCardWindow({ focus: true }, deps)).resolves.toBe(false)
    expect(deps.hide).toHaveBeenCalled()
    expect(deps.open).not.toHaveBeenCalled()
  })

  it("opens a collapsed card", async () => {
    const deps = windowDeps(store(DEFAULT_PET_SETTINGS), false)
    await expect(togglePetCardWindow({ focus: true }, deps)).resolves.toBe(true)
    expect(deps.open).toHaveBeenCalledWith(expect.objectContaining({ focus: true }))
  })
})

describe("startPetCardWindowSync", () => {
  function syncDeps(record: ReturnType<typeof store>) {
    let moved: ((position: PetCardPosition) => void) | null = null
    let pinned: ((value: boolean) => void) | null = null
    const timers = new Map<number, () => void>()
    let next = 0
    const deps: PetCardWindowSyncDeps = {
      onMoved: (handler) => {
        moved = handler
        return () => {
          moved = null
        }
      },
      onPinned: (handler) => {
        pinned = handler
        return () => {
          pinned = null
        }
      },
      update: record.update,
      setTimer: (run, ms) => {
        expect(ms).toBe(PET_CARD_POSITION_SETTLE_MS)
        next += 1
        timers.set(next, run)
        return next
      },
      clearTimer: (handle) => {
        timers.delete(handle as number)
      },
    }
    return {
      deps,
      move: (position: PetCardPosition) => moved?.(position),
      pin: (value: boolean) => pinned?.(value),
      fire: () => {
        for (const [id, run] of [...timers]) {
          timers.delete(id)
          run()
        }
      },
      subscribed: () => moved !== null && pinned !== null,
    }
  }

  it("writes the resting spot once the card settles", async () => {
    const record = store(DEFAULT_PET_SETTINGS)
    const sync = syncDeps(record)
    startPetCardWindowSync(sync.deps)
    sync.move({ x: 1, y: 1 })
    sync.move({ x: 2, y: 2 })
    sync.move({ x: 30, y: 40 })
    expect(record.writes).toHaveLength(0)
    sync.fire()
    await Promise.resolve()
    expect(record.writes).toHaveLength(1)
    expect(record.get().card?.lastPosition).toEqual({ x: 30, y: 40, space: "desktop" })
  })

  it("writes the pin at once", async () => {
    const record = store(DEFAULT_PET_SETTINGS)
    const sync = syncDeps(record)
    startPetCardWindowSync(sync.deps)
    sync.pin(true)
    await Promise.resolve()
    expect(record.get().card?.pinned).toBe(true)
  })

  it("writes a spot still waiting when it stops, and unsubscribes", async () => {
    const record = store(DEFAULT_PET_SETTINGS)
    const sync = syncDeps(record)
    const stop = startPetCardWindowSync(sync.deps)
    sync.move({ x: 7, y: 8 })
    stop()
    await Promise.resolve()
    expect(record.get().card?.lastPosition).toEqual({ x: 7, y: 8, space: "desktop" })
    expect(sync.subscribed()).toBe(false)
  })

  it("keeps going when a write fails", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const record = store(DEFAULT_PET_SETTINGS)
    record.update.mockRejectedValueOnce(new Error("locked"))
    const sync = syncDeps(record)
    startPetCardWindowSync(sync.deps)
    sync.pin(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(warn).toHaveBeenCalled()
    sync.pin(true)
    await Promise.resolve()
    expect(record.get().card?.pinned).toBe(true)
    warn.mockRestore()
  })
})
