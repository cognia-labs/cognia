import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { createEdgeFlow } from "./edge-flow"
import { createFirstArrivalJoins } from "./first-arrival-joins"
import { createWorkflowGraphIndex } from "./topo-sort"

const step = (
  id: string,
  params: Record<string, unknown> = {},
  disabled = false
): WorkflowNode => ({
  id,
  type: id.startsWith("join") ? "flow.join" : "flow.set",
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: id, params, ...(disabled ? { disabled } : {}) },
})

/** start → slow/fast → join, with `side` hanging on the slow branch. */
function setup(joinPolicy: string, order: string[] = [], disabled = false) {
  const edges: WorkflowEdge[] = [
    ["start", "slow"],
    ["start", "fast"],
    ["slow", "join"],
    ["fast", "join"],
    ["slow", "side"],
  ].map(([source, target]) => ({ id: `${source}>${target}`, source, target }))
  const nodes = ["start", "slow", "fast", "side"]
    .map((id) => step(id))
    .concat(step("join", { joinPolicy }, disabled))
  const graph = createWorkflowGraphIndex({ nodes, edges })
  const completed = new Set<string>()
  const skipped = new Set<string>()
  const skip = (id: string) => !completed.has(id) && !skipped.has(id) && !!skipped.add(id)
  const edgeFlow = createEdgeFlow(graph, skipped, skip)
  const dropped: string[] = []
  const joins = createFirstArrivalJoins({
    nodeById: graph.nodeById,
    edges,
    edgeFlow,
    completed,
    skipped,
    drop: (id) => {
      dropped.push(id)
      skip(id)
    },
    completionOrder: (id) => (order.includes(id) ? order.indexOf(id) : undefined),
  })
  return { joins, completed, skipped, dropped }
}

it("knows which joins do not wait for every branch", () => {
  expect(setup("race").joins.takesFirst("join")).toBe(true)
  expect(setup("any").joins.takesFirst("join")).toBe(true)
  expect(setup("all").joins.takesFirst("join")).toBe(false)
  expect(setup("race", [], true).joins.takesFirst("join")).toBe(false)
  expect(setup("race").joins.takesFirst("fast")).toBe(false)
})

it("drops the losing branch, and what only it leads to, once a race is won", () => {
  const { joins, completed, skipped, dropped } = setup("race")
  completed.add("start")
  expect(joins.arrivedAt("join")).toBeUndefined()
  completed.add("fast")
  joins.decide("fast")
  expect(joins.arrivedAt("join")).toBe("fast")
  expect(dropped).toEqual(["slow"])
  expect([...skipped]).toEqual(["slow", "side"])
  // A loser that still finishes does not win it a second time.
  completed.add("slow")
  joins.decide("slow")
  expect(dropped).toEqual(["slow"])
})

it("lets the other branches of an any join run on", () => {
  const { joins, completed, skipped } = setup("any")
  completed.add("start").add("fast")
  joins.decide("fast")
  expect(joins.arrivedAt("join")).toBe("fast")
  expect(skipped.size).toBe(0)
})

it("settles a race by the order the log holds when a run goes on", () => {
  const unfinished = setup("race", ["start", "fast"])
  unfinished.joins.restore(["join"])
  expect([...unfinished.skipped]).toEqual(["slow", "side"])
  // `slow` finished while it was being stopped: it keeps its result, and leads nowhere.
  const late = setup("race", ["start", "fast", "slow"])
  late.joins.restore(["join"])
  expect([...late.skipped]).toEqual(["side"])
  expect(late.dropped).toEqual([])
  const undecided = setup("race", ["start"])
  undecided.joins.restore(["join"])
  expect(undecided.skipped.size).toBe(0)
})
