/** @jest-environment jsdom */

import {
  clampSelectionContext,
  locateSelection,
  selectionPositionIn,
  type SelectionPosition,
} from "./selection-context"

const at = (rendered: string, offset: number): SelectionPosition => ({ rendered, offset })

describe("locateSelection", () => {
  const body = "Set **the flag** first.\n\nLater, check the flag again."
  const rendered = "Set the flag first.Later, check the flag again."

  it("finds the occurrence that was selected, not the first one", () => {
    expect(locateSelection(body, "the flag", at(rendered, rendered.lastIndexOf("the flag")))).toBe(
      body.lastIndexOf("the flag")
    )
    expect(locateSelection(body, "the flag", at(rendered, rendered.indexOf("the flag")))).toBe(
      body.indexOf("the flag")
    )
  })

  it("names no place when the two sides hold a different number of them", () => {
    // The row also shows a label the stored message does not have.
    const withLabel = `the flag${rendered}`
    expect(locateSelection(body, "the flag", at(withLabel, 40))).toBeNull()
    expect(locateSelection(body, "the flag")).toBeNull()
  })

  it("places a unique passage without a position", () => {
    expect(locateSelection(body, "check the flag again")).toBe(body.indexOf("check"))
  })

  it("finds a passage that runs over formatting by one of its lines", () => {
    const formatted = "Intro **bold** end\nrun `pnpm build` now\nplain closing line here"
    const shown = "Intro bold endrun pnpm build nowplain closing line here"
    expect(
      locateSelection(
        formatted,
        "bold end\nrun pnpm build now\nplain closing line here",
        at(shown, 6)
      )
    ).toBe(formatted.indexOf("plain closing"))
  })
})

describe("selectionPositionIn", () => {
  it("counts the rendered characters in front of the selection", () => {
    const row = document.createElement("div")
    row.innerHTML = "<p>one <b>two</b></p><p>two three</p>"
    document.body.append(row)
    const range = document.createRange()
    const second = row.querySelectorAll("p")[1]!.firstChild!
    range.setStart(second, 0)
    range.setEnd(second, 3)
    expect(selectionPositionIn(row, range)).toEqual({ rendered: "one twotwo three", offset: 7 })
  })

  it("has no position for a selection that starts outside the row", () => {
    const row = document.createElement("div")
    const other = document.createElement("div")
    other.textContent = "elsewhere"
    const range = document.createRange()
    range.selectNodeContents(other)
    expect(selectionPositionIn(row, range)).toBeUndefined()
  })
})

describe("clampSelectionContext", () => {
  it("returns short context whole", () => {
    expect(clampSelectionContext("  short  ", "short")).toEqual({ text: "short", surrounds: true })
  })

  it("centres a long context on the selection and marks both cuts", () => {
    const context = `${"x".repeat(5_000)}TARGET${"y".repeat(5_000)}`
    const out = clampSelectionContext(context, "TARGET", { max: 100 })
    expect(out.surrounds).toBe(true)
    expect(out.text).toContain("TARGET")
    expect(out.text.startsWith("…")).toBe(true)
    expect(out.text.endsWith("…")).toBe(true)
  })

  it("reads around the second of two identical passages when that one was selected", () => {
    const context = `FIRST same words ${"x".repeat(5_000)} SECOND same words`
    const out = clampSelectionContext(context, "same words", {
      position: at(context, context.lastIndexOf("same words")),
      max: 100,
    })
    expect(out.text).toContain("SECOND same words")
    expect(out.text).not.toContain("FIRST")
  })

  it("gives the beginning, and says it is not the surroundings, when the place is unknown", () => {
    const context = `HEAD ${"m".repeat(500)} MIDDLE ${"t".repeat(500)}`
    const out = clampSelectionContext(context, "missing", { max: 100 })
    expect(out.surrounds).toBe(false)
    expect(out.text.startsWith("HEAD")).toBe(true)
    expect(out.text).not.toContain("MIDDLE")
  })
})
