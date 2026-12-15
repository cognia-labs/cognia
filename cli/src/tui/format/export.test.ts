import {
  exportExtension,
  formatCellsAsMarkdown,
  lastCheckpointRows,
  markdownFence,
  normalizeExportFormat,
  transcriptExportChunks,
  wrapMarkdownFence,
  type ExportFormat,
} from "./export"
import { TranscriptSnapshots, type TranscriptEntry } from "../../agent/transcript"
import type { Cell } from "../state/types"
import { getCommand } from "../commands/registry"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"
import { createInitialState } from "../state/initial"

const entries: TranscriptEntry[] = [
  { ts: 1, role: "user", content: "  hello  " },
  { ts: 2, role: "assistant", content: "hi there" },
]

it("localizes the live transcript pager while preserving stable English export headings", () => {
  const config = { ...DEFAULT_RESOLVED_CONFIG, cwd: "/work", locale: "zh-CN" as const }
  const cells: Cell[] = [
    {
      id: "tasks",
      kind: "todo",
      todos: [
        { content: "Build", activeForm: "Building", status: "in_progress" },
        { content: "Ship", status: "skipped" },
      ],
    },
  ]
  const effect = getCommand("transcript")?.handler?.({
    config,
    state: { ...createInitialState(config, "tasks"), cells },
    args: "",
    version: "test",
  })
  expect(effect).toMatchObject({
    kind: "openOverlay",
    overlay: { body: expect.stringContaining("任务列表") },
  })
  expect(effect).toMatchObject({
    kind: "openOverlay",
    overlay: { body: expect.stringContaining("▣ Building\n⊘ Ship") },
  })
  expect(formatCellsAsMarkdown(cells)).toContain("### Todos\n\nBuilding\nShip")
})

describe("normalizeExportFormat", () => {
  it.each([
    ["json", "json"],
    ["jsonl", "jsonl"],
    ["md", "markdown"],
    ["markdown", "markdown"],
    ["", "markdown"],
    ["MARKDOWN", "markdown"],
    ["bogus", "markdown"],
    [undefined, "markdown"],
  ] as const)("maps %p → %p", (raw, expected) => {
    expect(normalizeExportFormat(raw)).toBe(expected)
  })
})

describe("exportExtension", () => {
  it("maps markdown to md and leaves the rest", () => {
    expect(exportExtension("markdown")).toBe("md")
    expect(exportExtension("json")).toBe("json")
    expect(exportExtension("jsonl")).toBe("jsonl")
  })
})

describe("transcriptExportChunks", () => {
  const render = (rows: Iterable<TranscriptEntry>, format: ExportFormat) =>
    Array.from(transcriptExportChunks(rows, format)).join("")

  it("renders jsonl as one record per line with a trailing newline", () => {
    const out = render(entries, "jsonl")
    expect(out).toBe(`${JSON.stringify(entries[0])}\n${JSON.stringify(entries[1])}\n`)
  })

  it("renders empty jsonl as the empty string", () => {
    expect(render([], "jsonl")).toBe("")
  })

  it("renders json as exactly the pretty array, nested and multi-line values included", () => {
    expect(render(entries, "json")).toBe(JSON.stringify(entries, null, 2) + "\n")
    expect(render([], "json")).toBe(JSON.stringify([], null, 2) + "\n")
    const nested: TranscriptEntry[] = [
      { ts: 1, role: "user", content: "line one\nline two", parts: [] },
      {
        ts: 2,
        role: "assistant",
        content: '{ "quoted": [1, 2] }',
        meta: {
          runtimeHistory: { version: 1, messages: [{ role: "user", content: "a\n  b" }] },
          empty: {},
          list: [],
        },
      },
    ]
    expect(render(nested, "json")).toBe(JSON.stringify(nested, null, 2) + "\n")
  })

  it("renders markdown with role headings and trimmed content", () => {
    const md = render(entries, "markdown")
    expect(md).toBe("# Conversation export\n\n## User\n\nhello\n\n## Assistant\n\nhi there\n")
    expect(render([], "markdown")).toBe("# Conversation export\n")
  })

  it.each(["jsonl", "json", "markdown"] as const)(
    "pulls one row per %s chunk instead of materializing the transcript",
    (format) => {
      let pulled = 0
      function* rows(): Generator<TranscriptEntry> {
        for (const entry of entries) {
          pulled += 1
          yield entry
        }
      }
      const chunks = transcriptExportChunks(rows(), format)
      if (format === "markdown") chunks.next() // the document heading needs no row
      chunks.next()
      expect(pulled).toBe(1)
      chunks.next()
      expect(pulled).toBe(2)
    }
  )
})

