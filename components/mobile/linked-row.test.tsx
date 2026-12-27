/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react"

import { LinkedNotice, LinkedRow, linkedFirst } from "./linked-row"

describe("LinkedRow", () => {
  const scrollIntoView = jest.fn()
  beforeEach(() => {
    scrollIntoView.mockClear()
    Element.prototype.scrollIntoView = scrollIntoView
  })

  it("marks the row a link named and brings it into view once", () => {
    const view = render(<LinkedRow linked>row</LinkedRow>)
    expect(screen.getByText("row")).toHaveAttribute("aria-current", "true")
    view.rerender(<LinkedRow linked>row</LinkedRow>)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
  })

  it("leaves the others as they are", () => {
    render(<LinkedRow linked={false}>row</LinkedRow>)
    expect(screen.getByText("row")).not.toHaveAttribute("aria-current")
    expect(scrollIntoView).not.toHaveBeenCalled()
  })
})

it("LinkedNotice says what happened, and offers a retry only when there is one", () => {
  const onRetry = jest.fn()
  const view = render(<LinkedNotice text="Answered" />)
  expect(screen.getByRole("status")).toHaveTextContent("Answered")
  expect(screen.queryByRole("button")).toBeNull()
  view.rerender(<LinkedNotice text="Unread" retry={{ label: "Retry", onRetry }} />)
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  expect(onRetry).toHaveBeenCalledTimes(1)
})

it("linkedFirst moves the linked row up and keeps the rest in order", () => {
  const rows = ["a", "b", "c"]
  expect(linkedFirst(rows, (row) => row === "c")).toEqual(["c", "a", "b"])
  expect(linkedFirst(rows, () => false)).toEqual(["a", "b", "c"])
  expect(rows).toEqual(["a", "b", "c"])
})
