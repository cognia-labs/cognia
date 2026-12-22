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
// between lines: the section keeps the first piece, and each later piece is a
// `section` node of its own, spanning just its lines, that the section contains.
//
// Parsing is CommonMark (`mdast-util-from-markdown`), so a `#` inside a code
// fence is not a heading. A leading YAML (`---`) or TOML (`+++`) front-matter
// block is blanked first, line for line, so its delimiter is not read as a
// setext underline and every line number still matches the file.

import path from "node:path"

import { fromMarkdown } from "mdast-util-from-markdown"

import { fileNodeId, nodeId, type ExtractResult, type ExtractedNode } from "./extract-result.ts"
import type { GraphEdge } from "./store.ts"

/** The section kind, as the store and the tools see it. */
export const SECTION_KIND = "section"

/**
 * The longest text one node keeps for search. A longer body continues in part
 * nodes; a single line longer than this (embedded data) keeps only its start.
 */
export const MAX_SECTION_TEXT = 8_000

/** The id of the section `id` is a later part of, or `id` itself. */
export function sectionIdOf(id: string): string {
  return id.replace(/(::\d+)~\d+$/, "$1")
}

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

function blankNode(filePath: string, now: number): Omit<ExtractedNode, "id" | "kind"> {
  return {
    name: "",
    qualified_name: "",
    file_path: filePath,
    language: "markdown",
    start_line: 1,
    start_col: 0,
    end_line: 1,
    end_col: 0,
    docstring: null,
    signature: null,
    visibility: null,
    is_exported: 0,
    is_async: 0,
    is_static: 0,
    return_type: null,
    updated_at: now,
  }
}

interface BodyPart {
  startLine: number
  endLine: number
  text: string
}

/** Lines `from`–`to` as consecutive parts of at most `MAX_SECTION_TEXT`; blank text is no part. */
function bodyParts(lines: readonly string[], from: number, to: number): BodyPart[] {
  const parts: BodyPart[] = []
  let start = from
  let length = 0
  const flush = (end: number) => {
    const text = lines
      .slice(start - 1, end)
      .join("\n")
      .trim()
    if (text) parts.push({ startLine: start, endLine: end, text: text.slice(0, MAX_SECTION_TEXT) })
    start = end + 1
    length = 0
  }
  for (let line = from; line <= to; line += 1) {
    const size = lines[line - 1]!.length
    if (line > start && length + 1 + size > MAX_SECTION_TEXT) flush(line - 1)
    length += line > start ? size + 1 : size
  }
  if (start <= to) flush(to)
  return parts
}

/** Split one Markdown file into a file node and its heading sections. */
export function extractMarkdown(filePath: string, source: string): ExtractResult {
  const now = Date.now()
  // Front matter is metadata, not prose: blanked, it is neither a heading nor
  // a preamble, and the line numbers still match the file.
  const text = blankFrontMatter(source)
  const lines = text.split(/\r?\n/)
  // A trailing newline ends the last line; it does not start another.
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop()
  const fileId = fileNodeId(filePath)
  const fileNode: ExtractedNode = {
    ...blankNode(filePath, now),
    id: fileId,
    kind: "file",
    name: path.basename(filePath),
    qualified_name: filePath,
    end_line: lines.length,
  }
  const nodes: ExtractedNode[] = [fileNode]
  const edges: GraphEdge[] = []
  const errors: string[] = []

  let tree: MdNode
  try {
    tree = fromMarkdown(text) as MdNode
  } catch (error) {
    errors.push(`parse: ${(error as Error | null)?.message ?? error}`)
    return { nodes, edges, unresolved: [], language: "markdown", errors }
  }

  const headings = (tree.children ?? []).filter(
    (node) => node.type === "heading" && node.position && typeof node.depth === "number"
  )

  const contains = (source: string, target: string, line: number) =>
    edges.push({
      source,
      target,
      kind: "contains",
      metadata: null,
      line,
      col: 0,
      provenance: "markdown",
    })

  /** Add a section under `parentId`, with a contained node for each later part of its body. */
  const addSection = (section: ExtractedNode, parentId: string, parts: readonly BodyPart[]) => {
    section.docstring = parts[0]?.text ?? null
    nodes.push(section)
    contains(parentId, section.id, section.start_line)
    parts.slice(1).forEach((part, index) => {
      const id = `${section.id}~${index + 2}`
      nodes.push({
        ...section,
        id,
        qualified_name: `${section.qualified_name} (lines ${part.startLine}-${part.endLine})`,
        start_line: part.startLine,
        end_line: part.endLine,
        docstring: part.text,
      })
      contains(section.id, id, part.startLine)
    })
  }

  const firstHeadingLine = headings[0]?.position!.start.line ?? lines.length + 1
  const preamble = bodyParts(lines, 1, firstHeadingLine - 1)
  if (preamble.length > 0) {
    const name = path.basename(filePath, path.extname(filePath))
    const preambleNode: ExtractedNode = {
      ...blankNode(filePath, now),
      id: nodeId(filePath, `${filePath}#`, 1),
      kind: SECTION_KIND,
      name,
      qualified_name: `${filePath}#`,
      end_line: firstHeadingLine - 1,
    }
    addSection(preambleNode, fileId, preamble)
  }

  /** The open sections by depth: the parent of a heading is the nearest shallower one. */
  const open: Array<{ depth: number; node: ExtractedNode; path: string[] }> = []
  headings.forEach((heading, index) => {
    const start = heading.position!.start.line
    const headingEnd = heading.position!.end.line
    const next = headings[index + 1]?.position!.start.line ?? lines.length + 1
    const end = Math.max(headingEnd, next - 1)
    const title = headingText(heading).replace(/\s+/g, " ").trim() || `(untitled ${start})`
    while (open.length > 0 && open[open.length - 1]!.depth >= heading.depth!) open.pop()
    const parent = open[open.length - 1]
    const headingPath = [...(parent?.path ?? []), title]
    const qualified = `${filePath}#${headingPath.join(" > ")}`
    const node: ExtractedNode = {
      ...blankNode(filePath, now),
      id: nodeId(filePath, qualified, start),
      kind: SECTION_KIND,
      name: title,
      qualified_name: qualified,
      start_line: start,
      end_line: end,
      signature:
        lines
          .slice(start - 1, headingEnd)
          .join("\n")
          .trim() || null,
    }
    addSection(node, parent?.node.id ?? fileId, bodyParts(lines, headingEnd + 1, end))
    open.push({ depth: heading.depth!, node, path: headingPath })
  })

  fileNode.node_count = nodes.length - 1
  return { nodes, edges, unresolved: [], language: "markdown", errors }
}
