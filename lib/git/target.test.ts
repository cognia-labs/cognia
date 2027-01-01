import {
  gitTargetArgs,
  gitTargetFromPluginCache,
  gitTargetFromRemote,
  gitTargetInside,
  parseGitTarget,
} from "./target"

describe("Git repository targets", () => {
  it("preserves desktop absolute paths", () => {
    expect(parseGitTarget("/Users/me/project")).toEqual({
      kind: "local",
      repoPath: "/Users/me/project",
    })
    expect(gitTargetArgs("/Users/me/project")).toEqual({ repoPath: "/Users/me/project" })
  })

  it("round-trips opaque remote workspace handles without paths", () => {
    const key = gitTargetFromRemote("root:opaque/a", "packages/app")

    expect(key).not.toContain("packages/app")
    expect(parseGitTarget(key)).toEqual({
      kind: "remote",
      workspaceId: "root:opaque/a",
      relativePath: "packages/app",
    })
    expect(gitTargetArgs(key)).toEqual({
      workspaceId: "root:opaque/a",
      relativePath: "packages/app",
    })
  })

  it("rejects malformed encoded remote handles", () => {
    expect(() => parseGitTarget("git-workspace:not-base64")).toThrow("Invalid remote Git target")
  })

  it("finds the repository inside another one, on whatever machine it is", () => {
    expect(gitTargetInside("/work/app/", "vendor/lib")).toBe("/work/app/vendor/lib")
    expect(parseGitTarget(gitTargetInside(gitTargetFromRemote("ws", "app"), "vendor/lib"))).toEqual(
      {
        kind: "remote",
        workspaceId: "ws",
        relativePath: "app/vendor/lib",
      }
    )
    expect(parseGitTarget(gitTargetInside(gitTargetFromRemote("ws", ""), "lib"))).toEqual({
      kind: "remote",
      workspaceId: "ws",
      relativePath: "lib",
    })
    expect(
      parseGitTarget(gitTargetInside(gitTargetFromPluginCache("docs", ["repo"]), "vendor/lib"))
    ).toEqual({ kind: "plugin-cache", pluginId: "docs", segments: ["repo", "vendor", "lib"] })
  })

  it("round-trips a plugin cache without exposing a host path", () => {
    const key = gitTargetFromPluginCache("docs-plugin", ["github.com", "openai", "codex"])

    expect(key).not.toContain("github.com")
    expect(parseGitTarget(key)).toEqual({
      kind: "plugin-cache",
      pluginId: "docs-plugin",
      segments: ["github.com", "openai", "codex"],
    })
    expect(gitTargetArgs(key)).toEqual({
      workspaceRef: {
        kind: "plugin-cache",
        pluginId: "docs-plugin",
        segments: ["github.com", "openai", "codex"],
      },
    })
  })
})
