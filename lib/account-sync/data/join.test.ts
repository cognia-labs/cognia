import "fake-indexeddb/auto"
import Dexie from "dexie"

import { encodeHlc } from "@cognia/sync-protocol"

import { TEST_SPACE } from "../enrollment/test-support"
import { __clearAccountSyncKeyCache } from "../vault-store"
import { StaleBindingError, isArmedFor } from "./binding"
import {
  applyClasses,
  armAndSeed,
  disarm,
  joinWithChoice,
  planJoin,
  remoteLogLength,
  replaceWithAccount,
  seedClass,
  summarizeLocalData,
  type JoinTarget,
} from "./join"
import { closeAll, settleAll, syncedDevices, type SyncDevice } from "./test-support"
import type { AccountSyncCaptureState, AccountSyncCursorState } from "./types"

beforeEach(() => __clearAccountSyncKeyCache())

const NOW = 10_000_000

const session = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: "Plan", createdAt: 1_000, updatedAt: 2_000, ...extra }) as never

/** Two enrolled devices whose databases are not armed yet (what enrollment leaves behind). */
async function unarmedPair() {
  const { server, devices } = await syncedDevices(["a", "b"])
  for (const device of devices) await disarm(device.db, { spaceId: TEST_SPACE })
  const target = async (device: SyncDevice): Promise<JoinTarget> => ({
    db: device.db,
    spaceId: TEST_SPACE,
    deviceId: (await device.keys()).deviceId,
    now: () => NOW,
  })
  return { server, devices, a: devices[0] as SyncDevice, b: devices[1] as SyncDevice, target }
}

it("keeps a delete captured while seeding the same page", async () => {
  const { devices, a, target } = await unarmedPair()
  try {
    const join = await target(a)
    await armAndSeed(join)
    await a.db.sessions.put(session("s"))
    let deletion: Promise<void> | undefined
    await seedClass(
      {
        ...join,
        now: () => {
          deletion ??= Dexie.ignoreTransaction(() => a.db.sessions.delete("s"))
          return NOW
        },
      },
      "content"
    )
    await deletion
    expect(await a.db.sessions.get("s")).toBeUndefined()
    expect(await a.db.accountSyncOutbox.get(["sessions", "s"])).toMatchObject({ deleted: true })
    expect((await a.round({ pushOnly: true })).pushed).toBe(1)
    expect(await a.db.accountSyncOutbox.get(["sessions", "s"])).toBeUndefined()
  } finally {
    closeAll(devices)
  }
})

describe("planJoin", () => {
  it("seeds without asking when either side is empty, and asks when both hold data", async () => {
    const { devices, a, b, target } = await unarmedPair()
    const keysA = await a.keys()
    const keysB = await b.keys()
    // Nothing local: seed (settings only).
    expect(await planJoin(await target(a), a.context.api, keysA)).toMatchObject({ kind: "seed" })

    await a.db.sessions.put(session("s1"))
    await a.db.skills.put({ id: "k0", name: "Built-in", content: "", source: "builtin" } as never)
    const plan = await planJoin(await target(a), a.context.api, keysA)
    expect(plan).toMatchObject({ kind: "seed", local: { total: 1 } })
    expect(plan.kind === "seed" && plan.local.counts.skills).toBe(0)

    await armAndSeed(await target(a))
    expect(await planJoin(await target(a), a.context.api, keysA)).toEqual({ kind: "armed" })
    await a.round()
    expect(await remoteLogLength(b.context.api, keysB)).toBe(1)

    await b.db.characters.put({ id: "c1", name: "Mine", createdAt: 1, updatedAt: 1 } as never)
    expect(await planJoin(await target(b), b.context.api, keysB)).toMatchObject({
      kind: "ask",
      question: "both-hold-data",
      remoteSeq: 1,
      local: { total: 1, counts: { characters: 1 } },
    })
    closeAll(devices)
  })
})

