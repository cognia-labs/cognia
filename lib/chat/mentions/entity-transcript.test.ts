import {
  MAX_TRANSCRIPT_MESSAGES,
  formatTranscript,
  getSessionTranscriptText,
} from "./entity-transcript"
import { MAX_ENTITY_SNAPSHOT_CHARS, clampEntitySnapshot } from "./entity-sources"

jest.mock("@/lib/execution/personal-visibility", () => {
  const { withholdForReaders } = jest.requireActual<
    typeof import("@cognia/plugin-contract/types/execution/personal-visibility")
  >("@cognia/plugin-contract/types/execution/personal-visibility")
  return {
    preparePersonalHistory: async <T extends { id: string; metadata?: unknown }>(
      _sessionId: string | undefined,
      messages: readonly T[]
    ) => ({ ...withholdForReaders(messages, []), readers: [] }),
  }
})

const listRecentMessagesMock = jest.fn()
jest.mock("@/lib/db/messages", () => ({
  listRecentMessages: (...args: unknown[]) => listRecentMessagesMock(...args),
}))

type Parts = Parameters<typeof formatTranscript>[0][number]["parts"]

function text(value: string): Parts {
  return [{ type: "text", text: value }] as unknown as Parts
}

describe("formatTranscript", () => {
  it("labels each turn with its role", () => {
    const out = formatTranscript([
      { role: "user", parts: text("how do I restack?") },
      { role: "assistant", parts: text("run /stack restack") },
    ])
    expect(out).toBe("user: how do I restack?\n\nassistant: run /stack restack")
  })

  it("skips turns that project to nothing rather than emitting a blank role", () => {
    const out = formatTranscript([
      { role: "user", parts: text("look at this") },
      { role: "assistant", parts: [] as unknown as Parts },
    ])
    expect(out).toBe("user: look at this")
  })

  it("returns null when nothing in the conversation is readable", () => {
    // A transcript of nothing but images or bare tool results. Staging an empty
    // chip that claims to carry a conversation is the failure this prevents.
    expect(formatTranscript([{ role: "assistant", parts: [] as unknown as Parts }])).toBeNull()
    expect(formatTranscript([])).toBeNull()
  })

  it("keeps the TAIL and says how much it dropped", () => {
    const messages = Array.from({ length: MAX_TRANSCRIPT_MESSAGES + 3 }, (_, i) => ({
      role: "user",
      parts: text(`m${i}`),
    }))
    const out = formatTranscript(messages)!
    expect(out).toContain("Earlier 3 message(s)")
    // The last message survives, the first three do not.
    expect(out).toContain(`m${MAX_TRANSCRIPT_MESSAGES + 2}`)
    expect(out).not.toContain("m0:")
    expect(out.split("\n\n").filter((l) => l.startsWith("user: "))).toHaveLength(
      MAX_TRANSCRIPT_MESSAGES
    )
  })

  it("does not announce a cut that did not happen", () => {
    const messages = Array.from({ length: MAX_TRANSCRIPT_MESSAGES }, (_, i) => ({
      role: "user",
      parts: text(`m${i}`),
    }))
    expect(formatTranscript(messages)).not.toContain("Earlier")
  })

  it("counts a truncation notice as not-readable on its own", () => {
    // 41 unreadable messages: the notice would be the only line. It must not
    // pass as a transcript.
    const messages = Array.from({ length: MAX_TRANSCRIPT_MESSAGES + 1 }, () => ({
      role: "user",
      parts: [] as unknown as Parts,
    }))
    expect(formatTranscript(messages)).toBeNull()
  })
})

