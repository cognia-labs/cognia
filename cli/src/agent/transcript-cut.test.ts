import { cutTranscript, planTranscriptCut } from "./transcript-cut"
import { readTranscript, type TranscriptEntry, type TranscriptFs } from "./transcript"

const HOME = "/home/u/.cognia"

function memFs(initial: Record<string, string> = {}) {
  const files = new Map(Object.entries(initial))
  const fsx: TranscriptFs = {
    append: (p, line) => files.set(p, (files.get(p) ?? "") + line),
    read: (p) => files.get(p) ?? null,
    mkdirp: () => {},
    write: (p, content) => files.set(p, content),
  }
  return { fsx, files }
}

const user = (content: string, ts: number): TranscriptEntry => ({ ts, role: "user", content })
const reply = (
  content: string,
  ts: number,
  runtimeHistory: Record<string, unknown>
): TranscriptEntry => ({ ts, role: "assistant", content, meta: { runtimeHistory } })
const native = (sdkEntryId?: string) => ({
  version: 1,
  runtime: "claude-agent-sdk",
  provider: "anthropic",
  sdkSessionId: "sdk-a",
  ...(sdkEntryId ? { sdkEntryId } : {}),
})

describe("planTranscriptCut", () => {
  it("marks the last kept native reply to fork right after its entry", () => {
    const cut = planTranscriptCut(
      [
        user("Q1", 1),
        reply("A1", 2, native("entry-1")),
        user("Q2", 3),
        reply("A2", 4, native("entry-2")),
      ],
      1
    )
    expect(cut).toEqual({
      ok: true,
      entries: [user("Q1", 1), reply("A1", 2, { ...native("entry-1"), resumeAt: "entry-1" })],
    })
  })

  it("keeps a failed request after the last kept reply and forks at that reply", () => {
    const cut = planTranscriptCut(
      [user("Q1", 1), reply("A1", 2, native("entry-1")), user("failed", 3), user("Q3", 4)],
      2
    )
    expect(cut.ok && cut.entries.map((e) => e.content)).toEqual(["Q1", "A1", "failed"])
    expect(cut.ok && cut.entries[1]!.meta?.runtimeHistory).toMatchObject({ resumeAt: "entry-1" })
  })

  it("refuses a native cut whose reply never said where it ended", () => {
    expect(planTranscriptCut([user("Q1", 1), reply("A1", 2, native()), user("Q2", 3)], 1)).toEqual({
      ok: false,
      reason: "native-entry-missing",
    })
  })

  it("leaves AI SDK replies and a cut before any reply as they are", () => {
    const aiSdk = { version: 1, runtime: "ai-sdk", provider: "openai", messages: [] }
    expect(planTranscriptCut([user("Q1", 1), reply("A1", 2, aiSdk), user("Q2", 3)], 1)).toEqual({
      ok: true,
      entries: [user("Q1", 1), reply("A1", 2, aiSdk)],
    })
    expect(planTranscriptCut([user("Q1", 1), reply("A1", 2, native())], 0)).toEqual({
      ok: true,
      entries: [],
    })
  })
})

describe("cutTranscript", () => {
  const path = `${HOME}/sessions/s.jsonl`
  const lines = (entries: TranscriptEntry[]) =>
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n"

  it("rewrites the transcript to the kept, marked entries", () => {
    const { fsx } = memFs({
      [path]: lines([
        user("Q1", 1),
        reply("A1", 2, native("entry-1")),
        user("Q2", 3),
        reply("A2", 4, native("entry-2")),
      ]),
    })
    expect(cutTranscript(HOME, "s", 1, fsx).ok).toBe(true)
    const stored = readTranscript(HOME, "s", fsx, "stored")
    expect(stored.map((entry) => entry.content)).toEqual(["Q1", "A1"])
    expect(stored[1]!.meta?.runtimeHistory).toMatchObject({ resumeAt: "entry-1" })
  })

  it("writes nothing when the cut is refused", () => {
    const before = lines([user("Q1", 1), reply("A1", 2, native()), user("Q2", 3)])
    const { fsx, files } = memFs({ [path]: before })
    expect(cutTranscript(HOME, "s", 1, fsx)).toEqual({
      ok: false,
      reason: "native-entry-missing",
    })
    expect(files.get(path)).toBe(before)
  })
})
