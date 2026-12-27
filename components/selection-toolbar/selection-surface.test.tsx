/**
 * @jest-environment jsdom
 */
import { createRef } from "react"
import { fireEvent, render, screen } from "@testing-library/react"

jest.mock("motion/react", () => jest.requireActual("../../__mocks__/motion-react.js"))

import {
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
