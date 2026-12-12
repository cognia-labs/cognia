/**
 * @jest-environment jsdom
 */

import { render, screen } from "@testing-library/react"

import { SidebarRow } from "./sidebar-row"

describe("SidebarRow", () => {
  it("marks the active row as the current page and carries rest props to the button", () => {
    render(
      <SidebarRow
        active
        onClick={() => {}}
        icon={<span />}
        label="Row"
        testId="row"
        aria-expanded={true}
      />
    )
    const row = screen.getByTestId("row")
    expect(row).toHaveAttribute("aria-current", "page")
    expect(row).toHaveAttribute("aria-expanded", "true")
    expect(row).toHaveAttribute("data-active", "true")
  })

  it("can be active with the highlight off and a leading disclosure glyph", () => {
    render(
      <SidebarRow
        active
        highlight={false}
        leading={<span data-testid="leading" />}
        onClick={() => {}}
        icon={<span />}
        label="Row"
        testId="row"
      />
    )
    const row = screen.getByTestId("row")
    expect(row).toHaveAttribute("data-active", "true")
    expect(row).toContainElement(screen.getByTestId("leading"))
    // `MotionSelectionIndicator` renders nothing when inactive: no tint span.
    expect(row.querySelector(".bg-primary\\/10")).toBeNull()
  })

  it("can be active without claiming to be the current page (toggles, section headers)", () => {
    render(
      <SidebarRow
        active
        current={false}
        onClick={() => {}}
        icon={<span />}
        label="Row"
        testId="row"
      />
    )
    expect(screen.getByTestId("row")).not.toHaveAttribute("aria-current")
  })

  it("keeps a plain tab stop and runs its handler outside a roving scope", () => {
    const onClick = jest.fn()
    render(<SidebarRow onClick={onClick} icon={<span />} label="Row" testId="row" />)
    const row = screen.getByTestId("row")
    expect(row).not.toHaveAttribute("tabindex", "-1")
    expect(row).not.toHaveAttribute("aria-current")
    row.click()
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})
