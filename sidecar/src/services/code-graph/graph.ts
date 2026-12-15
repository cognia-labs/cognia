// Graph traversals over a code-graph store.
//
// Pure over the store interface (`CodeGraphStore`):
//   - callers(id)  : transitive incoming `calls`/`references` edges
//   - callees(id)  : transitive outgoing `calls`/`references` edges
//   - impact(id)   : blast radius — reverse closure over calls/imports/extends/
//                    implements (who breaks if `id` changes)
//
// All BFS traversals carry a visited-set so cycles terminate, and a depth cap.

import type { CodeGraphStore, GraphNode } from "./store.ts"

/** The store reads a traversal needs. */
export type GraphReader = Pick<CodeGraphStore, "edgesFrom" | "edgesTo" | "getNode">

const CALL_KINDS: ReadonlySet<string> = new Set(["calls", "references"])
const IMPACT_KINDS: ReadonlySet<string> = new Set([
  "calls",
  "references",
  "imports",
  "extends",
  "implements",
])

const DEFAULT_DEPTH = 3

/**
 * Hard cap on nodes returned by one BFS traversal. Exported because a result
 * that reaches this cap is a FLOOR, not a total — `codegraph_impact` must not
 * present a capped count as the true blast radius.
 */
export const GRAPH_TRAVERSAL_MAX = 500
const MAX_RESULTS = GRAPH_TRAVERSAL_MAX

/** A node a traversal reached, at its hop distance from the start. */
export interface Reached {
  id: string
  distance: number
  node: GraphNode | null
}

/** A result at exactly the cap may still be complete. */
export type Traversal = Reached[] & { incomplete?: boolean }

/** Breadth-first closure from `startId` following edges in `direction`. */
function bfs(
  store: GraphReader,
  startId: string,
  {
    direction,
    kinds,
    depth = DEFAULT_DEPTH,
    max = MAX_RESULTS,
  }: { direction: "in" | "out"; kinds: ReadonlySet<string>; depth?: number; max?: number }
): Traversal {
  const visited = new Set([startId])
  const out: Reached[] = []
  let frontier = [startId]
  const cap = Math.max(0, depth)
  for (let dist = 1; dist <= cap && frontier.length > 0; dist++) {
    const next: string[] = []
    for (const id of frontier) {
      const edges = direction === "in" ? store.edgesTo(id) : store.edgesFrom(id)
      for (const e of edges) {
        if (!kinds.has(e.kind)) continue
        const neighbour = direction === "in" ? e.source : e.target
        if (!neighbour || visited.has(neighbour)) continue
        if (out.length === max) return Object.assign(out, { incomplete: true })
        visited.add(neighbour)
        out.push({ id: neighbour, distance: dist, node: store.getNode(neighbour) })
        next.push(neighbour)
      }
    }
    frontier = next
  }
  return out
}

/** Who calls / references `id` (transitively). */
export function callers(store: GraphReader, id: string, depth = DEFAULT_DEPTH): Traversal {
  return bfs(store, id, { direction: "in", kinds: CALL_KINDS, depth })
}

/** What `id` calls / references (transitively). */
export function callees(store: GraphReader, id: string, depth = DEFAULT_DEPTH): Traversal {
  return bfs(store, id, { direction: "out", kinds: CALL_KINDS, depth })
}

/** Blast radius: everything that transitively depends on `id`. */
export function impact(store: GraphReader, id: string, depth = DEFAULT_DEPTH): Traversal {
  return bfs(store, id, { direction: "in", kinds: IMPACT_KINDS, depth })
}

export const __TESTING__ = { CALL_KINDS, IMPACT_KINDS, DEFAULT_DEPTH }
