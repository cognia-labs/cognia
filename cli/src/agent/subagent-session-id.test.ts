import { sessionOwnedBy, subagentSessionId } from "./subagent-session-id"

describe("sub-agent session ids", () => {
  it("derive from the parent and belong to it, not to a sibling session", () => {
    const child = subagentSessionId("s_a", "x1")
    expect(child).toBe("s_a::sub-x1")
    expect(sessionOwnedBy(child, "s_a")).toBe(true)
    expect(sessionOwnedBy("s_a", "s_a")).toBe(true)
    expect(sessionOwnedBy(subagentSessionId(child, "x2"), "s_a")).toBe(true)
    expect(sessionOwnedBy(child, "s_ab")).toBe(false)
    expect(sessionOwnedBy("s_ab", "s_a")).toBe(false)
  })
})
