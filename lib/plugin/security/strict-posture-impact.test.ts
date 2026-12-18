/** @jest-environment jsdom */

import type { PluginPermissionRow } from "@/lib/db/plugin-types"
import type { PluginPermission } from "@/types/plugin"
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

  it("names plugins holding a network permission without declared domains", () => {
    const impact = computeStrictPostureImpact({
      plugins: [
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
          pluginId: "ruled",
          permissions: ["network:websocket"],
          networkAccess: { rules: [{ domain: "b.com" } as never] },
        },
        { pluginId: "revoked", permissions: ["network:fetch"] },
        { pluginId: "offline", permissions: ["clipboard:read"] },
      ],
      decisions: [decision("revoked", "network:fetch", { revoked: true })],
      defaultTier,
    })
    expect(impact.network).toEqual([
      { pluginId: "empty", reason: "no-allowed-domains" },
      { pluginId: "none", reason: "no-allowed-domains" },
    ])
  })
})

describe("loadStrictPostureImpact", () => {
  it("reads installed plugin manifests and saved decisions from the account database", async () => {
    jest.mocked(listPlugins).mockResolvedValueOnce([
      {
        id: "p",
        manifest: { permissions: ["clipboard:read", 42, "network:fetch"] },
      } as never,
      { id: "bare", manifest: {} } as never,
    ])
    jest
      .mocked(listAllPermissionDecisions)
      .mockResolvedValueOnce([decision("p", "network:fetch", { decision: "allow" })])

    const impact = await loadStrictPostureImpact()

    expect(impact).toEqual({
      network: [{ pluginId: "p", reason: "no-allowed-domains" }],
      permissions: [{ pluginId: "p", permission: "clipboard:read", from: "silent", to: "confirm" }],
    })
  })
})
