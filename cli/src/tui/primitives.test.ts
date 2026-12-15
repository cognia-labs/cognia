import { checkMark, clamp, errorMessage, isRecord, truncate } from "./primitives"

describe("tui primitives", () => {
  it("extracts error messages from Error instances and arbitrary values", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom")
    expect(errorMessage("plain")).toBe("plain")
    expect(errorMessage(42)).toBe("42")
    expect(errorMessage(null)).toBe("null")
  })

  it("narrows non-null non-array objects via isRecord", () => {
    expect(isRecord({})).toBe(true)
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord(null)).toBe(false)
    expect(isRecord(undefined)).toBe(false)
    expect(isRecord([])).toBe(false)
    expect(isRecord("str")).toBe(false)
    expect(isRecord(123)).toBe(false)
  })

  it("clamps numbers into [lo, hi]", () => {
    expect(clamp(5, 0, 10)).toBe(5)
    expect(clamp(-3, 0, 10)).toBe(0)
    expect(clamp(99, 0, 10)).toBe(10)
  })

  it("truncates strings with optional trimming", () => {
    expect(truncate("  hello  ", 10)).toBe("hello")
    expect(truncate("abcdef", 4)).toBe("abc…")
    expect(truncate("  abcdef", 4, { trim: false })).toBe("  a…")
    expect(truncate("abc", 0)).toBe("abc")
  })

  it("formats boolean check marks", () => {
    expect(checkMark(true)).toBe("✓")
    expect(checkMark(false)).toBe("✗")
  })
})