describe("planJoin for a database that synced with another space", () => {
  it("asks instead of seeding, however empty either side is, even after a removal", async () => {
    const { devices, a, target } = await unarmedPair()
    const keysA = await a.keys()
    await armAndSeed(await target(a))
    const other = { ...(await target(a)), spaceId: "o".repeat(43) }
    // Nothing queued on the other side yet, nothing local: still a question.
    expect(await planJoin(other, a.context.api, keysA)).toMatchObject({
      kind: "ask",
      question: "other-account",
      local: { total: 0 },
    })
    await a.db.sessions.put(session("s1"))
    // A removal disarms capture; the cursor still names the old space.
    await disarm(a.db, { spaceId: TEST_SPACE })
    expect(await planJoin(other, a.context.api, keysA)).toMatchObject({
      kind: "ask",
      question: "other-account",
      local: { total: 1 },
    })
    // Joining the old space again is an ordinary join (its log is still empty here).
    expect(await planJoin(await target(a), a.context.api, keysA)).toMatchObject({ kind: "seed" })
    closeAll(devices)
  })
})

describe("armAndSeed", () => {
  it("arms capture and queues every synced row whole, with clocks from when the row changed", async () => {
    const { devices, a, target } = await unarmedPair()
    const deviceId = (await a.keys()).deviceId
    await a.db.sessions.bulkPut([
      session("s1", { pinned: true }),
      session("s2", { updatedAt: undefined }),
    ])
    await a.db.characters.put({ id: "c0", name: "Default", isBuiltIn: true } as never)
    await a.db.settings.put({
      id: "singleton",
      profile: { displayName: "Ada" },
      updatedAt: 3_000,
    } as never)
    expect(await a.db.accountSyncOutbox.count()).toBe(0)

    const progress: string[] = []
    await armAndSeed(await target(a), (step) =>
      progress.push(`${step.table}:${step.done}/${step.total}`)
    )

    expect(
      isArmedFor(
        (await a.db.accountSyncState.get("capture")) as AccountSyncCaptureState,
        TEST_SPACE,
        deviceId
      )
    ).toBe(true)
    expect(await a.db.syncFieldClocks.get(["sessions", "s1"])).toMatchObject({
      fields: {
        title: encodeHlc({ ms: 2_000, c: 0, deviceId }),
        pinned: encodeHlc({ ms: 2_000, c: 0, deviceId }),
      },
    })
    expect((await a.db.syncFieldClocks.get(["sessions", "s2"]))!.fields.title).toBe(
      encodeHlc({ ms: 1_000, c: 0, deviceId })
    )
    expect(await a.db.syncFieldClocks.get(["characters", "c0"])).toBeUndefined()
    expect(await a.db.accountSyncOutbox.get(["sessions", "s1"])).toMatchObject({
      resend: true,
      fields: [],
      mutationId: expect.any(String),
    })
    // `profile` merges by property: each own property is seeded.
    expect(await a.db.accountSyncOutbox.get(["settings", "profile"])).toMatchObject({
      fields: ["value.displayName"],
      mutationId: expect.any(String),
    })
    expect((await a.db.syncFieldClocks.get(["settings", "profile"]))!.fields).toEqual({
      "value.displayName": encodeHlc({ ms: 3_000, c: 0, deviceId }),
    })
    expect(progress).toContain("sessions:2/2")
    expect(progress.at(-1)).toBe("settings:1/1")

    // Armed: a later write is captured as usual.
    await a.db.sessions.update("s1", { title: "Edited" })
    expect((await a.db.syncFieldClocks.get(["sessions", "s1"]))!.fields.title).not.toBe(
      encodeHlc({ ms: 2_000, c: 0, deviceId })
    )
    closeAll(devices)
  })

  it("keeps clocks a capture already wrote, and starts the cursor over for a new device id", async () => {
    const { devices, a, target } = await unarmedPair()
    const deviceId = (await a.keys()).deviceId
    const real = encodeHlc({ ms: 9_000, c: 3, deviceId })
    await a.db.sessions.put(session("s1"))
    await a.db.syncFieldClocks.put({ table: "sessions", rowId: "s1", fields: { title: real } })
    await a.db.accountSyncState.bulkPut([
      {
        id: "capture",
        spaceId: TEST_SPACE,
        deviceId: "dev_old",
        classes: { content: false, settings: true },
        hlc: { ms: 9_000, c: 3 },
      },
      { id: "cursor", spaceId: TEST_SPACE, serverSeq: 40, deviceSeq: 12 },
    ] as never)
    await a.db.accountSyncInbox.put({ serverSeq: 7, op: {} as never, reason: "key", receivedAt: 1 })

    await armAndSeed(await target(a))
    expect((await a.db.syncFieldClocks.get(["sessions", "s1"]))!.fields.title).toBe(real)
    const state = (await a.db.accountSyncState.get("capture")) as AccountSyncCaptureState
    // The person's class choice and the clock survive re-arming.
    expect(state).toMatchObject({ deviceId, classes: { content: false }, hlc: { ms: 9_000, c: 3 } })
    expect((await a.db.accountSyncState.get("cursor")) as AccountSyncCursorState).toMatchObject({
      serverSeq: 0,
      deviceSeq: 0,
    })
    expect(await a.db.accountSyncInbox.count()).toBe(0)
    closeAll(devices)
  })
})

