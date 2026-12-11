import {
  RELEASES,
  findReleaseNote,
  formatReleaseDate,
  releasesBetween,
  selectLocalizedReleaseText,
  type ReleaseNote,
} from "./release-notes"

describe("RELEASES", () => {
  it("is non-empty and well-formed", () => {
    expect(RELEASES.length).toBeGreaterThan(0)
    for (const r of RELEASES as ReleaseNote[]) {
      expect(r.version).toMatch(/^\d+\.\d+\.\d+/)
      expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(r.highlightKeys.length).toBeGreaterThan(0)
      expect(new Set(r.highlightKeys).size).toBe(r.highlightKeys.length)
    }
  })

  it("is ordered newest-first by date", () => {
    const dates = RELEASES.map((r) => r.date)
    const sorted = [...dates].sort((a, b) => (a < b ? 1 : -1))
    expect(dates).toEqual(sorted)
  })
})

describe("formatReleaseDate (A03)", () => {
  it("formats calendar dates in UTC and obeys active locale without day-shift", () => {
    expect(formatReleaseDate("2026-05-30", "en-US")).toBe("May 30, 2026")
    expect(formatReleaseDate("2026-05-30", "zh-CN")).toContain("2026")
    expect(formatReleaseDate("2026-05-30", "zh-CN")).toContain("30")
    expect(formatReleaseDate("2026-05-30T00:00:00Z", "en-US")).toBe("May 30, 2026")
    expect(formatReleaseDate("", "en-US")).toBe("")
  })
})

describe("findReleaseNote & releasesBetween (A01, A08)", () => {
  const sample: ReleaseNote[] = [
    { version: "1.2.0", date: "2026-08-01", highlightKeys: ["c"] },
    { version: "1.1.0", date: "2026-07-01", highlightKeys: ["b"] },
    { version: "1.0.0", date: "2026-06-01", highlightKeys: ["a"] },
  ]

  it("matches release notes ignoring leading v", () => {
    expect(findReleaseNote("v1.1.0", sample)?.version).toBe("1.1.0")
    expect(findReleaseNote("9.9.9", sample)).toBeNull()
  })

  it("returns curated releases landed after previousVersion up to currentVersion", () => {
    expect(releasesBetween("1.0.0", "1.2.0", sample).map((r) => r.version)).toEqual([
      "1.2.0",
      "1.1.0",
    ])
    expect(releasesBetween("1.2.0", "1.2.0", sample)).toEqual([])
  })
})

describe("selectLocalizedReleaseText (A07)", () => {
  const bilingual = [
    "English summary.",
    "",
    "<details>",
    "<summary>中文更新说明</summary>",
    "<!-- cognia-notes:zh:start -->",
    "中文摘要。",
    "<!-- cognia-notes:zh:end -->",
    "</details>",
  ].join("\n")

  it("extracts Chinese section for zh locales and strips details wrapper for English", () => {
    expect(selectLocalizedReleaseText(bilingual, "zh-CN")).toBe("中文摘要。")
    expect(selectLocalizedReleaseText(bilingual, "en")).toBe("English summary.")
    expect(selectLocalizedReleaseText("   ", "en")).toBeUndefined()
  })
})
