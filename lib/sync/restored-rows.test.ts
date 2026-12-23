/** @jest-environment jsdom */
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import { announceRestoredRows } from "./restored-rows"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
afterAll(fixture.dispose)
beforeEach(fixture.restore)

const marked = async () =>
  (await getDb().syncTombstones.toArray()).map((row) => `${row.table}/${row.id}`).sort()

it("marks rows of a table clients page by time, under the name they sync it by", async () => {
  await announceRestoredRows(getDb(), "plugins", ["p", "p"])
  await announceRestoredRows(getDb(), "chatGoals", ["g"])
  expect(await marked()).toEqual(["goals/g", "plugins/p"])
})

it("marks nothing where a marker would be read as a deletion or is not needed", async () => {
  // Revision cursors see any write, `settings` is stamped on each one, and
  // readers of `memories` take a tombstone as proof of deletion.
  for (const store of ["characters", "sessions", "messages", "settings", "memories", "teams"])
    await announceRestoredRows(getDb(), store, ["x"])
  expect(await marked()).toEqual([])
})
