// Markdown → graph extraction (ADR-0115 §12, D18).
//
// A repository's Markdown joins the code index split by heading, so one
// full-text search finds symbols and the prose that explains them. Each
// heading starts a `section` node that runs to the next heading of any
// level; its heading text is the node name, its body the `docstring` (both
// are in the FTS index), and a section `contains` the sections nested under
// it. Text before the first heading is a section named after the file.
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

/** The longest body a section keeps for search; the rest stays in the file. */
export const MAX_SECTION_TEXT = 8_000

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

function sectionBody(lines: readonly string[], from: number, to: number): string | null {
  const text = lines
    .slice(from - 1, to)
    .join("\n")
    .trim()
  if (!text) return null
  return text.length > MAX_SECTION_TEXT ? text.slice(0, MAX_SECTION_TEXT) : text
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

  const firstHeadingLine = headings[0]?.position!.start.line ?? lines.length + 1
  const preamble = sectionBody(lines, 1, firstHeadingLine - 1)
  if (preamble) {
    const name = path.basename(filePath, path.extname(filePath))
    const preambleNode: ExtractedNode = {
      ...blankNode(filePath, now),
      id: nodeId(filePath, `${filePath}#`, 1),
      kind: SECTION_KIND,
      name,
      qualified_name: `${filePath}#`,
      end_line: firstHeadingLine - 1,
      docstring: preamble,
    }
    nodes.push(preambleNode)
    contains(fileId, preambleNode.id, 1)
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
      docstring: sectionBody(lines, headingEnd + 1, end),
    }
    nodes.push(node)
    contains(parent?.node.id ?? fileId, node.id, start)
    open.push({ depth: heading.depth!, node, path: headingPath })
  })

  fileNode.node_count = nodes.length - 1
  return { nodes, edges, unresolved: [], language: "markdown", errors }
}
