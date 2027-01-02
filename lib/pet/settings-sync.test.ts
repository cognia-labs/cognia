/**
 * @jest-environment jsdom
 */

jest.mock("@/lib/db/settings", () => ({
  getSettings: jest.fn(),
  saveSettings: jest.fn(),
}))
jest.mock("@/lib/db/schema", () => {
  const db = { name: "test-owner" }
  return { getDb: jest.fn(() => db), captureDatabaseScope: () => ({ assertActive: jest.fn() }) }
})
import { getDb } from "@/lib/db/schema"
import { getSettings, saveSettings } from "@/lib/db/settings"
jest.mock("./settings", () => ({
  petSettingsView: {
    update: jest.fn(),
    applyLocal: jest.fn(),
    subscribe: jest.fn(() => () => {}),
  },
}))
jest.mock("@/lib/platform/window-role", () => ({ getWindowRole: jest.fn(() => "web") }))
import { getWindowRole } from "@/lib/platform/window-role"
jest.mock("@/lib/tauri/pet-window", () => ({ getPetWindowPosition: jest.fn() }))
import { getPetWindowPosition } from "@/lib/tauri/pet-window"
beforeEach(() => jest.mocked(getWindowRole).mockReturnValue("web"))

import {
  PET_SETTINGS_CHANNEL,
  petSettingsRealmIdForTest,
  startPetSettingsFollower,
  followPetPresentation,
  savePetRestingPosition,
  removePetSkinAsset,
  updateDesktopPetSettings,
  updatePetSettings,
  type PetSettingsSyncDeps,
} from "./settings-sync"
import {
  DEFAULT_PET_DESKTOP_OVERLAY,
  DEFAULT_PET_SETTINGS,
  type PetSettings,
} from "@cognia/plugin-contract/types/pet/index"

/** In-memory BroadcastChannel bus: every channel of one name sees the others. */
function createBus() {
  const listeners = new Map<string, Set<(e: MessageEvent) => void>>()
  const posted: unknown[] = []
  let closed = 0
  const open: PetSettingsSyncDeps["openChannel"] = (name) => {
    const mine = new Set<(e: MessageEvent) => void>()
    const all = listeners.get(name) ?? new Set()
    listeners.set(name, all)
    return {
      postMessage: (data: unknown) => {
        posted.push(data)
        for (const l of all) if (!mine.has(l)) l({ data } as MessageEvent)
      },
      close: () => {
        closed += 1
        for (const l of mine) all.delete(l)
      },
      addEventListener: (_type: string, l: EventListenerOrEventListenerObject) => {
        const fn = l as unknown as (e: MessageEvent) => void
        mine.add(fn)
        all.add(fn)
      },
      removeEventListener: (_type: string, l: EventListenerOrEventListenerObject) => {
        const fn = l as unknown as (e: MessageEvent) => void
        mine.delete(fn)
        all.delete(fn)
      },
    }
  }
  return {
    open,
    posted,
    deliver: (name: string, data: unknown) => {
      for (const l of listeners.get(name) ?? []) l({ data } as MessageEvent)
    },
    closedCount: () => closed,
  }
}

function makeStore(initial: PetSettings) {
  let persisted = initial
  return {
    get: () => persisted,
    readPersisted: jest.fn(async () => persisted),
    write: jest.fn(async (next: PetSettings) => {
      persisted = next
    }),
  }
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

it("projects only presentation settings from main for a late secondary window", async () => {
  jest.mocked(getWindowRole).mockReturnValue("main")
  const bus = createBus(),
    store = makeStore({
      ...DEFAULT_PET_SETTINGS,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 256 },
      activeMediaPackId: "mp_whale",
      // Fields outside the presentation projection never reach a secondary window.
      ...({ privateNote: "private phrase", speech: { enabled: true } } as object),
    })
  const stop = startPetSettingsFollower({
    readPersisted: store.readPersisted,
    openChannel: bus.open,
  })
  bus.deliver(PET_SETTINGS_CHANNEL, { v: 1, kind: "pet-settings-request", from: "late-overlay" })
  await flush()
  expect(bus.posted).toContainEqual(
    expect.objectContaining({
      presentation: expect.objectContaining({
        desktopPet: expect.objectContaining({ size: 256 }),
        activeMediaPackId: "mp_whale",
      }),
    })
  )
  expect(JSON.stringify(bus.posted)).not.toContain("private phrase")
  expect(JSON.stringify(bus.posted)).not.toContain("speech")
  stop()
})