describe("joinWithChoice", () => {
  async function accountWithData() {
    const pair = await unarmedPair()
    const { a, target } = pair
    await a.db.sessions.put(session("shared", { title: "From A", updatedAt: 5_000 }))
    await a.db.sessions.put(session("only-a"))
    await armAndSeed(await target(a))
    await a.round()
    return pair
  }

  it("merges: backs up first, then both devices hold both sides, newer fields winning", async () => {
    const { devices, b, target } = await accountWithData()
    await b.db.sessions.put(session("shared", { title: "From B", pinned: true, updatedAt: 4_000 }))
    await b.db.sessions.put(session("only-b"))
    const order: string[] = []
    await joinWithChoice(await target(b), "merge", {
      backup: async () => {
        order.push(`backup:${await b.db.accountSyncOutbox.count()}`)
      },
    })
    order.push(`seeded:${await b.db.accountSyncOutbox.count()}`)
    expect(order).toEqual(["backup:0", "seeded:2"])
    await settleAll(devices)

    for (const device of devices) {
      expect((await device.db.sessions.toArray()).map((row) => row.id).sort()).toEqual([
        "only-a",
        "only-b",
        "shared",
      ])
      expect(await device.db.sessions.get("shared")).toMatchObject({
        title: "From A",
        pinned: true,
      })
    }
    closeAll(devices)
  })

  it("replaces: removes this device's synced rows, keeps built-ins, and takes the account's", async () => {
    const { devices, b, target } = await accountWithData()
    await b.db.sessions.put(session("only-b"))
    await b.db.characters.put({ id: "c0", name: "Default", isBuiltIn: true } as never)
    await b.db.settings.put({ id: "singleton", profile: { displayName: "B" } } as never)
    let backedUp = false
    await joinWithChoice(await target(b), "replace", {
      backup: async () => {
        backedUp = true
      },
    })
    expect(backedUp).toBe(true)
    expect(await b.db.sessions.get("only-b")).toBeUndefined()
    expect(await b.db.characters.get("c0")).toMatchObject({ name: "Default" })
    // Settings keep their value until the account's arrives.
    expect(
      ((await b.db.settings.get("singleton")) as never as { profile: unknown }).profile
    ).toEqual({
      displayName: "B",
    })
    expect(await b.db.syncFieldClocks.count()).toBe(0)

    await settleAll(devices)
    expect((await b.db.sessions.toArray()).map((row) => row.id).sort()).toEqual([
      "only-a",
      "shared",
    ])
    closeAll(devices)
  })

  it("changes nothing when the backup fails", async () => {
    const { devices, b, target } = await accountWithData()
    await b.db.sessions.put(session("only-b"))
    await expect(
      joinWithChoice(await target(b), "replace", {
        backup: async () => {
          throw new Error("disk full")
        },
      })
    ).rejects.toThrow("disk full")
    expect(await b.db.sessions.get("only-b")).toBeDefined()
    expect(await b.db.accountSyncState.get("capture")).toBeUndefined()
    closeAll(devices)
  })

  it("replace on an armed database clears what was queued", async () => {
    const { devices, a, target } = await accountWithData()
    await a.db.sessions.put(session("queued"))
    await a.db.chatSearchText.put({
      messageId: "local",
      sessionId: "queued",
      role: "user",
      projectId: "",
      text: "old",
      createdAt: 1,
    })
    const checkpoint = {
      id: "singleton" as const,
      complete: true,
      oldestProjectedAt: 1,
      oldestProjectedId: "local",
      updatedAt: 1,
    }
    await a.db.chatSearchState.put(checkpoint)
    await a.db.mentionLinkState.put(checkpoint)
    await a.db.chatResultIndexState.put(checkpoint)
    expect(await a.db.accountSyncOutbox.count()).toBe(1)
    await replaceWithAccount(await target(a))
    expect(await a.db.accountSyncOutbox.count()).toBe(0)
    expect(await a.db.sessions.count()).toBe(0)
    expect(await a.db.chatSearchText.count()).toBe(0)
    expect(await a.db.chatSearchState.count()).toBe(0)
    expect(await a.db.chatResultIndexState.count()).toBe(0)
    expect(await a.db.mentionLinkState.count()).toBe(0)
    closeAll(devices)
  })

  it("keeps the original rows, clocks and pending edits when replacement cannot re-arm", async () => {
    const { a, devices, target } = await unarmedPair()
    const join = await target(a)
    try {
      await armAndSeed(join)
      await a.db.sessions.put(session("local"))
      await a.db.chatSearchText.put({
        messageId: "local",
        sessionId: "local",
        role: "user",
        projectId: "",
        text: "old",
        createdAt: 1,
      })
      const before = await a.db.accountSyncState.get("capture")
      const fail = jest
        .spyOn(a.db.accountSyncState, "bulkPut")
        .mockRejectedValueOnce(new Error("re-arm failed"))
      try {
        await expect(replaceWithAccount(join)).rejects.toThrow("re-arm failed")
      } finally {
        fail.mockRestore()
      }
      expect(await a.db.sessions.get("local")).toBeDefined()
      expect(await a.db.sessionList.get("local")).toBeDefined()
      expect(await a.db.chatSearchText.count()).toBe(1)
      expect(await a.db.accountSyncState.get("capture")).toEqual(before)
      expect(await a.db.syncFieldClocks.get(["sessions", "local"])).toBeDefined()
      expect(await a.db.accountSyncOutbox.get(["sessions", "local"])).toBeDefined()
    } finally {
      closeAll(devices)
    }
  })
})

