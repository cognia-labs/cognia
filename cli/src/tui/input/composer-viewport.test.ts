/** @jest-environment node */
import { bufferFromText, moveTo } from "./buffer"
import { composerViewport, moveVisualRow } from "./composer-viewport"

describe("composerViewport", () => {
  it("keeps the caret visible in a bounded multiline buffer", () => {
    const buffer = moveTo(bufferFromText("one\ntwo\nthree\nfour\nfive"), 3, 2)
    const view = composerViewport(buffer, 20, 3)
    expect(view.rows).toHaveLength(3)
    expect(view.rows.some((row) => row.cursorCol !== null)).toBe(true)
    expect(view.rows.map((row) => row.logicalRow)).toContain(3)
  })

  it("wraps by terminal display cells without splitting graphemes", () => {
    const view = composerViewport(moveTo(bufferFromText("A中👩‍💻B"), 0, 7), 3, 8)
    expect(view.rows.map((row) => row.text)).toEqual(["A中", "👩‍💻B"])
    const boundaries = view.rows.flatMap((row) => [row.start, row.end])
    expect(boundaries).not.toContain(3)
    expect(boundaries).not.toContain(4)
    expect(boundaries).not.toContain(5)
    expect(boundaries).not.toContain(6)
  })

  it("adds a continuation row when the end cursor follows a full-width row", () => {
    const view = composerViewport(bufferFromText("abcd"), 4, 2)
    expect(view.rows.map((row) => row.text)).toEqual(["abcd", ""])
    expect(view.rows[1].cursorCol).toBe(0)
  })

  it("never returns more than the requested rows on tiny terminals", () => {
    expect(composerViewport(bufferFromText("a\nb\nc"), 1, 1).rows).toHaveLength(1)
    expect(composerViewport(bufferFromText("a"), 0, 0).rows).toHaveLength(0)
  })
})

describe("moveVisualRow", () => {
  it("uses the previous row's last cell when a wide character left a gap at the wrap", () => {
    const buffer = moveTo(bufferFromText("ab中cd"), 0, 3)
    const up = moveVisualRow(buffer, 3, "up")!
    const view = composerViewport(up, 3, 4)
    expect(view.cursorVisualRow).toBe(0)
    expect(view.rows[0].cursorCol).toBe(2)
    expect(moveVisualRow(up, 3, "down")?.cursorCol).toBe(3)
    expect(composerViewport(up, 4, 4).rows[0].cursorCol).toBe(2)
  })
  it("locates a long recalled draft after editing, moving and reflowing", () => {
    const buffer = bufferFromText("a".repeat(100_000) + "\n中👩‍💻a")
    const view = composerViewport(buffer, 80, 6)
    expect(view.totalRows).toBe(1251)
    expect(view.rows.at(-1)).toMatchObject({ text: "中👩‍💻a", cursorCol: 7 })
    const edited = { ...buffer, lines: [buffer.lines[0], "中👩‍💻b"] }
    const up = moveVisualRow(edited, 80, "up")!
    expect(up.cursorCol).toBe(99_925)
    expect(composerViewport(up, 80, 6).cursorVisualRow).toBe(1249)
    expect(composerViewport(up, 40, 6).cursorVisualRow).toBe(2498)
    expect(moveVisualRow(up, 80, "down")?.cursorCol).toBe(7)
  })

  it("does not move onto the next row when rounding over a wide final glyph", () => {
    const buffer = moveTo(bufferFromText("a中xyz"), 0, 4)
    const up = moveVisualRow(buffer, 3, "up")!
    expect(composerViewport(up, 3, 4).cursorVisualRow).toBe(0)
    expect(up.cursorCol).toBe(1)
  })

  it("steps between soft-wrapped rows preserving display column and returns null at edges", () => {
    const buffer = moveTo(bufferFromText("abcde"), 0, 1)
    const down = moveVisualRow(buffer, 3, "down")
    expect(down).toEqual({ lines: ["abcde"], cursorRow: 0, cursorCol: 4 })
    expect(moveVisualRow(buffer, 3, "up")).toBeNull()
    expect(moveVisualRow(down!, 3, "down")).toBeNull()
    expect(moveVisualRow(down!, 3, "up")).toEqual(buffer)
  })
})
