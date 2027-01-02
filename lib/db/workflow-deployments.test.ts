import { CogniaDB, getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { createWorkflow, updateWorkflow } from "./workflows"
import {
  getWorkflowDeployment,
  getWorkflowDeploymentById,
  listWorkflowVersionPage,
  nextVersionSequence,
  resolveLockedWorkflowDeployment,
  resolveWorkflowDeployment,
} from "./workflow-deployments"
import {
  publishWorkflow,
  publishWorkflowToStaging,
  rollbackWorkflow,
} from "@/lib/workflow/publish/publish-workflow"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("workflow deployments", () => {
  it("resolves the immutable deployed definition rather than the edited draft", async () => {
    const workflow = await createWorkflow({
      name: "Deployed",
      nodes: [],
      edges: [],
    })
    const published = await publishWorkflow(workflow.id, 10)
    await updateWorkflow(workflow.id, { name: "Draft renamed" })

    const resolved = await resolveWorkflowDeployment(workflow.id, "production")

    expect(resolved?.version.id).toBe(published.versionId)
    expect(resolved?.workflow.name).toBe("Deployed")
    expect(resolved?.binding).toMatchObject({
      versionId: published.versionId,
      deploymentId: published.deploymentId,
      deploymentRevision: 1,
    })
  })

  it("T005 reads the version from the same database as the deployment", async () => {
    const workflow = await createWorkflow({ name: "Scheduled", nodes: [], edges: [] })
    const published = await publishWorkflow(workflow.id, 10)
    const db = getDb()
    const deployment = (await db.workflowDeployments.get(published.deploymentId))!
    const version = (await db.workflowVersions.get(published.versionId))!
    const pinned = new CogniaDB("pinned-workflow-import")
    try {
      await pinned.workflowDeployments.put(deployment)
      await pinned.workflowVersions.put(version)
      await db.workflowVersions.delete(version.id)
      const resolved = await resolveWorkflowDeployment(
        workflow.id,
        "production",
        { entrypoint: "schedule" },
        deployment.accountId,
        pinned
      )
      expect(resolved?.version.id).toBe(published.versionId)
      await db.workflowDeployments.delete(deployment.id)
      const repeated = await resolveWorkflowDeployment(
        workflow.id,
        "production",
        { entrypoint: "schedule" },
        deployment.accountId,
        pinned
      )
      expect(repeated?.version.id).toBe(published.versionId)
    } finally {
      await pinned.delete()
    }
  })

  it("rolls the pointer back without deleting newer versions", async () => {
    const workflow = await createWorkflow({ name: "First", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    await updateWorkflow(workflow.id, { name: "Second" })
    const second = await publishWorkflow(workflow.id, 20)

    const rollback = await rollbackWorkflow(workflow.id, first.versionId, 30)

    expect(rollback.versionId).toBe(first.versionId)
    expect(rollback.deploymentRevision).toBe(3)
    expect((await getWorkflowDeployment(workflow.id))?.versionId).toBe(first.versionId)
    expect((await resolveWorkflowDeployment(workflow.id))?.workflow.name).toBe("First")
    const { versions } = await listWorkflowVersionPage(workflow.id, { limit: 5 })
    expect(versions.map((version) => version.id)).toEqual([second.versionId, first.versionId])
  })

  describe("a long version history (W44)", () => {
    async function history(count: number) {
      const workflow = await createWorkflow({ name: "Long", nodes: [], edges: [] })
      const { versionId } = await publishWorkflow(workflow.id, 1)
      const first = (await getDb().workflowVersions.get(versionId))!
      await getDb().workflowVersions.bulkAdd(
        Array.from({ length: count - 1 }, (_, index) => ({
          ...first,
          id: `long_${index + 2}`,
          sequence: index + 2,
          versionName: index + 2 === 7 ? "Lucky" : undefined,
        }))
      )
      return workflow.id
    }

    it("numbers the next version without reading the ones there are", async () => {
      const id = await history(12)
      const read = jest.fn((version: unknown) => version)
      const { workflowVersions } = getDb()
      workflowVersions.hook("reading", read)
      try {
        await expect(nextVersionSequence(id)).resolves.toBe(13)
        expect(read).not.toHaveBeenCalled()
      } finally {
        workflowVersions.hook("reading").unsubscribe(read)
      }
      await expect(nextVersionSequence("unknown")).resolves.toBe(1)
    })

    it("gives concurrent publications different numbers", async () => {
      const id = await history(3)
      const results = await Promise.all([
        publishWorkflow(id, 20),
        publishWorkflowToStaging(id, 21),
        publishWorkflow(id, 22),
      ])
      const rows = await getDb().workflowVersions.bulkGet(results.map((row) => row.versionId))
      expect(rows.map((row) => row?.sequence).sort()).toEqual([4, 5, 6])
    })

    it("lists the newest first, a page at a time, without their graphs", async () => {
      const id = await history(12)
      const page = await listWorkflowVersionPage(id, { limit: 5 })
      expect(page).toMatchObject({ more: true, total: 12 })
      expect(page.versions.map((version) => version.sequence)).toEqual([12, 11, 10, 9, 8])
      expect(page.versions[0]).not.toHaveProperty("definition")
      await expect(listWorkflowVersionPage(id, { limit: 12 })).resolves.toMatchObject({
        more: false,
      })
      await expect(
        listWorkflowVersionPage(id, { limit: 5, text: " LUCKY" })
      ).resolves.toMatchObject({ versions: [{ sequence: 7 }], more: false, total: 12 })
    })
  })

  it("resolves an admitted dependency lock after the deployment pointer moves", async () => {
    const workflow = await createWorkflow({ name: "First child", nodes: [], edges: [] })
    const first = await publishWorkflow(workflow.id, 10)
    const lockedDeployment = await getWorkflowDeployment(workflow.id)
    expect(lockedDeployment).toBeDefined()

    await updateWorkflow(workflow.id, { name: "Second child" })
    await publishWorkflow(workflow.id, 20)

    const resolved = await resolveLockedWorkflowDeployment({
      workflowId: workflow.id,
      versionId: first.versionId,
      deploymentId: first.deploymentId,
      deploymentRevision: lockedDeployment!.revision,
    })

    expect(resolved?.version.id).toBe(first.versionId)
    expect(resolved?.workflow.name).toBe("First child")
    expect(resolved?.binding.deploymentRevision).toBe(lockedDeployment!.revision)
  })

  it("does not resolve a deployment id owned by another account", async () => {
    const workflow = await createWorkflow({ name: "Scoped", nodes: [], edges: [] })
    const published = await publishWorkflow(workflow.id, 10)

    await expect(getWorkflowDeploymentById(published.deploymentId, "other-account")).resolves.toBe(
      undefined
    )
  })

  it("scopes workflow pointer resolution to the requested account", async () => {
    const workflow = await createWorkflow({ name: "Account scoped", nodes: [], edges: [] })
    await publishWorkflow(workflow.id, 10)

    await expect(
      resolveWorkflowDeployment(workflow.id, "production", {}, "other-account")
    ).resolves.toBeUndefined()
    await expect(resolveWorkflowDeployment(workflow.id)).resolves.toMatchObject({
      workflow: { id: workflow.id },
    })
  })
})
