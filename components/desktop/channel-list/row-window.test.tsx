/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen } from "@testing-library/react"

import { RowRunList, RowWindow, useRowsWindowed, type RowRun } from "./row-window"

const VIEWPORT = 600
const ROW = 36
const GAP = 2

/** jsdom lays nothing out: give the viewport, the rows and the lists their sizes. */
const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")!
const originalClient = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")!
let headerHeight = 0
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.dataset.index !== undefined) return ROW
      return Number.parseFloat(this.style.height) || 0
    },
  })
  Object.defineProperty(Element.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset.slot === "scroll-area-viewport" ? VIEWPORT : 0
    },
  })
  Object.defineProperty(HTMLElement.prototype, "offsetParent", {
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset.rowRun !== undefined ? screen.getByTestId("root").firstElementChild : null
    },
  })
  // Scrolling moves the content, not the viewport.
  jest.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element
  ) {
    const viewport = this.parentElement?.closest("[data-slot=scroll-area-viewport]")
    return { top: viewport ? -viewport.scrollTop : 0 } as DOMRect
  })
  // Lists one under the other, each below a header.
  Object.defineProperty(HTMLElement.prototype, "offsetTop", {
    configurable: true,
    get(this: HTMLElement) {
      if (this.dataset.rowRun === undefined) return 0
      const lists = [...document.querySelectorAll<HTMLElement>("[data-row-run]")]
      let top = headerHeight
      for (const list of lists) {
        if (list === this) return top
        top += list.offsetHeight + headerHeight
      }
      return top
    },
  })
})
afterAll(() => {
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", original)
  Object.defineProperty(Element.prototype, "clientHeight", originalClient)
  Reflect.deleteProperty(HTMLElement.prototype, "offsetParent")
  Reflect.deleteProperty(HTMLElement.prototype, "offsetTop")
  jest.restoreAllMocks()
})
beforeEach(() => {
  headerHeight = 0
})

const makeRuns = (count: number, size: number): RowRun[] =>
  Array.from({ length: count }, (_, run) => ({
    key: `run-${run}`,
    ids: Array.from({ length: size }, (_, row) => `${run}-${row}`),
  }))

const NONE: readonly string[] = []

function WindowedFlag() {
  return <span data-testid="flag">{String(useRowsWindowed())}</span>
}

function List({
  runs,
  enabled = true,
  pinnedIds = NONE,
  estimate = ROW,
  drawn = runs,
}: {
  runs: readonly RowRun[]
  enabled?: boolean
  pinnedIds?: readonly string[]
  estimate?: number
  /** Lists on the page, when a closing section still has one. */
  drawn?: readonly RowRun[]
}) {
  return (
    <div data-slot="scroll-area-viewport" data-testid="viewport">
      <div data-testid="root">
        <RowWindow runs={runs} enabled={enabled} pinnedIds={pinnedIds} estimateRowSize={estimate}>
          <WindowedFlag />
          {drawn.map((run) => (
            <section key={run.key}>
              <h2>{run.key}</h2>
              <RowRunList
                runKey={run.key}
                rows={run.ids}
                empty={<li>empty</li>}
                renderRow={(id, placement) => (
                  <li
                    key={id}
                    ref={placement?.nodeRef}
                    style={placement?.nodeStyle}
                    data-index={placement?.virtualIndex}
                    data-testid={`row-${id}`}
                  >
                    <button>{id}</button>
                  </li>
                )}
              />
            </section>
          ))}
        </RowWindow>
      </div>
    </div>
  )
}

const mounted = () => screen.queryAllByRole("listitem").map((row) => row.textContent)
function scrollTo(top: number) {
  const viewport = screen.getByTestId("viewport")
  act(() => {
    viewport.scrollTop = top
    fireEvent.scroll(viewport)
  })
}
const runHeight = (rows: number) => rows * ROW + (rows - 1) * GAP

