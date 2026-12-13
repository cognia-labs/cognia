/** @jest-environment jsdom */

import type { StoredMessage } from "@cognia/agent-config-types"

import {
  RESULT_PREVIEW_MAX_CHARS,
  RESULT_TITLE_MAX_CHARS,
  countChatResults,
  deleteChatResultsForMessages,
  deleteChatResultsForSession,
  getChatResultIndexState,
  projectMessageResults,
  putChatResultRows,
  reconcileSessionResults,
  searchChatResultPage,
  setChatResultIndexState,
  type ChatResultIndexRow,
} from "./chat-result-index"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"

jest.setTimeout(30_000)

function message(over: Partial<StoredMessage> = {}): StoredMessage {
  return {
    id: "m1",
    sessionId: "s1",
    projectId: "p",
    role: "assistant",
    createdAt: 1_000,
    parts: [],
    ...over,
  } as StoredMessage
}

/** The newest rows, through the one reader. */
async function loadNewestChatResults(limit: number): Promise<ChatResultIndexRow[]> {
  return (await searchChatResultPage({ limit })).rows
}

async function searchChatResults(needle: string, limit: number): Promise<ChatResultIndexRow[]> {
  return (await searchChatResultPage({ needle, limit })).rows
}

const tool = (name: string, input: unknown, output: unknown) => ({
  type: `tool-${name}`,
  state: "output-available",
  input,
  output,
})

describe("projectMessageResults", () => {
  it("indexes a tool output", () => {
    const rows = projectMessageResults(
      message({ parts: [tool("Read", { file_path: "/tmp/a.txt" }, "body")] as never })
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      kind: "tool",
      toolName: "Read",
      title: "/tmp/a.txt",
      preview: "body",
      bytes: 4,
    })
  })

  // The size is the whole output in UTF-8 bytes, not the length of what a
  // reference keeps: "第一句 🪶" used to read as 6 B, a 13,000-character
  // output as the 8,025 characters it kept.
  it("sizes a result by its whole output in UTF-8 bytes", () => {
    const [wide] = projectMessageResults(
      message({ parts: [tool("Read", { file_path: "/a" }, "第一句 🪶")] as never })
    )
    expect(wide!.bytes).toBe(14)
    const [long] = projectMessageResults(
      message({ parts: [tool("Read", { file_path: "/b" }, "a".repeat(13_000))] as never })
    )
    expect(long!.bytes).toBe(13_000)
  })

  // A session holds dozens of `Read` results and one `Read /etc/hosts`; the
  // tool name alone cannot tell them apart.
  it("names a result by what it was ABOUT, not by the tool", () => {
    expect(
      projectMessageResults(
        message({ parts: [tool("Bash", { command: "ls -la" }, "a")] as never })
      )[0].title
    ).toBe("ls -la")
  })

  it("falls back to the tool name when the input has nothing name-like", () => {
    expect(
      projectMessageResults(message({ parts: [tool("Weird", { flag: true }, "a")] as never }))[0]
        .title
    ).toBe("Weird")
  })

  // A result you cannot read is not a result you can reuse.
  it("skips a tool call that has not returned", () => {
    expect(
      projectMessageResults(
        message({ parts: [{ type: "tool-Read", state: "input-available" }] as never })
      )
    ).toEqual([])
  })

  // Both parts are POINTERS — an `artifactId` plus a title snapshot — whose
  // bodies live in their own stores, where `@artifact:` reads them live.
  // Indexing them would put one document behind two doors with two bodies.
  it("does not index an artifact or a canvas pointer", () => {
    expect(
      projectMessageResults(
        message({
          parts: [
            { type: "artifact", artifactId: "a1", title: "parser.ts", kind: "code" },
            { type: "canvas", canvasId: "c1", title: "Notes" },
          ] as never,
        })
      )
    ).toEqual([])
  })

  // Indexed by position, so re-projecting one message overwrites its own rows
  // rather than accumulating them.
  it("keys a row by message and part index", () => {
    const rows = projectMessageResults(
      message({
        parts: [{ type: "text", text: "hi" }, tool("Read", { path: "/a" }, "b")] as never,
      })
    )
    expect(rows[0].resultId).toBe("m1:1")
  })

  it("clamps the preview and still records the true size", () => {
    const rows = projectMessageResults(
      message({ parts: [tool("Read", { path: "/a" }, "x".repeat(5_000))] as never })
    )
    expect(rows[0].preview.length).toBeLessThanOrEqual(RESULT_PREVIEW_MAX_CHARS + 1)
    expect(rows[0].bytes).toBe(5_000)
  })

  // F06: a title lifted from a long prompt or heredoc must not be stored whole
  // twice and shipped whole with every candidate list.
  it("clamps a title lifted from a long input", () => {
    const rows = projectMessageResults(
      message({ parts: [tool("Task", { prompt: "word ".repeat(10_000) }, "done")] as never })
    )
    expect(rows[0].title.length).toBeLessThanOrEqual(RESULT_TITLE_MAX_CHARS + 1)
    expect(rows[0].searchText.length).toBeLessThan(1_000)
  })

  it("builds a lowercased haystack over name, title and preview", () => {
    const rows = projectMessageResults(
      message({ parts: [tool("Grep", { pattern: "TODO" }, "MATCHED")] as never })
    )
    expect(rows[0].searchText).toBe("grep todo matched")
  })

  it("leaves projectId empty rather than undefined for a pre-isolation row", () => {
    const rows = projectMessageResults(
      message({ projectId: undefined, parts: [tool("Read", { path: "/a" }, "b")] as never })
    )
    expect(rows[0].projectId).toBe("")
  })

  it("is empty for parts that are not an array", () => {
    expect(projectMessageResults(message({ parts: undefined as never }))).toEqual([])
  })
})

