/** @jest-environment jsdom */

import { onChatTabReselect, requestChatTabReselect } from "./chat-tab-reselect"

describe("chat tab reselect", () => {
  it("reaches every subscribed shell, and none after it unsubscribes", () => {
    const first = jest.fn()
    const second = jest.fn()
    const unsubscribeFirst = onChatTabReselect(first)
    const unsubscribeSecond = onChatTabReselect(second)
    requestChatTabReselect()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    unsubscribeFirst()
    requestChatTabReselect()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)
    unsubscribeSecond()
  })

  it("is a no-op with no shell listening", () => {
    expect(() => requestChatTabReselect()).not.toThrow()
  })
})
