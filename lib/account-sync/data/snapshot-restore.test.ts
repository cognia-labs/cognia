import "fake-indexeddb/auto"

import { encodeHlc } from "@cognia/sync-protocol"

import { rotateKeys } from "../enrollment/manage"
import { TEST_SPACE, testServer } from "../enrollment/test-support"
import type { FakeSyncServer } from "../testing/fake-sync-server"
import { __clearAccountSyncKeyCache } from "../vault-store"
import { applyClasses } from "./join"
import type { RestoreProgress } from "./snapshot-restore"
import { restoreFromSnapshot } from "./snapshot-restore"
import { produceSnapshot } from "./snapshot-producer"
import { signSnapshotManifest } from "./snapshot-format"
import { SYNC_SCHEMA_VERSION } from "./tables"
import { closeAll, syncedDevices, verifiedKeys, type SyncDevice } from "./test-support"

jest.mock("@cognia/logging", () => {
  const actual = jest.requireActual("@cognia/logging")
  return { ...actual, loggers: { ...actual.loggers, sync: { warn: jest.fn() } } }
})

beforeEach(() => __clearAccountSyncKeyCache())
afterEach(() => jest.restoreAllMocks())

const session = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: `Title ${id}`, createdAt: 1, updatedAt: 1, ...extra }) as never

async function pair() {
  const server = testServer({ snapshotTailOps: 1 })
  const { devices } = await syncedDevices(["a", "b"], server)
  return { server, devices, a: devices[0] as SyncDevice, b: devices[1] as SyncDevice }
}

async function snapshotOf(device: SyncDevice, chunkBytes?: number) {
  const { keys, registry, chain } = await verifiedKeys(device)
  const manifest = await produceSnapshot({
    db: device.db,
    api: device.context.api,
    device: keys,
    registry,
    chain,
    spaceId: TEST_SPACE,
    now: Date.now,
    chunkBytes,
  })
  if (!manifest) throw new Error("no snapshot was made")
  return manifest
}

/** Writes `ids` on `device`, pushes them and snapshots the account. */
async function generation(device: SyncDevice, ids: readonly string[], chunkBytes?: number) {
  await device.db.sessions.bulkPut(ids.map((id) => session(id)))
  await device.round()
  return snapshotOf(device, chunkBytes)
}

const restoreOn = async (
  device: SyncDevice,
  onProgress?: (progress: RestoreProgress | null) => void
) => {
  const { keys, registry, chain } = await verifiedKeys(device)
  return restoreFromSnapshot({
    db: device.db,
    api: device.context.api,
    device: keys,
    registry,
    chain,
    spaceId: TEST_SPACE,
    now: Date.now,
    onProgress,
  })
}

