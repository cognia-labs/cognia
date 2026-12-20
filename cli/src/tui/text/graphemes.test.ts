/**
 * @jest-environment node
 */
import {
  graphemeSegments,
  nextGraphemeBoundary,
  previousGraphemeBoundary,
  snapToGraphemeBoundary,
} from "./graphemes"

describe("cli/src/tui/text/graphemes", () => {
  it("handles ASCII, combining marks, and ZWJ emoji boundaries in O(1)", () => {
    const family = "👨‍👩‍👧‍👦"
    const text = `a${family}b`
    const segments = graphemeSegments(text)
    expect(segments.map((s) => s.segment)).toEqual(["a", family, "b"])

    const familyStart = 1
    const familyEnd = 1 + family.length
    expect(nextGraphemeBoundary(text, 0)).toBe(familyStart)
    expect(nextGraphemeBoundary(text, familyStart)).toBe(familyEnd)
    expect(nextGraphemeBoundary(text, text.length)).toBe(text.length)

    expect(previousGraphemeBoundary(text, text.length)).toBe(familyEnd)
    expect(previousGraphemeBoundary(text, familyEnd)).toBe(familyStart)
    expect(previousGraphemeBoundary(text, familyStart)).toBe(0)
    expect(previousGraphemeBoundary(text, 0)).toBe(0)

    // Snapping any mid-cluster UTF-16 index lands on the cluster start.
    for (let i = familyStart; i < familyEnd; i += 1) {
      expect(snapToGraphemeBoundary(text, i)).toBe(familyStart)
    }
    expect(snapToGraphemeBoundary(text, text.length)).toBe(text.length)
  })
})
