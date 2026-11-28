import {
  hookEventEffect,
  hostBridgeHookEffects,
  managedHookEnforcement,
  refineHookEffects,
  validateHookEffects,
  validateHookEffectsRefinement,
  type HookEntryPointEffects,
} from "./hook-effects"

const EVENTS = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "UserPromptSubmit",
  "PermissionRequest",
  "PermissionDenied",
  "SessionStart",
  "SessionEnd",
  "Stop",
  "StopFailure",
  "PreCompact",
]

describe("hostBridgeHookEffects", () => {
  it("lets a hook deny every approval the agent sends and observe the rest", () => {
    const row = hostBridgeHookEffects({ toolEvents: true, toolGate: "every-call" })
    expect(row.owner).toBe("host")
    expect(hookEventEffect(row, "PreToolUse")).toEqual({ effects: ["deny"] })
    expect(hookEventEffect(row, "PermissionRequest")).toEqual({ effects: ["deny"] })
    expect(hookEventEffect(row, "UserPromptSubmit")).toEqual({ effects: ["deny", "inject"] })
    expect(hookEventEffect(row, "PostToolUse").effects).toEqual(["observe"])
    expect(hookEventEffect(row, "Stop")).toEqual({ effects: ["observe"], reasonKey: "observeOnly" })
  })

  it("says why a narrower agent's tool events are limited or absent", () => {
    expect(
      hookEventEffect(
        hostBridgeHookEffects({ toolEvents: true, toolGate: "approval-requests" }),
        "PreToolUse"
      )
    ).toEqual({ effects: ["deny"], reasonKey: "approvalRequestsOnly" })
    const silent = hostBridgeHookEffects({ toolEvents: false, toolGate: "none" })
    expect(hookEventEffect(silent, "PreToolUse")).toEqual({
      effects: [],
      reasonKey: "noApprovalChannel",
    })
    expect(hookEventEffect(silent, "PermissionDenied").effects).toEqual([])
    expect(hookEventEffect(silent, "PostToolUse")).toEqual({
      effects: [],
      reasonKey: "noToolEvents",
    })
  })

  it("answers noSeam for an event the row does not list", () => {
    const row = hostBridgeHookEffects({ toolEvents: true, toolGate: "every-call" })
    expect(hookEventEffect(row, "PreCompact")).toEqual({ effects: [], reasonKey: "noSeam" })
  })
})

describe("managedHookEnforcement", () => {
  const row = (toolGate: HookEntryPointEffects["toolGate"], toolEvents = true) =>
    hostBridgeHookEffects({ toolEvents, toolGate })

  it("runs when nothing is managed or every guard holds", () => {
    expect(managedHookEnforcement(row("approval-requests"), [])).toEqual({ action: "run" })
    expect(
      managedHookEnforcement(row("every-call"), ["PreToolUse", "UserPromptSubmit", "PostToolUse"])
    ).toEqual({ action: "run" })
  })

  it("forces approvals where the adapter can be made to ask", () => {
    expect(managedHookEnforcement(row("forceable"), ["PreToolUse", "PostToolUse"])).toEqual({
      action: "force-approvals",
    })
  })

  it("refuses a PreToolUse guard the agent would let calls slip past, naming why", () => {
    expect(managedHookEnforcement(row("approval-requests"), ["PreToolUse", "Stop"])).toEqual({
      action: "refuse",
      gaps: [{ event: "PreToolUse", reasonKey: "approvalRequestsOnly" }],
    })
    expect(managedHookEnforcement(row("none", false), ["PreToolUse", "PostToolUse"])).toEqual({
      action: "refuse",
      gaps: [
        { event: "PreToolUse", reasonKey: "noApprovalChannel" },
        { event: "PostToolUse", reasonKey: "noToolEvents" },
      ],
    })
  })

  it("refuses a managed event that never fires, and a guard that can only observe", () => {
    const observing: HookEntryPointEffects = {
      owner: "host",
      toolGate: "every-call",
      events: { UserPromptSubmit: { effects: ["observe"], reasonKey: "observeOnly" } },
    }
    expect(managedHookEnforcement(observing, ["UserPromptSubmit", "PreCompact"])).toEqual({
      action: "refuse",
      gaps: [
        { event: "UserPromptSubmit", reasonKey: "observeOnly" },
        { event: "PreCompact", reasonKey: "noSeam" },
      ],
    })
  })

  it("leaves an agent that enforces managed settings itself alone", () => {
    const native = refineHookEffects(row("approval-requests"), { nativeManagedSettings: true })
    expect(managedHookEnforcement(native, ["PreToolUse", "PreCompact"])).toEqual({ action: "run" })
  })
})

describe("refineHookEffects", () => {
  it("replaces the gate and the events a preset names, keeping the rest", () => {
    const base = hostBridgeHookEffects({ toolEvents: true, toolGate: "approval-requests" })
    const refined = refineHookEffects(base, {
      toolGate: "every-call",
      events: { PreToolUse: { effects: ["deny"] } },
    })
    expect(refined.toolGate).toBe("every-call")
    expect(refined.events.PreToolUse).toEqual({ effects: ["deny"] })
    expect(refined.events.Stop).toEqual(base.events.Stop)
    expect(refineHookEffects(base, undefined)).toBe(base)
  })
})

describe("validateHookEffects", () => {
  it("accepts the rows the helpers build", () => {
    for (const toolGate of ["every-call", "forceable", "approval-requests", "none"] as const) {
      expect(
        validateHookEffects("row", hostBridgeHookEffects({ toolEvents: true, toolGate }), EVENTS)
      ).toEqual([])
    }
  })

  it("names every malformed field", () => {
    expect(
      validateHookEffects(
        "row",
        {
          owner: "someone",
          toolGate: "sometimes",
          nativeManagedSettings: "yes",
          events: {
            NotAnEvent: { effects: ["observe"] },
            Stop: { effects: ["veto"] },
            PreCompact: { effects: [] },
            SessionEnd: { effects: [], reasonKey: "because" },
          },
        },
        EVENTS
      )
    ).toEqual([
      'row.owner: bad owner "someone"',
      'row.toolGate: bad gate "sometimes"',
      "row.nativeManagedSettings must be a boolean",
      "row.events.NotAnEvent: unknown hook event",
      'row.events.Stop.effects: bad effect "veto"',
      "row.events.PreCompact: an event that never fires needs a reasonKey",
      'row.events.SessionEnd.reasonKey: unknown reason "because"',
    ])
    expect(validateHookEffects("row", null, EVENTS)).toEqual(["row is not an object"])
  })

  it("checks a refinement's optional fields only when present", () => {
    expect(validateHookEffectsRefinement("p", { nativeManagedSettings: true }, EVENTS)).toEqual([])
    expect(validateHookEffectsRefinement("p", { toolGate: "x" }, EVENTS)).toEqual([
      'p.toolGate: bad gate "x"',
    ])
  })
})
