import { RECOVERY_ORDER } from "@cognia/logging"

import { KEEP_OFF_EFFECT } from "./keep-off"

describe("keep-off effects", () => {
  it("names an effect for every subsystem", () => {
    expect(Object.keys(KEEP_OFF_EFFECT).sort()).toEqual([...RECOVERY_ORDER].sort())
  })

  it("holds only what something actually keeps off", () => {
    // Plugins: the startup decision (ADR-0260 D9). Sidecar: its supervisors.
    expect(RECOVERY_ORDER.filter((subsystem) => KEEP_OFF_EFFECT[subsystem] === "held")).toEqual([
      "plugins",
      "sidecar",
    ])
  })

  it("never offers to run the app without its database", () => {
    expect(KEEP_OFF_EFFECT.database).toBe("unavailable")
  })

  // Dormant on purpose (ledger X6): no runtime reads `disabledSubsystems` for
  // these yet, so keeping one off only skips its check. Flip an entry to
  // `held` in the same change that makes its runtime stay off.
  it("labels the subsystems that still start as check-skipped", () => {
    expect(
      RECOVERY_ORDER.filter((subsystem) => KEEP_OFF_EFFECT[subsystem] === "checkSkipped")
    ).toEqual(["connectors", "workflow", "external-agent"])
  })
})
