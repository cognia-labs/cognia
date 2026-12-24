/**
 * Where the atlas puts things. Positions depend on which stages exist and on
 * the order they were named in, never on how they stand, so nothing moves when
 * a task changes state or the replay is dragged.
 */

import type { Atlas, AtlasFrame, AtlasSpan } from "./model"

export interface Point {
  x: number
  y: number
}

/** The room one island takes, label included. */
export const ISLAND = { width: 180, height: 176 } as const
export const DOCK = { width: 150, height: 70 } as const
const COLUMN = 206
const ROW = 196
/** Every second column sits lower, so the routes between islands are not one line. */
const STAGGER = 36
const DOCK_GAP = 26
/** Members without a task stand this far above the islands, their heading included. */
const APART = 80
/** The room that heading takes. */
export const APART_HEADING = { width: 110, height: 18 } as const

/** Stage-to-stage routes: a dependency between tasks of two stages, drawn once. */
export function stageRoutes(atlas: Atlas, frame: AtlasFrame): { from: string; to: string }[] {
  const routes = new Map<string, { from: string; to: string }>()
  for (const task of frame.tasks) {
    for (const dependency of task.dependencies) {
      const from = atlas.stageOf.get(dependency)
      if (from && from !== task.stageId)
        routes.set(`${from}→${task.stageId}`, { from, to: task.stageId })
    }
  }
  return [...routes.values()]
}

/**
 * Islands left to right by the longest route that leads to each, at most
 * `perBand` columns before the next band turns back. A route back to an
 * earlier stage does not count, so a fix that returns to an old stage keeps
 * the map in order.
 */
export function layoutStages(
  atlas: Atlas,
  routes: readonly { from: string; to: string }[],
  perBand: number
): Map<string, Point> {
  const number = new Map(atlas.stages.map((stage) => [stage.id, stage.number]))
  const depth = new Map<string, number>()
  for (const stage of atlas.stages) {
    const before = routes.filter(
      (route) => route.to === stage.id && number.get(route.from)! < stage.number
    )
    depth.set(
      stage.id,
      before.length === 0 ? 0 : 1 + Math.max(...before.map((r) => depth.get(r.from)!))
    )
  }
  const columns: string[][] = []
  for (const stage of atlas.stages) (columns[depth.get(stage.id)!] ??= []).push(stage.id)

  const positions = new Map<string, Point>()
  let top = 0
  for (let start = 0; start < columns.length; start += perBand) {
    const band = columns.slice(start, start + perBand)
    const backwards = (start / perBand) % 2 === 1
    const tallest = Math.max(...band.map((column) => column.length))
    band.forEach((column, index) => {
      const place = backwards ? perBand - 1 - index : index
      const offset = ((tallest - column.length) * ROW) / 2 + (place % 2) * STAGGER
      column.forEach((id, row) =>
        positions.set(id, { x: place * COLUMN, y: top + offset + row * ROW })
      )
    })
    top += tallest * ROW + STAGGER
  }
  return positions
}

const boundsOf = (islands: ReadonlyMap<string, Point>) => {
  const points = [...islands.values()]
  return {
    left: Math.min(0, ...points.map(({ x }) => x)),
    top: Math.min(0, ...points.map(({ y }) => y)),
    right: Math.max(0, ...points.map(({ x }) => x)) + ISLAND.width,
    bottom: Math.max(0, ...points.map(({ y }) => y)) + ISLAND.height,
  }
}

/**
 * Docks stand outside the islands. What came before is on the left and what
 * follows on the right, or above and below them on a narrow map.
 */
export function layoutDocks(
  docks: readonly { id: string; side: "upstream" | "downstream" }[],
  islands: ReadonlyMap<string, Point>,
  stacked = false
): Map<string, Point> {
  const { left, top, right, bottom } = boundsOf(islands)
  const placed = new Map<string, Point>()
  const [stepX, stepY] = [DOCK.width + 14, DOCK.height + 14]
  const perRow = Math.max(1, Math.floor((right - left + 14) / stepX))
  for (const side of ["upstream", "downstream"] as const) {
    const own = docks.filter((dock) => dock.side === side)
    const above = top - APART - Math.ceil(own.length / perRow) * stepY
    const middle = Math.max(top, (top + bottom - own.length * stepY) / 2)
    own.forEach((dock, index) =>
      placed.set(
        dock.id,
        stacked
          ? {
              x: left + (index % perRow) * stepX,
              y:
                (side === "upstream" ? above : bottom + DOCK_GAP) +
                Math.floor(index / perRow) * stepY,
            }
          : {
              x: side === "upstream" ? left - DOCK_GAP - DOCK.width : right + DOCK_GAP,
              y: middle + index * stepY,
            }
      )
    )
  }
  return placed
}

