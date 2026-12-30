import type { ServiceConnection } from "@cognia/plugin-contract/types/external-service"
import {
  canToggleServiceConnection,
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
