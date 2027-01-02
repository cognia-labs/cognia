import ReactMarkdown, { type Options } from "react-markdown"
import rehypeRaw from "rehype-raw"

import { resolveChatMarkdownConfig } from "@/components/chat/markdown/chat-markdown-config"
import {
  LONG_CODE_CHARS,
  rehypeKeepFirstBlankLine,
  rehypeRawLongCode,
  remarkLongCode,
} from "@/components/chat/markdown/long-code"

/**
 * The trees with and without the long-code step, for hand-picked and random
 * documents. Prints the documents whose trees differ, and how many characters
 * the Markdown parser was given for some of them.
 */
type Plugins = NonNullable<Options["remarkPlugins"]>

const short = LONG_CODE_CHARS / 4
const code = (chars: number, line = "const a = 1 // $x$ **b** <i> `c`\t[d](e)") =>
  Array.from({ length: Math.ceil(chars / (line.length + 1)) }, () => line).join("\n")
const long = code(LONG_CODE_CHARS + 200)
const fence = (body: string, info = "ts", mark = "```") => `${mark}${info}\n${body}\n${mark}`

const documents: Record<string, string> = {
  alone: fence(long),
  "in prose": `Before *this*\n${fence(long)}\nafter [a](b).\n\n# Title\n\n- x\n  - y\n\n| a | b |\n|---|---|\n| 1 | 2 |`,
  "two blocks and a short one": `${fence(long)}\n\ntext\n\n${fence("x")}\n\n${fence(long, "py", "~~~~")}\n\nend^1^ ~~no~~`,
  "no language": fence(long, ""),
  "language and meta": fence(long, 'ts title="a&amp;b" {1,2}'),
  "blank first and last lines": fence(`\n\n${long}\n\n`),
  "other fences inside": fence(`${long}\n\`\`\`js\n~~~\n    \`\`\`\`\n${long}`, "md", "````"),
  "closing fence longer and indented": `\`\`\`ts\n${long}\n   \`\`\`\`\`  \nafter`,
  "not closed": `text\n\n\`\`\`ts\n${long}`,
  "in a list": `- item\n\n  \`\`\`ts\n${long.replace(/^/gm, "  ")}\n  \`\`\`\n- next`,
  "after a list item": `- item\n${fence(long)}\n- next`,
  "in a quote": `> \`\`\`ts\n${long.replace(/^/gm, "> ")}\n> \`\`\`\n\nafter`,
  "in an HTML block": `<div>\n${fence(`${long}\n\n${long}`)}\n</div>\n\nafter`,
  "in a comment": `<!--\n${fence(long)}\n-->\n\nafter`,
  "indented opening, so the closing line looks like one": `  \`\`\`ts\na\n\`\`\`\n\n${long.replaceAll("`", "")}\n\n\`\`\`js\nb\n\`\`\``,
  "after raw HTML left open": `<details><summary>s</summary>\n\n${fence(long)}\n\nafter`,
  "after a raw textarea": `<textarea>\n\n${fence(long)}\n\nafter</textarea>\n\n**b**`,
  "in a raw table": `<table><tr><td>\n\n${fence(long)}\n\n</td></tr></table>`,
  "display math before": `$$\nx\n$$\n\n${fence(long)}`,
  "display math opened before, closed in the code": `\\[ x\n\n${fence(`${long}\n\\]\n${long}`)}\n\n\\] after`,
  "a dollar before and in the code": `costs $5\n${fence(`${long}\n$`)}\nand $6`,
  "a formula around": `$a$ then\n${fence(long)}\n\\(b\\) and $c$`,
  "Windows lines": `a\n\n${fence(long)}\n\nb`.replaceAll("\n", "\r\n"),
  "a null character": fence(`${long}\0`),
  "a noncharacter": fence(`${long}\uFDEF0\uFDEF`),
  "a byte order mark": `\uFEFF${fence(long)}\n\nb`,
  "a footnote after": `a[^1]\n\n${fence(long)}\n\n[^1]: note`,
  "a reference defined after": `[a]\n\n${fence(long)}\n\n[a]: http://x.test`,
  "long inline code": `a \`${"x ".repeat(LONG_CODE_CHARS)}\` b`,
  "an indented block": long.replace(/^/gm, "    "),
}