export interface AtlasMapLayout {
  /** Changes when the islands are laid out another way. */
  key: string
  islands: Map<string, Point>
  docks: Map<string, Point>
}

const MOST_COLUMNS = 6

/** The arrangement that can be drawn largest in the room there is. */
export function arrangeMap(
  atlas: Atlas,
  routes: readonly { from: string; to: string }[],
  room: { width: number; height: number }
): AtlasMapLayout {
  let best: (AtlasMapLayout & { scale: number }) | undefined
  for (const stacked of [false, true]) {
    for (let perBand = 1; perBand <= MOST_COLUMNS; perBand += 1) {
      const islands = layoutStages(atlas, routes, perBand)
      const docks = layoutDocks(atlas.source.docks, islands, stacked)
      const { left, top, right, bottom } = boundsOf(islands)
      const xs = [...docks.values()].map(({ x }) => x)
      const ys = [...docks.values()].map(({ y }) => y)
      const width = Math.max(right, ...xs.map((x) => x + DOCK.width)) - Math.min(left, ...xs)
      const height =
        Math.max(bottom, ...ys.map((y) => y + DOCK.height)) - Math.min(top - APART, ...ys)
      const scale = Math.min(1.15, room.width / width, room.height / height)
      if (!best || scale > best.scale + 0.01)
        best = { key: `${perBand}:${stacked}`, islands, docks, scale }
    }
  }
  return best!
}

/**
 * Avatars stand in a row on their island's shore, in the roster's order. Whoever
 * never had a task (the Lead, as a rule) stands apart above the islands, so what
 * they say to the others still starts somewhere. With docks above, they stand
 * at the far end: the lines from the docks lead to the first island.
 */
export function layoutMembers(
  frame: AtlasFrame,
  islands: ReadonlyMap<string, Point>,
  docks: ReadonlyMap<string, Point> = new Map()
): Map<string, Point> {
  const placed = new Map<string, Point>()
  const crews = new Map<string, string[]>()
  for (const member of frame.members) {
    if (!member.stageId || !islands.has(member.stageId)) continue
    crews.set(member.stageId, [...(crews.get(member.stageId) ?? []), member.id])
  }
  for (const [stageId, crew] of crews) {
    const island = islands.get(stageId)!
    // Closer together when crowded, so a crew never leaves its island.
    const step = Math.min(30, (ISLAND.width - 50) / Math.max(1, crew.length - 1))
    crew.forEach((id, index) =>
      placed.set(id, {
        x: island.x + ISLAND.width / 2 - 15 + (index - (crew.length - 1) / 2) * step,
        y: island.y + 80,
      })
    )
  }
  const apart = frame.members.filter((member) => !placed.has(member.id))
  const { left, top, right } = boundsOf(islands)
  const step = Math.min(38, (right - left - 30) / Math.max(1, apart.length - 1))
  const room = Math.max(APART_HEADING.width, 30 + (apart.length - 1) * step)
  const start = [...docks.values()].some(({ y }) => y < top) ? Math.max(left, right - room) : left
  apart.forEach(({ id }, index) => placed.set(id, { x: start + index * step, y: top - 52 }))
  return placed
}

export interface TimelineLane {
  memberId: string
  /** Spans that run at the same time take a row each. */
  rows: AtlasSpan[][]
}

/** One lane per member who worked, in the roster's order. */
export function layoutTimeline(frame: AtlasFrame): TimelineLane[] {
  return frame.members.flatMap((member) => {
    const rows: AtlasSpan[][] = []
    const spans = frame.spans
      .filter((span) => span.memberId === member.id)
      .sort((a, b) => a.queuedAt - b.queuedAt || a.id.localeCompare(b.id))
    for (const span of spans) {
      const free = rows.find((row) => (row.at(-1)!.endedAt ?? Infinity) <= span.queuedAt)
      if (free) free.push(span)
      else rows.push([span])
    }
    return rows.length > 0 ? [{ memberId: member.id, rows }] : []
  })
}
