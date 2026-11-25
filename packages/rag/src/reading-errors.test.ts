import {
  RetrievalReadingError,
  failReading,
  readingIdentifier,
  readingNumber,
} from "./reading-errors"

describe("reading argument checks", () => {
  it("throws a reading error carrying its code", () => {
    expect(() => failReading("source_unavailable")).toThrow(RetrievalReadingError)
    try {
      failReading("source_unavailable")
    } catch (error) {
      expect((error as RetrievalReadingError).code).toBe("source_unavailable")
      expect((error as Error).name).toBe("RetrievalReadingError")
    }
  })

  it("takes an integer within bounds, or the fallback when absent", () => {
    expect(readingNumber(undefined, 5, 0, 10)).toBe(5)
    expect(readingNumber(7, 5, 0, 10)).toBe(7)
    for (const bad of [-1, 11, 1.5, Number.NaN])
      expect(() => readingNumber(bad, 5, 0, 10)).toThrow("invalid_arguments")
  })

  it("takes a non-empty identifier of at most 512 characters", () => {
    expect(() => readingIdentifier("abc")).not.toThrow()
    for (const bad of ["", "   ", "x".repeat(513), 42, undefined])
      expect(() => readingIdentifier(bad)).toThrow("invalid_arguments")
  })
})
