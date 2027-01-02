import type { CogsetPluginOutcome } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

import { currentResult, recordedStatus } from "./outcomes"

const ok: CogsetPluginOutcome = { pluginId: "ok", action: "enable", ok: true }
const waits = (pluginId: string, optional = false): CogsetPluginOutcome => ({
  pluginId,
  action: "enable",
  ok: false,
  reason: "waiting-for-service",
  serviceId: "auth",
  optional,
})
const failed: CogsetPluginOutcome = {
  pluginId: "bad",
  action: "enable",
  ok: false,
  reason: "enable-failed",
}

describe("recordedStatus", () => {
  it("is applied only when nothing required fell short, waiting included", () => {
    expect(recordedStatus([ok, waits("maybe", true)])).toBe("applied")
    expect(recordedStatus([ok, waits("a")])).toBe("partial")
    expect(recordedStatus([failed])).toBe("partial")
  })
})

describe("currentResult", () => {
  const recorded = (outcomes: CogsetPluginOutcome[]) => ({
    status: recordedStatus(outcomes),
    outcomes,
  })

  it("is waiting while only waits are left, and applied once the services arrived", () => {
    const result = recorded([ok, waits("a"), waits("b")])
    expect(currentResult(result, () => true).status).toBe("waiting")
    expect(currentResult(result, (id) => id === "b")).toEqual({
      status: "waiting",
      outcomes: [ok, waits("b")],
    })
    expect(currentResult(result, () => false)).toEqual({ status: "applied", outcomes: [ok] })
  })

  it("stays partial while anything else is wrong", () => {
    expect(currentResult(recorded([failed, waits("a")]), () => true).status).toBe("partial")
    expect(currentResult(recorded([failed, waits("a")]), () => false)).toEqual({
      status: "partial",
      outcomes: [failed],
    })
  })

  it("returns a result without waits as it was recorded", () => {
    const result = recorded([failed])
    expect(currentResult(result, () => false)).toBe(result)
  })
})
