import type { ProjectRuntimeSelection } from "@cognia/plugin-contract/types/project-environment"

import {
  assertRuntimeSelection,
  decideRunPlace,
  FOLLOWS_HOST,
  isValidCatalogEntryId,
  isValidEnvironmentSlug,
  isValidSandboxProviderId,
  runtimeSelectionProblems,
} from "./runtime-selection"

const full: ProjectRuntimeSelection = {
  source: { kind: "catalog", catalogEntryId: "python-3.12" },
  sizeClassId: "medium-4c8g",
  lifecycle: "ephemeral",
  isolationMinimum: "gvisor",
  bundlePin: { digest: `sha256:${"a".repeat(64)}`, releaseTag: "v1.2.0" },
  egressPresetIds: ["npm-mirror", "github"],
  target: { kind: "provider", providerId: "e2b-prod" },
  updatedAt: 1_700_000_000_000,
}

function fields(selection: unknown) {
  return runtimeSelectionProblems(selection).map((problem) => problem.field)
}

describe("runtimeSelectionProblems", () => {
  it("accepts a full selection and the one that follows the Host", () => {
    expect(runtimeSelectionProblems(full)).toEqual([])
    expect(runtimeSelectionProblems(FOLLOWS_HOST)).toEqual([])
  })

  it("mirrors the Rust id grammars", () => {
    expect(isValidCatalogEntryId("legacy-env")).toBe(true)
    expect(isValidCatalogEntryId("node.22_lts")).toBe(true)
    expect(isValidCatalogEntryId("Node")).toBe(false)
    expect(isValidCatalogEntryId("-node")).toBe(false)
    expect(isValidCatalogEntryId("a".repeat(65))).toBe(false)
    expect(isValidEnvironmentSlug("medium-4c8g")).toBe(true)
    expect(isValidEnvironmentSlug("medium.4c")).toBe(false)
    expect(isValidEnvironmentSlug("a".repeat(64))).toBe(false)
  })

  it("reports every malformed field at once", () => {
    expect(
      fields({
        source: { kind: "catalog", catalogEntryId: "Python" },
        sizeClassId: "Large",
        lifecycle: "forever",
        isolationMinimum: "kata",
        bundlePin: { digest: "v1", releaseTag: " " },
        egressPresetIds: ["github", "github", "Bad"],
        target: { kind: "local", providerId: "e2b" },
        updatedAt: Number.NaN,
        image: "node:22",
      })
    ).toEqual([
      "image",
      "source.catalogEntryId",
      "sizeClassId",
      "lifecycle",
      "isolationMinimum",
      "bundlePin.digest",
      "bundlePin.releaseTag",
      "egressPresetIds[1]",
      "egressPresetIds[2]",
      "target",
      "updatedAt",
    ])
  })

  it.each(["browserSidecar", "localContainer", "hostProcess"])(
    "refuses the deleted %s switch like any other unknown field",
    (field) => {
      expect(fields({ ...FOLLOWS_HOST, [field]: false })).toEqual([field])
    }
  )

  it("keeps the source union closed", () => {
    expect(fields({ ...FOLLOWS_HOST, source: { kind: "auto", catalogEntryId: "x" } })).toEqual([
      "source",
    ])
    expect(fields({ ...FOLLOWS_HOST, source: { kind: "declaration" } })).toEqual(["source.kind"])
    expect(fields({ ...FOLLOWS_HOST, source: "auto" })).toEqual(["source"])
    const named = { kind: "devcontainer", path: ".devcontainer/python/devcontainer.json" }
    expect(fields({ ...FOLLOWS_HOST, source: named })).toEqual([])
    expect(fields({ ...FOLLOWS_HOST, source: { ...named, digest: "x" } })).toEqual(["source"])
    for (const path of [undefined, "../devcontainer.json", "docker/devcontainer.json"]) {
      expect(fields({ ...FOLLOWS_HOST, source: { ...named, path } })).toEqual(["source.path"])
    }
    expect(
      fields({ ...full, bundlePin: { ...full.bundlePin, pinned: true }, egressPresetIds: "github" })
    ).toEqual(["bundlePin", "egressPresetIds"])
  })

  it("caps the preset count at the spec limit", () => {
    const ids = Array.from({ length: 65 }, (_, index) => `p${index}`)
    expect(fields({ ...full, egressPresetIds: ids })).toEqual(["egressPresetIds"])
  })

  it("requires one of the five run targets and keeps their union closed", () => {
    const base = { source: { kind: "auto" }, updatedAt: 1 }
    for (const kind of ["follow", "auto", "local", "process"]) {
      expect(fields({ ...base, target: { kind } })).toEqual([])
    }
    expect(fields(base)).toEqual(["target"])
    expect(fields({ ...base, target: { kind: "provider", providerId: "e2b-prod" } })).toEqual([])
    expect(fields({ ...base, target: { kind: "provider", providerId: "local" } })).toEqual([
      "target.providerId",
    ])
    expect(fields({ ...base, target: { kind: "local", providerId: "x" } })).toEqual(["target"])
    expect(fields({ ...base, target: { kind: "cloud" } })).toEqual(["target.kind"])
    expect(fields({ ...base, target: "auto" })).toEqual(["target"])
    expect(isValidSandboxProviderId("k8s-1")).toBe(true)
    expect(isValidSandboxProviderId("K8s")).toBe(false)
    expect(isValidSandboxProviderId("a".repeat(33))).toBe(false)
  })

  it("refuses a non-object selection", () => {
    expect(fields(null)).toEqual(["runtime"])
    expect(fields([])).toEqual(["runtime"])
  })
})

