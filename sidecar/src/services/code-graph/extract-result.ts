// What one file's extraction yields, and the deterministic node ids, shared
// by the source extractor (`./extractor.ts`) and the Markdown one
// (`./markdown.ts`).

import type { GraphEdge, GraphNode, UnresolvedRef } from "./store.ts"

/** A graph node as extracted; the file node also carries its symbol count. */
export type ExtractedNode = GraphNode & { node_count?: number }

/** One file's extraction: the graph pieces plus what went wrong. */
export interface ExtractResult {
  nodes: ExtractedNode[]
  edges: GraphEdge[]
  unresolved: UnresolvedRef[]
  language: string | null
  errors: string[]
}

/** Build the deterministic node id for a symbol. */
export function nodeId(filePath: string, qualifiedName: string, startLine: number): string {
  return `${filePath}::${qualifiedName}::${startLine}`
}

/**
 * `nodeId`, told apart by column from a definition of the same name on the
 * same line (a getter and its setter, a minified file). `taken` collects the
 * file's ids: two nodes with one id would overwrite each other in the store.
 */
export function uniqueNodeId(
  taken: Set<string>,
  filePath: string,
  qualifiedName: string,
  startLine: number,
  startCol: number
): string {
  let id = nodeId(filePath, qualifiedName, startLine)
  if (taken.has(id)) id = `${id}:${startCol}`
  taken.add(id)
  return id
}

/** The file node id is just its path. */
export function fileNodeId(filePath: string): string {
  return filePath
}
