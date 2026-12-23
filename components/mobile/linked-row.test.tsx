/** @jest-environment jsdom */
import { render, screen } from "@testing-library/react"

import { LinkedRow, linkedFirst } from "./linked-row"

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

it("linkedFirst moves the linked row up and keeps the rest in order", () => {
  const rows = ["a", "b", "c"]
  expect(linkedFirst(rows, (row) => row === "c")).toEqual(["c", "a", "b"])
  expect(linkedFirst(rows, () => false)).toEqual(["a", "b", "c"])
  expect(rows).toEqual(["a", "b", "c"])
})
