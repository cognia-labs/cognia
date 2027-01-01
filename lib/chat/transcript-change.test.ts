import type { UIMessage } from "ai"

import { anchorAfterSwitch, isOwnMessage, transcriptChange } from "./transcript-change"

function row(
  id: string,
  role: UIMessage["role"],
  metadata?: Record<string, unknown>,
  text = id
): UIMessage {
  return { id, role, parts: [{ type: "text", text }], metadata } as UIMessage
}

const u = (id: string, metadata?: Record<string, unknown>, text?: string) =>
  row(id, "user", metadata, text)
const a = (id: string, metadata?: Record<string, unknown>) => row(id, "assistant", metadata)

/** The change, with `stored` naming rows the conversation held without showing them. */
function change(
  previous: UIMessage[],
  next: UIMessage[],
  { stored = [], ownAuthorId }: { stored?: string[]; ownAuthorId?: string } = {}
) {
  const held = new Set([...previous.map((message) => message.id), ...stored])
  return transcriptChange(previous, next, { ownAuthorId, wasStored: (id) => held.has(id) })
}

describe("transcriptChange", () => {
  const history = [u("u1"), a("a1"), u("u2"), a("a2")]

  it("is null while the same rows are drawn, whatever their content", () => {
    expect(change(history, [...history.slice(0, 3), a("a2", { usage: 1 })])).toBeNull()
  })

  it("is the person's own send when their new question is the newest row", () => {
    expect(change(history, [...history, u("u3")])).toBe("own-send")
    // The reply's first row can be committed together with the question.
    expect(change(history, [...history, u("u3"), a("a3")])).toBe("own-send")
    expect(change([], [u("u1")])).toBe("own-send")
  })

  it("is an append when a reply, a notice or someone else's message arrives", () => {
    expect(change(history, [...history, a("a3")])).toBe("append")
    expect(change(history, [...history, row("s1", "system")])).toBe("append")
    expect(change(history, [...history, u("u3", { senderId: "ou_1", senderName: "Alice" })])).toBe(
      "append"
    )
    expect(
      change(history, [...history, u("u3", { sessionPeerMessage: { fromSessionId: "s2" } })])
    ).toBe("append")
  })

  it("is a prepend when older rows arrive above, even with no question among the old ones", () => {
    expect(change(history.slice(3), history)).toBe("prepend")
    expect(change(history.slice(2), history)).toBe("prepend")
  })

  it("sees a send that lands together with older history", () => {
    expect(change(history.slice(2), [...history, u("u3")])).toBe("own-send")
  })

  it("is a branch switch when a stored version takes the place of the shown one", () => {
    const before = [u("u1"), a("a1"), u("u2", { branchGroupId: "g" }), a("a2")]
    const after = [u("u1"), a("a1"), u("u2b", { branchGroupId: "g" }), a("a2b")]
    expect(change(before, after, { stored: ["u2b", "a2b"] })).toBe("branch-switch")
    // Also when the other version is longer, which a length check reads as a send.
    expect(
      change(before, [...after, u("u3b"), a("a3b")], { stored: ["u2b", "a2b", "u3b", "a3b"] })
    ).toBe("branch-switch")
  })

  it("is a branch switch when a reply version is swapped", () => {
    expect(
      change(
        [u("u1"), a("a1", { branchGroupId: "g" })],
        [u("u1"), a("a1b", { branchGroupId: "g" })],
        { stored: ["a1b"] }
      )
    ).toBe("branch-switch")
  })

  it("is the person's own send when an edited question replaces the old version", () => {
    const before = [u("u1", { branchGroupId: "g" }), a("a1")]
    expect(change(before, [u("u1b", { branchGroupId: "g" })])).toBe("own-send")
    // The branch is selected before the new question is stored, so one commit
    // can show the transcript with the group's rows already gone.
    expect(change([], [u("u1b", { branchGroupId: "g" })], { stored: ["u1", "a1"] })).toBe(
      "own-send"
    )
  })

  it("is a removal when rows only went away", () => {
    expect(change(history, history.slice(0, 2))).toBe("remove")
    expect(change(history, [history[0]!, history[1]!, history[3]!])).toBe("remove")
    expect(change(history, [])).toBe("remove")
  })

  it("is a replacement when a Host id takes over the local one", () => {
    expect(
      change(
        [...history, u("local", undefined, "hello")],
        [...history, u("host", undefined, "hello")]
      )
    ).toBe("replace")
  })

  it("is a replacement when compaction folds rows into one", () => {
    expect(change(history, [row("c1", "system"), history[3]!])).toBe("replace")
  })

  it("does not read a late row above the newest question as a send", () => {
    expect(change(history, [history[0]!, u("late"), ...history.slice(1)])).toBe("replace")
  })

  it("knows the person's own rows in a shared room, where every row is signed", () => {
    const author = (id: string) => ({
      collaboration: { author: { id, kind: "human", displayName: id } },
    })
    expect(change(history, [...history, u("u3", author("me"))], { ownAuthorId: "me" })).toBe(
      "own-send"
    )
    expect(change(history, [...history, u("u3", author("peer"))], { ownAuthorId: "me" })).toBe(
      "append"
    )
  })
})

