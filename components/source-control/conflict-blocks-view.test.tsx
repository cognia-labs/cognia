/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen } from "@testing-library/react"
import { mergeBlocks } from "@/lib/git/conflict-merge"
import { ConflictBlocksView } from "./conflict-blocks-view"

const merge = mergeBlocks({
  path: "a.ts",
  base: "1\n2\n3\n4\n5\nmid\nlast\n",
  ours: "1\n2\n3\n4\n5\nours a\nours b\nlast\n",
  theirs: "1\n2\n3\n4\n5\nlast\n",
})!
const two = mergeBlocks({
  path: "a.ts",
  base: "x\nsame\ny\n",
  ours: "xo\nmore\nsame\nyo\n",
  theirs: "xt\nsame\nyt\n",
})!

describe("ConflictBlocksView", () => {
  it("shows the spot with a few lines around it, its line and the ancestor", () => {
    render(<ConflictBlocksView merge={merge} choices={{}} onChoose={jest.fn()} />)
    const view = screen.getByTestId("conflict-blocks")
    expect(view).toHaveTextContent(/3\s4\s5/)
    expect(view).not.toHaveTextContent(/2\s3/)
    expect(screen.getByTestId("conflict-position")).toHaveTextContent("line 6")
    expect(screen.getByTestId("conflict-base")).toHaveTextContent("mid")
    expect(screen.getByTestId("conflict-theirs")).toHaveTextContent("This side removed these lines")
  })

  it("reports a pick for the spot on screen", () => {
    const onChoose = jest.fn()
    render(<ConflictBlocksView merge={two} choices={{ 0: "ours" }} onChoose={onChoose} />)
    // Opens at the first undecided spot; its line counts what was kept above.
    expect(screen.getByTestId("conflict-position")).toHaveTextContent("line 4")
    fireEvent.click(screen.getByTestId("conflict-keep-both"))
    expect(onChoose).toHaveBeenCalledWith(1, "both")
    fireEvent.click(screen.getByTestId("conflict-prev"))
    expect(screen.getByTestId("conflict-keep-ours")).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("conflict-prev")).toBeDisabled()
  })

  it("wraps around to an undecided spot above", () => {
    render(<ConflictBlocksView merge={two} choices={{}} onChoose={jest.fn()} />)
    fireEvent.click(screen.getByTestId("conflict-next"))
    fireEvent.click(screen.getByTestId("conflict-next-open"))
    expect(screen.getByTestId("conflict-position")).toHaveTextContent("line 1")
  })

  it("only shows when nothing can be written", () => {
    render(<ConflictBlocksView merge={two} choices={{}} onChoose={jest.fn()} disabled />)
    expect(screen.getByTestId("conflict-keep-ours")).toBeDisabled()
    expect(screen.getByTestId("conflict-next")).toBeEnabled()
  })

  it("has touch-sized controls on a phone", () => {
    render(<ConflictBlocksView merge={two} choices={{}} onChoose={jest.fn()} density="touch" />)
    expect(screen.getByTestId("conflict-keep-ours").className).toMatch(/\bmin-h-11\b/)
    expect(screen.getByTestId("conflict-next").className).toMatch(/\bsize-11\b/)
  })
})
