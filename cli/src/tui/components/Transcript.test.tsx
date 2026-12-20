import React from "react"
import { render } from "@testing-library/react"

const mockStaticRenders: number[] = []
const mockStaticItems: unknown[][] = []

jest.mock("ink", () => {
  const actual = jest.requireActual("ink")
  return {
    ...actual,
    Static: ({
      items,
      children,
    }: {
      items: unknown[]
      children: (item: unknown) => React.ReactNode
    }) => {
      mockStaticRenders.push(items.length)
      mockStaticItems.push(items)
      return <>{items.map((item) => children(item))}</>
    },
  }
})

import { advancePrintLog, limitReplayCells, Transcript, type PrintLog } from "./Transcript"
import type { Cell, TuiAction, TuiState } from "../state/types"
import { createInitialState } from "../state/initial"
import { tuiReducer } from "../state/reducer"
import { DEFAULT_RESOLVED_CONFIG } from "../../config/schema"

/** The cells `<Static>` has printed so far, each as it was when printed. */
function printedCells(): Cell[] {
  return ((mockStaticItems.at(-1) ?? []) as Array<{ cell?: Cell }>).flatMap((row) =>
    row.cell ? [row.cell] : []
  )
}

describe("native scrollback prints settled content only (A11)", () => {
  beforeEach(() => {
    mockStaticItems.length = 0
  })

  function drive(actions: TuiAction[], onStep?: (state: TuiState, text: string) => void) {
    let state = createInitialState({ ...DEFAULT_RESOLVED_CONFIG, cwd: "/repo" }, "abc")
    const view = render(<Transcript cells={state.cells} columns={80} />)
    for (const action of actions) {
      state = tuiReducer(state, action)
      view.rerender(<Transcript cells={state.cells} columns={80} />)
      onStep?.(state, view.container.textContent ?? "")
    }
    return state
  }

  it("prints a shell command's final output and a message split across frames", () => {
    const live: string[] = []
    drive(
      [
        { type: "BASH_START", id: "job", command: "demo" },
        { type: "BASH_APPEND", id: "job", chunk: "partial" },
        { type: "BASH_RESULT", id: "job", output: "last-chunk", status: "done", exitCode: 0 },
        {
          type: "COMMENTARY_DELTA",
          messageId: "one",
          eventId: "ev1",
          done: false,
          delta: "first-msg ",
        },
        {
          type: "COMMENTARY_DELTA",
          messageId: "one",
          eventId: "ev2",
          done: true,
          delta: "last-msg",
        },
        { type: "NOTICE", message: "done-marker" },
      ],
      (_state, text) => live.push(text)
    )
    // While running, the output was on screen (live), just not in the log.
    expect(live[1]).toContain("partial")
    expect(printedCells()).toEqual([
      expect.objectContaining({ kind: "bash", output: "last-chunk", status: "done" }),
      expect.objectContaining({ kind: "commentary", text: "first-msg last-msg", done: true }),
      expect.objectContaining({ kind: "notice", message: "done-marker" }),
    ])
  })

  it("holds a notice that arrives mid-command behind the command it follows", () => {
    drive(
      [
        { type: "BASH_START", id: "job", command: "demo" },
        { type: "NOTICE", message: "between" },
      ],
      () => undefined
    )
    expect(printedCells()).toEqual([])
    drive([
      { type: "BASH_START", id: "job", command: "demo" },
      { type: "NOTICE", message: "between" },
      { type: "BASH_RESULT", id: "job", output: "out", status: "done", exitCode: 0 },
    ])
    expect(printedCells().map((cell) => cell.kind)).toEqual(["bash", "notice"])
  })

  it("prints a background command as it stands and its result where it finishes", () => {
    let liveText = ""
    drive(
      [
        { type: "BASH_START", id: "job", command: "serve" },
        { type: "BASH_APPEND", id: "job", chunk: "booting " },
        { type: "BASH_BACKGROUND", id: "job" },
        { type: "BASH_APPEND", id: "job", chunk: "ready " },
        { type: "NOTICE", message: "later" },
        { type: "BASH_RESULT", id: "job", output: "stopped", status: "done", exitCode: 0 },
      ],
      (_state, text) => {
        liveText = text
      }
    )
    expect(printedCells()).toEqual([
      expect.objectContaining({ kind: "bash", output: "booting ", background: true }),
      expect.objectContaining({ kind: "notice", message: "later" }),
      expect.objectContaining({ kind: "bash", output: "stopped", status: "done" }),
    ])
    expect(liveText).toContain("stopped")
  })

  it("keeps printing after a printed cell is removed from the list", () => {
    const cells: Cell[] = [
      { id: "1", kind: "user", text: "q" },
      { id: "2", kind: "notice", message: "gone soon" },
    ]
    const view = render(<Transcript cells={cells} />)
    view.rerender(<Transcript cells={[cells[0]]} />)
    view.rerender(<Transcript cells={[cells[0], { id: "3", kind: "assistant", raw: "next" }]} />)
    expect(printedCells().map((cell) => cell.id)).toEqual(["1", "2", "3"])
  })
})

