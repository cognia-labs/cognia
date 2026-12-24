/** @jest-environment jsdom */
import { createRef } from "react"
import { fireEvent, render, screen } from "@testing-library/react"

import { RunDock } from "./run-dock"

const questions = [
  { id: "a", title: "Recovery required", content: <input aria-label="Host" /> },
  { id: "b", title: "Run Bash", content: <p>rm -rf build</p> },
]

it("takes no room when there is nothing to answer or say", () => {
  const { container } = render(<RunDock />)
  expect(container).toBeEmptyDOMElement()
})

it("shows every open question, and can be reached from elsewhere", () => {
  const ref = createRef<HTMLDivElement>()
  render(<RunDock ref={ref} questions={questions} />)
  expect(screen.getByRole("region", { name: "Waiting for your answer" })).toBe(ref.current)
  expect(screen.getByLabelText("Host")).toBeVisible()
  expect(screen.getByText("rm -rf build")).toBeVisible()
  ref.current!.focus()
  expect(ref.current).toHaveFocus()
})

it("folds to one line that says what waits, and keeps what was typed", () => {
  const onCollapsed = jest.fn()
  const { rerender } = render(<RunDock questions={questions} onCollapsed={onCollapsed} />)
  fireEvent.change(screen.getByLabelText("Host"), { target: { value: "studio" } })
  fireEvent.click(screen.getByRole("button", { name: "Collapse", expanded: true }))
  expect(onCollapsed).toHaveBeenCalledWith(true)

  rerender(<RunDock questions={questions} collapsed onCollapsed={onCollapsed} />)
  expect(screen.getByText("Recovery required")).toBeVisible()
  expect(screen.getByText("1 more")).toBeVisible()
  expect(screen.getByLabelText("Host")).not.toBeVisible()
  fireEvent.click(screen.getByRole("button", { name: "Expand", expanded: false }))
  expect(onCollapsed).toHaveBeenLastCalledWith(false)

  rerender(<RunDock questions={questions} onCollapsed={onCollapsed} />)
  expect(screen.getByLabelText("Host")).toHaveValue("studio")
})

it("is the box to talk to the run when nothing is asked", () => {
  render(<RunDock composer={<input aria-label="Steer" />} receipt={<p role="status">Queued</p>} />)
  expect(screen.getByRole("region", { name: "Talk to this run" })).toBeInTheDocument()
  expect(screen.getByRole("status")).toHaveTextContent("Queued")
  expect(screen.getByLabelText("Steer")).toBeVisible()
  expect(screen.queryByRole("button")).not.toBeInTheDocument()
})
