import { sandboxPlacementFrom, spawnSandboxField } from "./environment-placement"
import type { EnvironmentSpecResolution } from "@/lib/project-environment/resolve-environment-spec"
import type { EnvironmentSpec } from "@cognia/plugin-contract/types/sandbox/environment-spec"

const DIGEST = `sha256:${"a".repeat(64)}`

function spec(): EnvironmentSpec {
  return {
    version: 1,
    specDigest: "b".repeat(64),
    projectId: "prj1",
    source: { kind: "deployment-default", catalogEntryId: "default" },
    image: { registry: "ghcr.io", repository: "acme/dev", digest: DIGEST },
    bundle: { digest: DIGEST, releaseTag: "v1.2.3", pinned: false },
    isolation: { minimum: "container" },
    sizeClassId: "small",
    lifecycle: "persistent",
    user: {},
    containerEnv: {},
    lifecycleCommands: {},
    forwardPorts: [],
    egress: { tier: "allowlist", presetIds: [], approvedDomains: [] },
  }
}

describe("sandboxPlacementFrom", () => {
  it("carries the sealed spec and whether the Host may go on without a sandbox", () => {
    const resolution: EnvironmentSpecResolution = { kind: "resolved", spec: spec(), notices: [] }
    const outcome = sandboxPlacementFrom(resolution, true)

    expect(outcome).toEqual({
      kind: "placed",
      placement: { kind: "container", spec: resolution.spec, isolationMandatory: true },
      notices: [],
    })
  })

  // The spec always has a minimum tier because every sandbox runs at one.
  // Reading mandatoriness off the spec would make every sandboxed run refuse
  // on a daemon hiccup — the opposite of the Q40 default.
  it("does not infer mandatory isolation from the spec's own tier", () => {
    const outcome = sandboxPlacementFrom({ kind: "resolved", spec: spec(), notices: [] }, false)

    expect(outcome.kind).toBe("placed")
    if (outcome.kind !== "placed") throw new Error("unreachable")
    expect(outcome.placement.spec.isolation.minimum).toBe("container")
    expect(outcome.placement.isolationMandatory).toBe(false)
  })

  it("passes a fallback through with its reason", () => {
    expect(
      sandboxPlacementFrom(
        { kind: "fallback", code: "sandbox_fallback_pool_disabled", notices: [] },
        false
      )
    ).toEqual({ kind: "fallback", code: "sandbox_fallback_pool_disabled", notices: [] })
  })

  it("passes a refusal through with its detail", () => {
    expect(
      sandboxPlacementFrom(
        {
          kind: "refused",
          code: "catalog_entry_unavailable",
          detail: { catalogEntryId: "gone" },
          notices: [],
        },
        true
      )
    ).toEqual({
      kind: "refused",
      code: "catalog_entry_unavailable",
      detail: { catalogEntryId: "gone" },
      notices: [],
    })
  })

  it("keeps the resolver's notices so a person sees why", () => {
    const outcome = sandboxPlacementFrom(
      {
        kind: "resolved",
        spec: spec(),
        notices: [{ code: "environment_approval_pending" }],
      },
      false
    )

    expect(outcome.kind === "placed" && outcome.notices).toEqual([
      { code: "environment_approval_pending" },
    ])
  })
})

describe("spawnSandboxField", () => {
  // Q39: with nothing selected the spawn payload must be byte-for-byte what it
  // was before this subsystem existed. An explicit `sandbox: undefined` is not
  // that — it names the key.
  it("adds no key at all on the off path", () => {
    const field = spawnSandboxField({ kind: "off" })
    expect(Object.keys(field)).toEqual([])
    expect("sandbox" in field).toBe(false)
  })

  it("adds no key on a fallback or a refusal either", () => {
    expect(
      Object.keys(
        spawnSandboxField({
          kind: "fallback",
          code: "sandbox_fallback_bundle_unavailable",
          notices: [],
        })
      )
    ).toEqual([])
    expect(
      Object.keys(
        spawnSandboxField({ kind: "refused", code: "sandbox_pool_disabled", notices: [] })
      )
    ).toEqual([])
  })

  it("adds the placement when there is one", () => {
    const placement = { kind: "container" as const, spec: spec(), isolationMandatory: false }
    expect(spawnSandboxField({ kind: "placed", placement, notices: [] })).toEqual({
      sandbox: placement,
    })
  })
})
