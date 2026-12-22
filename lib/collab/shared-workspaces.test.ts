import {
  ownAccessRequestsHref,
  SHARED_WORKSPACE_PATH,
  sharedWorkspaceHref,
  sharedWorkspacesWithoutLocal,
  sharedWorkspaceStateOf,
  type SharedWorkspaceRow,
} from "./shared-workspaces"

function row(overrides: Partial<SharedWorkspaceRow> = {}): SharedWorkspaceRow {
  return { id: "ws-1", orgId: "org_a", name: "Mercury", updatedAt: 2, fetchedAt: 3, ...overrides }
}

describe("sharedWorkspaceStateOf (F30)", () => {
  it("reads a known lifecycle state, and anything else as active", () => {
    expect(sharedWorkspaceStateOf(row())).toBe("active")
    expect(sharedWorkspaceStateOf(row({ state: "archived" }))).toBe("archived")
    expect(sharedWorkspaceStateOf(row({ state: "retired" }))).toBe("retired")
    expect(sharedWorkspaceStateOf(row({ state: "frozen" }))).toBe("active")
    expect(sharedWorkspaceStateOf(row({ state: null }))).toBe("active")
  })
})

describe("sharedWorkspacesWithoutLocal (F30)", () => {
  it("lists only the workspaces no local row stands for, archived local rows included", () => {
    const entries = sharedWorkspacesWithoutLocal(
      [row({ id: "mine" }), row({ id: "archived-here" }), row({ id: "theirs", name: "Venus" })],
      new Set(["mine", "archived-here"])
    )
    expect(entries.map((entry) => entry.id)).toEqual(["theirs"])
    expect(entries[0]).toEqual({
      orgId: "org_a",
      id: "theirs",
      name: "Venus",
      state: "active",
      updatedAt: 2,
      fetchedAt: 3,
    })
  })

  it("puts active workspaces first, then archived, then retired, each by name", () => {
    const entries = sharedWorkspacesWithoutLocal(
      [
        row({ id: "r", name: "Alpha", state: "retired" }),
        row({ id: "b", name: "Beta" }),
        row({ id: "a2", name: "Gamma", state: "archived" }),
        row({ id: "a", name: "Aardvark" }),
      ],
      new Set()
    )
    expect(entries.map((entry) => [entry.id, entry.state])).toEqual([
      ["a", "active"],
      ["b", "active"],
      ["a2", "archived"],
      ["r", "retired"],
    ])
  })
})

describe("sharedWorkspaceHref (F30)", () => {
  it("names the org and the workspace in the query, escaped", () => {
    const href = sharedWorkspaceHref("org_a", "ws 1&x")
    expect(href.startsWith(`${SHARED_WORKSPACE_PATH}?`)).toBe(true)
    const params = new URLSearchParams(href.slice(href.indexOf("?") + 1))
    expect(params.get("org")).toBe("org_a")
    expect(params.get("id")).toBe("ws 1&x")
  })
})

describe("ownAccessRequestsHref (G01)", () => {
  it("opens this person's requests in the org, naming no workspace", () => {
    const href = ownAccessRequestsHref("org a&b")
    expect(href.startsWith(`${SHARED_WORKSPACE_PATH}?`)).toBe(true)
    const params = new URLSearchParams(href.slice(href.indexOf("?") + 1))
    expect([...params]).toEqual([
      ["org", "org a&b"],
      ["requests", "mine"],
    ])
  })
})
