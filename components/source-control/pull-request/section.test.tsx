import { render, screen } from "@testing-library/react"
import { PullRequestSection } from "./section"

it("heads its part with a name, a count worth telling, and what can be added", () => {
  const { rerender } = render(
    <PullRequestSection title="Checks" count={3} aside={<button>Add</button>} testId="part">
      body
    </PullRequestSection>
  )
  expect(screen.getByRole("heading", { name: "Checks" })).toBeInTheDocument()
  expect(screen.getByTestId("part")).toHaveTextContent("Checks3Addbody")
  rerender(
    <PullRequestSection title="Checks" count={0} testId="part">
      body
    </PullRequestSection>
  )
  expect(screen.getByTestId("part")).toHaveTextContent(/^Checksbody$/)
})
