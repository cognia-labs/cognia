import { fireEvent, render, screen } from "@testing-library/react"
import { PetFigureBadge, PetFigureBubble, petFigureBadgeLabel } from "./pet-figure-unread"

const reply = (at: number, text = "All done.") => ({ count: 1, reply: { at, text } })

describe("PetFigureBadge", () => {
  it("caps the count and names it for assistive tech", () => {
    expect(petFigureBadgeLabel(1)).toBe("1")
    expect(petFigureBadgeLabel(9)).toBe("9")
    expect(petFigureBadgeLabel(10)).toBe("9+")
    render(<PetFigureBadge count={12} />)
    const badge = screen.getByTestId("pet-figure-badge")
    expect(badge).toHaveTextContent("9+")
    expect(badge).toHaveAttribute("aria-label", "12 unread messages from your pet")
  })

  it("draws nothing without unread messages", () => {
    const { container } = render(<PetFigureBadge count={0} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe("PetFigureBubble", () => {
  it("opens the pet conversation", () => {
    const onOpen = jest.fn()
    render(<PetFigureBubble unread={reply(1)} resting={false} onOpen={onOpen} />)
    expect(screen.getByTestId("pet-figure-bubble")).toHaveTextContent("All done.")
    fireEvent.click(screen.getByRole("button", { name: "Open the pet conversation" }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it("stays put away until a newer message arrives", () => {
    const { rerender } = render(
      <PetFigureBubble unread={reply(1)} resting={false} onOpen={jest.fn()} />
    )
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(screen.queryByTestId("pet-figure-bubble")).toBeNull()
    rerender(
      <PetFigureBubble unread={{ ...reply(1), count: 2 }} resting={false} onOpen={jest.fn()} />
    )
    expect(screen.queryByTestId("pet-figure-bubble")).toBeNull()
    rerender(
      <PetFigureBubble unread={reply(2, "And one more.")} resting={false} onOpen={jest.fn()} />
    )
    expect(screen.getByTestId("pet-figure-bubble")).toHaveTextContent("And one more.")
  })

  it("waits during do not disturb and without a preview", () => {
    const { container, rerender } = render(
      <PetFigureBubble unread={reply(1)} resting onOpen={jest.fn()} />
    )
    expect(container).toBeEmptyDOMElement()
    rerender(
      <PetFigureBubble unread={{ count: 3, reply: null }} resting={false} onOpen={jest.fn()} />
    )
    expect(container).toBeEmptyDOMElement()
  })
})
