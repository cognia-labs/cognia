/** @jest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react"

import { AffectedWorkDialog } from "./affected-work-dialog"

const change = (work: { queued: number; running: number; waiting: number }) => ({
  work,
  confirm: jest.fn(async () => undefined),
  dismiss: jest.fn(),
})

it("shows nothing until a change needs an answer", () => {
  render(<AffectedWorkDialog change={null} busy={false} />)
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument()
})

it("names each kind of work with its number, and leaves out what is not affected", () => {
  render(<AffectedWorkDialog change={change({ queued: 3, running: 1, waiting: 0 })} busy={false} />)
  expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
    "1 run in progress",
    "3 events waiting to run",
  ])
})

it("makes the change only on the explicit button", () => {
  const asked = change({ queued: 0, running: 0, waiting: 2 })
  render(<AffectedWorkDialog change={asked} busy={false} />)

  fireEvent.click(screen.getByRole("button", { name: "Keep the setting" }))
  expect(asked.dismiss).toHaveBeenCalledTimes(1)
  expect(asked.confirm).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole("button", { name: "Change it and drop the work" }))
  expect(asked.confirm).toHaveBeenCalledTimes(1)
})

it("takes no second answer while the change is on its way", () => {
  const asked = change({ queued: 1, running: 0, waiting: 0 })
  render(<AffectedWorkDialog change={asked} busy />)

  for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled()
  fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" })
  expect(asked.dismiss).not.toHaveBeenCalled()
})
