import {
  assertHostPathRoot,
  grantedWorkspaceIdOf,
  grantedWorkspaceRoot,
  GrantedWorkspaceUnsupportedError,
  parseGrantedWorkspaces,
  workspaceRootArgs,
} from "./granted-workspace"

describe("granted workspace roots (ADR-0245)", () => {
  it("round-trips any workspace id, slashes and spaces included", () => {
    for (const id of ["ws-a", "root 1/with:colon", "工作区"]) {
      expect(grantedWorkspaceIdOf(grantedWorkspaceRoot(id))).toBe(id)
    }
    expect(() => grantedWorkspaceRoot("  ")).toThrow()
  })

  it("sends a granted root as its workspace id and a Host path as root", () => {
    expect(workspaceRootArgs(grantedWorkspaceRoot("ws-a"))).toEqual({ workspaceId: "ws-a" })
    expect(workspaceRootArgs("/Users/me/repo")).toEqual({ root: "/Users/me/repo" })
    // A Host path that merely contains the prefix is still a path.
    expect(workspaceRootArgs("/srv/cognia-workspace:x")).toEqual({
      root: "/srv/cognia-workspace:x",
    })
  })

  it("refuses a granted root it cannot decode instead of sending it as a path", () => {
    expect(grantedWorkspaceIdOf("cognia-workspace:%E0%A4%A")).toBeNull()
    expect(() => workspaceRootArgs("cognia-workspace:%E0%A4%A")).toThrow(
      "Malformed granted workspace root"
    )
    expect(() => workspaceRootArgs("cognia-workspace:")).toThrow()
  })

  it("refuses commands no grant reaches before anything is sent", () => {
    expect(() => assertHostPathRoot(grantedWorkspaceRoot("ws-a"), "fs_walk_workspace")).toThrow(
      GrantedWorkspaceUnsupportedError
    )
    expect(() => assertHostPathRoot("/repo", "fs_walk_workspace")).not.toThrow()
  })
})

describe("parseGrantedWorkspaces", () => {
  it("is null for a caller that browses by root", () => {
    expect(
      parseGrantedWorkspaces({ roots: [{ path: "/r", source: "desktop-project" }] })
    ).toBeNull()
    expect(parseGrantedWorkspaces(null)).toBeNull()
  })

  it("keeps an empty list: a restricted device with no grant yet", () => {
    expect(parseGrantedWorkspaces({ roots: [], grantedWorkspaces: [] })).toEqual([])
  })

  it("keeps well-formed workspaces, drops malformed ones and unknown capabilities", () => {
    expect(
      parseGrantedWorkspaces({
        roots: [],
        grantedWorkspaces: [
          {
            workspaceId: "ws-a",
            displayName: "Alpha",
            capabilities: ["files.write", "files.read"],
          },
          { workspaceId: "ws-b", displayName: " ", capabilities: ["sessions.read", "unknown"] },
          { workspaceId: "", displayName: "Nameless", capabilities: ["files.read"] },
          null,
        ],
      })
    ).toEqual([
      { workspaceId: "ws-a", displayName: "Alpha", capabilities: ["files.read", "files.write"] },
      { workspaceId: "ws-b", displayName: "ws-b", capabilities: ["sessions.read"] },
    ])
  })
})