describe("formatTranscript, within the snapshot budget", () => {
  // The bug: messages were joined oldest-first and the whole was then cut at
  // the snapshot limit, so the latest word — the reason to reference the
  // conversation — was the first thing lost.
  it("keeps the latest conclusion when earlier messages are long", () => {
    const long = (tag: string) => text(`${tag} ${"x".repeat(7_900)}`)
    const out = formatTranscript([
      { role: "user", parts: long("first") },
      { role: "assistant", parts: long("second") },
      { role: "user", parts: long("third") },
      { role: "assistant", parts: text("The fix is to pin the lockfile.") },
    ])!
    expect(out).toContain("The fix is to pin the lockfile.")
    expect(out.length).toBeLessThanOrEqual(MAX_ENTITY_SNAPSHOT_CHARS)
    // Nothing left for the snapshot's own clamp to cut.
    expect(clampEntitySnapshot(out)).toBe(out)
    // Whole messages from the newest back, and the cut is said.
    expect(out).not.toContain("first x")
    expect(out).toContain("second x")
    expect(out.startsWith("[Earlier 1 message(s) of this conversation are not included")).toBe(true)
    expect(out).toContain("only the most recent 3 are shown")
  })

  it("keeps a reply's code and line breaks", () => {
    const out = formatTranscript([
      {
        role: "assistant",
        parts: [
          { type: "text", text: "Change it to:\n\n  - one\n  - two" },
          { type: "code", language: "ts", text: "if (a) {\n  return b\n}" },
        ],
      },
    ])
    expect(out).toBe(
      "assistant: Change it to:\n\n  - one\n  - two\n```ts\nif (a) {\n  return b\n}\n```"
    )
  })

  it("says which tool ran, but not what it returned", () => {
    const out = formatTranscript([
      {
        role: "assistant",
        parts: [
          { type: "text", text: "Reading it." },
          {
            type: "tool-read_file",
            toolCallId: "t1",
            state: "output-available",
            input: { path: "a.ts" },
            output: "FILE CONTENTS",
          },
        ],
      },
    ])!
    expect(out).toContain('[tool read_file] {"path":"a.ts"}')
    expect(out).not.toContain("FILE CONTENTS")
  })

  it("cuts only a newest message that is longer than the whole budget, and says so", () => {
    const out = formatTranscript(
      [
        { role: "user", parts: text("earlier") },
        { role: "assistant", parts: text(`start ${"y".repeat(5_000)}`) },
      ],
      { budget: 1_000 }
    )!
    expect(out.length).toBeLessThanOrEqual(1_000)
    expect(out).toContain("assistant: start y")
    expect(out).toContain("[Truncated by Cognia")
    expect(out).toContain("only the most recent message is shown")
    expect(out).not.toContain("user: earlier")
  })
})

describe("getSessionTranscriptText", () => {
  it("applies whole-message personal filtering to a side chat transcript too", async () => {
    listRecentMessagesMock.mockResolvedValue([
      { id: "public", role: "user", parts: text("visible aside question") },
      {
        id: "private",
        role: "assistant",
        parts: text("PRIVATE_ASIDE_BODY"),
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
        },
      },
    ])
    const body = await getSessionTranscriptText("aside")
    expect(body).toContain("visible aside question")
    expect(body).toContain("[Withheld: personal content of Host owner]")
    expect(body).not.toContain("PRIVATE_ASIDE_BODY")
  })

  beforeEach(() => {
    listRecentMessagesMock.mockReset()
  })

  it("withholds the entire personal message before projecting reference text", async () => {
    listRecentMessagesMock.mockResolvedValue([
      {
        id: "private",
        role: "assistant",
        parts: [
          { type: "text", text: "private snippet" },
          { type: "tool-PrivateTool", input: { title: "private title" }, output: "private result" },
        ],
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "test", markedAt: 1 }],
        },
      },
    ])
    expect(await getSessionTranscriptText("source")).toBe(
      "assistant: [Withheld: personal content of Host owner]"
    )
  })

  // The whole point of the change: `listMessages` read every row of the session
  // WITH its `parts` (a single tool result can be tens of KB) only to keep the
  // last 40. One over-read tells the formatter a cut happened.
  it("reads only the tail, plus one message to detect a cut", async () => {
    listRecentMessagesMock.mockResolvedValue([{ role: "user", parts: text("hi") }])
    await getSessionTranscriptText("s1")
    expect(listRecentMessagesMock).toHaveBeenCalledWith("s1", MAX_TRANSCRIPT_MESSAGES + 1)
  })

  it("returns null for a session with no messages", async () => {
    listRecentMessagesMock.mockResolvedValue([])
    expect(await getSessionTranscriptText("s1")).toBeNull()
  })

  it("announces the cut without claiming to know its size", async () => {
    listRecentMessagesMock.mockResolvedValue(
      Array.from({ length: MAX_TRANSCRIPT_MESSAGES + 1 }, (_, i) => ({
        role: "user",
        parts: text(`m${i}`),
      }))
    )
    const out = await getSessionTranscriptText("s1")
    // Not "[Earlier 1 message(s) …]" — the over-read exposes one dropped
    // message, but the session may hold thousands more that were never read.
    expect(out).toContain("[Earlier messages of this conversation are not included")
    expect(out).not.toContain("Earlier 1 message")
    expect(out).toContain(`most recent ${MAX_TRANSCRIPT_MESSAGES}`)
    // The extra message was read only to learn of the cut; it is not shown.
    expect(out).not.toContain("user: m0\n")
    expect(out!.split("\n\n").filter((l) => l.startsWith("user: "))).toHaveLength(
      MAX_TRANSCRIPT_MESSAGES
    )
  })

  it("says nothing about a cut when the session fits", async () => {
    listRecentMessagesMock.mockResolvedValue([{ role: "user", parts: text("only") }])
    expect(await getSessionTranscriptText("s1")).toBe("user: only")
  })
})
