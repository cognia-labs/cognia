import {
  displayMathAt,
  displayMathRanges,
  inlineMathAt,
  shieldMath,
  unshieldMath,
  type MathScan,
} from "./latex-math"

// The constructs built on these rules run inside micromark, which the Jest
// stand-ins replace; `markdown-renderer.heavy.test.ts` covers them with the
// real engines.

/** What a scan found: the formula, `"open"` while it is unfinished, or `null`. */
function found(source: string, scan: MathScan | null): string | null {
  if (!scan) return null
  return scan.closed ? source.slice(scan.contentStart, scan.contentEnd) : "open"
}
const display = (source: string, at = 0) => found(source, displayMathAt(source, at))
const inline = (source: string, at = 0) => found(source, inlineMathAt(source, at))

describe("displayMathAt", () => {
  it.each([
    ["\\[y^2\\]", "y^2"],
    ["\\[\ny^2\n\\]", "\ny^2\n"],
    ["$$y^2$$", "y^2"],
    ["$$\ny^2\n$$", "\ny^2\n"],
    ["$$ \\begin{a}\n- b\n\\end{a} $$  \nnext", " \\begin{a}\n- b\n\\end{a} "],
    // A nested inline formula, a row break and an escaped dollar close nothing.
    ["\\[ \\text{for \\(x>0\\)} \\]", " \\text{for \\(x>0\\)} "],
    ["\\[a \\\\[2pt] b \\\\\\]", "a \\\\[2pt] b \\\\"],
    ["$$5 \\$$ x$$", "5 \\$$ x"],
  ])("reads %j alone on its lines as one formula", (source, formula) => {
    expect(display(source)).toBe(formula)
  })

  it.each([
    ["text after it", "\\[x\\] is small"],
    ["text after it on the closing line", "$$\nx\n$$ where x"],
    ["a single dollar", "$x$"],
    ["an escaped backslash", "\\\\[2pt]"],
    ["nothing inside the brackets", "\\[ \\]"],
    ["a second opening bracket", "\\[a \\[b\\]"],
    ["a code fence before it closes", "\\[ x\n\n```js\n/\\]/\n```"],
  ])("is not display math with %s", (_, source) => {
    expect(display(source)).toBeNull()
  })

  it("is open until its own delimiter arrives", () => {
    expect(display("\\[\nx\n+ y")).toBe("open")
    expect(display("$$\nx$")).toBe("open")
  })
})

describe("inlineMathAt", () => {
  it.each([
    ["\\(x\\) b", "x"],
    ["\\[x\\] b", "x"],
    ["$x$ b", "x"],
    ["$$x$$ b", "x"],
    ["$a \\$ b$", "a \\$ b"],
    ["\\(a\nb\\)", "a\nb"],
    ["$5 and ` $", "5 and ` "],
  ])("reads %j", (source, formula) => {
    expect(inline(source)).toBe(formula)
  })

  it.each([
    ["the paragraph ends first", "\\(a\n\nb\\)"],
    ["a code span inside takes the delimiter", "$5, use `echo $HOME`"],
    ["it is empty", "\\( \\)"],
    ["the run of dollars differs", "$x$$ y\n\n"],
    ["another one opens first", "\\(a \\(b\\)"],
  ])("is not math when %s", (_, source) => {
    expect(inline(source)).toBeNull()
  })

  it("is open at the end of the source", () => {
    expect(inline("\\(x")).toBe("open")
  })
})

describe("displayMathRanges", () => {
  const ranges = (source: string) =>
    displayMathRanges(source).map(([start, end]) => source.slice(start, end))

  it("finds formulas at the start of a line, in any container, outside code", () => {
    expect(
      ranges(
        [
          "$$a$$ in text",
          "```foo``` is code in a line",
          "\\[\nb\n\\]",
          "> - $$\n>   c\n>   $$",
          "```\n$$\nd\n$$\n```",
          "~~~~\n~~~\n\\[e\\]\n~~~~",
          "\\[f\\]",
        ].join("\n\n")
      )
    ).toEqual(["\\[\nb\n\\]", "$$\n>   c\n>   $$", "\\[f\\]"])
  })

  it("lets an unfinished formula reach the end", () => {
    expect(ranges("a\n\n$$\nx\n- y\n\nz")).toEqual(["$$\nx\n- y\n\nz"])
  })
})

describe("shieldMath", () => {
  const hidden = (source: string, math = true) => {
    const shielded = shieldMath(source, math)
    expect(shielded).toHaveLength(source.length)
    expect(unshieldMath(shielded)).toBe(source)
    return [...source].filter((_, at) => shielded[at] !== source[at]).join("")
  }

  it("hides the Markdown characters of a formula and its delimiters", () => {
    expect(hidden("a *b* \\([0, 1)\\) *c")).toBe("\\([)\\)")
    expect(hidden("$a~b$ and _c")).toBe("$~$")
  })

  it("hides an unfinished formula to the end, but leaves `$$` for the completion to close", () => {
    expect(hidden("a *b* \\[ x_1 [")).toBe("\\[_[")
    expect(hidden("$$\nx_1")).toBe("_")
    expect(hidden("$$\nx_1$")).toBe("_")
  })

  it("leaves money and code alone", () => {
    expect(hidden("costs $5 and *10")).toBe("")
    expect(hidden("`\\(a_1\\)` ``\\[b`\\]``")).toBe("")
    expect(hidden("```js\nconst a = /\\(x_1")).toBe("")
  })

  it("hides only escaped brackets when math is off", () => {
    expect(hidden("$a~b$ \\[not a link\\] \\\\[x]", false)).toBe("\\[\\]")
  })

  it("returns a text without either delimiter as it is", () => {
    const source = "plain *text*"
    expect(shieldMath(source, true)).toBe(source)
  })
})
