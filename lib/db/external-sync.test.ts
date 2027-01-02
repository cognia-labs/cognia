/** @jest-environment jsdom */
import { createDbTestFixture } from "./test-fixture"
import { getDb } from "./schema"
import {
  addExternalSyncPage,
  deleteExternalSyncSeen,
  getExternalSyncCursor,
  hasExternalSyncPage,
  listExternalSyncPages,
  listUnseenExternalIds,
  listDeferredExternalSyncs,
  listExternalSyncSubscriptions,
} from "./external-sync"
const fixture = createDbTestFixture({ seeded: false })
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)
it("reads deferred/subscription rows and isolates generation seen sets", async () => {
  await getDb().externalSyncCursors.bulkPut([
    { key: "one", owner: "host", failures: 0, deferredOffline: true },
    {
      key: "two",
      owner: "plugin:example",
      failures: 0,
      subscription: { id: "sub", expiresAt: 100, renewAt: 50, attempts: 0, state: "active" },
    },
  ])
  await getDb().externalSyncSeen.bulkPut([
    { key: "one", generation: "a", itemId: "1" },
    { key: "one", generation: "b", itemId: "2" },
    { key: "two", generation: "a", itemId: "3" },
  ])
  expect((await getExternalSyncCursor("one"))?.owner).toBe("host")
  expect((await listDeferredExternalSyncs()).map((r) => r.key)).toEqual(["one"])
  expect((await listExternalSyncSubscriptions()).map((r) => r.key)).toEqual(["two"])
  expect(await listUnseenExternalIds("one", "a", ["1", "2", "3"])).toEqual(["2", "3"])
  expect(await deleteExternalSyncSeen("one", "a")).toBe(1)
  expect(await getDb().externalSyncSeen.count()).toBe(2)
})

it("keeps the pages of a generation apart from its items and forgets both together", async () => {
  await getDb().externalSyncSeen.put({ key: "one", generation: "a", itemId: "same" })
  await addExternalSyncPage("one", "a", "next")
  expect(await hasExternalSyncPage("one", "a", "next")).toBe(true)
  expect(await hasExternalSyncPage("one", "a", "same")).toBe(false)
  expect(await hasExternalSyncPage("one", "b", "next")).toBe(false)
  expect(await listUnseenExternalIds("one", "a", ["same", "next"])).toEqual(["next"])
  expect(await listExternalSyncPages("one", "a")).toEqual(["next"])
  await deleteExternalSyncSeen("one", "a")
  expect(await getDb().externalSyncSeen.count()).toBe(0)
})

it("compares a large local set in batches", async () => {
  const ids = Array.from({ length: 1_203 }, (_, i) => `item-${i}`)
  await getDb().externalSyncSeen.bulkPut(
    ids.slice(2).map((itemId) => ({ key: "one", generation: "a", itemId }))
  )
  const read = jest.spyOn(getDb().externalSyncSeen, "bulkGet")
  expect(await listUnseenExternalIds("one", "a", ids)).toEqual(["item-0", "item-1"])
  expect(Math.max(...read.mock.calls.map(([keys]) => keys.length))).toBeLessThanOrEqual(500)
  read.mockRestore()
})
