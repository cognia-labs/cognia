import { render, screen } from "@testing-library/react"

import { bindPersistentProcessView, PersistentProcessView } from "./persistent-process-view"

describe("PersistentProcessView", () => {
  it("renders nothing without a Host, and the Host's view with one", () => {
    const { container, rerender } = render(<PersistentProcessView instanceId="i1" />)
    expect(container).toBeEmptyDOMElement()
    bindPersistentProcessView(({ instanceId, active }) => (
      <p>
        {instanceId} {String(active)}
      </p>
    ))
    rerender(<PersistentProcessView instanceId="i1" active={false} />)
    expect(screen.getByText("i1 false")).toBeInTheDocument()
  })
})
