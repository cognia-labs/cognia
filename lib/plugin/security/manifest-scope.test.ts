import { listWidenedManifestScopes, widenedPaths, widenedShellCommands } from "./manifest-scope"

describe("widenedShellCommands", () => {
  it("matches programs on their lowercase file stem, like the host gate", () => {
    expect(widenedShellCommands(["git"], ["GIT.exe", "/usr/bin/git"])).toEqual([])
  })

  it("reports a program the installed manifest could not run", () => {
    expect(widenedShellCommands(["git"], ["git", "curl", "rm"])).toEqual(["curl", "rm"])
  })

  it("treats a missing list as running nothing", () => {
    expect(widenedShellCommands(undefined, ["node"])).toEqual(["node"])
    expect(widenedShellCommands(["node"], undefined)).toEqual([])
  })
})

describe("widenedPaths", () => {
  it("accepts a path inside an approved directory", () => {
    expect(widenedPaths(["/data/notes"], ["/data/notes/2026", "/data/notes/"])).toEqual([])
  })

  it("reports a sibling or parent of an approved directory", () => {
    expect(widenedPaths(["/data/notes"], ["/data/notes-old", "/data"])).toEqual([
      "/data",
      "/data/notes-old",
    ])
  })

  it("never treats a relative or climbing path as approved", () => {
    expect(widenedPaths(["/data"], ["/data/../etc", "data/x"])).toEqual(["/data/../etc", "data/x"])
  })

  it("compares Windows paths by drive and segment", () => {
    expect(widenedPaths(["C:\\Users\\me\\docs"], ["c:/Users/me/docs/a"])).toEqual([])
    expect(widenedPaths(["C:\\Users\\me\\docs"], ["C:\\Users\\me"])).toEqual(["C:\\Users\\me"])
  })
})

describe("listWidenedManifestScopes", () => {
  it("is empty when nothing widens", () => {
    expect(
      listWidenedManifestScopes(
        {
          permissions: ["shell:execute", "filesystem:read"],
          shellCommands: ["git", "node"],
          fileScope: { readPaths: ["/data"] },
        },
        {
          permissions: ["shell:execute"],
          shellCommands: ["git"],
          fileScope: { readPaths: ["/data/sub"] },
        }
      )
    ).toEqual([])
  })

  it("names every widened scope under an already-held permission", () => {
    expect(
      listWidenedManifestScopes(
        {
          permissions: ["shell:execute", "filesystem:read", "filesystem:write"],
          shellCommands: ["git"],
          fileScope: { readPaths: ["/data"], writePaths: ["/data/out"] },
          networkAccess: { allowedDomains: ["api.example.com"] },
        },
        {
          permissions: ["shell:execute", "filesystem:read", "filesystem:write", "network:fetch"],
          shellCommands: ["git", "curl"],
          fileScope: { readPaths: ["/"], writePaths: ["/data"] },
          networkAccess: { allowedDomains: ["*"] },
        }
      )
    ).toEqual([
      "network:fetch",
      "networkAccess",
      "shellCommands",
      "fileScope.readPaths",
      "fileScope.writePaths",
    ])
  })
})
