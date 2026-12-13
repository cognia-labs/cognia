/** @jest-environment jsdom */
import { filterPersonalAsideParents } from "@/lib/chat/search/engine"

import {
  MAX_MESSAGE_SPAN,
  MESSAGE_REF_SEPARATOR,
  REFERENCE_PREAMBLE_OMITTED_NOTE,
  clampSpan,
  formatMessageReference,
  formatMessageWindow,
  messageRefId,
  messageRowFingerprint,
  parseMessageRefId,
  projectMessageBody,
  readMessageReference,
  readMessageWindowRows,
  type MessageReferenceInput,
} from "./message-reference"
import { composeTurnText } from "@/lib/chat/prompt-preamble"
import { checkEntitySelection } from "./entity-sources"
import { getDb } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"

jest.setTimeout(30_000)

function textPart(value: string) {
  return { type: "text" as const, text: value }
}

function toolPart(name: string, input: unknown, output: unknown) {
  return { type: `tool-${name}`, state: "output-available", input, output }
}

describe("message ref ids", () => {
  it("round-trips a session and a message", () => {
    const id = messageRefId("s_1", "m_1")
    expect(id).toBe(`s_1${MESSAGE_REF_SEPARATOR}m_1`)
    expect(parseMessageRefId(id)).toEqual({ sessionId: "s_1", messageId: "m_1" })
  })

  // Session ids are generated here and never contain a separator; a message id
  // from an imported transcript is whatever the exporting tool chose.
  it("splits on the first separator so an imported message id survives", () => {
    expect(parseMessageRefId("s_1#weird#id")).toEqual({ sessionId: "s_1", messageId: "weird#id" })
  })

  it.each([["nosep"], ["#m_1"], ["s_1#"], [""]])("rejects %s", (id) => {
    expect(parseMessageRefId(id)).toBeNull()
  })
})

describe("clampSpan", () => {
  it("bounds a span to what the picker may ask for", () => {
    expect(clampSpan({ before: 999, after: 999 })).toEqual({
      before: MAX_MESSAGE_SPAN,
      after: MAX_MESSAGE_SPAN,
    })
  })

  it("floors a negative or fractional span at zero", () => {
    expect(clampSpan({ before: -3, after: 1.7 })).toEqual({ before: 0, after: 1 })
  })

  it("survives a NaN rather than propagating it into a Dexie limit", () => {
    expect(clampSpan({ before: Number.NaN, after: 2 })).toEqual({ before: 0, after: 2 })
  })
})

describe("projectMessageBody", () => {
  it("withholds historical inline display media in explicit message and selection references", () => {
    const body = projectMessageBody([
      textPart("caption [image: data:image/png;base64,REFERENCE_DISPLAY] after"),
    ])
    expect(body).toBe("caption [image] after")
  })
  it("keeps the readable text", () => {
    expect(projectMessageBody([textPart("hello")])).toBe("hello")
  })

  // The whole point of `@msg:`. The search projection drops outputs on purpose;
  // a reference exists precisely to carry what the tool returned.
  it("carries the tool OUTPUT the search projection drops", () => {
    const body = projectMessageBody([
      textPart("reading it now"),
      toolPart("Read", { file_path: "/tmp/a.txt" }, "the file contents"),
    ])
    expect(body).toContain("reading it now")
    expect(body).toContain("/tmp/a.txt")
    expect(body).toContain("→ the file contents")
  })

  it("labels the output so the ask and the answer do not run together", () => {
    const body = projectMessageBody([toolPart("Bash", { command: "ls" }, "a.txt\nb.txt")])
    expect(body).toMatch(/ls[\s\S]*→ a\.txt/)
  })

  it("says nothing extra for a tool call that has not returned", () => {
    const body = projectMessageBody([
      { type: "tool-Read", state: "input-available", input: { file_path: "/x" } },
    ])
    expect(body).not.toContain("→")
  })

  it("is empty for parts that are not an array", () => {
    expect(projectMessageBody(undefined)).toBe("")
    expect(projectMessageBody("nope")).toBe("")
  })

  // The search projection collapses whitespace and cuts at 8k; a reference is
  // text a model reasons about, so a code reply must keep its lines.
  it("keeps newlines and does not cut a long message short", () => {
    const long = `line one\n  indented\n${"x".repeat(12_000)}`
    const body = projectMessageBody([textPart(long)])
    expect(body.startsWith("line one\n  indented\n")).toBe(true)
    expect(body.length).toBeGreaterThan(12_000)
  })

  it("fences code parts and leaves reasoning out", () => {
    const body = projectMessageBody([
      { type: "reasoning", text: "scratch work" },
      { type: "code", language: "ts", code: "const a = 1" },
    ])
    expect(body).toBe("```ts\nconst a = 1\n```")
  })

  it("names attached files and cited sources", () => {
    const body = projectMessageBody([
      { type: "file", filename: "report.pdf" },
      { type: "sources", sources: [{ title: "Docs", url: "https://x.dev" }] },
    ])
    expect(body).toContain("[attached file: report.pdf]")
    expect(body).toContain("- Docs (https://x.dev)")
  })

  // A referenced user turn is the user's words, not the app's framing around
  // them — but the model should still know something was attached.
  it("strips the composer's context envelope and says it did", () => {
    const { text } = composeTurnText("compare these", [{ kind: "references", text: "SECRET" }], {
      nonce: "abcdef1234",
    })
    const body = projectMessageBody([textPart(text)])
    expect(body).not.toContain("SECRET")
    expect(body).toBe(`compare these\n${REFERENCE_PREAMBLE_OMITTED_NOTE}`)
  })
})

