/** @jest-environment node */
import {
  buildTerminalBlock,
  terminalStringWidth,
  truncateTerminalSpans,
  wrapTerminalSpans,
  wrapTerminalText,
} from "./terminal-block"

describe("TerminalBlock", () => {
  it("preserves attachment targets across wrapping without merging adjacent different targets", () => {
    // Word-wrap keeps each atomic attachment intact on its own row when it fits.
    const wordWrapped = wrapTerminalSpans(
      [
        { text: "[Image 1]", style: "accent", attachmentPath: "/a.png" },
        { text: "[Image 2]", style: "accent", attachmentPath: "/b.png" },
      ],
      12
    )
    expect(wordWrapped.map((l) => l.plain)).toEqual(["[Image 1]", "[Image 2]"])
    expect(wordWrapped[0].spans[0].attachmentPath).toBe("/a.png")
    expect(wordWrapped[1].spans[0].attachmentPath).toBe("/b.png")

    // Hard-wrap (and oversized single-token wrap) still preserves attachment targets across a split.
    const hardWrapped = wrapTerminalSpans(
      [
        { text: "[Image 1]", style: "accent", attachmentPath: "/a.png" },
        { text: "[Image 2]", style: "accent", attachmentPath: "/b.png" },
      ],
      12,
      { hard: true }
    )
    expect(hardWrapped[0].spans).toHaveLength(2)
    expect(hardWrapped[0].spans[1].attachmentPath).toBe("/b.png")
    expect(hardWrapped[1].spans[0]).toMatchObject({ text: "age 2]", attachmentPath: "/b.png" })
  })

  it("wraps English prose at word boundaries instead of splitting words in half (P16)", () => {
    const lines = wrapTerminalSpans(
      [{ text: "The configuration file was updated cleanly", style: "plain" }],
      18
    )
    expect(lines.map((l) => l.plain)).toEqual(["The configuration", "file was updated", "cleanly"])
    expect(lines.every((l) => terminalStringWidth(l.plain) <= 18)).toBe(true)
  })

  it("wraps mixed CJK/English at natural boundaries and hard-breaks only oversized tokens (P16)", () => {
    const mixed = wrapTerminalSpans([{ text: "配置 configuration 完成", style: "plain" }], 16)
    expect(mixed.map((l) => l.plain)).toEqual(["配置", "configuration 完", "成"])
    expect(mixed.every((l) => terminalStringWidth(l.plain) <= 16)).toBe(true)

    const longUrl = wrapTerminalSpans(
      [{ text: "See supercalifragilisticexpialidocious now", style: "plain" }],
      12
    )
    expect(longUrl.map((l) => l.plain)).toEqual([
      "See",
      "supercalifra",
      "gilisticexpi",
      "alidocious",
      "now",
    ])
  })
  it.each([20, 40, 80, 160])("reports exact wrapped rows at %i columns", (width) => {
    const text = "x".repeat(width * 2 + 1)
    const block = buildTerminalBlock({ id: "b", text, width })
    expect(block.rowCount).toBe(3)
    expect(block.lines.every((line) => terminalStringWidth(line.plain) <= width)).toBe(true)
    expect(block.plainText).toBe(text)
  })

  it("wraps a styled ASCII run following a full double-width row without losing its first byte", () => {
    expect(
      wrapTerminalSpans(
        [
          { style: "accent", text: "中文" },
          { style: "plain", text: "abcde" },
        ],
        4
      ).map((row) => row.plain)
    ).toEqual(["中文", "abcd", "e"])
  })

  it("counts CJK, emoji graphemes, and combining marks in terminal columns", () => {
    expect(terminalStringWidth("你好")).toBe(4)
    expect(terminalStringWidth("🚀")).toBe(2)
    expect(terminalStringWidth("👨‍👩‍👧‍👦")).toBe(2)
    expect(terminalStringWidth("e\u0301")).toBe(1)
    expect(wrapTerminalText("你好ab", 4)).toEqual(["你好", "ab"])
  })

  it("removes lone and incomplete streaming escape bytes", () => {
    for (const text of ["before\u001b", "before\u001b[", "before\u001b]title"]) {
      expect(buildTerminalBlock({ id: "stream", text, width: 40 }).plainText).not.toContain(
        "\u001b"
      )
    }
  })

  it("removes untrusted ANSI, OSC links, screen controls, and C0 bytes", () => {
    const hostile =
      "safe\u001b[31mred\u001b[0m\u001b]8;;https://evil.test\u0007link\u001b]8;;\u0007\u001b[2J\u0000end"
    const block = buildTerminalBlock({ id: "b", text: hostile, width: 80 })
    expect(block.lines.map((line) => line.plain).join("")).toBe("saferedlinkend")
    expect(JSON.stringify(block)).not.toContain("\u001b")
  })

  it("carries a style across a wrap and rejoins same-styled graphemes", () => {
    const lines = wrapTerminalSpans(
      [
        { text: "abc", style: "success", bold: true },
        { text: "de", style: "success", bold: true },
        { text: "fgh", style: "danger" },
      ],
      4
    )
    expect(lines.map((line) => line.plain)).toEqual(["abcd", "efgh"])
    // Row 1 is a single rejoined span, row 2 splits at the style change.
    expect(lines[0].spans).toEqual([{ text: "abcd", style: "success", bold: true }])
    expect(lines[1].spans).toEqual([
      { text: "e", style: "success", bold: true },
      { text: "fgh", style: "danger" },
    ])
  })

  it("keeps an explicit colour distinct from a same-styled neighbour", () => {
    const lines = wrapTerminalSpans(
      [
        { text: "ab", style: "muted" },
        { text: "cd", style: "muted", color: "blue" },
        { text: "ef", style: "muted" },
      ],
      80
    )
    // Without the colour in the merge test these three fold into one grey run.
    expect(lines[0].spans).toEqual([
      { text: "ab", style: "muted" },
      { text: "cd", style: "muted", color: "blue" },
      { text: "ef", style: "muted" },
    ])
  })

  it("breaks a row on a newline inside a span, blank rows included", () => {
    const lines = wrapTerminalSpans([{ text: "a\n\nb", style: "plain" }], 80)
    expect(lines.map((line) => line.plain)).toEqual(["a", "", "b"])
    expect(lines[1].spans).toEqual([])
  })

  it("counts the same rows for a styled run as for its plain text", () => {
    const width = 12
    const spans = [
      { text: "\u2713 ", style: "success" as const },
      { text: "Bash ", style: "plain" as const, bold: true },
      { text: "pnpm test --watch", style: "muted" as const },
    ]
    const styled = buildTerminalBlock({ id: "s", spans, width })
    const plain = buildTerminalBlock({
      id: "p",
      text: spans.map((span) => span.text).join(""),
      width,
    })
    expect(styled.rowCount).toBe(plain.rowCount)
    expect(styled.plainText).toBe(plain.plainText)
  })

  it("keeps stable metadata and an interaction target", () => {
    expect(
      buildTerminalBlock({ id: "file-1", text: "report", width: 40, target: "open:file-1" })
    ).toMatchObject({ id: "file-1", rowCount: 1, target: "open:file-1" })
  })

  it("keeps a background colour distinct from a same-styled neighbour", () => {
    const lines = wrapTerminalSpans(
      [
        { text: "ab", style: "muted" as const },
        { text: "cd", style: "muted" as const, background: "#112233" },
        { text: "ef", style: "muted" as const },
      ],
      80
    )
    expect(lines[0].spans).toHaveLength(3)
    expect(lines[0].spans[1].background).toBe("#112233")
  })
})

