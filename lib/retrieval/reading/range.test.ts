import { buildTextDocumentStructure } from "@cognia/document/document-structure"
import { documentVersionOf, pageAt, pagesInRange, selectRange, sliceWithinBudget } from "./range"

const text = "# Guide\nIntro\n## Install\nRun it.\n## Use\nCall it."
const structure = buildTextDocumentStructure(text)
const snapshot = { originalText: text, contentHash: "raw-hash", structure }
const paged = {
  originalText: "aaaa|bbbb|cccc",
  contentHash: "paged",
  structure: {
    ...buildTextDocumentStructure("aaaa|bbbb|cccc"),
    pages: [1, 2, 3].map((pageNumber) => ({
      pageNumber,
      charStart: (pageNumber - 1) * 5,
      charEnd: (pageNumber - 1) * 5 + 4,
      lineStart: 1,
      lineEnd: 1,
      status: "text" as never,
    })),
  },
}

describe("selectRange", () => {
  it("reads the whole document by default", () => {
    expect(selectRange(snapshot, {})).toEqual({ start: 0, end: text.length })
  })

  it("narrows to a section, then to characters inside it", () => {
    const install = structure.nodes.find((node) => node.title === "Install")!
    const section = selectRange(snapshot, { sectionId: install.id })
    expect(section).toMatchObject({ start: install.charStart, end: install.charEnd })
    expect(section.section?.id).toBe(install.id)
    const inner = selectRange(snapshot, {
      sectionId: install.id,
      charStart: install.charStart + 1,
      charEnd: install.charStart + 3,
    })
    expect(inner).toMatchObject({ start: install.charStart + 1, end: install.charStart + 3 })
    // Characters outside the section are refused, not clamped.
    expect(() => selectRange(snapshot, { sectionId: install.id, charStart: 0 })).toThrow(
      "invalid_arguments"
    )
  })

  it("selects inclusive page ranges and refuses missing pages", () => {
    expect(selectRange(paged, { pageStart: 2, pageEnd: 3 })).toEqual({ start: 5, end: 14 })
    expect(selectRange(paged, { pageEnd: 1 })).toEqual({ start: 0, end: 4 })
    expect(() => selectRange(paged, { pageStart: 3, pageEnd: 4 })).toThrow("page_unavailable")
  })

  it("refuses an unknown section and a different document version", () => {
    expect(() => selectRange(snapshot, { sectionId: "nope" })).toThrow("section_unavailable")
    expect(() => selectRange(snapshot, { documentVersion: "old" })).toThrow("revision_unavailable")
    expect(selectRange(snapshot, { documentVersion: documentVersionOf(snapshot) })).toEqual({
      start: 0,
      end: text.length,
    })
  })
})

describe("documentVersionOf", () => {
  it("cites the structure's hash when there is one, else the text's", () => {
    expect(documentVersionOf(snapshot)).toBe(structure.contentHash)
    expect(documentVersionOf({ originalText: "x", contentHash: "h" })).toBe("h")
  })
})

describe("sliceWithinBudget", () => {
  it("stops at the call's and the run's limits and says where to continue", () => {
    expect(
      sliceWithinBudget(snapshot, { start: 0, end: 20 }, { maxChars: 5, remainingChars: 50 })
    ).toEqual({
      text: text.slice(0, 5),
      end: 5,
      nextCharStart: 5,
    })
    expect(
      sliceWithinBudget(snapshot, { start: 2, end: 20 }, { maxChars: 50, remainingChars: 3 }).end
    ).toBe(5)
    expect(
      sliceWithinBudget(snapshot, { start: 0, end: 4 }, { maxChars: 50, remainingChars: 50 })
    ).toEqual({ text: text.slice(0, 4), end: 4, nextCharStart: null })
  })

  it("refuses once the run's characters are spent", () => {
    expect(() =>
      sliceWithinBudget(snapshot, { start: 0, end: 4 }, { maxChars: 5, remainingChars: 0 })
    ).toThrow("read_budget_exhausted")
  })
})

describe("pages", () => {
  it("finds the pages a range touches and the page an offset is on", () => {
    expect(pagesInRange(paged, 3, 6).map((page) => page.pageNumber)).toEqual([1, 2])
    expect(pageAt(paged, 11)?.pageNumber).toBe(3)
    expect(pageAt(paged, 4)).toBeUndefined()
    expect(pagesInRange({ originalText: "", contentHash: "" }, 0, 1)).toEqual([])
  })
})
