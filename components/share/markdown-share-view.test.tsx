import { render, screen } from "@testing-library/react"
import MarkdownText from "./markdown-share-view"

it("reads the global message display defaults for a visitor", () => {
  render(<MarkdownText text={"# Title\n\nbody"} />)
  expect(screen.getByRole("article")).toHaveAttribute("data-body-font", "sans")
  expect(screen.getByText("body")).toBeInTheDocument()
})