describe("advancePrintLog", () => {
  const empty: PrintLog = { rows: [], printed: new Map() }

  it("returns the same log when nothing new settled", () => {
    const cells: Cell[] = [{ id: "1", kind: "user", text: "q" }]
    const first = advancePrintLog(empty, cells).log
    expect(advancePrintLog(first, cells).log).toBe(first)
  })

  it("streams a printed command brought back to the foreground live without holding later cells", () => {
    const bg: Cell = {
      id: "job",
      kind: "bash",
      command: "serve",
      output: "a",
      status: "running",
      background: true,
    }
    const printed = advancePrintLog(empty, [bg]).log
    const fg: Cell = { ...bg, output: "ab", background: false }
    const note: Cell = { id: "n", kind: "notice", message: "foreground" }
    const next = advancePrintLog(printed, [fg, note])
    expect(next.live).toEqual([fg])
    expect(next.log.rows.map((row) => row.id)).toEqual(["job", "n"])
  })
})

describe("Transcript", () => {
  it("collapses long live lists instead of expanding the scrollback region indefinitely", () => {
    const cells: Cell[] = [
      {
        id: "tasks",
        kind: "todo",
        todos: Array.from({ length: 40 }, (_, index) => ({
          content: `Task ${index}`,
          status: index === 39 ? "in_progress" : "completed",
        })),
      },
    ]
    const { container } = render(<Transcript cells={cells} />)
    expect(container.textContent).toContain("Task 39")
    expect(container.textContent).toContain("+39 more · 39/40 done")
    expect(container.textContent).not.toContain("☑ Task 0")
  })
  it("keeps next open tasks after current work and before the folded remainder", () => {
    const { container } = render(
      <Transcript
        cells={[
          {
            id: "tasks",
            kind: "todo",
            todos: Array.from({ length: 40 }, (_, index) => ({
              content: `Task ${index}`,
              status: index === 39 ? "in_progress" : index === 0 ? "completed" : "pending",
            })),
          },
        ]}
      />
    )
    const text = container.textContent ?? ""
    expect(text.indexOf("▣ Task 39")).toBeLessThan(text.indexOf("☐ Task 1"))
    expect(text).toContain("☐ Task 2")
    expect(text.indexOf("☐ Task 1")).toBeLessThan(text.indexOf("more"))
    expect(text).not.toContain("☑ Task 0")
  })
  beforeEach(() => {
    mockStaticRenders.length = 0
  })

  it("applies the replay cap once and keeps growing the Static items after a repaint", () => {
    const view = (count: number, epoch = 1) => (
      <Transcript
        cells={Array.from({ length: count }, (_, i) => ({
          kind: "user",
          id: String(i),
          text: String(i),
        }))}
        epoch={epoch}
        replayMaxRows={4}
      />
    )
    const { rerender } = render(view(2))
    const replayCount = mockStaticRenders.at(-1)!
    rerender(view(5))
    expect(mockStaticRenders.at(-1)).toBe(replayCount + 3)
    rerender(view(5, 2))
    expect(mockStaticRenders.at(-1)).toBe(replayCount)
  })
  it("keeps mutable session tasks outside Static so results repaint the current list", () => {
    const cells: Cell[] = [
      { id: "u", kind: "user", text: "question" },
      { id: "tasks", kind: "todo", todos: [{ content: "Build", status: "pending" }] },
      { id: "a", kind: "assistant", raw: "answer" },
    ]
    const { container, rerender } = render(<Transcript cells={cells} />)
    expect(mockStaticRenders.at(-1)).toBe(2)
    expect(container.textContent!.indexOf("answer")).toBeLessThan(
      container.textContent!.indexOf("Build")
    )
    rerender(
      <Transcript
        cells={[
          cells[0],
          {
            id: "tasks",
            kind: "todo",
            todos: [{ content: "Build", status: "in_progress", activeForm: "Building" }],
          },
          cells[2],
        ]}
      />
    )
    expect(mockStaticRenders.at(-1)).toBe(2)
    expect(container.textContent).toContain("▣ Building")
  })

  it("renders every cell in order", () => {
    const cells: Cell[] = [
      { id: "1", kind: "user", text: "question" },
      { id: "2", kind: "assistant", raw: "answer" },
    ]
    const { container } = render(<Transcript cells={cells} />)
    const text = container.textContent ?? ""
    expect(text).toContain("question")
    expect(text).toContain("answer")
  })

  it("renders nothing for an empty transcript", () => {
    const { container } = render(<Transcript cells={[]} />)
    expect(container.textContent).toBe("")
  })

  it("emits the header as the first row when provided", () => {
    const cells: Cell[] = [{ id: "1", kind: "user", text: "hello" }]
    const { container } = render(<Transcript cells={cells} header={<span>BANNER</span>} />)
    const text = container.textContent ?? ""
    expect(text).toContain("BANNER")
    expect(text).toContain("hello")
    expect(text.indexOf("BANNER")).toBeLessThan(text.indexOf("hello"))
  })

  it("renders the header even with an empty transcript", () => {
    const { container } = render(<Transcript cells={[]} header={<span>BANNER</span>} />)
    expect(container.textContent).toContain("BANNER")
  })

  it("skips rebuilding stable static transcript rows", () => {
    const cells: Cell[] = [{ id: "1", kind: "user", text: "hello" }]
    const header = <span>BANNER</span>
    const { rerender } = render(<Transcript cells={cells} header={header} />)
    expect(mockStaticRenders).toEqual([2])
    mockStaticRenders.length = 0
    rerender(<Transcript cells={cells} header={header} />)
    expect(mockStaticRenders).toEqual([])
  })

  it("renders the focused cell (accent-border branch) without dropping content", () => {
    const cells: Cell[] = [
      { id: "u1", kind: "user", text: "alpha" },
      { id: "u2", kind: "user", text: "beta" },
    ]
    // Exercises the focused-cell wrapper branch; both cells still render.
    const { container } = render(<Transcript cells={cells} focusedCellId="u2" />)
    const text = container.textContent ?? ""
    expect(text).toContain("alpha")
    expect(text).toContain("beta")
  })

  it("bounds a collapsed tool result to a preview but reveals it in verbose mode", () => {
    const cells: Cell[] = [
      {
        id: "t1",
        kind: "tool",
        callKey: "k",
        toolName: "read",
        input: { path: "f" },
        status: "done",
        result: "preview\nSECRET_FILE_BODY",
        collapsed: true,
      },
    ]
    const collapsed = render(<Transcript cells={cells} />)
    expect(collapsed.container.textContent ?? "").toContain("2 lines")
    expect(collapsed.container.textContent ?? "").not.toContain("SECRET_FILE_BODY")
    const verbose = render(<Transcript cells={cells} verbose />)
    expect(verbose.container.textContent ?? "").toContain("SECRET_FILE_BODY")
  })

  it("limits repaint replay by rendered rows while keeping complete newest cells", () => {
    const cells: Cell[] = Array.from({ length: 6 }, (_, index) => ({
      id: String(index),
      kind: "user" as const,
      text: `row-${index}`,
    }))
    const limited = limitReplayCells(cells, 6, 80, false)
    expect(limited.map((cell) => cell.id)).toEqual(["4", "5"])
    expect(limitReplayCells(cells, 0, 80, false)).toBe(cells)
  })

  it("applies the replay cap only after a repaint", () => {
    const cells: Cell[] = Array.from({ length: 6 }, (_, index) => ({
      id: String(index),
      kind: "user" as const,
      text: `row-${index}`,
    }))
    render(<Transcript cells={cells} replayMaxRows={6} />)
    expect(mockStaticRenders.at(-1)).toBe(6)
    render(<Transcript cells={cells} replayMaxRows={6} epoch={1} />)
    expect(mockStaticRenders.at(-1)).toBe(2)
  })
})
