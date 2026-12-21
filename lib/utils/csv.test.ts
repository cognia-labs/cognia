import { csvEscape, csvRow } from "./csv"

describe("lib/utils/csv", () => {
  it("formats nullish values as empty strings and quotes special characters per RFC 4180", () => {
    expect(csvEscape(null)).toBe("")
    expect(csvEscape(undefined)).toBe("")
    expect(csvEscape(42)).toBe("42")
    expect(csvEscape("plain")).toBe("plain")
    expect(csvEscape("a,b")).toBe('"a,b"')
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""')
    expect(csvEscape("line1\nline2")).toBe('"line1\nline2"')
    expect(csvRow(["ok", "a,b", null, 7])).toBe('ok,"a,b",,7')
  })
})
