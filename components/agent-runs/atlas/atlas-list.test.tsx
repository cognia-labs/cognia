/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from "@testing-library/react"

import { atlasSourceFixture, WithAtlas } from "./atlas-fixture"
import AtlasList from "./atlas-list"

const onSelect = jest.fn()
const list = (
  props: Partial<React.ComponentProps<typeof AtlasList>> = {},
  source = atlasSourceFixture()
) =>
  render(
    <WithAtlas source={source}>
      {(view) => <AtlasList {...view} narrow={false} onSelect={onSelect} {...props} />}
    </WithAtlas>
  )

beforeEach(() => onSelect.mockReset())

it("is a table with everything the drawn views say", () => {
  list()
  const [, , fix, verify] = screen.getAllByRole("row")
  expect(
    within(fix)
      .getAllByRole("cell")
      .map((cell) => cell.textContent)
  ).toEqual(["Fix the font loading", "Fix", "RRenderer", "In progress", "", "–"])
  // The heading says what is counted; the full words stay on the cell.
  expect(within(fix).getByTitle("counted when it finishes")).toHaveTextContent("–")
  expect(within(verify).getByText("Nobody yet")).toBeInTheDocument()
  expect(within(verify).getByText("Fix the font loading")).toBeInTheDocument()
})

it("selects a task once, from its name or anywhere in its row", () => {
  list({ selection: { kind: "task", id: "t1" } })
  const name = screen.getByRole("button", { name: "Reproduce the blank page" })
  expect(name).toHaveAttribute("aria-pressed", "true")
  fireEvent.click(name)
  expect(onSelect.mock.calls).toEqual([[{ kind: "task", id: "t1" }]])
  fireEvent.click(screen.getByText("Verify"))
  expect(onSelect).toHaveBeenLastCalledWith({ kind: "task", id: "t3" })
})

it("in a narrow pane is one button per task", () => {
  list({ narrow: true, kept: new Set(["t2", "t3"]) })
  const [fix, verify] = screen.getAllByRole("button")
  expect(verify).toHaveTextContent("Waiting for Fix the font loading")
  fireEvent.click(fix)
  expect(onSelect).toHaveBeenCalledWith({ kind: "task", id: "t2" })
})

it("tells an empty run from a search that found nothing", () => {
  list({ kept: new Set() })
  expect(screen.getByText("No task matches.")).toBeInTheDocument()
  list({}, atlasSourceFixture({ events: [], attempts: [] }))
  expect(screen.getByText("No tasks yet.")).toBeInTheDocument()
})
