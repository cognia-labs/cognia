import "fake-indexeddb/auto"

import { encodeHlc, type OpPayload } from "@cognia/sync-protocol"

import { TEST_SPACE, testServer } from "../enrollment/test-support"
import type { FakeSyncServer } from "../testing/fake-sync-server"
import { __clearAccountSyncKeyCache } from "../vault-store"
import { CursorMovedError } from "./binding"
import { applyClasses, replaceWithAccount } from "./join"
import { produceSnapshot } from "./snapshot-producer"
import { verifiedSnapshotCipher } from "./snapshot-format"
import { SYNC_SCHEMA_VERSION } from "./tables"
import { closeAll, settleAll, syncedDevices, verifiedKeys, type SyncDevice } from "./test-support"
import type { AccountSyncCursorState } from "./types"

beforeEach(() => __clearAccountSyncKeyCache())
afterEach(() => jest.restoreAllMocks())

const session = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: `Title ${id}`, createdAt: 1, updatedAt: 1, ...extra }) as never

async function producer(names: readonly string[] = ["a"]) {
  const server = testServer({ snapshotTailOps: 1 })
  const { devices } = await syncedDevices(names, server)
  return { server, devices, a: devices[0] as SyncDevice }
}

async function produce(
  device: SyncDevice,
  options: { chunkBytes?: number; signal?: AbortSignal } = {}
) {
  const { keys, registry, chain } = await verifiedKeys(device)
  return produceSnapshot({
    db: device.db,
    api: device.context.api,
    device: keys,
    registry,
    chain,
    spaceId: TEST_SPACE,
    now: () => 777,
    ...options,
  })
}

/** What the newest snapshot holds, opened as another device would. */
async function contents(server: FakeSyncServer, device: SyncDevice): Promise<OpPayload[][]> {
  const { registry, chain } = await verifiedKeys(device)
  const { manifest, chunks } = server.snapshots[0]!
  const cipher = await verifiedSnapshotCipher(manifest, registry, chain)
  return Promise.all(
    chunks.map((bytes, index) => cipher.open(index, manifest.chunks[index]!, bytes))
  )
}

const target = async (device: SyncDevice) => ({
  db: device.db,
  spaceId: TEST_SPACE,
  deviceId: (await device.keys()).deviceId,
  now: Date.now,
})

