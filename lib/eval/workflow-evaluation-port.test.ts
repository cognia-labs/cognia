import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { port } from "./workflow-evaluation-port"

const fixture = createDbTestFixture()
beforeAll(fixture.initialize)
beforeEach(fixture.restore)
afterAll(fixture.dispose)

it("sees uncommitted dataset changes inside a publication and rolls them back with it", async () => {
  const db = getDb()
  const target = { workflowId: "workflow", datasetId: "release" }
  await expect(
    db.transaction("rw", [db.workflowAppReleases, ...port.tables], async () => {
      await db.evalDatasets.add({
        id: target.datasetId,
        name: "Workflow",
        version: 2,
        createdAt: 1,
        updatedAt: 2,
        capability: "workflow",
      })
      const result = await port.read(db, target)
      expect(result.dataset?.version).toBe(2)
      expect(result.report).toBeUndefined()
      expect(result.snapshotMatches).toBe(false)
      throw new Error("Publication aborted")
    })
  ).rejects.toThrow("Publication aborted")
  expect((await port.read(db, target)).dataset).toBeUndefined()
})
