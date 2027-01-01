// D7 feature matrix: the finished renderer (`MarkdownRenderer`, one tree), a
// long finished reply drawn as lazy sections (`FinalizedLongTextPart`) and the
// streaming branch (`StreamingTextPart`, one Streamdown tree per block) must
// agree on everything the shared configuration decides. Runs outside Jest's
// simplified react-markdown mock; only the expensive leaf renderers are
// replaced (the heavy test aliases `next/dynamic` to a chunk that names its
// renderer).
import React, { act } from "react"
import { createRoot } from "react-dom/client"
import { createRequire } from "node:module"
import { NextIntlClientProvider } from "next-intl"

import { MarkdownRenderer } from "@/components/chat/markdown-renderer"
import { FinalizedLongTextPart, StreamingTextPart } from "@/components/chat/streaming-text-part"
import { TooltipProvider } from "@/components/ui/tooltip"
import messages from "@/i18n/messages/en.json"

const features = [
  "## Setup",
  "",
  "Inline \\(x^2\\) and display:",
  "",
  "\\[y^2\\]",
  "",
  "## Setup",
  "",
  "```diff\n-old\n+new\n```",
  "",
  "```mermaid\ngraph TD\n  A-->B\n```",
  "",
  "[project](file:///repo/file.ts) [site](https://example.com) [unsafe](javascript:alert(1))",
  "",
  "### Setup",
].join("\n")

// Twenty-four blocks: three lazy sections, the same heading in each.
const long = Array.from({ length: 12 }, (_, index) => `## Setup\n\nParagraph ${index}.`).join(
  "\n\n"
)

// A tree resolves references and footnotes only against its own definitions,
// so a reply with any renders as one tree on every path.
const definitions = [
  long,
  "See [the guide][guide] and a claim.[^1]",
  "[guide]: https://example.com/guide",
  "[^1]: The source.",
].join("\n\n")

// What the source writes literally: no delimiter in it is math (R01).
const literals = [
  "Call `\\(x\\)`, ``\\[y\\] ` z``, `$a$` and `$$b$$`.",
  '```js title="regex"\nconst re = /\\(hi\\)|\\[a-z\\]/g // $1 and $$\n\\[\n  x\n\\]\n```',
  "~~~tex\n\\(a\\) \\[b\\]\n$$\nc\n$$\n~~~",
  "    indented \\(x\\)\n    \\[y\\] $z$",
  "- item\n\n  ```sh\n  grep '\\(a\\)' $HOME\n  ```\n\n  - nested `\\[n\\]`",
  "> ```\n> \\[q\\]\n> ```",
  "| a | b |\n|---|---|\n| `\\(t\\)` | `$u$` |",
  "Escaped \\\\(x\\\\) and \\\\[2pt], \\$5 and \\$6.",
].join("\n\n")

// Every delimiter, alone on its lines and inside a sentence (R12).
const formulas = [
  "Inline \\(a_1\\), $b$, \\[c\\] and $$d$$ in a sentence.",
  "\\[e^2\\]",
  "$$f^2$$",
  "\\[\ng\n+ h\n- i\n\\]",
  "$$\nj\n= k\n$$",
  "\\[ [0, 1) \\\\[2pt] \\text{ if \\(l>0\\)} \\]",
  "Text above\n\\[m\\]\ntext below with \\(5~cm\\).",
  "1. one $n$\n\n   \\[\n   o\n   + p\n   \\]\n\n2. two\n\n   - $$q$$",
  "> \\[\n> r\n> > s\n> \\]",
  "| a | b |\n|---|---|\n| \\(t\\) | $u$ |",
  "\\[not closed and $5",
].join("\n\n")

// Two headings called Setup and one called Setup-1, links to each, anchors the
// author wrote, and footnotes (R09, R10).
const anchors = [
  "[one](#setup) [two](#setup-1) [three](#setup-1-1) [four](#%E5%AE%89%E8%A3%85) [own](#own)",
  "## Setup",
  "## Setup",
  "## Setup-1",
  "## 安装",
  "## Price $x_1$ of \\(y\\)",
  '<a id="own"></a>Here.',
  '<p id="own">Again.</p>',
  "- [ ] task[^a]",
  "A claim.[^a] Another.[^b]",
  "[^a]: The source.\n\n    More of it.",
  "[^b]: Other.",
  "## Setup",
].join("\n\n")