describe("isOwnMessage", () => {
  it("leaves out replies, automated turns and messages from another conversation", () => {
    expect(isOwnMessage(u("u1"))).toBe(true)
    expect(isOwnMessage(a("a1"))).toBe(false)
    expect(isOwnMessage(u("u1", { sessionPeerMessage: {} }))).toBe(false)
  })
})

describe("anchorAfterSwitch", () => {
  const before = ["q1", "r1", "q2", "r2"]
  const after = ["q1", "r1", "q2b", "r2b"]

  it("keeps a surviving top row where it was", () => {
    const visible = [
      { id: "r1", top: -40, bottom: 200 },
      { id: "q2", top: 200, bottom: 260 },
    ]
    expect(anchorAfterSwitch(visible, before, after, 600)).toEqual({
      id: "r1",
      edge: "top",
      at: -40,
    })
  })

  it("puts the other version where the switched row started, when that is on screen", () => {
    const visible = [
      { id: "q2", top: 12, bottom: 90 },
      { id: "r2", top: 90, bottom: 900 },
    ]
    expect(anchorAfterSwitch(visible, before, after, 600)).toEqual({
      id: "q2b",
      edge: "top",
      at: 12,
    })
  })

  it("lines up the ends of the two versions when only the end was on screen", () => {
    const visible = [
      { id: "q2", top: -700, bottom: 90 },
      { id: "r2", top: 90, bottom: 900 },
    ]
    expect(anchorAfterSwitch(visible, before, after, 600)).toEqual({
      id: "q2b",
      edge: "bottom",
      at: 90,
    })
  })

  it("holds the rows that survive below a switched row whose start is off screen", () => {
    const visible = [
      { id: "q2", top: -700, bottom: 90 },
      { id: "r2", top: 90, bottom: 900 },
    ]
    expect(anchorAfterSwitch(visible, before, ["q1", "r1", "q2b", "r2"], 600)).toEqual({
      id: "r2",
      edge: "top",
      at: 90,
    })
  })

  it("keeps the offset into a row taller than the viewport", () => {
    expect(anchorAfterSwitch([{ id: "r2", top: -500, bottom: 2_000 }], before, after, 600)).toEqual(
      { id: "r2b", edge: "top", at: -500 }
    )
  })

  it("has nothing to hold when nothing was on screen or the new version ends earlier", () => {
    expect(anchorAfterSwitch([], before, after, 600)).toBeNull()
    expect(
      anchorAfterSwitch([{ id: "r2", top: -500, bottom: 90 }], before, ["q1", "r1", "q2b"], 600)
    ).toBeNull()
  })
})
