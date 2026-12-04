/** @jest-environment jsdom */

import { listPermissionDecisions, putPermissionDecision } from "@/lib/db/plugin-permissions"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import {
  decisionsFromRows,
  forgetPermissionDecisions,
  loadPermissionDecisions,
  recordCapabilityReview,
  recordRevocation,
  recordTierDecision,
  restorePermissionDecisions,
  snapshotPermissionDecisions,
} from "./permission-decisions"
import { getPermissionGuard, resetPermissionGuard } from "./permission-guard"
import type { PluginPermission } from "@/types/plugin"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  resetPermissionGuard()
})
afterAll(dbFixture.dispose)

const PLUGIN = "com.example.decisions"
const DECLARED: PluginPermission[] = ["clipboard:read", "filesystem:read", "shell:execute"]

/** A fresh process: new guard, decisions read back from the account database. */
async function restartAndRegister(): Promise<void> {
  resetPermissionGuard()
  await loadPermissionDecisions(PLUGIN)
  getPermissionGuard().registerPlugin(PLUGIN, DECLARED)
}

describe("permission decisions", () => {
  it("keeps a revocation through a restart that rebuilds grants from the manifest", async () => {
    const guard = getPermissionGuard()
    guard.registerPlugin(PLUGIN, DECLARED)
    guard.revoke(PLUGIN, "clipboard:read")
    await recordRevocation(PLUGIN, ["clipboard:read"], true)

    await restartAndRegister()

    const restarted = getPermissionGuard()
    expect(restarted.getPluginPermissions(PLUGIN)).not.toContain("clipboard:read")
    expect(restarted.isRevoked(PLUGIN, "clipboard:read")).toBe(true)
    expect(restarted.getPluginPermissions(PLUGIN)).toContain("filesystem:read")
  })

  it("granting back clears the saved revocation", async () => {
    getPermissionGuard().registerPlugin(PLUGIN, DECLARED)
    await recordRevocation(PLUGIN, ["clipboard:read"], true)
    await recordRevocation(PLUGIN, ["clipboard:read"], false)

    expect(await listPermissionDecisions(PLUGIN)).toEqual([])
    await restartAndRegister()
    expect(getPermissionGuard().getPluginPermissions(PLUGIN)).toContain("clipboard:read")
  })

  it("keeps a chosen tier and stores nothing for the default tier", async () => {
    const guard = getPermissionGuard()
    guard.registerPlugin(PLUGIN, DECLARED)
    guard.setTier(PLUGIN, "filesystem:read", "forbid")
    await recordTierDecision(PLUGIN, "filesystem:read", "forbid")
    // shell:execute is dangerous: "confirm" is its default, so no row.
    await recordTierDecision(PLUGIN, "shell:execute", "confirm")

    expect(await listPermissionDecisions(PLUGIN)).toEqual([
      expect.objectContaining({ permission: "filesystem:read", decision: "deny" }),
    ])

    await restartAndRegister()
    expect(getPermissionGuard().getTier(PLUGIN, "filesystem:read")).toBe("forbid")
    expect(getPermissionGuard().getTier(PLUGIN, "shell:execute")).toBe("confirm")
  })

  it("records a capability review: ticked dangerous ones allowed, unticked ones revoked", async () => {
    const guard = getPermissionGuard()
    guard.registerPlugin(PLUGIN, DECLARED)
    expect(guard.getTier(PLUGIN, "shell:execute")).toBe("confirm")

    await recordCapabilityReview(PLUGIN, DECLARED, new Set(["shell:execute", "filesystem:read"]))

    // Applied live: the ticked dangerous capability no longer asks.
    expect(guard.getTier(PLUGIN, "shell:execute")).toBe("silent")
    expect(await listPermissionDecisions(PLUGIN)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ permission: "shell:execute", decision: "allow" }),
        expect.objectContaining({ permission: "clipboard:read", revoked: true }),
      ])
    )

    await restartAndRegister()
    const restarted = getPermissionGuard()
    expect(restarted.getTier(PLUGIN, "shell:execute")).toBe("silent")
    expect(restarted.getPluginPermissions(PLUGIN).sort()).toEqual([
      "filesystem:read",
      "shell:execute",
    ])
  })

  it("restores a snapshot over decisions a failed replacement wrote", async () => {
    getPermissionGuard().registerPlugin(PLUGIN, DECLARED)
    await recordRevocation(PLUGIN, ["clipboard:read"], true)
    const snapshot = await snapshotPermissionDecisions(PLUGIN)

    await recordCapabilityReview(PLUGIN, DECLARED, new Set(["clipboard:read"]))
    await restorePermissionDecisions(PLUGIN, snapshot)

    expect(await listPermissionDecisions(PLUGIN)).toEqual(snapshot)
    const durable = getPermissionGuard().getDurableDecisions(PLUGIN)
    expect([...(durable?.revoked ?? [])]).toEqual(["clipboard:read"])
    expect(durable?.tiers.size).toBe(0)
  })

  it("forgets every decision when the plugin is uninstalled", async () => {
    getPermissionGuard().registerPlugin(PLUGIN, DECLARED)
    await recordRevocation(PLUGIN, ["clipboard:read"], true)

    await forgetPermissionDecisions(PLUGIN)

    expect(await listPermissionDecisions(PLUGIN)).toEqual([])
    expect(getPermissionGuard().getDurableDecisions(PLUGIN)).toBeUndefined()
    getPermissionGuard().registerPlugin(PLUGIN, DECLARED)
    expect(getPermissionGuard().getPluginPermissions(PLUGIN)).toContain("clipboard:read")
  })

  it("reads only the asked plugin's rows", async () => {
    await putPermissionDecision({
      pluginId: "other",
      permission: "clipboard:read",
      decision: "deny",
      revoked: true,
    })
    const decisions = await loadPermissionDecisions(PLUGIN)
    expect(decisions.revoked.size).toBe(0)
    expect(decisions.tiers.size).toBe(0)
    expect(
      decisionsFromRows(PLUGIN, [
        { pluginId: PLUGIN, permission: "a", decision: "ask", grantedAt: 1 },
        { pluginId: "other", permission: "b", decision: "deny", grantedAt: 1 },
      ]).tiers
    ).toEqual(new Map([["a", "confirm"]]))
  })
})
