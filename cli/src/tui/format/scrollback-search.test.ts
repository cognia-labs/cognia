/**
 * @jest-environment node
 */
import type {
  AssistantCell,
  BashCell,
  Cell,
  ErrorCell,
  NoticeCell,
  PlanCell,
  ThinkingCell,
  TodoCell,
  ToolCell,
  UserCell,
} from "../state/types"

import { cellToText, findInCells, searchCells, type SearchHit } from "./scrollback-search"

const user: UserCell = { id: "u1", kind: "user", text: "How do I deploy the worker?" }
const assistant: AssistantCell = {
  id: "a1",
  kind: "assistant",
  raw: "Run `pnpm deploy` then check the worker logs.\nIt may take a minute.",
}

describe("searchCells", () => {
  it("returns hits with the right cellId and an excerpt containing the query", () => {
    const hits = searchCells([user, assistant], "deploy")
    expect(hits).toEqual([
      { cellId: "u1", kind: "user", excerpt: user.text, lineIndex: 0 },
      {
        cellId: "a1",
        kind: "assistant",
        excerpt: "Run `pnpm deploy` then check the worker logs.",
        lineIndex: 0,
      },
    ])
    for (const hit of hits) {
      expect(hit.excerpt.toLowerCase()).toContain("deploy")
    }
  })

  it("matches case-insensitively", () => {
    const hits = searchCells([user], "DEPLOY")
    expect(hits).toHaveLength(1)
    expect(hits[0].cellId).toBe("u1")
  })

  it("returns hits in cell order, one per matching line", () => {
    const hits = searchCells([user, assistant], "worker")
    expect(hits.map((h) => [h.cellId, h.lineIndex])).toEqual([
      ["u1", 0],
      ["a1", 0],
    ])
  })

  it("counts preceding occurrences within one cell for rendered position lookup", () => {
    const hits = searchCells([{ ...assistant, raw: "Find FIND\n# Find\nFind" }, user], "find")
    expect(hits.map((hit) => hit.occurrence ?? 0)).toEqual([0, 2, 3])
  })

  it("returns [] when nothing matches", () => {
    expect(searchCells([user, assistant], "kubernetes")).toEqual([])
  })

  it("returns [] for an empty or whitespace-only query", () => {
    expect(searchCells([user], "")).toEqual([])
    expect(searchCells([user], "   ")).toEqual([])
  })

  it("trims long matching lines with ellipses around the hit", () => {
    const longLead = "x".repeat(80)
    const longTail = "y".repeat(200)
    const cell: AssistantCell = {
      id: "long",
      kind: "assistant",
      raw: `${longLead} NEEDLE ${longTail}`,
    }
    const hits = searchCells([cell], "needle")
    expect(hits).toHaveLength(1)
    const { excerpt } = hits[0]
    expect(excerpt.startsWith("…")).toBe(true)
    expect(excerpt.endsWith("…")).toBe(true)
    expect(excerpt.toLowerCase()).toContain("needle")
    expect(excerpt.length).toBeLessThan(cell.raw.length)
  })

  it("keeps a match at the line end un-suffixed when only the lead is trimmed", () => {
    const cell: AssistantCell = {
      id: "tail",
      kind: "assistant",
      raw: `${"q".repeat(200)} NEEDLE`,
    }
    const [hit] = searchCells([cell], "needle")
    expect(hit.excerpt.startsWith("…")).toBe(true)
    expect(hit.excerpt.endsWith("…")).toBe(false)
  })

  it("keeps a match at the line start un-prefixed when only the tail is trimmed", () => {
    const cell: AssistantCell = {
      id: "head",
      kind: "assistant",
      raw: `NEEDLE ${"z".repeat(200)}`,
    }
    const [hit] = searchCells([cell], "needle")
    expect(hit.excerpt.startsWith("…")).toBe(false)
    expect(hit.excerpt.endsWith("…")).toBe(true)
  })
})

