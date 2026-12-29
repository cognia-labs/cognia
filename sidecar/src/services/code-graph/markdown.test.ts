import test from "node:test"
import assert from "node:assert/strict"

import { blankFrontMatter, extractMarkdown, MAX_SECTION_TEXT } from "./markdown.ts"

const sections = (source: string, file = "docs/guide.md") =>
  extractMarkdown(file, source).nodes.slice(1)

test("each heading is a section running to the next heading of any level", () => {
  const source = [
    "# Guide", // 1
    "", // 2
    "Intro text.", // 3
    "", // 4
    "## Install", // 5
    "", // 6
    "Run pnpm install.", // 7
    "", // 8
    "### Windows", // 9
    "Use Git Bash.", // 10
    "", // 11
    "## Usage", // 12
    "Call run().", // 13
  ].join("\n")
  const { language, errors, nodes } = extractMarkdown("docs/guide.md", source)
  assert.equal(language, "markdown")
  assert.deepEqual(errors, [])
  assert.deepEqual(
    nodes.map((node) => [
      node.kind,
      node.name,
      node.qualified_name,
      node.parent === null ? null : nodes[node.parent]!.name,
      node.start_line,
      node.end_line,
    ]),
    [
      ["file", "guide.md", "docs/guide.md", null, 1, 13],
      ["section", "Guide", "docs/guide.md#Guide", "guide.md", 1, 4],
      ["section", "Install", "docs/guide.md#Guide > Install", "Guide", 5, 8],
      ["section", "Windows", "docs/guide.md#Guide > Install > Windows", "Install", 9, 11],
      ["section", "Usage", "docs/guide.md#Guide > Usage", "Guide", 12, 13],
    ]
  )
  const install = nodes[2]!
  assert.equal(install.signature, "## Install")
  // The body stops at the nested heading; that text belongs to the child.
  assert.equal(install.text, "Run pnpm install.")
  assert.equal(install.docstring, "Run pnpm install.")
})

test("a # inside a code fence is not a heading", () => {
  const rows = sections("# Real\n\n```sh\n# not a heading\necho hi\n```\n")
  assert.deepEqual(
    rows.map((node) => node.name),
    ["Real"]
  )
  assert.match(rows[0]!.text!, /# not a heading/)
})

test("front matter is skipped and every line number still matches the file", () => {
  const source = "---\ntitle: Guide\n---\n\n# First\n\nBody.\n"
  assert.equal(blankFrontMatter(source).split("\n").length, source.split("\n").length)
  // The closing `---` is not read as a setext underline for `title: Guide`.
  assert.deepEqual(
    sections(source).map((node) => [node.name, node.start_line]),
    [["First", 5]]
  )
  assert.equal(blankFrontMatter("+++\na = 1\n+++\n# H\n"), "   \n     \n   \n# H\n")
  assert.equal(blankFrontMatter("---\nnot closed\n# H\n"), "---\nnot closed\n# H\n")
  assert.equal(blankFrontMatter("# H\n---\n"), "# H\n---\n")
})

test("text before the first heading is a section named after the file", () => {
  const rows = sections("Some intro.\n\n# Title\n", "docs/setup.mdx")
  assert.deepEqual(
    rows.map((node) => [node.name, node.qualified_name, node.start_line, node.end_line]),
    [
      ["setup", "docs/setup.mdx#", 1, 2],
      ["Title", "docs/setup.mdx#Title", 3, 3],
    ]
  )
  assert.equal(rows[0]!.text, "Some intro.")
  assert.deepEqual(
    sections("\n\n# Only\n").map((node) => node.name),
    ["Only"]
  )
  assert.deepEqual(sections(""), [])
})

test("heading text drops inline markup; a blank heading gets a placeholder name", () => {
  assert.deepEqual(
    sections("# The `run` *command*\n\n#\n").map((node) => node.name),
    ["The run command", "(untitled 3)"]
  )
  const [setext] = sections("Title\n=====\n")
  assert.deepEqual([setext!.name, setext!.signature], ["Title", "Title\n====="])
})

test("a long table is searchable to its last row, cut between lines", () => {
  const table = Array.from({ length: 40 }, (_, i) => `| row-${i} | ${"x".repeat(1_000)} |`)
  const source = ["# Map", "", ...table, "", "## Next", "", "Short."].join("\n")
  const { nodes } = extractMarkdown("docs/map.md", source)
  const [, map] = nodes
  const parts = nodes.filter((node) => node.is_part)
  assert.ok(parts.length > 1)
  // The section still spans its whole text; its parts hang off it.
  assert.deepEqual(
    [map!.id, map!.start_line, map!.end_line],
    ["docs/map.md::docs/map.md#Map", 1, 43]
  )
  assert.equal([map!, ...parts].map((node) => node.text).join("\n"), table.join("\n"))
  parts.forEach((part, at) => {
    assert.equal(part.id, `${map!.id}::part-${at + 2}`)
    assert.equal(nodes[part.parent!], map)
    assert.ok(part.text!.length <= MAX_SECTION_TEXT)
    const lines = source.split("\n").slice(part.start_line - 1, part.end_line)
    assert.equal(lines.join("\n").trim(), part.text)
    assert.equal(part.docstring, part.text!.slice(0, 500))
  })
  assert.equal(new Set(nodes.map((node) => node.id)).size, nodes.length)
  assert.equal(new Set(nodes.map((node) => node.qualified_name)).size, nodes.length)
  assert.equal(nodes[nodes.find((node) => node.name === "Next")!.parent!], map)
})

test("one line longer than the limit is cut within it, each piece at its place", () => {
  const long = "x".repeat(MAX_SECTION_TEXT) + "tail of the line"
  const [title, tail, ...rest] = sections(`# Title\n\n${long}\n`)
  assert.equal(title!.text, "x".repeat(MAX_SECTION_TEXT))
  assert.equal(tail!.text, "tail of the line")
  assert.deepEqual(
    [tail!.start_line, tail!.start_col, tail!.end_line, tail!.end_col],
    [3, MAX_SECTION_TEXT, 3, long.length]
  )
  assert.deepEqual(rest, [])
})

test("a body of exactly the limit is one node; a long preamble continues too", () => {
  assert.equal(sections(`# A\n${"x".repeat(MAX_SECTION_TEXT)}\n`).length, 1)
  const line = "word ".repeat(1_000).trim()
  const rows = sections(`${line}\n${line} last-word\n\n# A\n`)
  assert.deepEqual(
    rows.map((node) => [node.name, node.start_line]),
    [
      ["guide", 1],
      ["guide", 2],
      ["A", 4],
    ]
  )
  assert.match(rows[1]!.text!, /last-word$/)
})

test("duplicate headings in one file get distinct ids", () => {
  const rows = sections("# Notes\n\n# Notes\n")
  assert.deepEqual(
    rows.map((node) => node.id),
    ["docs/guide.md::docs/guide.md#Notes", "docs/guide.md::docs/guide.md#Notes#2"]
  )
})