it("republishes a restored preference while the figure remains open, without writing it back", async () => {
  jest.mocked(getWindowRole).mockReturnValue("main")
  const bus = createBus()
  const view = jest.requireMock("./settings").petSettingsView
  const unsubscribe = jest.fn()
  const settings = { petSettings: { ...DEFAULT_PET_SETTINGS, motion: "full" } }
  let changed!: (next: unknown, previous: unknown) => void
  view.subscribe.mockImplementationOnce((listener: typeof changed) => {
    changed = listener
    return unsubscribe
  })
  const write = jest.fn()
  const readPersisted = jest.fn(async () => settings.petSettings as PetSettings)
  const stop = startPetSettingsFollower({ openChannel: bus.open, write, readPersisted })
  await flush()
  expect(bus.posted).toHaveLength(1)
  const restored = { petSettings: { ...settings.petSettings, motion: "reduced" } }
  changed(restored, settings)
  changed({ ...restored, language: "en" }, restored)
  await flush()
  expect(bus.posted).toHaveLength(2)
  expect(bus.posted[1]).toMatchObject({ presentation: { motion: "reduced" } })
  expect(write).not.toHaveBeenCalled()
  expect(readPersisted).toHaveBeenCalledTimes(1)
  stop()
  expect(unsubscribe).toHaveBeenCalledTimes(1)
})

it("publishes a legacy desktop record with the default size but rejects an explicit invalid size", async () => {
  jest.mocked(getWindowRole).mockReturnValue("main")
  const bus = createBus()
  const store = makeStore({
    ...DEFAULT_PET_SETTINGS,
    desktopPet: { enabled: true, clickThrough: true } as typeof DEFAULT_PET_DESKTOP_OVERLAY,
  })
  const stop = startPetSettingsFollower({
    readPersisted: store.readPersisted,
    openChannel: bus.open,
  })
  const request = { v: 1, kind: "pet-settings-request", from: "late-overlay" }
  await flush()
  expect(bus.posted[0]).toMatchObject({
    presentation: { desktopPet: { clickThrough: true, size: DEFAULT_PET_DESKTOP_OVERLAY.size } },
  })
  await store.write({ ...store.get(), desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 0 } })
  bus.deliver(PET_SETTINGS_CHANNEL, request)
  await flush()
  expect(
    bus.posted.filter((message) => Object.hasOwn(message as object, "presentation"))
  ).toHaveLength(1)
  stop()
})

it("applies validated main presentation without reopening a secondary account database", async () => {
  jest.mocked(getWindowRole).mockReturnValue("overlay")
  const bus = createBus()
  const readPersisted = jest.mocked(getSettings).mockClear()
  const applyLocal = jest.fn()
  const stop = followPetPresentation(applyLocal, bus.open)
  expect(bus.posted).toContainEqual(expect.objectContaining({ kind: "pet-settings-request" }))
  const message = {
    v: 1,
    kind: "pet-settings-changed",
    from: "main",
    presentationRevision: 2,
    presentation: {
      ...DEFAULT_PET_SETTINGS,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 256 },
      customBubbles: ["do not project"],
    },
  }
  bus.deliver(PET_SETTINGS_CHANNEL, message)
  bus.deliver(PET_SETTINGS_CHANNEL, {
    ...message,
    presentationRevision: 1,
    presentation: {
      ...message.presentation,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 128 },
    },
  })
  bus.deliver(PET_SETTINGS_CHANNEL, {
    ...message,
    presentationRevision: 3,
    presentation: {
      ...message.presentation,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: NaN },
    },
  })
  await flush()
  expect(readPersisted).not.toHaveBeenCalled()
  expect(applyLocal).toHaveBeenCalledTimes(1)
  expect(applyLocal).toHaveBeenCalledWith(
    expect.objectContaining({ desktopPet: expect.objectContaining({ size: 256 }) })
  )
  expect(applyLocal.mock.calls[0][0]).not.toHaveProperty("customBubbles")
  stop()
})

