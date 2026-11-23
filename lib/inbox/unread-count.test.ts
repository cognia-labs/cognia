/** @jest-environment jsdom */

jest.mock("@/lib/db/schema", () => ({ getDb: () => ({}) }))

import { countMobileUnread, type UnreadCountSession } from "./unread-count"

const session = (over: Partial<UnreadCountSession> & { id: string }): UnreadCountSession =>
  ({ kind: "direct", ...over }) as UnreadCountSession

const unread = (...ids: string[]) => new Map(ids.map((id) => [id, 1]))

describe("countMobileUnread", () => {
  it("counts an unread conversation once, whatever its unread depth", () => {
    const counts = countMobileUnread(
      [session({ id: "a" }), session({ id: "b" })],
      new Map([
        ["a", 12],
        ["b", 1],
      ])
    )
    expect(counts).toEqual({ chat: 2, inbox: 0 })
  })

  it("ignores a conversation with no unread pointer", () => {
    expect(countMobileUnread([session({ id: "a" }), session({ id: "b" })], unread("a"))).toEqual({
      chat: 1,
      inbox: 0,
    })
  })

  it("skips a pointer whose session is gone, which is why the table needs no tombstones", () => {
    expect(countMobileUnread([undefined], unread("a"))).toEqual({ chat: 0, inbox: 0 })
  })

  it("excludes archived conversations, which the list would not show", () => {
    expect(countMobileUnread([session({ id: "a", archivedAt: 1 })], unread("a"))).toEqual({
      chat: 0,
      inbox: 0,
    })
  })

  it("excludes transcripts the main list never shows", () => {
    // Same exclusion the desktop guild badge applies: a badge must not promise
    // something tappable that the list cannot show.
    const embedded = session({ id: "a", kind: "subagent" as UnreadCountSession["kind"] })
    expect(countMobileUnread([embedded], unread("a"))).toEqual({ chat: 0, inbox: 0 })
  })

  it("files only platformBinding conversations in the active workspace under inbox (F09)", () => {
    const imBinding = {
      platform: "lark",
      adapterId: "a1",
      conversationKey: "lark:a1:oc_1",
      conversationRef: { platform: "lark", adapterId: "a1" },
    } as unknown as UnreadCountSession["platformBinding"]
    const counts = countMobileUnread(
      [
        session({ id: "plain" }),
        session({ id: "im-a", projectId: "proj-A", platformBinding: imBinding }),
        session({ id: "im-b", projectId: "proj-B", platformBinding: imBinding }),
        // Integration-only sessions appear in Chat, never in `/inbox`.
        session({ id: "integration-only" }),
      ],
      unread("plain", "im-a", "im-b", "integration-only"),
      { activeProjectId: "proj-A" }
    )
    expect(counts).toEqual({ chat: 4, inbox: 1 })
  })

  it("counts nothing when every pointer is read", () => {
    expect(countMobileUnread([session({ id: "a" })], new Map())).toEqual({ chat: 0, inbox: 0 })
  })
})
