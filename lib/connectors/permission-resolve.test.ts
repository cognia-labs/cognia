import {
  adapterAllowsHostCapability,
  resolveImHostCapabilities,
  restrictQueuedImPermissions,
} from "./permission-resolve"
import type { AdapterInstanceRow } from "@/lib/db/connector-types"

describe("IM permission resolution", () => {
  it("uses adapter host capabilities as ceilings, never as high-risk defaults", () => {
    // Annotated rather than `as const`: the row field is a mutable array, and a
    // readonly tuple is not assignable to it.
    const adapter: Pick<AdapterInstanceRow, "hostCapabilityCeiling"> = {
      hostCapabilityCeiling: ["computer_use", "ocr"],
    }
    expect(adapterAllowsHostCapability(adapter, "goal_driving")).toBe(false)
    expect(
      resolveImHostCapabilities({
        adapter,
        override: { allowComputerUse: true, allowOcr: undefined, allowGoalDriving: true },
        characterComputerUseEnabled: true,
      })
    ).toEqual({
      computer_use: true,
      ocr: true,
      goal_driving: false,
      schedule_tools: false,
    })
  })
})

it("keeps queued host and skill grants within both accepted and current policy", () => {
  const acceptedAdapter = {
    hostCapabilityCeiling: [],
    builtInSkillCeiling: ["lark.calendar.*"],
  } as unknown as AdapterInstanceRow
  const currentAdapter = {
    hostCapabilityCeiling: ["computer_use", "schedule_tools"],
    builtInSkillCeiling: ["lark.calendar.list", "lark.drive.*"],
  } as unknown as AdapterInstanceRow
  const old = { allowComputerUse: false, allowScheduleTools: false, allowOcr: false } as never
  const current = {
    allowComputerUse: true,
    allowScheduleTools: true,
    allowOcr: true,
    requireHitlForWrites: false,
  } as never
  const result = restrictQueuedImPermissions(acceptedAdapter, old, currentAdapter, current, [])
  expect(result.adapter.hostCapabilityCeiling).toEqual([])
  expect(result.adapter.builtInSkillCeiling).toEqual(["lark.calendar.list"])
  expect(result.override).toMatchObject({
    allowComputerUse: false,
    allowScheduleTools: false,
    allowOcr: false,
    requireHitlForWrites: true,
  })
  const revoked = restrictQueuedImPermissions(
    currentAdapter,
    current,
    { ...currentAdapter, builtInSkillCeiling: [] },
    current,
    []
  )
  expect(revoked.adapter.builtInSkillCeiling).toEqual([])
})

it("does not hand a queued turn an opt-in skill its conversation stopped naming (B05)", () => {
  const adapter = {} as AdapterInstanceRow
  const skills = [
    { id: "lark.calendar.list", family: "lark", imAccess: "always" as const },
    { id: "lark.calendar.delete", family: "lark", imAccess: "opt-in" as const },
  ]
  // Accepted while the conversation named the destructive skill; switched back
  // to inherit while the turn waited.
  const accepted = {
    allowedBuiltInSkillIds: ["lark.calendar.delete", "lark.calendar.list"],
  } as never
  const current = { allowedBuiltInSkillIds: undefined } as never
  const result = restrictQueuedImPermissions(adapter, accepted, adapter, current, skills)
  expect(result.override.allowedBuiltInSkillIds).toEqual(["lark.calendar.list"])
})