describe("updatePetSettings", () => {
  it("applies the updater to the PERSISTED record, not a caller snapshot", async () => {
    const store = makeStore({ ...DEFAULT_PET_SETTINGS, activeLive2dModelId: "model-120" })
    const bus = createBus()
    // Another window changed the size after this window booted.
    await store.write({ ...store.get(), activeLive2dModelId: "model-160" })

    const result = await updatePetSettings((latest) => ({ ...latest, gazeFollowing: false }), {
      readPersisted: store.readPersisted,
      write: store.write,
      withLock: (task) => task(),
      openChannel: bus.open,
    })

    expect(result.activeLive2dModelId).toBe("model-160")
    expect(result.gazeFollowing).toBe(false)
    expect(store.get()).toEqual(result)
  })

  it("broadcasts one versioned change message carrying this realm's id", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const bus = createBus()
    await updatePetSettings((latest) => ({ ...latest, activeLive2dModelId: "model-140" }), {
      readPersisted: store.readPersisted,
      write: store.write,
      withLock: (task) => task(),
      openChannel: bus.open,
    })
    expect(bus.posted).toEqual([
      { v: 1, kind: "pet-settings-changed", from: petSettingsRealmIdForTest() },
    ])
    // The writer's short-lived channel is closed again.
    expect(bus.closedCount()).toBe(1)
  })

  it("writes and broadcasts nothing when the updater returns its input", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const bus = createBus()
    const result = await updatePetSettings((latest) => latest, {
      readPersisted: store.readPersisted,
      write: store.write,
      withLock: (task) => task(),
      openChannel: bus.open,
    })
    expect(store.write).not.toHaveBeenCalled()
    expect(bus.posted).toHaveLength(0)
    expect(result).toBe(store.get())
  })

  it("publishes the committed settings before a later writer can acquire the lock", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const order: string[] = []
    await updatePetSettings((latest) => ({ ...latest, activeLive2dModelId: "model-150" }), {
      readPersisted: async () => {
        order.push("read")
        return store.get()
      },
      write: async (next) => {
        order.push("write")
        await store.write(next)
      },
      withLock: async (task) => {
        order.push("lock")
        const out = await task()
        order.push("unlock")
        return out
      },
      openChannel: () => {
        order.push("publish")
        return null
      },
    })
    expect(order).toEqual(["lock", "read", "write", "publish", "unlock"])
  })

  it("serializes concurrent writers so neither loses the other's field", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    let chain: Promise<unknown> = Promise.resolve()
    const withLock: PetSettingsSyncDeps["withLock"] = (task) => {
      const next = chain.then(task)
      chain = next.catch(() => undefined)
      return next
    }
    const deps = {
      readPersisted: store.readPersisted,
      write: store.write,
      withLock,
      openChannel: () => null,
    }
    await Promise.all([
      updatePetSettings((l) => ({ ...l, activeLive2dModelId: "model-200" }), deps),
      updatePetSettings((l) => ({ ...l, gazeFollowing: false }), deps),
    ])
    expect(store.get().activeLive2dModelId).toBe("model-200")
    expect(store.get().gazeFollowing).toBe(false)
  })

  it("falls back to an in-realm queue when the Web Lock API is missing", async () => {
    // jsdom has no navigator.locks — the default lock must still serialize.
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const deps = { readPersisted: store.readPersisted, write: store.write, openChannel: () => null }
    await Promise.all([
      updatePetSettings((l) => ({ ...l, activeLive2dModelId: "model-180" }), deps),
      updatePetSettings((l) => ({ ...l, lowPower: true }), deps),
    ])
    expect(store.get().activeLive2dModelId).toBe("model-180")
    expect(store.get().lowPower).toBe(true)
  })

  it("uses navigator.locks when present", async () => {
    const request = jest.fn((_name: string, _opts: unknown, task: () => Promise<unknown>) => task())
    Object.defineProperty(navigator, "locks", { value: { request }, configurable: true })
    try {
      const store = makeStore(DEFAULT_PET_SETTINGS)
      await updatePetSettings((l) => ({ ...l, activeLive2dModelId: "model-130" }), {
        readPersisted: store.readPersisted,
        write: store.write,
        openChannel: () => null,
      })
      expect(request).toHaveBeenCalledWith(
        "cognia-pet-settings-write",
        { mode: "exclusive" },
        expect.any(Function)
      )
      expect(store.get().activeLive2dModelId).toBe("model-130")
    } finally {
      delete (navigator as unknown as { locks?: unknown }).locks
    }
  })
})

