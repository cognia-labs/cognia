import {
  isDeliberateSelection,
  quoteSelection,
  selectionTitleFor,
  SELECTION_TITLE_MAX,
} from "./selection-text"

describe("isDeliberateSelection", () => {
  // The everyday short terms people ask about are two characters in every script.
  it.each([["AI"], ["id"], ["变量"], ["関数"], ["함수"], ["カナ"]])("accepts %s", (word) => {
    expect(isDeliberateSelection(word)).toBe(true)
  })

  it("refuses one character, whatever it takes to store it", () => {
    expect(isDeliberateSelection("a")).toBe(false)
    expect(isDeliberateSelection("变")).toBe(false)
    expect(isDeliberateSelection("😀")).toBe(false)
    expect(isDeliberateSelection("  \n ")).toBe(false)
  })

  it("ignores surrounding whitespace when counting", () => {
    expect(isDeliberateSelection("  a \n")).toBe(false)
  })
})

describe("selectionTitleFor", () => {
  it("uses a short selection verbatim, collapsing whitespace", () => {
    expect(selectionTitleFor("  check   the\nversions ")).toBe("check the versions")
  })

  it("elides a long selection on a word boundary", () => {
    const title = selectionTitleFor("a".repeat(10) + " " + "b".repeat(60))
    expect(title.endsWith("…")).toBe(true)
    expect(title.length).toBeLessThanOrEqual(SELECTION_TITLE_MAX + 1)
  })

  it("hard-cuts a single unbroken run rather than returning nothing", () => {
    expect(selectionTitleFor("x".repeat(200))).toBe("x".repeat(SELECTION_TITLE_MAX) + "…")
  })

  it("never cuts a character in half", () => {
    expect(selectionTitleFor(`${"x".repeat(9)}😀 and more`, 10)).toBe("xxxxxxxxx…")
  })

  it("takes a custom limit", () => {
    expect(selectionTitleFor("alpha beta gamma", 12)).toBe("alpha beta…")
  })
})

describe("quoteSelection", () => {
  it("quotes every line, keeping blank lines inside the quote", () => {
    expect(quoteSelection("first\n\nsecond\n")).toBe("> first\n>\n> second")
  })
})
