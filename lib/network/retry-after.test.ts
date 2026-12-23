import { MAX_RETRY_AFTER_MS, parseRetryAfter } from "./retry-after"

describe("parseRetryAfter", () => {
  const now = Date.parse("2026-01-01T00:00:00Z")

  it("reads delta seconds", () => {
    expect(parseRetryAfter("120", now)).toBe(120_000)
  })

  it("reads an HTTP date", () => {
    expect(parseRetryAfter("Thu, 01 Jan 2026 00:02:00 GMT", now)).toBe(120_000)
  })

  it("clamps a date already in the past to zero", () => {
    expect(parseRetryAfter("Thu, 01 Jan 2020 00:00:00 GMT", now)).toBe(0)
  })

  it("clamps a hostile value", () => {
    expect(parseRetryAfter(String(60 * 60 * 24 * 365), now)).toBe(MAX_RETRY_AFTER_MS)
  })

  it("returns undefined rather than guessing at garbage", () => {
    expect(parseRetryAfter("soon", now)).toBeUndefined()
    expect(parseRetryAfter("", now)).toBeUndefined()
    expect(parseRetryAfter(null, now)).toBeUndefined()
  })
})
