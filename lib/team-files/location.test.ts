import {
  TeamLocationError,
  TeamPathError,
  TeamWorkspaceError,
  formatTeamLocation,
  isTeamLocation,
  joinTeamPath,
  normalizeTeamFolder,
  normalizeTeamPath,
  parseTeamLocation,
  resolveTeamWorkspace,
  teamPathKey,
  teamPathName,
} from "./location"

describe("normalizeTeamPath", () => {
  it("drops outer slashes and composes to NFC", () => {
    expect(normalizeTeamPath("/Reports/Q1 summary.txt/")).toBe("Reports/Q1 summary.txt")
    // "e" + combining acute composes to one "é".
    expect(normalizeTeamPath("cafe\u0301.txt")).toBe("caf\u00e9.txt")
  })

  it.each([
    ["", "empty"],
    ["///", "empty"],
    ["a//b", "empty_segment"],
    ["a/./b", "dot_segment"],
    ["../b", "dot_segment"],
    ["a/\u0007b", "control_character"],
    ["a\\b", "backslash"],
    [`${"x".repeat(256)}`, "segment_too_long"],
    [Array.from({ length: 6 }, () => "y".repeat(200)).join("/"), "too_long"],
    [Array.from({ length: 33 }, () => "d").join("/"), "too_deep"],
  ])("refuses %j (%s)", (raw, problem) => {
    expect(() => normalizeTeamPath(raw)).toThrow(TeamPathError)
    try {
      normalizeTeamPath(raw)
    } catch (error) {
      expect((error as TeamPathError).problem).toBe(problem)
    }
  })

  it("counts limits in UTF-8 bytes", () => {
    // 85 three-byte characters = 255 bytes: allowed; 86 is one too many.
    expect(normalizeTeamPath("界".repeat(85))).toHaveLength(85)
    expect(() => normalizeTeamPath("界".repeat(86))).toThrow("segment too long")
    expect(normalizeTeamPath(Array.from({ length: 32 }, () => "d").join("/"))).toContain("d/d")
  })
})

describe("paths", () => {
  it("treats an empty folder as the root", () => {
    expect(normalizeTeamFolder("/")).toBe("")
    expect(normalizeTeamFolder("Docs/")).toBe("Docs")
  })

  it("folds case one character at a time", () => {
    expect(teamPathKey("Docs/ÄRGER/ΣΣ")).toBe("docs/ärger/σσ")
  })

  it("joins and names", () => {
    expect(joinTeamPath("", "Docs/", "/a.txt")).toBe("Docs/a.txt")
    expect(joinTeamPath("", "/")).toBe("")
    expect(teamPathName("Docs/a.txt")).toBe("a.txt")
    expect(teamPathName("a.txt")).toBe("a.txt")
  })
})

describe("parseTeamLocation", () => {
  it("splits the workspace from the path", () => {
    expect(parseTeamLocation("team:Design/Docs/a.txt")).toEqual({
      workspace: "Design",
      path: "Docs/a.txt",
      folder: false,
    })
    expect(parseTeamLocation("team:ws_1")).toEqual({ workspace: "ws_1", path: "", folder: true })
    expect(parseTeamLocation("team:ws_1/")).toEqual({ workspace: "ws_1", path: "", folder: true })
    expect(parseTeamLocation("team:ws_1/Docs/")).toEqual({
      workspace: "ws_1",
      path: "Docs",
      folder: true,
    })
  })

  it("refuses something else, a missing workspace and a bad path", () => {
    expect(isTeamLocation("./a.txt")).toBe(false)
    expect(() => parseTeamLocation("./a.txt")).toThrow(TeamLocationError)
    expect(() => parseTeamLocation("team:/a.txt")).toThrow("names no workspace")
    expect(() => parseTeamLocation("team:w/a/../b")).toThrow("dot segment")
  })

  it("formats back", () => {
    expect(formatTeamLocation("Design", "Docs/a.txt")).toBe("team:Design/Docs/a.txt")
    expect(formatTeamLocation("Design", "")).toBe("team:Design")
  })
})

describe("resolveTeamWorkspace", () => {
  const workspaces = [
    { id: "ws_design", name: "Design" },
    { id: "ws_ops", name: "Ops" },
    { id: "ws_ops2", name: "ops" },
  ]

  it("takes an exact id, then a unique name in any case", () => {
    expect(resolveTeamWorkspace("ws_ops", workspaces)).toEqual({ id: "ws_ops", name: "Ops" })
    expect(resolveTeamWorkspace("DESIGN", workspaces).id).toBe("ws_design")
  })

  it("lists the candidates when a name matches several", () => {
    const error = (() => {
      try {
        resolveTeamWorkspace("OPS", workspaces)
      } catch (caught) {
        return caught as TeamWorkspaceError
      }
    })()
    expect(error).toBeInstanceOf(TeamWorkspaceError)
    expect(error?.problem).toBe("ambiguous")
    expect(error?.candidates.map((c) => c.id)).toEqual(["ws_ops", "ws_ops2"])
    expect(error?.message).toContain("Ops (ws_ops), ops (ws_ops2); use its id")
  })

  it("lists what the caller can reach when nothing matches", () => {
    expect(() => resolveTeamWorkspace("Nope", workspaces)).toThrow(
      'no workspace "Nope"; you can reach: Design (ws_design)'
    )
    expect(() => resolveTeamWorkspace("Nope", [])).toThrow(/^no workspace "Nope"$/)
  })
})
