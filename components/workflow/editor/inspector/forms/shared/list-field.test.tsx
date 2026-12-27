/**
 * @jest-environment jsdom
 */
import { useState } from "react"
import { fireEvent, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import { ListField, readStringList } from "./list-field"

const onChange = jest.fn()

function Demo({ initial = [] }: { initial?: string[] }) {
  const [value, setValue] = useState<string[]>(initial)
  return (
    <>
      <ListField
        aria-label="keywords"
        value={value}
        onChange={(next) => {
          onChange(next)
          setValue(next)
        }}
      />
      <button onClick={() => setValue(["x", "y"])}>undo</button>
    </>
  )
}

const box = () => screen.getByRole("textbox", { name: "keywords" })

beforeEach(() => onChange.mockClear())

describe("ListField", () => {
  it("keeps a comma and a space while they are being typed", async () => {
    const user = userEvent.setup()
    render(<Demo />)
    await user.type(box(), "deploy,")
    expect(box()).toHaveValue("deploy,")
    await user.type(box(), " roll")
    expect(box()).toHaveValue("deploy, roll")
    await user.type(box(), " back")
    expect(box()).toHaveValue("deploy, roll back")
    expect(onChange).toHaveBeenLastCalledWith(["deploy", "roll back"])
  })

  it("gives the same list for typed text as for pasted text", async () => {
    const user = userEvent.setup()
    const { unmount } = render(<Demo />)
    await user.type(box(), "a,b")
    expect(onChange).toHaveBeenLastCalledWith(["a", "b"])
    unmount()

    render(<Demo />)
    await user.click(box())
    await user.paste("a,b")
    expect(onChange).toHaveBeenLastCalledWith(["a", "b"])
    expect(box()).toHaveValue("a,b")
  })

  it("deletes one character at a time across a comma", async () => {
    const user = userEvent.setup()
    render(<Demo initial={["a", "b"]} />)
    await user.click(box())
    await user.keyboard("{End}{Backspace}")
    expect(box()).toHaveValue("a, ")
    expect(onChange).toHaveBeenLastCalledWith(["a"])
    await user.keyboard("{Backspace}{Backspace}c")
    expect(box()).toHaveValue("ac")
    expect(onChange).toHaveBeenLastCalledWith(["ac"])
  })

  it("puts the text in order on blur and on Enter, without changing the list", async () => {
    const user = userEvent.setup()
    render(<Demo />)
    await user.type(box(), " a,,b ,")
    onChange.mockClear()
    await user.keyboard("{Enter}")
    expect(box()).toHaveValue("a, b")
    await user.type(box(), ",")
    expect(box()).toHaveValue("a, b,")
    await user.tab()
    expect(box()).toHaveValue("a, b")
    expect(onChange).not.toHaveBeenCalled()
  })

  it("leaves the text of an input method alone until the candidate is picked", () => {
    render(<Demo initial={["a"]} />)
    fireEvent.compositionStart(box())
    fireEvent.change(box(), { target: { value: "a, bu shu" } })
    expect(box()).toHaveValue("a, bu shu")
    fireEvent.change(box(), { target: { value: "a, 部署," } })
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true })
    expect(box()).toHaveValue("a, 部署,")
    fireEvent.compositionEnd(box())
    expect(box()).toHaveValue("a, 部署,")
    expect(onChange).toHaveBeenLastCalledWith(["a", "部署"])
  })

  it("has written the list before it is taken off the screen", async () => {
    const user = userEvent.setup()
    const { unmount } = render(<Demo />)
    await user.type(box(), "a, b")
    unmount()
    expect(onChange).toHaveBeenLastCalledWith(["a", "b"])
  })

  it("shows a list changed from outside instead of the old text", async () => {
    const user = userEvent.setup()
    render(<Demo />)
    await user.type(box(), "a,b,")
    // Not a user click: that would leave the box first.
    fireEvent.click(screen.getByRole("button", { name: "undo" }))
    expect(box()).toHaveValue("x, y")
  })
})

describe("readStringList", () => {
  it("reads only the strings of a stored list", () => {
    expect(readStringList({ ids: ["a", 1, "b"] }, "ids")).toEqual(["a", "b"])
    expect(readStringList({ ids: "a, b" }, "ids")).toEqual([])
    expect(readStringList({}, "ids")).toEqual([])
  })
})
