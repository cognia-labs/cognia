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
