import React from "react"
import { render } from "@testing-library/react"

const mockStaticRenders: number[] = []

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
      return <>{items.map((item) => children(item))}</>
    },
  }
})

import { limitReplayCells, Transcript } from "./Transcript"
import type { Cell } from "../state/types"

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

  it("renders cells in live mode without the header (fullscreen viewport)", () => {
    const cells: Cell[] = [
      { id: "1", kind: "user", text: "question" },
      { id: "2", kind: "assistant", raw: "answer" },
    ]
    const { container } = render(
      <Transcript cells={cells} header={<span>BANNER</span>} mode="live" />
    )
    const text = container.textContent ?? ""
    expect(text).toContain("question")
    expect(text).toContain("answer")
    // Live mode owns no header — the fullscreen banner is fixed separately.
    expect(text).not.toContain("BANNER")
  })

  it("shows only the result preview unless live mode is verbose", () => {
    const cells: Cell[] = [
      {
        id: "t1",
        kind: "tool",
        callKey: "k",
        toolName: "read",
        input: { path: "f" },
        status: "done",
        result: "preview\nLIVE_SECRET_BODY",
        collapsed: true,
      },
    ]
    const collapsed = render(<Transcript cells={cells} mode="live" />)
    // A read is a context tool: the header counts the result instead of echoing
    // the file's first line, and the body stays hidden until verbose.
    expect(collapsed.container.textContent ?? "").toContain("2 lines")
    expect(collapsed.container.textContent ?? "").not.toContain("preview")
    expect(collapsed.container.textContent ?? "").not.toContain("LIVE_SECRET_BODY")
    const verbose = render(<Transcript cells={cells} mode="live" verbose />)
    expect(verbose.container.textContent ?? "").toContain("LIVE_SECRET_BODY")
  })

  it("folds a burst of completed context tools into one summary row in live mode", () => {
    const ctx = (id: string, toolName: string): Cell => ({
      id,
      kind: "tool",
      callKey: id,
      toolName,
      input: {},
      status: "done",
      result: "x",
      collapsed: true,
    })
    const cells: Cell[] = [ctx("1", "read"), ctx("2", "grep"), ctx("3", "read")]
    const { container } = render(<Transcript cells={cells} mode="live" />)
    const text = container.textContent ?? ""
    // One summary line instead of three cards.
    expect(text).toContain("⚙ 2 reads, 1 search")
    // Verbose keeps them individual (no fold).
    const verbose = render(<Transcript cells={cells} mode="live" verbose />)
    expect(verbose.container.textContent ?? "").not.toContain("⚙")
  })

  it("reports every cell height and unfolds context runs while measuring (find active)", () => {
    const ctx = (id: string, toolName: string): Cell => ({
      id,
      kind: "tool",
      callKey: id,
      toolName,
      input: {},
      status: "done",
      result: "x",
      collapsed: true,
    })
    const cells: Cell[] = [ctx("1", "read"), ctx("2", "grep"), ctx("3", "read")]
    const onCellHeight = jest.fn()
    const { container } = render(
      <Transcript cells={cells} mode="live" measuring onCellHeight={onCellHeight} />
    )
    // Measuring disables the context fold so each cell stays addressable.
    expect(container.textContent ?? "").not.toContain("⚙")
    // Every cell reports a height for the cursor's row map.
    expect(onCellHeight.mock.calls.map((c) => c[0]).sort()).toEqual(["1", "2", "3"])
  })

  it("renders the focused cell (accent-border branch) without dropping content", () => {
    const cells: Cell[] = [
      { id: "u1", kind: "user", text: "alpha" },
      { id: "u2", kind: "user", text: "beta" },
    ]
    // Exercises the focused-cell wrapper branch; both cells still render.
    const { container } = render(<Transcript cells={cells} mode="live" focusedCellId="u2" />)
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

  it("shows the find hit inside collapsed tool output only while that cell holds the match", () => {
    const tool: Cell = {
      id: "t1",
      kind: "tool",
      callKey: "k",
      toolName: "read",
      input: { path: "f" },
      status: "done",
      result: "preview\nhiddenWord",
      collapsed: true,
    }
    const cells: Cell[] = [tool, { id: "u1", kind: "user", text: "other" }]
    const view = render(
      <Transcript cells={cells} mode="live" measuring focusedCellId="t1" revealCellId="t1" />
    )
    expect(view.container.textContent ?? "").toContain("hiddenWord")
    view.rerender(
      <Transcript cells={cells} mode="live" measuring focusedCellId="u1" revealCellId="u1" />
    )
    expect(view.container.textContent ?? "").not.toContain("hiddenWord")
    expect(tool.kind === "tool" && tool.collapsed).toBe(true)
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

it("shows context targets and restores an individually expanded call", () => {
  const cells: Cell[] = ["a.ts", "b.ts"].map((path, i) => ({
    id: String(i),
    kind: "tool",
    callKey: String(i),
    toolName: "read",
    input: { path },
    status: "done",
    collapsed: true,
    result: "file body",
  }))
  const { container, rerender } = render(<Transcript cells={cells} mode="live" columns={40} />)
  expect(container.textContent).toContain("Read: a.ts")
  expect(container.textContent).toContain("Read: b.ts")
  rerender(<Transcript cells={cells.map((cell) => ({ ...cell, collapsed: false }))} mode="live" />)
  expect(container.textContent).not.toContain("⚙")
  expect(container.textContent).toContain("file body")
})