describe("summarizeLocalData and disarm", () => {
  it("counts synced rows only, and a disarmed database captures nothing", async () => {
    const { devices, a } = await unarmedPair()
    await a.db.memories.bulkPut([
      { id: "m1", text: "Global", tags: [] },
      { id: "m2", text: "In a project", tags: [], projectId: "p1" },
    ] as never)
    await a.db.promptPresets.put({
      id: "pr-builtin",
      name: "Default",
      content: "x",
      isBuiltIn: true,
    } as never)
    await a.db.settings.put({
      id: "singleton",
      profile: { displayName: "Ada" },
      // Every save writes defaults too; they are not data this device holds.
      theme: "system",
      fontScale: "md",
    } as never)
    const summary = await summarizeLocalData(a.db)
    expect(summary.counts).toMatchObject({
      memories: 2,
      promptPresets: 0,
      settings: 1,
      sessions: 0,
    })
    // A setting of its own is held data, so a join asks (with a backup).
    expect(summary.total).toBe(3)
    expect(await a.db.accountSyncOutbox.count()).toBe(0)
    closeAll(devices)
  })
})

describe("joining with settings", () => {
  it("lets the account's theme land on a device whose row only holds defaults", async () => {
    // The device picked a microphone (device-local) before joining; the save
    // wrote the whole row, defaults included, with a fresh time. Seeding every
    // key with that time turned the account's dark theme into "system" on
    // every device.
    const { devices, a, b, target } = await unarmedPair()
    await a.db.settings.put({ id: "singleton", theme: "dark" } as never)
    await armAndSeed(await target(a))
    expect((await a.round({ pushOnly: true })).pushed).toBe(1)
    await b.db.settings.put({
      id: "singleton",
      theme: "system",
      fontScale: "md",
      selectedMicId: "local-mic",
      updatedAt: Date.now() + 60_000,
    } as never)
    const keys = await b.keys()
    expect(await planJoin(await target(b), b.context.api, keys)).toMatchObject({ kind: "seed" })
    await armAndSeed(await target(b))
    expect(await b.db.accountSyncOutbox.count()).toBe(0)
    await settleAll(devices)
    expect((await a.db.settings.get("singleton"))?.theme).toBe("dark")
    expect((await b.db.settings.get("singleton"))?.theme).toBe("dark")
    expect((await b.db.settings.get("singleton"))?.selectedMicId).toBe("local-mic")
    closeAll(devices)
  })

  it("asks when this device set a shared setting of its own and the account holds data", async () => {
    const { devices, a, b, target } = await unarmedPair()
    await a.db.settings.put({ id: "singleton", theme: "dark" } as never)
    await armAndSeed(await target(a))
    await a.round({ pushOnly: true })
    await b.db.settings.put({ id: "singleton", theme: "light" } as never)
    expect(await planJoin(await target(b), b.context.api, await b.keys())).toMatchObject({
      kind: "ask",
      question: "both-hold-data",
      local: { counts: { settings: 1 }, total: 1 },
    })
    closeAll(devices)
  })
})

