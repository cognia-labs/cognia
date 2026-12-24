import type { CollaborationTask } from "@cognia/agent-orchestration/collaboration-events"

import type { RunCollaborationSource } from "@/lib/execution/run-collaboration-source"
import {
  arrangeMap,
  DOCK,
  ISLAND,
  layoutDocks,
  layoutMembers,
  layoutStages,
  layoutTimeline,
  stageRoutes,
} from "./layout"
import { atlasFrame, buildAtlas, type AtlasSpan } from "./model"

const task = (id: string, stage: string, dependencies: string[], assignedTo?: string) =>
  ({
    id,
    title: id,
    stage,
    dependencies,
    status: "pending",
    order: Number(id.slice(1)),
    ...(assignedTo ? { assignedTo } : {}),
  }) satisfies CollaborationTask

function atlasOf(tasks: CollaborationTask[], memberCount = 2) {
  const members = Array.from({ length: memberCount }, (_, index) => ({
    id: `m${index}`,
    name: `M${index}`,
    role: "teammate",
  }))
  return buildAtlas({
    source: {
      run: {
        id: "run",
        teamId: "team",
        objective: "",
        status: "running",
        tokens: 0,
        createdAt: 0,
        updatedAt: 0,
      },
      events: [
        {
          kind: "plan_recorded",
          sequence: 1,
          at: 1,
          payload: { reason: "started", tasks, members },
        },
      ],
      cursor: 1,
      complete: true,
      attempts: [],
      instructions: [],
      materials: [],
      omittedMaterials: 0,
      docks: [],
    } satisfies RunCollaborationSource,
  })
}

const chain = (names: string[]) =>
  names.map((name, index) => task(`t${index}`, name, index ? [`t${index - 1}`] : []))

describe("islands", () => {
  it("run in the order of the work, side by side when they can go together", () => {
    const atlas = atlasOf([
      task("t1", "Plan", []),
      task("t2", "Reproduce", ["t1"]),
      task("t3", "Fix", ["t1"]),
      task("t4", "Verify", ["t2", "t3"]),
    ])
    const frame = atlasFrame(atlas)
    const routes = stageRoutes(atlas, frame)
    expect(routes).toHaveLength(4)
    const at = layoutStages(atlas, routes, 5)
    const [plan, reproduce, fix, verify] = atlas.stages.map(({ id }) => at.get(id)!)
    expect(plan.x).toBeLessThan(reproduce.x)
    expect(reproduce.x).toBe(fix.x)
    expect(Math.abs(reproduce.y - fix.y)).toBeGreaterThanOrEqual(ISLAND.height)
    expect(verify.x).toBeGreaterThan(fix.x)
  })

  it("turn back at the end of a band and never overlap", () => {
    const atlas = atlasOf(chain(["a", "b", "c", "d", "e"]))
    const at = layoutStages(atlas, stageRoutes(atlas, atlasFrame(atlas)), 2)
    const points = atlas.stages.map(({ id }) => at.get(id)!)
    expect(points[1].x).toBeGreaterThan(points[0].x)
    expect(points[2].x).toBe(points[1].x)
    expect(points[3].x).toBe(points[0].x)
    for (const [index, a] of points.entries())
      for (const b of points.slice(index + 1))
        expect(Math.abs(a.x - b.x) >= ISLAND.width || Math.abs(a.y - b.y) >= ISLAND.height).toBe(
          true
        )
  })

  it("stay put when a route leads back to an earlier stage", () => {
    const forward = atlasOf(chain(["Fix", "Verify"]))
    const back = atlasOf([...chain(["Fix", "Verify"]), task("t2", "Fix", ["t1"])])
    const place = (atlas: typeof forward) => [
      ...layoutStages(atlas, stageRoutes(atlas, atlasFrame(atlas)), 5).values(),
    ]
    expect(place(back)).toEqual(place(forward))
  })
})

it("docks stand clear of the islands on their own side", () => {
  const atlas = atlasOf(chain(["a", "b"]))
  const islands = layoutStages(atlas, stageRoutes(atlas, atlasFrame(atlas)), 5)
  const docks = layoutDocks(
    [
      { id: "up", side: "upstream" },
      { id: "down", side: "downstream" },
      { id: "down2", side: "downstream" },
    ],
    islands
  )
  const xs = [...islands.values()].map(({ x }) => x)
  expect(docks.get("up")!.x).toBeLessThan(Math.min(...xs) - 150)
  expect(docks.get("down")!.x).toBeGreaterThanOrEqual(Math.max(...xs) + ISLAND.width)
  expect(docks.get("down2")!.y).toBeGreaterThan(docks.get("down")!.y)
})

