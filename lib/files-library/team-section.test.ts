import {
  folderSection,
  parseTeamEntryKey,
  parseTeamFolderId,
  rebaseTeamSection,
  TEAM_FILES_FAVORITES_HELD_BACK,
  teamEntryKey,
  teamFolderId,
  teamParentPath,
  teamSectionFolderId,
  teamViewForLens,
} from "./team-section"

describe("team folder ids", () => {
  it("round-trips the workspace and the path, including odd characters", () => {
    const id = teamFolderId("ws:1", "Reports/Q1: plan & 100%")
    expect(id.startsWith("team-folder:")).toBe(true)
    expect(parseTeamFolderId(id)).toEqual({ workspaceId: "ws:1", path: "Reports/Q1: plan & 100%" })
  })

  it("names the workspace root with an empty path", () => {
    expect(parseTeamFolderId(teamFolderId("ws_a", ""))).toEqual({ workspaceId: "ws_a", path: "" })
  })

  it("refuses local folder ids and malformed team ids", () => {
    expect(parseTeamFolderId("fld_123")).toBeNull()
    expect(parseTeamFolderId("team-folder:")).toBeNull()
    expect(parseTeamFolderId("team-folder::path")).toBeNull()
    expect(parseTeamFolderId("team-folder:%E0%A4%A:x")).toBeNull()
  })

  it("opens a team folder as its team place and any other folder as a local folder", () => {
    expect(folderSection(teamFolderId("ws_a", "Docs"))).toEqual({
      kind: "team",
      workspaceId: "ws_a",
      path: "Docs",
    })
    expect(folderSection("fld_local")).toEqual({ kind: "folder", folderId: "fld_local" })
  })

  it("gives a team place's folder id", () => {
    expect(teamSectionFolderId({ kind: "team", workspaceId: "ws_a", path: "a/b" })).toBe(
      teamFolderId("ws_a", "a/b")
    )
  })
})

describe("team entry keys", () => {
  it("round-trips the workspace and the entry", () => {
    expect(parseTeamEntryKey(teamEntryKey("ws_a", "tfe_1"))).toEqual({
      workspaceId: "ws_a",
      entryId: "tfe_1",
    })
  })

  it("refuses the keys of other items and team keys with a part missing", () => {
    for (const key of ["upload:u1", "artifact:a", "team:ws_a", "team:ws_a:", "team::tfe_1"]) {
      expect(parseTeamEntryKey(key)).toBeNull()
    }
  })
})

describe("teamParentPath", () => {
  it("drops the last segment; the root is its own parent", () => {
    expect(teamParentPath("a/b/c.txt")).toBe("a/b")
    expect(teamParentPath("c.txt")).toBe("")
    expect(teamParentPath("")).toBe("")
  })
})

describe("rebaseTeamSection", () => {
  const at = (path: string) => ({ kind: "team" as const, workspaceId: "ws_a", path })

  it("follows the folder in view and folders below it to their new path", () => {
    expect(rebaseTeamSection(at("old"), "ws_a", "old", "new")).toEqual(at("new"))
    expect(rebaseTeamSection(at("old/sub/deep"), "ws_a", "old", "x/new")).toEqual(
      at("x/new/sub/deep")
    )
  })

  it("goes to the old parent once the folder went to the Trash", () => {
    expect(rebaseTeamSection(at("a/old/sub"), "ws_a", "a/old", null)).toEqual(at("a"))
  })

  it("leaves places outside the folder, other workspaces, the Trash and local places alone", () => {
    expect(rebaseTeamSection(at("older"), "ws_a", "old", "new")).toBeNull()
    expect(rebaseTeamSection(at("old"), "ws_b", "old", "new")).toBeNull()
    expect(rebaseTeamSection({ ...at(""), trash: true }, "ws_a", "old", "new")).toBeNull()
    expect(rebaseTeamSection({ kind: "all" }, "ws_a", "old", "new")).toBeNull()
    expect(rebaseTeamSection(at("old"), "ws_a", "", "new")).toBeNull()
  })
})

describe("teamEntryKey", () => {
  it("keys a team file by workspace and entry", () => {
    expect(teamEntryKey("ws_a", "tfe_1")).toBe("team:ws_a:tfe_1")
  })
})

describe("teamViewForLens", () => {
  it("reads Suggested as the whole folder and maps the people lenses to server views", () => {
    expect(teamViewForLens("suggested")).toBe("all")
    expect(teamViewForLens("mine")).toBe("mine")
    expect(teamViewForLens("shared")).toBe("others")
    expect(teamViewForLens("ai")).toBe("agent")
  })

  it("holds Favorites back with a reason (rule 7)", () => {
    expect(teamViewForLens("favorites")).toBe(TEAM_FILES_FAVORITES_HELD_BACK)
    expect(TEAM_FILES_FAVORITES_HELD_BACK).toEqual({
      reason: "team-files-favorites",
      remedy: "none",
    })
  })
})
