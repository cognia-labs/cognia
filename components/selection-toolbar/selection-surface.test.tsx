/**
 * @jest-environment jsdom
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createRef } from "react"
import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("motion/react", () => jest.requireActual("../../__mocks__/motion-react.js"))

import { SELECTION_SHADOW_PAD } from "@/lib/tauri/selection-toolbar"
import {
  SELECTION_ELEVATION,
  SELECTION_GLASS_TINT,
  SelectionListItem,
  SelectionListPanel,
  type SelectionListPanelProps,
} from "./selection-surface"

const ROWS = ["One", "Two", "Three"]

function panel(props: Partial<SelectionListPanelProps> = {}, rows: readonly string[] = ROWS) {
  return (
    <SelectionListPanel
      containerRef={createRef<HTMLElement>()}
      placement="above"
      reduceMotion={false}
      label="More"
      {...props}
    >
      {rows.map((label) => (
        <SelectionListItem key={label} label={label} onClick={jest.fn()} />
      ))}
    </SelectionListPanel>
  )
}

const row = (name: string) => screen.getByRole("menuitem", { name })
const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })

describe("SelectionListPanel", () => {
  it("hands Rust its own hit rect, so a click inside is not a click away", () => {
    const containerRef = createRef<HTMLElement>()
    render(panel({ containerRef }))
    expect(containerRef.current).toContainElement(screen.getByRole("menu", { name: "More" }))
  })

  it("lands on the row the caller names, and on the first when there is none", () => {
    render(panel({ focusIndex: 1 }))
    expect(row("Two")).toHaveFocus()
  })

  it("lands again when it turns a page, and not when it only re-renders", () => {
    const { rerender } = render(panel({ pageKey: "a" }))
    press("End")
    rerender(panel({ pageKey: "a", focusIndex: 1 }))
    expect(row("Three")).toHaveFocus()
    rerender(panel({ pageKey: "b", focusIndex: 1 }, ["Back", "Improve"]))
    expect(row("Improve")).toHaveFocus()
  })

  it.each([
    ["ArrowDown", "Two"],
    ["ArrowUp", "Three"],
    ["End", "Three"],
    ["Home", "One"],
  ])("moves with %s and wraps", (key, name) => {
    render(panel())
    press(key)
    expect(row(name)).toHaveFocus()
  })

  it("keeps its one tab stop on the row that has the focus (ST43)", () => {
    render(panel())
    press("ArrowDown")
    const stops = screen.getAllByRole("menuitem").filter((item) => item.tabIndex === 0)
    expect(stops).toEqual([row("Two")])
  })

  it("has one current row, which a pointer takes over only by moving", () => {
    render(panel())
    const current = () => screen.getAllByRole("menuitem").filter((i) => i.matches("[data-current]"))
    expect(current()).toEqual([row("One")])
    // The menu opened under a pointer that has not moved since.
    fireEvent.pointerEnter(row("Three"))
    expect(current()).toEqual([row("One")])
    fireEvent.pointerMove(row("Three"))
    expect(current()).toEqual([row("Three")])
    expect(row("Three")).toHaveFocus()
    press("ArrowUp")
    expect(current()).toEqual([row("Two")])
  })

  it("leaves every other key to the browser, Escape to the view", () => {
    render(panel())
    for (const key of ["Escape", "a", "Tab"]) {
      expect(press(key)).toBe(true)
      expect(row("One")).toHaveFocus()
    }
  })

  it("declares the tier and carries its glass tint inline", () => {
    render(panel())
    const menu = screen.getByRole("menu")
    expect(menu).toHaveAttribute("data-surface-layer", "overlay")
    expect(menu.style.getPropertyValue("--surface-bg")).toBe(
      (SELECTION_GLASS_TINT as Record<string, string>)["--surface-bg"]
    )
  })
})

describe("SelectionListItem", () => {
  it("is a command unless it is one of several values", () => {
    render(
      <>
        <SelectionListItem label="Search" onClick={jest.fn()} />
        <SelectionListItem label="English" selected onClick={jest.fn()} />
        <SelectionListItem label="Japanese" selected={false} onClick={jest.fn()} />
      </>
    )
    expect(row("Search")).not.toHaveAttribute("aria-checked")
    expect(screen.getByRole("menuitemradio", { name: "English" })).toBeChecked()
    expect(screen.getByRole("menuitemradio", { name: "Japanese" })).not.toBeChecked()
  })

  it("says what it opens and where it leads", () => {
    render(<SelectionListItem label="Rewrite" description="Runs now" hasMenu onClick={jest.fn()} />)
    expect(row("Rewrite")).toHaveAttribute("aria-haspopup", "menu")
    expect(row("Rewrite")).toHaveAccessibleDescription("Runs now")
  })

  it("fires once per click", () => {
    const onClick = jest.fn()
    render(<SelectionListItem label="Search" onClick={onClick} />)
    fireEvent.click(row("Search"))
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

// A shadow that reaches past the window is cut off there and shows as an edge.
it("casts a shadow that ends inside the window", () => {
  const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8")
  const value = css.match(new RegExp(`--elevation-${SELECTION_ELEVATION}: ([^;]+);`))![1]
  const layers = [...value.matchAll(/(-?\d+)(?:px)? (-?\d+)px (\d+)px (-?\d+)px/g)]
  expect(layers).not.toHaveLength(0)
  for (const [, x, y, blur, spread] of layers) {
    const reach = Math.max(Math.abs(Number(x)), Math.abs(Number(y))) + Number(blur) + Number(spread)
    expect(reach).toBeLessThanOrEqual(SELECTION_SHADOW_PAD)
  }
})
