import "fake-indexeddb/auto"

import {
  encodeHlc,
  signOp,
  type ClockedValue,
  type Op,
  type OpPayload,
} from "@cognia/sync-protocol"

import { invalidateResidentCorpus, searchChatHistory } from "@/lib/chat/search/engine"
import { __resetSearchIndexerForTesting, drainSearchIndex } from "@/lib/chat/search/indexer"
import { __enableDbRuntimeForTesting, getDb } from "@/lib/db/schema"

import { rotateKeys } from "../enrollment/manage"
import { TEST_SPACE } from "../enrollment/test-support"
import { __clearAccountSyncKeyCache } from "../vault-store"
import {
  OpIntegrityError,
  applyBatches,
  parkedCounts,
  replayInbox,
  type ApplyDeps,
} from "./applier"
import { createOpOriginChecker } from "./op-origin"
import {
  armCapture,
  closeAll,
  sealedOp,
  syncedDevices,
  verifiedKeys,
  type SyncDevice,
} from "./test-support"
import type { AccountSyncCaptureState, AccountSyncCursorState } from "./types"
import { SYNC_SCHEMA_VERSION } from "./tables"

beforeEach(() => __clearAccountSyncKeyCache())

const NOW = 5_000_000

async function setup() {
  const { devices } = await syncedDevices(["a", "b"])
  const [a, b] = devices as [SyncDevice, SyncDevice]
  const bId = (await b.keys()).deviceId
  const depsFor = async (device: SyncDevice = a): Promise<ApplyDeps> => {
    const { keys, registry, chain } = await verifiedKeys(device)
    return {
      db: device.db,
      spaceId: TEST_SPACE,
      deviceId: keys.deviceId,
      registry,
      chain,
      origin: createOpOriginChecker(registry),
      now: () => NOW,
    }
  }
  const at = (ms: number, deviceId = bId) => encodeHlc({ ms, c: 0, deviceId })
  let seq = 0
  const fromB = (payload: OpPayload, header: Parameters<typeof sealedOp>[2] = {}) =>
    sealedOp(b, payload, { deviceSeq: ++seq, ...header })
  const batch = (ops: Op[], firstSeq = 1) => ({
    firstSeq,
    lastSeq: firstSeq + ops.length - 1,
    ops,
  })
  return { a, b, bId, devices, depsFor, at, fromB, batch }
}

