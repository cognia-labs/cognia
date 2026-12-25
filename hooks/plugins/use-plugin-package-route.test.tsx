/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

jest.mock("@/lib/plugin/core/mirrored-client", () => ({ isMirroredPluginClient: () => true }))

import {
  __resetRuntimeSnapshotForTesting,
  setRuntimeSnapshot,
} from "@/lib/runtime/runtime-snapshot-store"

import { usePluginPackageRoute } from "./use-plugin-package-route"

const paired = (connectionState: "online" | "offline") => ({
  target: { id: "h", kind: "companion", platform: "web" } as never,
  vaultState: "unlocked" as const,
  connectionState,
  host: {
    compatible: true,
    operations: ["plugin_install_from_github", "host_admin_lease_issue"],
  },
})

afterEach(() => act(() => __resetRuntimeSnapshotForTesting()))

it("follows the Host's connection and words why it cannot be asked", () => {
  const { result } = renderHook(() => usePluginPackageRoute("install"))
  expect(result.current).toEqual({
    route: { kind: "blocked", reason: "noHost" },
    blockedText: expect.stringContaining("desktop app or a connected Host"),
  })
  act(() => setRuntimeSnapshot(paired("offline")))
  expect(result.current.blockedText).toContain("offline")
  act(() => setRuntimeSnapshot(paired("online")))
  expect(result.current).toEqual({ route: { kind: "host" }, blockedText: null })
})
