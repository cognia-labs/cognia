import {
  dependenciesOf,
  unmetCogpackDependencies,
  type CogpackDependencyMember,
  type CogpackInstalledPlugin,
} from "./dependencies"

const install = jest.fn()

function member(
  id: string,
  version: string,
  dependencies: Record<string, string> = {},
  extra: Partial<CogpackDependencyMember> = {}
): CogpackDependencyMember {
  return {
    member: { id, version },
    manifest: { dependencies },
    reviewAfterInstall: false,
    install,
    ...extra,
  }
}

const installed = (
  version: string,
  dependencies: Record<string, string> = {}
): CogpackInstalledPlugin => ({ version, dependencies })

describe("unmetCogpackDependencies", () => {
  // A needs B ^2; the cogpack carries B 1.0.0 (I04).
  const members = [member("a", "1.0.0", { b: "^2.0.0" }), member("b", "1.0.0")]

  it("checks a member's requirement against the version the cogpack installs of another member", () => {
    expect(unmetCogpackDependencies(members, {}, new Set(["a", "b"]))).toEqual([
      { pluginId: "a", dependencyId: "b", constraint: "^2.0.0", pinnedVersion: "1.0.0" },
    ])
  })

  it("checks it against the installed version the user keeps", () => {
    expect(unmetCogpackDependencies(members, { b: installed("1.5.0") }, new Set(["a"]))).toEqual([
      { pluginId: "a", dependencyId: "b", constraint: "^2.0.0", installedVersion: "1.5.0" },
    ])
    expect(unmetCogpackDependencies(members, { b: installed("2.1.0") }, new Set(["a"]))).toEqual([])
  })

  it("reports a skipped member that is not installed as missing", () => {
    expect(unmetCogpackDependencies(members, {}, new Set(["a"]))).toEqual([
      { pluginId: "a", dependencyId: "b", constraint: "^2.0.0" },
    ])
  })

  it("asks nothing of a member that will be absent", () => {
    expect(unmetCogpackDependencies(members, {}, new Set(["b"]))).toEqual([])
  })

  it("reads a kept member's requirements from its installed copy", () => {
    const kept = [member("a", "2.0.0", { b: "^2.0.0" }), member("b", "2.0.0")]
    expect(
      unmetCogpackDependencies(
        kept,
        { a: installed("1.0.0", { c: "^1.0.0" }), b: installed("2.0.0") },
        new Set()
      )
    ).toEqual([{ pluginId: "a", dependencyId: "c", constraint: "^1.0.0" }])
  })

  it("leaves a git member's requirements to its own review", () => {
    expect(
      unmetCogpackDependencies(
        [member("a", "1.0.0", {}, { manifest: undefined, reviewAfterInstall: true })],
        {},
        new Set(["a"])
      )
    ).toEqual([])
  })

  it("cannot install a member that has nothing to install", () => {
    const unavailable = [
      member("a", "1.0.0", { b: "^2.0.0" }),
      member("b", "2.0.0", {}, { install: undefined }),
    ]
    expect(unmetCogpackDependencies(unavailable, {}, new Set(["a", "b"]))).toEqual([
      { pluginId: "a", dependencyId: "b", constraint: "^2.0.0" },
    ])
  })
})

describe("dependenciesOf", () => {
  it("keeps string constraints and ignores anything else", () => {
    expect(dependenciesOf({ dependencies: { a: "^1.0.0", b: 2 } })).toEqual({ a: "^1.0.0" })
    expect(dependenciesOf({ dependencies: "a" })).toEqual({})
    expect(dependenciesOf(undefined)).toEqual({})
  })
})
