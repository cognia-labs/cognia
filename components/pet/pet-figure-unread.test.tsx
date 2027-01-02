import { act, fireEvent, render, screen } from "@testing-library/react"
import { PetFigureBadge, PetFigureBubble, petFigureBadgeLabel } from "./pet-figure-unread"

const reply = (at: number, text = "All done.") => ({ count: 1, reply: { at, text } })

describe("PetFigureBadge", () => {
  it("caps the count and names it for assistive tech", () => {
    expect(petFigureBadgeLabel(1)).toBe("1")
    expect(petFigureBadgeLabel(9)).toBe("9")
    expect(petFigureBadgeLabel(10)).toBe("9+")
    const onOpen = jest.fn()
    render(<PetFigureBadge count={12} onOpen={onOpen} />)
    const badge = screen.getByTestId("pet-figure-badge")
    expect(badge).toHaveTextContent("9+")
    expect(badge).toHaveAttribute("aria-label", "12 unread messages from your pet")
    fireEvent.click(screen.getByRole("button", { name: "12 unread messages from your pet" }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it("draws nothing without unread messages", () => {
    const { container } = render(<PetFigureBadge count={0} onOpen={jest.fn()} />)
    expect(container).toBeEmptyDOMElement()
  })
})

describe("PetFigureBubble", () => {
  afterEach(() => jest.useRealTimers())

  it("fades one preview line, restarting only for a different message", () => {
    jest.useFakeTimers()
    const bubble = (messageId: string) => (
      <PetFigureBubble
        unread={{ ...reply(1), target: { conversationId: "c", messageId } }}
        resting={false}
        onOpen={jest.fn()}
      />
    )
    const { rerender } = render(bubble("a"))
    expect(screen.getByText("All done.")).toHaveClass("truncate")
    act(() => jest.advanceTimersByTime(4500))
    rerender(bubble("b"))
    act(() => jest.advanceTimersByTime(1000))
    expect(screen.getByText("All done.")).toBeVisible()
    rerender(bubble("b"))
    act(() => jest.advanceTimersByTime(4000))
    expect(screen.getByTestId("pet-figure-bubble")).toHaveClass("opacity-0")
    act(() => jest.advanceTimersByTime(200))
    expect(screen.queryByText("All done.")).toBeNull()
    rerender(bubble("c"))
    expect(screen.getByText("All done.")).toBeVisible()
  })
  it("opens the pet card", () => {
    const onOpen = jest.fn()
    render(<PetFigureBubble unread={reply(1)} resting={false} onOpen={onOpen} />)
    expect(screen.getByTestId("pet-figure-bubble")).toHaveTextContent("All done.")
    fireEvent.click(screen.getByRole("button", { name: "Open the pet card" }))
    expect(onOpen).toHaveBeenCalledTimes(1)
  })

  it("does not leave a transparent button after do not disturb interrupted a fade", () => {
    jest.useFakeTimers()
    const bubble = (resting: boolean) => (
      <PetFigureBubble unread={reply(1)} resting={resting} onOpen={jest.fn()} />
    )
    const { rerender } = render(bubble(false))
    act(() => jest.advanceTimersByTime(5010))
    rerender(bubble(true))
    rerender(bubble(false))
    expect(screen.getByTestId("pet-figure-bubble")).not.toHaveClass("opacity-0")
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
