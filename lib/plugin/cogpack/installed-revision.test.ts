import type {
  CogpackMember,
  CogpackMemberSource,
  PluginInstallOrigin,
} from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import {
  compareInstalledRevision,
  installedOriginOf,
  type InstalledRevision,
} from "./installed-revision"

const COMMIT = "0123456789abcdef0123456789abcdef01234567"
const OTHER_COMMIT = "fedcba9876543210fedcba9876543210fedcba98"
const SHA = "a".repeat(64)
const OTHER_SHA = "b".repeat(64)

function member(source: CogpackMemberSource): CogpackMember {
  return { id: "demo", name: "Demo", version: "1.0.0", optional: false, source }
}

function installed(origin: PluginInstallOrigin | undefined, version = "1.0.0"): InstalledRevision {
  return {
    row: { path: "/plugins/demo", version: "1.0.0" },
    record: origin ? { pluginId: "demo", version, origin, recordedAt: 1 } : undefined,
  }
}

describe("installedOriginOf", () => {
  it("recognises a browser built-in by its path, with no record", () => {
    expect(
      installedOriginOf({ row: { path: "builtin://demo", version: "1.0.0" }, record: undefined })
    ).toEqual({ kind: "builtin" })
  })

  it("ignores a record written for another version", () => {
    expect(installedOriginOf(installed({ kind: "local", via: "directory" }, "0.9.0"))).toBe(
      undefined
    )
  })
})

describe("compareInstalledRevision", () => {
  const github = { kind: "github", owner: "acme", repo: "demo", commit: COMMIT } as const
  const registry = {
    kind: "registry",
    registryUrl: "https://registry.example",
    version: "1.0.0",
    checksum: SHA,
  } as const
  const openvsx = {
    kind: "openvsx",
    namespace: "acme",
    name: "demo",
    version: "1.0.0",
    sha256: SHA,
    targetPlatform: "darwin-arm64",
  } as const

  it.each<[string, CogpackMemberSource, PluginInstallOrigin | undefined, string | null]>([
    ["the same commit", github, { ...github, owner: "ACME", commit: COMMIT.toUpperCase() }, null],
    ["another commit", github, { ...github, commit: OTHER_COMMIT }, "commit"],
    ["another repository", github, { ...github, repo: "fork" }, "source"],
    ["another subdirectory", github, { ...github, subdir: "packages/demo" }, "source"],
    ["a local folder", registry, { kind: "local", via: "directory" }, "source"],
    ["no record", registry, undefined, "unknown"],
    ["another registry", registry, { ...registry, registryUrl: "https://other.example" }, "source"],
    ["the same checksum", registry, registry, null],
    ["another checksum", registry, { ...registry, checksum: OTHER_SHA }, "content"],
    [
      "no checksum to confirm the pinned one",
      registry,
      { ...registry, checksum: undefined },
      "content",
    ],
    [
      "any checksum when none is pinned",
      { ...registry, checksum: undefined },
      { ...registry, checksum: OTHER_SHA },
      null,
    ],
    [
      "the same git commit",
      { kind: "git", url: "https://git.example/d.git", commit: COMMIT },
      { kind: "git", url: "https://git.example/d.git", commit: COMMIT },
      null,
    ],
    [
      "another git remote",
      { kind: "git", url: "https://git.example/d.git", commit: COMMIT },
      { kind: "git", url: "https://git.example/fork.git", commit: COMMIT },
      "source",
    ],
    [
      "another bundle",
      { kind: "url", bundleUrl: "https://cdn.example/d.zip", sha256: SHA },
      { kind: "url", bundleUrl: "https://cdn.example/d.zip", sha256: OTHER_SHA },
      "content",
    ],
    ["the same Open VSX build", openvsx, openvsx, null],
    ["another platform's build", openvsx, { ...openvsx, targetPlatform: "linux-x64" }, "platform"],
    [
      "a universal build without a platform",
      { ...openvsx, targetPlatform: "universal" },
      { ...openvsx, targetPlatform: undefined },
      null,
    ],
    ["another VSIX", openvsx, { ...openvsx, sha256: OTHER_SHA }, "content"],
    ["a dropped VSIX", openvsx, { kind: "local", via: "vsix" }, "source"],
    ["a built-in", { kind: "builtin" }, { kind: "local", via: "directory" }, "source"],
  ])("pinned vs %s", (_label, source, origin, expected) => {
    expect(compareInstalledRevision(member(source), installed(origin))).toBe(expected)
  })

  describe("an embedded member", () => {
    const embedded: CogpackMemberSource = {
      kind: "embedded",
      root: "plugins/demo",
      files: [
        { path: "plugins/demo/plugin.json", sha256: SHA },
        { path: "plugins/demo/dist/index.js", sha256: OTHER_SHA },
      ],
    }
    const withFiles = (files?: Record<string, string>): InstalledRevision => ({
      ...installed({ kind: "local", via: "directory" }),
      ...(files ? { files: new Map(Object.entries(files)) } : {}),
    })

    it("is the same when the installed files are, wherever they came from", () => {
      expect(
        compareInstalledRevision(
          member(embedded),
          withFiles({ "plugin.json": SHA, "dist/index.js": OTHER_SHA })
        )
      ).toBeNull()
    })

    it.each([
      ["a changed file", { "plugin.json": SHA, "dist/index.js": SHA }],
      ["a missing file", { "plugin.json": SHA }],
      ["an extra file", { "plugin.json": SHA, "dist/index.js": OTHER_SHA, "extra.js": SHA }],
    ])("differs in content with %s", (_label, files) => {
      expect(compareInstalledRevision(member(embedded), withFiles(files))).toBe("content")
    })

    it("cannot be compared when the installed files could not be read", () => {
      expect(compareInstalledRevision(member(embedded), withFiles())).toBe("unknown")
    })
  })
})
