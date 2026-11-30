import { issueSlotContext } from "./issue-slot-context"

describe("issueSlotContext", () => {
  it("hands plugins ids and labels only", () => {
    const item = {
      unifiedId: "local:iss_1",
      sourceId: "iss_1",
      kind: "local",
      identifier: "COG-7",
      status: "in_progress",
      title: "Ship it",
      description: "secret plan",
    } as const
    expect(issueSlotContext(item)).toEqual({
      issueId: "iss_1",
      source: "local",
      identifier: "COG-7",
      status: "in_progress",
    })
  })
})