describe("seeding a key merged by property", () => {
  it("seeds each own property without a clock, keeping the ones that have one", async () => {
    const { devices, a, target } = await unarmedPair()
    const deviceId = (await a.keys()).deviceId
    const earlier = encodeHlc({ ms: 500, c: 0, deviceId })
    await a.db.settings.put({
      id: "singleton",
      profile: { displayName: "Ada", bio: "x" },
      updatedAt: 3_000,
    } as never)
    await a.db.syncFieldClocks.put({
      table: "settings",
      rowId: "profile",
      fields: { "value.bio": earlier },
    })
    await armAndSeed(await target(a))
    expect((await a.db.syncFieldClocks.get(["settings", "profile"]))!.fields).toEqual({
      "value.bio": earlier,
      "value.displayName": encodeHlc({ ms: 3_000, c: 0, deviceId }),
    })
    expect((await a.db.accountSyncOutbox.get(["settings", "profile"]))?.fields).toEqual([
      "value.displayName",
    ])
    closeAll(devices)
  })

  it("counts a profile of defaults as nothing this device holds", async () => {
    const { devices, a } = await unarmedPair()
    await a.db.settings.put({ id: "singleton", profile: {} } as never)
    expect((await summarizeLocalData(a.db)).counts.settings).toBe(0)
    await a.db.settings.put({ id: "singleton", profile: { bio: "mine" } } as never)
    expect((await summarizeLocalData(a.db)).counts.settings).toBe(1)
    closeAll(devices)
  })
})

describe("an interrupted seed", () => {
  it("resumes on the next start instead of leaving rows it had not reached unsent", async () => {
    const { devices, a, b, target } = await unarmedPair()
    await a.db.settings.put({ id: "singleton", theme: "dark" } as never)
    await a.db.sessions.put(session("s-before-join"))
    const join = await target(a)
    const keys = await a.keys()
    await expect(
      armAndSeed(join, ({ table }) => {
        if (table === "sessions") throw new Error("interrupted between seed pages")
      })
    ).rejects.toThrow("interrupted between seed pages")
    // Armed (writes are captured from here on) but the seed is still owed.
    expect(await planJoin(join, a.context.api, keys)).toMatchObject({ kind: "seed" })
    await armAndSeed(join)
    expect(await planJoin(join, a.context.api, keys)).toEqual({ kind: "armed" })
    await armAndSeed(await target(b))
    await settleAll(devices)
    expect(await b.db.sessions.get("s-before-join")).toBeDefined()
    expect((await b.db.settings.get("singleton"))?.theme).toBe("dark")
    closeAll(devices)
  })
})

