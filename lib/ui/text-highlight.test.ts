/** @jest-environment jsdom */
import { createTextHighlighter } from "./text-highlight"

class FakeHighlight extends Set<AbstractRange> {}

function rangeOver(text: string) {
  const range = document.createRange()
  const node = document.body.appendChild(document.createElement("p"))
  node.textContent = text
  range.selectNodeContents(node)
  return range
}

describe("createTextHighlighter", () => {
  const registry = new Map<string, FakeHighlight>()

  beforeEach(() => {
    registry.clear()
    Object.assign(globalThis, { CSS: { highlights: registry }, Highlight: FakeHighlight })
  })
  afterEach(() => {
    Object.assign(globalThis, { CSS: undefined, Highlight: undefined })
    document.head.innerHTML = ""
    document.body.innerHTML = ""
  })

  it("paints the active range apart from the others, and replaces them each time", () => {
    const highlighter = createTextHighlighter("test-find")
    const [one, two, three] = [rangeOver("one"), rangeOver("two"), rangeOver("three")]
    highlighter.paint(one, [two, three])
    expect([...registry.get("test-find-active")!]).toEqual([one])
    expect([...registry.get("test-find")!]).toEqual([two, three])

    highlighter.paint(two, [])
    expect([...registry.get("test-find-active")!]).toEqual([two])
    expect(registry.has("test-find")).toBe(false)

    highlighter.clear()
    expect(registry.size).toBe(0)
  })

  it("adds its styles once, under its own name", () => {
    const highlighter = createTextHighlighter("test-find")
    highlighter.paint(rangeOver("one"), [])
    highlighter.paint(rangeOver("two"), [])
    const styles = document.querySelectorAll("style")
    expect(styles).toHaveLength(1)
    expect(styles[0]!.textContent).toContain("::highlight(test-find-active)")
  })

  it("does nothing where the browser has no highlight registry", () => {
    Object.assign(globalThis, { CSS: undefined, Highlight: undefined })
    const highlighter = createTextHighlighter("test-find")
    expect(() => highlighter.paint(rangeOver("one"), [])).not.toThrow()
    expect(() => highlighter.clear()).not.toThrow()
    expect(document.querySelectorAll("style")).toHaveLength(0)
  })
})
