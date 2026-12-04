/** @jest-environment jsdom */

import {
  deletePermissionDecisions,
  listAllPermissionDecisions,
  listPermissionDecisions,
  putPermissionDecision,
  replacePermissionDecisions,
} from "./plugin-permissions"
import { createDbTestFixture } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
})
afterAll(dbFixture.dispose)

describe("plugin permission decisions", () => {
  it("stores one decision per plugin and permission, stamping grantedAt", async () => {
    await putPermissionDecision({ pluginId: "p1", permission: "shell:execute", decision: "allow" })
    await putPermissionDecision({
      pluginId: "p1",
      permission: "shell:execute",
      decision: "deny",
      grantedBy: "user",
      grantedAt: 42,
    })

    expect(await listPermissionDecisions("p1")).toEqual([
      {
        pluginId: "p1",
        permission: "shell:execute",
        decision: "deny",
        grantedBy: "user",
        grantedAt: 42,
      },
    ])
  })

  it("keeps a revocation at the default tier and drops a row that carries no decision", async () => {
    await putPermissionDecision({
      pluginId: "p1",
      permission: "clipboard:read",
      decision: "default",
      revoked: true,
    })
    expect(await listPermissionDecisions("p1")).toEqual([
      expect.objectContaining({ permission: "clipboard:read", decision: "default", revoked: true }),
    ])

    await putPermissionDecision({
      pluginId: "p1",
      permission: "clipboard:read",
      decision: "default",
      revoked: false,
    })
    expect(await listPermissionDecisions("p1")).toEqual([])
  })

  it("lists only the asked plugin's rows", async () => {
    await putPermissionDecision({ pluginId: "p1", permission: "a", decision: "allow" })
    await putPermissionDecision({ pluginId: "p1", permission: "b", decision: "ask" })
    await putPermissionDecision({ pluginId: "p2", permission: "a", decision: "deny" })

    expect((await listPermissionDecisions("p1")).map((row) => row.permission).sort()).toEqual([
      "a",
      "b",
    ])
    expect(await listAllPermissionDecisions()).toHaveLength(3)
  })

  it("replaces a plugin's decisions wholesale without touching other plugins", async () => {
    await putPermissionDecision({ pluginId: "p1", permission: "a", decision: "allow" })
    await putPermissionDecision({ pluginId: "p1", permission: "b", decision: "ask" })
    await putPermissionDecision({ pluginId: "p2", permission: "a", decision: "deny" })

    await replacePermissionDecisions("p1", [
      { pluginId: "p1", permission: "c", decision: "default", revoked: true, grantedAt: 1 },
      // Neither a choice nor a revocation: not stored.
      { pluginId: "p1", permission: "d", decision: "default", grantedAt: 1 },
      // Another plugin's row in the snapshot is ignored.
      { pluginId: "p2", permission: "z", decision: "allow", grantedAt: 1 },
    ])

    expect(await listPermissionDecisions("p1")).toEqual([
      { pluginId: "p1", permission: "c", decision: "default", revoked: true, grantedAt: 1 },
    ])
    expect(await listPermissionDecisions("p2")).toEqual([
      expect.objectContaining({ permission: "a", decision: "deny" }),
    ])
  })

  it("deletes every decision for a plugin", async () => {
    await putPermissionDecision({ pluginId: "p1", permission: "a", decision: "allow" })
    await putPermissionDecision({ pluginId: "p2", permission: "a", decision: "deny" })

    await deletePermissionDecisions("p1")

    expect(await listPermissionDecisions("p1")).toEqual([])
    expect(await listPermissionDecisions("p2")).toHaveLength(1)
  })
})
