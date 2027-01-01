import { fireEvent, render, screen } from "@testing-library/react"
import { PullRequestChecks } from "./pull-request-checks"
import { aCheck } from "./test-fixtures"

it("lists what failed or runs, and folds what is settled", () => {
  render(
    <PullRequestChecks
      checks={[
        aCheck({ name: "e2e", state: "failed", required: true }),
        aCheck({ name: "deploy", group: null, state: "running", url: null }),
        aCheck({ name: "lint" }),
        aCheck({ name: "docs", state: "skipped" }),
      ]}
    />
  )
  const rows = screen.getAllByTestId("pull-request-check")
  expect(rows.map((row) => row.textContent)).toEqual(["CI / e2eRequired · Failed", "deployRunning"])
  expect(screen.getByRole("link", { name: "CI / e2e" })).toHaveAttribute("href", "https://ci/test")
  expect(screen.queryByRole("link", { name: "deploy" })).toBeNull()

  const fold = screen.getByTestId("pull-request-checks-settled")
  expect(fold).toHaveTextContent("2 checks passed or skipped")
  fireEvent.click(fold)
  expect(fold).toHaveAttribute("aria-expanded", "true")
  expect(screen.getAllByTestId("pull-request-check")).toHaveLength(4)
})

it("tells no checks from checks that may not be read", () => {
  const { rerender } = render(<PullRequestChecks checks={[]} />)
  expect(screen.getByText("No checks ran on this commit.")).toBeInTheDocument()
  rerender(<PullRequestChecks checks={null} />)
  expect(screen.getByText(/may not read checks/)).toBeInTheDocument()
})
