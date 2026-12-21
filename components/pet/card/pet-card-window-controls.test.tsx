/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"
import { PetCardWindowControls } from "./pet-card-window-controls"

function controls(pinned: boolean) {
  return { pinned, setPinned: jest.fn(), collapse: jest.fn() }
}

describe("PetCardWindowControls", () => {
  it("pins an unpinned card", () => {
    const window = controls(false)
    render(<PetCardWindowControls window={window} />)
    const pin = screen.getByTestId("pet-card-pin")
    expect(pin).toHaveAttribute("aria-pressed", "false")
    expect(pin).toHaveAccessibleName("Keep on top")
    fireEvent.click(pin)
    expect(window.setPinned).toHaveBeenCalledWith(true)
  })

  it("unpins a pinned card", () => {
    const window = controls(true)
    render(<PetCardWindowControls window={window} />)
    const pin = screen.getByTestId("pet-card-pin")
    expect(pin).toHaveAttribute("aria-pressed", "true")
    expect(pin).toHaveAccessibleName("Stop keeping on top")
    fireEvent.click(pin)
    expect(window.setPinned).toHaveBeenCalledWith(false)
  })

  it("collapses the card", () => {
    const window = controls(false)
    render(<PetCardWindowControls window={window} />)
    fireEvent.click(screen.getByTestId("pet-card-collapse"))
    expect(window.collapse).toHaveBeenCalledTimes(1)
  })
})
