import type { UIMessage } from "ai"

import type { DesktopElementReference } from "@/types/artifact"

import {
  latestDesktopElementPins,
  sessionDesktopElementPins,
  type DesktopElementPinSources,
} from "./desktop-element-pins"

function reference(name: string): DesktopElementReference {
  return {
    platform: "macos",
    app: { pid: 42, name: "Mail" },
    window: { title: "Inbox" },
    isWindow: false,
    role: "AXButton",
    name,
    bounds: { x: 1, y: 2, width: 3, height: 4 },
    locator: `ael1:${name}`,
    fingerprint: "6f131ffc4056fe1b",
    capturedAt: 5,
  }
}

const pin = (referenceId: string) => ({ referenceId, reference: reference(referenceId) })

function user(id: string, pins: unknown[] = [], extra: Record<string, unknown> = {}): UIMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text: id }],
    metadata: { ...(pins.length > 0 ? { desktopElements: pins } : {}), ...extra },
  } as UIMessage
}

function assistant(id: string, extra: Record<string, unknown> = {}): UIMessage {
  return {
    id,
    role: "assistant",
    parts: [{ type: "text", text: id }],
    metadata: { desktopElements: [pin("not-a-user-pin")], ...extra },
  } as UIMessage
}

const ids = (pins: { referenceId: string }[]) => pins.map((entry) => entry.referenceId)

describe("latestDesktopElementPins", () => {
  it("collects user messages' pins, oldest first, and ignores other roles", () => {
    const messages = [user("u1", [pin("a"), pin("b")]), assistant("a1"), user("u2", [pin("c")])]
    expect(ids(latestDesktopElementPins({ messages, activeBranchByGroup: {} }))).toEqual([
      "a",
      "b",
      "c",
    ])
  })

  it("keeps the newest eight", () => {
    const messages = Array.from({ length: 10 }, (_, index) =>
      user(`u${index}`, [pin(`p${index}`)])
    )
    expect(ids(latestDesktopElementPins({ messages, activeBranchByGroup: {} }))).toEqual([
      "p2",
      "p3",
      "p4",
      "p5",
      "p6",
      "p7",
      "p8",
      "p9",
    ])
  })

  it("counts a pin sent again where it was sent last", () => {
    const messages = [user("u1", [pin("a"), pin("b")]), user("u2", [pin("a")])]
    expect(ids(latestDesktopElementPins({ messages, activeBranchByGroup: {} }))).toEqual([
      "b",
      "a",
    ])
  })

  it("reads the branch the person is looking at, not an edited-away sibling", () => {
    const branch = (index: number) => ({ branchGroupId: "g1", branchIndex: index })
    const messages = [
      user("u1", [pin("old")], branch(0)),
      user("u1-edit", [pin("new")], branch(1)),
    ]
    expect(
      ids(latestDesktopElementPins({ messages, activeBranchByGroup: { g1: "u1-edit" } }))
    ).toEqual(["new"])
    expect(ids(latestDesktopElementPins({ messages, activeBranchByGroup: { g1: "u1" } }))).toEqual(
      ["old"]
    )
  })
})

describe("sessionDesktopElementPins", () => {
  function sources(
    live: ReturnType<DesktopElementPinSources["live"]>,
    stored: UIMessage[] = []
  ): DesktopElementPinSources & { stored: jest.Mock } {
    return {
      live: jest.fn(() => live),
      stored: jest.fn(async () => ({ messages: stored, activeBranchByGroup: {} })),
    }
  }

  it("reads the open conversation, which holds the turn being run", async () => {
    const from = sources({ messages: [user("u1", [pin("live")])], activeBranchByGroup: {} }, [
      user("u0", [pin("stored")]),
    ])
    expect(ids(await sessionDesktopElementPins("chat-1", from))).toEqual(["live"])
    expect(from.live).toHaveBeenCalledWith("chat-1")
    expect(from.stored).not.toHaveBeenCalled()
  })

  it("reads the stored rows when this window holds none of the conversation", async () => {
    const from = sources(null, [user("u0", [pin("stored")])])
    expect(ids(await sessionDesktopElementPins("chat-1", from))).toEqual(["stored"])
    expect(from.stored).toHaveBeenCalledWith("chat-1")
  })
})
