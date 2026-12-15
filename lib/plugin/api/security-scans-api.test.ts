jest.mock("@/lib/execution/control-handlers", () => ({
  registerSecurityScanRunController: jest.fn(() => jest.fn()),
}))
jest.mock("@/lib/execution/security-scan-bridge", () => ({
  syncSecurityScanExecutionRun: jest.fn(async () => undefined),
}))

import { registerSecurityScanRunController } from "@/lib/execution/control-handlers"
import { syncSecurityScanExecutionRun } from "@/lib/execution/security-scan-bridge"
import {
  __resetSecurityScanOwnershipForTesting,
  createSecurityScansAPI,
} from "./security-scans-api"

describe("createSecurityScansAPI", () => {
  beforeEach(() => {
    __resetSecurityScanOwnershipForTesting()
    jest.clearAllMocks()
  })

  it("delegates run projection and cancellation ownership", async () => {
    const api = createSecurityScansAPI("plugin-a")
    const record = {
      runId: "scan-1",
      target: "example.com",
      startedAt: 1,
      status: "running" as const,
      findingsCount: 0,
    }
    const controller = new AbortController()

    await api.syncExecutionRun(record)
    const dispose = api.registerRunController("execution:security-scan:scan-1", controller)

    expect(syncSecurityScanExecutionRun).toHaveBeenCalledWith(record)
    expect(registerSecurityScanRunController).toHaveBeenCalledWith(
      "execution:security-scan:scan-1",
      controller
    )
    dispose()
  })

  it("rejects cross-plugin run sync and controller hijacking", async () => {
    const owner = createSecurityScansAPI("plugin-a")
    const intruder = createSecurityScansAPI("plugin-b")
    const record = {
      runId: "scan-owned",
      target: "example.com",
      startedAt: 1,
      status: "running" as const,
      findingsCount: 0,
    }
    await owner.syncExecutionRun(record)
    await expect(intruder.syncExecutionRun(record)).rejects.toThrow("owned by")

    const dispose = owner.registerRunController(
      "execution:security-scan:scan-owned",
      new AbortController()
    )
    expect(() =>
      intruder.registerRunController("execution:security-scan:scan-owned", new AbortController())
    ).toThrow("owned by")
    dispose()
  })
})