const chunkReads = (server: FakeSyncServer) =>
  server.calls.filter((call) => /^GET \/snapshots\/.*\/chunks\//.test(call))
const ids = async (device: SyncDevice) =>
  ((await device.db.sessions.toCollection().primaryKeys()) as string[]).sort()
const cursor = (device: SyncDevice) => device.db.accountSyncState.get("cursor")

function damage(server: FakeSyncServer, snapshot: number, chunk: number): void {
  const bytes = server.snapshots[snapshot]!.chunks[chunk]!
  bytes[bytes.length - 1]! ^= 1
}

describe("restoring a snapshot in a round", () => {
  it("gives a new device the account from the snapshot and only the later ops from the log", async () => {
    const { server, devices, a, b } = await pair()
    await generation(a, ["s1", "s2"])
    await generation(a, ["s3"])
    await a.db.sessions.put(session("s4"))
    await a.round()
    // The log no longer starts at the beginning.
    expect(server.batches[0]!.firstSeq).toBeGreaterThan(1)

    const result = await b.round()
    expect([...result.tables]).toEqual(["sessions"])
    expect(await ids(b)).toEqual(["s1", "s2", "s3", "s4"])
    expect(await b.db.sessions.get("s1")).toMatchObject({ title: "Title s1" })
    expect(await cursor(b)).toMatchObject({ serverSeq: server.batches.at(-1)!.lastSeq })
    expect(await b.db.accountSyncState.get("restore")).toBeUndefined()
    // What it took in is not its own to send.
    expect(await b.db.accountSyncOutbox.count()).toBe(0)
    closeAll(devices)
  })

  it("brings back a device whose next ops are gone, merging by clock and dropping only what was deleted", async () => {
    const { server, devices, a, b } = await pair()
    await a.db.sessions.bulkPut([
      session("kept"),
      session("edited"),
      session("deleted"),
      session("deleted-but-edited-here"),
    ])
    await a.round()
    await b.round()
    await b.db.sessions.update("kept", { workingDir: "/Users/b/work" })

    // While b is away: an edit, two deletes, and two snapshots.
    await a.db.sessions.update("edited", { title: "From a" })
    await a.db.sessions.bulkDelete(["deleted", "deleted-but-edited-here"])
    await a.round()
    await snapshotOf(a)
    await generation(a, ["new-on-a"])
    // And offline on b, later than a's deletes:
    await b.db.sessions.update("deleted-but-edited-here", { title: "Still needed" })
    await b.db.sessions.put(session("new-on-b"))

    await b.round()
    expect(server.calls.filter((call) => call === "GET /snapshots").length).toBeGreaterThan(0)
    expect(await ids(b)).toEqual([
      "deleted-but-edited-here",
      "edited",
      "kept",
      "new-on-a",
      "new-on-b",
    ])
    expect(await b.db.sessions.get("edited")).toMatchObject({ title: "From a" })
    expect((await b.db.sessions.get("kept"))?.workingDir).toBe("/Users/b/work")
    // The row that outlived its delete goes up whole, for a to rebuild.
    await b.round()
    await a.round()
    expect(await a.db.sessions.get("deleted-but-edited-here")).toMatchObject({
      title: "Still needed",
      createdAt: 1,
    })
    expect(await ids(a)).toEqual(await ids(b))
    closeAll(devices)
  })

  it("goes on where an interrupted restore stopped, even if a newer snapshot exists by then", async () => {
    const { server, devices, a, b } = await pair()
    const many = Array.from({ length: 40 }, (_, index) => `s${String(index).padStart(2, "0")}`)
    const manifest = await generation(a, many, 1_500)
    expect(manifest.chunks.length).toBeGreaterThan(4)
    const api = b.context.api
    const read = api.snapshotChunk.bind(api)
    const flaky = jest.spyOn(api, "snapshotChunk").mockImplementation(async (...args) => {
      if (args[2] === 3) throw new Error("the network went away")
      return read(...args)
    })
    await expect(b.round()).rejects.toThrow("the network went away")
    expect(await b.db.accountSyncState.get("restore")).toMatchObject({
      snapshotId: manifest.snapshotId,
      nextChunk: 3,
    })
    // Not caught up, and it knows: the cursor has not moved.
    expect((await cursor(b)) ?? { serverSeq: 0 }).toMatchObject({ serverSeq: 0 })
    expect((await ids(b)).length).toBeGreaterThan(0)

    await generation(a, ["later"], 1_500)
    flaky.mockImplementation(read)
    server.calls.length = 0
    const progress: (RestoreProgress | null)[] = []
    const outcome = await restoreOn(b, (step) => progress.push(step))
    expect(outcome.kind).toBe("restored")
    expect(chunkReads(server)).toHaveLength(manifest.chunks.length - 3)
    expect(progress[0]).toEqual({ done: 3, total: manifest.chunks.length })
    expect(progress.at(-1)).toBeNull()
    await b.round()
    expect(await ids(b)).toEqual([...many, "later"].sort())
    closeAll(devices)
  })

  it("starts over when a class switched on asks for what was passed over", async () => {
    const { devices, a, b } = await pair()
    await a.db.settings.put({ id: "singleton", theme: "dark" } as never)
    await generation(a, ["s1"], 200)
    const target = {
      db: b.db,
      spaceId: TEST_SPACE,
      deviceId: (await b.keys()).deviceId,
      now: Date.now,
    }
    await applyClasses(target, { content: true, settings: false })
    const api = b.context.api
    const read = api.snapshotChunk.bind(api)
    jest.spyOn(api, "snapshotChunk").mockImplementationOnce(async (...args) => {
      const bytes = await read(...args)
      await applyClasses(target, { content: true, settings: true })
      return bytes
    })
    await b.round({ pullOnly: true })
    expect(await ids(b)).toEqual(["s1"])
    expect(await b.db.settings.get("singleton")).toMatchObject({ theme: "dark" })
    closeAll(devices)
  })

  it("falls back to the snapshot before a damaged one, and to the log when both are", async () => {
    const { server, devices, a, b } = await pair()
    await generation(a, ["s1"])
    await generation(a, ["s2"])
    damage(server, 0, 0)
    await b.round()
    expect(await ids(b)).toEqual(["s1", "s2"])
    closeAll(devices)

    // One snapshot, damaged: the log is still whole.
    const second = await pair()
    await generation(second.a, ["s1"])
    damage(second.server, 0, 0)
    await second.b.round()
    expect(await ids(second.b)).toEqual(["s1"])
    closeAll(second.devices)
  })

  it("takes the snapshot before one the service has lost a part of", async () => {
    const { server, devices, a, b } = await pair()
    await generation(a, ["s1"])
    await generation(a, ["s2"])
    server.snapshots[0]!.chunks = []
    await b.round()
    expect(await ids(b)).toEqual(["s1", "s2"])
    closeAll(devices)
  })

  it("says why it cannot go on when every snapshot is damaged and the log is trimmed", async () => {
    const { server, devices, a, b } = await pair()
    await generation(a, ["s1"])
    await generation(a, ["s2"])
    damage(server, 0, 0)
    damage(server, 1, 0)
    await expect(b.round()).rejects.toThrow("not the one that was signed")
    expect((await cursor(b)) ?? { serverSeq: 0 }).toMatchObject({ serverSeq: 0 })
    closeAll(devices)
  })

  it("does not take a newer build's snapshot, and asks for an update once nothing else is left", async () => {
    const { server, devices, a, b } = await pair()
    await generation(a, ["s1"])
    const newer = async (index: number) => {
      const { sig: _sig, ...unsigned } = server.snapshots[index]!.manifest
      server.snapshots[index]!.manifest = await signSnapshotManifest(await a.keys(), {
        ...unsigned,
        schemaVer: SYNC_SCHEMA_VERSION + 1,
      })
    }
    await newer(0)
    await b.round()
    expect(await ids(b)).toEqual(["s1"])

    await generation(a, ["s2"])
    await newer(0)
    await b.db.accountSyncState.put({
      id: "cursor",
      spaceId: TEST_SPACE,
      serverSeq: 0,
      deviceSeq: 0,
    })
    await expect(b.round()).rejects.toMatchObject({ code: "client_too_old" })
    closeAll(devices)
  })

  it("opens a snapshot sealed under a key from before a rotation", async () => {
    const { devices, a, b } = await pair()
    await generation(a, ["s1"])
    await rotateKeys(a.context, await a.keys())
    expect((await restoreOn(b)).kind).toBe("restored")
    expect(await ids(b)).toEqual(["s1"])
    closeAll(devices)
  })

  it("drops the parked ops the snapshot covers", async () => {
    const { devices, a, b } = await pair()
    await generation(a, ["s1"])
    await b.db.accountSyncInbox.put({
      serverSeq: 1,
      op: { schemaVer: SYNC_SCHEMA_VERSION + 1 } as never,
      reason: "schema",
      receivedAt: 1,
    })
    expect((await restoreOn(b)).kind).toBe("restored")
    expect(await b.db.accountSyncInbox.count()).toBe(0)
    closeAll(devices)
  })

  it("never deletes a row for being absent from the snapshot", async () => {
    const { devices, a, b } = await pair()
    await generation(a, ["s1"])
    // A row b holds with only a's clocks, which a snapshot by a does not have.
    const clock = encodeHlc({ ms: 5, c: 0, deviceId: (await a.keys()).deviceId })
    await b.db.sessions.put(session("only-here"))
    await b.db.syncFieldClocks.put({
      table: "sessions",
      rowId: "only-here",
      fields: { title: clock },
    })
    await b.db.accountSyncOutbox.clear()
    await restoreOn(b)
    expect(await ids(b)).toEqual(["only-here", "s1"])
    closeAll(devices)
  })
})
