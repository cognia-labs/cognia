import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { createEdgeFlow } from "./edge-flow"
import { createWorkflowGraphIndex } from "./topo-sort"

/** `"a>b"` is a plain edge, `"a>b:true"` leaves by the handle `true`. */
function flowOf(...connections: string[]) {
  const edges = connections.map((id): WorkflowEdge => {
    const [path, sourceHandle] = id.split(":")
    const [source, target] = path.split(">")
    return { id, source, target, ...(sourceHandle ? { sourceHandle } : {}) }
  })
  const nodes = [...new Set(edges.flatMap((e) => [e.source, e.target]))].map(
    (id): WorkflowNode => ({
      id,
      type: id === "if" ? "flow.branch" : "flow.set",
      typeVersion: id === "if" ? 2 : 1,
      position: { x: 0, y: 0 },
      data: { label: id, params: {} },
    })
  )
  const graph = createWorkflowGraphIndex({ nodes, edges })
  const skipped = new Set<string>()
  const flow = createEdgeFlow(graph, skipped, (id) => {
    if (skipped.has(id)) return false
    skipped.add(id)
    return true
  })
  return {
    flow,
    skipped,
    edge: (id: string) => edges.find((e) => e.id === id)!,
    complete: (id: string, routing: Parameters<typeof flow.complete>[1] = {}) =>
      flow.complete(graph.nodeById.get(id)!, routing),
    skip: (...ids: string[]) => {
      for (const id of ids) skipped.add(id)
      flow.leave(ids)
    },
  }
}

describe("createEdgeFlow", () => {
  it("keeps a step the taken branch still reaches", () => {
    const { complete, skipped, flow, edge } = flowOf("if>x:true", "x>merge", "if>merge:false")
    complete("if", { decision: "true" })
    expect([...skipped]).toEqual([])
    expect(flow.isAbandoned(edge("if>merge:false"))).toBe(true)
    expect(flow.isLive(edge("if>merge:false"))).toBe(false)
    expect(flow.isLive(edge("x>merge"))).toBe(true)
  })

  it("skips a branch not taken up to where another one rejoins it", () => {
    const { complete, skipped } = flowOf(
      "if>x:true",
      "x>y",
      "y>merge",
      "if>merge:false",
      "merge>after"
    )
    complete("if", { decision: "false" })
    expect([...skipped]).toEqual(["x", "y"])
  })

  it("skips a step once its last connection is dead, whichever died first", () => {
    const { complete, skipped } = flowOf("p>merge", "q>merge", "merge>after")
    complete("p", { route: "halt" })
    expect([...skipped]).toEqual([])
    complete("q", { route: "halt" })
    expect([...skipped]).toEqual(["merge", "after"])
  })

  it("takes the error route of a handled failure, and only then", () => {
    const failed = flowOf("p>merge", "p>fallback:error", "fallback>merge")
    failed.complete("p", { route: "error" })
    expect([...failed.skipped]).toEqual([])

    const worked = flowOf("p>merge", "p>fallback:error", "fallback>merge")
    worked.complete("p")
    expect([...worked.skipped]).toEqual(["fallback"])
  })

  it("leaves steps skipped together without skipping what others still feed", () => {
    const { skip, skipped } = flowOf("t1>m", "t2>m", "m>after", "t2>n", "t3>n")
    skip("t1", "t2")
    expect([...skipped]).toEqual(["t1", "t2", "m", "after"])
  })

  it("lists connections by end, and none for a step it does not know", () => {
    const { flow } = flowOf("a>b", "c>b")
    expect(flow.incoming("b").map((e) => e.source)).toEqual(["a", "c"])
    expect(flow.outgoing("a").map((e) => e.target)).toEqual(["b"])
    expect(flow.incoming("missing")).toEqual([])
    expect(flow.outgoing("missing")).toEqual([])
  })
})
