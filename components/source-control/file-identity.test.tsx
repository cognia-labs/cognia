/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { FileIdentity } from "./file-identity"

it("names the file, its folder and how much it changes", () => {
  render(<FileIdentity path="src/lib/limits.ts" added={3} removed={1} />)
  const identity = screen.getByTestId("diff-file-identity")
  expect(identity).toHaveTextContent("limits.ts")
  expect(identity).toHaveTextContent("src/lib")
  expect(identity).toHaveAttribute("title", "src/lib/limits.ts")
  expect(screen.getByTestId("diff-file-stats")).toHaveTextContent("+3 −1")
})

it("leaves out what there is not: no folder at the root, no counts without a diff", () => {
  render(<FileIdentity path="README.md" />)
  expect(screen.getByTestId("diff-file-identity")).toHaveTextContent(/^README\.md$/)
  expect(screen.queryByTestId("diff-file-stats")).not.toBeInTheDocument()
})