describe("RowWindow", () => {
  it("mounts what is near the viewport however the rows are split into sections", () => {
    // Five folders of 200 each stayed under a per-section threshold and mounted
    // all thousand rows; a hundred folders of ten did the same tenfold.
    for (const [count, size] of [
      [1, 1000],
      [5, 200],
      [100, 10],
    ]) {
      const { unmount } = render(<List runs={makeRuns(count, size)} />)
      expect(mounted().length).toBeGreaterThan(VIEWPORT / (ROW + GAP))
      expect(mounted().length).toBeLessThan(40)
      expect(mounted()[0]).toBe("0-0")
      unmount()
    }
  })

  it("keeps every section's full height and its header, mounted rows or not", () => {
    render(<List runs={makeRuns(5, 200)} />)
    const lists = screen.getAllByTestId("channel-list-virtual-rows")
    expect(lists).toHaveLength(5)
    for (const list of lists) expect(list).toHaveStyle({ height: `${runHeight(200)}px` })
    expect(screen.getAllByRole("heading")).toHaveLength(5)
    expect(lists[4]).toBeEmptyDOMElement()
  })

  it("follows the scroll across sections, placing each row in its own list", () => {
    render(<List runs={makeRuns(5, 200)} />)
    // Halfway down the third list, past its two neighbours above.
    scrollTo(2 * (runHeight(200) + 2 * GAP) + 100 * (ROW + GAP))
    const rows = mounted()
    expect(rows).toContain("2-100")
    expect(rows).not.toContain("0-0")
    expect(rows.length).toBeLessThan(40)
    expect(screen.getByTestId("row-2-100")).toHaveStyle({
      position: "absolute",
      top: `${100 * (ROW + GAP)}px`,
    })
    expect(screen.getByTestId("row-2-100").closest("section")).toHaveTextContent("run-2")
  })

  it("reads the headers between the lists into the window", () => {
    headerHeight = 400
    render(<List runs={makeRuns(5, 200)} />)
    // Without them the window would sit four headers further down the list.
    scrollTo(4 * runHeight(200) + 5 * headerHeight)
    expect(mounted()).toContain("4-0")
    expect(mounted()).not.toContain("4-60")
  })

  it("does not move the list when it first measures headers above the viewport", () => {
    headerHeight = 400
    const runs = makeRuns(5, 200)
    const { rerender } = render(<List runs={runs} enabled={false} />)
    const top = 3 * (runHeight(200) + headerHeight)
    const scrolled = jest.fn()
    screen.getByTestId("viewport").scrollTo = scrolled as never
    scrollTo(top)
    rerender(<List runs={runs} />)
    expect(screen.getByTestId("viewport").scrollTop).toBe(top)
    expect(scrolled).not.toHaveBeenCalled()
    expect(mounted()).toContain("3-0")
  })

  it("keeps pinned rows mounted, in place and in order", () => {
    render(<List runs={makeRuns(5, 200)} pinnedIds={["0-3", "4-199", "gone"]} />)
    scrollTo(2 * (runHeight(200) + 2 * GAP) + 100 * (ROW + GAP))
    const rows = mounted()
    expect(rows[0]).toBe("0-3")
    expect(rows[rows.length - 1]).toBe("4-199")
    expect(screen.getByTestId("row-4-199")).toHaveStyle({ top: `${199 * (ROW + GAP)}px` })
    expect(rows.length).toBeLessThan(42)
  })

  it.each([
    ["focused", (button: HTMLElement) => act(() => button.focus())],
    ["pressed", (button: HTMLElement) => fireEvent.pointerDown(button)],
  ])("keeps the row last %s, so scrolling away drops nothing it holds", (_name, hold) => {
    render(<List runs={makeRuns(5, 200)} />)
    hold(screen.getByRole("button", { name: "0-5" }))
    const held = screen.getByTestId("row-0-5")
    scrollTo(5000)
    expect(screen.queryByTestId("row-0-4")).toBeNull()
    expect(screen.getByTestId("row-0-5")).toBe(held)
    // Another row takes its place.
    const other = mounted().find((id) => id !== "0-5")!
    hold(screen.getByRole("button", { name: other }))
    scrollTo(20000)
    expect(screen.queryByTestId("row-0-5")).toBeNull()
    expect(screen.getByTestId(`row-${other}`)).toBeInTheDocument()
  })

  it("draws a short list in flow and keeps its rows when it grows past the limit", () => {
    const short = makeRuns(1, 20)
    const { rerender } = render(<List runs={short} enabled={false} />)
    expect(screen.getByTestId("flag")).toHaveTextContent("false")
    expect(mounted()).toHaveLength(20)
    expect(screen.queryByTestId("channel-list-virtual-rows")).toBeNull()
    const first = screen.getByTestId("row-0-0")
    expect(first).not.toHaveAttribute("style")

    rerender(<List runs={makeRuns(1, 400)} />)
    expect(screen.getByTestId("flag")).toHaveTextContent("true")
    expect(screen.getByTestId("row-0-0")).toBe(first)
    expect(mounted().length).toBeLessThan(40)
  })

  it("draws no rows for a section that has just closed, and an empty one's own words", () => {
    const [open, closed] = makeRuns(2, 200)
    const empty: RowRun = { key: "empty", ids: [] }
    render(<List runs={[open]} drawn={[open, closed, empty]} />)
    expect(screen.getByText("run-1").closest("section")!.querySelectorAll("li")).toHaveLength(0)
    expect(screen.getByText("empty", { selector: "li" })).toBeInTheDocument()
  })

  it("sizes the rows out of sight again when their height changes", () => {
    const runs = makeRuns(1, 400)
    const { rerender } = render(<List runs={runs} />)
    rerender(<List runs={runs} estimate={54} />)
    // The mounted ones are still drawn at 36, the rest take the new estimate.
    expect(screen.getByTestId("row-0-1")).toHaveStyle({ top: `${ROW + GAP}px` })
    const height = Number.parseFloat(screen.getByTestId("channel-list-virtual-rows").style.height)
    expect(height).toBeGreaterThan(350 * 54)
  })
})
