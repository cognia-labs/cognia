/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"

import { DecisionDeck } from "./decision-deck"

it("says what is asked, holds the fields and submits them as a form", () => {
  const onSubmit = jest.fn()
  render(
    <DecisionDeck
      title="Budget extension"
      description="The token budget is used up."
      onSubmit={onSubmit}
      actions={<button type="submit">Grant</button>}
      data-testid="deck"
    >
      <input aria-label="Extra tokens" />
    </DecisionDeck>
  )
  const form = screen.getByRole("form", { name: "Budget extension" })
  expect(form).toBe(screen.getByTestId("deck"))
  expect(within(form).getByRole("heading", { level: 3 })).toHaveTextContent("Budget extension")
  expect(within(form).getByLabelText("Extra tokens")).toBeVisible()
  fireEvent.click(within(form).getByRole("button", { name: "Grant" }))
  expect(onSubmit).toHaveBeenCalledTimes(1)
})

it("is a plain region when the answer is only a verb, with a word on what it is about", () => {
  render(<DecisionDeck title="Publish repair" badge={{ label: "High risk", tone: "danger" }} />)
  const region = screen.getByRole("region", { name: "Publish repair" })
  expect(within(region).getByText("High risk")).toHaveAttribute("data-tone", "danger")
  expect(within(region).queryByRole("button")).not.toBeInTheDocument()
})