it("docks go above and below when the map is stacked", () => {
  const atlas = atlasOf(chain(["a", "b"]))
  const islands = layoutStages(atlas, stageRoutes(atlas, atlasFrame(atlas)), 1)
  const docks = layoutDocks(
    ["u1", "u2", "d1"].map((id) => ({
      id,
      side: id.startsWith("u") ? ("upstream" as const) : ("downstream" as const),
    })),
    islands,
    true
  )
  const ys = [...islands.values()].map(({ y }) => y)
  // Above the members who stand apart, too.
  expect(docks.get("u2")!.y + DOCK.height).toBeLessThan(Math.min(...ys) - 76)
  expect(docks.get("u1")!.y).toBeLessThan(docks.get("u2")!.y)
  expect(docks.get("d1")!.y).toBeGreaterThan(Math.max(...ys) + ISLAND.height)
})

it("uses the shape of the room, and never overlaps", () => {
  const atlas = atlasOf(chain(["a", "b", "c", "d", "e"]))
  atlas.source.docks = [
    { id: "up", side: "upstream" },
    { id: "down", side: "downstream" },
  ] as never
  const routes = stageRoutes(atlas, atlasFrame(atlas))
  const columnsOf = (width: number, height: number) => {
    const { islands, docks } = arrangeMap(atlas, routes, { width, height })
    const boxes = [
      ...[...islands.values()].map((at) => ({ ...at, ...ISLAND })),
      ...[...docks.values()].map((at) => ({ ...at, ...DOCK })),
    ]
    boxes.forEach((a, index) =>
      boxes.slice(index + 1).forEach((b) => {
        const apart =
          a.x + a.width <= b.x ||
          b.x + b.width <= a.x ||
          a.y + a.height <= b.y ||
          b.y + b.height <= a.y
        expect(apart).toBe(true)
      })
    )
    return new Set([...islands.values()].map(({ x }) => x)).size
  }
  expect(columnsOf(1800, 400)).toBe(5)
  expect(columnsOf(960, 520)).toBe(3)
  expect(columnsOf(350, 800)).toBeLessThan(3)
})

it("a crew of any size stays on its island", () => {
  const tasks = Array.from({ length: 12 }, (_, index) => task(`t${index}`, "Fix", [], `m${index}`))
  const atlas = atlasOf(tasks, 13)
  const frame = atlasFrame(atlas)
  const islands = layoutStages(atlas, [], 5)
  const places = layoutMembers(frame, islands)
  const crew = frame.members.filter((member) => member.stageId)
  expect(crew).toHaveLength(12)
  const island = [...islands.values()][0]
  for (const { x } of crew.map(({ id }) => places.get(id)!)) {
    expect(x).toBeGreaterThanOrEqual(island.x)
    expect(x + 30).toBeLessThanOrEqual(island.x + ISLAND.width)
  }
})

it("members who never had a task stand apart, clear of every island", () => {
  const atlas = atlasOf([task("t1", "a", [], "m1"), task("t2", "b", ["t1"])], 4)
  const frame = atlasFrame(atlas)
  const islands = layoutStages(atlas, stageRoutes(atlas, frame), 5)
  const places = layoutMembers(frame, islands)
  const top = Math.min(...[...islands.values()].map(({ y }) => y))
  expect(places.get("m1")!.y).toBeGreaterThan(top)
  const apart = ["m0", "m2", "m3"].map((id) => places.get(id)!)
  for (const { y } of apart) expect(y + 30).toBeLessThan(top)
  expect(new Set(apart.map(({ x }) => x)).size).toBe(3)
  // Under docks they make way for the lines that lead to the first island.
  const under = layoutMembers(frame, islands, new Map([["dock", { x: 0, y: top - 200 }]]))
  const right = Math.max(...[...islands.values()].map(({ x }) => x)) + ISLAND.width
  expect(under.get("m0")!.x).toBeGreaterThanOrEqual(apart[0].x)
  expect(under.get("m0")!.x).toBe(Math.max(0, right - 110))
})

it("work at the same time takes rows of its own, work in turn shares one", () => {
  const span = (id: string, queuedAt: number, endedAt?: number): AtlasSpan => ({
    id,
    attemptId: id,
    taskId: id,
    memberId: "m0",
    number: 1,
    queuedAt,
    ...(endedAt === undefined ? {} : { endedAt }),
  })
  const atlas = atlasOf(chain(["a"]))
  const frame = { ...atlasFrame(atlas), spans: [span("a", 0, 5), span("b", 5), span("c", 6)] }
  expect(layoutTimeline(frame)).toEqual([
    { memberId: "m0", rows: [[frame.spans[0], frame.spans[1]], [frame.spans[2]]] },
  ])
})
