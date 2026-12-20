/**
 * @jest-environment jsdom
 */

import "fake-indexeddb/auto"

import { act, renderHook, waitFor } from "@testing-library/react"

import { createDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { putPermissionDecision } from "@/lib/db/plugin-permissions"

import { useStrictPostureImpact } from "./use-strict-posture-impact"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

describe("useStrictPostureImpact", () => {
  it("previews the strict posture from installed plugins and follows saved decisions", async () => {
    await getDb().plugins.put({
      id: "impact-plugin",
      name: "Impact",
      version: "1.0.0",
      status: "enabled",
      source: "local",
      type: "frontend",
      enabled: true,
      capabilities: [],
      path: "/plugins/impact",
      manifest: {
        permissions: ["clipboard:read", "network:fetch"],
        networkAccess: { allowedDomains: ["*", "api.example.com"] },
      },
    } as never)

    const { result } = renderHook(() => useStrictPostureImpact())
    await waitFor(() => expect(result.current.loading).toBe(false))
    const mine = () =>
      result.current.impact?.permissions.filter((entry) => entry.pluginId === "impact-plugin")
    expect(mine()).toEqual([
      { pluginId: "impact-plugin", permission: "clipboard:read", from: "silent", to: "confirm" },
    ])
    expect(result.current.impact?.network).toContainEqual({
      pluginId: "impact-plugin",
      reason: "wildcard-egress",
      keptDomains: ["api.example.com"],
    })

    await act(() =>
      putPermissionDecision({
        pluginId: "impact-plugin",
        permission: "clipboard:read",
        decision: "allow",
      })
    )
    await waitFor(() => expect(mine()).toEqual([]))

    // The person's allowlist edits are read from the row: taking the
    // wildcard away leaves nothing for Strict to stop.
    await act(() =>
      getDb().plugins.update("impact-plugin", {
        userOverrides: { network: { added: [], removed: ["*"] } },
      } as never)
    )
    await waitFor(() =>
      expect(
        result.current.impact?.network.some((entry) => entry.pluginId === "impact-plugin")
      ).toBe(false)
    )
  })
})
