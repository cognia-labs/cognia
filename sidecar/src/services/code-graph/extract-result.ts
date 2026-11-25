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

/** The file node id is just its path. */
export function fileNodeId(filePath: string): string {
  return filePath
}
