import { runTriggerPassthrough } from "./passthrough"

it("hands the event on as the trigger node's output", async () => {
  await expect(
    runTriggerPassthrough({
      trigger: {
        workflowId: "wf",
        kind: "trigger.acme.desk.newTicket",
        payload: { id: 7 },
        originAt: 42,
      },
    } as never)
  ).resolves.toEqual({ output: { firedAt: 42, payload: { id: 7 } } })
})