describe("updateDesktopPetSettings", () => {
  it("merges into the fresh nested record, keeping another window's position", async () => {
    const store = makeStore({
      ...DEFAULT_PET_SETTINGS,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, enabled: true, position: { x: 10, y: 20 } },
    })
    const result = await updateDesktopPetSettings(
      () => ({ clickThrough: true }),
      DEFAULT_PET_DESKTOP_OVERLAY,
      {
        readPersisted: store.readPersisted,
        write: store.write,
        withLock: (task) => task(),
        openChannel: () => null,
      }
    )
    expect(result.desktopPet).toEqual({
      ...DEFAULT_PET_DESKTOP_OVERLAY,
      enabled: true,
      position: { x: 10, y: 20 },
      clickThrough: true,
    })
  })

  it("seeds the defaults when the nested record is absent", async () => {
    const store = makeStore({ ...DEFAULT_PET_SETTINGS, desktopPet: undefined })
    const result = await updateDesktopPetSettings(
      () => ({ size: 192 }),
      DEFAULT_PET_DESKTOP_OVERLAY,
      {
        readPersisted: store.readPersisted,
        write: store.write,
        withLock: (task) => task(),
        openChannel: () => null,
      }
    )
    expect(result.desktopPet).toEqual({ ...DEFAULT_PET_DESKTOP_OVERLAY, size: 192 })
  })
})

