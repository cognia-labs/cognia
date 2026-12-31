import { useLiveVoiceCallRequests } from "./call-request"

it("keeps a request until it is taken, and gives it once", () => {
  const { ask, take } = useLiveVoiceCallRequests.getState()
  expect(useLiveVoiceCallRequests.getState().used).toBe(false)
  ask("chat-1")
  ask(null)
  expect(useLiveVoiceCallRequests.getState().used).toBe(true)
  expect(take()).toEqual({ chatId: null })
  expect(take()).toBeNull()
  // What holds the call stays, for the next one.
  expect(useLiveVoiceCallRequests.getState().used).toBe(true)
})

it("forgets what holds the call when it broke, until the next request", () => {
  const { ask, drop } = useLiveVoiceCallRequests.getState()
  ask("chat-1")
  drop()
  expect(useLiveVoiceCallRequests.getState()).toMatchObject({ used: false, request: null })
  ask("chat-2")
  expect(useLiveVoiceCallRequests.getState()).toMatchObject({
    used: true,
    request: { chatId: "chat-2" },
  })
})
