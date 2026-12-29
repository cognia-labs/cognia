import { isTriggerEvent } from "./trigger-event"

describe("isTriggerEvent", () => {
  it("accepts a well-formed event", () => {
    expect(
      isTriggerEvent({
        workflowId: "wf",
        kind: "trigger.cron",
        payload: {},
        originAt: 1,
      })
    ).toBe(true)
  })

  it.each([
    ["null", null],
    ["string", "wf"],
    ["missing workflowId", { kind: "trigger.cron", originAt: 0 }],
    ["missing kind", { workflowId: "wf", originAt: 0 }],
    ["missing originAt", { workflowId: "wf", kind: "trigger.cron" }],
    ["non-numeric originAt", { workflowId: "wf", kind: "trigger.cron", originAt: "x" }],
    ["non-string triggerId", { workflowId: "wf", kind: "trigger.cron", triggerId: 7, originAt: 0 }],
    [
      "non-string occurrenceKey",
      { workflowId: "wf", kind: "trigger.webhook", occurrenceKey: 7, originAt: 0 },
    ],
  ])("rejects %s", (_label, value) => {
    expect(isTriggerEvent(value as unknown)).toBe(false)
  })
})
