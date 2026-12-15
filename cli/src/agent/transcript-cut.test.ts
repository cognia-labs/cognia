import { cutTranscript, forkTranscript, planTranscriptCut } from "./transcript-cut"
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

describe("forkTranscript", () => {
  const source = `${HOME}/sessions/s.jsonl`
  const target = `${HOME}/sessions/f.jsonl`
  const lines = (entries: TranscriptEntry[]) =>
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n"

  it("copies every turn and forks the native session after the last reply", () => {
    const before = lines([
      user("Q1", 1),
      reply("A1", 2, native("entry-1")),
      user("Q2", 3),
      reply("A2", 4, native("entry-2")),
    ])
    const { fsx, files } = memFs({ [source]: before })
    expect(forkTranscript(HOME, "s", "f", fsx)).toEqual({ ok: true, entries: 4 })
    const forked = readTranscript(HOME, "f", fsx, "stored")
    expect(forked.map((entry) => entry.content)).toEqual(["Q1", "A1", "Q2", "A2"])
    // The fork continues from a fork of the native session, never the source's own.
    expect(forked[3]!.meta?.runtimeHistory).toMatchObject({
      sdkSessionId: "sdk-a",
      resumeAt: "entry-2",
    })
    expect(files.get(source)).toBe(before)
  })

  it("branches off before an edited turn, leaving the source whole (G04)", () => {
    const before = lines([
      user("Q1", 1),
      reply("A1", 2, native("entry-1")),
      user("Q2", 3),
      reply("A2", 4, native("entry-2")),
    ])
    const { fsx, files } = memFs({ [source]: before })
    // Editing Q2 (the user turn at position 1) keeps only what came before it.
    expect(forkTranscript(HOME, "s", "f", fsx, 1)).toEqual({ ok: true, entries: 2 })
    const forked = readTranscript(HOME, "f", fsx, "stored")
    expect(forked.map((entry) => entry.content)).toEqual(["Q1", "A1"])
    // The fork resumes the native session after the reply before the edit.
    expect(forked[1]!.meta?.runtimeHistory).toMatchObject({ resumeAt: "entry-1" })
    expect(files.get(source)).toBe(before)
    // Editing the first message keeps nothing, and writes nothing.
    expect(forkTranscript(HOME, "s", "g", fsx, 0)).toEqual({ ok: false, reason: "empty" })
    expect(files.has(`${HOME}/sessions/g.jsonl`)).toBe(false)
  })

  it("keeps an AI SDK provider snapshot exactly as the source saved it", () => {
    const snapshot = { version: 1, runtime: "ai-sdk", messages: [{ role: "user", content: "Q1" }] }
    const { fsx } = memFs({ [source]: lines([user("Q1", 1), reply("A1", 2, snapshot)]) })
    expect(forkTranscript(HOME, "s", "f", fsx).ok).toBe(true)
    expect(readTranscript(HOME, "f", fsx, "stored")[1]!.meta?.runtimeHistory).toEqual(snapshot)
  })

  it("refuses a native reply that never said where it ended, writing nothing", () => {
    const { fsx, files } = memFs({ [source]: lines([user("Q1", 1), reply("A1", 2, native())]) })
    expect(forkTranscript(HOME, "s", "f", fsx)).toEqual({
      ok: false,
      reason: "native-entry-missing",
    })
    expect(files.has(target)).toBe(false)
  })

  it("refuses an empty source and an existing target", () => {
    expect(forkTranscript(HOME, "s", "f", memFs().fsx)).toEqual({ ok: false, reason: "empty" })
    const { fsx, files } = memFs({
      [source]: lines([user("Q1", 1)]),
      [target]: lines([user("other", 1)]),
    })
    expect(forkTranscript(HOME, "s", "f", fsx)).toEqual({ ok: false, reason: "exists" })
    expect(files.get(target)).toBe(lines([user("other", 1)]))
  })
})
