import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import {
  canToggleServiceConnection,
  managedMcpHold,
  projectServiceConnection,
  restoredServiceStatus,
  serviceSuspension,
} from "./suspension"

const row: ServiceConnection = {
  id: "row",
  pluginId: "items",
  serviceId: "items",
  providerId: "integration",
  providerRef: { kind: "integration", accountId: "work" },
  runtimeTargetId: "local",
  status: "suspended",
  providerFingerprint: "fp",
  enabledSurfaces: ["chat"],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
}

it("distinguishes a disabled account from an older user pause", () => {
  const legacy = { ...row, suspendedFromStatus: "needs-auth" as const }
  expect(serviceSuspension(row)).toBe("account")
  expect(canToggleServiceConnection(row)).toBe(false)
  expect(canToggleServiceConnection(legacy)).toBe(true)
  const refreshed = projectServiceConnection(legacy, { ...row, status: "connected" })
  expect(refreshed).toMatchObject({ status: "suspended", suspendedBy: "user" })
  expect(restoredServiceStatus(refreshed)).toBe("connected")
})

it("respects the account owner when a manual pause overlaps reactivation", () => {
  const disabled = projectServiceConnection(
    { ...row, suspendedBy: "both", suspendedFromStatus: "connected" },
    row
  )
  expect(serviceSuspension(disabled)).toBe("both")
  expect(canToggleServiceConnection(disabled)).toBe(true)
  expect(restoredServiceStatus(disabled)).toBe("suspended")
  expect(projectServiceConnection({ ...row, suspendedBy: "plugin" }, row)).toEqual(row)
})

describe("managedMcpHold", () => {
  const server = {
    id: "server",
    managedBy: {
      pluginId: "items",
      serviceId: "items",
      providerId: "integration",
      contributionId: "preset",
      sourceVersion: "1",
      specFingerprint: "fp",
    },
  }
  const mcp: ServiceConnection = {
    ...row,
    status: "pending",
    providerRef: { kind: "mcp", serverId: "server" },
  }

  it.each([
    ["an unreviewed service is free", mcp, null],
    ["a paused one", { ...mcp, status: "suspended", suspendedBy: "user" }, "paused"],
    [
      "a pause under a disabled plugin",
      { ...mcp, status: "suspended", suspendedBy: "both" },
      "paused",
    ],
    ["a disabled plugin", { ...mcp, status: "suspended", suspendedBy: "plugin" }, "plugin-off"],
    ["a vendor that is not open", { ...mcp, status: "blocked" }, "vendor-pending"],
    ["an expired sign-in", { ...mcp, status: "needs-auth" }, "needs-auth"],
    ["no connection", undefined, "unavailable"],
    [
      "another server's connection",
      { ...mcp, providerRef: { kind: "mcp", serverId: "x" } },
      "unavailable",
    ],
    ["a connection of another version", { ...mcp, providerFingerprint: "old" }, "unavailable"],
  ] as Array<[string, ServiceConnection | undefined, string | null]>)(
    "%s",
    (_name, connection, hold) => {
      expect(managedMcpHold(server, connection)).toBe(hold)
    }
  )

  it("never holds a server the user created", () => {
    expect(managedMcpHold({ id: "mine" }, undefined)).toBeNull()
  })
})
