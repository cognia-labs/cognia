import { render, screen } from "@testing-library/react"
import { DataJsonView } from "./data-json-view"

describe("DataJsonView", () => {
  it("formats JSON values and handles undefined and circular references safely", () => {
    const { rerender } = render(<DataJsonView item={{ ok: true, count: 2 }} />)
    expect(screen.getByTestId("data-json-view").textContent).toContain('"ok": true')

    rerender(<DataJsonView item={undefined} />)
    expect(screen.getByTestId("data-json-view").textContent).toBe("undefined")

    const circular: Record<string, unknown> = {}
    circular.self = circular
    rerender(<DataJsonView item={circular} />)
    expect(screen.getByTestId("data-json-view").textContent).toBe("[object Object]")
  })
})
