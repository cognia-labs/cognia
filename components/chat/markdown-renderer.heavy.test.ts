/**
 * @jest-environment node
 */
// Build/process integration checks live separately so renderer unit tests do
// not spawn esbuild or a second Node process. Both reuse the existing fixtures.
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

describe("MarkdownRenderer integration", () => {
  it("keeps shared semantics and URL policy in parity with real Streamdown", () => {
    const fixture = path.join(
      process.cwd(),
      "tests/integration/fixtures/markdown-renderer-parity.tsx"
    )
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "cognia-markdown-parity-"))
    const bundle = path.join(tempDir, "fixture.cjs")
    let output = ""
    try {
      execFileSync(
        require.resolve("esbuild/bin/esbuild"),
        [
          fixture,
          "--bundle",
          "--platform=node",
          "--format=cjs",
          "--log-level=error",
          // KaTeX's stylesheet and fonts, and the app's: nothing here reads CSS.
          "--loader:.css=empty",
          "--loader:.module.css=empty",
          "--outfile=" + bundle,
        ],
        { encoding: "utf8" }
      )
      output = execFileSync(process.execPath, [bundle], { encoding: "utf8" })
    } finally {
      rmSync(tempDir, { force: true, recursive: true })
    }
    const result = JSON.parse(output) as {
      finalized: Record<string, unknown>
      streaming: Record<string, unknown>
      media: Array<{
        finalized: { invalidParagraphDescendants: number; figures: number; mediaParagraphs: number }
        streaming: { invalidParagraphDescendants: number; figures: number; mediaParagraphs: number }
      }>
      nativeImages: { paragraphs: number; mediaParagraphs: number }
    }

    expect(result.finalized).toEqual(result.streaming)
    expect(result.finalized).toMatchObject({
      orderedListStart: "4",
      tableAlignment: ["left", "center", "right"],
      details: true,
      keyboard: "Cmd",
      tel: 1,
      file: 1,
      unsafe: 0,
      dataImage: 1,
    })
    expect(result.media).toHaveLength(8)
    for (const entry of result.media) {
      expect(entry.finalized.invalidParagraphDescendants).toBe(0)
      expect(entry.streaming.invalidParagraphDescendants).toBe(0)
      expect(entry.finalized.mediaParagraphs).toBeGreaterThan(0)
      expect(entry.streaming.mediaParagraphs).toBeGreaterThan(0)
    }
    expect(result.media[0].finalized.figures).toBe(1)
    expect(result.media[0].streaming.figures).toBe(1)
    expect(result.nativeImages).toEqual({ paragraphs: 2, mediaParagraphs: 0 })
  })

  it("parses long code as one line and returns the trees of the full parsers", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "cognia-markdown-long-code-"))
    const bundle = path.join(tempDir, "fixture.cjs")
    let output = ""
    try {
      execFileSync(
        require.resolve("esbuild/bin/esbuild"),
        [
          "tests/integration/fixtures/markdown-long-code.ts",
          "--bundle",
          "--platform=node",
          "--format=cjs",
          "--log-level=error",
          "--loader:.css=empty",
          "--loader:.module.css=empty",
          "--outfile=" + bundle,
        ],
        { encoding: "utf8" }
      )
      output = execFileSync(process.execPath, [bundle], { encoding: "utf8" })
    } finally {
      rmSync(tempDir, { force: true, recursive: true })
    }
    const result = JSON.parse(output) as {
      documents: number
      different: string[]
      parsed: Record<string, { length: number; read: number }>
      blankFirstLine: { short: string[]; long: boolean[] }
    }

    expect(result.documents).toBeGreaterThan(1_500)
    expect(result.different).toEqual([])
    // The parser never sees the code, unless the fence is not a plain code block.
    expect(result.parsed.alone!.read).toBeLessThan(20)
    expect(result.parsed["in prose"]!.read).toBeLessThan(200)
    expect(result.parsed["not closed"]!.read).toBe(result.parsed["not closed"]!.length)
    expect(result.parsed["in an HTML block"]!.read).toBeGreaterThan(
      result.parsed["in an HTML block"]!.length
    )
    expect(result.blankFirstLine).toEqual({ short: ["\na\n", "\na\n"], long: [true, true] })
  })

  it("draws the D7 feature matrix the same on the finished, sectioned and streaming paths", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "cognia-markdown-matrix-"))
    const bundle = path.join(tempDir, "fixture.cjs")
    const leaves = path.join(tempDir, "leaves.tsx")
    // Each lazy renderer becomes a chunk that names itself, so the fixture
    // counts which renderer a fence or expression reached.
    writeFileSync(
      leaves,
      `
      import React from ${JSON.stringify(require.resolve("react"))}
      const NAMES = ["MathInline", "MathBlock", "MermaidBlock", "DiffBlock", "ChartBlock", "A2UIBlock"]
      export default function dynamic(loader) {
        const source = loader.toString()
        const name = NAMES.find((candidate) => source.includes(candidate)) ?? "unknown"
        return function Chunk(props) {
          return React.createElement(name === "MathInline" ? "span" : "div", { "data-chunk": name }, props.content ?? props.code ?? null)
        }
      }
      export function CodeBlock({ code }) { return <pre>{code}</pre> }
      export function ArtifactCreateButton() { return null }
      export function ChatLink({
        projectRoot, onOpenProjectFile, messageId, isStreaming, allowPlugins, ...props
      }) { return <a {...props} /> }
    `
    )
    let output = ""
    try {
      execFileSync(
        require.resolve("esbuild/bin/esbuild"),
        [
          "tests/integration/fixtures/markdown-renderer-matrix.tsx",
          "--bundle",
          "--platform=node",
          "--format=cjs",
          "--log-level=error",
          "--loader:.css=empty",
          "--loader:.module.css=empty",
          "--external:jest-environment-jsdom",
          ...[
            "math-inline",
            "math-block",
            "mermaid-block",
            "diff-block",
            "chart-block",
            "a2ui-block",
          ].map((name) => `--external:@/components/chat/renderers/${name}`),
          ...[
            "next/dynamic",
            "@/components/chat/renderers/code-block",
            "@/components/artifacts/artifact-create-button",
            "@/components/chat/markdown/chat-link",
          ].map((name) => `--alias:${name}=${leaves}`),
          "--outfile=" + bundle,
        ],
        { encoding: "utf8" }
      )
      output = execFileSync(process.execPath, [bundle], {
        encoding: "utf8",
        timeout: 20000,
        env: { ...process.env, NODE_PATH: path.join(process.cwd(), "node_modules") },
      })
    } finally {
      rmSync(tempDir, { force: true, recursive: true })
    }
    type Summary = Record<string, unknown> & { headingIds: string[]; sections: number }
    interface Outline {
      math: string[]
      code: string[]
      inlineCode: string[]
      links: Array<[text: string, href: string]>
      images: number
      ids: string[]
      dangling: unknown[]
      looseItems: number
      text: string
    }
    interface Comparison {
      finalized: Outline
      streaming: Outline
      corrupted: number
    }
    const result = JSON.parse(output.split("\nMARKDOWN_MATRIX_RESULT=").at(-1)!) as {
      literals: Comparison
      formulas: Comparison
      anchors: Comparison
      references: Comparison
      page: string[]
      features: { finalized: Summary; streaming: Summary }
      long: { finalized: Summary; sections: Summary; streaming: Summary }
      definitions: { finalized: Summary; sections: Summary; streaming: Summary }
      mentions: { strong: number; chips: string[][] }
      errors: string[]
    }
    const withoutSections = ({ sections: _sections, ...rest }: Summary) => rest
    /** Ids without their message's scope, which differs per renderer here. */
    const names = (drawn: Summary) =>
      drawn.headingIds.map((id) => id.replace(/^_r_\w+_-|^r\w+-/, ""))

    expect(result.errors).toEqual([])
    expect({
      ...withoutSections(result.features.streaming),
      headingIds: names(result.features.streaming),
    }).toEqual({
      ...withoutSections(result.features.finalized),
      headingIds: names(result.features.finalized),
    })
    expect(names(result.features.finalized)).toEqual(["setup", "setup-1", "setup-2"])
    expect(result.features.finalized).toMatchObject({
      math: 2,
      rawLatex: false,
      diff: 1,
      mermaid: 1,
      file: 1,
      web: 1,
      unsafe: 0,
    })

    const ids = Array.from({ length: 12 }, (_, index) => (index ? `setup-${index}` : "setup"))
    expect(result.long.sections.sections).toBe(3)
    for (const drawn of [result.long.finalized, result.long.sections, result.long.streaming]) {
      expect(names(drawn)).toEqual(ids)
    }

    // A mention keeps the Markdown around it; links and code stay literal.
    expect(result.mentions).toEqual({
      strong: 1,
      chips: [["@Alice", "Alice", "rgb(1, 2, 3)"]],
    })

    expect(result.definitions.sections.sections).toBe(0)
    for (const drawn of [
      result.definitions.finalized,
      result.definitions.sections,
      result.definitions.streaming,
    ]) {
      // GFM adds its own (screen-reader) "Footnotes" heading with a fixed id.
      expect(names(drawn)).toEqual([...ids, "footnote_label"])
      expect(drawn).toMatchObject({ reference: 1, footnotes: 1 })
    }

    // Streamed a character at a time, every text ends as its finished render,
    // and no frame on the way shows a repair of the unfinished Markdown in it.
    for (const text of ["literals", "formulas", "anchors", "references"] as const) {
      const { finalized, streaming, corrupted } = result[text]
      expect({ section: text, ...streaming }).toEqual({ section: text, ...finalized })
      expect({ text, corrupted }).toEqual({ text, corrupted: 0 })
    }

    // R01: what the author wrote literally reaches the page as written.
    expect(result.literals.finalized).toMatchObject({
      math: [],
      code: [
        "const re = /\\(hi\\)|\\[a-z\\]/g // $1 and $$\n\\[\n  x\n\\]",
        "\\(a\\) \\[b\\]\n$$\nc\n$$",
        "indented \\(x\\)\n\\[y\\] $z$",
        "grep '\\(a\\)' $HOME",
        "\\[q\\]",
      ],
      inlineCode: ["\\(x\\)", "\\[y\\] ` z", "$a$", "$$b$$", "\\[n\\]", "\\(t\\)", "$u$"],
    })
    expect(result.literals.finalized.text).toContain("Escaped\\(x\\)and\\[2pt],$5and$6.")

    // R12: a formula alone on its lines is display math, on one line or more;
    // inside a sentence it is inline. Same component on both paths.
    expect(result.formulas.finalized.math).toEqual([
      ...["a_1", "b", "c", "d"].map((formula) => `inline ${formula}`),
      "display e^2",
      "display f^2",
      "display g\n+ h\n- i",
      "display j\n= k",
      "display [0, 1) \\\\[2pt] \\text{ if \\(l>0\\)}",
      "display m",
      "inline 5~cm",
      "inline n",
      "display o\n+ p",
      "display q",
      "display r\n> s",
      "inline t",
      "inline u",
    ])
    expect(result.formulas.finalized.text).toContain("[notclosedand$5")

    // R09, R10: every id once, and every link inside the message reaches it.
    const { ids: anchorIds, links, dangling } = result.anchors.finalized
    expect(new Set(anchorIds).size).toBe(anchorIds.length)
    expect(anchorIds).toEqual(
      expect.arrayContaining(
        ["setup", "setup-1", "setup-1-1", "setup-2", "安装", "own", "own-1", "price-x-1-of-y"].map(
          (name) => `m1-0-${name}`
        )
      )
    )
    expect(dangling).toEqual([])
    expect(links).toEqual(
      [
        ["one", "setup"],
        ["two", "setup-1"],
        ["three", "setup-1-1"],
        ["four", "安装"],
        ["own", "own"],
        ["1", "footnote_fn-a"],
        ["1", "footnote_fn-a"],
        ["2", "footnote_fn-b"],
        ["↩", "footnote_fnref-a"],
        ["↩2", "footnote_fnref-a-2"],
        ["↩", "footnote_fnref-b"],
      ].map(([label, name]) => [label, `#m1-0-${name}`])
    )
    expect(new Set(result.page).size).toBe(36)

    // R11: blocks drawn before their definition arrived.
    expect(result.references.finalized).toMatchObject({
      images: 1,
      inlineCode: ["[guide]"],
      links: [
        ["the guide", "https://example.com/guide"],
        ["the guide", "https://example.com/guide"],
        ["again", "https://example.com/guide"],
        ["quoted", "https://example.com/quoted"],
        ["guide", "https://example.com/guide"],
      ],
      ids: ["m1-0-about-the-guide", "m1-0-about-the-guide-1"],
    })
  }, 30000)

  it("keeps real Markdown loading, success and error states valid through SSR and hydration", () => {
    const tempDir = mkdtempSync(path.join(os.tmpdir(), "cognia-markdown-states-"))
    const bundle = path.join(tempDir, "fixture.cjs")
    const leaves = path.join(tempDir, "leaves.tsx")
    // Keep the production parser, pre/code routing, loading callbacks and error
    // boundaries. Replace only chunk payloads and unrelated toolbar/link IO.
    writeFileSync(
      leaves,
      `
      import React from ${JSON.stringify(require.resolve("react"))}
      import { withMathErrorBoundary } from ${JSON.stringify(path.join(process.cwd(), "components/chat/renderers/math-error-boundary.tsx"))}
      export default function dynamic(loader, options) {
        const inline = loader.toString().includes("MathInline")
        const math = inline || loader.toString().includes("MathBlock")
        function Chunk({content}) {
          if (process.env.MARKDOWN_RENDER_STATE === "loading") return options.loading()
          if (process.env.MARKDOWN_RENDER_STATE === "error") throw new Error("fixture renderer failure")
          return React.createElement(inline ? "span" : "div", {"data-chunk": true}, content)
        }
        return math ? withMathErrorBoundary(Chunk, props => props.content, inline) : Chunk
      }
      export function CodeBlock({code}) { return <pre>{code}</pre> }
      export function ArtifactCreateButton() { return null }
      export function ChatLink({href,children}) { return <a href={href}>{children}</a> }
    `
    )
    let output = ""
    try {
      execFileSync(
        require.resolve("esbuild/bin/esbuild"),
        [
          "tests/integration/fixtures/markdown-renderer-states.tsx",
          "--bundle",
          "--platform=node",
          "--format=cjs",
          "--log-level=error",
          "--loader:.css=empty",
          "--loader:.module.css=empty",
          "--external:jest-environment-jsdom",
          ...[
            "math-inline",
            "math-block",
            "mermaid-block",
            "diff-block",
            "chart-block",
            "a2ui-block",
          ].map((name) => `--external:@/components/chat/renderers/${name}`),
          ...[
            "next/dynamic",
            "@/components/chat/renderers/code-block",
            "@/components/artifacts/artifact-create-button",
            "@/components/chat/markdown/chat-link",
          ].map((name) => `--alias:${name}=${leaves}`),
          "--outfile=" + bundle,
        ],
        { encoding: "utf8" }
      )
      output = execFileSync(process.execPath, [bundle], {
        encoding: "utf8",
        timeout: 20000,
        env: { ...process.env, NODE_PATH: path.join(process.cwd(), "node_modules") },
      })
    } finally {
      rmSync(tempDir, { force: true, recursive: true })
    }
    const { results, failures } = JSON.parse(output.split("\nMARKDOWN_STATE_RESULT=").at(-1)!) as {
      results: Array<{
        state: string
        content: string
        inline: boolean
        invalidServerElements: number
        invalidClientElements: number
        hasParagraph: boolean
        hasBlock: boolean
        hasLoading: boolean
        hasError: boolean
      }>
      failures: string[]
    }
    expect(failures).toEqual([])
    expect(results).toHaveLength(93)
    for (const result of results) {
      expect(result).toMatchObject({ invalidServerElements: 0, invalidClientElements: 0 })
      expect(result.hasBlock).toBe(!result.inline)
      if (result.inline) expect(result.hasParagraph).toBe(true)
    }
    for (const state of ["loading", "success", "error"]) {
      const mermaid = results.find(
        (result) => result.state === state && result.content.startsWith("```mermaid")
      )!
      expect(mermaid.hasLoading).toBe(state === "loading")
      expect(mermaid.hasError).toBe(state === "error")
      const math = results.find(
        (result) => result.state === state && result.content === "Before $x^2$ after"
      )!
      expect(math.hasLoading).toBe(state === "loading")
      expect(math.hasError).toBe(state === "error")
    }
  }, 30000)
})
