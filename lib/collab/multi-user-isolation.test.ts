import fs from "node:fs"
import path from "node:path"

import {
  ADR_0272_DEFAULTS,
  PRIVATE_CONTENT_ACTIONS,
  PRIVATE_GOVERNANCE_ACTIONS,
  defaultAssistanceChannels,
  evaluateFourDimPoolHealth,
  resolvePrivateRunProjection,
} from "./multi-user-isolation"

const REPO_ROOT = path.resolve(__dirname, "../..")

describe("ADR-0272 TypeScript multi-user isolation contracts", () => {
  it("pins protocol/collab-capabilities-v2.json actions and Q1/Q2/Q3 policy defaults", () => {
    const v2 = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "protocol/collab-capabilities-v2.json"), "utf8")
    )
    const desktopPolicy = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, "protocol/multi-user-desktop-command-policy.json"),
        "utf8"
      )
    )
    expect([...PRIVATE_GOVERNANCE_ACTIONS]).toEqual(v2.privateGovernanceActions)
    expect([...PRIVATE_CONTENT_ACTIONS]).toEqual(v2.privateContentActions)
    expect(ADR_0272_DEFAULTS.q1RunAuthLeaseSeconds).toBe(
      desktopPolicy.defaults.q1RunAuthLeaseSeconds
    )
    expect(ADR_0272_DEFAULTS.q1RunAuthRenewSeconds).toBe(
      desktopPolicy.defaults.q1RunAuthRenewSeconds
    )
    expect(ADR_0272_DEFAULTS.q1AssistanceMaxSeconds).toBe(
      desktopPolicy.defaults.q1AssistanceMaxSeconds
    )
    expect(ADR_0272_DEFAULTS.q2OffboardingQuarantineDays).toBe(
      desktopPolicy.defaults.q2OffboardingQuarantineDays
    )
    expect(ADR_0272_DEFAULTS.q3MaxDesktopsPerMember).toBe(
      desktopPolicy.defaults.q3MaxDesktopsPerMember
    )
    expect(ADR_0272_DEFAULTS.q3MaxBackgroundTasksPerMember).toBe(
      desktopPolicy.defaults.q3MaxBackgroundTasksPerMember
    )
  })

  it("enforces admin minimal projection with zero private content visibility", () => {
    const admin = resolvePrivateRunProjection("org_admin_default", {
      resourceRef: "res_91f0a2c8",
      ownerLabel: "Member A",
      hostId: "org-host-bj-01",
      status: "running",
    })
    expect(admin.canViewPrivateContent).toBe(false)
    expect(admin.canViewSafeEventProjection).toBe(false)
    expect(admin.canSendInput).toBe(false)
    expect(admin.canPauseOrReclaim).toBe(true)
    expect(admin.canAdjustQuota).toBe(true)

    const owner = resolvePrivateRunProjection("owner_of_resource", {
      resourceRef: "res_91f0a2c8",
      ownerLabel: "Member A",
      hostId: "org-host-bj-01",
      status: "running",
    })
    expect(owner.canViewPrivateContent).toBe(true)
    expect(owner.canAdjustQuota).toBe(false)
  })

  it("evaluates 4-dim pool saturation while protecting the interactive lane and low-watermark", () => {
    const health = evaluateFourDimPoolHealth({
      totalCpuMillis: 16000,
      systemReserveCpuMillis: 4000,
      interactiveReserveCpuMillis: 4000,
      derivedUsedCpuMillis: 8000,
      interactiveUsedCpuMillis: 1000,
      storageUsedMib: 1800,
      storageLimitMib: 5120,
      inodesUsed: 14000,
      inodesLimit: 100000,
      nodeFreeDiskPercent: 64,
      nodeLowWatermarkPercent: 15,
    })
    expect(health).toEqual({
      derivedSaturated: true,
      interactiveLaneAvailable: true,
      storageReadOnlyTriggered: false,
    })
  })

  it("defaults all 6 remote assistance channels to OFF", () => {
    expect(Object.values(defaultAssistanceChannels()).every((v) => v === false)).toBe(true)
  })
})
