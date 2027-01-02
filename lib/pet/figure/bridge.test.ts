import { generateBones } from "@/lib/pet/bones/generate"
import {
  decodePetFigureMessage,
  NO_PET_FIGURE_UNREAD,
  PET_FIGURE_REPLY_MAX,
  petFigureUnreadOf,
  samePetFigureUnread,
  startFigureBridge,
  startMainFigureBridge,
  type BroadcastChannelLike,
  type PetFigureSnapshot,
} from "./bridge"

/** Two linked fake channels: what one posts, the other receives. */
function linkedChannels(): [
  BroadcastChannelLike & { closed: boolean },
  BroadcastChannelLike & { closed: boolean },
] {
  const make = () => ({
    onmessage: null as ((event: { data: unknown }) => void) | null,
    closed: false,
    peer: null as null | { onmessage: ((event: { data: unknown }) => void) | null },
    postMessage(message: unknown) {
      this.peer?.onmessage?.({ data: structuredClone(message) })
    },
    close() {
      this.closed = true
    },
  })
  const a = make()
  const b = make()
  a.peer = b
  b.peer = a
  return [a, b]
}

const snapshot: PetFigureSnapshot = {
  characterId: "paw",
  look: { bones: generateBones("acct"), selection: { skinId: "svg" } },
  dndUntil: 99,
  activity: "speaking",
  unread: {
    count: 2,
    reply: { at: 7, text: "Here is the summary you asked for." },
    target: { conversationId: "pet-chat", messageId: "message-1" },
  },
}

describe("decodePetFigureMessage", () => {
  it("decodes every message kind", () => {
    expect(decodePetFigureMessage({ v: 1, t: "snapshot", snapshot })).toEqual({
      v: 1,
      t: "snapshot",
      snapshot,
    })
    expect(decodePetFigureMessage({ v: 1, t: "snapshot", snapshot: null })?.t).toBe("snapshot")
    expect(decodePetFigureMessage({ v: 1, t: "request-snapshot" })?.t).toBe("request-snapshot")
    expect(decodePetFigureMessage({ v: 1, t: "visibility", hidden: "no" })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "open-settings" })?.t).toBe("open-settings")
    expect(decodePetFigureMessage({ v: 1, t: "card", action: "open" })).toEqual({
      v: 1,
      t: "card",
      action: "open",
    })
    expect(decodePetFigureMessage({ v: 1, t: "card", action: "toggle" })).toEqual({
      v: 1,
      t: "card",
      action: "toggle",
    })
    expect(decodePetFigureMessage({ v: 1, t: "card", action: "close" })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "open-conversation" })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "dnd", action: "end" })).toEqual({
      v: 1,
      t: "dnd",
      action: "end",
    })
    expect(decodePetFigureMessage({ v: 1, t: "dnd", action: "start", durationMs: 5 })).toEqual({
      v: 1,
      t: "dnd",
      action: "start",
      durationMs: 5,
    })
  })

  it("refuses anything malformed", () => {
    expect(decodePetFigureMessage(null)).toBeNull()
    expect(decodePetFigureMessage({ v: 2, t: "open-settings" })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "interaction", kind: "fed" })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "dnd", action: "start", durationMs: -1 })).toBeNull()
    expect(
      decodePetFigureMessage({ v: 1, t: "snapshot", snapshot: { ...snapshot, dndUntil: "x" } })
    ).toBeNull()
    expect(
      decodePetFigureMessage({
        v: 1,
        t: "snapshot",
        snapshot: { ...snapshot, look: { ...snapshot.look, selection: { skinId: "gif" } } },
      })
    ).toBeNull()
  })

  it("decodes each activity and refuses a missing or unknown one", () => {
    const withActivity = (activity: unknown) =>
      decodePetFigureMessage({ v: 1, t: "snapshot", snapshot: { ...snapshot, activity } })
    for (const activity of ["idle", "thinking", "speaking", "waiting", "error"]) {
      expect(withActivity(activity)).toMatchObject({ snapshot: { activity } })
    }
    expect(withActivity(undefined)).toBeNull()
    expect(withActivity("hearing")).toBeNull()
    expect(withActivity(3)).toBeNull()
  })

  it("rejects invalid character ids, message targets and targets on a toggle", () => {
    const packet = { v: 1, t: "snapshot" }
    expect(
      decodePetFigureMessage({ ...packet, snapshot: { ...snapshot, characterId: "" } })
    ).toBeNull()
    const target = { conversationId: "c", messageId: "" }
    const unread = { ...snapshot.unread, target }
    expect(decodePetFigureMessage({ ...packet, snapshot: { ...snapshot, unread } })).toBeNull()
    expect(decodePetFigureMessage({ v: 1, t: "card", action: "open", target })).toBeNull()
    expect(
      decodePetFigureMessage({ v: 1, t: "card", action: "toggle", target: snapshot.unread.target })
    ).toBeNull()
  })

  it("decodes the unread view and refuses a malformed one", () => {
    const withUnread = (unread: unknown) =>
      decodePetFigureMessage({ v: 1, t: "snapshot", snapshot: { ...snapshot, unread } })
    expect(withUnread({ count: 0, reply: null })).toMatchObject({
      snapshot: { unread: { count: 0, reply: null } },
    })
    expect(withUnread(undefined)).toBeNull()
    expect(withUnread({ count: -1, reply: null })).toBeNull()
    expect(withUnread({ count: 1.5, reply: null })).toBeNull()
    expect(withUnread({ count: 1, reply: { at: 1, text: "" } })).toBeNull()
    expect(withUnread({ count: 1, reply: { at: Number.NaN, text: "hi" } })).toBeNull()
    expect(
      withUnread({ count: 1, reply: { at: 1, text: "x".repeat(PET_FIGURE_REPLY_MAX + 1) } })
    ).toBeNull()
  })
})