describe("formatMessageReference", () => {
  it("labels a single message with its role and no marker", () => {
    expect(formatMessageReference([{ role: "assistant", parts: [textPart("done")] }], 0)).toBe(
      "assistant: done"
    )
  })

  // With neighbours present the reader has to be able to tell which turn was
  // actually pointed at; with only one turn there is nothing to distinguish.
  it("marks the anchor once there are neighbours", () => {
    const out = formatMessageReference(
      [
        { role: "user", parts: [textPart("before")] },
        { role: "assistant", parts: [textPart("anchor")] },
        { role: "user", parts: [textPart("after")] },
      ],
      1
    )
    expect(out).toContain("assistant ← referenced message: anchor")
    expect(out).toContain("user: before")
    expect(out).not.toContain("user ← referenced")
  })

  it("skips a turn that projects to nothing rather than emitting a blank role", () => {
    const out = formatMessageReference(
      [
        // A step boundary carries no readable body at all. (An image DOES
        // project — `extractPlainText` renders a placeholder for it — so it is
        // the wrong fixture for "nothing to say".)
        { role: "user", parts: [{ type: "step-start" }] },
        { role: "assistant", parts: [textPart("only this")] },
      ],
      1
    )
    // Nothing else is shown, so there is nothing to tell the anchor apart from.
    expect(out).toBe("assistant: only this")
  })

  it("still announces an image, which is not the same as saying nothing", () => {
    expect(
      formatMessageReference([{ role: "user", parts: [{ type: "image", url: "x" }] }], 0)
    ).toContain("image")
  })

  it("returns null when nothing is readable", () => {
    expect(formatMessageReference([{ role: "user", parts: [] }], 0)).toBeNull()
  })
})

describe("formatMessageWindow", () => {
  const turn = (role: string, text: string) => ({ role, parts: [textPart(text)] })

  it("keeps the anchor when an earlier neighbour is longer than the allowance", () => {
    const messages = [turn("user", "x".repeat(500)), turn("assistant", "the answer")]
    const out = formatMessageWindow(messages, 1, 100)!
    expect(out.text).toBe("assistant: the answer")
    expect(out.span).toEqual({ before: 0, after: 0 })
    expect(out.included).toEqual([1])
  })

  it("reports how far the kept window actually reaches", () => {
    const messages = [
      turn("user", "far ".repeat(40)),
      turn("assistant", "near before"),
      turn("user", "anchor"),
      turn("assistant", "near after"),
    ]
    const out = formatMessageWindow(messages, 2, 120)!
    expect(out.included).toEqual([1, 2, 3])
    expect(out.span).toEqual({ before: 1, after: 1 })
    expect(out.text).toContain("user ← referenced message: anchor")
    expect(out.text).not.toContain("far")
  })

  it("cuts an anchor that is too long alone and says so", () => {
    const out = formatMessageWindow([turn("user", "y".repeat(400))], 0, 100)!
    expect(out.text.startsWith("user: " + "y".repeat(10))).toBe(true)
    expect(out.text.length).toBeGreaterThan(100)
    expect(out.text).toMatch(/this message/)
    expect(out.span).toEqual({ before: 0, after: 0 })
  })

  it("never skips a neighbour to reach a farther one", () => {
    const messages = [
      turn("user", "short far"),
      turn("assistant", "z".repeat(300)),
      turn("user", "anchor"),
    ]
    const out = formatMessageWindow(messages, 2, 120)!
    expect(out.included).toEqual([2])
    expect(out.text).not.toContain("short far")
  })
})

