/** @jest-environment node */
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

import {
  appendTranscript,
  createTransientTranscriptFs,
  iterStoredTranscript,
  realTranscriptFs,
  sessionTranscriptPath,
} from "../../agent/transcript"
import { findInCells } from "../format/scrollback-search"
import { transcriptToCells } from "../format/transcript"
import { createCliTranslator } from "../i18n"
import { stringWidth } from "../markdown/width"
import {
  BODY_CACHE_CHARS,
  __resetSessionBodyIndexForTesting,
  __sessionBodyCacheCharsForTesting,
  bodyNeedleReady,
  fitSnippet,
  forgetSessionBody,
  formatHitWhen,
  searchSessionBodies,
} from "./session-body-index"

let home: string
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "tui-body-index-"))
})
afterEach(() => {
  jest.restoreAllMocks()
  __resetSessionBodyIndexForTesting()
  fs.rmSync(home, { recursive: true, force: true })
})

function say(
  sessionId: string,
  role: "user" | "assistant" | "system",
  content: string,
  ts: number
) {
  appendTranscript(home, sessionId, { role, content }, realTranscriptFs, ts)
}

/** A reply whose row kept its tool steps: one shell command and its output. */
function replyWithShell(
  sessionId: string,
  prompt: string,
  command: string,
  output: string,
  ts: number
) {
  appendTranscript(
    home,
    sessionId,
    {
      role: "assistant",
      content: "Here is what happened.",
      meta: {
        runtimeHistory: {
          version: 2,
          runtime: "ai-sdk",
          provider: "openai",
          base: "previous",
          addedMessages: [
            { role: "user", content: prompt },
            {
              role: "assistant",
              content: [
                { type: "tool-call", toolCallId: "c1", toolName: "Bash", input: { command } },
              ],
            },
            {
              role: "tool",
              content: [
                {
                  type: "tool-result",
                  toolCallId: "c1",
                  toolName: "Bash",
                  output: { type: "text", value: output },
                },
              ],
            },
            { role: "assistant", content: [{ type: "text", text: "Here is what happened." }] },
          ],
        },
      },
    },
    realTranscriptFs,
    ts
  )
}

/** What a resume shows: the replay with its markers, as the App builds it. */
const resumed = (sessionId: string) =>
  transcriptToCells(iterStoredTranscript(home, sessionId), {
    t: createCliTranslator("en", "cliUiReplay"),
    collapseTools: true,
  })

const transcriptReads = (read: jest.SpyInstance) =>
  read.mock.calls.filter(([file]) => String(file).endsWith(".jsonl")).length

