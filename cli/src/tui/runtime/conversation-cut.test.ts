import {
  appendTranscript,
  createTransientTranscriptFs,
  readTranscript,
  sessionTranscriptPath,
  type TranscriptFs,
} from "../../agent/transcript"
import { externalLinkPath } from "../../agent/external-session-link"
import type { Cell } from "../state/types"
import { createCliTranslator } from "../i18n"

import {
  prepareConversationRedo,
  cellsBefore,
  conversationCuttable,
  cutConversation,
  persistedUserTurns,
} from "./conversation-cut"

const replay = { t: createCliTranslator("en", "cliUiReplay"), collapseTools: true }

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
    // The view was rebuilt from disk: positions come from the transcript.
    const live = [user("Q1", 0), tool, reply("A1"), user("Q2", 1), reply("A2")]
    expect(cutConversation("/home", "s1", 1, live, replay, fsx)!.map((c) => c.id)).toEqual([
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
    expect(cutConversation("/home", "s1", 1, [user("Q1", 0), reply("A1")], replay, fsx)).toBeNull()
    expect(readTranscript("/home", "s1", fsx).map((e) => e.content)).toEqual(["Q1", "A1", "Q2"])
    expect(conversationCuttable("/home", "s1", 0, fsx)).toBe(true)
  })

  it("rebuilds the view from the cut transcript when the view cannot be cut", () => {
    const fsx = seed()
    const cells = cutConversation("/home", "s1", 1, [user("host"), reply("x")], replay, fsx)
    expect(cells).toEqual([
      { id: "r0", kind: "user", text: "Q1", turn: 0 },
      {
        id: "r1",
        kind: "notice",
        message: "This reply was saved without its tool steps; only its text is shown.",
        compactMessage: "Steps not saved",
      },
      { id: "r1.1", kind: "assistant", raw: "A1" },
    ])
  })
})

describe("persistedUserTurns counting (B05)", () => {
  function memFs() {
    const files = new Map<string, string>()
    const fsx: TranscriptFs = {
      append: (p, line) => files.set(p, (files.get(p) ?? "") + line),
      read: (p) => files.get(p) ?? null,
      mkdirp: () => {},
      write: (p, content) => files.set(p, content),
    }
    return { fsx, files }
  }
  const add = (fsx: TranscriptFs, role: "user" | "assistant", content: string) =>
    appendTranscript("/home", "s", { role, content }, fsx, 1)

  it("parses only the rows appended since the last count", () => {
    const { fsx } = memFs()
    for (let i = 0; i < 50; i++) {
      add(fsx, "user", `q${i}`)
      add(fsx, "assistant", `a${i}`)
    }
    expect(persistedUserTurns("/home", "s", fsx)).toBe(50)
    add(fsx, "user", "q50")
    add(fsx, "assistant", "a50")
    const parse = jest.spyOn(JSON, "parse")
    try {
      expect(persistedUserTurns("/home", "s", fsx)).toBe(51)
      expect(parse).toHaveBeenCalledTimes(2)
    } finally {
      parse.mockRestore()
    }
  })

  it("reads only the bytes appended since the last count (B04)", () => {
    const fsx = createTransientTranscriptFs()
    const readFrom = jest.spyOn(fsx, "readFrom" as never) as unknown as jest.SpyInstance<
      { bytes: Buffer; size: number } | null,
      [string, number]
    >
    const read = jest.spyOn(fsx, "read")
    for (let i = 0; i < 200; i++) {
      add(fsx, "user", `问题 ${i} ${"x".repeat(200)}`)
      add(fsx, "assistant", `回答 ${i}`)
    }
    expect(persistedUserTurns("/home", "s", fsx)).toBe(200)
    const before = readFrom.mock.results.at(-1)!.value!.size
    add(fsx, "user", "再问一次 🙂")
    expect(persistedUserTurns("/home", "s", fsx)).toBe(201)
    const last = readFrom.mock.results.at(-1)!.value!
    // The counted prefix's last 256 bytes plus the new row, not the file.
    expect(last.bytes.length).toBeLessThanOrEqual(256 + (last.size - before))
    expect(last.size).toBeGreaterThan(40_000)
    expect(read).not.toHaveBeenCalled()
  })

  it("counts again from the start once the transcript was cut or rewritten", () => {
    const { fsx, files } = memFs()
    add(fsx, "user", "q1")
    add(fsx, "assistant", "a1")
    add(fsx, "user", "q2")
    expect(persistedUserTurns("/home", "s", fsx)).toBe(2)
    // A cut keeps the first turn only, then a new turn is appended.
    const file = sessionTranscriptPath("/home", "s")
    const firstTurn = files.get(file)!.split("\n").slice(0, 2).join("\n") + "\n"
    files.set(file, firstTurn)
    expect(persistedUserTurns("/home", "s", fsx)).toBe(1)
    add(fsx, "user", "q2 again")
    add(fsx, "user", "q3")
    expect(persistedUserTurns("/home", "s", fsx)).toBe(3)
    // A rewrite of the same length but different rows is not mistaken for a prefix.
    const assistantsOnly = files.get(file)!.replaceAll('"role":"user"', '"role":"tool"')
    files.set(file, assistantsOnly)
    expect(persistedUserTurns("/home", "s", fsx)).toBe(0)
    files.delete(file)
    expect(persistedUserTurns("/home", "s", fsx)).toBe(0)
  })

  it("counts a row still being written without remembering it", () => {
    const { fsx, files } = memFs()
    add(fsx, "user", "q1")
    const file = sessionTranscriptPath("/home", "s")
    const complete = files.get(file)!
    const row = complete.trimEnd()
    files.set(file, complete + row)
    expect(persistedUserTurns("/home", "s", fsx)).toBe(2)
    files.set(file, complete + row + "\n")
    expect(persistedUserTurns("/home", "s", fsx)).toBe(2)
    files.set(file, complete)
    expect(persistedUserTurns("/home", "s", fsx)).toBe(1)
  })
})

