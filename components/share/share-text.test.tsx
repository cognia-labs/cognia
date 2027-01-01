import { render, screen } from "@testing-library/react"
import { ShareText } from "./share-text"

it("keeps plain text literal and uses only the supplied heading", () => {
  const text = "<b>content</b>\nSecond line"
  const view = render(<ShareText text={text} title="Transcript" />)
  expect(screen.getByRole("heading", { name: "Transcript" })).toBeVisible()
  expect(view.container.querySelector("pre")?.textContent).toBe(text)
  expect(view.container.querySelector("b")).toBeNull()
  view.rerender(<ShareText text={text} />)
  expect(screen.queryByRole("heading")).toBeNull()
})
