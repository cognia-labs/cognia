/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"
import { PetCardShortcutOffer } from "./pet-card-shortcut-offer"

describe("PetCardShortcutOffer", () => {
  it("offers to set a shortcut and reports the answer", () => {
    const onAnswer = jest.fn()
    render(<PetCardShortcutOffer onAnswer={onAnswer} />)
    expect(screen.getByRole("note")).toHaveTextContent(
      "Open this card from anywhere with a shortcut."
    )
    fireEvent.click(screen.getByRole("button", { name: "Set a shortcut" }))
    fireEvent.click(screen.getByRole("button", { name: "Not now" }))
    expect(onAnswer.mock.calls).toEqual([[true], [false]])
  })
})