describe("cellToText", () => {
  it("extracts user/assistant/thinking text", () => {
    expect(cellToText(user)).toBe(user.text)
    expect(cellToText(assistant)).toBe(assistant.raw)
    const thinking: ThinkingCell = {
      id: "t1",
      kind: "thinking",
      text: "weighing options",
      collapsed: true,
    }
    expect(cellToText(thinking)).toBe("weighing options")
  })

  it("renders a tool cell as header + result body", () => {
    const tool: ToolCell = {
      id: "tool1",
      kind: "tool",
      callKey: "bash:ls",
      toolName: "bash",
      input: { command: "ls -la" },
      status: "done",
      result: "file-a\nfile-b",
      collapsed: true,
    }
    const text = cellToText(tool)
    expect(text).toContain("ls -la")
    expect(text).toContain("file-a")
    // The result is searchable through searchCells too.
    expect(searchCells([tool], "file-b")).toHaveLength(1)
  })

  it("renders an mcp tool cell with a collapsed display name and no result", () => {
    const tool: ToolCell = {
      id: "tool2",
      kind: "tool",
      callKey: "mcp",
      toolName: "mcp__github__create_issue",
      input: {},
      status: "running",
      collapsed: false,
    }
    expect(cellToText(tool)).toBe("github:create_issue")
  })

  it("handles a tool result that is not a plain string", () => {
    const tool: ToolCell = {
      id: "tool3",
      kind: "tool",
      callKey: "k",
      toolName: "grep",
      input: {},
      status: "done",
      result: { matches: ["alpha"] },
      collapsed: true,
    }
    expect(searchCells([tool], "alpha")).toHaveLength(1)
  })

  it("falls back to String() when a tool result is not JSON-serializable", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const tool: ToolCell = {
      id: "tool4",
      kind: "tool",
      callKey: "k",
      toolName: "grep",
      input: {},
      status: "done",
      result: circular,
      collapsed: true,
    }
    // Should not throw; circular object stringifies to "[object Object]".
    expect(searchCells([tool], "object")).toHaveLength(1)
  })

  it("extracts todo contents joined by newline", () => {
    const todo: TodoCell = {
      id: "todo1",
      kind: "todo",
      todos: [
        { content: "Write the matcher", status: "completed" },
        { content: "Wire the overlay", status: "pending" },
      ],
    }
    expect(cellToText(todo)).toBe("Write the matcher\nWire the overlay")
    expect(
      cellToText({
        ...todo,
        todos: [{ content: "Build", activeForm: "Building", status: "in_progress" }],
      })
    ).toBe("Building")
    expect(searchCells([todo], "overlay")).toEqual([
      { cellId: "todo1", kind: "todo", excerpt: "Wire the overlay", lineIndex: 1 },
    ])
  })

  it("extracts error and notice messages", () => {
    const err: ErrorCell = { id: "e1", kind: "error", message: "boom failure" }
    const notice: NoticeCell = { id: "n1", kind: "notice", message: "fresh session" }
    expect(cellToText(err)).toBe("boom failure")
    expect(cellToText(notice)).toBe("fresh session")
    expect(searchCells([err, notice], "session")).toHaveLength(1)
  })

  it("renders a bash cell as command + output, and command-only when empty", () => {
    const bash: BashCell = {
      id: "b1",
      kind: "bash",
      command: "echo hi",
      output: "hi",
      status: "done",
    }
    expect(cellToText(bash)).toBe("echo hi\nhi")
    const noOutput: BashCell = {
      id: "b2",
      kind: "bash",
      command: "true",
      output: "",
      status: "done",
    }
    expect(cellToText(noOutput)).toBe("true")
  })

  it("extracts plan raw markdown", () => {
    const plan: PlanCell = { id: "p1", kind: "plan", raw: "1. step one\n2. step two" }
    expect(cellToText(plan)).toBe("1. step one\n2. step two")
    expect(searchCells([plan], "step two")).toHaveLength(1)
  })

  it("extracts canonical commentary, content, and event cells", () => {
    const cells: Cell[] = [
      { id: "c1", kind: "commentary", messageId: "m1", text: "checking", done: true },
      {
        id: "p1",
        kind: "content-part",
        partId: "part-1",
        part: { type: "custom", customType: "report", summary: "structured content" },
      },
      {
        id: "e1",
        kind: "canonical-event",
        eventId: "event-1",
        level: "warning",
        title: "Runtime warning",
        summary: "retrying",
      },
    ]

    expect(searchCells(cells, "checking")).toHaveLength(1)
    expect(searchCells(cells, "structured content")).toHaveLength(1)
    expect(searchCells(cells, "retrying")).toHaveLength(1)
  })

  it("returns empty text for an unknown kind (defensive default)", () => {
    const weird = { id: "x", kind: "mystery" } as unknown as Cell
    expect(cellToText(weird)).toBe("")
    expect(searchCells([weird], "anything")).toEqual([])
  })
})

