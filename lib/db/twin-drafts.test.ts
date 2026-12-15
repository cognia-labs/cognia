import "fake-indexeddb/auto"

import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { deleteTwinDraft, deleteTwinDraftsByJob } from "./twin-drafts"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

it.each(["draft", "job"])("atomically mirrors a %s deletion", async (kind) => {
  const db = getDb()
  await db.twinDrafts.bulkPut([
    { id: "a", jobId: "one" },
    { id: "b", jobId: "one" },
    { id: "c", jobId: "two" },
  ] as never[])
  const remove = () => (kind === "draft" ? deleteTwinDraft("a") : deleteTwinDraftsByJob("one"))
  const fail = jest
    .spyOn(db.syncTombstones, "bulkPut")
    .mockRejectedValueOnce(new Error("write failed"))
  try {
    await expect(remove()).rejects.toThrow("write failed")
    expect(await db.twinDrafts.count()).toBe(3)
    await remove()
    const ids = kind === "draft" ? ["a"] : ["a", "b"]
    expect(await db.twinDrafts.count()).toBe(3 - ids.length)
    expect(await db.syncTombstones.where("table").equals("twinDrafts").primaryKeys()).toEqual(
      ids.map((id) => ["twinDrafts", id])
    )
  } finally {
    fail.mockRestore()
  }
})
