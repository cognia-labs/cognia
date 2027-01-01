/**
 * @jest-environment jsdom
 */
import { fireEvent, render, screen, within } from "@testing-library/react"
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

const spot = (index: number) => within(screen.getByTestId(`conflict-spot-${index}`))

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

  it("lists every spot, and a pick is for the spot it was made on", () => {
    const onChoose = jest.fn()
    render(<ConflictBlocksView merge={two} choices={{ 0: "ours" }} onChoose={onChoose} />)
    expect(spot(0).getByTestId("conflict-ours")).toHaveTextContent("xo")
    expect(spot(1).getByTestId("conflict-ours")).toHaveTextContent("yo")
    expect(spot(0).getByTestId("conflict-keep-ours")).toHaveAttribute("aria-pressed", "true")
    expect(spot(1).getByTestId("conflict-keep-ours")).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(spot(1).getByTestId("conflict-keep-both"))
    expect(onChoose).toHaveBeenLastCalledWith(1, "both")
    fireEvent.click(spot(0).getByTestId("conflict-keep-theirs"))
    expect(onChoose).toHaveBeenLastCalledWith(0, "theirs")
    // Picking on a spot makes it the one the position names.
    expect(screen.getByTestId("conflict-position")).toHaveTextContent("line 1")
  })

  it("starts at the first undecided spot and scrolls to the one asked for", () => {
    const scrolled: string[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute("data-testid") ?? "")
    }
    try {
      render(<ConflictBlocksView merge={two} choices={{ 0: "ours" }} onChoose={jest.fn()} />)
      // Its line counts what was kept above.
      expect(screen.getByTestId("conflict-position")).toHaveTextContent("line 4")
      fireEvent.click(screen.getByTestId("conflict-prev"))
      expect(screen.getByTestId("conflict-prev")).toBeDisabled()
      expect(scrolled).toEqual(["conflict-spot-1", "conflict-spot-0"])
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it("wraps around to an undecided spot above", () => {
    render(<ConflictBlocksView merge={two} choices={{}} onChoose={jest.fn()} />)
    fireEvent.click(screen.getByTestId("conflict-next"))
    fireEvent.click(screen.getByTestId("conflict-next-open"))
    expect(screen.getByTestId("conflict-position")).toHaveTextContent("line 1")
  })

  it("only shows when nothing can be written", () => {
    render(<ConflictBlocksView merge={two} choices={{}} onChoose={jest.fn()} disabled />)
    for (const button of screen.getAllByTestId(/^conflict-keep-/)) expect(button).toBeDisabled()
    expect(screen.getByTestId("conflict-next")).toBeEnabled()
  })

  it("has touch-sized controls on a phone", () => {
    render(<ConflictBlocksView merge={two} choices={{}} onChoose={jest.fn()} density="touch" />)
    expect(spot(0).getByTestId("conflict-keep-ours").className).toMatch(/\bmin-h-11\b/)
    expect(screen.getByTestId("conflict-next").className).toMatch(/\bsize-11\b/)
  })
})
