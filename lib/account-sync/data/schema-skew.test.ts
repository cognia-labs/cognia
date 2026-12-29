/**
 * One account on builds of different sync schemas (protocol §9, ADR-0284).
 *
 * An older build is this build reading an older table: the same code with the
 * fields, tables and settings keys that came later taken out. It must keep up
 * with everything it can read, hold back the rest without making partial rows,
 * and end up, once updated, with what a device that was never behind has.
 */

import "fake-indexeddb/auto"

import { decryptOpPayload, opKey, type OpPayload } from "@cognia/sync-protocol"

import { TEST_SPACE, testServer } from "../enrollment/test-support"
import { __clearAccountSyncKeyCache } from "../vault-store"
import { parkedCounts } from "./applier"
import { produceSnapshot } from "./snapshot-producer"
import type * as Tables from "./tables"
import { closeAll, syncedDevices, verifiedKeys, type SyncDevice } from "./test-support"

let mockBuild = Infinity
/** References that stayed on the device before their tables synced. */
const mockOnceLocal = ["projectId", "folderId", "activePresetId"]

jest.mock("./tables", () => {
  const actual = jest.requireActual<typeof Tables>("./tables")
  const { SYNC_SCHEMA_VERSION, TABLE_POLICIES, SYNCED_TABLES } = actual
  const tables = () =>
    SYNCED_TABLES.filter((table) => actual.tableSchemaVersion(table) <= mockBuild)
  const fieldsOf = (table: Tables.TablePolicy["table"]) => {
    const fields: Record<string, Tables.FieldPolicy> = {}
    for (const [name, policy] of Object.entries(TABLE_POLICIES[table].fields)) {
      if (typeof policy !== "number" || policy <= mockBuild) fields[name] = policy
      else if (mockOnceLocal.includes(name)) fields[name] = "local"
    }
    return fields
  }
  const policies = () =>
    Object.fromEntries(
      tables().map((table) => [table, { ...TABLE_POLICIES[table], fields: fieldsOf(table) }])
    )
  return {
    ...actual,
    get SYNC_SCHEMA_VERSION() {
      return Math.min(mockBuild, SYNC_SCHEMA_VERSION)
    },
    get SYNCED_TABLES() {
      return tables()
    },
    get TABLE_POLICIES() {
      return policies()
    },
    isSyncedTable: (name: string) => (tables() as string[]).includes(name),
  }
})

/** Runs `work` as a build that reads sync schema `version` and nothing newer. */
async function as<T>(version: number, work: () => Promise<T>): Promise<T> {
  mockBuild = version
  try {
    return await work()
  } finally {
    mockBuild = Infinity
  }
}

beforeEach(() => __clearAccountSyncKeyCache())

const session = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, title: "Plan", kind: "direct", createdAt: 1, updatedAt: 1, ...extra }) as never
const message = (id: string, sessionId: string, text: string, extra: object = {}) =>
  ({
    id,
    sessionId,
    role: "user",
    parts: [{ type: "text", text }],
    createdAt: 1,
    ...extra,
  }) as never
const preset = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, name: id, content: `Be ${id}`, createdAt: 1, updatedAt: 1, ...extra }) as never

/** `now` was always up to date; `old` starts on an older build. */
async function setup() {
  const server = testServer({ snapshotTailOps: 1 })
  const { devices } = await syncedDevices(["writer", "now", "old"], server)
  const [writer, now, old] = devices as [SyncDevice, SyncDevice, SyncDevice]
  /** What the server holds: each op's row and the schema it asks for. */
  const sent = async () => {
    const { chain } = await verifiedKeys(writer)
    return Promise.all(
      server.batches
        .flatMap((batch) => batch.ops)
        .map(async (op): Promise<[OpPayload, number]> => [
          await decryptOpPayload(await opKey(chain.get(op.epoch)!, TEST_SPACE), TEST_SPACE, op),
          op.schemaVer,
        ])
    )
  }
  const versions = async () =>
    (await sent()).map(([payload, schemaVer]) => [`${payload.t}/${payload.id}`, schemaVer])
  return { server, devices, writer, now, old, versions }
}

/** The synced content of a device, clocks included. */
async function contentOf(device: SyncDevice) {
  const { SYNCED_TABLES, TABLE_POLICIES, syncedFields } =
    jest.requireActual<typeof Tables>("./tables")
  const content: Record<string, unknown> = {}
  for (const table of SYNCED_TABLES) {
    const names = syncedFields(TABLE_POLICIES[table])
    const rows = (await device.db.table(table).toArray()) as Record<string, unknown>[]
    content[table] = rows
      .filter((row) => TABLE_POLICIES[table].syncsRow(row))
      .map((row) => [row.id, ...names.map((name) => row[name] ?? null)])
      .sort()
  }
  const clocks = await device.db.syncFieldClocks.toArray()
  return {
    content,
    clocks: clocks.sort((a, b) => (`${a.table}/${a.rowId}` < `${b.table}/${b.rowId}` ? -1 : 1)),
  }
}

/** Updates `old` to this build, and compares it with the one that was never behind. */
async function expectCaughtUp({ now, old }: { now: SyncDevice; old: SyncDevice }) {
  await old.round()
  await now.round()
  await old.round()
  expect(await parkedCounts(old.db)).toEqual({ schema: 0, key: 0 })
  expect(await contentOf(old)).toEqual(await contentOf(now))
}