describe("startPetSettingsFollower", () => {
  it("re-reads and applies the persisted record when another window writes", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const bus = createBus()
    const applyLocal = jest.fn()
    const dispose = startPetSettingsFollower({
      readPersisted: store.readPersisted,
      openChannel: bus.open,
      applyLocal,
    })
    await store.write({ ...store.get(), activeLive2dModelId: "model-210" })
    bus.deliver(PET_SETTINGS_CHANNEL, { v: 1, kind: "pet-settings-changed", from: "other" })
    await flush()
    expect(applyLocal).toHaveBeenCalledWith(
      expect.objectContaining({ activeLive2dModelId: "model-210" })
    )
    dispose()
  })

  it("ignores its own realm's writes and malformed messages", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const bus = createBus()
    const applyLocal = jest.fn()
    const dispose = startPetSettingsFollower({
      readPersisted: store.readPersisted,
      openChannel: bus.open,
      applyLocal,
    })
    bus.deliver(PET_SETTINGS_CHANNEL, {
      v: 1,
      kind: "pet-settings-changed",
      from: petSettingsRealmIdForTest(),
    })
    bus.deliver(PET_SETTINGS_CHANNEL, { v: 2, kind: "pet-settings-changed", from: "x" })
    bus.deliver(PET_SETTINGS_CHANNEL, "garbage")
    bus.deliver(PET_SETTINGS_CHANNEL, null)
    await flush()
    expect(applyLocal).not.toHaveBeenCalled()
    dispose()
  })

  it("coalesces a burst of writes into a trailing read", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const bus = createBus()
    const applyLocal = jest.fn()
    let release: () => void = () => {}
    const readPersisted = jest.fn(
      () =>
        new Promise<PetSettings>((resolve) => {
          release = () => resolve(store.get())
        })
    )
    const dispose = startPetSettingsFollower({ readPersisted, openChannel: bus.open, applyLocal })
    const msg = { v: 1, kind: "pet-settings-changed", from: "other" }
    bus.deliver(PET_SETTINGS_CHANNEL, msg)
    bus.deliver(PET_SETTINGS_CHANNEL, msg)
    bus.deliver(PET_SETTINGS_CHANNEL, msg)
    expect(readPersisted).toHaveBeenCalledTimes(1)
    release()
    await flush()
    // One trailing read covers the two messages that arrived mid-read.
    expect(readPersisted).toHaveBeenCalledTimes(2)
    release()
    await flush()
    expect(applyLocal).toHaveBeenCalledTimes(2)
    dispose()
  })

  it("stops applying after dispose and closes its channel", async () => {
    const store = makeStore(DEFAULT_PET_SETTINGS)
    const bus = createBus()
    const applyLocal = jest.fn()
    const dispose = startPetSettingsFollower({
      readPersisted: store.readPersisted,
      openChannel: bus.open,
      applyLocal,
    })
    dispose()
    expect(bus.closedCount()).toBe(1)
    bus.deliver(PET_SETTINGS_CHANNEL, { v: 1, kind: "pet-settings-changed", from: "other" })
    await flush()
    expect(applyLocal).not.toHaveBeenCalled()
  })

  it("is a no-op where BroadcastChannel is unavailable", () => {
    const dispose = startPetSettingsFollower({ openChannel: () => null })
    expect(() => dispose()).not.toThrow()
  })

  it("keeps following after a failed re-read", async () => {
    const bus = createBus()
    const applyLocal = jest.fn()
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const readPersisted = jest
      .fn<Promise<PetSettings>, []>()
      .mockRejectedValueOnce(new Error("db closed"))
      .mockResolvedValue(DEFAULT_PET_SETTINGS)
    const dispose = startPetSettingsFollower({ readPersisted, openChannel: bus.open, applyLocal })
    const msg = { v: 1, kind: "pet-settings-changed", from: "other" }
    bus.deliver(PET_SETTINGS_CHANNEL, msg)
    await flush()
    expect(applyLocal).not.toHaveBeenCalled()
    bus.deliver(PET_SETTINGS_CHANNEL, msg)
    await flush()
    expect(applyLocal).toHaveBeenCalledWith(DEFAULT_PET_SETTINGS)
    warn.mockRestore()
    dispose()
  })
})

describe("default deps", () => {
  // The view itself leaves a store that never loaded alone and refuses any
  // other key (`stores/settings/view.test.ts`).
  it("applies another window's pet settings through the pet's settings view", async () => {
    const { petSettingsView } = jest.requireMock("./settings") as {
      petSettingsView: { applyLocal: jest.Mock }
    }
    const { getSettings } = jest.requireMock("@/lib/db/settings") as { getSettings: jest.Mock }
    const fresh = { ...DEFAULT_PET_SETTINGS, activeLive2dModelId: "model-222" }
    getSettings.mockResolvedValue({ petSettings: fresh })
    const bus = createBus()
    const dispose = startPetSettingsFollower({ openChannel: bus.open })
    bus.deliver(PET_SETTINGS_CHANNEL, { v: 1, kind: "pet-settings-changed", from: "other" })
    await flush()
    expect(petSettingsView.applyLocal).toHaveBeenCalledWith({ petSettings: fresh })
    dispose()
  })

  it("writes through the pet's settings view", async () => {
    const { petSettingsView } = jest.requireMock("./settings") as {
      petSettingsView: { update: jest.Mock }
    }
    const { getSettings } = jest.requireMock("@/lib/db/settings") as { getSettings: jest.Mock }
    const save = petSettingsView.update.mockResolvedValue(undefined)
    getSettings.mockResolvedValue({ petSettings: undefined })
    const next = await updatePetSettings((l) => ({ ...l, activeLive2dModelId: "model-111" }), {
      withLock: (task) => task(),
      openChannel: () => null,
    })
    expect(save).toHaveBeenCalledWith({
      petSettings: { ...DEFAULT_PET_SETTINGS, activeLive2dModelId: "model-111" },
    })
    expect(next.activeLive2dModelId).toBe("model-111")
  })
})