// Definitions after, before, between and inside other blocks (R11).
const references = [
  "1. See [the guide][Guide]",
  "2. and ![pic][image]",
  "Plain.",
  "## About [the guide][guide]",
  "## About the guide",
  "`[guide]` stays code.",
  '[guide]: https://example.com/guide "Guide"',
  "> [quoted]: https://example.com/quoted",
  "[image]: https://example.com/i.png",
  "Later [again][guide], [quoted] and [unknown].",
  "[guide]: https://example.com/second",
  "End [guide].",
].join("\n\n")

/** What a reader gets, whichever engine drew it. */
function outline(container: Element) {
  const copy = container.cloneNode(true) as Element
  const math: string[] = []
  const code: string[] = []
  for (const formula of copy.querySelectorAll(
    '[data-chunk="MathBlock"], [data-chunk="MathInline"], .katex-display, .katex'
  )) {
    if (!copy.contains(formula)) continue
    const kind = formula.matches('[data-chunk="MathBlock"], .katex-display') ? "display" : "inline"
    const source = formula.querySelector("annotation") ?? formula
    math.push(`${kind} ${source.textContent?.trim()}`)
    formula.replaceWith("[math]")
  }
  for (const block of copy.querySelectorAll('pre, [data-streamdown="code-block"]')) {
    if (!copy.contains(block)) continue
    const lines = block.querySelectorAll('[data-streamdown="code-block-body"] code > span')
    code.push(
      lines.length
        ? [...lines].map((line) => line.textContent).join("\n")
        : (block.textContent ?? "")
    )
    block.replaceWith("[code]")
  }
  const links = [...copy.querySelectorAll("a[href]")].map((link) => [
    link.textContent,
    decodeURI(link.getAttribute("href")!),
  ])
  return {
    math,
    code,
    inlineCode: [...copy.querySelectorAll("[data-markdown-inline-code]")].map(
      (span) => span.textContent
    ),
    links,
    images: copy.querySelectorAll("figure").length,
    ids: [...copy.querySelectorAll("[data-anchor-scope] [id]")]
      .map((element) => element.id)
      .filter((id) => !id.startsWith("radix-")),
    // Links whose target is missing, or not the first element with its id.
    dangling: links.filter(
      ([, href]) =>
        href!.startsWith("#") &&
        [...copy.querySelectorAll("[id]")].filter((element) => `#${element.id}` === href).length !==
          1
    ),
    looseItems: copy.querySelectorAll("li > p").length,
    // Blocks drawn apart have no line break between them.
    text: (copy.textContent ?? "").replace(/\s+/g, ""),
  }
}

function summarize(container: Element) {
  const count = (selector: string) => container.querySelectorAll(selector).length
  return {
    headingIds: [...container.querySelectorAll("h1, h2, h3, h4, h5, h6")].map(
      (heading) => heading.id
    ),
    // The finished branch draws math through `<MathInline>` / `<MathBlock>`
    // chunks, Streamdown through KaTeX; either way two expressions render.
    math: count('[data-chunk="MathInline"], [data-chunk="MathBlock"]') + count(".katex"),
    rawLatex: (container.textContent ?? "").includes("\\("),
    diff: count('[data-chunk="DiffBlock"]'),
    mermaid: count('[data-chunk="MermaidBlock"]'),
    file: count('a[href^="file:"]'),
    web: count('a[href^="https:"]'),
    unsafe: count('a[href^="javascript:"]'),
    reference: count('a[href="https://example.com/guide"]'),
    footnotes: count("[data-footnotes] li"),
  }
}

