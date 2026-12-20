import React from "react"
import { act, render, waitFor } from "@testing-library/react"
import { __fireInput, __resetInk } from "@/__mocks__/ink"
import { absoluteTopLeft } from "../input/element-position"
import { openBrowser } from "../../mcp/open-browser"
jest.mock("../input/element-position", () => ({ absoluteTopLeft: jest.fn(() => null) }))
jest.mock("../../mcp/open-browser", () => ({ openBrowser: jest.fn(async () => true) }))

import {
  blockMatchRow,
  terminalBlockCacheStats,
  VirtualizedTranscript,
} from "./VirtualizedTranscript"
import { buildTerminalBlock } from "../render/terminal-block"
import { cellToTerminalBlock } from "../render/cell-terminal-block"
import { RenderPrefsProvider } from "../render/context"
import { RENDER_DEFAULTS } from "../../config/schema"
import { contextGroupLines } from "../format/context-group"
import { stringWidth } from "../markdown/width"
import type { Cell, ToolCell } from "../state/types"
import { CliI18nProvider } from "../i18n"
import { useScroll, type ScrollController } from "../hooks/useScroll"
import { anchorAtRow, type VirtualBlockMetric } from "../state/virtual-block-index"
import { findInCells } from "../format/scrollback-search"

describe("VirtualizedTranscript", () => {
  it("bounds mounted rows even before measurement and within one large reply", () => {
    const cells: Cell[] = [
      {
        kind: "assistant",
        id: "large",
        raw: Array.from({ length: 500 }, (_, i) => "row-" + i + "!").join("\n"),
      },
    ]
    const view = (top: number, viewportRows: number) => (
      <VirtualizedTranscript
        cells={cells}
        width={80}
        top={top}
        viewportRows={viewportRows}
        verbose={false}
      />
    )
    const { container, rerender } = render(view(0, 0))
    expect(container.textContent).not.toContain("row-499!")
    rerender(view(245, 10))
    expect(container.textContent).toContain("row-245!")
    expect(container.textContent).not.toContain("row-0!")
    expect(container.textContent).not.toContain("row-499!")
  })
  it("reuses visible todo revisions and releases blocks from previous sessions", () => {
    const cell: Cell = {
      id: "cache-todo",
      kind: "todo",
      todos: [{ content: "Build", status: "pending" }],
    }
    const view = (cells: Cell[]) => (
      <VirtualizedTranscript cells={cells} width={80} top={0} viewportRows={20} verbose={false} />
    )
    const { rerender } = render(view([cell]))
    const before = terminalBlockCacheStats()
    rerender(
      view([
        {
          ...cell,
          toolCalls: [
            {
              id: "unused",
              kind: "tool",
              callKey: "unused",
              toolName: "TaskList",
              input: {},
              status: "done",
              collapsed: true,
              result: "large hidden output".repeat(1000),
            },
          ],
        },
      ])
    )
    expect(terminalBlockCacheStats().hits).toBe(before.hits + 1)
    expect(terminalBlockCacheStats().size).toBe(1)
    rerender(view([{ id: "next-session", kind: "assistant", raw: "New session" }]))
    expect(terminalBlockCacheStats().size).toBe(1)
  })
  it("shows a running command's output as it grows, then its settled form (B02)", () => {
    const bash = (output: string, status: "running" | "error" = "running"): Cell => ({
      id: "grow",
      kind: "bash",
      command: "job",
      status,
      output,
    })
    const view = (cell: Cell) => (
      <VirtualizedTranscript cells={[cell]} width={40} top={0} viewportRows={0} verbose={false} />
    )
    const { container, rerender } = render(view(bash("first line\nsec")))
    expect(container.textContent).toContain("sec")
    rerender(view(bash("first line\nsecond line\nthird")))
    expect(container.textContent).toContain("second line")
    expect(container.textContent).toContain("third")
    expect(container.textContent).toContain("first line")
    rerender(view(bash("first line\nsecond line\nfailed", "error")))
    expect(container.textContent).toContain("failed")
    expect(container.textContent).not.toContain("third")
    expect(container.textContent).not.toContain("…")
  })

  it("invalidates cached todo headings when the locale changes", () => {
    const cells: Cell[] = [
      { id: "localized-task", kind: "todo", todos: [{ content: "Ship", status: "skipped" }] },
    ]
    const view = (locale: "en" | "zh-CN") => (
      <CliI18nProvider locale={locale}>
        <VirtualizedTranscript cells={cells} width={80} top={0} viewportRows={20} verbose={false} />
      </CliI18nProvider>
    )
    const { container, rerender } = render(view("en"))
    expect(container.textContent).toContain("Todos")
    rerender(view("zh-CN"))
    expect(container.textContent).toContain("任务列表")
    expect(container.textContent).not.toContain("Todos")
    expect(container.textContent).toContain("⊘ Ship")
  })
  it("opens the correct wrapped image at its measured row and ignores clipped/nonimage positions", () => {
    __resetInk()
    jest.mocked(openBrowser).mockClear()
    jest.mocked(absoluteTopLeft).mockReturnValue({ top: 4, left: 3 })
    const cells: Cell[] = [
      { id: "click-image", kind: "user", text: '中 @"/tmp/a b.png" @/tmp/b.png' },
    ]
    const { rerender } = render(
      <VirtualizedTranscript cells={cells} width={13} top={0} viewportRows={4} verbose={false} />
    )
    // safeWidth=12 (word-wrapped, P16): row 0 "› 中", row 1 "[Image 1]", row 2 "[Image 2]".
    act(() => __fireInput("\u001b[<0;4;6M", {}))
    expect(openBrowser).toHaveBeenLastCalledWith("file:///tmp/a%20b.png")
    act(() => __fireInput("\u001b[<0;4;7M", {}))
    expect(openBrowser).toHaveBeenLastCalledWith("file:///tmp/b.png")
    act(() => __fireInput("\u001b[<0;4;5M", {}))
    act(() => __fireInput("\u001b[<0;18;6M", {}))
    expect(openBrowser).toHaveBeenCalledTimes(2)
    rerender(
      <VirtualizedTranscript cells={cells} width={13} top={1} viewportRows={1} verbose={false} />
    )
    act(() => __fireInput("\u001b[<0;10;5M", {}))
    expect(openBrowser).toHaveBeenCalledTimes(2)
    // Clicks are suppressed when a modal overlay sits above the transcript (P21).
    rerender(
      <VirtualizedTranscript
        cells={cells}
        width={13}
        top={0}
        viewportRows={4}
        verbose={false}
        clickActive={false}
      />
    )
    act(() => __fireInput("\u001b[<0;4;6M", {}))
    expect(openBrowser).toHaveBeenCalledTimes(2)
    jest.mocked(absoluteTopLeft).mockReturnValue(null)
  })
  it("renders only the visible window plus overscan", () => {
    const cells: Cell[] = Array.from({ length: 1000 }, (_, index) => ({
      id: `c${index}`,
      kind: "notice" as const,
      message: `message-${index}`,
    }))
    // One notice is one row now that adjacent rows pack together, so the
    // scroll offset is the cell index. It used to be two, and this offset was
    // written as 1000 to reach the same cell.
    const { container } = render(
      <VirtualizedTranscript cells={cells} width={80} top={500} viewportRows={20} verbose={false} />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("message-500")
    expect(text).not.toContain("message-0")
    expect(text).not.toContain("message-999")
    // The window is the viewport plus two overscans of it, so at one row per
    // notice that is the block count too. The point is that it is a window and
    // not the thousand cells behind it.
    expect(container.querySelectorAll('[data-testid="terminal-block"]').length).toBeLessThanOrEqual(
      5 * 20
    )
  })

  // Density. A working turn is mostly one-line rows, and a blank after every
  // one of them halved how much of the conversation a terminal could hold.
  it("packs adjacent one-line cells and keeps a paragraph separated", () => {
    const cells: Cell[] = [
      { id: "u", kind: "user", text: "do the thing" },
      {
        id: "t1",
        kind: "tool",
        callKey: "k1",
        toolName: "read",
        input: {},
        status: "done",
        collapsed: true,
      },
      { id: "n1", kind: "notice", message: "first notice" },
      { id: "n2", kind: "notice", message: "second notice" },
      { id: "a", kind: "assistant", raw: "the answer" },
    ]
    const { container } = render(
      <VirtualizedTranscript cells={cells} width={80} top={0} viewportRows={40} verbose />
    )
    // One element per block, each holding one element per rendered row.
    const rowsPerBlock = [...container.querySelectorAll('[data-testid="terminal-block"]')].map(
      (block) => block.children.length
    )
    // user, tool, notice, notice, assistant.
    expect(rowsPerBlock).toHaveLength(5)
    // A question is separated from the work under it.
    expect(rowsPerBlock[0]).toBe(2)
    // The tool card and the first notice pack against what follows them. The
    // second notice keeps its blank, because a reply comes next.
    expect(rowsPerBlock.slice(1, 4)).toEqual([1, 1, 2])
    // The reply gets its air back, and the transcript ends with a blank so it
    // never butts up against the composer.
    expect(rowsPerBlock[4]).toBe(2)
  })

  it("renders all rows before the viewport has been measured", () => {
    const cells: Cell[] = [
      { id: "a", kind: "notice", message: "first" },
      { id: "b", kind: "notice", message: "second" },
    ]
    const { container } = render(
      <VirtualizedTranscript cells={cells} width={40} top={0} viewportRows={0} verbose={false} />
    )
    expect(container.textContent).toContain("first")
    expect(container.textContent).toContain("second")
  })

  it("folds a settled context burst into one summary row", () => {
    const tool = (id: string, toolName: string): Cell => ({
      id,
      kind: "tool",
      callKey: id,
      toolName,
      input: { file_path: `/${id}.ts` },
      status: "done",
      result: "contents",
      collapsed: true,
    })
    const { container } = render(
      <VirtualizedTranscript
        cells={[tool("a", "read"), tool("b", "read"), tool("c", "grep")]}
        width={80}
        top={0}
        viewportRows={20}
        verbose={false}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("⚙ 2 reads, 1 search")
    expect(text).toContain("Read: /a.ts")
    expect(text).toContain("Read: /b.ts")
    expect(container.querySelectorAll('[data-testid="terminal-block"]').length).toBe(1)
  })

  it("keeps every context call visible in verbose mode", () => {
    const tool = (id: string): Cell => ({
      id,
      kind: "tool",
      callKey: id,
      toolName: "read",
      input: { file_path: `/${id}.ts` },
      status: "done",
      result: "contents",
      collapsed: true,
    })
    const { container } = render(
      <VirtualizedTranscript
        cells={[tool("a"), tool("b")]}
        width={80}
        top={0}
        viewportRows={40}
        verbose
      />
    )
    expect(container.textContent).toContain("/a.ts")
    expect(container.textContent).toContain("/b.ts")
  })

  it("paints a tool header with one span per styled run", () => {
    const { container } = render(
      <VirtualizedTranscript
        cells={[
          {
            id: "t",
            kind: "tool",
            callKey: "t",
            toolName: "bash",
            input: { command: "pnpm test" },
            status: "error",
            isError: true,
            result: "boom",
            collapsed: true,
          },
        ]}
        width={80}
        top={0}
        viewportRows={20}
        verbose={false}
      />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("✗")
    expect(text).toContain("» Bash pnpm test")
    expect(text).toContain("↳ boom")
  })

  it("applies the transcript render preferences to a committed cell", () => {
    const cell: Cell = {
      id: "r",
      kind: "tool",
      callKey: "r",
      toolName: "read",
      input: { file_path: "demo.ts" },
      status: "done",
      collapsed: false,
      result: Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n"),
    }
    const { container } = render(
      <RenderPrefsProvider prefs={{ ...RENDER_DEFAULTS, toolResultMaxLines: 2 }}>
        <VirtualizedTranscript
          cells={[cell]}
          width={80}
          top={0}
          viewportRows={40}
          verbose={false}
        />
      </RenderPrefsProvider>
    )
    const text = container.textContent ?? ""
    // The preferences used to stop at the Ink card path, so this renderer showed
    // every line, un-numbered, however the settings panel was set.
    expect(text).toContain("1 │ line 1")
    expect(text).toContain("+6 more lines hidden")
    expect(text).not.toContain("line 8")
  })

  it("reserves the terminal auto-wrap column so the next row keeps its first character", async () => {
    const onMetrics = jest.fn()
    render(
      <VirtualizedTranscript
        cells={[{ id: "a", kind: "assistant", raw: "A".repeat(40) }]}
        width={40}
        top={0}
        viewportRows={10}
        verbose={false}
        onMetrics={onMetrics}
      />
    )
    await waitFor(() => expect(onMetrics).toHaveBeenCalled())
    expect(onMetrics.mock.calls.at(-1)?.[0]).toEqual([{ id: "a", rows: 3 }])
  })
})

const groupedTool = (id: string, toolName = "read"): ToolCell => ({
  id,
  kind: "tool",
  callKey: id,
  toolName,
  input: { path: `src/${id}.ts` },
  status: "done",
  result: "contents",
  collapsed: true,
})

describe("fullscreen context preview metrics", () => {
  it.each([20, 32, 80])("matches bounded rendered group rows at %s columns", (width) => {
    const tools = Array.from({ length: 20 }, (_, i) => groupedTool(`metrics-${width}-${i}`))
    const onMetrics = jest.fn()
    const { container } = render(
      <VirtualizedTranscript
        cells={tools}
        width={width}
        top={0}
        viewportRows={40}
        verbose={false}
        onMetrics={onMetrics}
      />
    )
    const block = container.querySelector('[data-testid="terminal-block"]')!
    const expected = contextGroupLines(tools, width - 1)
    expect([...block.children].slice(0, -1).map((row) => row.textContent)).toEqual(expected)
    expect(onMetrics.mock.calls.at(-1)?.[0]).toEqual([
      { id: `context:${tools[0].id}`, rows: expected.length + 1 },
    ])
    expect([...block.children].every((row) => stringWidth(row.textContent ?? "") < width)).toBe(
      true
    )
    expect(block.children[1].querySelector("span")?.getAttribute("data-color")).not.toBe("gray")
  })

  it("refreshes enriched targets and reuses identical displayed groups", () => {
    const cells = [groupedTool("cache-a"), groupedTool("cache-b")]
    const { container, rerender } = render(
      <VirtualizedTranscript cells={cells} width={80} top={0} viewportRows={40} verbose={false} />
    )
    const before = terminalBlockCacheStats()
    rerender(
      <VirtualizedTranscript
        cells={[...cells]}
        width={80}
        top={0}
        viewportRows={40}
        verbose={false}
      />
    )
    expect(terminalBlockCacheStats().hits).toBe(before.hits + 1)
    expect(terminalBlockCacheStats().size).toBe(before.size)
    const enriched = [{ ...cells[0], input: { path: "src/enriched.ts" } }, cells[1]]
    rerender(
      <VirtualizedTranscript
        cells={enriched}
        width={80}
        top={0}
        viewportRows={40}
        verbose={false}
      />
    )
    expect(container.textContent).toContain("src/enriched.ts")
    expect(container.textContent).not.toContain("src/cache-a.ts")
  })

  it("keeps expanded and failed calls separate while measuring the surrounding group", () => {
    const calls = [
      groupedTool("nav-a"),
      groupedTool("nav-b"),
      { ...groupedTool("nav-expanded"), collapsed: false },
      { ...groupedTool("nav-error"), status: "error" as const, isError: true, result: "denied" },
    ]
    const onMetrics = jest.fn()
    const { container } = render(
      <VirtualizedTranscript
        cells={calls}
        width={80}
        top={0}
        viewportRows={40}
        verbose={false}
        onMetrics={onMetrics}
      />
    )
    const blocks = [...container.querySelectorAll('[data-testid="terminal-block"]')]
    expect(blocks).toHaveLength(3)
    expect(blocks[0].textContent).toContain("⚙ 2 reads")
    expect(blocks[1].textContent).toContain("contents")
    expect(blocks[2].textContent).toContain("denied")
    expect(onMetrics.mock.calls.at(-1)?.[0].map((metric: { rows: number }) => metric.rows)).toEqual(
      blocks.map((block) => block.children.length)
    )
  })

  it("renders bounded structured results through the actual fullscreen component", () => {
    const cell = {
      ...groupedTool("outline"),
      toolName: "bash",
      input: { command: "pnpm test" },
      collapsed: false,
      result: { exit_code: 0, stdout: "passed\n" + "界".repeat(100) },
    }
    const { container } = render(
      <VirtualizedTranscript cells={[cell]} width={32} top={0} viewportRows={40} verbose={false} />
    )
    expect(container.textContent).toContain("Exit code: 0")
    expect(container.textContent).toContain("Stdout: passed")
    expect(container.textContent).not.toContain('"exit_code"')
    expect(container.textContent).toContain("/expand")
    const rows = [...container.querySelector('[data-testid="terminal-block"]')!.children]
    expect(rows.every((row) => stringWidth(row.textContent ?? "") <= 31)).toBe(true)
  })

  describe("find and backtrack stay virtualized", () => {
    const notices: Cell[] = Array.from({ length: 1000 }, (_, index) => ({
      id: `c${index}`,
      kind: "notice" as const,
      message: `message-${index}`,
    }))

    it("mounts a window around a far focused cell, not the whole history", () => {
      const { container } = render(
        <VirtualizedTranscript
          cells={notices}
          width={80}
          top={700}
          viewportRows={20}
          verbose={false}
          addressable
          focusedCellId="c710"
          revealCellId="c710"
        />
      )
      const text = container.textContent ?? ""
      expect(text).toContain("message-710")
      expect(text).not.toContain("message-99")
      expect(
        container.querySelectorAll('[data-testid="terminal-block"]').length
      ).toBeLessThanOrEqual(5 * 20)
      expect(container.querySelector('[data-testid="focused-block"]')?.textContent).toContain(
        "message-710"
      )
    })

    it("gives every context call its own block while addressable", () => {
      const tool = (id: string): Cell => ({
        id,
        kind: "tool",
        callKey: id,
        toolName: "read",
        input: { file_path: `/${id}.ts` },
        status: "done",
        result: "contents",
        collapsed: true,
      })
      const metrics = jest.fn()
      render(
        <VirtualizedTranscript
          cells={[tool("a"), tool("b")]}
          width={80}
          top={0}
          viewportRows={20}
          verbose={false}
          addressable
          onMetrics={metrics}
        />
      )
      expect(metrics.mock.lastCall?.[0].map((m: { id: string }) => m.id)).toEqual(["a", "b"])
    })

    it("draws the match's collapsed tool output and reports the row it sits on", () => {
      const tool: Cell = {
        id: "t1",
        kind: "tool",
        callKey: "t1",
        toolName: "read",
        input: { file_path: "/f.ts" },
        status: "done",
        result: "one\ntwo\nhiddenWord here",
        collapsed: true,
      }
      const onMatchRow = jest.fn()
      const hit = { cellId: "t1", kind: "tool", excerpt: "hiddenWord here", lineIndex: 3 }
      const { container } = render(
        <VirtualizedTranscript
          cells={[{ id: "u", kind: "user", text: "q" }, tool]}
          width={80}
          top={0}
          viewportRows={20}
          verbose={false}
          addressable
          focusedCellId="t1"
          revealCellId="t1"
          match={{ hit, query: "hiddenword" }}
          onMatchRow={onMatchRow}
        />
      )
      expect(container.textContent).toContain("hiddenWord here")
      const row = onMatchRow.mock.lastCall?.[1] as number
      const rows = [
        ...container
          .querySelector('[data-testid="focused-block"]')!
          .querySelectorAll("[data-testid=terminal-block] > *"),
      ]
      expect(rows[row]?.textContent).toContain("hiddenWord")
    })
  })
})

describe("blockMatchRow", () => {
  const block = buildTerminalBlock({
    id: "b",
    spans: [{ text: "alpha\nbeta Alpha\ngamma alpha", style: "plain" }],
    width: 80,
  })
  const hit = (occurrence?: number) => ({
    cellId: "b",
    kind: "assistant",
    excerpt: "",
    lineIndex: 0,
    ...(occurrence === undefined ? {} : { occurrence }),
  })

  it("finds the nth occurrence across rows, case-insensitively", () => {
    expect(blockMatchRow(block, hit(), "alpha")).toBe(0)
    expect(blockMatchRow(block, hit(1), "ALPHA")).toBe(1)
    expect(blockMatchRow(block, hit(2), "alpha")).toBe(2)
  })

  it("finds a match the renderer wrapped mid-word behind the next row's gutter", () => {
    const wrapped = buildTerminalBlock({
      id: "w",
      spans: [{ text: "│ intro\n│ some text MATC\n│ H after", style: "plain" }],
      width: 80,
    })
    expect(blockMatchRow(wrapped, hit(), "match")).toBe(1)
  })

  it("returns null for an empty query or an occurrence the rows do not hold", () => {
    expect(blockMatchRow(block, hit(), "  ")).toBeNull()
    expect(blockMatchRow(block, hit(3), "alpha")).toBeNull()
  })

  describe("in a tool card that shows a window of its text (A14)", () => {
    const rowOf = (block: ReturnType<typeof buildTerminalBlock>, text: string) =>
      block.lines.findIndex((line) => line.plain.includes(text))
    const revealed = (cell: ToolCell, query: string, index: number) => {
      const found = findInCells([cell], query).hitAt(index)!
      const block = cellToTerminalBlock(cell, {
        width: 77,
        verbose: true,
        hyperlinks: false,
        trailingBlank: false,
        reveal: { line: found.lineIndex, query },
      })
      return { found, block }
    }

    it.each([0, 15, 60, 120, 199])("lands on result line %i past the hidden lines", (n) => {
      const tool: ToolCell = {
        id: "long",
        kind: "tool",
        callKey: "long",
        toolName: "bash",
        input: { command: "build" },
        status: "done",
        collapsed: true,
        result: Array.from({ length: 200 }, (_, i) => `line ${i}`).join("\n"),
      }
      const { found, block } = revealed(tool, "line", n)
      expect(found.excerpt).toBe(`line ${n}`)
      expect(blockMatchRow(block, found, "line")).toBe(rowOf(block, `line ${n}`))
    })

    it("lands on a diff line whose earlier matches the tail preview dropped", () => {
      const tool: ToolCell = {
        id: "edit",
        kind: "tool",
        callKey: "edit",
        toolName: "Write",
        input: {
          file_path: "/repo/a.txt",
          content: Array.from({ length: 120 }, (_, i) => `row ${i}`).join("\n"),
        },
        status: "done",
        collapsed: true,
        result: "ok",
      }
      for (const n of [10, 115]) {
        const index = findInCells([tool], "row")
          .slice(0, 200)
          .findIndex((hit) => hit.excerpt.endsWith(`row ${n}`))
        const { found, block } = revealed(tool, "row", index)
        expect(blockMatchRow(block, found, "row")).toBe(rowOf(block, `row ${n}`))
      }
    })
  })
})

/** A history whose rows depend on the width: paragraphs that re-wrap. */
const prose = (count: number): Cell[] =>
  Array.from({ length: count }, (_, i) =>
    i % 2
      ? {
          id: `a${i}`,
          kind: "assistant" as const,
          raw: `Reply ${i}: ` + "compare alpha with beta and inspect the log ".repeat(1 + (i % 5)),
        }
      : { id: `u${i}`, kind: "user" as const, text: `Question ${i}` }
  )

describe("width changes lay out the window first", () => {
  afterEach(() => jest.useRealTimers())

  it("lays out only the visible window synchronously and the rest in the background", () => {
    jest.useFakeTimers()
    const cells = prose(2000)
    const onMetrics = jest.fn()
    const view = (width: number) => (
      <VirtualizedTranscript
        cells={cells}
        width={width}
        top={5000}
        viewportRows={25}
        verbose={false}
        onMetrics={onMetrics}
      />
    )
    const { rerender } = render(view(110))
    act(() => jest.runAllTimers())
    const settled = terminalBlockCacheStats().misses
    expect(settled).toBe(2000)
    rerender(view(78))
    // The width change rebuilt the blocks the window shows, not the history.
    const synchronous = terminalBlockCacheStats().misses - settled
    expect(synchronous).toBeGreaterThan(0)
    expect(synchronous).toBeLessThanOrEqual(5 * 25)
    // The background pass lays out the rest and publishes exact heights once.
    const published = onMetrics.mock.calls.length
    act(() => jest.runAllTimers())
    expect(terminalBlockCacheStats().misses - settled).toBe(2000)
    expect(onMetrics.mock.calls.length).toBe(published + 1)
    const exact = jest.fn()
    render(
      <VirtualizedTranscript
        cells={cells}
        width={78}
        top={0}
        viewportRows={1_000_000}
        verbose={false}
        onMetrics={exact}
      />
    )
    expect(onMetrics.mock.lastCall?.[0]).toEqual(exact.mock.lastCall?.[0])
  })

  it("estimates blocks never laid out from the ones that were", () => {
    jest.useFakeTimers()
    const cells: Cell[] = Array.from({ length: 500 }, (_, i) => ({
      id: `n${i}`,
      kind: "notice" as const,
      message: `three\nrow\nnotice ${i}`,
    }))
    const onMetrics = jest.fn()
    render(
      <VirtualizedTranscript
        cells={cells}
        width={80}
        top={0}
        viewportRows={10}
        verbose={false}
        onMetrics={onMetrics}
      />
    )
    const rows = (onMetrics.mock.lastCall?.[0] as VirtualBlockMetric[]).map((m) => m.rows)
    // Every notice is three rows; the far end was never laid out, but is not
    // counted as one row each either.
    expect(rows[0]).toBe(3)
    expect(rows[400]).toBe(3)
    // Only the last one ends the transcript with a blank row; the background
    // pass finds that out.
    act(() => jest.runAllTimers())
    const exact = (onMetrics.mock.lastCall?.[0] as VirtualBlockMetric[]).map((m) => m.rows)
    expect(exact.slice(0, 499).every((count) => count === 3)).toBe(true)
    expect(exact[499]).toBe(4)
  })

  it("reports exact heights for new and changed cells while the reader is scrolled up", () => {
    jest.useFakeTimers()
    const cells = prose(1000)
    const onMetrics = jest.fn()
    const view = (list: Cell[]) => (
      <VirtualizedTranscript
        cells={list}
        width={80}
        top={0}
        viewportRows={25}
        verbose={false}
        onMetrics={onMetrics}
      />
    )
    const { rerender } = render(view(cells))
    act(() => jest.runAllTimers())
    const reply = (raw: string): Cell => ({ id: "streaming", kind: "assistant", raw })
    const exactRows = (list: Cell[]) => {
      const exact = jest.fn()
      render(
        <VirtualizedTranscript
          cells={list}
          width={80}
          top={0}
          viewportRows={1_000_000}
          verbose={false}
          onMetrics={exact}
        />
      )
      return (exact.mock.lastCall?.[0] as VirtualBlockMetric[]).at(-1)!.rows
    }
    const lastRows = () => (onMetrics.mock.lastCall?.[0] as VirtualBlockMetric[]).at(-1)!.rows
    // A reply appears far below the window, then grows: the heights handed to
    // the scroll controller with each change are already exact.
    const first = [...cells, reply("one line")]
    rerender(view(first))
    expect(lastRows()).toBe(exactRows(first))
    const grown = [...cells, reply("one line\n\n" + "a much longer paragraph ".repeat(40))]
    rerender(view(grown))
    expect(lastRows()).toBeGreaterThan(3)
    expect(lastRows()).toBe(exactRows(grown))
  })

  it("keeps the reading anchor through a continuous resize", () => {
    jest.useFakeTimers()
    const cells = prose(400)
    let scroll: ScrollController | undefined
    function Pane({ width }: { width: number }) {
      const controller = useScroll()
      scroll = controller
      React.useEffect(() => {
        controller.measure(controller.blockIndex?.totalRows ?? 0, 12)
      })
      return (
        <VirtualizedTranscript
          cells={cells}
          width={width}
          top={controller.offset}
          viewportRows={controller.viewportRows}
          verbose={false}
          // The cells never change here: one content revision throughout.
          onMetrics={(blocks) => controller.setBlockMetrics(blocks, 0)}
        />
      )
    }
    const { container, rerender } = render(<Pane width={90} />)
    act(() => jest.runAllTimers())
    for (let i = 0; i < 40; i++) act(() => scroll!.pageUp())
    const anchorBlock = () => anchorAtRow(scroll!.blockIndex!, scroll!.offset)!.blockId
    const anchor = anchorBlock()
    expect(scroll!.atBottom).toBe(false)
    expect(anchor).not.toBe(cells[cells.length - 1].id)
    const text = cells.find((cell) => cell.id === anchor) as { raw?: string; text?: string }
    const marker = (text.raw ?? text.text ?? "").split(":")[0]
    for (let width = 89; width >= 50; width--) {
      rerender(<Pane width={width} />)
      expect(anchorBlock()).toBe(anchor)
      expect(container.textContent).toContain(marker)
    }
    // Background layout corrects the off-screen estimates; the anchor holds.
    act(() => jest.runAllTimers())
    expect(anchorBlock()).toBe(anchor)
    expect(container.textContent).toContain(marker)
  })
})

describe("find keeps the match readable", () => {
  const result =
    Array.from({ length: 70 }, (_, i) => `line ${i}`).join("\n") + "\nfinal NEEDLE here"
  const tool: ToolCell = {
    id: "long-tool",
    kind: "tool",
    callKey: "long-tool",
    toolName: "bash",
    input: { command: "build" },
    status: "done",
    result,
    collapsed: true,
  }

  it("opens a capped tool result at the match and reports its row", () => {
    const hit = findInCells([tool], "needle").hitAt(0)!
    const onMatchRow = jest.fn()
    const view = (withMatch: boolean) => (
      <VirtualizedTranscript
        cells={[tool]}
        width={80}
        top={0}
        viewportRows={200}
        verbose={false}
        addressable
        focusedCellId="long-tool"
        revealCellId="long-tool"
        match={withMatch ? { hit, query: "needle" } : null}
        onMatchRow={onMatchRow}
      />
    )
    // Revealed without the match the cap keeps the head: the hit is hidden.
    const { container, rerender } = render(view(false))
    expect(container.textContent).not.toContain("final NEEDLE here")
    expect(container.textContent).toContain("+31 more lines hidden")
    rerender(view(true))
    expect(container.textContent).toContain("final NEEDLE here")
    expect(container.textContent).toContain("31 earlier lines hidden")
    const row = onMatchRow.mock.lastCall?.[1] as number
    const rows = [
      ...container
        .querySelector('[data-testid="focused-block"]')!
        .querySelectorAll("[data-testid=terminal-block] > *"),
    ]
    expect(rows[row]?.textContent).toContain("NEEDLE")
  })

  it("keeps a match past a long line's width readable", () => {
    const wide: ToolCell = { ...tool, id: "wide", result: `${"x".repeat(300)} TAILMATCH` }
    const hit = findInCells([wide], "tailmatch").hitAt(0)!
    const onMatchRow = jest.fn()
    const { container } = render(
      <VirtualizedTranscript
        cells={[wide]}
        width={60}
        top={0}
        viewportRows={200}
        verbose={false}
        addressable
        revealCellId="wide"
        match={{ hit, query: "tailmatch" }}
        onMatchRow={onMatchRow}
      />
    )
    expect(container.textContent).toContain("TAILMATCH")
    expect(container.textContent).not.toContain("long lines shortened")
    expect(onMatchRow).toHaveBeenCalledWith(hit, expect.any(Number))
  })
})
