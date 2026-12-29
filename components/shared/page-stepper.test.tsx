/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { PageStepper } from "./page-stepper"

it("moves one page at a time and stops at both ends", () => {
  const onPage = jest.fn()
  const props = { pageCount: 3, onPage, previous: "Back", next: "More", summary: "page" }
  const { rerender } = render(<PageStepper {...props} page={0} />)
  expect(screen.getByRole("button", { name: "Back" })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: "More" }))
  expect(onPage).toHaveBeenLastCalledWith(1)

  rerender(<PageStepper {...props} page={2} />)
  expect(screen.getByRole("button", { name: "More" })).toBeDisabled()
  fireEvent.click(screen.getByRole("button", { name: "Back" }))
  expect(onPage).toHaveBeenLastCalledWith(1)
})
