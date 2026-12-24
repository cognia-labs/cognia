import { briefResult, readPage, RESULT_PAGE_CHARS } from "./result-brief"

describe("readPage", () => {
  it("hands out a text page by page, and says where to read on", () => {
    const text = "a".repeat(RESULT_PAGE_CHARS) + "b".repeat(10)
    const first = readPage(text)
    expect(first).toMatchObject({ size: text.length, next: RESULT_PAGE_CHARS })
    expect(first.text).toHaveLength(RESULT_PAGE_CHARS)
    expect(readPage(text, first.next)).toEqual({ text: "b".repeat(10), size: text.length })
  })

  it("splits no character in two", () => {
    const page = readPage("ab😀cd", 0, 3)
    expect(page).toEqual({ text: "ab", size: 6, next: 2 })
    expect(readPage("ab😀cd", page.next).text).toBe("😀cd")
    expect(readPage("ab😀cd", 3).text).toBe("😀cd")
  })

  it.each([
    [-5, "abc"],
    [Number.NaN, "abc"],
    [1.9, "bc"],
    [99, ""],
  ])("reads from %s", (from, text) => {
    expect(readPage("abc", from)).toEqual({ text, size: 3 })
  })
})

describe("briefResult", () => {
  const long = [
    "# Findings",
    "The font is loaded twice.",
    "x".repeat(6_000),
    "```",
    "# not a heading",
    "```",
    "## Conclusion",
    "Load it once.",
  ].join("\n")

  it("gives a short result whole", () => {
    expect(briefResult("task:t1", "x".repeat(5_999))).toBeUndefined()
  })

  it("keeps the outline, the beginning and the end, and says how to read the rest", () => {
    const brief = briefResult("task:t1", long)!
    expect(brief.length).toBeLessThan(2_500)
    expect(brief).toContain(`${long.length} characters in all`)
    expect(brief).toContain('keys ["task:t1"]')
    expect(brief).toContain("The font is loaded twice.")
    expect(brief.endsWith("Load it once.")).toBe(true)
    expect(brief).toContain("- # Findings (from 0)")
    expect(brief).toContain(`- ## Conclusion (from ${long.indexOf("## Conclusion")})`)
    expect(brief).not.toContain("- # not a heading")
  })

  it("does not let a long outline take the place of the brief", () => {
    const many = Array.from({ length: 300 }, (_, i) => `## Part ${i}\n${"y".repeat(30)}`).join("\n")
    const brief = briefResult("task:t1", many)!
    expect(brief).toContain("- and 280 more")
    expect(brief.match(/^- ## Part/gm)).toHaveLength(20)
  })
})
