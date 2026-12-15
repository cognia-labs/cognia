import { isCommittedMessage, noteCommittedMessage } from "./committed-messages"

it("tracks immutable message identity and its owning session, not just the id", () => {
  const message = noteCommittedMessage("one", { id: "m", role: "user", parts: [] })
  expect(isCommittedMessage("one", message)).toBe(true)
  expect(isCommittedMessage("two", message)).toBe(false)
  expect(isCommittedMessage("one", { ...message })).toBe(false)
})