it("keeps native links and raw transcript rows together, without overwriting a changed link", () => {
  const fsx = createTransientTranscriptFs()
  const file = sessionTranscriptPath("/home", "s")
  const link = externalLinkPath("/home", "s")
  fsx.write!(file, "original rows")
  fsx.write!(link, "original link")
  const prepare = prepareConversationRedo("/home", "s", fsx, [user("one")])
  fsx.write!(file, "")
  fsx.remove!(link)
  const redo = prepare()
  fsx.write!(link, "changed")
  expect(redo.conflicts()).toEqual([link])
  fsx.remove!(link)
  expect(redo.conflicts()).toEqual([])
  redo.restore()
  expect(fsx.read(file)).toBe("original rows")
  expect(fsx.read(link)).toBe("original link")
  expect(redo.cells).toEqual([user("one")])
})

it("retries the failed link without overwriting a restored transcript or later edits", () => {
  const fsx = seed()
  const file = sessionTranscriptPath("/home", "s1")
  const link = externalLinkPath("/home", "s1")
  const original = fsx.read(file)!
  fsx.write!(link, "native link")
  const prepare = prepareConversationRedo("/home", "s1", fsx, [])
  fsx.write!(file, "")
  fsx.remove!(link)
  const redo = prepare()
  const write = fsx.write!
  const writes: string[] = []
  let fail = true
  fsx.write = (path, value) => {
    writes.push(path)
    if (path === link && fail) throw new Error("disk full")
    write(path, value)
  }
  expect(() => redo.restore()).toThrow("disk full")
  expect(fsx.read(file)).toBe(original)
  expect(redo.conflicts()).toEqual([])
  write(file, "concurrent edit")
  expect(redo.conflicts()).toEqual([file])
  write(file, original)
  fail = false
  expect(redo.conflicts()).toEqual([])
  redo.restore()
  expect(fsx.read(link)).toBe("native link")
  expect(writes).toEqual([file, link, link])
  expect(redo.conflicts()).toEqual([])
  fsx.remove!(link)
  expect(redo.conflicts()).toEqual([link])
})