async function main() {
  // JSDOM is supplied by the existing Jest environment, not an app dependency.
  const { JSDOM } = createRequire(require.resolve("jest-environment-jsdom"))("jsdom")
  const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://example.com" })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    MutationObserver: dom.window.MutationObserver,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  // Streamdown follows the end of an open fence; jsdom does not lay out.
  dom.window.Element.prototype.scrollTo ??= () => undefined
  if (!dom.window.matchMedia) {
    Object.assign(dom.window, {
      matchMedia: () => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      }),
    })
  }
  Object.assign(globalThis, { matchMedia: dom.window.matchMedia })

  const originalLog = console.log
  const originalWarn = console.warn
  const originalError = console.error
  const errors: string[] = []
  console.log = () => undefined
  console.warn = () => undefined
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "))

  async function drawWith<T>(
    frames: readonly React.ReactElement[],
    read: (container: HTMLElement) => T,
    onFrame?: (container: HTMLElement) => void
  ): Promise<T> {
    const container = document.createElement("div")
    document.body.append(container)
    const root = createRoot(container)
    for (const element of frames) {
      await act(async () =>
        root.render(
          <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
            <TooltipProvider>{element}</TooltipProvider>
          </NextIntlClientProvider>
        )
      )
      onFrame?.(container)
    }
    // Lazy sections mount on the next frame without IntersectionObserver.
    for (let frame = 0; frame < 4; frame++) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 5)))
    }
    const result = read(container)
    await act(async () => root.unmount())
    container.remove()
    return result
  }

  async function draw(element: React.ReactElement) {
    return drawWith([element], (container) => ({
      ...summarize(container),
      sections: container.querySelectorAll('[data-testid="finalized-markdown-section"]').length,
    }))
  }

  /** The same text finished, and streamed a character at a time. */
  async function compare(content: string) {
    const frames = Array.from(content, (_, end) => (
      <StreamingTextPart
        key="streaming"
        text={content.slice(0, end + 1)}
        anchorScope="m1-0"
        isStreaming
      />
    ))
    // Frames where the completion of unfinished Markdown reached into a formula
    // or a code span, or the stand-ins that keep it out reached the page.
    let corrupted = 0
    return {
      finalized: await drawWith(
        [<MarkdownRenderer key="finalized" content={content} anchorScope="m1-0" />],
        outline
      ),
      streaming: await drawWith(frames, outline, (container) => {
        if (/streamdown:incomplete|[\uFDD0-\uFDEF]/.test(container.innerHTML)) corrupted++
      }),
      corrupted,
    }
  }

  try {
    const result = {
      features: {
        finalized: await draw(<MarkdownRenderer content={features} />),
        streaming: await draw(<StreamingTextPart text={features} isStreaming />),
      },
      long: {
        finalized: await draw(<MarkdownRenderer content={long} />),
        sections: await draw(<FinalizedLongTextPart text={long} />),
        streaming: await draw(<StreamingTextPart text={long} isStreaming />),
      },
      definitions: {
        finalized: await draw(<MarkdownRenderer content={definitions} />),
        sections: await draw(<FinalizedLongTextPart text={definitions} />),
        streaming: await draw(<StreamingTextPart text={definitions} isStreaming />),
      },
      literals: await compare(literals),
      formulas: await compare(formulas),
      anchors: await compare(anchors),
      references: await compare(references),
      // Two messages with the same text, and one drawn in sections.
      page: await drawWith(
        [
          <React.Fragment key="page">
            <MarkdownRenderer content={long} anchorScope="m1-0" />
            <FinalizedLongTextPart text={long} anchorScope="m2-0" />
            <StreamingTextPart text={long} anchorScope="m3-0" isStreaming />
          </React.Fragment>,
        ],
        (container) => outline(container).ids
      ),
      mentions: await (async () => {
        const container = document.createElement("div")
        document.body.append(container)
        const root = createRoot(container)
        await act(async () =>
          root.render(
            <NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
              <TooltipProvider>
                <MarkdownRenderer
                  content={"**Hi** @Alice, see `@Alice` and [@Alice](https://example.com)"}
                  mentions={[{ name: "Alice", color: "rgb(1, 2, 3)" }]}
                />
              </TooltipProvider>
            </NextIntlClientProvider>
          )
        )
        const chips = [...container.querySelectorAll("[data-mention]")]
        const summary = {
          strong: container.querySelectorAll("strong").length,
          chips: chips.map((chip) => [
            chip.textContent,
            chip.getAttribute("data-mention"),
            (chip as HTMLElement).style.color,
          ]),
        }
        await act(async () => root.unmount())
        container.remove()
        return summary
      })(),
      errors,
    }
    process.stdout.write("\nMARKDOWN_MATRIX_RESULT=" + JSON.stringify(result))
  } finally {
    console.log = originalLog
    console.warn = originalWarn
    console.error = originalError
    dom.window.close()
  }
}

// Logger transports used by the real error boundaries keep background timers.
void main().then(() => process.exit(0))
