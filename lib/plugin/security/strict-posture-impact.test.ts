/** @jest-environment jsdom */

import type { PluginPermissionRow } from "@/lib/db/plugin-types"
import type { PluginPermission } from "@cognia/plugin-contract/types/plugin/index"
import { createPermissionGuard, resetPermissionGuard } from "./permission-guard"
import { computeStrictPostureImpact, loadStrictPostureImpact } from "./strict-posture-impact"

jest.mock("@/lib/db/plugins", () => ({ listPlugins: jest.fn(async () => []) }))
jest.mock("@/lib/db/plugin-permissions", () => ({
  ...jest.requireActual("@/lib/db/plugin-permissions"),
  listAllPermissionDecisions: jest.fn(async () => []),
}))
import { listPlugins } from "@/lib/db/plugins"
import { listAllPermissionDecisions } from "@/lib/db/plugin-permissions"

const defaultTier = (permission: PluginPermission) =>
  createPermissionGuard().getDefaultTier(permission)

function decision(
  pluginId: string,
  permission: string,
  overrides: Partial<PluginPermissionRow> = {}
): PluginPermissionRow {
  return { pluginId, permission, decision: "default", grantedAt: 1, ...overrides }
}

afterEach(() => resetPermissionGuard())

describe("computeStrictPostureImpact", () => {
  it("moves every declared silent permission to confirm unless a saved allow exempts it", () => {
    const impact = computeStrictPostureImpact({
      plugins: [
        {
          pluginId: "b",
          permissions: ["clipboard:read", "shell:execute", "filesystem:read", "settings:read"],
        },
        { pluginId: "a", permissions: ["session:write"] },
      ],
      decisions: [
        decision("b", "filesystem:read", { decision: "allow" }),
        decision("b", "settings:read", { decision: "deny" }),
        decision("b", "clipboard:read", { decision: "ask" }),
        decision("a", "session:write", { revoked: true }),
      ],
      defaultTier,
    })

    // b: clipboard:read already asks (saved), shell:execute asks by default,
    // filesystem:read is allowed by the person, settings:read is denied.
    // a: session:write is revoked; its legacy expansion session:delete is not.
    expect(defaultTier("shell:execute")).toBe("confirm")
    expect(impact.permissions).toEqual([
      { pluginId: "a", permission: "session:delete", from: "silent", to: "confirm" },
    ])
    expect(impact.network).toEqual([])
  })

  it("lists every declared silent permission of a plugin with no saved decisions, sorted", () => {
    const impact = computeStrictPostureImpact({
      plugins: [{ pluginId: "p", permissions: ["settings:read", "clipboard:read"] }],
      decisions: [decision("other", "clipboard:read", { decision: "allow" })],
      defaultTier,
    })
    expect(impact.permissions).toEqual([
      { pluginId: "p", permission: "clipboard:read", from: "silent", to: "confirm" },
      { pluginId: "p", permission: "settings:read", from: "silent", to: "confirm" },
    ])
  })

  it("names the plugins whose wildcard egress Strict stops, with the names they keep", () => {
    const impact = computeStrictPostureImpact({
      plugins: [
        // Refused under both postures: Strict changes nothing for them.
        { pluginId: "none", permissions: ["network:fetch"] },
        {
          pluginId: "empty",
          permissions: ["network:upload"],
          networkAccess: { allowedDomains: [" "] },
        },
        {
          pluginId: "listed",
          permissions: ["network:fetch"],
          networkAccess: { allowedDomains: ["a.com"] },
        },
        {
          pluginId: "wild",
          permissions: ["network:fetch"],
          networkAccess: { allowedDomains: ["*"] },
        },
        {
          pluginId: "wild-and-named",
          permissions: ["network:websocket"],
          networkAccess: { allowedDomains: ["*", "b.com"] },
        },
        {
          pluginId: "wild-rule",
          permissions: ["network:fetch"],
          networkAccess: { rules: [{ domain: "*", methods: ["GET"], paths: ["*"] }] },
        },
        {
          // `*` only clamps named rules: it reaches c.com and nothing else.
          pluginId: "clamped",
          permissions: ["network:fetch"],
          networkAccess: {
            allowedDomains: ["*"],
            rules: [{ domain: "c.com", methods: ["GET"], paths: ["*"] }],
          },
        },
        {
          pluginId: "edited",
          permissions: ["network:fetch"],
          networkAccess: { allowedDomains: ["*"] },
          networkOverrides: { added: ["granted.com"], removed: [] },
        },
        {
          pluginId: "wildcard-removed",
          permissions: ["network:fetch"],
          networkAccess: { allowedDomains: ["*"] },
          networkOverrides: { added: ["only.com"], removed: ["*"] },
        },
        {
          pluginId: "wildcard-added",
          permissions: ["network:fetch"],
          networkAccess: { allowedDomains: ["a.com"] },
          networkOverrides: { added: ["*"], removed: [] },
        },
        {
          pluginId: "revoked",
          permissions: ["network:fetch"],
          networkAccess: { allowedDomains: ["*"] },
        },
        {
          pluginId: "offline",
          permissions: ["clipboard:read"],
          networkAccess: { allowedDomains: ["*"] },
        },
      ],
      decisions: [decision("revoked", "network:fetch", { revoked: true })],
      defaultTier,
    })
    expect(impact.network).toEqual([
      { pluginId: "edited", reason: "wildcard-egress", keptDomains: ["granted.com"] },
      { pluginId: "wild", reason: "wildcard-egress", keptDomains: [] },
      { pluginId: "wild-and-named", reason: "wildcard-egress", keptDomains: ["b.com"] },
      { pluginId: "wild-rule", reason: "wildcard-egress", keptDomains: [] },
      { pluginId: "wildcard-added", reason: "wildcard-egress", keptDomains: ["a.com"] },
    ])
  })
})

describe("loadStrictPostureImpact", () => {
  it("reads installed plugin manifests and saved decisions from the account database", async () => {
    jest.mocked(listPlugins).mockResolvedValueOnce([
      {
        id: "p",
        manifest: {
          permissions: ["clipboard:read", 42, "network:fetch"],
          networkAccess: { allowedDomains: ["*"] },
        },
        userOverrides: { network: { added: ["kept.com"], removed: [] } },
      } as never,
      { id: "undeclared", manifest: { permissions: ["network:fetch"] } } as never,
      { id: "bare", manifest: {} } as never,
    ])
    jest
      .mocked(listAllPermissionDecisions)
      .mockResolvedValueOnce([decision("p", "network:fetch", { decision: "allow" })])

    const impact = await loadStrictPostureImpact()

    expect(impact).toEqual({
      network: [{ pluginId: "p", reason: "wildcard-egress", keptDomains: ["kept.com"] }],
      permissions: [{ pluginId: "p", permission: "clipboard:read", from: "silent", to: "confirm" }],
    })
  })
})