// A fixed seed, so a failure names a document that can be built again.
let seed = 7
const random = (limit: number) => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed % limit
}
const pieces = [
  "text *a* `b`",
  "",
  "- item",
  "  more",
  "> quote",
  "```",
  "```ts",
  "  ```",
  "````",
  "~~~",
  "<div>",
  "</div>",
  "$$",
  "$x$ and $",
  "\\[ y",
  "\\]",
  "    indented",
  "| a | b |",
  "|---|---|",
  long,
  code(short),
  "===",
  "[a]: b",
  "1. one",
]
for (let index = 0; index < 1_500; index++) {
  documents[`random ${index}`] = Array.from(
    { length: 3 + random(9) },
    () => pieces[random(pieces.length)]
  ).join("\n")
}

const without = (plugins: Plugins) => plugins.filter((plugin) => plugin !== remarkLongCode)

/** The Markdown and HTML trees react-markdown builds for a document. */
function trees(remarkPlugins: Plugins, raw: unknown, document: string, before: Plugins = []) {
  let markdown = ""
  let html = ""
  const keep = (set: (tree: string) => void) => () => (tree: unknown) => {
    set(JSON.stringify(tree))
  }
  ReactMarkdown({
    children: document,
    remarkPlugins: [...remarkPlugins, keep((tree) => (markdown = tree))],
    rehypePlugins: [...before, raw as typeof rehypeRaw, keep((tree) => (html = tree))],
  })
  return { markdown, html }
}

const different: string[] = []
for (const [name, document] of Object.entries(documents)) {
  for (const math of [true, false]) {
    const plugins = resolveChatMarkdownConfig({ math }).remarkPlugins
    const expected = trees(without(plugins), rehypeRaw, document)
    const actual = trees(plugins, rehypeRawLongCode, document)
    if (actual.markdown !== expected.markdown || actual.html !== expected.html) {
      different.push(`${name} (math ${math ? "on" : "off"})`)
    }
  }
}

/** Characters the Markdown parser reads for a document. */
function charactersParsed(document: string): number {
  let read = 0
  function countCharacters(this: unknown) {
    const processor = this as { parser?: (document: string, file: unknown) => unknown }
    const parse = processor.parser!
    processor.parser = (text, file) => {
      read += text.length
      return parse(text, file)
    }
  }
  ReactMarkdown({ children: document, remarkPlugins: [countCharacters, remarkLongCode] })
  return read
}

/** The text of a document's first code block after the HTML step of each path. */
function codeText(document: string): string[] {
  return [rehypeRawLongCode, rehypeRaw].map((raw) => {
    const { html } = trees([remarkLongCode], raw, document, [rehypeKeepFirstBlankLine])
    return JSON.parse(html).children[0].children[0].children[0].value
  })
}

const timed = (run: () => void) => {
  run()
  const samples = Array.from({ length: 9 }, () => {
    const start = performance.now()
    run()
    return performance.now() - start
  })
  return samples.sort((a, b) => a - b)[4]!
}
const plugins = resolveChatMarkdownConfig().remarkPlugins
const block = fence(code(185_000))

process.stdout.write(
  JSON.stringify({
    documents: Object.keys(documents).length,
    different,
    parsed: Object.fromEntries(
      ["alone", "in prose", "not closed", "in an HTML block"].map((name) => [
        name,
        { length: documents[name]!.length, read: charactersParsed(documents[name]!) },
      ])
    ),
    blankFirstLine: {
      short: codeText(fence("\na")),
      long: codeText(fence(`\n${long}`)).map((text) => text === `\n${long}\n`),
    },
    milliseconds: {
      before: timed(() => trees(without(plugins), rehypeRaw, block)),
      after: timed(() => trees(plugins, rehypeRawLongCode, block)),
    },
  })
)
