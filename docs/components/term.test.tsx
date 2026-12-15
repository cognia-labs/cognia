/** @jest-environment jsdom */
import { render, screen, fireEvent } from "@testing-library/react"
import { Term } from "./term"

it("omits undefined tips and never nests a tab stop in a link", () => {
  const { rerender } = render(<Term>API</Term>)
  fireEvent.mouseEnter(screen.getByText("API"))
  expect(screen.queryByRole("tooltip")).toBeNull()
  rerender(
    <Term def="Protocol" href="/api">
      API
    </Term>
  )
  const link = screen.getByRole("link")
  expect(link.querySelector("[tabindex]")).toBeNull()
  expect(link).not.toHaveAttribute("aria-describedby")
  fireEvent.focus(link)
  expect(link).toHaveAttribute("aria-describedby", screen.getByRole("tooltip").id)
  fireEvent.blur(link)
  expect(screen.queryByRole("tooltip")).toBeNull()
  expect(link).not.toHaveAttribute("aria-describedby")
})