describe("assertRuntimeSelection", () => {
  it("passes a valid selection and lists every problem otherwise", () => {
    expect(() => assertRuntimeSelection(full)).not.toThrow()
    expect(() => assertRuntimeSelection({ ...full, lifecycle: "x", sizeClassId: "X" })).toThrow(
      "runtime.sizeClassId must be a size class id; runtime.lifecycle must be persistent or ephemeral"
    )
    expect(() => assertRuntimeSelection("auto")).toThrow("runtime must be an object")
  })
})

describe("decideRunPlace", () => {
  const desktop = { alwaysOn: false, multiTenant: false }
  const server = { alwaysOn: true, multiTenant: false }
  const shared = { alwaysOn: true, multiTenant: true }
  const on = (target: ProjectRuntimeSelection["target"]) => ({
    runtime: { ...FOLLOWS_HOST, target },
  })
  const process = { kind: "process" }
  const sandbox = (required: boolean, target: object = { kind: "auto" }) => ({
    kind: "sandbox",
    target,
    required,
  })
  const provider = { kind: "provider", providerId: "e2b" } as const

  it.each([
    // [what the environment says, on a desktop, on a server, on a shared Host]
    ["nothing", {}, process, sandbox(false), sandbox(true)],
    ["follow", on({ kind: "follow" }), process, sandbox(false), sandbox(true)],
    ["auto", on({ kind: "auto" }), sandbox(true), sandbox(true), sandbox(true)],
    [
      "local",
      on({ kind: "local" }),
      sandbox(true, { kind: "local" }),
      sandbox(true, { kind: "local" }),
      sandbox(true, { kind: "local" }),
    ],
    [
      "a provider",
      on(provider),
      sandbox(true, provider),
      sandbox(true, provider),
      sandbox(true, provider),
    ],
    [
      "process",
      on({ kind: "process" }),
      process,
      process,
      { kind: "refused", code: "org_host_process_forbidden" },
    ],
  ])("places %s", (_what, input, onDesktop, onServer, onShared) => {
    expect(decideRunPlace(input, desktop)).toEqual(onDesktop)
    expect(decideRunPlace(input, server)).toEqual(onServer)
    expect(decideRunPlace(input, shared)).toEqual(onShared)
  })

  describe.each([
    ["the policy", {}, { requireSandbox: true, requiredRuntimeCapabilities: [] }],
    ["a tier", { isolationMinimum: "container" as const }, undefined],
  ])("when %s requires isolation", (_way, over, policy) => {
    const isolated = (target: ProjectRuntimeSelection["target"]) => ({
      runtime: { ...FOLLOWS_HOST, target, ...over },
      policy,
    })

    it("takes a sandbox on every Host, a desktop included", () => {
      for (const host of [desktop, server, shared]) {
        expect(decideRunPlace(isolated({ kind: "follow" }), host)).toEqual(sandbox(true))
        expect(decideRunPlace(isolated(provider), host)).toEqual(sandbox(true, provider))
      }
    })

    it("refuses a Host process instead of dropping either setting", () => {
      for (const host of [desktop, server]) {
        expect(decideRunPlace(isolated({ kind: "process" }), host)).toEqual({
          kind: "refused",
          code: "host_process_isolation_conflict",
        })
      }
      expect(decideRunPlace(isolated({ kind: "process" }), shared)).toEqual({
        kind: "refused",
        code: "org_host_process_forbidden",
      })
    })
  })

  it("needs no selection for the policy to count", () => {
    expect(
      decideRunPlace({ policy: { requireSandbox: true, requiredRuntimeCapabilities: [] } }, desktop)
    ).toEqual(sandbox(true))
  })
})