describe("applyBatches", () => {
  it("writes winning synced fields, keeps unknown ones aside, and moves the cursor and clock", async () => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    const op = await fromB(
      {
        t: "sessions",
        id: "s1",
        k: "upsert",
        f: { title: ["Plan", at(4_000)], workingDir: ["/elsewhere", at(4_000)] },
        u: { future: [42, at(4_000)], ["constructor"]: [12, at(4_000)] satisfies ClockedValue },
      },
      { hlc: { ms: 4_000, c: 0 } }
    )
    const result = await applyBatches(await depsFor(), [batch([op], 3)])

    expect(result).toEqual({ applied: 1, parked: 0, tables: new Set(["sessions"]) })
    expect(await a.db.sessions.get("s1")).toEqual({ id: "s1", title: "Plan" })
    const clocks = await a.db.syncFieldClocks.get(["sessions", "s1"])
    expect(clocks).toMatchObject({
      fields: { title: at(4_000) },
      unknown: { future: [42, at(4_000)], ["constructor"]: [12, at(4_000)] },
    })
    expect(clocks!.fields.workingDir).toBeUndefined()
    expect(await a.db.accountSyncOutbox.count()).toBe(0)
    expect(((await a.db.accountSyncState.get("cursor")) as AccountSyncCursorState).serverSeq).toBe(
      3
    )
    const capture = (await a.db.accountSyncState.get("capture")) as AccountSyncCaptureState
    expect(capture.hlc!.ms).toBeGreaterThanOrEqual(4_000)
    closeAll(devices)
  })

  it("skips the ops this database pushed and a table this build does not sync, but moves past them", async () => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    await a.db.accountSyncState.put({
      id: "cursor",
      spaceId: TEST_SPACE,
      serverSeq: 0,
      deviceSeq: 1,
    })
    const own = await sealedOp(a, {
      t: "sessions",
      id: "mine",
      k: "upsert",
      f: { title: ["Mine", at(1_000, (await a.keys()).deviceId)] },
    })
    const unsynced = await fromB({
      t: "workflows",
      id: "w1",
      k: "upsert",
      f: { name: ["W", at(1_000)] },
    })
    const result = await applyBatches(await depsFor(), [batch([own, unsynced])])
    expect(result.applied).toBe(0)
    expect(await a.db.sessions.get("mine")).toBeUndefined()
    expect(((await a.db.accountSyncState.get("cursor")) as AccountSyncCursorState).serverSeq).toBe(
      2
    )
    closeAll(devices)
  })

  it("applies this device's own ops that this database did not push (S06)", async () => {
    const { a, devices, depsFor, at, batch } = await setup()
    const own = (id: string, deviceSeq: number) =>
      a
        .keys()
        .then((keys) =>
          sealedOp(
            a,
            { t: "sessions", id, k: "upsert", f: { title: [id, at(1_000, keys.deviceId)] } },
            { deviceSeq }
          )
        )
    // Emptied and joined again: ops 1 and 2 are from before, 3 is this database's.
    await a.db.accountSyncState.put({
      id: "cursor",
      spaceId: TEST_SPACE,
      serverSeq: 0,
      deviceSeq: 3,
      unsettledSeq: 2,
    })
    const ops = [await own("one", 1), await own("two", 2), await own("three", 3)]
    expect((await applyBatches(await depsFor(), [batch(ops)])).applied).toBe(2)
    expect((await a.db.sessions.toCollection().primaryKeys()).sort()).toEqual(["one", "two"])
    expect(await a.db.accountSyncState.get("cursor")).toMatchObject({
      serverSeq: 3,
      deviceSeq: 3,
      unsettledSeq: 2,
    })
    closeAll(devices)
  })

  it("deletes a row against older fields, and keeps it for a newer field, asking for a resend", async () => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    const deps = await depsFor()
    await applyBatches(deps, [
      batch([
        await fromB({
          t: "sessions",
          id: "old",
          k: "upsert",
          f: { title: ["Old", at(1_000)], updatedAt: [NOW + 60_000, at(1_000)] },
        }),
        await fromB({ t: "sessions", id: "new", k: "upsert", f: { title: ["New", at(3_000)] } }),
      ]),
    ])
    await applyBatches(deps, [
      batch(
        [
          await fromB({ t: "sessions", id: "old", k: "delete", at: at(2_000) }),
          await fromB({ t: "sessions", id: "new", k: "delete", at: at(2_000) }),
        ],
        3
      ),
    ])
    expect(await a.db.sessions.get("old")).toBeUndefined()
    expect(await a.db.syncTombstones.get(["sessions", "old"])).toMatchObject({
      table: "sessions",
      id: "old",
      // Past the row's own stamp, which a paired phone's cursor may already hold.
      deletedAt: NOW + 60_001,
    })
    expect(await a.db.syncFieldClocks.get(["sessions", "old"])).toMatchObject({
      fields: {},
      tombstone: at(2_000),
    })
    expect(await a.db.sessions.get("new")).toMatchObject({ title: "New" })
    expect(await a.db.accountSyncOutbox.get(["sessions", "new"])).toMatchObject({
      resend: true,
      deleted: false,
      mutationId: expect.any(String),
    })

    // An upsert older than the tombstone does not bring the row back; a newer one does.
    await applyBatches(deps, [
      batch(
        [
          await fromB({
            t: "sessions",
            id: "old",
            k: "upsert",
            f: { title: ["Stale", at(1_500)] },
          }),
          await fromB({ t: "sessions", id: "old", k: "upsert", f: { title: ["Back", at(2_500)] } }),
        ],
        5
      ),
    ])
    expect(await a.db.sessions.get("old")).toEqual({ id: "old", title: "Back" })

    // Skeleton-row guard (Q4): a partial upsert lacking required identity fields
    // (e.g. only `pinned: true`) must NOT resurrect a tombstoned session.
    await applyBatches(deps, [
      batch([await fromB({ t: "sessions", id: "old", k: "delete", at: at(3_000) })], 7),
    ])
    expect(await a.db.sessions.get("old")).toBeUndefined()
    await applyBatches(deps, [
      batch(
        [await fromB({ t: "sessions", id: "old", k: "upsert", f: { pinned: [true, at(3_500)] } })],
        8
      ),
    ])
    expect(await a.db.sessions.get("old")).toBeUndefined()
    // Once a full resend arrives containing the required `title`, resurrection succeeds.
    await applyBatches(deps, [
      batch(
        [
          await fromB({
            t: "sessions",
            id: "old",
            k: "upsert",
            f: { title: ["Complete", at(3_600)], pinned: [true, at(3_600)] },
          }),
        ],
        9
      ),
    ])
    expect(await a.db.sessions.get("old")).toEqual({
      id: "old",
      title: "Complete",
      pinned: true,
    })
    closeAll(devices)
  })

  it("passes over ops of a class this device switched off, moving past them", async () => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    const capture = (await a.db.accountSyncState.get("capture")) as AccountSyncCaptureState
    await a.db.accountSyncState.put({ ...capture, classes: { content: false, settings: true } })
    const result = await applyBatches(await depsFor(), [
      batch([
        await fromB({ t: "sessions", id: "s1", k: "upsert", f: { title: ["T", at(1_000)] } }),
        await fromB({
          t: "settings",
          id: "profile",
          k: "upsert",
          f: { value: [{ displayName: "Ada" }, at(1_000)] },
        }),
      ]),
    ])
    expect(result).toEqual({ applied: 1, parked: 0, tables: new Set(["settings"]) })
    expect(await a.db.sessions.get("s1")).toBeUndefined()
    expect(((await a.db.accountSyncState.get("cursor")) as AccountSyncCursorState).serverSeq).toBe(
      2
    )
    closeAll(devices)
  })

  it("applies shared settings keys to the settings row and ignores every other key", async () => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    await applyBatches(await depsFor(), [
      batch([
        await fromB({
          t: "settings",
          id: "profile",
          k: "upsert",
          f: { value: [{ displayName: "Ada" }, at(1_000)] },
        }),
        await fromB({
          t: "settings",
          id: "gitSettings",
          k: "upsert",
          f: { value: [{ x: 1 }, at(1_000)] },
        }),
      ]),
    ])
    const row = (await a.db.settings.get("singleton")) as unknown as Record<string, unknown>
    expect(row.profile).toEqual({ displayName: "Ada" })
    expect(row.gitSettings).toBeUndefined()
    expect(row.updatedAt).toBe(NOW)
    closeAll(devices)
  })

  it("merges a key merged by property one property at a time, by clock", async () => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    const aId = (await a.keys()).deviceId
    await a.db.settings.put({
      id: "singleton",
      profile: { displayName: "Ada", bio: "mine" },
    } as never)
    // This device's own bio edit is newer than anything below.
    await a.db.syncFieldClocks.put({
      table: "settings",
      rowId: "profile",
      fields: {
        "value.displayName": encodeHlc({ ms: 1_000, c: 0, deviceId: aId }),
        "value.bio": encodeHlc({ ms: 9_000, c: 0, deviceId: aId }),
      },
    })
    await applyBatches(await depsFor(), [
      batch([
        await fromB({
          t: "settings",
          id: "profile",
          k: "upsert",
          f: {
            "value.displayName": ["Grace", at(2_000)],
            "value.bio": ["theirs", at(3_000)],
            "value.pronouns": ["she/her", at(2_000)],
          },
        }),
      ]),
    ])
    const row = (await a.db.settings.get("singleton")) as unknown as Record<string, unknown>
    expect(row.profile).toEqual({ displayName: "Grace", bio: "mine", pronouns: "she/her" })
    expect((await a.db.syncFieldClocks.get(["settings", "profile"]))!.fields).toEqual({
      "value.displayName": at(2_000),
      "value.bio": encodeHlc({ ms: 9_000, c: 0, deviceId: aId }),
      "value.pronouns": at(2_000),
    })
    // A device on the older schema writes the whole profile: what it lacks is
    // removed as of its clock, but not this device's newer bio.
    await applyBatches(await depsFor(), [
      batch(
        [
          await fromB(
            {
              t: "settings",
              id: "profile",
              k: "upsert",
              f: { value: [{ displayName: "Old client" }, at(4_000)] },
            },
            { schemaVer: 2 }
          ),
        ],
        2
      ),
    ])
    expect(
      ((await a.db.settings.get("singleton")) as never as { profile: unknown }).profile
    ).toEqual({
      displayName: "Old client",
      bio: "mine",
    })
    closeAll(devices)
  })

  it("avoids decoding future schema ops and drains eligible ops in bounded pages", async () => {
    const { a, devices, depsFor, at, fromB } = await setup()
    try {
      const deps = await depsFor()
      const future = await fromB(
        { t: "sessions", id: "future", k: "upsert", f: { title: ["Future", at(1_000)] } },
        { schemaVer: SYNC_SCHEMA_VERSION + 1 }
      )
      const inbox = a.db.accountSyncInbox
      await inbox.bulkPut(
        Array.from({ length: 1600 }, (_, i) => ({
          serverSeq: i + 1,
          receivedAt: NOW,
          reason: "schema" as const,
          op: future,
        }))
      )
      const reads = jest.fn()
      inbox.hook("reading", (row) => {
        reads(row?.serverSeq)
        return row
      })
      for (let i = 0; i < 3; i++) expect((await replayInbox(deps)).applied).toBe(0)
      expect(reads).not.toHaveBeenCalled()
      const pages = jest.spyOn(inbox, "bulkGet")
      const known = await Promise.all(
        [1, 2].map((schemaVer) =>
          fromB(
            { t: "sessions", id: "known", k: "upsert", f: { title: ["Known", at(1_000)] } },
            { schemaVer }
          )
        )
      )
      await inbox.bulkPut(
        Array.from({ length: 505 }, (_, i) => ({
          serverSeq: 1601 + i,
          receivedAt: NOW,
          reason: "schema" as const,
          op: known[i % 2]!,
        }))
      )
      await replayInbox(deps)
      expect(await inbox.count()).toBe(1600)
      expect(pages.mock.calls.flatMap(([ids]) => ids)).toEqual(
        Array.from({ length: 505 }, (_, i) => 1601 + i)
      )
      expect(pages.mock.calls.every(([ids]) => ids.length <= 250)).toBe(true)
    } finally {
      closeAll(devices)
    }
  })

  it("parks ops from a newer schema or a newer epoch, and replays them once it can", async () => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    const before = await depsFor()
    const future = await fromB(
      { t: "sessions", id: "future", k: "upsert", f: { title: ["Future", at(1_000)] } },
      { schemaVer: SYNC_SCHEMA_VERSION + 1 }
    )
    await rotateKeys(a.context, await a.keys())
    __clearAccountSyncKeyCache()
    const rotated = await fromB({
      t: "sessions",
      id: "rotated",
      k: "upsert",
      f: { title: ["R", at(1_000)] },
    })
    expect(rotated.epoch).toBe(before.registry.state.epoch + 1)

    expect(await applyBatches(before, [batch([future, rotated])])).toMatchObject({
      applied: 0,
      parked: 2,
    })
    expect(await parkedCounts(a.db)).toEqual({ schema: 1, key: 1 })
    expect(((await a.db.accountSyncState.get("cursor")) as AccountSyncCursorState).serverSeq).toBe(
      2
    )

    // Still on the old list: nothing to replay yet.
    expect((await replayInbox(before)).applied).toBe(0)
    const replayed = await replayInbox(await depsFor())
    expect(replayed).toEqual({ applied: 1, parked: 0, tables: new Set(["sessions"]) })
    expect(await a.db.sessions.get("rotated")).toMatchObject({ title: "R" })
    expect(await parkedCounts(a.db)).toEqual({ schema: 1, key: 0 })
    closeAll(devices)
  })

  it("refuses a malformed op and a signed op that does not decrypt, writing nothing", async () => {
    const { a, b, devices, depsFor, at, fromB, batch } = await setup()
    const deps = await depsFor()
    const good = await fromB({
      t: "sessions",
      id: "s1",
      k: "upsert",
      f: { title: ["T", at(1_000)] },
    })
    await expect(
      applyBatches(deps, [batch([good, { nope: true } as never])])
    ).rejects.toBeInstanceOf(OpIntegrityError)

    const other = await fromB({
      t: "sessions",
      id: "s2",
      k: "upsert",
      f: { title: ["U", at(1_000)] },
    })
    const { sig: _sig, ...unsigned } = good
    const garbled = await signOp((await b.keys()).sign.privateKey, TEST_SPACE, {
      ...unsigned,
      ct: other.ct,
    })
    await expect(applyBatches(deps, [batch([garbled])])).rejects.toBeInstanceOf(OpIntegrityError)

    expect(await a.db.sessions.count()).toBe(0)
    expect(await a.db.accountSyncState.get("cursor")).toBeUndefined()
    closeAll(devices)
  })
})

