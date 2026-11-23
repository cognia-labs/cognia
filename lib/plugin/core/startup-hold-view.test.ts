import type { PluginPolicyEntry } from "@cognia/logging/startup-policy"
import { describeStartupHold, hasStartupHold, startupHoldRequest } from "./startup-hold-view"

const ADMITTED = { admitted: true as const, isolate: false }
const hold = (state: "skipOnce" | "pendingQuarantine" | "quarantined", version?: string) =>
  ({
    hold: { state, setAt: 1, entry: "automatic", reasonCode: "recovery.suspect", version },
  }) as PluginPolicyEntry

describe("startup hold view", () => {
  it("has nothing to say about a plugin that ran and is not held", () => {
    const view = describeStartupHold({ verdict: ADMITTED })
    expect(view).toEqual({
      heldNow: null,
      nextStart: null,
      newerVersion: false,
      actions: [],
      reasonCode: undefined,
      skipReason: undefined,
      heldVersion: undefined,
    })
    expect(hasStartupHold(view)).toBe(false)
  })

  it("offers to confirm or release a pending quarantine", () => {
    const view = describeStartupHold({
      verdict: { admitted: false, state: "pendingQuarantine", reasonCode: "recovery.suspect" },
      policy: hold("pendingQuarantine", "1.0.0"),
      installedVersion: "1.0.0",
    })
    expect(view.heldNow).toBe("pendingQuarantine")
    expect(view.nextStart).toBe("pendingQuarantine")
    expect(view.actions).toEqual(["confirmQuarantine", "release"])
    expect(view.reasonCode).toBe("recovery.suspect")
  })

  it("offers release, or release-and-try once a newer version is installed", () => {
    const verdict = {
      admitted: false as const,
      state: "quarantined" as const,
      reasonCode: "recovery.operator",
    }
    expect(
      describeStartupHold({
        verdict,
        policy: hold("quarantined", "1.0.0"),
        installedVersion: "1.0.0",
      }).actions
    ).toEqual(["release"])
    const newer = describeStartupHold({
      verdict,
      policy: hold("quarantined", "1.0.0"),
      installedVersion: "1.1.0",
    })
    expect(newer.newerVersion).toBe(true)
    expect(newer.heldVersion).toBe("1.0.0")
    expect(newer.actions).toEqual(["releaseAndTry"])
  })

  it("keeps this start's verdict after a release changed only the next start", () => {
    const view = describeStartupHold({
      verdict: { admitted: false, state: "quarantined", reasonCode: "recovery.operator" },
    })
    expect(view.heldNow).toBe("quarantined")
    expect(view.nextStart).toBeNull()
    expect(view.actions).toEqual([])
    expect(hasStartupHold(view)).toBe(true)
  })

  it("explains a boot-wide hold without per-plugin actions", () => {
    const view = describeStartupHold({
      verdict: {
        admitted: false,
        state: "userPluginsHeld",
        reasonCode: "recovery.user_plugins_held",
        skipReason: "safeBoot",
      },
    })
    expect(view.heldNow).toBe("userPluginsHeld")
    expect(view.skipReason).toBe("safeBoot")
    expect(view.actions).toEqual([])
  })

  it("maps each action to one policy request", () => {
    const plugin = { id: "fault", version: "1.0.0" }
    expect(startupHoldRequest("confirmQuarantine", plugin)).toEqual({
      action: "quarantine",
      pluginId: "fault",
      version: "1.0.0",
    })
    expect(startupHoldRequest("release", plugin)).toEqual({ action: "release", pluginId: "fault" })
    expect(startupHoldRequest("releaseAndTry", plugin)).toEqual({
      action: "release",
      pluginId: "fault",
    })
  })
})
