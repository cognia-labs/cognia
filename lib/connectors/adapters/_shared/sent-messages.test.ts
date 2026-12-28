import { sentMessages } from "./sent-messages"

it("reports the last message, and all of them only when there were several", () => {
  expect(sentMessages([])).toEqual({})
  expect(sentMessages(["a"])).toEqual({ platformMessageId: "a" })
  expect(sentMessages(["a", "b"])).toEqual({
    platformMessageId: "b",
    platformMessageIds: ["a", "b"],
  })
})