describe("petFigureUnreadOf", () => {
  it("shows nothing while the conversation is read", () => {
    expect(petFigureUnreadOf({ unreadCount: 0, lastMessagePreview: "hi", lastMessageAt: 3 })).toBe(
      NO_PET_FIGURE_UNREAD
    )
    expect(
      petFigureUnreadOf({ unreadCount: undefined, lastMessagePreview: "hi", lastMessageAt: 3 })
    ).toBe(NO_PET_FIGURE_UNREAD)
  })

  it("carries the count and the latest message's preview, clipped", () => {
    expect(
      petFigureUnreadOf({ unreadCount: 3, lastMessagePreview: "  Done.  ", lastMessageAt: 9 })
    ).toEqual({ count: 3, reply: { at: 9, text: "Done." } })
    const long = petFigureUnreadOf({
      unreadCount: 1,
      lastMessagePreview: "y".repeat(PET_FIGURE_REPLY_MAX + 50),
      lastMessageAt: 1,
    })
    expect(long.reply?.text).toHaveLength(PET_FIGURE_REPLY_MAX)
  })

  it("keeps the badge without a bubble when there is no preview", () => {
    expect(
      petFigureUnreadOf({ unreadCount: 2, lastMessagePreview: undefined, lastMessageAt: 4 })
    ).toEqual({ count: 2, reply: null })
    expect(
      petFigureUnreadOf({ unreadCount: 2, lastMessagePreview: "hi", lastMessageAt: undefined })
    ).toEqual({ count: 2, reply: null })
  })

  it("compares by what is drawn", () => {
    const a = { count: 1, reply: { at: 1, text: "a" } }
    expect(samePetFigureUnread(a, { count: 1, reply: { at: 1, text: "a" } })).toBe(true)
    expect(samePetFigureUnread(a, { count: 2, reply: { at: 1, text: "a" } })).toBe(false)
    expect(samePetFigureUnread(a, { count: 1, reply: { at: 2, text: "a" } })).toBe(false)
    expect(samePetFigureUnread(a, { count: 1, reply: null })).toBe(false)
    expect(
      samePetFigureUnread(snapshot.unread, {
        ...snapshot.unread,
        target: { conversationId: "pet-chat", messageId: "message-2" },
      })
    ).toBe(false)
    expect(samePetFigureUnread(NO_PET_FIGURE_UNREAD, { count: 0, reply: null })).toBe(true)
  })
})

describe("figure bridge", () => {
  it("hands a late figure the current snapshot and relays its requests", () => {
    const [mainChannel, figureChannel] = linkedChannels()
    const onDnd = jest.fn()
    const onCard = jest.fn()
    const onVisibility = jest.fn()
    const onOpenSettings = jest.fn()
    let current: PetFigureSnapshot | null = snapshot
    const main = startMainFigureBridge({
      channel: mainChannel,
      current: () => current,
      onDnd,
      onCard,
      onVisibility,
      onOpenSettings,
    })
    const received: Array<PetFigureSnapshot | null> = []
    const figure = startFigureBridge({
      channel: figureChannel,
      onSnapshot: (next) => received.push(next),
    })
    expect(received).toEqual([snapshot])

    current = { ...snapshot, dndUntil: null, unread: NO_PET_FIGURE_UNREAD }
    main.publish(current)
    expect(received.at(-1)).toEqual(current)

    figure.requestDnd({ action: "start", durationMs: 1_800_000 })
    figure.requestDnd({ action: "end" })
    figure.openSettings()
    figure.openCard()
    figure.openCard(received[0]?.unread.target)
    figure.toggleCard()
    figure.setHidden(true)
    figure.setHidden(false)
    expect(onVisibility.mock.calls).toEqual([[true], [false]])
    expect(onDnd.mock.calls).toEqual([
      [{ action: "start", durationMs: 1_800_000 }],
      [{ action: "end" }],
    ])
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
    expect(onCard.mock.calls).toEqual([["open"], ["open", snapshot.unread.target], ["toggle"]])

    main.dispose()
    expect(received.at(-1)).toBeNull()
    expect(mainChannel.closed).toBe(true)
    figure.dispose()
    expect(figureChannel.closed).toBe(true)
  })

  it("is inert without BroadcastChannel", () => {
    const original = globalThis.BroadcastChannel
    // @ts-expect-error simulate a runtime without the API
    delete globalThis.BroadcastChannel
    try {
      const main = startMainFigureBridge({
        current: () => snapshot,
        onDnd: jest.fn(),
        onVisibility: jest.fn(),
        onCard: jest.fn(),
        onOpenSettings: jest.fn(),
      })
      expect(() => main.publish(null)).not.toThrow()
      main.dispose()
      const figure = startFigureBridge({ onSnapshot: jest.fn() })
      expect(() => figure.setHidden(true)).not.toThrow()
      expect(() => figure.requestDnd({ action: "end" })).not.toThrow()
      expect(() => figure.openCard()).not.toThrow()
      expect(() => figure.toggleCard()).not.toThrow()
      figure.dispose()
    } finally {
      if (original) globalThis.BroadcastChannel = original
    }
  })
})
