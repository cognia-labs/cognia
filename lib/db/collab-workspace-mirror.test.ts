import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  getCollabWorkspace,
  listCollabWorkspaces,
  pruneCollabWorkspaces,
  removeCollabWorkspace,
  replaceCollabWorkspaces,
} from "./collab-workspace-mirror"
import type { CollabIssueMirrorRow } from "./collab-issue-mirror-types"
import type { CollabWorkspaceMirrorRow } from "./collab-workspace-mirror-types"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().collabOrgWorkspaces.clear()
})
afterAll(dbFixture.dispose)

function row(overrides: Partial<CollabWorkspaceMirrorRow> = {}): CollabWorkspaceMirrorRow {
  return {
    id: "proj-1",
    orgId: "org_acme",
    name: "Mercury",
    createdAt: 1,
    updatedAt: 2,
    fetchedAt: 3,
    ...overrides,
  }
}

describe("collab workspace mirror", () => {
  it("stores and reads back by org", async () => {
    await replaceCollabWorkspaces("org_acme", [row(), row({ id: "proj-2", name: "Venus" })])
    expect((await listCollabWorkspaces("org_acme")).map((entry) => entry.name)).toEqual([
      "Mercury",
      "Venus",
    ])
    expect((await getCollabWorkspace("org_acme", "proj-2"))?.name).toBe("Venus")
  })

  it("drops a workspace the server stopped listing", async () => {
    // The server's answer IS the set: one it no longer lists is one this
    // person can no longer see, and keeping it shows access that is gone.
    await replaceCollabWorkspaces("org_acme", [row(), row({ id: "proj-2", name: "Venus" })])
    await replaceCollabWorkspaces("org_acme", [row()])
    expect(await listCollabWorkspaces("org_acme")).toHaveLength(1)
  })

  it("never lets one org's pull delete another's rows", async () => {
    await replaceCollabWorkspaces("org_acme", [row()])
    await replaceCollabWorkspaces("org_other", [row({ id: "proj-9", orgId: "org_other" })])
    await replaceCollabWorkspaces("org_acme", [])
    expect(await listCollabWorkspaces("org_other")).toHaveLength(1)
  })

  it("keeps the same workspace id in two orgs apart (F25)", async () => {
    // The server keys a workspace by (org, id) and its id is the creator's
    // local project id, so two orgs can hold the same one.
    await replaceCollabWorkspaces("org_acme", [row({ id: "workspace-main", name: "Acme main" })])
    await replaceCollabWorkspaces("org_other", [
      row({ id: "workspace-main", orgId: "org_other", name: "Other main" }),
    ])
    expect((await getCollabWorkspace("org_acme", "workspace-main"))?.name).toBe("Acme main")
    expect((await getCollabWorkspace("org_other", "workspace-main"))?.name).toBe("Other main")

    // Replacing one org's directory leaves the other's same-id row alone.
    await replaceCollabWorkspaces("org_acme", [])
    expect(await getCollabWorkspace("org_acme", "workspace-main")).toBeUndefined()
    expect((await getCollabWorkspace("org_other", "workspace-main"))?.name).toBe("Other main")
  })

  it("forgets one workspace in one org only (F35)", async () => {
    await replaceCollabWorkspaces("org_acme", [row(), row({ id: "proj-2", name: "Venus" })])
    await replaceCollabWorkspaces("org_other", [row({ orgId: "org_other" })])
    await removeCollabWorkspace("org_acme", "proj-1")
    expect((await listCollabWorkspaces("org_acme")).map((entry) => entry.id)).toEqual(["proj-2"])
    expect(await getCollabWorkspace("org_other", "proj-1")).toBeDefined()
  })
})

describe("access that ended", () => {
  const issue = (id: string, orgId: string, workspaceId: string) =>
    ({ id, orgId, workspaceId, updatedAt: 1, boardOrder: 1 }) as CollabIssueMirrorRow

  beforeEach(async () => {
    await getDb().collabIssues.clear()
    await replaceCollabWorkspaces("org_acme", [row(), row({ id: "proj-2" })])
    await getDb().collabIssues.bulkPut([
      issue("a", "org_acme", "proj-1"),
      issue("b", "org_acme", "proj-2"),
      // Filed under a workspace the directory never listed.
      issue("c", "org_acme", "proj-3"),
      issue("d", "org_other", "proj-2"),
    ])
  })

  it("takes the rows of every workspace no longer visible, in that org only", async () => {
    await pruneCollabWorkspaces("org_acme", new Set(["proj-1"]))
    expect((await listCollabWorkspaces("org_acme")).map((entry) => entry.id)).toEqual(["proj-1"])
    expect(await getDb().collabIssues.toCollection().primaryKeys()).toEqual(["a", "d"])
  })

  it("takes the rows of one refused workspace with it", async () => {
    await removeCollabWorkspace("org_acme", "proj-2")
    expect(await getDb().collabIssues.toCollection().primaryKeys()).toEqual(["a", "c", "d"])
  })
})