it("does not lose personal marks to a newer offline reaction metadata update", async () => {
  const { a, devices, depsFor, at, fromB, batch } = await setup()
  try {
    const personalMarks = [
      { person: { kind: "local-person" }, source: "google-docs", markedAt: 10 },
    ]
    await a.db.messages.put({
      id: "marked",
      sessionId: "s",
      role: "assistant",
      parts: [],
      metadata: { personalMarks, personalMarkVersion: 1 },
      createdAt: 1,
    })
    await a.db.syncFieldClocks.put({
      table: "messages",
      rowId: "marked",
      fields: { metadata: at(7000) },
    })
    const op = await fromB({
      t: "messages",
      id: "marked",
      k: "upsert",
      f: { metadata: [{ reactions: [{ emoji: "ok" }] }, at(8000)] },
    })
    await applyBatches(await depsFor(), [batch([op])])
    expect((await a.db.messages.get("marked"))?.metadata).toEqual({
      personalMarks,
      personalMarkVersion: 1,
      reactions: [{ emoji: "ok" }],
    })
  } finally {
    closeAll(devices)
  }
})

it("joins personal marks even when their metadata clock loses to a newer local reaction", async () => {
  const { a, devices, depsFor, at, fromB, batch } = await setup()
  try {
    await a.db.messages.put({
      id: "joined",
      sessionId: "s",
      role: "assistant",
      parts: [],
      metadata: { reactions: [{ emoji: "newer", actorIds: ["local"] }] },
      createdAt: 1,
    })
    await a.db.syncFieldClocks.put({
      table: "messages",
      rowId: "joined",
      fields: { metadata: at(8000) },
    })
    const personalMarks = [
      { person: { kind: "local-person" }, source: "google-docs", markedAt: 10 },
    ]
    const op = await fromB({
      t: "messages",
      id: "joined",
      k: "upsert",
      f: { metadata: [{ personalMarks, personalMarkVersion: 1 }, at(7000)] },
    })
    await applyBatches(await depsFor(), [batch([op])])
    expect((await a.db.messages.get("joined"))?.metadata).toEqual({
      personalMarks,
      reactions: [{ emoji: "newer", actorIds: ["local"] }],
    })
  } finally {
    closeAll(devices)
  }
})