describe("searchSessionBodies", () => {
  it("finds a session by a line it said, with a preview, a count and when it was said", async () => {
    say("db", "user", "the dev server will not start", 10)
    say("db", "assistant", "Run it again.\nError: connect ECONNREFUSED 127.0.0.1:5432", 20)
    say("db", "user", "still ECONNREFUSED here", 30)
    say("ui", "user", "make the button blue", 40)

    const results = await searchSessionBodies(home, "  econnrefused ", ["ui", "db"])

    expect(results).toMatchObject({ query: "econnrefused", scanned: 2, total: 2, done: true })
    expect(results.matches).toHaveLength(1)
    const [match] = results.matches
    expect(match).toMatchObject({ sessionId: "db", count: 2, at: 20 })
    // The original case, from the line the match is on, never the line before.
    expect(match.snippet).toBe("Error: connect ECONNREFUSED 127.0.0.1:5432")
    expect(match.snippet.slice(match.column, match.column + match.length)).toBe("ECONNREFUSED")
    expect(match).toMatchObject({ cutBefore: false, cutAfter: false })
  })

  it("counts and previews what Ctrl+F finds once the session is resumed, tool steps included", async () => {
    say("s", "user", "deploy fails", 1)
    replyWithShell(
      "s",
      "deploy fails",
      "kubectl rollout status",
      "Error: Timeout after 30s\nTIMEOUT again",
      2
    )
    say("s", "user", "why a timeout?", 3)
    say("s", "assistant", "A timeout means the probe gave up.", 4)
    say("s", "system", "timeout notice", 5)

    const [match] = (await searchSessionBodies(home, "timeout", ["s"])).matches
    const find = findInCells(resumed("s"), "timeout")

    expect(match.count).toBe(find.total)
    expect(match.count).toBe(5)
    // The find bar's first hit is the line this preview shows: the tool's output.
    expect(find.hitAt(0)!.excerpt).toContain(match.snippet)
    expect(match).toMatchObject({ snippet: "Error: Timeout after 30s", at: 2 })
  })

  it("finds an error only a tool step showed", async () => {
    say("disk", "user", "run the build", 1)
    replyWithShell(
      "disk",
      "run the build",
      "pnpm build",
      "write failed: ENOSPC: no space left on device",
      2
    )
    say("other", "user", "unrelated", 3)

    const results = await searchSessionBodies(home, "no space left", ["other", "disk"])

    expect(results.matches).toEqual([
      expect.objectContaining({
        sessionId: "disk",
        count: 1,
        at: 2,
        snippet: "write failed: ENOSPC: no space left on device",
      }),
    ])
  })

  it("never matches the replay's own markers", async () => {
    // A reply saved without its steps: the resumed view says so.
    say("plain", "user", "hello", 1)
    say("plain", "assistant", "hi there", 2)
    expect(findInCells(resumed("plain"), "tool steps").total).toBeGreaterThan(0)

    expect((await searchSessionBodies(home, "tool steps", ["plain"])).matches).toEqual([])
  })

  it("searches only the sessions it is given, in their order", async () => {
    for (const id of ["a", "b", "archived"]) say(id, "user", `shared phrase in ${id}`, 1)

    const results = await searchSessionBodies(home, "shared phrase", ["b", "a"])

    expect(results.matches.map((match) => match.sessionId)).toEqual(["b", "a"])
  })

  it("finds nothing for a session that was never saved", async () => {
    say("saved", "user", "a secret plan", 1)

    const results = await searchSessionBodies(home, "secret", ["incognito", "saved"])

    expect(results.matches.map((match) => match.sessionId)).toEqual(["saved"])
    expect(results.scanned).toBe(2)
  })

  it("searches nothing for a query too short to mean anything", async () => {
    say("a", "user", "x marks the spot", 1)
    const read = jest.spyOn(realTranscriptFs, "read")

    expect(bodyNeedleReady("x")).toBe(false)
    expect(bodyNeedleReady("报错")).toBe(true)
    expect(await searchSessionBodies(home, " x ", ["a"])).toEqual({
      query: "x",
      matches: [],
      scanned: 0,
      total: 0,
      done: true,
    })
    expect(read).not.toHaveBeenCalled()
  })

  it("reads an unchanged transcript once, and again after it changes", async () => {
    say("a", "user", "alpha bravo", 1)
    say("b", "user", "alpha charlie", 2)
    const read = jest.spyOn(realTranscriptFs, "read")

    await searchSessionBodies(home, "alpha", ["a", "b"])
    expect(transcriptReads(read)).toBe(2)

    // A different query over the same transcripts reads nothing.
    const again = await searchSessionBodies(home, "charlie", ["a", "b"])
    expect(again.matches.map((match) => match.sessionId)).toEqual(["b"])
    expect(transcriptReads(read)).toBe(2)

    say("a", "assistant", "charlie too", 3)
    const changed = await searchSessionBodies(home, "charlie", ["a", "b"])
    expect(changed.matches.map((match) => match.sessionId)).toEqual(["a", "b"])
    expect(transcriptReads(read)).toBe(3)
  })

  it("skips a session that lacks a shorter query without reading it", async () => {
    for (let i = 0; i < 5; i++) say(`s${i}`, "user", `ordinary talk ${i}`, i)
    const ids = ["s0", "s1", "s2", "s3", "s4"]
    const read = jest.spyOn(realTranscriptFs, "read")

    expect((await searchSessionBodies(home, "zebr", ids)).matches).toEqual([])
    expect(transcriptReads(read)).toBe(5)
    // Typing one more character cannot bring a match back.
    expect((await searchSessionBodies(home, "zebra", ids)).matches).toEqual([])
    expect(transcriptReads(read)).toBe(5)
  })

  it("reads what a file holds however it was escaped", async () => {
    say("quoted", "user", 'it said "access denied" twice\tthen stopped', 1)
    fs.appendFileSync(
      sessionTranscriptPath(home, "ascii"),
      '{"ts":5,"role":"assistant","content":"\\u6784\\u5efa\\u62a5\\u9519: exit 1"}\n'
    )

    const quoted = await searchSessionBodies(home, '"access denied"', ["quoted", "ascii"])
    expect(quoted.matches.map((match) => match.sessionId)).toEqual(["quoted"])

    const chinese = await searchSessionBodies(home, "构建报错", ["quoted", "ascii"])
    expect(chinese.matches).toEqual([
      expect.objectContaining({ sessionId: "ascii", snippet: "构建报错: exit 1", at: 5 }),
    ])
  })

  it("cuts a long line around the match and says so", async () => {
    const line = "x".repeat(500) + " FATAL: disk full " + "y".repeat(500)
    say("long", "assistant", line, 1)

    const [match] = (await searchSessionBodies(home, "fatal", ["long"])).matches

    expect(match).toMatchObject({ cutBefore: true, cutAfter: true })
    expect(match.snippet.length).toBeLessThan(300)
    expect(match.snippet.slice(match.column, match.column + match.length)).toBe("FATAL")
  })

  it("strips terminal control sequences from the preview", async () => {
    say("ansi", "assistant", "\u001b[31mBuild failed\u001b[0m at step 3", 1)

    const [match] = (await searchSessionBodies(home, "build failed", ["ansi"])).matches

    expect(match.snippet).toBe("Build failed at step 3")
    expect(match.column).toBe(0)
  })

  it("keeps the text it holds under the cap, dropping the least recently searched", async () => {
    // Mixed case, so each session costs its text plus its lowercased copy.
    const big = (word: string) => `${word} `.repeat(Math.ceil(BODY_CACHE_CHARS / 3 / 6))
    say("first", "user", big("Alpha"), 1)
    say("second", "user", big("Bravo"), 2)

    await searchSessionBodies(home, "alpha", ["first"])
    const one = __sessionBodyCacheCharsForTesting(home)
    expect(one).toBeGreaterThan(BODY_CACHE_CHARS / 2)

    await searchSessionBodies(home, "bravo", ["second"])
    const held = __sessionBodyCacheCharsForTesting(home)
    expect(held).toBeLessThanOrEqual(BODY_CACHE_CHARS)
    expect(held).toBeGreaterThan(BODY_CACHE_CHARS / 2)

    // The first session was let go, so searching it reads it again.
    const read = jest.spyOn(fs, "openSync")
    await searchSessionBodies(home, "alpha", ["first"])
    expect(transcriptReads(read)).toBe(1)
  })

  it("forgets a deleted session", async () => {
    say("gone", "user", "remember this line", 1)
    await searchSessionBodies(home, "remember", ["gone"])
    expect(__sessionBodyCacheCharsForTesting(home)).toBeGreaterThan(0)

    forgetSessionBody(home, "gone")

    expect(__sessionBodyCacheCharsForTesting(home)).toBe(0)
  })

  it.each([true, false])(
    "drops earlier hits and unfinished reads during deletion (local: %s)",
    async (local) => {
      const ids = ["already-matched", "being-read"]
      for (const id of ids) say(id, "user", "private message", 1)
      const read = jest.spyOn(realTranscriptFs, "read")
      jest.spyOn(performance, "now").mockImplementation(() => (read.mock.calls.length >= 2 ? 9 : 0))
      const search = searchSessionBodies(home, "private", ids)
      expect(read).toHaveBeenCalledTimes(2)
      for (const id of ids) {
        fs.unlinkSync(sessionTranscriptPath(home, id))
        if (local) forgetSessionBody(home, id)
      }
      expect((await search).matches).toEqual([])
      expect(__sessionBodyCacheCharsForTesting(home)).toBe(0)
      say(ids[0], "user", "replacement", 2)
      expect((await searchSessionBodies(home, "replacement", ids)).matches).toHaveLength(1)
    }
  )

  it("reads an injected transcript store through, holding nothing", async () => {
    const transcriptFs = createTransientTranscriptFs()
    appendTranscript(home, "mem", { role: "user", content: "in memory only" }, transcriptFs, 1)

    const results = await searchSessionBodies(home, "memory", ["mem"], { transcriptFs })

    expect(results.matches.map((match) => match.sessionId)).toEqual(["mem"])
    expect(__sessionBodyCacheCharsForTesting(home)).toBe(0)
  })

  it("hands the event loop back between slices and reports what it found so far", async () => {
    for (let i = 0; i < 6; i++) say(`s${i}`, "user", `hit number ${i}`, i)
    // Every session "takes" longer than a slice and than a progress interval.
    let clock = 0
    jest.spyOn(performance, "now").mockImplementation(() => (clock += 60))
    const progress: number[] = []
    let done = false
    const search = searchSessionBodies(home, "hit number", ["s0", "s1", "s2", "s3", "s4", "s5"], {
      onProgress: (partial) => {
        expect(partial.done).toBe(false)
        expect(partial.matches).toHaveLength(partial.scanned)
        progress.push(partial.scanned)
      },
    }).then((results) => {
      done = true
      return results
    })
    let doneWhenOtherWorkRan: boolean | undefined
    setImmediate(() => {
      doneWhenOtherWorkRan = done
    })

    const results = await search

    expect(results.matches).toHaveLength(6)
    expect(doneWhenOtherWorkRan).toBe(false)
    expect(progress.length).toBeGreaterThan(0)
    expect(progress[progress.length - 1]).toBeLessThan(6)
  })

  it("stops when aborted", async () => {
    say("a", "user", "some words", 1)
    const controller = new AbortController()
    controller.abort()

    await expect(
      searchSessionBodies(home, "words", ["a"], { signal: controller.signal })
    ).rejects.toThrow()
  })
})

