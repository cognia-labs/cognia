const callMock = jest.fn<Promise<unknown>, [string, unknown]>()
const subscribeMock = jest.fn()
const whenSubscribed = jest.fn()
const sameHost = jest.fn()
const hasSubscribedChannels = jest.fn()
jest.mock("@/lib/platform/capabilities", () => ({ detectHostProfile: () => "mobile-companion" }))
jest.mock("@/lib/execution/dispatch-transport", () => ({
  captureDispatchTransport: () => ({
    target: { call: callMock, whenSubscribed, hasSubscribedChannels },
    sameHost,
  }),
}))
jest.mock("@/lib/tauri", () => ({
  transport: {
    call: (...args: [string, unknown]) => callMock(...args),
    subscribe: (...args: unknown[]) => subscribeMock(...args),
    whenSubscribed: (...args: unknown[]) => whenSubscribed(...args),
  },
}))

import {
  ROOM_SEND_COMMAND,
  ROOM_STOP_COMMAND,
  roomSendRefusalMessage,
  roomSendRefusalOf,
  onRoomTurnSettled,
  sendRoomTurn,
  stopRoomTurn,
} from "./room-send-client"

beforeEach(() => {
  callMock.mockReset()
  whenSubscribed.mockReset()
  sameHost.mockReset().mockReturnValue(true)
  hasSubscribedChannels.mockReset().mockReturnValue(true)
})

describe("sendRoomTurn", () => {
  it("waits for reply and settlement subscriptions before issuing a fast turn", async () => {
    hasSubscribedChannels.mockReturnValueOnce(false)
    let acknowledge!: () => void
    whenSubscribed.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        acknowledge = resolve
      })
    )
    callMock.mockResolvedValueOnce({ accepted: true, settlementId: "receipt" })
    const result = sendRoomTurn({ sessionId: "room-1", content: "review" })
    expect(whenSubscribed).toHaveBeenCalledWith(["claude://message", "room://turn-settled"], 5000)
    expect(callMock).not.toHaveBeenCalled()
    acknowledge()
    await expect(result).resolves.toEqual({ accepted: true, settlementId: "receipt" })
    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    { content: "review" },
    { content: "edited", editMessageId: "m1" },
    { regenerate: true },
  ])("never sends %j after Stop cancels its readiness wait", async (request) => {
    let release!: () => void
    whenSubscribed.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve
      })
    )
    hasSubscribedChannels.mockReturnValueOnce(false)
    callMock.mockResolvedValue({ accepted: true })
    const waiting = sendRoomTurn({ ...request, sessionId: "room-1" })
    await stopRoomTurn("room-1")
    const replacement = sendRoomTurn({ sessionId: "room-1", content: "new" })
    release()
    await expect(waiting).resolves.toEqual({ accepted: false })
    await expect(replacement).resolves.toEqual({ accepted: true })
    expect(callMock.mock.calls).toEqual([
      [ROOM_STOP_COMMAND, { sessionId: "room-1" }],
      [ROOM_SEND_COMMAND, { sessionId: "room-1", content: "new" }],
    ])
  })

  it("does not cancel a pending send on a member stop or a different room's stop", async () => {
    hasSubscribedChannels.mockReturnValueOnce(false)
    callMock.mockResolvedValue({ accepted: true })
    const waiting = sendRoomTurn({ sessionId: "room-1", content: "go" })
    await Promise.all([stopRoomTurn("room-1", "ava"), stopRoomTurn("room-2")])
    await expect(waiting).resolves.toEqual({ accepted: true })
  })

  it("does not dispatch to a replacement Host after waiting", async () => {
    hasSubscribedChannels.mockReturnValueOnce(false)
    sameHost.mockReturnValue(false)
    await expect(sendRoomTurn({ sessionId: "room-1", content: "go" })).resolves.toEqual({
      accepted: false,
    })
    expect(callMock).not.toHaveBeenCalled()
  })

  it("declines an RPC without a live member event subscription", async () => {
    hasSubscribedChannels.mockReturnValue(false)
    await expect(sendRoomTurn({ sessionId: "room-1", content: "go" })).resolves.toEqual({
      accepted: false,
    })
    expect(callMock).not.toHaveBeenCalled()
  })

  it.each([
    [{ accepted: true }, { accepted: true }],
    [
      { accepted: true, settlementId: "receipt" },
      { accepted: true, settlementId: "receipt", settlementUnavailable: true },
    ],
  ])(
    "preserves admission when only member messages are subscribed for %j",
    async (reply, expected) => {
      hasSubscribedChannels.mockImplementation((channels: string[]) =>
        channels.every((channel) => channel === "claude://message")
      )
      callMock.mockResolvedValueOnce(reply)
      await expect(sendRoomTurn({ sessionId: "room-1", content: "go" })).resolves.toEqual(expected)
      expect(callMock).toHaveBeenCalledTimes(1)
    }
  )

  it("subscribes to typed settlement frames and releases the listener", () => {
    const release = jest.fn()
    subscribeMock.mockReturnValue(release)
    const receive = jest.fn()
    const unsubscribe = onRoomTurnSettled(receive)
    expect(subscribeMock).toHaveBeenCalledWith("room://turn-settled", expect.any(Function))
    const frame = subscribeMock.mock.calls[0][1]
    frame(null)
    frame({ settlementId: "", failed: true })
    frame({ settlementId: "receipt", failed: "true" })
    frame({ settlementId: "receipt", failed: true })
    expect(receive.mock.calls).toEqual([[{ settlementId: "receipt", failed: true }]])
    unsubscribe()
    expect(release).toHaveBeenCalledTimes(1)
  })

  it("forwards optional template provenance to the host", async () => {
    const templateRun = {
      templateId: "review",
      version: "1",
      text: "Review {{target}}",
      params: { target: { kind: "text" as const, value: "workflow" } },
    }
    callMock.mockResolvedValue({ accepted: true })
    await sendRoomTurn({ sessionId: "room-1", content: "review", templateRun })
    expect(callMock).toHaveBeenCalledWith(ROOM_SEND_COMMAND, {
      sessionId: "room-1",
      content: "review",
      templateRun,
    })
  })

  it("sends the turn over the routing transport under the bridged command name", async () => {
    callMock.mockResolvedValue({ accepted: true })
    const result = await sendRoomTurn({
      sessionId: "room-1",
      content: "hello",
      ephemeralSkillIds: ["review", "translate"] as const,
      webSearchContext: { query: "q" } as never,
    })
    expect(result).toEqual({ accepted: true })
    expect(callMock).toHaveBeenCalledWith(ROOM_SEND_COMMAND, {
      sessionId: "room-1",
      content: "hello",
      ephemeralSkillIds: ["review", "translate"],
      webSearchContext: { query: "q" },
    })
    expect(ROOM_SEND_COMMAND).toBe("room_send")
  })

  it("copies a readonly attachment manifest into a plain array for the wire", async () => {
    callMock.mockResolvedValue({ accepted: true })
    const manifest = Object.freeze([{ id: "att-1", kind: "image" }]) as never
    await sendRoomTurn({ sessionId: "room-1", content: "see", attachmentManifest: manifest })
    const payload = callMock.mock.calls[0][1] as { attachmentManifest: unknown[] }
    expect(payload.attachmentManifest).toEqual([{ id: "att-1", kind: "image" }])
    expect(Object.isFrozen(payload.attachmentManifest)).toBe(false)
  })

  it("forwards regenerate and edit requests without inventing content", async () => {
    callMock.mockResolvedValue({ accepted: true })
    await sendRoomTurn({ sessionId: "room-1", regenerate: true })
    expect(callMock).toHaveBeenLastCalledWith(ROOM_SEND_COMMAND, {
      sessionId: "room-1",
      regenerate: true,
    })
    await sendRoomTurn({ sessionId: "room-1", content: "fixed", editMessageId: "u-1" })
    expect(callMock).toHaveBeenLastCalledWith(ROOM_SEND_COMMAND, {
      sessionId: "room-1",
      content: "fixed",
      editMessageId: "u-1",
    })
  })

  it("forwards the turn's citations and preamble summary to the host", async () => {
    // Without these fields the host's persisted row got no `metadata.mentions`
    // — the model saw the snapshot but no backlink was ever written.
    callMock.mockResolvedValue({ accepted: true })
    const citations = [{ kind: "entity" as const, id: "session:s9", label: "Sprint planning" }]
    const promptPreamble = {
      sections: ["references" as const],
      references: [{ kind: "entity" as const, entityKind: "session" as const, title: "Sprint" }],
    }
    await sendRoomTurn({ sessionId: "room-1", content: "see", citations, promptPreamble })
    expect(callMock).toHaveBeenCalledWith(
      ROOM_SEND_COMMAND,
      expect.objectContaining({ citations, promptPreamble })
    )
  })

  it("reads a null answer as not accepted rather than as success", async () => {
    callMock.mockResolvedValue(null)
    await expect(sendRoomTurn({ sessionId: "room-1", content: "x" })).resolves.toEqual({
      accepted: false,
    })
  })

  it("propagates a transport failure so the caller can roll back its optimistic row", async () => {
    callMock.mockRejectedValue(new Error("offline"))
    await expect(sendRoomTurn({ sessionId: "room-1", content: "x" })).rejects.toThrow("offline")
  })
})