describe("lastCheckpointRows", () => {
  const history = (messages: unknown[], provider = "local") => ({
    runtimeHistory: { version: 1, runtime: "ai-sdk", provider, messages },
  })

  /** A session as the CLI writes it (provider deltas) and as the expanded view
   * decodes it (a full checkpoint on every assistant row — the old export). */
  function session(turns: number) {
    const encoder = new TranscriptSnapshots()
    const messages: unknown[] = []
    const stored: TranscriptEntry[] = []
    for (let i = 0; i < turns; i++) {
      const content = `turn ${i} ${"x".repeat(40)}`
      messages.push({ role: "user", content }, { role: "assistant", content })
      stored.push({ ts: i, role: "user", content })
      stored.push(
        encoder.encode({
          ts: i,
          role: "assistant",
          content,
          meta: { model: "m", ...history(messages.slice()) },
        })
      )
    }
    const decoder = new TranscriptSnapshots()
    return { stored, expanded: stored.map((row) => decoder.read(row)) }
  }

  const rows = (stored: TranscriptEntry[]) => Array.from(lastCheckpointRows(() => stored))
  const jsonl = (records: Iterable<TranscriptEntry>) =>
    Array.from(transcriptExportChunks(records, "jsonl")).join("")
  const snapshotRows = (records: TranscriptEntry[]) =>
    records.filter((row) =>
      Array.isArray((row.meta?.runtimeHistory as { messages?: unknown } | undefined)?.messages)
    )

  it("expands only the last checkpoint, exactly as the expanded view holds it", () => {
    const { stored, expanded } = session(12)
    const out = rows(stored)
    expect(out).toHaveLength(stored.length)
    expect(snapshotRows(out)).toEqual([expanded.at(-1)])
    expect(out.at(-1)).toEqual(expanded.at(-1))
    const last = out.at(-1)!.meta!.runtimeHistory as { messages: unknown[] }
    expect(last.messages).toHaveLength(24)
    // Earlier rows keep everything but the provider history.
    expect(out.slice(0, -1)).toEqual(
      expanded
        .slice(0, -1)
        .map((row) => (row.meta ? { ...row, meta: { model: row.meta.model } } : row))
    )
  })

  it("grows linearly with the conversation where the expanded view grows quadratically", () => {
    const sizes = [100, 200, 400].map((turns) => {
      const { stored, expanded } = session(turns)
      return { exported: jsonl(rows(stored)).length, expanded: jsonl(expanded).length }
    })
    expect(sizes[1]!.exported).toBeLessThan(2.2 * sizes[0]!.exported)
    expect(sizes[2]!.exported).toBeLessThan(2.2 * sizes[1]!.exported)
    // The bound is not loose: the old per-row checkpoints break it.
    expect(sizes[1]!.expanded).toBeGreaterThan(3 * sizes[0]!.expanded)
    expect(sizes[2]!.expanded).toBeGreaterThan(3 * sizes[1]!.expanded)
  })

  it("keeps the last complete checkpoint when a later row's chain is broken", () => {
    const { stored, expanded } = session(3)
    const broken: TranscriptEntry = {
      ts: 9,
      role: "assistant",
      content: "after a lost line",
      meta: {
        runtimeHistory: {
          version: 2,
          runtime: "ai-sdk",
          provider: "local",
          base: "not-the-chain",
          addedMessages: [{ role: "assistant", content: "orphan" }],
        },
      },
    }
    const out = rows([...stored, broken])
    expect(snapshotRows(out)).toEqual([expanded.at(-1)])
    expect(out.at(-2)).toEqual(expanded.at(-1))
    // A delta with no chain to apply to is not written; the row's text is.
    expect(out.at(-1)).toEqual({ ts: 9, role: "assistant", content: "after a lost line" })
  })

  it("writes one snapshot across a new chain (compaction) and keeps native SDK references", () => {
    const encoder = new TranscriptSnapshots()
    const native = {
      runtimeHistory: {
        version: 1,
        runtime: "claude-agent-sdk",
        provider: "anthropic",
        sdkSessionId: "sdk-1",
        sdkEntryId: "e-1",
      },
    }
    const stored = [
      encoder.encode({ ts: 1, role: "assistant", content: "a", meta: history(["u1", "a1"]) }),
      encoder.encode({
        ts: 2,
        role: "assistant",
        content: "b",
        meta: history(["u1", "a1", "u2", "b2"]),
      }),
      // Compaction rewrites the conversation, so the writer starts a fresh chain.
      encoder.encode({ ts: 3, role: "assistant", content: "c", meta: history(["summary", "c3"]) }),
      encoder.encode({ ts: 4, role: "assistant", content: "d", meta: native }),
      encoder.encode({
        ts: 5,
        role: "assistant",
        content: "e",
        meta: history(["summary", "c3", "u5", "e5"]),
      }),
      { ts: 6, role: "user" as const, content: "pending" },
    ]
    const out = rows(stored)
    expect(out).toEqual([
      { ts: 1, role: "assistant", content: "a" },
      { ts: 2, role: "assistant", content: "b" },
      { ts: 3, role: "assistant", content: "c" },
      { ts: 4, role: "assistant", content: "d", meta: native },
      {
        ts: 5,
        role: "assistant",
        content: "e",
        meta: history(["summary", "c3", "u5", "e5"]),
      },
      { ts: 6, role: "user", content: "pending" },
    ])
  })

  it("passes rows through untouched when no row carries a provider checkpoint", () => {
    const plain: TranscriptEntry[] = [
      { ts: 1, role: "user", content: "hi" },
      { ts: 2, role: "assistant", content: "hello", meta: { usage: { totalTokens: 3 } } },
    ]
    expect(rows(plain)).toEqual(plain)
    expect(rows([])).toEqual([])
  })

  it("scans the rows once, then pulls one stored row per record", () => {
    const { stored } = session(3)
    let reads = 0
    let pulled = 0
    const source = () => {
      reads += 1
      return (function* () {
        for (const row of stored) {
          pulled += 1
          yield row
        }
      })()
    }
    const out = lastCheckpointRows(source)
    out.next()
    expect(reads).toBe(2)
    expect(pulled).toBe(stored.length + 1)
    out.next()
    expect(pulled).toBe(stored.length + 2)
  })
})