describe("the result index table", () => {
  const dbFixture = createDbTestFixture()
  beforeAll(dbFixture.initialize)
  beforeEach(async () => {
    await dbFixture.restore()
    await getDb().chatResultIndex.clear()
  })
  afterAll(dbFixture.dispose)

  const row = (over: Record<string, unknown> = {}) => ({
    resultId: "m1:0",
    messageId: "m1",
    sessionId: "s1",
    projectId: "p",
    createdAt: 1_000,
    kind: "tool" as const,
    toolName: "Read",
    title: "/tmp/a.txt",
    preview: "body",
    bytes: 4,
    searchText: "read /tmp/a.txt body",
    ...over,
  })

  it("upserts by result id rather than duplicating", async () => {
    await putChatResultRows([row()])
    await putChatResultRows([row({ preview: "changed" })])
    expect(await countChatResults()).toBe(1)
    expect((await loadNewestChatResults(1))[0].preview).toBe("changed")
  })

  it("lists newest first", async () => {
    await putChatResultRows([
      row({ resultId: "a", createdAt: 1 }),
      row({ resultId: "b", createdAt: 3 }),
      row({ resultId: "c", createdAt: 2 }),
    ])
    expect((await loadNewestChatResults(3)).map((r) => r.resultId)).toEqual(["b", "c", "a"])
  })

  it("returns nothing for a non-positive limit", async () => {
    await putChatResultRows([row()])
    expect(await loadNewestChatResults(0)).toEqual([])
  })

  it("matches the haystack case-insensitively, newest first", async () => {
    await putChatResultRows([
      row({ resultId: "a", createdAt: 1, searchText: "read /tmp/a.txt body" }),
      row({ resultId: "b", createdAt: 2, searchText: "grep todo matched" }),
      row({ resultId: "c", createdAt: 3, searchText: "read /tmp/c.txt body" }),
    ])
    expect((await searchChatResults("READ", 10)).map((r) => r.resultId)).toEqual(["c", "a"])
  })

  it("falls back to the newest list for an empty needle", async () => {
    await putChatResultRows([row({ resultId: "a", createdAt: 1 })])
    expect(await searchChatResults("", 5)).toHaveLength(1)
  })

  it("stops at the limit instead of reading the rest of history", async () => {
    await putChatResultRows(
      Array.from({ length: 50 }, (_, i) => row({ resultId: `r${i}`, createdAt: i }))
    )
    const page = await searchChatResultPage({ needle: "read", limit: 5 })
    expect(page.rows).toHaveLength(5)
    expect(page.next).toEqual({ createdAt: 45, resultId: "r45" })
    expect(page.shortfall).toBeUndefined()
  })

  // A04/A05: newer rows the caller drops must not fill the read and hide the
  // one it wanted.
  it("decides what the caller accepts inside the walk, past rows it drops", async () => {
    await putChatResultRows([
      row({ resultId: "mine", createdAt: 1, projectId: "p" }),
      ...Array.from({ length: 600 }, (_, i) =>
        row({ resultId: `other${i}`, createdAt: 10 + i, projectId: "q" })
      ),
    ])
    const accept = jest.fn((rows: readonly ChatResultIndexRow[]) =>
      rows.filter((r) => r.projectId === "p")
    )
    const page = await searchChatResultPage({ needle: "read", limit: 5, accept })
    expect(page.rows.map((r) => r.resultId)).toEqual(["mine"])
    expect(page.next).toBeUndefined()
    // Page by page, not row by row.
    expect(accept.mock.calls.length).toBeLessThan(10)
  })

  it("pages on from its cursor without skipping or repeating a row", async () => {
    // Several results of one message share its timestamp.
    await putChatResultRows(
      Array.from({ length: 23 }, (_, i) =>
        row({ resultId: `m${Math.floor(i / 4)}:${i % 4}`, createdAt: Math.floor(i / 4) })
      )
    )
    const seen: string[] = []
    let before: Awaited<ReturnType<typeof searchChatResultPage>>["next"]
    for (let guard = 0; guard < 10; guard++) {
      const page = await searchChatResultPage({ needle: "read", limit: 5, before })
      seen.push(...page.rows.map((r) => r.resultId))
      if (!page.next) break
      before = page.next
    }
    expect(seen).toHaveLength(23)
    expect(new Set(seen).size).toBe(23)
  })

  // A caller paging by timestamp: one message's results share its instant.
  it("ends a full page on an instant boundary when asked to", async () => {
    await putChatResultRows([
      ...Array.from({ length: 5 }, (_, i) => row({ resultId: `m3:${i}`, createdAt: 3 })),
      ...Array.from({ length: 3 }, (_, i) => row({ resultId: `m2:${i}`, createdAt: 2 })),
      row({ resultId: "m1:0", createdAt: 1 }),
    ])
    const first = await searchChatResultPage({ limit: 2, wholeInstants: true })
    expect(first.rows.map((r) => r.resultId)).toEqual(["m3:4", "m3:3", "m3:2", "m3:1", "m3:0"])
    expect(first.next).toEqual({ createdAt: 3, resultId: "" })
    const second = await searchChatResultPage({ limit: 2, wholeInstants: true, before: first.next })
    expect(second.rows.map((r) => r.createdAt)).toEqual([2, 2, 2])
    const third = await searchChatResultPage({ limit: 2, wholeInstants: true, before: second.next })
    expect(third.rows.map((r) => r.resultId)).toEqual(["m1:0"])
    expect(third.next).toBeUndefined()
  })

  it("starts strictly before an instant and stops at the floor", async () => {
    await putChatResultRows(
      Array.from({ length: 10 }, (_, i) => row({ resultId: `r${i}`, createdAt: i }))
    )
    const page = await searchChatResultPage({
      limit: 10,
      before: { createdAt: 7, resultId: "" },
      after: 3,
    })
    expect(page.rows.map((r) => r.createdAt)).toEqual([6, 5, 4, 3])
    expect(page.next).toBeUndefined()
    expect(page.shortfall).toBeUndefined()
  })

  // G01: a `^` list narrowed to one conversation reads that conversation's
  // range, so an old conversation in a busy account is not past the budget.
  it("reads one conversation's results, newest first, past a busier one", async () => {
    await putChatResultRows([
      row({ resultId: "a:0", sessionId: "a", createdAt: 1 }),
      ...Array.from({ length: 300 }, (_, i) =>
        row({ resultId: `b${i}`, sessionId: "b", createdAt: 10 + i })
      ),
      row({ resultId: "a:1", sessionId: "a", createdAt: 2 }),
    ])
    await setChatResultIndexState({ complete: true })
    const page = await searchChatResultPage({ limit: 5, sessionId: "a", scanLimit: 10 })
    expect(page.rows.map((r) => r.resultId)).toEqual(["a:1", "a:0"])
    expect(page.shortfall).toBeUndefined()
  })

  it("pages one conversation's results without skipping or repeating a row", async () => {
    await putChatResultRows([
      // Several results of one message share its instant.
      ...Array.from({ length: 23 }, (_, i) =>
        row({
          resultId: `m${Math.floor(i / 4)}:${i % 4}`,
          sessionId: "a",
          createdAt: Math.floor(i / 4),
        })
      ),
      ...Array.from({ length: 9 }, (_, i) =>
        row({ resultId: `x${i}`, sessionId: "b", createdAt: Math.floor(i / 4) })
      ),
    ])
    const seen: string[] = []
    let before: Awaited<ReturnType<typeof searchChatResultPage>>["next"]
    for (let guard = 0; guard < 10; guard++) {
      const page = await searchChatResultPage({ limit: 5, sessionId: "a", before })
      seen.push(...page.rows.map((r) => r.resultId))
      if (!page.next) break
      before = page.next
    }
    expect(seen).toHaveLength(23)
    expect(new Set(seen).size).toBe(23)
    expect(seen.every((id) => id.startsWith("m"))).toBe(true)
  })

  it("keeps one conversation's results inside a period", async () => {
    await putChatResultRows(
      Array.from({ length: 6 }, (_, i) => row({ resultId: `r${i}`, sessionId: "a", createdAt: i }))
    )
    const page = await searchChatResultPage({
      limit: 10,
      sessionId: "a",
      after: 2,
      before: { createdAt: 5, resultId: "" },
    })
    expect(page.rows.map((r) => r.resultId)).toEqual(["r4", "r3", "r2"])
  })

  it("says when the scan budget, not the history, ran out", async () => {
    await putChatResultRows([
      row({ resultId: "old", createdAt: 0, searchText: "needle" }),
      ...Array.from({ length: 300 }, (_, i) =>
        row({ resultId: `r${i}`, createdAt: 1 + i, searchText: "hay" })
      ),
    ])
    const short = await searchChatResultPage({ needle: "needle", limit: 5, scanLimit: 250 })
    expect(short.rows).toEqual([])
    expect(short.shortfall).toBe("scan-budget")
    const rest = await searchChatResultPage({ needle: "needle", limit: 5, before: short.next })
    expect(rest.rows.map((r) => r.resultId)).toEqual(["old"])
  })

  it("says the index is still backfilling when the walk reached its oldest row", async () => {
    await putChatResultRows([row()])
    expect((await searchChatResultPage({ needle: "nothing", limit: 5 })).shortfall).toBe("indexing")
    await setChatResultIndexState({ complete: true })
    expect((await searchChatResultPage({ needle: "nothing", limit: 5 })).shortfall).toBeUndefined()
  })

  it("stops when its query is abandoned", async () => {
    await putChatResultRows([row()])
    const controller = new AbortController()
    controller.abort()
    await expect(searchChatResultPage({ limit: 5, signal: controller.signal })).rejects.toThrow()
  })

  // A stale result row is worse than a stale search projection: a stale hit
  // jumps nowhere, but a stale result is INLINED into a prompt.
  it("drops a message's rows by message id", async () => {
    await putChatResultRows([
      row({ resultId: "m1:0" }),
      row({ resultId: "m1:1" }),
      row({ resultId: "m2:0", messageId: "m2" }),
    ])
    await deleteChatResultsForMessages(["m1"])
    expect((await loadNewestChatResults(10)).map((r) => r.resultId)).toEqual(["m2:0"])
  })

  it("drops a session's rows", async () => {
    await putChatResultRows([row(), row({ resultId: "x", sessionId: "s2" })])
    await deleteChatResultsForSession("s1")
    expect((await loadNewestChatResults(10)).map((r) => r.sessionId)).toEqual(["s2"])
  })

  it("is a no-op for an empty delete", async () => {
    await putChatResultRows([row()])
    await deleteChatResultsForMessages([])
    expect(await countChatResults()).toBe(1)
  })

  // Edits and truncation REMOVE messages; an append-only index would keep
  // offering a result whose message no longer renders.
  it("reconciles a session against a fresh message list", async () => {
    await putChatResultRows([row({ resultId: "gone:0" }), row({ resultId: "m1:0" })])
    const { written, removed } = await reconcileSessionResults("s1", [
      message({ parts: [tool("Read", { path: "/new" }, "fresh")] as never }),
    ])
    expect(written.map((r) => r.resultId)).toEqual(["m1:0"])
    expect(removed).toEqual(["gone:0"])
    expect((await loadNewestChatResults(10)).map((r) => r.resultId)).toEqual(["m1:0"])
  })

  it("carries its own backfill watermark", async () => {
    expect(await getChatResultIndexState()).toMatchObject({
      complete: false,
      oldestProjectedAt: null,
    })
    await setChatResultIndexState({ oldestProjectedAt: 7, oldestProjectedId: "m", complete: true })
    expect(await getChatResultIndexState()).toMatchObject({
      oldestProjectedAt: 7,
      oldestProjectedId: "m",
      complete: true,
    })
  })
})
