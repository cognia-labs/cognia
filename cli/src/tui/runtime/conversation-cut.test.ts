import {
  appendTranscript,
  createTransientTranscriptFs,
  readTranscript,
} from "../../agent/transcript"
import type { Cell } from "../state/types"

import {
  cellsBefore,
  conversationCuttable,
  cutConversation,
  persistedUserTurns,
} from "./conversation-cut"

const user = (id: string, turn?: number): Cell =>
  turn === undefined ? { id, kind: "user", text: id } : { id, kind: "user", text: id, turn }
const reply = (id: string): Cell => ({ id, kind: "assistant", raw: id })
const tool: Cell = {
  id: "tool",
  kind: "tool",
  callKey: "k",
  toolName: "Read",
  input: {},
  status: "done",
  collapsed: true,
} as unknown as Cell

function seed(fsx = createTransientTranscriptFs()) {
  for (const [role, content] of [
    ["user", "Q1"],
    ["assistant", "A1"],
    ["user", "Q2"],
    ["assistant", "A2"],
  ] as const)
    appendTranscript("/home", "s1", { role, content }, fsx, 1)
  return fsx
}

describe("conversation cut", () => {
  it("counts the user entries the transcript holds", () => {
    const fsx = seed()
    expect(persistedUserTurns("/home", "s1", fsx)).toBe(2)
    expect(persistedUserTurns("/home", "missing", fsx)).toBe(0)
  })

  it("cuts the live view before the first turn at or past the boundary", () => {
    // Q1 ran a tool; Q2 failed before it was written, so Q3 shares its position.
    const cells = [user("Q1", 0), tool, reply("A1"), user("Q2", 1), user("Q3", 1), reply("A3")]
    expect(cellsBefore(cells, 1)!.map((c) => c.id)).toEqual(["Q1", "tool", "A1"])
    expect(cellsBefore(cells, 0)).toEqual([])
    expect(cellsBefore(cells, 2)).toEqual(cells)
  })

  it("will not guess in a view whose user cells carry no position", () => {
    expect(cellsBefore([user("host"), reply("A")], 0)).toBeNull()
  })

  it("keeps screen and transcript at the same point after a restart (R06)", () => {
    const fsx = seed()
    // The view was rebuilt from disk: no tool cells, positions from the transcript.
    const live = [user("Q1", 0), tool, reply("A1"), user("Q2", 1), reply("A2")]
    expect(cutConversation("/home", "s1", 1, live, fsx)!.map((c) => c.id)).toEqual([
      "Q1",
      "tool",
      "A1",
    ])
    expect(readTranscript("/home", "s1", fsx).map((e) => e.content)).toEqual(["Q1", "A1"])
  })

  it("refuses, writing nothing, where the native session cannot be forked (R08)", () => {
    const fsx = createTransientTranscriptFs()
    const native = { version: 1, runtime: "claude-agent-sdk", sdkSessionId: "sdk-a" }
    appendTranscript("/home", "s1", { role: "user", content: "Q1" }, fsx, 1)
    appendTranscript(
      "/home",
      "s1",
      { role: "assistant", content: "A1", meta: { runtimeHistory: native } },
      fsx,
      1
    )
    appendTranscript("/home", "s1", { role: "user", content: "Q2" }, fsx, 1)
    expect(conversationCuttable("/home", "s1", 1, fsx)).toBe(false)
    expect(cutConversation("/home", "s1", 1, [user("Q1", 0), reply("A1")], fsx)).toBeNull()
    expect(readTranscript("/home", "s1", fsx).map((e) => e.content)).toEqual(["Q1", "A1", "Q2"])
    expect(conversationCuttable("/home", "s1", 0, fsx)).toBe(true)
  })

  it("rebuilds the view from the cut transcript when the view cannot be cut", () => {
    const fsx = seed()
    const cells = cutConversation("/home", "s1", 1, [user("host"), reply("x")], fsx)
    expect(cells).toEqual([
      { id: "r0", kind: "user", text: "Q1", turn: 0 },
      { id: "r1", kind: "assistant", raw: "A1" },
    ])
  })
})
