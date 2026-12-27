import { fireEvent, render, screen } from "@testing-library/react"

import { DraftInput } from "./draft-input"

describe("DraftInput", () => {
  it("shows keystrokes at once and commits the finished text on blur", () => {
    const onCommit = jest.fn()
    render(<DraftInput aria-label="host" identity="a" value="old" onCommit={onCommit} />)
    const input = screen.getByLabelText("host")
    fireEvent.change(input, { target: { value: "new" } })
    expect(input).toHaveValue("new")
    expect(onCommit).not.toHaveBeenCalled()
    fireEvent.blur(input)
    expect(onCommit).toHaveBeenCalledTimes(1)
    expect(onCommit).toHaveBeenCalledWith("new")
  })

  it("shows the stored value of the thing it now belongs to", () => {
    const { rerender } = render(
      <DraftInput aria-label="host" identity="a" value="of a" onCommit={jest.fn()} />
    )
    fireEvent.change(screen.getByLabelText("host"), { target: { value: "typed for a" } })
    rerender(<DraftInput aria-label="host" identity="b" value="of b" onCommit={jest.fn()} />)
    expect(screen.getByLabelText("host")).toHaveValue("of b")
  })
})
