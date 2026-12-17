import {
  assertProviderOk,
  clampMaxResults,
  rankScore,
  recencyStartDate,
  recencyStartIso,
  recencyToDays,
  recencyToGoogleTbs,
} from "./_shared"
import { ProviderHttpError } from "../proxy-search-fetch"

describe("provider _shared helpers", () => {
  it("assertProviderOk resolves on ok responses and throws structured ProviderHttpError otherwise", async () => {
    await expect(
      assertProviderOk("Test", { ok: true, status: 200 } as Response)
    ).resolves.toBeUndefined()

    await expect(
      assertProviderOk("Test", {
        ok: false,
        status: 429,
        text: async () => JSON.stringify({ error: { message: "Too many requests", code: "RATE" } }),
      } as Response)
    ).rejects.toMatchObject({
      name: "ProviderHttpError",
      status: 429,
      vendorCode: "RATE",
    })
    await expect(
      assertProviderOk("Test", {
        ok: false,
        status: 500,
        text: async () => "x".repeat(1000),
      } as Response)
    ).rejects.toBeInstanceOf(ProviderHttpError)
  })

  it("clampMaxResults enforces [1, max] and defaults safely", () => {
    expect(clampMaxResults(undefined, 10, 20)).toBe(10)
    expect(clampMaxResults(0, 10, 20)).toBe(1)
    expect(clampMaxResults(-5, 10, 20)).toBe(1)
    expect(clampMaxResults(50, 10, 20)).toBe(20)
    expect(clampMaxResults(Number.NaN, 5, 20)).toBe(5)
  })

  it("rankScore stays finite and non-negative even past position 21 or with NaN", () => {
    expect(rankScore(1, 0)).toBe(1)
    expect(rankScore(2, 1)).toBe(0.95)
    expect(rankScore(50, 49)).toBe(0.05)
    expect(rankScore(undefined, 0)).toBe(1)
    expect(rankScore(Number.NaN, 2)).toBe(0.9)
    expect(rankScore(0, 0, false)).toBe(1)
    expect(rankScore(30, 30, false)).toBe(0.05)
  })

  it("maps recency consistently to days, Google tbs, ISO timestamps, and YYYY-MM-DD dates", () => {
    const now = Date.UTC(2026, 5, 15, 12, 0, 0)
    expect(recencyToDays("any")).toBeUndefined()
    expect(recencyToDays("week")).toBe(7)
    expect(recencyToGoogleTbs("day")).toBe("qdr:d")
    expect(recencyToGoogleTbs("any")).toBeUndefined()
    expect(recencyStartDate("day", now)).toBe("2026-06-14")
    expect(recencyStartIso("day", now)).toBe("2026-06-14T12:00:00.000Z")
  })
})