/** The materialising matcher this module used before hits became lazy: every
 * hit of every line, built up front. The lazy matcher must agree with it. */
function referenceHits(cells: Cell[], query: string): SearchHit[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const hits: SearchHit[] = []
  for (const cell of cells) {
    let occurrence = 0
    cellToText(cell)
      .split("\n")
      .forEach((line, lineIndex) => {
        const lower = line.toLowerCase()
        const first = lower.indexOf(needle)
        if (first === -1) return
        const excerpt =
          line.length <= 120
            ? line
            : `${first > 30 ? "…" : ""}${line.slice(Math.max(0, first - 30), Math.max(0, first - 30) + 120)}${Math.max(0, first - 30) + 120 < line.length ? "…" : ""}`
        hits.push({
          cellId: cell.id,
          kind: cell.kind,
          excerpt,
          lineIndex,
          ...(occurrence ? { occurrence } : {}),
        })
        for (let at = first; at !== -1; at = lower.indexOf(needle, at + needle.length)) {
          occurrence++
        }
      })
  }
  return hits
}

describe("findInCells", () => {
  const corpus: Cell[] = [
    { id: "u", kind: "user", text: "Find FIND find\n\nno\nfind" },
    { id: "a", kind: "assistant", raw: `${"x".repeat(90)} FIND ${"y".repeat(200)}\nΣΊΣΥΦΟΣ find` },
    {
      id: "t",
      kind: "tool",
      callKey: "k",
      toolName: "Edit",
      input: { file_path: "src/find.ts", old_string: "find()", new_string: "findAll()" },
      status: "done",
      result: "find\nfinder\n",
      collapsed: true,
    },
    { id: "n", kind: "notice", message: "nothing here" },
    { id: "g", kind: "assistant", raw: "ΣΊΣΥΦΟΣ\nσίσυφος" },
  ]

  it.each(["find", "FIND", " in ", "σίσυφος", "fi", "zzz", "\n"])(
    "builds exactly the hits the materialising matcher did for %j",
    (query) => {
      const matches = findInCells(corpus, query)
      const expected = referenceHits(corpus, query)
      expect(matches.total).toBe(expected.length)
      expect(matches.slice(0, matches.total)).toEqual(expected)
      expected.forEach((hit, index) => {
        expect(matches.hitAt(index)).toEqual(hit)
        expect(matches.indexOf(hit)).toBe(index)
      })
      expect(searchCells(corpus, query)).toEqual(expected)
    }
  )

  it("returns the same hit object for an index and nothing outside the range", () => {
    const matches = findInCells(corpus, "find")
    expect(matches.hitAt(1)).toBe(matches.hitAt(1))
    expect(matches.hitAt(-1)).toBeNull()
    expect(matches.hitAt(matches.total)).toBeNull()
    expect(matches.hitAt(0.5)).toBeNull()
    expect(matches.indexOf({ cellId: "gone", kind: "user", excerpt: "", lineIndex: 0 })).toBe(-1)
    expect(matches.indexOf({ cellId: "u", kind: "user", excerpt: "", lineIndex: 1 })).toBe(-1)
  })

  it("lists one page of hits across cells and caps the listing form", () => {
    const matches = findInCells(corpus, "find")
    const all = matches.slice(0, matches.total)
    expect(matches.slice(2, 5)).toEqual(all.slice(2, 5))
    expect(matches.slice(-3, 2)).toEqual(all.slice(0, 2))
    expect(matches.slice(matches.total - 1, matches.total + 10)).toEqual(all.slice(-1))
    expect(searchCells(corpus, "find", 3)).toEqual(all.slice(0, 3))
  })

  it("counts a huge transcript without building its hits, and builds any one on demand", () => {
    const body = "line 0000\n".repeat(1024)
    const cells = Array.from({ length: 1000 }, (_, i): ToolCell => ({
      id: `command${i}`,
      kind: "tool",
      callKey: `k${i}`,
      toolName: "bash",
      input: { command: "echo ok" },
      result: body,
      status: "done",
      collapsed: true,
    }))
    const matches = findInCells(cells, "l")
    // The header line `bash echo ok` holds no "l"; every body line does.
    expect(matches.total).toBe(1_024_000)
    expect(matches.cells).toHaveLength(1000)
    expect(matches.cells[999].first).toBe(999 * 1024)
    const last = matches.hitAt(matches.total - 1)
    expect(last).toEqual({
      cellId: "command999",
      kind: "tool",
      excerpt: "line 0000",
      lineIndex: 1024,
      occurrence: 1023,
    })
    expect(matches.indexOf(last!)).toBe(matches.total - 1)
    expect(findInCells(cells, "not-present-xx").total).toBe(0)
  })

  it("seeks within dense results after a new query without rebuilding excerpts from the beginning", () => {
    let reads = 0
    const raw = "İABC ABC\nno\n".repeat(1300)
    const cell: AssistantCell = {
      kind: "assistant",
      id: "dense",
      get raw() {
        reads++
        return raw
      },
    }
    const matches = findInCells([cell], "abc")
    findInCells([cell], "no")
    for (const i of [1299, 256, 0, 511, 1278, 1024]) {
      const hit = matches.hitAt(i)!
      expect(hit).toMatchObject({ excerpt: "İABC ABC", lineIndex: 2 * i })
      expect(hit.occurrence ?? 0).toBe(i * 2)
      expect(matches.indexOf(hit)).toBe(i)
    }
    expect(matches.slice(1023, 1026).map((hit) => hit.lineIndex)).toEqual([2046, 2048, 2050])
    expect(reads).toBeLessThanOrEqual(2)
  })

  it("rescans only the cells that changed, and reads text again only for a built hit", () => {
    let reads = 0
    const counted = (id: string, raw: string): Cell =>
      ({
        id,
        kind: "assistant",
        get raw() {
          reads++
          return raw
        },
      }) as Cell
    const a = counted("a", "alpha beta")
    const b = counted("b", "beta gamma")
    findInCells([a, b], "beta")
    expect(reads).toBe(2)
    // The same query over the same cells (a transcript update that touched
    // neither) and a new query over them both reuse the cached text.
    findInCells([a, b], "beta")
    const gamma = findInCells([a, b], "gamma")
    expect(reads).toBe(2)
    const c = counted("c", "beta again")
    expect(findInCells([a, b, c], "gamma").total).toBe(1)
    expect(reads).toBe(3)
    // Building the visible hit reads its cell for the excerpt; nothing else.
    expect(gamma.hitAt(0)?.excerpt).toBe("beta gamma")
    expect(reads).toBe(4)
  })
})
