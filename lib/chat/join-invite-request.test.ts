/** @jest-environment jsdom */

import { onJoinInviteRequest, requestJoinInvite } from "./join-invite-request"

describe("join invite request", () => {
  it("reaches every subscribed host, and none after it unsubscribes", () => {
    const handler = jest.fn()
    const unsubscribe = onJoinInviteRequest(handler)
    requestJoinInvite()
    requestJoinInvite()
    expect(handler).toHaveBeenCalledTimes(2)
    unsubscribe()
    requestJoinInvite()
    expect(handler).toHaveBeenCalledTimes(2)
  })

  it("is a no-op with no host listening", () => {
    expect(() => requestJoinInvite()).not.toThrow()
  })
})