it.each([undefined, { note: "legacy" }])(
  "keeps existing legacy classification and carries a new synced version (%j)",
  async (metadata) => {
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    try {
      await a.db.messages.put({
        id: "legacy-synced-version",
        sessionId: "s",
        role: "assistant",
        parts: [],
        createdAt: 1,
        metadata,
      })
      await a.db.syncFieldClocks.put({
        table: "messages",
        rowId: "legacy-synced-version",
        fields: { metadata: at(7000) },
      })
      const existing = await fromB({
        t: "messages",
        id: "legacy-synced-version",
        k: "upsert",
        f: { metadata: [{ personalMarkVersion: 1 }, at(8000)] },
      })
      const fresh = await fromB({
        t: "messages",
        id: "new-synced-version",
        k: "upsert",
        f: { metadata: [{ personalMarkVersion: 1 }, at(8000)] },
      })
      await applyBatches(await depsFor(), [batch([existing, fresh])])
      expect((await a.db.messages.get("legacy-synced-version"))?.metadata ?? {}).not.toHaveProperty(
        "personalMarkVersion"
      )
      expect((await a.db.messages.get("new-synced-version"))?.metadata?.personalMarkVersion).toBe(1)
    } finally {
      closeAll(devices)
    }
  }
)

describe("the search index of messages another device changed (S01)", () => {
  const message = (id: string, text: string, at: (ms: number) => string): OpPayload => ({
    t: "messages",
    id,
    k: "upsert",
    f: {
      sessionId: ["s1", at(1_000)],
      role: ["user", at(1_000)],
      parts: [[{ type: "text", text }], at(1_000)],
      createdAt: [1_000, at(1_000)],
    },
  })

  it("drops a deleted message for good and finds a new one, in the open database", async () => {
    __resetSearchIndexerForTesting()
    const { a, devices, depsFor, at, fromB, batch } = await setup()
    // The index follows the open database, so this device's rows live there.
    __enableDbRuntimeForTesting()
    const db = getDb()
    await armCapture(db, (await a.keys()).deviceId)
    const deps = { ...(await depsFor()), db }
    await db.sessions.put({ id: "s1", title: "Chat", createdAt: 1, updatedAt: 1 } as never)
    await db.chatSearchState.put({
      id: "singleton",
      oldestProjectedAt: 0,
      oldestProjectedId: "",
      complete: true,
      updatedAt: 1,
    })
    const found = async (query: string) => {
      await drainSearchIndex(undefined, { backfill: false })
      return (await searchChatHistory({ query })).results.map((hit) => hit.messageId)
    }
    await applyBatches(deps, [
      batch([await fromB(message("m1", "kestrel", at)), await fromB(message("m2", "heron", at))]),
    ])
    expect(await found("kestrel")).toEqual(["m1"])
    expect(await found("heron")).toEqual(["m2"])

    const deletion = await fromB({ t: "messages", id: "m1", k: "delete", at: at(2_000) })
    await applyBatches(deps, [batch([deletion], 3)])
    // Gone from disk before any drain ran, and from what this window had loaded after it.
    expect(await db.chatSearchText.toCollection().primaryKeys()).toEqual(["m2"])
    expect(await found("kestrel")).toEqual([])
    __resetSearchIndexerForTesting()
    invalidateResidentCorpus()
    closeAll(devices)
  })
})