it("saves only allowed desktop patches in the owning account and rejects stale scopes", async () => {
  jest.mocked(getWindowRole).mockReturnValue("main")
  const bus = createBus(),
    store = makeStore({
      ...DEFAULT_PET_SETTINGS,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 256 },
    })
  const position = { x: 100, y: 200, positionGeneration: 7 }
  jest.mocked(getPetWindowPosition).mockResolvedValue(position)
  let account = "owner-db"
  const stop = startPetSettingsFollower({
    accountScope: () => account,
    readPersisted: store.readPersisted,
    write: store.write,
    withLock: (task) => task(),
    openChannel: bus.open,
  })
  await flush()
  const first = bus.posted[0] as { from: string; presentationScope: string }
  const request = {
    v: 1,
    kind: "pet-desktop-patch",
    from: "secondary",
    owner: first.from,
    scope: first.presentationScope,
    requestId: "position",
    patch: { position },
  }
  bus.deliver(PET_SETTINGS_CHANNEL, request)
  await flush()
  await flush()
  expect(store.get().desktopPet).toMatchObject({ size: 256 })
  expect(store.get().desktopPet?.position).toEqual({ x: 100, y: 200, space: "desktop" })
  expect(bus.posted).toContainEqual(
    expect.objectContaining({
      kind: "pet-desktop-result",
      requestId: "position",
      presentation: expect.objectContaining({ desktopPet: expect.objectContaining({ size: 256 }) }),
    })
  )
  for (const sample of [null, { ...position, positionGeneration: 8 }, { ...position, x: 144 }]) {
    jest.mocked(getPetWindowPosition).mockResolvedValue(sample)
    bus.deliver(PET_SETTINGS_CHANNEL, { ...request, requestId: "superseded" })
    await flush()
    await flush()
    expect(bus.posted.at(-1)).toMatchObject({ requestId: "superseded", applied: false })
    expect(store.write).toHaveBeenCalledTimes(1)
  }
  bus.deliver(PET_SETTINGS_CHANNEL, { ...request, requestId: "forbidden", patch: { size: 128 } })
  account = "another-account"
  bus.deliver(PET_SETTINGS_CHANNEL, {
    ...request,
    requestId: "stale",
    patch: { clickThrough: false },
  })
  await flush()
  expect(store.write).toHaveBeenCalledTimes(1)
  expect(bus.posted).toContainEqual(expect.objectContaining({ requestId: "stale", error: true }))
  stop()
})

it("validates a queued landing inside the settings lock after a reset has finished", async () => {
  jest.mocked(getWindowRole).mockReturnValue("main")
  const position = { x: 100, y: 200, positionGeneration: 7 }
  const store = makeStore({
    ...DEFAULT_PET_SETTINGS,
    desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, position: null },
  })
  jest.mocked(getPetWindowPosition).mockResolvedValue(position)
  let release!: () => void
  const lock = new Promise<void>((done) => {
    release = done
  })
  const pending = savePetRestingPosition(position, {
    ...store,
    openChannel: () => null,
    withLock: async (task) => {
      await lock
      return task()
    },
  })
  await flush()
  jest.mocked(getPetWindowPosition).mockResolvedValue({ ...position, positionGeneration: 8 })
  release()
  await expect(pending).resolves.toBe(false)
  expect(store.write).not.toHaveBeenCalled()
  expect(store.get().desktopPet?.position).toBeNull()
})

it("ignores a plain settings notification on the web figure route without opening a database", async () => {
  jest.mocked(getWindowRole).mockReturnValue("web")
  const readPersisted = jest.mocked(getSettings).mockClear()
  const applyLocal = jest.fn()
  const bus = createBus()
  const stop = followPetPresentation(applyLocal, bus.open)
  bus.deliver(PET_SETTINGS_CHANNEL, { v: 1, kind: "pet-settings-changed", from: "main" })
  await flush()
  expect(applyLocal).not.toHaveBeenCalled()
  expect(readPersisted).not.toHaveBeenCalled()
  stop()
})