describe("readMessageReference", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await getDb().messages.clear()
  })
  afterAll(dbFixture.dispose)

  const referenceText = async (input: MessageReferenceInput) =>
    (await readMessageReference(input))?.text ?? null

  it("resolves a message citation into a side chat without widening personal-history access", async () => {
    const db = getDb()
    await db.sessions.bulkPut([
      { id: "parent", title: "Parent", createdAt: 1, updatedAt: 1 },
      {
        id: "aside",
        title: "Aside",
        kind: "resource-workbench",
        visibility: "embedded",
        surfaceBinding: { kind: "session", sessionId: "parent" },
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    await db.messages.put({
      id: "aside-message",
      sessionId: "aside",
      role: "assistant",
      parts: [textPart("source aside answer")],
      createdAt: 1,
    })
    const citationId = "message:aside#aside-message"
    const parsed = parseMessageRefId(citationId.slice("message:".length))!
    expect(await referenceText(parsed)).toBe("assistant: source aside answer")
    await db.messages.update("aside-message", {
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
      },
    })
    expect(await referenceText(parsed)).not.toContain("source aside answer")
  })

  it("keeps owner discovery usable while excluding a foreign-person parent's aside", async () => {
    const parent = { id: "owner-parent", title: "Owner research", createdAt: 1, updatedAt: 1 }
    const aside = {
      id: "owner-aside",
      kind: "resource-workbench" as const,
      title: "Aside",
      createdAt: 1,
      updatedAt: 1,
      surfaceBinding: { kind: "session" as const, sessionId: parent.id },
    }
    await getDb().sessions.bulkPut([parent, aside])
    expect(await filterPersonalAsideParents([parent], [aside])).toEqual([parent])
    await getDb().messages.put({
      id: "foreign-source",
      sessionId: parent.id,
      role: "assistant",
      createdAt: 1,
      parts: [textPart("foreign private information")],
      metadata: {
        personalMarks: [
          {
            person: {
              kind: "platform",
              platform: "lark",
              adapterId: "foreign",
              remoteUserId: "another-person",
            },
            source: "test",
            markedAt: 1,
          },
        ],
      },
    })
    expect(await filterPersonalAsideParents([parent], [aside])).toEqual([])
  })

  async function seed(sessionId: string, count: number, base = 1_000): Promise<void> {
    await getDb().messages.bulkPut(
      Array.from({ length: count }, (_, i) => ({
        id: `${sessionId}-m${i}`,
        sessionId,
        projectId: "p",
        role: i % 2 === 0 ? "user" : "assistant",
        parts: [textPart(`turn ${i}`)],
        createdAt: base + i,
      })) as never
    )
  }

  it("returns just the anchor for a zero span", async () => {
    await seed("s", 5)
    expect(await referenceText({ sessionId: "s", messageId: "s-m2" })).toBe("user: turn 2")
  })

  it("withholds marked tool names, inputs, and outputs in a cross-run reference", async () => {
    await seed("s", 3)
    await getDb().messages.update("s-m1", {
      parts: [
        { type: "tool-PrivateTool", input: { title: "private title" }, output: "private body" },
      ],
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
      },
    } as never)
    const result = await referenceText({
      sessionId: "s",
      messageId: "s-m1",
      span: { before: 1, after: 1 },
    })
    expect(result).toContain("[Withheld: personal content of Host owner]")
    expect(result).toContain("turn 0")
    expect(result).not.toMatch(/PrivateTool|private title|private body/)
  })

  it("widens symmetrically and keeps document order", async () => {
    await seed("s", 7)
    const out = await referenceText({
      sessionId: "s",
      messageId: "s-m3",
      span: { before: 1, after: 1 },
    })
    expect(out).toBe("user: turn 2\n\nassistant ← referenced message: turn 3\n\nuser: turn 4")
  })

  it("widens on one side only", async () => {
    await seed("s", 7)
    const out = await referenceText({
      sessionId: "s",
      messageId: "s-m3",
      span: { before: 2, after: 0 },
    })
    expect(out).toContain("turn 1")
    expect(out).toContain("turn 2")
    expect(out).not.toContain("turn 4")
  })

  it("stops at the conversation's edges instead of running short", async () => {
    await seed("s", 3)
    const out = await referenceText({
      sessionId: "s",
      messageId: "s-m0",
      span: { before: 5, after: 5 },
    })
    expect(out).toContain("turn 0")
    expect(out).toContain("turn 2")
  })

  // Several messages routinely share a millisecond. The timeline breaks the tie
  // by id, so a tied sibling is on exactly one side of the anchor.
  it("does not repeat the anchor when neighbours share its timestamp", async () => {
    await seed("s", 3, 1_000)
    await getDb().messages.bulkPut(
      [0, 1, 2].map((i) => ({
        id: `s-m${i}`,
        sessionId: "s",
        projectId: "p",
        role: "user",
        parts: [textPart(`turn ${i}`)],
        createdAt: 1_000,
      })) as never
    )
    const out = await referenceText({
      sessionId: "s",
      messageId: "s-m1",
      span: { before: 2, after: 2 },
    })
    expect(out!.match(/turn 1/g)).toHaveLength(1)
  })

  it("places a same-millisecond sibling on one side only, in timeline order", async () => {
    await getDb().messages.bulkPut(
      ["a", "b", "c", "d"].map((id) => ({
        id,
        sessionId: "t",
        projectId: "p",
        role: "user",
        parts: [textPart(`body ${id}`)],
        createdAt: 5,
      })) as never
    )
    const out = await readMessageReference({
      sessionId: "t",
      messageId: "b",
      span: { before: 3, after: 3 },
    })
    expect(out!.text.match(/body a/g)).toHaveLength(1)
    expect(out!.text.match(/body c/g)).toHaveLength(1)
    expect(out!.text.indexOf("body a")).toBeLessThan(out!.text.indexOf("body b"))
    expect(out!.text.indexOf("body c")).toBeGreaterThan(out!.text.indexOf("body b"))
    expect(out!.span).toEqual({ before: 1, after: 2 })
  })

  it("does not spend the span on a neighbour with nothing readable", async () => {
    await seed("s", 5)
    await getDb().messages.update("s-m3", { parts: [] } as never)
    const out = await readMessageReference({
      sessionId: "s",
      messageId: "s-m2",
      span: { before: 0, after: 1 },
    })
    expect(out!.text).toContain("turn 4")
    expect(out!.span).toEqual({ before: 0, after: 1 })
  })

  it("reports the span the body holds, not the span that was asked for", async () => {
    await seed("s", 2)
    const out = await readMessageReference({
      sessionId: "s",
      messageId: "s-m1",
      span: { before: 5, after: 5 },
    })
    expect(out!.span).toEqual({ before: 1, after: 0 })
  })

  it("fingerprints a single message exactly as the @msg: source does", async () => {
    await seed("s", 3)
    const out = await readMessageReference({ sessionId: "s", messageId: "s-m1" })
    const row = await getDb().messages.get("s-m1")
    expect(out!.fingerprint).toBe(messageRowFingerprint(row as never))
  })

  // A widened chip used to fingerprint only the anchor, so a neighbour edited
  // after staging still read "current" while its body was out of date.
  it("moves a widened reference's version when a neighbour changes", async () => {
    await seed("s", 5)
    const input = { sessionId: "s", messageId: "s-m2", span: { before: 1, after: 1 } }
    const first = await readMessageReference(input)
    await getDb().messages.update("s-m3", { parts: [textPart("turn 3 edited")] } as never)
    const second = await readMessageReference(input)
    expect(second!.fingerprint).not.toBe(first!.fingerprint)
    expect(second!.text).toContain("turn 3 edited")
  })

  // B04: a widened chip's staleness check read only the anchor, so a
  // neighbour edited after staging left the chip "current" with an old body.
  it("makes a widened chip stale when a neighbour it holds is edited", async () => {
    await seed("s", 5)
    const span = { before: 1, after: 1 }
    const read = (await readMessageReference({ sessionId: "s", messageId: "s-m2", span }))!
    const chip = {
      kind: "entity" as const,
      entityKind: "message" as const,
      entityId: "s#s-m2",
      title: "turn 2",
      snapshot: read.text,
      comment: "",
      capturedAt: 1,
      span: read.span,
      fingerprint: read.fingerprint,
    }
    await expect(checkEntitySelection(chip)).resolves.toBe("current")
    await getDb().messages.update("s-m1", { parts: [textPart("turn 1 rewritten")] } as never)
    await expect(checkEntitySelection(chip)).resolves.toBe("stale")
  })

  it("makes a widened chip stale when a turn is inserted inside its window", async () => {
    await seed("s", 5)
    const span = { before: 1, after: 1 }
    const read = (await readMessageReference({ sessionId: "s", messageId: "s-m2", span }))!
    const chip = {
      kind: "entity" as const,
      entityKind: "message" as const,
      entityId: "s#s-m2",
      title: "turn 2",
      snapshot: read.text,
      comment: "",
      capturedAt: 1,
      span: read.span,
      fingerprint: read.fingerprint,
    }
    await getDb().messages.put({
      id: "s-m2b",
      sessionId: "s",
      projectId: "p",
      role: "assistant",
      parts: [textPart("inserted")],
      createdAt: 1_002,
    } as never)
    await expect(checkEntitySelection(chip)).resolves.toBe("stale")
  })

  it("returns the rows the window holds for callers that need their marks", async () => {
    await seed("s", 5)
    const window = await readMessageWindowRows("s", "s-m2", { before: 1, after: 1 })
    expect(window!.rows.map((row) => row.id)).toEqual(["s-m1", "s-m2", "s-m3"])
    expect(window!.anchorIndex).toBe(1)
  })

  // A regenerated answer leaves its older sibling in the table, on the same
  // timeline. The turn "after" the question is the version the user sees, not
  // whichever sibling happens to sort next.
  it("skips hidden branch siblings when widening", async () => {
    await getDb().messages.bulkPut([
      {
        id: "q",
        sessionId: "b",
        projectId: "p",
        role: "user",
        parts: [textPart("question")],
        createdAt: 1,
      },
      {
        id: "a0",
        sessionId: "b",
        projectId: "p",
        role: "assistant",
        parts: [textPart("old answer")],
        createdAt: 2,
        metadata: { branchGroupId: "g", branchIndex: 0 },
      },
      {
        id: "a1",
        sessionId: "b",
        projectId: "p",
        role: "assistant",
        parts: [textPart("new answer")],
        createdAt: 3,
        metadata: { branchGroupId: "g", branchIndex: 1 },
      },
      {
        id: "f",
        sessionId: "b",
        projectId: "p",
        role: "user",
        parts: [textPart("follow-up")],
        createdAt: 4,
      },
    ] as never)
    const out = await referenceText({
      sessionId: "b",
      messageId: "q",
      span: { before: 0, after: 2 },
    })
    expect(out).toContain("new answer")
    expect(out).toContain("follow-up")
    expect(out).not.toContain("old answer")
  })

  it("returns null for a message that is gone", async () => {
    await seed("s", 2)
    expect(await referenceText({ sessionId: "s", messageId: "nope" })).toBeNull()
  })

  // The id carries the session precisely so a reference cannot be pointed at a
  // message in a conversation it does not name.
  it("refuses a message that belongs to a different conversation", async () => {
    await seed("s", 2)
    await seed("other", 2)
    expect(await referenceText({ sessionId: "other", messageId: "s-m0" })).toBeNull()
  })
})
