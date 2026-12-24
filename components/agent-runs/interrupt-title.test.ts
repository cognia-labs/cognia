import { interruptTitleOf } from "./interrupt-title"

describe("interruptTitleOf", () => {
  const t = ((key: string) => `t:${key}`) as never

  it("translates a Router + Fusion approval by its kind", () => {
    expect(
      interruptTitleOf(
        { type: "fusion_approval", title: "workspace_apply", subject: { kind: "workspace_apply" } },
        t
      )
    ).toBe("t:approvals.fusionApproval.workspace_apply")
    expect(interruptTitleOf({ type: "fusion_approval", title: "scope_expansion" }, t)).toBe(
      "t:approvals.fusionApproval.scope_expansion"
    )
  })

  it("names a kind this build has no words for, instead of showing the code", () => {
    expect(interruptTitleOf({ type: "fusion_approval", title: "future_kind" }, t)).toBe(
      "t:approvals.fusionApproval.other"
    )
  })

  it("shows every other interrupt's own title", () => {
    expect(interruptTitleOf({ type: "tool_approval", title: "Bash" }, t)).toBe("Bash")
  })

  it("calls a Squad review what its form is called", () => {
    expect(
      interruptTitleOf(
        { type: "team_recovery", title: "team_recovery", reviewKind: "team_recovery" },
        t
      )
    ).toBe("t:review.kinds.team_recovery.title")
  })
})