describe("revealRow", () => {
  it("is the wrapped row of the first span tagged as the revealed line", () => {
    const block = buildTerminalBlock({
      id: "r",
      spans: [
        { text: "a long header that wraps over two rows\n", style: "plain" },
        { text: "│ ", style: "muted", revealAnchor: true },
        { text: "target", style: "plain" },
      ],
      width: 20,
    })
    expect(block.revealRow).toBe(block.lines.findIndex((line) => line.plain.includes("target")))
    expect(block.revealRow).toBeGreaterThan(1)
    expect(block.lines.every((line) => line.spans.every((span) => !span.revealAnchor))).toBe(true)
  })

  it("is absent without a tagged span", () => {
    expect(buildTerminalBlock({ id: "n", text: "plain", width: 20 }).revealRow).toBeUndefined()
  })
})

describe("truncateTerminalSpans", () => {
  it("returns the input untouched when it fits", () => {
    const spans = [{ text: "abc", style: "plain" as const }]
    expect(truncateTerminalSpans(spans, 10)).toEqual({ spans, truncated: false })
  })

  it("clips mid-span and keeps the part that fits", () => {
    const { spans, truncated } = truncateTerminalSpans(
      [
        { text: "ab", style: "plain" as const },
        { text: "cdef", style: "success" as const, bold: true },
      ],
      4
    )
    expect(truncated).toBe(true)
    expect(spans).toEqual([
      { text: "ab", style: "plain" },
      { text: "cd", style: "success", bold: true },
    ])
  })

  it("never splits a wide grapheme or exceeds the width", () => {
    const { spans, truncated } = truncateTerminalSpans(
      [{ text: "ab你好cd", style: "plain" as const }],
      4
    )
    expect(truncated).toBe(true)
    expect(spans.map((s) => s.text).join("")).toBe("ab你")
    expect(terminalStringWidth(spans.map((s) => s.text).join(""))).toBeLessThanOrEqual(4)
  })

  it("drops a span entirely when its first grapheme does not fit", () => {
    const { spans } = truncateTerminalSpans(
      [
        { text: "abc", style: "plain" as const },
        { text: "def", style: "plain" as const },
      ],
      2
    )
    expect(spans).toEqual([{ text: "ab", style: "plain" }])
  })
})
