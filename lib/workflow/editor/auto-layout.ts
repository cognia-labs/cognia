/**
 * elkjs-based auto-layout. Takes the current React Flow nodes/edges and
 * returns updated `position` values for each node using ELK's `layered`
 * algorithm — the same one React Flow's official Workflow Editor template uses.
 *
 * elkjs is loaded lazily (dynamic import) so the editor's first paint isn't
 * blocked by the ~250 KB bundle. The function falls back to leaving
 * positions untouched if elkjs isn't available (web fallback only — Tauri
 * always has it).
 */

import type { RFWorkflowEdge, RFWorkflowNode } from "./react-flow-converter"
import type { EditorStore } from "./store"
import type { AutoLayoutDirection } from "@cognia/plugin-contract/lib/workflow/editor/auto-layout"
import { ELK_DIRECTIONS } from "@cognia/plugin-contract/lib/workflow/editor/auto-layout"
export { ELK_DIRECTIONS } from "@cognia/plugin-contract/lib/workflow/editor/auto-layout"
export type { AutoLayoutDirection } from "@cognia/plugin-contract/lib/workflow/editor/auto-layout"

interface ElkNodeShape {
  id: string
  width?: number
  height?: number
  children?: ElkNodeShape[]
  edges?: ElkEdgeShape[]
  layoutOptions?: Record<string, string>
  x?: number
  y?: number
}

interface ElkEdgeShape {
  id: string
  sources: string[]
  targets: string[]
}

interface ElkInstance {
  layout(graph: ElkNodeShape): Promise<ElkNodeShape>
}

const DEFAULT_LAYOUT_OPTIONS = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.layered.spacing.nodeNodeBetweenLayers": "120",
  "elk.spacing.nodeNode": "60",
  "elk.layered.nodePlacement.bk.fixedAlignment": "BALANCED",
  "elk.layered.crossingMinimization.semiInteractive": "true",
}

const DEFAULT_NODE_WIDTH = 220
const DEFAULT_NODE_HEIGHT = 80

export interface AutoLayoutOptions {
  /** Flow direction. Omit for the project default (LR / `RIGHT`). */
  direction?: AutoLayoutDirection
}

let cachedElk: ElkInstance | null = null

async function loadElk(): Promise<ElkInstance | null> {
  if (cachedElk) return cachedElk
  try {
    const mod = await import("elkjs/lib/elk.bundled.js")
    type ElkCtor = new () => ElkInstance
    const ElkCtor = ((mod as unknown as { default?: ElkCtor }).default ??
      (mod as unknown as ElkCtor)) as ElkCtor
    cachedElk = new ElkCtor()
    return cachedElk
  } catch {
    return null
  }
}

/**
 * Run elkjs over the given graph and return new positions for each node.
 * Edges are not modified — React Flow re-routes them automatically once the
 * source/target positions update.
 */
export async function autoLayout(
  nodes: RFWorkflowNode[],
  edges: RFWorkflowEdge[],
  options: AutoLayoutOptions = {}
): Promise<Record<string, { x: number; y: number }>> {
  const elk = await loadElk()
  if (!elk || nodes.length === 0) return {}

  const graph: ElkNodeShape = {
    id: "root",
    layoutOptions: options.direction
      ? { ...DEFAULT_LAYOUT_OPTIONS, "elk.direction": ELK_DIRECTIONS[options.direction] }
      : DEFAULT_LAYOUT_OPTIONS,
    children: nodes.map((n) => ({
      id: n.id,
      width: typeof n.width === "number" ? n.width : DEFAULT_NODE_WIDTH,
      height: typeof n.height === "number" ? n.height : DEFAULT_NODE_HEIGHT,
    })),
    edges: edges.map((e) => ({
      id: e.id,
      sources: [e.source],
      targets: [e.target],
    })),
  }

  const laid = await elk.layout(graph)
  const positions: Record<string, { x: number; y: number }> = {}
  for (const child of laid.children ?? []) {
    if (typeof child.x === "number" && typeof child.y === "number") {
      positions[child.id] = { x: child.x, y: child.y }
    }
  }
  return positions
}

/** Apply a position map returned by `autoLayout` to a node array. */
export function applyAutoLayoutPositions(
  nodes: RFWorkflowNode[],
  positions: Record<string, { x: number; y: number }>,
  unmovedSince?: ReadonlyMap<string, { x: number; y: number }>
): RFWorkflowNode[] {
  return nodes.map((n) => {
    const next = positions[n.id]
    if (!next) return n
    if (unmovedSince) {
      const prior = unmovedSince.get(n.id)
      // Preserve nodes added or manually dragged while layout was running (R02-02).
      if (!prior || prior.x !== n.position.x || prior.y !== n.position.y) return n
    }
    return { ...n, position: { x: next.x, y: next.y } }
  })
}

const layoutSeqByStore = new WeakMap<EditorStore, number>()

export type AutoLayoutStoreOutcome = "applied" | "unavailable" | "stale"

/**
 * Compute and apply ELK auto-layout against the latest store state without
 * overwriting edits made while layout was in flight (R02-02).
 *
 * - Overlapping requests on the same store discard superseded results.
 * - Switching workflows mid-layout discards the stale result.
 * - Nodes added, deleted, renamed, or manually moved while computing are
 *   preserved against `store.getState().nodes`.
 */
export async function runAutoLayoutForStore(
  store: EditorStore,
  options: AutoLayoutOptions = {},
  layoutFn: typeof autoLayout = autoLayout
): Promise<AutoLayoutStoreOutcome> {
  const before = store.getState()
  const workflowId = before.baseWorkflow.id
  const seq = (layoutSeqByStore.get(store) ?? 0) + 1
  layoutSeqByStore.set(store, seq)
  const beforePositions = new Map(
    before.nodes.map((n) => [n.id, { x: n.position.x, y: n.position.y }] as const)
  )

  const positions = await layoutFn(before.nodes, before.edges, options)
  if (Object.keys(positions).length === 0) return "unavailable"

  const current = store.getState()
  if (layoutSeqByStore.get(store) !== seq || current.baseWorkflow.id !== workflowId) {
    return "stale"
  }
  current.setNodes(applyAutoLayoutPositions(current.nodes, positions, beforePositions))
  return "applied"
}