it.each(["queueing its rows", "recording it as on"] as const)(
  "turns a class on after an attempt interrupted while %s (S10)",
  async (stage) => {
    const { devices, a, b, target } = await unarmedPair()
    const join = await target(b)
    await armAndSeed(await target(a))
    await armAndSeed(join)
    await applyClasses(join, { content: false, settings: true })
    await a.db.sessions.put(session("while-off"))
    await a.round()
    await b.round()
    expect(await b.db.sessions.get("while-off")).toBeUndefined()
    const passedOver = await b.db.accountSyncState.get("cursor")
    expect(passedOver).toMatchObject({ serverSeq: 1 })

    const broken = new Error("interrupted")
    const spy =
      stage === "queueing its rows"
        ? jest.spyOn(b.db.syncFieldClocks, "bulkGet").mockRejectedValue(broken)
        : jest
            .spyOn(b.db.accountSyncState, "put")
            .mockImplementation(((row: { id: string }) =>
              row.id === "cursor"
                ? Dexie.Promise.reject(broken)
                : b.db.accountSyncState.bulkPut([row as never])) as never)
    await b.db.sessions.put(session("local"))
    await expect(applyClasses(join, { content: true, settings: true })).rejects.toBe(broken)
    spy.mockRestore()
    // Nothing says the class is ready, so asking for the same thing again works.
    expect(await b.db.accountSyncState.get("capture")).toMatchObject({
      classes: { content: false, settings: true },
    })
    expect(await b.db.accountSyncState.get("cursor")).toEqual(passedOver)

    expect(await applyClasses(join, { content: true, settings: true })).toEqual(["content"])
    await b.round()
    expect(await b.db.sessions.get("while-off")).toBeDefined()
    closeAll(devices)
  }
)

it("turns one class off at once while another is still being turned on", async () => {
  const { devices, a, target } = await unarmedPair()
  const join = await target(a)
  await armAndSeed(join)
  await applyClasses(join, { content: false, settings: true })
  await a.db.sessions.put(session("s1"))
  const seen: unknown[] = []
  await applyClasses(
    {
      ...join,
      now: () => {
        void Dexie.ignoreTransaction(async () => {
          seen.push(
            ((await a.db.accountSyncState.get("capture")) as AccountSyncCaptureState).classes
          )
        })
        return NOW
      },
    },
    { content: true, settings: false }
  )
  expect(seen[0]).toEqual({ content: false, settings: false })
  expect(await a.db.accountSyncState.get("capture")).toMatchObject({
    classes: { content: true, settings: false },
  })
  closeAll(devices)
})

it("does nothing more for an engine that stopped (S11)", async () => {
  const { devices, a, target } = await unarmedPair()
  const abort = new AbortController()
  const join = { ...(await target(a)), signal: abort.signal }
  await a.db.sessions.put(session("s1"))
  await armAndSeed(join)
  abort.abort()
  const before = await a.db.accountSyncState.toArray()
  await expect(armAndSeed(join)).rejects.toBeInstanceOf(StaleBindingError)
  await expect(replaceWithAccount(join)).rejects.toBeInstanceOf(StaleBindingError)
  await expect(seedClass(join, "content")).rejects.toBeInstanceOf(StaleBindingError)
  await expect(applyClasses(join, { content: false, settings: false })).rejects.toBeInstanceOf(
    StaleBindingError
  )
  expect(await a.db.accountSyncState.toArray()).toEqual(before)
  expect(await a.db.sessions.count()).toBe(1)
  closeAll(devices)
})

it("disarms only the binding a removal was for (S11)", async () => {
  const { devices, a, target } = await unarmedPair()
  const join = await target(a)
  await armAndSeed(join)
  await disarm(a.db, { spaceId: "o".repeat(43) })
  await disarm(a.db, { spaceId: TEST_SPACE, deviceId: "dev_before" })
  expect(await a.db.accountSyncState.get("capture")).toMatchObject({ deviceId: join.deviceId })
  await disarm(a.db, join)
  expect(await a.db.accountSyncState.get("capture")).toBeUndefined()
  closeAll(devices)
})
