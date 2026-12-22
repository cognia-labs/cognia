import test from "node:test"
import assert from "node:assert/strict"

import {
  MAX_SECTION_TEXT,
  SECTION_KIND,
  blankFrontMatter,
  extractMarkdown,
  sectionIdOf,
} from "./markdown.ts"

const sections = (source: string, file = "docs/guide.md") =>
  extractMarkdown(file, source).nodes.filter((node) => node.kind === SECTION_KIND)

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
  const result = extractMarkdown("docs/guide.md", source)
  assert.equal(result.language, "markdown")
  assert.deepEqual(result.errors, [])
  const rows = result.nodes
    .filter((node) => node.kind === SECTION_KIND)
    .map((node) => [node.name, node.qualified_name, node.start_line, node.end_line])
  assert.deepEqual(rows, [
    ["Guide", "docs/guide.md#Guide", 1, 4],
    ["Install", "docs/guide.md#Guide > Install", 5, 8],
    ["Windows", "docs/guide.md#Guide > Install > Windows", 9, 11],
    ["Usage", "docs/guide.md#Guide > Usage", 12, 13],
  ])
  const install = result.nodes.find((node) => node.name === "Install")!
  assert.equal(install.signature, "## Install")
  // The body stops at the nested heading; that text belongs to the child.
  assert.equal(install.docstring, "Run pnpm install.")
  assert.equal(install.language, "markdown")
})

test("a section contains its nested sections; top-level sections hang off the file", () => {
  const result = extractMarkdown("a.md", "# A\n\n## B\n\n### C\n\n# D\n")
  const byName = new Map(result.nodes.map((node) => [node.name, node.id]))
  const pairs = result.edges.map((edge) => [edge.source, edge.target, edge.kind, edge.provenance])
  assert.deepEqual(pairs, [
    ["a.md", byName.get("A"), "contains", "markdown"],
    [byName.get("A"), byName.get("B"), "contains", "markdown"],
    [byName.get("B"), byName.get("C"), "contains", "markdown"],
    ["a.md", byName.get("D"), "contains", "markdown"],
  ])
  const file = result.nodes.find((node) => node.kind === "file")!
  assert.equal(file.id, "a.md")
  assert.equal(file.node_count, 4)
})

test("a # inside a code fence is not a heading", () => {
  const source = "# Real\n\n```sh\n# not a heading\necho hi\n```\n"
  const rows = sections(source)
  assert.deepEqual(
    rows.map((node) => node.name),
    ["Real"]
  )
  assert.match(rows[0]!.docstring ?? "", /# not a heading/)
})

test("front matter is skipped and every line number still matches the file", () => {
  const source = "---\ntitle: Guide\n---\n\n# First\n\nBody.\n"
  assert.equal(blankFrontMatter(source).split("\n").length, source.split("\n").length)
  const rows = sections(source)
  assert.deepEqual(
    rows.map((node) => [node.name, node.start_line]),
    [["First", 5]]
  )
  // The closing `---` is not read as a setext underline for `title: Guide`.
  assert.equal(
    rows.some((node) => node.name.includes("title")),
    false
  )
})

test("TOML front matter is blanked too; an unclosed block is left alone", () => {
  assert.equal(blankFrontMatter("+++\na = 1\n+++\n# H\n"), "   \n     \n   \n# H\n")
  assert.equal(blankFrontMatter("---\nnot closed\n# H\n"), "---\nnot closed\n# H\n")
  assert.equal(blankFrontMatter("# H\n---\n"), "# H\n---\n")
})

test("text before the first heading is a preamble section named after the file", () => {
  const rows = sections("Some intro.\n\n# Title\n", "docs/setup.mdx")
  assert.deepEqual(
    rows.map((node) => [node.name, node.qualified_name, node.start_line, node.end_line]),
    [
      ["setup", "docs/setup.mdx#", 1, 2],
      ["Title", "docs/setup.mdx#Title", 3, 3],
    ]
  )
  assert.equal(rows[0]!.docstring, "Some intro.")
})

test("an empty preamble and an empty file add no sections", () => {
  assert.deepEqual(
    sections("\n\n# Only\n").map((node) => node.name),
    ["Only"]
  )
  const empty = extractMarkdown("e.md", "")
  assert.deepEqual(
    empty.nodes.map((node) => node.kind),
    ["file"]
  )
  assert.equal(empty.nodes[0]!.node_count, 0)
})

test("heading text drops inline markup; a blank heading gets a placeholder name", () => {
  const rows = sections("# The `run` *command*\n\n#\n")
  assert.deepEqual(
    rows.map((node) => node.name),
    ["The run command", "(untitled 3)"]
  )
})

test("a long table stays searchable to its last row, cut between lines", () => {
  const table = Array.from({ length: 40 }, (_, i) => `| row-${i} | ${"x".repeat(1_000)} |`)
  const source = ["# Map", "", ...table, "", "## Next", "", "Short."].join("\n")
  const result = extractMarkdown("docs/map.md", source)
  const rows = result.nodes.filter((node) => node.kind === SECTION_KIND)
  const [map, ...parts] = rows.filter((node) => node.name === "Map")
  assert.ok(parts.length > 1)
  // The section still spans its whole text, under the id it always had.
  assert.deepEqual(
    [map!.id, map!.start_line, map!.end_line],
    ["docs/map.md::docs/map.md#Map::1", 1, 43]
  )
  // Together the parts hold every line, in order and once.
  const text = [map!, ...parts].map((node) => node.docstring).join("\n")
  assert.equal(text, table.join("\n"))
  const lines = source.split("\n")
  for (const part of parts) {
    assert.ok(part.docstring!.length <= MAX_SECTION_TEXT)
    assert.equal(
      lines
        .slice(part.start_line - 1, part.end_line)
        .join("\n")
        .trim(),
      part.docstring
    )
    assert.equal(sectionIdOf(part.id), map!.id)
    assert.ok(result.edges.some((edge) => edge.source === map!.id && edge.target === part.id))
  }
  assert.equal(new Set(rows.map((node) => node.id)).size, rows.length)
  assert.equal(new Set(rows.map((node) => node.qualified_name)).size, rows.length)
  assert.equal(sectionIdOf(map!.id), map!.id)
  // Nesting ignores the parts.
  const next = rows.find((node) => node.name === "Next")!
  assert.ok(result.edges.some((edge) => edge.source === map!.id && edge.target === next.id))
})

test("a body of exactly the limit is one node, and a long preamble continues too", () => {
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
  assert.match(rows[1]!.docstring!, /last-word$/)
})

test("setext headings count, and one overlong line keeps its start", () => {
  const long = "x".repeat(MAX_SECTION_TEXT + 500)
  const rows = sections(`Title\n=====\n\n${long}\n`)
  assert.equal(rows[0]!.name, "Title")
  assert.equal(rows[0]!.signature, "Title\n=====")
  assert.equal(rows[0]!.docstring!.length, MAX_SECTION_TEXT)
})

test("duplicate headings in one file get distinct ids", () => {
  const rows = sections("# Notes\n\n# Notes\n")
  assert.equal(rows.length, 2)
  assert.notEqual(rows[0]!.id, rows[1]!.id)
})
