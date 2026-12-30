import type { UIMessage } from "ai"
import type { TranscriptTimelineItem } from "@cognia/agent-config-types"

import type { TranscriptLiveTurn } from "./live-frames"
import {
  isExternalTurn,
  lastUserMessageOf,
  newestTurn,
  settledReplyCaughtUp,
  timelineHoldOf,
  transcriptHasMessage,
  withLiveReply,
  withLiveTurn,
} from "./live-turn-view"

const live = (overrides: Partial<TranscriptLiveTurn> = {}): TranscriptLiveTurn => ({
  sessionId: "s1",
  messageId: "assistant-a1",
  replyTo: "u2",
  seq: 3,
  parts: [{ type: "text", text: "live" }] as UIMessage["parts"],
  state: "streaming",
  stale: false,
  ...overrides,
})

const reply: UIMessage = {
  id: "assistant-a1",
  role: "assistant",
  parts: [{ type: "text", text: "live" }],
}

const earlier: TranscriptTimelineItem = {
  kind: "completed-turn",
  itemKey: "turn:u1",
  turnKey: "turn:u1",
  revision: 4,
  detailRevision: 4,
  status: "completed",
  userMessages: [{ id: "u1", role: "user", text: "first", createdAt: 1 }],
  finalResponse: { id: "assistant-a0", role: "assistant", text: "done", createdAt: 2 },
  collapsed: { exists: false, messageCount: 2, trailingCount: 0, mediaCount: 0 },
  startedAt: 1,
}

const current: TranscriptTimelineItem = {
  kind: "completed-turn",
  itemKey: "turn:u2",
  turnKey: "turn:u2",
  revision: 4,
  detailRevision: 4,
  status: "completed",
  userMessages: [{ id: "u2", role: "user", text: "second", createdAt: 3 }],
  finalResponse: { id: "assistant-a1", role: "assistant", text: "li", createdAt: 4 },
  visibleResult: { id: "assistant-a1", role: "assistant", text: "li", createdAt: 4 },
  collapsed: { exists: true, messageCount: 3, trailingCount: 0, mediaCount: 0 },
  startedAt: 3,
}

const tail: UIMessage[] = [{ id: "u2", role: "user", parts: [{ type: "text", text: "second" }] }]

describe("transcriptHasMessage", () => {
  it("finds a message a client sent once a turn asks it", () => {
    expect(transcriptHasMessage([earlier, current], "u2")).toBe(true)
    expect(transcriptHasMessage([earlier], "u2")).toBe(false)
    expect(transcriptHasMessage([], "u1")).toBe(false)
  })
})

