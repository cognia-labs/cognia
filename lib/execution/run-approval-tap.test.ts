import { runApprovalTapHref } from "./run-approval-tap"

describe("runApprovalTapHref", () => {
  it("opens the approvals page the push names, on the approval it is about", () => {
    expect(runApprovalTapHref({ interruptId: "i", href: "/bots" })).toBe("/bots?approval=i")
    expect(runApprovalTapHref({ interruptId: "i", href: "/agent-runs" })).toBe(
      "/agent-runs?approval=i"
    )
    expect(runApprovalTapHref({ interruptId: "tool:r&1", href: "/scheduler" })).toBe(
      "/scheduler?approval=tool%3Ar%261"
    )
  })

  it("ignores a push that is not a run approval", () => {
    expect(runApprovalTapHref(undefined)).toBeNull()
    expect(runApprovalTapHref({ href: "/bots" })).toBeNull()
    expect(runApprovalTapHref({ interruptId: "", href: "/bots" })).toBeNull()
  })

  it("never follows a deep link outside the approvals pages", () => {
    expect(runApprovalTapHref({ interruptId: "i", href: "/settings" })).toBeNull()
    expect(runApprovalTapHref({ interruptId: "i", href: "//evil.example/bots" })).toBeNull()
    expect(runApprovalTapHref({ interruptId: "i", href: "https://example.com" })).toBeNull()
    expect(runApprovalTapHref({ interruptId: "i" })).toBeNull()
  })
})
