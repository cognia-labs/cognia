// Markdown → graph extraction (ADR-0115 §12, D18).
//
// A repository's Markdown joins the code index split by heading, so one
// full-text search finds symbols and the prose that explains them. Each
// heading starts a `section` node that runs to the next heading of any
// level; its heading text is the node name, its body the `docstring` (both
// are in the FTS index), and a section `contains` the sections nested under
// it. Text before the first heading is a section named after the file.
//
// A body longer than `MAX_SECTION_TEXT` (a long table under one heading) is cut
// between lines, and a line longer than that within the line: the section keeps
// the first piece, and each later piece is a `section` node of its own, spanning
// just its text, that the section contains.
//
// Parsing is CommonMark (`mdast-util-from-markdown`), so a `#` inside a code
// fence is not a heading. A leading YAML (`---`) or TOML (`+++`) front-matter
// block is blanked first, line for line, so its delimiter is not read as a
// setext underline and every line number still matches the file.

import path from "node:path"

import { fromMarkdown } from "mdast-util-from-markdown"

import { fileNode, NodeIds, type ExtractedFile, type ExtractedNode } from "./model.ts"

/** The section kind, as the store and the tools see it. */
export const SECTION_KIND = "section"

/** The longest text one node is searched by; a longer body continues in part nodes. */
export const MAX_SECTION_TEXT = 8_000
/** How much of a section's text its node shows without reading the file. */
const PREVIEW_CHARS = 500

interface MdNode {
  type: string
  depth?: number
  value?: string
  children?: MdNode[]
  position?: { start: { line: number; offset?: number }; end: { line: number; offset?: number } }
}

/** Blank a leading front-matter block, keeping its line breaks. */
export function blankFrontMatter(source: string): string {
  const match = /^(---|\+\+\+)[ \t]*\r?\n/.exec(source)
  if (!match) return source
  const fence = match[1]!
  const closing = new RegExp(`\\r?\\n${fence === "+++" ? "\\+\\+\\+" : "---"}[ \\t]*(?:\\r?\\n|$)`)
  const rest = closing.exec(source.slice(match[0].length - 1))
  if (!rest) return source
  const end = match[0].length - 1 + rest.index + rest[0].length
  return source.slice(0, end).replace(/[^\r\n]/g, " ") + source.slice(end)
}

/** The visible text of a heading's inline content. */
function headingText(node: MdNode): string {
  if (typeof node.value === "string" && node.type !== "html") return node.value
  return (node.children ?? []).map(headingText).join("")
}

interface BodyPart {
  startLine: number
  startCol: number
  endLine: number
  endCol: number
  text: string
}

/** Lines `from`–`to` as consecutive parts of at most `MAX_SECTION_TEXT`; blank text is no part. */
function bodyParts(lines: readonly string[], from: number, to: number): BodyPart[] {
  const parts: BodyPart[] = []
  let start = from
  let length = 0
  const add = (
    startLine: number,
    startCol: number,
    endLine: number,
    endCol: number,
    text: string
  ) => {
    const trimmed = text.trim()
    if (trimmed) parts.push({ startLine, startCol, endLine, endCol, text: trimmed })
  }
  const flush = (end: number) => {
    if (start <= end)
      add(start, 0, end, lines[end - 1]!.length, lines.slice(start - 1, end).join("\n"))
    start = end + 1
    length = 0
  }
  for (let line = from; line <= to; line += 1) {
    const text = lines[line - 1]!
    if (text.length > MAX_SECTION_TEXT) {
      flush(line - 1)
      for (let at = 0; at < text.length; at += MAX_SECTION_TEXT) {
        const end = Math.min(text.length, at + MAX_SECTION_TEXT)
        add(line, at, line, end, text.slice(at, end))
      }
      start = line + 1
      continue
    }
    if (line > start && length + 1 + text.length > MAX_SECTION_TEXT) flush(line - 1)
    length += line > start ? text.length + 1 : text.length
  }
  flush(to)
  return parts
}

/** Split one Markdown file into a file node and its heading sections. */
export function extractMarkdown(filePath: string, source: string): ExtractedFile {
  // Front matter is metadata, not prose: blanked, it is neither a heading nor
  // a preamble, and the line numbers still match the file.
  const text = blankFrontMatter(source)
  const lines = text.split(/\r?\n/)
  // A trailing newline ends the last line; it does not start another.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
  const ids = new NodeIds(filePath)
  const nodes: ExtractedNode[] = [fileNode(filePath, path.basename(filePath), lines.length)]
  const tree = fromMarkdown(text) as MdNode
  const headings = (tree.children ?? []).filter(
    (node) => node.type === "heading" && node.position && typeof node.depth === "number"
  )

  /** Add a section under `parent`, with a node for each later part of its body. */
  const addSection = (
    section: Pick<ExtractedNode, "name" | "qualified_name" | "start_line" | "end_line"> &
      Partial<ExtractedNode>,
    parent: number,
    parts: readonly BodyPart[]
  ): number => {
    const index = nodes.length
    const id = ids.next(section.qualified_name)
    const base: ExtractedNode = {
      ...nodes[0]!,
      id,
      kind: SECTION_KIND,
      parent,
      end_col: lines[section.end_line - 1]?.length ?? 0,
      docstring: parts[0]?.text.slice(0, PREVIEW_CHARS) ?? null,
      text: parts[0]?.text ?? "",
      ...section,
    }
    nodes.push(base)
    parts.slice(1).forEach((part, at) => {
      nodes.push({
        ...base,
        id: `${id}::part-${at + 2}`,
        is_part: true,
        parent: index,
        qualified_name: `${section.qualified_name} (lines ${part.startLine}-${part.endLine})`,
        start_line: part.startLine,
        start_col: part.startCol,
        end_line: part.endLine,
        end_col: part.endCol,
        docstring: part.text.slice(0, PREVIEW_CHARS),
        text: part.text,
      })
    })
    return index
  }

  const firstHeadingLine = headings[0]?.position!.start.line ?? lines.length + 1
  const preamble = bodyParts(lines, 1, firstHeadingLine - 1)
  if (preamble.length > 0)
    addSection(
      {
        name: path.basename(filePath, path.extname(filePath)),
        qualified_name: `${filePath}#`,
        start_line: 1,
        end_line: firstHeadingLine - 1,
      },
      0,
      preamble
    )

  /** The open sections by depth: the parent of a heading is the nearest shallower one. */
  const open: Array<{ depth: number; index: number; path: string[] }> = []
  headings.forEach((heading, position) => {
    const start = heading.position!.start.line
    const headingEnd = heading.position!.end.line
    const next = headings[position + 1]?.position!.start.line ?? lines.length + 1
    const end = Math.max(headingEnd, next - 1)
    const title = headingText(heading).replace(/\s+/g, " ").trim() || `(untitled ${start})`
    while (open.length > 0 && open[open.length - 1]!.depth >= heading.depth!) open.pop()
    const parent = open[open.length - 1]
    const headingPath = [...(parent?.path ?? []), title]
    const signature = lines
      .slice(start - 1, headingEnd)
      .join("\n")
      .trim()
    const index = addSection(
      {
        name: title,
        qualified_name: `${filePath}#${headingPath.join(" > ")}`,
        start_line: start,
        end_line: end,
        signature: signature || null,
      },
      parent?.index ?? 0,
      bodyParts(lines, headingEnd + 1, end)
    )
    open.push({ depth: heading.depth!, index, path: headingPath })
  })

  return { language: "markdown", nodes, modules: [], relations: [], links: [], errors: [] }
}
