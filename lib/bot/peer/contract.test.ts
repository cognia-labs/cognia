import {
  PEER_AUTOMATIC_LIMIT,
  PEER_DELEGATION_PREFIX,
  PEER_REPLY_EVENT_TYPE,
  PEER_REQUEST_EVENT_TYPE,
  PEER_REQUEST_TRIGGER_ID,
  PEER_SEND_LIMITS,
} from "./contract"

/** Plugins declare triggers on these, and stored rows and run ids carry them. */
it("the names that leave this module or are stored do not move", () => {
  expect([PEER_REQUEST_EVENT_TYPE, PEER_REPLY_EVENT_TYPE]).toEqual([
    "bot.peer.request",
    "bot.peer.reply",
  ])
  expect([PEER_REQUEST_TRIGGER_ID, PEER_DELEGATION_PREFIX]).toEqual([
    "__host:peer-request",
    "peer:",
  ])
})

it("a pair may start far fewer runs unasked than it may send messages", () => {
  expect(PEER_AUTOMATIC_LIMIT).toEqual({ starts: 4, windowMs: PEER_SEND_LIMITS.windowMs })
  expect(PEER_AUTOMATIC_LIMIT.starts).toBeLessThan(PEER_SEND_LIMITS.perRun)
  expect(PEER_SEND_LIMITS.perRun).toBeLessThanOrEqual(PEER_SEND_LIMITS.perPair)
})
