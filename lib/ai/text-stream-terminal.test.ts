import { createTextStreamTerminal, textFinishReason } from "./text-stream-terminal"

it("preserves the first provider error when the SDK drains with a generic error", async () => {
  const terminal = createTextStreamTerminal()
  const failure = Object.assign(new Error("provider rejected"), { statusCode: 401 })
  terminal.onError({ error: failure })
  terminal.onError({ error: new Error("no output") })
  await expect(terminal.finish({ finishReason: "error" })).rejects.toBe(failure)
})

it.each(["other", "content-filter", "error", undefined])("rejects %s", (reason) => {
  expect(() => textFinishReason(reason)).toThrow("Model stream ended")
})

it("keeps cancellation distinct from failure", async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(
    createTextStreamTerminal().finish({ finishReason: "stop" }, controller.signal)
  ).rejects.toBe(controller.signal.reason)
})
