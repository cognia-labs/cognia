/**
 * @jest-environment node
 */
import {
  collapsePaste,
  expandPastes,
  findPastePlaceholders,
  nextPasteId,
  placeholderFor,
  PASTE_CHAR_THRESHOLD,
} from "./index"

describe("collapsePaste", () => {
  it("leaves a small paste inline", () => {
    expect(collapsePaste("a\nb", 1)).toEqual({
      isLarge: false,
      lineCount: 2,
      display: "a\nb",
      stored: "a\nb",
    })
  })
  it("collapses a large paste to a placeholder", () => {
    const text = "1\n2\n3\n4\n5\n6"
    const r = collapsePaste(text, 7)
    expect(r.isLarge).toBe(true)
    expect(r.lineCount).toBe(6)
    expect(r.display).toBe("[Pasted 6 lines #7]")
    expect(r.stored).toBe(text)
  })
  it("respects a custom threshold", () => {
    expect(collapsePaste("a\nb\nc", 1, 2).isLarge).toBe(true)
  })
  it("collapses a single-line paste that crosses the char threshold", () => {
    const oneLine = "x".repeat(1000)
    const r = collapsePaste(oneLine, 9)
    expect(r.isLarge).toBe(true)
    expect(r.lineCount).toBe(1)
    expect(r.display).toBe("[Pasted 1 lines #9]")
    expect(r.stored).toBe(oneLine)
  })
  it("leaves a single-line paste below the char threshold inline", () => {
    const small = "y".repeat(PASTE_CHAR_THRESHOLD - 1)
    const r = collapsePaste(small, 2)
    expect(r.isLarge).toBe(false)
    expect(r.display).toBe(small)
  })
  it("respects a custom char threshold", () => {
    expect(collapsePaste("z".repeat(10), 1, 4, 5).isLarge).toBe(true)
  })
})

describe("placeholderFor", () => {
  it("formats the placeholder", () => {
    expect(placeholderFor(12, 3)).toBe("[Pasted 12 lines #3]")
  })
})

describe("findPastePlaceholders", () => {
  it("matches the exact placeholders produced by placeholderFor", () => {
    const a = placeholderFor(3, 1)
    const b = placeholderFor(12, 8)
    expect(findPastePlaceholders(`see ${a} and ${b} end`)).toEqual([a, b])
  })
  it("returns an empty array when there are no placeholders", () => {
    expect(findPastePlaceholders("plain text")).toEqual([])
  })
  it("does not retain lastIndex state across calls (fresh global regex)", () => {
    const ph = placeholderFor(2, 5)
    expect(findPastePlaceholders(ph)).toEqual([ph])
    expect(findPastePlaceholders(ph)).toEqual([ph])
  })
})

describe("nextPasteId", () => {
  it("starts at 0 for an empty draft", () => {
    expect(nextPasteId("", {})).toBe(0)
  })

  it("steps past every id the draft text or the paste map still owns", () => {
    expect(nextPasteId("a [Pasted 5 lines #3] b", {})).toBe(4)
    expect(nextPasteId("", { "[Pasted 9 lines #6]": "x" })).toBe(7)
    expect(nextPasteId("[Pasted 5 lines #1]", { "[Pasted 9 lines #4]": "x" })).toBe(5)
  })

  it("ignores keys that are not text paste placeholders", () => {
    expect(nextPasteId("", { "[Logs · 40 lines #log7]": "x", "[Image #9]": "/a.png" })).toBe(0)
  })
})

describe("expandPastes", () => {
  it("substitutes placeholders with their full bodies", () => {
    const pastes = { "[Pasted 3 lines #1]": "x\ny\nz" }
    expect(expandPastes("see [Pasted 3 lines #1] end", pastes)).toBe("see x\ny\nz end")
  })
  it("leaves text without placeholders unchanged", () => {
    expect(expandPastes("plain", { "[Pasted 2 lines #1]": "a\nb" })).toBe("plain")
  })
})