describe("fitSnippet", () => {
  const match = {
    snippet: "the request failed with ECONNREFUSED on the second retry of the job",
    column: 24,
    cutBefore: false,
    cutAfter: false,
  }

  it("keeps the match in view with at most a third of the width before it", () => {
    const shown = fitSnippet(match, 30)
    expect(stringWidth(shown)).toBeLessThanOrEqual(30)
    expect(shown.startsWith("…")).toBe(true)
    expect(shown).toContain("ECONNREFUSED")
    expect(shown.indexOf("ECONN")).toBeLessThanOrEqual(11)
  })

  it("shows the whole snippet when it fits, marking a line that goes on", () => {
    expect(fitSnippet(match, 200)).toBe(match.snippet)
    expect(fitSnippet({ ...match, cutBefore: true, cutAfter: true }, 200)).toBe(
      "…" + match.snippet + "…"
    )
  })

  it("measures wide characters by their columns", () => {
    const wide = {
      snippet: "构建失败：找不到模块 react",
      column: 5,
      cutBefore: false,
      cutAfter: false,
    }
    const shown = fitSnippet(wide, 12)
    expect(stringWidth(shown)).toBeLessThanOrEqual(12)
    expect(shown).toContain("找")
  })

  it("draws nothing without room", () => {
    expect(fitSnippet(match, 0)).toBe("")
  })
})

describe("formatHitWhen", () => {
  const now = new Date(2026, 11, 15, 18, 0).getTime()

  it("gives the time for today, the day for this year and the date before that", () => {
    expect(formatHitWhen(new Date(2026, 11, 15, 9, 5).getTime(), "en", now)).toMatch(/09:05/)
    expect(formatHitWhen(new Date(2026, 2, 3, 9, 5).getTime(), "en", now)).toBe("Mar 3")
    expect(formatHitWhen(new Date(2025, 2, 3).getTime(), "en", now)).toBe("Mar 3, 2025")
    expect(formatHitWhen(new Date(2026, 2, 3).getTime(), "zh-CN", now)).toBe("3月3日")
  })
})