describe("roomSendRefusalOf", () => {
  it("reads back the reason a host refused a room turn with", () => {
    expect(roomSendRefusalOf(new Error(roomSendRefusalMessage("roomRunsOnServer")))).toBe(
      "roomRunsOnServer"
    )
    // The bridge may prefix the message it relays.
    expect(roomSendRefusalOf(`Error: ${roomSendRefusalMessage("teamSessionMissing")}`)).toBe(
      "teamSessionMissing"
    )
  })

  it("answers null for any other failure, including an unknown reason", () => {
    expect(roomSendRefusalOf(new Error("socket closed"))).toBeNull()
    expect(roomSendRefusalOf(new Error("room_send refused: somethingElse"))).toBeNull()
    expect(roomSendRefusalOf(null)).toBeNull()
  })

  it("reads a rejection that is a plain object with a message", () => {
    expect(roomSendRefusalOf({ message: roomSendRefusalMessage("roomRunsOnServer") })).toBe(
      "roomRunsOnServer"
    )
  })
})

describe("stopRoomTurn", () => {
  it("asks the host to stop the room by session id", async () => {
    callMock.mockResolvedValue(null)
    await stopRoomTurn("room-1")
    expect(callMock).toHaveBeenCalledWith(ROOM_STOP_COMMAND, { sessionId: "room-1" })
    expect(ROOM_STOP_COMMAND).toBe("room_stop")
  })
})