describe("withLiveTurn", () => {
  it("leaves the timeline alone when there is no unfinished tail", () => {
    const items = [earlier, current]
    const view = withLiveTurn({ items, tail: [], live: null })
    expect(view.items).toBe(items)
    expect(view.liveMessages).toEqual([])
  })

  it("does not draw the in-flight turn twice when the timeline read it mid-turn", () => {
    // The Host persisted the question and a partial reply; the store's tail
    // streams the same turn. The tail is the newer copy and draws it alone.
    const streamingTail: UIMessage[] = [
      ...tail,
      { ...reply, parts: [{ type: "text", text: "lo" }] },
    ]
    const view = withLiveTurn({ items: [earlier, current], tail: streamingTail, live: null })
    expect(view.items).toEqual([earlier])
    expect(view.liveMessages).toBe(streamingTail)
  })

  it("keeps the part of a turn the tail does not draw", () => {
    // A steered turn: its first question is history, the tail starts at the second.
    const firstAsk = { id: "u1b", role: "user" as const, text: "first ask", createdAt: 2 }
    const steered: TranscriptTimelineItem = {
      ...current,
      userMessages: [firstAsk, { id: "u2", role: "user", text: "second", createdAt: 3 }],
    }
    const view = withLiveTurn({ items: [steered], tail, live: null })
    expect(view.items).toEqual([
      { ...steered, userMessages: [firstAsk], collapsed: { ...current.collapsed, exists: false } },
    ])
  })

  it("leaves turns the tail does not touch identical", () => {
    const view = withLiveTurn({
      items: [earlier],
      tail: [{ id: "u9", role: "user", parts: [] }],
      live: null,
    })
    expect(view.items[0]).toBe(earlier)
  })

  it("p6e keeps the turn's user side in the timeline and draws its reply live", () => {
    const view = withLiveTurn({ items: [earlier, current], tail, live: live() })
    expect(view.items[0]).toBe(earlier)
    expect(view.items[1]).toEqual({
      kind: "completed-turn",
      itemKey: "turn:u2",
      turnKey: "turn:u2",
      revision: 4,
      detailRevision: 4,
      status: "completed",
      userMessages: current.kind === "completed-turn" ? current.userMessages : [],
      collapsed: { exists: false, messageCount: 3, trailingCount: 0, mediaCount: 0 },
      startedAt: 3,
    })
    // The user's message is the timeline's; drawing the tail's copy would double it.
    expect(view.liveMessages).toEqual([reply])
  })

  it("p6e keeps another message's reply preview in the live turn", () => {
    const other = {
      ...current,
      finalResponse: { id: "assistant-z", role: "assistant" as const, createdAt: 5 },
    }
    const view = withLiveTurn({ items: [other], tail, live: live() })
    expect((view.items[0] as typeof other).finalResponse?.id).toBe("assistant-z")
    expect((view.items[0] as typeof other).visibleResult).toBeUndefined()
  })

  it("p6e finds the turn by its user message, and drops the reply from an active turn", () => {
    const active: TranscriptTimelineItem = {
      kind: "active-turn",
      itemKey: "k",
      turnKey: "explicit-key",
      revision: 4,
      status: "active",
      messages: [
        { id: "u2", sessionId: "s1", role: "user", parts: [], createdAt: 3 },
        { id: "assistant-a1", sessionId: "s1", role: "assistant", parts: [], createdAt: 4 },
      ],
      startedAt: 3,
    }
    const view = withLiveTurn({ items: [active], tail, live: live() })
    expect((view.items[0] as typeof active).messages.map((message) => message.id)).toEqual(["u2"])
    expect(view.liveMessages).toEqual([reply])
  })

  it("p6e draws a turn the timeline has not read from the store's tail plus the reply", () => {
    expect(withLiveTurn({ items: [earlier], tail, live: live() }).liveMessages).toEqual([
      ...tail,
      reply,
    ])
    const stale: UIMessage = { id: "assistant-a1", role: "assistant", parts: [] }
    expect(
      withLiveTurn({ items: [earlier], tail: [...tail, stale], live: live() }).liveMessages
    ).toEqual([...tail, reply])
  })
})

describe("lastUserMessageOf", () => {
  it("reads the live tail before the timeline", () => {
    expect(lastUserMessageOf({ items: [earlier, current], liveMessages: tail })).toEqual({
      id: "u2",
      text: "second",
    })
  })

  it("reads the newest turn of the timeline when nothing is live", () => {
    expect(lastUserMessageOf({ items: [earlier, current], liveMessages: [] })).toEqual({
      id: "u2",
      text: "second",
    })
    expect(lastUserMessageOf({ items: [earlier], liveMessages: [reply] })).toEqual({
      id: "u1",
      text: "first",
    })
  })

  it("reads an active turn's question, and nothing from an empty conversation", () => {
    const active: TranscriptTimelineItem = {
      kind: "active-turn",
      itemKey: "turn:u3",
      turnKey: "turn:u3",
      revision: 5,
      status: "active",
      startedAt: 5,
      messages: [
        {
          id: "u3",
          sessionId: "s1",
          role: "user",
          parts: [{ type: "text", text: "third" }],
          createdAt: 5,
        },
      ] as never,
    }
    expect(lastUserMessageOf({ items: [earlier, active], liveMessages: [] })).toEqual({
      id: "u3",
      text: "third",
    })
    expect(lastUserMessageOf({ items: [], liveMessages: [] })).toBeNull()
  })
})

describe("settledReplyCaughtUp", () => {
  it("p6e lets go of a finished reply once the timeline reads past its revision", () => {
    expect(settledReplyCaughtUp(live(), 9, 1)).toBe(false)
    const settled = live({ state: "settled", afterRevision: 6 })
    expect(settledReplyCaughtUp(settled, null, null)).toBe(false)
    // A read of the one-second write before the final one is not enough.
    expect(settledReplyCaughtUp(settled, 6, 5)).toBe(false)
    expect(settledReplyCaughtUp(settled, 7, 5)).toBe(true)
  })

  it("p6e without a revision, takes any timeline read after the settle", () => {
    const settled = live({ state: "settled" })
    expect(settledReplyCaughtUp(settled, 5, 5)).toBe(false)
    expect(settledReplyCaughtUp(settled, 6, 5)).toBe(true)
    expect(settledReplyCaughtUp(settled, 6, null)).toBe(false)
  })
})