describe("formatCellsAsMarkdown", () => {
  it("renders each cell kind under its own heading", () => {
    const cells: Cell[] = [
      { id: "1", kind: "user", text: "  do the thing  " },
      { id: "2", kind: "assistant", raw: "done" },
    ]
    expect(formatCellsAsMarkdown(cells)).toBe(
      "# Conversation\n\n## User\n\ndo the thing\n\n## Assistant\n\ndone\n"
    )
  })

  it("fences program output so a paste keeps its formatting", () => {
    const cells: Cell[] = [{ id: "1", kind: "bash", command: "ls", output: "a\nb", status: "done" }]
    expect(formatCellsAsMarkdown(cells)).toContain("### Shell\n\n```\nls\na\nb\n```")
  })

  it("covers tool, thinking, todo, plan and error cells", () => {
    const cells: Cell[] = [
      { id: "1", kind: "thinking", text: "hmm", collapsed: false },
      {
        id: "2",
        kind: "tool",
        callKey: "k",
        toolName: "Read",
        input: {},
        status: "done",
        result: "file body",
        collapsed: false,
      },
      { id: "3", kind: "todo", todos: [{ content: "step one", status: "pending" }] },
      { id: "4", kind: "plan", raw: "the plan" },
      { id: "5", kind: "error", message: "it broke" },
    ]
    const out = formatCellsAsMarkdown(cells)
    expect(out).toContain("### Thinking\n\nhmm")
    expect(out).toContain("### Tool")
    expect(out).toContain("file body")
    expect(out).toContain("### Todos\n\nstep one")
    expect(
      formatCellsAsMarkdown([
        {
          id: "tasks",
          kind: "todo",
          todos: [{ content: "Build", activeForm: "Building", status: "in_progress" }],
        },
      ])
    ).toContain("### Todos\n\nBuilding")
    expect(out).toContain("### Plan\n\nthe plan")
    expect(out).toContain("### Error\n\nit broke")
  })

  it("exports canonical commentary, content, and event cells", () => {
    const cells: Cell[] = [
      { id: "1", kind: "commentary", messageId: "m1", text: "checking", done: true },
      {
        id: "2",
        kind: "content-part",
        partId: "p1",
        part: { type: "custom", customType: "report", summary: "structured content" },
      },
      {
        id: "3",
        kind: "canonical-event",
        eventId: "e1",
        level: "warning",
        title: "Runtime warning",
        summary: "retrying",
      },
    ]

    const out = formatCellsAsMarkdown(cells)
    expect(out).toContain("### Commentary\n\nchecking")
    expect(out).toContain("### Content\n\nreport\nstructured content")
    expect(out).toContain("### Event\n\nRuntime warning: retrying")
  })

  it("drops notices — they are UI chatter, not conversation", () => {
    const cells: Cell[] = [
      { id: "1", kind: "notice", message: "Copied to the clipboard." },
      { id: "2", kind: "user", text: "hi" },
    ]
    const out = formatCellsAsMarkdown(cells)
    expect(out).not.toContain("Copied to the clipboard.")
    expect(out).toContain("## User\n\nhi")
  })

  it("skips a cell whose body is empty", () => {
    const cells: Cell[] = [
      { id: "1", kind: "user", text: "   " },
      { id: "2", kind: "assistant", raw: "kept" },
    ]
    expect(formatCellsAsMarkdown(cells)).toBe("# Conversation\n\n## Assistant\n\nkept\n")
  })

  it("returns an empty string when nothing is left to render", () => {
    expect(formatCellsAsMarkdown([])).toBe("")
    expect(formatCellsAsMarkdown([{ id: "1", kind: "notice", message: "x" }])).toBe("")
  })
})

describe("markdownFence / wrapMarkdownFence", () => {
  it("uses at least 3 backticks and outgrows any embedded backtick run", () => {
    expect(markdownFence("plain")).toBe("```")
    expect(markdownFence("```ts\nconst x = 1\n```")).toBe("````")
    expect(wrapMarkdownFence("const x = 1", "ts")).toBe("```ts\nconst x = 1\n```")
    expect(wrapMarkdownFence("```\nhi\n```", "md")).toBe("````md\n```\nhi\n```\n````")
  })
})
