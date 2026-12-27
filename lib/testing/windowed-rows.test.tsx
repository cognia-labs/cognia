/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import { useVirtualizer } from "@tanstack/react-virtual"
import { useRef } from "react"

import { mountWindowedRows } from "./windowed-rows"

function Rows({ count }: { count: number }) {
  const scroller = useRef<HTMLDivElement>(null)
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scroller.current,
    estimateSize: () => 44,
  })
  return (
    <div ref={scroller}>
      {virtualizer.getVirtualItems().map((row) => (
        <p key={row.key}>row {row.index}</p>
      ))}
    </div>
  )
}

const plainHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")

describe("inside a file that asks for every row", () => {
  mountWindowedRows()

  it("mounts the last row of a long list", () => {
    render(<Rows count={500} />)
    expect(screen.getByText("row 499")).toBeInTheDocument()
  })
})

it("puts jsdom's own measurements back afterwards", () => {
  expect(Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight")).toEqual(plainHeight)
})
