// Rows of the index, as the answers show them.

import type { CodeSymbol, IndexedFile, Traversal } from "./api.ts"
import type { Traversal as StoredTraversal } from "./graph.ts"
import type { FileRecord, GraphNode } from "./store.ts"

export function symbolOf(node: GraphNode): CodeSymbol {
  return {
    id: node.id,
    kind: node.kind,
    name: node.name,
    qualifiedName: node.qualified_name,
    file: node.file_path,
    language: node.language,
    startLine: node.start_line,
    endLine: node.end_line,
    signature: node.signature,
    documentation: node.docstring,
    visibility: node.visibility,
    returnType: node.return_type,
    isExported: node.is_exported === 1,
    isAsync: node.is_async === 1,
    isStatic: node.is_static === 1,
  }
}

const siteOf = ({
  kind,
  line,
  col,
}: {
  kind: StoredTraversal["reached"][0]["by"]["kind"]
  line: number
  col: number
}) => ({
  kind,
  line,
  column: col,
})

export function traversalOf({ reached, incomplete, uncertain }: StoredTraversal): Traversal {
  return {
    reached: reached.map(({ node, distance, by, through }) => ({
      symbol: symbolOf(node),
      distance,
      by: siteOf(by),
      through: symbolOf(through),
    })),
    incomplete,
    uncertain: {
      ...uncertain,
      samples: uncertain.samples.map(({ node, site, name, why, candidates }) => ({
        symbol: symbolOf(node),
        site: siteOf(site),
        name,
        why,
        candidates: candidates.map(symbolOf),
      })),
    },
  }
}

export const fileOf = (file: FileRecord): IndexedFile => ({
  path: file.path,
  language: file.language,
  // The first node stands for the file itself.
  symbols:
    file.first_node !== null && file.last_node !== null ? file.last_node - file.first_node : null,
  leftOut: file.skipped,
  unread: file.errors ? (JSON.parse(file.errors) as string[]) : [],
})
