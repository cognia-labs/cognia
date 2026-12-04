import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

import {
  archivedWorkspaceRunMessage,
  findArchivedWorkspace,
  isArchivedWorkspace,
  WORKSPACE_ARCHIVED_CODE,
} from "./archived-workspace"

function project(id: string, isArchived?: boolean) {
  return {
    id,
    name: `Name ${id}`,
    roots: [],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    isArchived,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: new Date(0),
  }
}

describe("archived-workspace", () => {
  const fixture = createDbTestFixture()
  beforeAll(fixture.initialize)
  beforeEach(fixture.restore)
  afterAll(fixture.dispose)

  it("finds the archived workspace among the ids, skipping empty and unknown ones", async () => {
    await getDb().projects.bulkPut([project("live", false), project("gone", true)] as never)
    await expect(findArchivedWorkspace([undefined, "", "missing", "live"])).resolves.toBeNull()
    await expect(findArchivedWorkspace(["live", "gone"])).resolves.toEqual({
      id: "gone",
      name: "Name gone",
    })
  })

  it("answers null without reading when no id is given", async () => {
    await expect(findArchivedWorkspace([null, undefined])).resolves.toBeNull()
  })

  it("says which workspace and how to run again", () => {
    expect(archivedWorkspaceRunMessage({ id: "p", name: "Docs" })).toBe(
      'The workspace "Docs" is archived. Restore the workspace to run this.'
    )
    expect(isArchivedWorkspace({ isArchived: true })).toBe(true)
    expect(isArchivedWorkspace({ isArchived: false })).toBe(false)
    expect(isArchivedWorkspace(undefined)).toBe(false)
    expect(WORKSPACE_ARCHIVED_CODE).toBe("workspace_archived")
  })
})
