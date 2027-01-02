/** @jest-environment jsdom */
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { pruneRetainedTables, RETENTION_TARGETS } from "./retention"

const mockRetryDesktopDeletion = jest.fn(async () => 0)
jest.mock("@/lib/automation/managed-desktop-result-deletion", () => ({
  retryManagedDesktopResultDeletions: () => mockRetryDesktopDeletion(),
}))

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)

it("preserves a cleanup row when a frozen sweep crosses a lazy import", async () => {
  const db = getDb()
  const target = RETENTION_TARGETS.find((candidate) => candidate.id === "managedDesktopDeletion")!
  const table = db.table("storageLayout")
  await table.put({ id: "deferred-cleanup" })
  mockRetryDesktopDeletion.mockImplementationOnce(async () => {
    return db.transaction("rw", table, async () => {
      await table.delete("deferred-cleanup")
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
      return 1
    })
  })
  try {
    const results = await pruneRetainedTables(0, [target])
    expect(results[0]?.status).toBe("cancelled")
    expect(await table.get("deferred-cleanup")).toBeDefined()
  } finally {
    await table.delete("deferred-cleanup")
  }
})