it("applies the first and next projections without ever hydrating a settings store", () => {
  jest.mocked(getWindowRole).mockReturnValue("overlay")
  const bus = createBus(),
    applyLocal = jest.fn()
  const readPersisted = jest.mocked(getSettings).mockClear()
  const stop = followPetPresentation(applyLocal, bus.open)
  const snapshot = {
    v: 1,
    kind: "pet-settings-changed",
    from: "main",
    presentationRevision: 1,
    presentation: {
      ...DEFAULT_PET_SETTINGS,
      desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 256 },
    },
  }
  bus.deliver(PET_SETTINGS_CHANNEL, snapshot)
  expect(applyLocal.mock.calls[0][0].desktopPet.size).toBe(256)
  bus.deliver(PET_SETTINGS_CHANNEL, { ...snapshot, presentationRevision: 2 })
  expect(applyLocal).toHaveBeenCalledTimes(2)
  expect(applyLocal.mock.calls[1][0].desktopPet.size).toBe(256)
  stop()
  bus.deliver(PET_SETTINGS_CHANNEL, { ...snapshot, presentationRevision: 3 })
  expect(applyLocal).toHaveBeenCalledTimes(2)
  expect(readPersisted).not.toHaveBeenCalled()
})

it("applies an accepted window patch to the figure even before the change broadcast", async () => {
  jest.mocked(getWindowRole).mockReturnValue("overlay")
  const bus = createBus()
  const original = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = jest.fn((name: string) =>
    bus.open(name)
  ) as unknown as typeof BroadcastChannel
  const applyLocal = jest.fn()
  const stop = followPetPresentation(applyLocal, bus.open)
  const snapshot = {
    v: 1,
    kind: "pet-settings-changed",
    from: "main",
    presentationRevision: 1,
    presentationScope: "active",
    presentation: DEFAULT_PET_SETTINGS,
  }
  try {
    bus.deliver(PET_SETTINGS_CHANNEL, snapshot)
    const pending = updateDesktopPetSettings(
      () => ({ clickThrough: true }),
      DEFAULT_PET_DESKTOP_OVERLAY
    )
    const { requestId } = bus.posted.at(-1) as { requestId: string }
    const changed = {
      ...snapshot,
      presentationRevision: 2,
      presentation: {
        ...DEFAULT_PET_SETTINGS,
        desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, clickThrough: true },
      },
    }
    bus.deliver(PET_SETTINGS_CHANNEL, { ...changed, kind: "pet-desktop-result", requestId })
    await pending
    expect(applyLocal).toHaveBeenCalledTimes(2)
    expect(applyLocal.mock.calls[1][0].desktopPet.clickThrough).toBe(true)
    bus.deliver(PET_SETTINGS_CHANNEL, changed)
    expect(applyLocal).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    globalThis.BroadcastChannel = original
  }
})

it("passes a captured database and active guard through the serialized settings queue", async () => {
  jest.mocked(getWindowRole).mockReturnValue("main")
  const owner = { name: "owner-A" } as ReturnType<typeof getDb>
  jest.mocked(getDb).mockReturnValue(owner)
  jest.mocked(getSettings).mockResolvedValue({ petSettings: DEFAULT_PET_SETTINGS } as never)
  let resume!: () => void
  jest.mocked(saveSettings).mockImplementation(async (_input, options) => {
    expect(options?.scope?.db).toBe(owner)
    await new Promise<void>((resolve) => {
      resume = resolve
    })
    options!.scope!.assertActive()
    return { petSettings: DEFAULT_PET_SETTINGS } as never
  })
  const pending = updatePetSettings((latest) => ({ ...latest, gazeFollowing: false }))
  const rejected = expect(pending).rejects.toThrow("Pet account changed")
  await flush()
  expect(resume).toBeDefined()
  jest.mocked(getDb).mockReturnValue({ name: "owner-B" } as ReturnType<typeof getDb>)
  resume()
  await rejected
})