it("keeps an older build in the conversation while it holds back what it cannot read", async () => {
  const ctx = await setup()
  const { devices, writer, old, versions } = ctx
  await writer.db.sessions.put(session("chat"))
  await writer.db.messages.put(message("m1", "chat", "hello"))
  await writer.db.promptPresets.put(preset("plain"))
  await writer.db.promptPresets.put(preset("bound", { providerId: "openai" }))
  await writer.round()
  expect(Object.fromEntries(await versions())).toEqual({
    "sessions/chat": 1,
    "messages/m1": 1,
    "promptPresets/plain": 4,
    "promptPresets/bound": 5,
  })

  expect((await as(4, () => old.round())).parked).toBe(1)
  expect(await old.db.sessions.get("chat")).toMatchObject({ title: "Plan" })
  expect(await old.db.messages.get("m1")).toMatchObject({
    parts: [{ type: "text", text: "hello" }],
  })
  expect(await old.db.promptPresets.get("plain")).toMatchObject({ content: "Be plain" })
  expect(await old.db.promptPresets.get("bound")).toBeUndefined()

  // The row's later writes wait with it: on their own they would make a preset
  // with a name and no content.
  await writer.db.promptPresets.update("bound", { name: "Renamed" })
  await writer.db.messages.put(message("m2", "chat", "still here"))
  await writer.round()
  expect((await as(4, () => old.round())).parked).toBe(1)
  expect(await old.db.promptPresets.get("bound")).toBeUndefined()
  expect(await old.db.messages.get("m2")).toBeDefined()
  expect(await parkedCounts(old.db)).toEqual({ schema: 2, key: 0 })

  await expectCaughtUp(ctx)
  expect(await old.db.promptPresets.get("bound")).toMatchObject({
    name: "Renamed",
    content: "Be bound",
    providerId: "openai",
  })
  closeAll(devices)
})

it("leaves a row as it was once it gains a field the older build cannot read", async () => {
  const ctx = await setup()
  const { devices, writer, old } = ctx
  await writer.db.sessions.put(session("chat"))
  await writer.round()
  await as(3, () => old.round())
  await writer.db.sessions.update("chat", { projectId: "p1" })
  await writer.round()
  await writer.db.sessions.update("chat", { title: "Moved" })
  await writer.round()
  expect((await as(3, () => old.round())).parked).toBe(2)
  expect(await old.db.sessions.get("chat")).toMatchObject({ title: "Plan" })

  // The older build's own edit is read by everyone, and the later one wins.
  await as(3, async () => {
    await old.db.sessions.update("chat", { pinned: true })
    await old.round()
  })
  await writer.round()
  expect(await writer.db.sessions.get("chat")).toMatchObject({
    title: "Moved",
    pinned: true,
    projectId: "p1",
  })
  await expectCaughtUp(ctx)
  closeAll(devices)
})

it("takes every delete, and never brings the row back when it is updated", async () => {
  const ctx = await setup()
  const { devices, writer, old, versions } = ctx
  await writer.db.sessions.put(session("chat"))
  await writer.db.promptPresets.put(preset("bound", { providerId: "openai" }))
  await writer.round()
  await as(4, () => old.round())
  await writer.db.sessions.delete("chat")
  await writer.db.promptPresets.delete("bound")
  await writer.round()
  expect((await versions()).slice(-2).sort()).toEqual([
    ["promptPresets/bound", 4],
    ["sessions/chat", 1],
  ])
  expect((await as(4, () => old.round())).parked).toBe(0)
  expect(await old.db.sessions.get("chat")).toBeUndefined()

  await expectCaughtUp(ctx)
  expect(await old.db.promptPresets.get("bound")).toBeUndefined()
  closeAll(devices)
})

it("merges a setting by property only on builds that do, and the other settings on all", async () => {
  const ctx = await setup()
  const { devices, writer, old, versions } = ctx
  await writer.db.settings.put({
    id: "singleton",
    theme: "dark",
    seasonalEffects: { enabled: true },
    profile: { displayName: "Ada", bio: "Counts" },
  } as never)
  await writer.round()
  expect(Object.fromEntries(await versions())).toMatchObject({
    "settings/theme": 1,
    "settings/profile": 3,
    "settings/seasonalEffects": 5,
  })
  expect((await as(2, () => old.round())).parked).toBe(2)
  const held = (await old.db.settings.get("singleton")) as unknown as Record<string, unknown>
  expect(held.theme).toBe("dark")
  expect(held.profile).toBeUndefined()

  await expectCaughtUp(ctx)
  expect(await old.db.settings.get("singleton")).toMatchObject({
    profile: { displayName: "Ada", bio: "Counts" },
  })
  closeAll(devices)
})

it("lets an older build start from a snapshot that holds nothing newer than it reads", async () => {
  const { server, devices, writer, now, old } = await setup()
  const snapshot = async () => {
    const { keys, registry, chain } = await verifiedKeys(writer)
    await writer.round()
    return produceSnapshot({
      db: writer.db,
      api: writer.context.api,
      device: keys,
      registry,
      chain,
      spaceId: TEST_SPACE,
      now: Date.now,
    })
  }
  await writer.db.sessions.put(session("chat"))
  await writer.db.promptPresets.put(preset("plain"))
  expect((await snapshot())?.schemaVer).toBe(4)
  await as(4, () => old.round())
  expect(await old.db.promptPresets.get("plain")).toMatchObject({ content: "Be plain" })

  // Two snapshots with the newer row leave no other start: the log before them is gone.
  await writer.db.promptPresets.put(preset("bound", { providerId: "openai" }))
  await snapshot()
  await writer.db.sessions.update("chat", { title: "Later" })
  expect((await snapshot())?.schemaVer).toBe(5)
  expect(server.snapshots).toHaveLength(2)
  await now.round()
  expect(await now.db.promptPresets.get("bound")).toMatchObject({ providerId: "openai" })
  closeAll(devices)
})
