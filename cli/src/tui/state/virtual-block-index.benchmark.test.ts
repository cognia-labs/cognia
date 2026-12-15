/** @jest-environment node */
import { performance } from "node:perf_hooks"
import {
  anchorAtRow,
  buildVirtualBlockIndex,
  rowForAnchor,
  settleVirtualWindow,
  virtualWindow,
  type LazyBlockMetric,
  type VirtualBlockMetric,
} from "./virtual-block-index"
import { StreamingMarkdownTokenizer, tokenizeMarkdown } from "../markdown/tokenize"
import {
  cellToTerminalBlock,
  StreamingReplyBlock,
  TerminalBlockCache,
} from "../render/cell-terminal-block"
import type { Cell } from "./types"

function median(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)] ?? 0
}

/** Median wall time of `run` over `count` calls. */
function timed(count: number, run: (iteration: number) => void): number {
  const samples: number[] = []
  for (let iteration = 0; iteration < count; iteration++) {
    const started = performance.now()
    run(iteration)
    samples.push(performance.now() - started)
  }
  return median(samples)
}

function percentile95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0
}

describe("virtualized transcript performance budget", () => {
  it("keeps 1,000 cells / 10,000 rows within interaction and resize budgets", () => {
    const metrics: VirtualBlockMetric[] = Array.from({ length: 1_000 }, (_, index) => ({
      id: `cell-${index}`,
      rows: 10,
    }))
    const index = buildVirtualBlockIndex(metrics)
    expect(index.totalRows).toBe(10_000)

    const interactionSamples: number[] = []
    for (let iteration = 0; iteration < 250; iteration += 1) {
      const started = performance.now()
      const top = (iteration * 37) % 9_976
      const window = virtualWindow(index, top, 24, 2)
      const anchor = anchorAtRow(index, top)
      expect(rowForAnchor(index, anchor)).toBe(top)
      expect(window.end - window.start).toBeLessThanOrEqual(13)
      interactionSamples.push(performance.now() - started)
    }
    expect(percentile95(interactionSamples)).toBeLessThan(50)

    const resizeStarted = performance.now()
    const corrected = buildVirtualBlockIndex(
      metrics.map((metric, position) => ({ ...metric, rows: position % 3 === 0 ? 12 : 9 }))
    )
    const resizeDuration = performance.now() - resizeStarted
    expect(corrected.totalRows).toBeGreaterThan(0)
    expect(resizeDuration).toBeLessThan(150)
  })
})

// The index budget above runs on precomputed heights, so it says nothing about
// what a frame costs to produce. These measure the two render paths that grew
// with history: appending to a streamed answer and changing the width. Each
// pins the amount of work (deterministic) and, against the whole-history path
// measured in the same process, its time.
describe("render cost of a streamed append", () => {
  const list = Array.from(
    { length: 1_000 },
    (_, i) => `- Output ${i} **snippet** of text: foo bar.`
  )
  const doc = Array.from({ length: 200 }, (_, i) =>
    [
      `## Section ${i}`,
      "",
      `Paragraph ${i} with \`code\`.`,
      "",
      "```ts",
      `const x${i} = ${i}`,
      "```",
      "",
    ].join("\n")
  ).join("\n")

  it.each([
    ["a 1,000-item list", list.join("\n")],
    ["a 200-section document", `${doc}\nTail`],
  ])("lexes only the open block of %s", (_label, source) => {
    const streamer = new StreamingMarkdownTokenizer()
    streamer.tokenize(source)
    let lexed = 0
    const incremental = timed(40, (i) => {
      streamer.tokenize(source + "x".repeat(i + 1))
      lexed = Math.max(lexed, streamer.lexedChars)
    })
    const whole = timed(10, (i) => tokenizeMarkdown(source + "y".repeat(i + 1)))
    // One list item or one paragraph, plus what was appended.
    expect(lexed).toBeLessThan(100)
    expect(incremental).toBeLessThan(whole / 5)
  })
})

describe("render cost of an in-flight append in the fullscreen viewport", () => {
  it.each([100, 2_000])(
    "lays out only the open block of a %i-line reply, not the reply",
    (count) => {
      const reply = Array.from(
        { length: count },
        (_, i) => `- Output ${i} **snippet** of text: foo bar.`
      ).join("\n")
      const options = { width: 110, highlight: true, hyperlinks: false, trailingBlank: false }
      const stream = new StreamingReplyBlock()
      stream.layout("reply", reply, options)
      let laidOut = 0
      const incremental = timed(40, (i) => {
        stream.layout("reply", reply + "x".repeat(i + 1), options)
        laidOut = Math.max(laidOut, stream.laidOutLines)
      })
      // What every frame cost when the reply was laid out whole.
      const whole = timed(5, (i) =>
        cellToTerminalBlock(
          { id: "reply", kind: "assistant", raw: reply + "y".repeat(i + 1) },
          { width: 110, verbose: false, hyperlinks: false, trailingBlank: false }
        )
      )
      expect(laidOut).toBe(1)
      if (count >= 1_000) expect(incremental).toBeLessThan(whole / 5)
    }
  )
})

describe("render cost of a width change", () => {
  const cells: Cell[] = Array.from({ length: 2_000 }, (_, i) =>
    i % 2
      ? {
          id: `a${i}`,
          kind: "assistant" as const,
          raw: `### Run ${i}\n\n${"Compare **alpha** with beta and inspect the log. 中文示例。 ".repeat(6)}\n\n- result: ok`,
        }
      : { id: `u${i}`, kind: "user" as const, text: `Check results from job ${i}` }
  )
  const key = (cell: Cell, width: number) => ({
    id: cell.id,
    width,
    theme: "theme",
    preferences: "compact",
    revision: cell.id,
  })
  const settle = (cache: TerminalBlockCache, width: number, top: number) => {
    const lazy: LazyBlockMetric[] = cells.map((cell) => {
      const block = cache.peek(key(cell, width))
      return {
        id: cell.id,
        rows: block?.rowCount ?? cache.lastRows(cell.id) ?? 1,
        exact: block !== undefined,
      }
    })
    return settleVirtualWindow(
      lazy,
      (position) =>
        cache.get(key(cells[position], width), () =>
          cellToTerminalBlock(cells[position], { width, verbose: false })
        ).rowCount,
      top,
      25,
      2
    )
  }

  it("lays out the window around the reading position, not the 2,000-cell history", () => {
    const cache = new TerminalBlockCache()
    // Every block laid out once at 110 columns, as after background layout.
    const all = timed(1, () => {
      for (const cell of cells) {
        cache.get(key(cell, 110), () => cellToTerminalBlock(cell, { width: 110, verbose: false }))
      }
    })
    const before = cache.stats().misses
    const bottom = settle(cache, 110, Number.MAX_SAFE_INTEGER).totalRows
    const widths = [78, 79, 80, 81, 82, 83, 84, 85]
    const resize = timed(widths.length, (i) => settle(cache, widths[i], bottom - 25))
    const laidOut = (cache.stats().misses - before) / widths.length
    // The window is the viewport plus two viewports of overscan on each side.
    expect(laidOut).toBeLessThanOrEqual(5 * 25)
    expect(resize).toBeLessThan(all / 10)
  })
})