describe("produceSnapshot", () => {
  it("writes every synced row, delete and setting in bounded chunks, and what they cover", async () => {
    const { server, devices, a } = await producer()
    await a.db.sessions.bulkPut(
      Array.from({ length: 230 }, (_, index) => session(`s${String(index).padStart(3, "0")}`))
    )
    await a.db.sessions.update("s000", { workingDir: "/Users/a/private" })
    await a.db.sessions.delete("s001")
    await a.db.sessions.delete("s002")
    await a.db.sessions.put(session("s002", { title: "Back again" }))
    await a.db.characters.bulkPut([
      { id: "mine", name: "Editor", isBuiltIn: false, createdAt: 1, updatedAt: 1 },
      { id: "builtin", name: "Built in", isBuiltIn: true, createdAt: 1, updatedAt: 1 },
    ] as never)
    await a.db.settings.put({ id: "singleton", theme: "dark", gitSettings: { a: 1 } } as never)
    await a.round()

    const manifest = (await produce(a, { chunkBytes: 4_000 }))!
    const cursor = (await a.db.accountSyncState.get("cursor")) as AccountSyncCursorState
    expect(manifest).toMatchObject({
      spaceId: TEST_SPACE,
      upToSeq: cursor.serverSeq,
      epoch: 1,
      // Nothing in it needs a newer reader than the first schema.
      schemaVer: 1,
      createdBy: (await a.keys()).deviceId,
      createdAt: 777,
    })
    expect(server.snapshots.map((snapshot) => snapshot.manifest)).toEqual([manifest])
    const chunks = await contents(server, a)
    expect(chunks.length).toBeGreaterThan(5)
    const payloads = chunks.flat()
    const of = (id: string) => payloads.filter((payload) => payload.id === id)
    expect(new Set(payloads.filter((p) => p.t === "sessions").map((p) => p.id)).size).toBe(230)
    expect(of("s001")).toEqual([{ t: "sessions", id: "s001", k: "delete", at: expect.any(String) }])
    // Deleted and written again: both, so the delete still reaches older copies.
    expect(of("s002").map((payload) => payload.k)).toEqual(["delete", "upsert"])
    expect(of("s002")[1]).toMatchObject({ f: { title: ["Back again", expect.any(String)] } })
    expect(of("s000")[0]).not.toHaveProperty("f.workingDir")
    expect(of("mine")).toHaveLength(1)
    expect(of("builtin")).toEqual([])
    expect(of("theme")[0]).toMatchObject({
      t: "settings",
      f: { value: ["dark", expect.any(String)] },
    })
    expect(of("gitSettings")).toEqual([])
    closeAll(devices)
  })

  it("keeps fields a newer build wrote", async () => {
    const { server, devices, a } = await producer()
    await a.db.sessions.put(session("s1"))
    await a.round()
    const hlc = encodeHlc({ ms: 5, c: 0, deviceId: (await a.keys()).deviceId })
    await a.db.syncFieldClocks.update(["sessions", "s1"], { unknown: { mood: ["calm", hlc] } })
    const manifest = await produce(a)
    expect((await contents(server, a)).flat()[0]).toMatchObject({ u: { mood: ["calm", hlc] } })
    expect(manifest?.schemaVer).toBe(SYNC_SCHEMA_VERSION)
    closeAll(devices)
  })

  it("needs as new a reader as the one row that asks for the newest", async () => {
    const { devices, a } = await producer()
    const preset = (extra: Record<string, unknown> = {}) =>
      ({ id: "p1", name: "Terse", content: "Be brief", ...extra }) as never
    await a.db.sessions.put(session("s1"))
    await a.db.promptPresets.put(preset())
    await a.round()
    expect((await produce(a))?.schemaVer).toBe(4)
    await a.db.promptPresets.put(preset({ providerId: "openai" }))
    await a.round()
    expect((await produce(a))?.schemaVer).toBe(5)
    await a.db.promptPresets.delete("p1")
    await a.round()
    // Its delete is all that is left of it.
    expect((await produce(a))?.schemaVer).toBe(4)
    closeAll(devices)
  })

  it("speaks for the account only when this device holds all of it", async () => {
    const { server, devices, a } = await producer(["a", "b"])
    // Nothing pulled yet.
    expect(await produce(a)).toBeNull()
    await a.db.sessions.put(session("s1"))
    await settleAll(devices)

    const capture = (await a.db.accountSyncState.get("capture"))!
    await a.db.accountSyncState.put({ ...capture, seedPending: true } as never)
    expect(await produce(a)).toBeNull()
    await a.db.accountSyncState.put(capture)

    await a.db.accountSyncInbox.put({
      serverSeq: 9,
      op: {} as never,
      reason: "schema",
      receivedAt: 1,
    })
    expect(await produce(a)).toBeNull()
    await a.db.accountSyncInbox.clear()

    await applyClasses(await target(a), { content: true, settings: false })
    expect(await produce(a)).toBeNull()
    // Back on, but the account's settings are not pulled again yet.
    await applyClasses(await target(a), { content: true, settings: true })
    expect(await produce(a)).toBeNull()
    expect(server.calls.filter((call) => call === "POST /snapshots")).toEqual([])
    await a.round()
    expect(await produce(a)).not.toBeNull()
    closeAll(devices)
  })

  it("commits nothing when the database is emptied or its engine stops meanwhile", async () => {
    const { server, devices, a } = await producer()
    await a.db.sessions.bulkPut(Array.from({ length: 150 }, (_, index) => session(`s${index}`)))
    await a.round()
    const api = a.context.api
    const upload = api.uploadSnapshotChunk.bind(api)
    const once = jest.spyOn(api, "uploadSnapshotChunk")
    once.mockImplementationOnce(async (...args) => {
      await upload(...args)
      await replaceWithAccount(await target(a))
    })
    await expect(produce(a, { chunkBytes: 2_000 })).rejects.toBeInstanceOf(CursorMovedError)
    expect(server.snapshots).toEqual([])

    await a.round()
    const abort = new AbortController()
    once.mockImplementationOnce(async (...args) => {
      await upload(...args)
      abort.abort()
    })
    await expect(produce(a, { chunkBytes: 2_000, signal: abort.signal })).rejects.toThrow(
      /no longer syncs/
    )
    expect(server.snapshots).toEqual([])
    closeAll(devices)
  })

  it("leaves out a row past what the service stores, and nothing else", async () => {
    const { server, devices, a } = await producer()
    await a.db.sessions.bulkPut([session("s1"), session("s3")])
    await a.round()
    // Random text does not compress: about 17 MiB sealed.
    const noise = Array.from({ length: 18 }, () => {
      const bytes = new Uint32Array(16_384)
      return Array.from({ length: 16 }, () =>
        String.fromCharCode(...crypto.getRandomValues(bytes).map((n) => 0x20 + (n % 0x5e)))
      ).join("")
    }).join("")
    await a.db.sessions.put(session("s2", { title: noise.repeat(5) }))
    await produce(a)
    const ids = (await contents(server, a)).flat().map((payload) => payload.id)
    expect(ids).toContain("s1")
    expect(ids).toContain("s3")
    expect(ids).not.toContain("s2")
    closeAll(devices)
  })
})
