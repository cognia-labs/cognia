const mockIssue = jest.fn()
const mockByIdentifier = jest.fn()
jest.mock("@/lib/db/issues", () => ({
  getIssue: async (id: string) => mockIssue(id),
  getIssueByIdentifier: async (identifier: string) => mockByIdentifier(identifier),
}))
jest.mock("@/lib/db/issue-projects", () => ({
  getIssueProject: async (id: string) => (id === "p1" ? { id, projectId: "w2" } : undefined),
}))
jest.mock("@/lib/db/issue-cycles", () => ({
  getIssueCycle: async (id: string) => (id === "c1" ? { id, projectId: "w3" } : undefined),
}))
const mockShared = jest.fn()
jest.mock("@/lib/db/collab-issue-mirror", () => ({
  getCollabIssue: async (id: string) => mockShared(id),
}))
let mockOrg: string | null = "org-1"
jest.mock("@/lib/collab/current-org", () => ({ readCurrentCollabOrgId: async () => mockOrg }))

import { resolveTrackerLink } from "./link-target"

beforeEach(() => {
  jest.resetAllMocks()
  mockOrg = "org-1"
})

describe("resolveTrackerLink", () => {
  it("names the workspace that holds the row, by id or by identifier", async () => {
    mockIssue.mockReturnValue({ id: "i1", projectId: "w9" })
    mockByIdentifier.mockReturnValue({ id: "i2", projectId: "w8" })
    expect(await resolveTrackerLink({ kind: "issue", id: "i1" })).toEqual({
      status: "found",
      id: "i1",
      workspaceId: "w9",
    })
    expect(await resolveTrackerLink({ kind: "identifier", identifier: " merc-12 " })).toMatchObject(
      {
        id: "i2",
        workspaceId: "w8",
      }
    )
    expect(mockByIdentifier).toHaveBeenCalledWith("MERC-12")
    expect(await resolveTrackerLink({ kind: "project", id: "p1" })).toMatchObject({
      workspaceId: "w2",
    })
    expect(await resolveTrackerLink({ kind: "cycle", id: "c1" })).toMatchObject({
      workspaceId: "w3",
    })
  })

  it("says missing for a deleted row, and does not read for a malformed identifier", async () => {
    expect(await resolveTrackerLink({ kind: "issue", id: "gone" })).toEqual({ status: "missing" })
    expect(await resolveTrackerLink({ kind: "project", id: "gone" })).toEqual({ status: "missing" })
    expect(await resolveTrackerLink({ kind: "identifier", identifier: "MERC-0" })).toEqual({
      status: "missing",
    })
    expect(mockByIdentifier).not.toHaveBeenCalled()
  })

  it("tells a shared issue out of reach from one that is gone", async () => {
    const link = { kind: "issue", id: "s1", source: "collab" } as const
    mockShared.mockReturnValue({ id: "s1", orgId: "org-1", workspaceId: "w5" })
    expect(await resolveTrackerLink(link)).toMatchObject({ status: "found", workspaceId: "w5" })
    mockShared.mockReturnValue({ id: "s1", orgId: "org-2", workspaceId: "w5" })
    expect(await resolveTrackerLink(link)).toEqual({ status: "no-access" })
    mockShared.mockReturnValue(undefined)
    expect(await resolveTrackerLink(link)).toEqual({ status: "missing" })
    mockOrg = null
    expect(await resolveTrackerLink(link)).toEqual({ status: "no-access" })
  })

  it("leaves a row without a workspace of its own on the open board", async () => {
    expect(await resolveTrackerLink({ kind: "issue", id: "o/r#1", source: "github" })).toEqual({
      status: "found",
      id: "o/r#1",
    })
  })
})
