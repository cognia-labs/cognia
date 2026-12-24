/**
 * Positions for the dependency graph, from the same ELK layout the workflow
 * editor uses. They follow from the tasks and their links alone, so a graph
 * keeps its shape while its tasks change state.
 */

import type { CollaborationTask } from "@cognia/agent-orchestration/collaboration-events"

import { loadElk } from "@/lib/utils/elk"
import type { Point } from "./layout"
import { dependencyDepths } from "./model"

export const TASK_CARD = { width: 200, height: 72 } as const
const BETWEEN_STEPS = 56
const BETWEEN_TASKS = 24

/** Later work to the right, or below. */
export type GraphDirection = "RIGHT" | "DOWN"
export type GraphLayouts = Record<GraphDirection, Map<string, Point>>

type GraphTask = Pick<CollaborationTask, "id" | "dependencies">

const LAYOUT_OPTIONS = {
  "elk.algorithm": "layered",
  "elk.layered.spacing.nodeNodeBetweenLayers": String(BETWEEN_STEPS),
  "elk.spacing.nodeNode": String(BETWEEN_TASKS),
  // Tasks are handed over in board order; ties keep it.
  "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
}

/** Which structure a layout belongs to: the same string, the same positions. */
export function graphKey(tasks: readonly GraphTask[]): string {
  return tasks.map((task) => `${task.id}<${task.dependencies.join(",")}`).join(";")
}

/** One column (or row) per step of the dependency order, for when ELK cannot be loaded. */
export function stepLayout(
  tasks: readonly GraphTask[],
  direction: GraphDirection
): Map<string, Point> {
  const depths = dependencyDepths(tasks)
  const filled = new Map<number, number>()
  return new Map(
    tasks.map((task) => {
      const step = depths.get(task.id)!
      const place = filled.get(step) ?? 0
      filled.set(step, place + 1)
      return [
        task.id,
        direction === "RIGHT"
          ? {
              x: step * (TASK_CARD.width + BETWEEN_STEPS),
              y: place * (TASK_CARD.height + BETWEEN_TASKS),
            }
          : {
              x: place * (TASK_CARD.width + BETWEEN_TASKS),
              y: step * (TASK_CARD.height + BETWEEN_STEPS),
            },
      ] as const
    })
  )
}

async function layoutTowards(
  tasks: readonly GraphTask[],
  direction: GraphDirection
): Promise<Map<string, Point>> {
  const elk = await loadElk()
  if (!elk || tasks.length === 0) return stepLayout(tasks, direction)
  const known = new Set(tasks.map((task) => task.id))
  try {
    const { children = [] } = await elk.layout({
      id: "root",
      layoutOptions: { ...LAYOUT_OPTIONS, "elk.direction": direction },
      children: tasks.map(({ id }) => ({ id, ...TASK_CARD })),
      edges: tasks.flatMap((task) =>
        task.dependencies
          .filter((id) => known.has(id))
          .map((id) => ({ id: `${id}→${task.id}`, sources: [id], targets: [task.id] }))
      ),
    })
    return new Map(children.map(({ id, x = 0, y = 0 }) => [id, { x, y }]))
  } catch {
    return stepLayout(tasks, direction)
  }
}

/** Both ways to read the graph: which one is shown depends on the room there is. */
export async function layoutTasks(tasks: readonly GraphTask[]): Promise<GraphLayouts> {
  const [RIGHT, DOWN] = await Promise.all([
    layoutTowards(tasks, "RIGHT"),
    layoutTowards(tasks, "DOWN"),
  ])
  return { RIGHT, DOWN }
}

/** The direction whose cards are drawn larger in this room; left to right when it makes no difference. */
export function directionFor(
  layouts: GraphLayouts,
  room: { width: number; height: number }
): GraphDirection {
  const scale = (at: Map<string, Point>) => {
    const points = [...at.values()]
    if (points.length === 0) return 1
    const spanX = Math.max(...points.map(({ x }) => x)) - Math.min(...points.map(({ x }) => x))
    const spanY = Math.max(...points.map(({ y }) => y)) - Math.min(...points.map(({ y }) => y))
    return Math.min(
      1,
      room.width / (spanX + TASK_CARD.width),
      room.height / (spanY + TASK_CARD.height)
    )
  }
  return scale(layouts.DOWN) > scale(layouts.RIGHT) * 1.1 ? "DOWN" : "RIGHT"
}
