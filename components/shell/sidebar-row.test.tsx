/**
 * @jest-environment jsdom
 */

import type { ComponentProps } from "react"
import { render, screen } from "@testing-library/react"

import { SidebarRow } from "./sidebar-row"

const mockGroups: string[] = []
jest.mock("@/components/chat/motion/motion-reveal", () => {
  const actual = jest.requireActual<typeof import("@/components/chat/motion/motion-reveal")>(
    "@/components/chat/motion/motion-reveal"
  )
  return {
    ...actual,
    MotionSelectionIndicator: (props: ComponentProps<typeof actual.MotionSelectionIndicator>) => {
      mockGroups.push(props.groupId)
      return <actual.MotionSelectionIndicator {...props} />
    },
  }
})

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

  it("shares one travelling tint, unless a second selection asks for its own", () => {
    mockGroups.length = 0
    const row = { onClick: () => {}, icon: <span />, label: "Row" }
    render(
      <>
        <SidebarRow {...row} testId="a" active />
        <SidebarRow {...row} testId="b" />
        <SidebarRow {...row} testId="c" active highlightGroup="views" />
      </>
    )
    expect(mockGroups[0]).toBe(mockGroups[1])
    expect(mockGroups[2]).toBe("views")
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