describe("withLiveReply (ADR-0241)", () => {
  const turn: TranscriptLiveTurn = {
    sessionId: "s",
    messageId: "a",
    replyTo: "u",
    seq: 2,
    parts: [{ type: "text", text: "live" }],
    state: "streaming",
    stale: false,
  }
  const user = { id: "u", role: "user", parts: [{ type: "text", text: "q" }] } as UIMessage

  it("leaves the list alone without a live reply", () => {
    const list = [user]
    expect(withLiveReply(list, null)).toBe(list)
  })

  it("appends a reply nothing stored yet", () => {
    expect(withLiveReply([user], turn)).toEqual([
      user,
      { id: "a", role: "assistant", parts: turn.parts },
    ])
  })

  it("draws over the stored copy and keeps its other fields", () => {
    const stored = {
      id: "a",
      role: "assistant",
      parts: [{ type: "text", text: "old" }],
      metadata: { model: "m" },
    } as UIMessage
    expect(withLiveReply([user, stored], turn)).toEqual([user, { ...stored, parts: turn.parts }])
  })
})

describe("newestTurn", () => {
  const row = (id: string, role: UIMessage["role"], metadata: object = {}): UIMessage => ({
    id,
    role,
    parts: [],
    metadata,
  })
  const steer = { steer: { entryId: "e", state: "accepted" } }
  const ids = (messages: UIMessage[]) => newestTurn(messages).map((message) => message.id)

  it("starts at the last question", () => {
    expect(ids([row("q1", "user"), row("a1", "assistant"), row("q2", "user")])).toEqual(["q2"])
  })

  // The reply being written vanished from the page when a follow-up was sent.
  it("keeps the running reply when a follow-up is sent into the turn", () => {
    expect(ids([row("q1", "user"), row("a1", "assistant"), row("s1", "user", steer)])).toEqual([
      "q1",
      "a1",
      "s1",
    ])
  })

  it("starts at a follow-up that got a turn of its own", () => {
    expect(
      ids([
        row("q1", "user"),
        row("a1", "assistant"),
        row("s1", "user", steer),
        row("a2", "assistant"),
      ])
    ).toEqual(["s1", "a2"])
  })

  it("falls back to the last row of a conversation nobody asked anything in", () => {
    expect(ids([row("a0", "assistant"), row("a1", "assistant")])).toEqual(["a1"])
  })
})

describe("isExternalTurn", () => {
  const question = (kind: string, state: string): UIMessage => ({
    id: "q",
    role: "user",
    parts: [],
    metadata: {
      continuationRuntime: { kind, agentId: "codex", engine: "ai-sdk" },
      turnAdmission: { state, code: "x", runId: "r", at: 1 },
    },
  })

  it("knows an unanswered turn by where it was sent", () => {
    expect(isExternalTurn([question("external", "failed")])).toBe(true)
    expect(isExternalTurn([question("external", "outcome_unknown")])).toBe(true)
    expect(isExternalTurn([question("builtin", "failed")])).toBe(false)
    expect(isExternalTurn([question("external", "none")])).toBe(false)
  })
})

describe("timelineHoldOf", () => {
  const local: UIMessage[] = [
    { id: "u1", role: "user", parts: [] },
    { id: "a-silent", role: "assistant", parts: [] },
  ]

  it("finds a reply without words by the detail it left", () => {
    const { finalResponse: _none, ...silent } = earlier as Extract<
      TranscriptTimelineItem,
      { kind: "completed-turn" }
    >
    expect(timelineHoldOf([silent], local)).toBe("question")
    expect(
      timelineHoldOf([{ ...silent, collapsed: { ...silent.collapsed, exists: true } }], local)
    ).toBe("reply")
  })

  it("does not take another variant's reply for this one", () => {
    expect(timelineHoldOf([earlier], local)).toBe("question")
    expect(timelineHoldOf([], local)).toBe("nothing")
  })
})
