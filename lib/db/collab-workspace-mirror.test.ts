import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import {
  getCollabWorkspace,
  listCollabWorkspaces,
  removeCollabWorkspace,
  replaceCollabWorkspaces,
} from "./collab-workspace-mirror"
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