it("rejects late RPC replies from a retired account and cancels pending writes on disposal", async () => {
  jest.mocked(getWindowRole).mockReturnValue("overlay")
  const bus = createBus(),
    original = globalThis.BroadcastChannel
  globalThis.BroadcastChannel = jest.fn((name: string) =>
    bus.open(name)
  ) as unknown as typeof BroadcastChannel
  const stop = followPetPresentation(jest.fn(), bus.open)
  const presentation = {
    ...DEFAULT_PET_SETTINGS,
    desktopPet: { ...DEFAULT_PET_DESKTOP_OVERLAY, size: 256 },
  }
  const message = {
    v: 1,
    kind: "pet-settings-changed",
    from: "main",
    presentationRevision: 1,
    presentationScope: "old-scope",
    presentation,
  }
  try {
    bus.deliver(PET_SETTINGS_CHANNEL, message)
    const pending = updateDesktopPetSettings(
      () => ({ clickThrough: false }),
      DEFAULT_PET_DESKTOP_OVERLAY
    )
    const rejected = expect(pending).rejects.toThrow("Pet presentation changed")
    const request = bus.posted.at(-1) as { requestId: string }
    bus.deliver(PET_SETTINGS_CHANNEL, {
      ...message,
      presentationRevision: 2,
      presentationScope: "new-scope",
    })
    bus.deliver(PET_SETTINGS_CHANNEL, {
      ...message,
      kind: "pet-desktop-result",
      requestId: request.requestId,
    })
    await rejected
    const next = updateDesktopPetSettings(
      () => ({ clickThrough: true }),
      DEFAULT_PET_DESKTOP_OVERLAY
    )
    const cancelled = expect(next).rejects.toThrow("disposed")
    expect(bus.posted.at(-1)).toMatchObject({ scope: "new-scope" })
    stop()
    await cancelled
  } finally {
    stop()
    globalThis.BroadcastChannel = original
  }
})

it("serializes the cascade and publishes its committed value without a second settings write", async () => {
  const store = makeStore({ ...DEFAULT_PET_SETTINGS, skinId: "media", activeMediaPackId: "first" })
  const applyLocal = jest.fn()
  const bus = createBus()
  const scope = { assertActive: jest.fn() }
  const remove = jest.fn(async () => {
    await store.write({ ...DEFAULT_PET_SETTINGS, skinId: "svg" })
  })
  await removePetSkinAsset(remove, scope, {
    readPersisted: store.readPersisted,
    write: store.write,
    applyLocal,
    openChannel: bus.open,
  })
  expect(remove).toHaveBeenCalledTimes(1)
  expect(store.write).toHaveBeenCalledTimes(1)
  expect(applyLocal).toHaveBeenCalledWith(store.get())
  expect(bus.posted).toHaveLength(1)
  scope.assertActive.mockImplementation(() => {
    throw new Error("account changed")
  })
  await expect(
    removePetSkinAsset(remove, scope, {
      readPersisted: store.readPersisted,
      write: store.write,
      applyLocal,
      openChannel: bus.open,
    })
  ).rejects.toThrow("account changed")
  expect(remove).toHaveBeenCalledTimes(1)
})

it("preserves a newer selection when deletion was delayed in the shared writer", async () => {
  const store = makeStore({ ...DEFAULT_PET_SETTINGS, skinId: "media", activeMediaPackId: "first" })
  const applied = jest.fn()
  const bus = createBus()
  const deps = {
    readPersisted: store.readPersisted,
    write: store.write,
    applyLocal: applied,
    openChannel: bus.open,
  }
  const deleting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const first = removePetSkinAsset(
    async () => {
      deleting.resolve()
      await release.promise
      await store.write({ ...DEFAULT_PET_SETTINGS, skinId: "svg" })
    },
    { assertActive: jest.fn() },
    deps
  )
  await deleting.promise
  const second = updatePetSettings(
    (latest) => ({ ...latest, skinId: "media", activeMediaPackId: "second" }),
    deps
  )
  expect(store.write).not.toHaveBeenCalled()
  release.resolve()
  await Promise.all([first, second])
  expect(applied).toHaveBeenCalledWith(expect.objectContaining({ skinId: "svg" }))
  expect(store.get()).toMatchObject({ skinId: "media", activeMediaPackId: "second" })
  expect(store.write).toHaveBeenCalledTimes(2)
  expect(bus.posted).toHaveLength(2)
})
