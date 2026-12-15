import { gateWorkbenchProviderPayload } from "./provider-payload"

it("keeps the same provider gate for standalone and workbench sends without mutating history", async () => {
  const workbench = await import("@/lib/context-workbench/provider-payload")
  expect(workbench.gateWorkbenchProviderPayload).toBe(gateWorkbenchProviderPayload)
  const history = [{ role: "user", content: "Call +1 415 555 2671" }]
  const gated = gateWorkbenchProviderPayload({
    content: "ask",
    sendOptions: {},
    messages: history,
  })
  expect(gated.messages[0]?.content).not.toContain("415 555 2671")
  expect(history[0]?.content).toBe("Call +1 415 555 2671")
})
