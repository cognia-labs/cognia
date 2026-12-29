// Which symbols and sections answer a query, best first.
//
// Three ways, from sure to loose: what is called exactly that, what holds every
// word of the query, what holds any of them. Each only adds behind the one before
// it, so a loose match never stands in front of an exact one. Within one, the
// full-text rank decides.

import { identifierParts, searchExpressions } from "./search-text.ts"
import type { GraphNode, IndexReader, SearchFilter } from "./store.ts"

/** How a hit was found. */
export type MatchKind = "name" | "all-words" | "any-word"

export interface Candidate {
  node: GraphNode
  match: MatchKind
  /** The content its file was indexed with. */
  hash: string
}

/** The most hits one way of searching is asked for at a time. */
const LARGEST_PAGE = 5_000

/** Names a query spells out: all of it, or the words in it that can only be identifiers. */
function namesIn(query: string): string[] {
  const words = query.split(/\s+/).filter(Boolean)
  if (words.length === 1) return words
  return [...new Set(words.map((word) => word.replace(/^[`'"(]+|[`'"().,:;!?]+$/g, "")))].filter(
    (word) => /^[\w$.#]+$/.test(word) && identifierParts(word).length > 1
  )
}

/** The section a part belongs to stands for all of them. */
const groupOf = (node: GraphNode): string =>
  node.is_part ? node.id.replace(/::part-\d+$/, "") : node.id

/**
 * Candidates for `query`, best first, looked up as they are asked for. A long
 * section counts once, by its best part: every part carries the heading, so one
 * section would otherwise fill the answer.
 */
export function* candidates(
  store: IndexReader,
  query: string,
  filter: SearchFilter,
  page: number
): Generator<Candidate, void, undefined> {
  const expressions = searchExpressions(query)
  const seen = new Set<string>()
  const ways: { match: MatchKind; find: (limit: number) => GraphNode[] }[] = [
    ...namesIn(query).map((name) => ({
      match: "name" as const,
      find: (limit: number) => store.searchName(name, filter, limit),
    })),
    ...(expressions
      ? [
          {
            match: "all-words" as const,
            find: (limit: number) => store.search(expressions.all, filter, limit),
          },
          ...(expressions.any === expressions.all
            ? []
            : [
                {
                  match: "any-word" as const,
                  find: (limit: number) => store.search(expressions.any, filter, limit),
                },
              ]),
        ]
      : []),
  ]
  // Who asks for one name that is there does not want what merely sounds like it.
  const isOneWord = !/\s/.test(query.trim())
  for (const { match, find } of ways) {
    if (match === "any-word" && isOneWord && seen.size > 0) return
    for (let limit = page; ; limit *= 4) {
      const { fresh, isLast } = store.read(() => {
        const nodes = find(limit)
        const fresh: Candidate[] = []
        for (const node of nodes) {
          const group = groupOf(node)
          if (seen.has(group)) continue
          seen.add(group)
          fresh.push({ node, match, hash: store.file(node.file)!.content_hash ?? "" })
        }
        return { fresh, isLast: nodes.length < limit }
      })
      yield* fresh
      if (isLast || limit >= LARGEST_PAGE) break
    }
  }
}
