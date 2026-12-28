import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { createGraphScope, reachableFrom, stepsOfFullRun, subtreeOf } from "./graph-scope"

const node = (id: string, type = "flow.set", parentId?: string) =>
  ({ id, type, ...(parentId ? { parentId } : {}) }) as WorkflowNode
const edge = (source: string, target: string) => ({ id: `${source}-${target}`, source, target })
const ids = (nodes: readonly { id: string }[]) => nodes.map((n) => n.id)

describe("createGraphScope", () => {
  it("looks through visual groups for the loop a step runs in", () => {
    const scope = createGraphScope([
      node("loop", "flow.loop"),
      node("frame", "annotation.group", "loop"),
      node("inFrame", "flow.set", "frame"),
      node("inner", "flow.loop", "frame"),
      node("deep", "flow.set", "inner"),
    ])
    expect(scope.loopOf("inFrame")).toBe("loop")
    expect(scope.loopOf("deep")).toBe("inner")
    expect(ids(scope.bodyOf("loop"))).toEqual(["inFrame", "inner"])
    expect(ids(scope.bodyOf("inner"))).toEqual(["deep"])
    expect(ids(scope.topLevel)).toEqual(["loop"])
  })

  it("keeps the members of a top-level group at the top level and drops annotations", () => {
    const scope = createGraphScope([
      node("frame", "annotation.group"),
      node("a", "flow.set", "frame"),
      node("note", "annotation.note"),
    ])
    expect(ids(scope.topLevel)).toEqual(["a"])
    expect(scope.loopOf("a")).toBeUndefined()
  })

  it("ends on nodes that are each other's parent", () => {
    const scope = createGraphScope([
      node("a", "annotation.group", "b"),
      node("b", "annotation.group", "a"),
    ])
    expect(scope.loopOf("a")).toBeUndefined()
  })
})

describe("subtreeOf", () => {
  it("adds what containers hold, at any depth", () => {
    const nodes = [
      node("a"),
      node("in", "flow.set", "inner"),
      node("inner", "flow.loop", "outer"),
      node("outer", "flow.loop"),
      node("b"),
    ]
    expect([...subtreeOf(nodes, ["outer"])].sort()).toEqual(["in", "inner", "outer"])
    expect([...subtreeOf(nodes, ["a", "inner"])].sort()).toEqual(["a", "in", "inner"])
  })
})

describe("stepsOfFullRun", () => {
  it("starts from the triggers only when there are any", () => {
    const nodes = [node("t", "trigger.manual"), node("a"), node("orphan"), node("after")]
    const edges = [edge("t", "a"), edge("orphan", "after")]
    expect([...stepsOfFullRun({ nodes, edges })]).toEqual(["t", "a"])
  })

  it("follows only the triggers a run started from", () => {
    const nodes = [
      node("cron", "trigger.cron"),
      node("hand", "trigger.manual"),
      node("a"),
      node("b"),
    ]
    const edges = [edge("cron", "a"), edge("hand", "b")]
    const entered = stepsOfFullRun({ nodes, edges }, undefined, ({ id }) => id === "cron")
    expect([...entered]).toEqual(["cron", "a"])
  })

  it("starts a graph without a trigger from every step nothing leads to", () => {
    const nodes = [node("a"), node("b"), node("c"), node("rescue", "flow.catch"), node("tell")]
    const edges = [edge("a", "b"), edge("rescue", "tell")]
    expect([...stepsOfFullRun({ nodes, edges })].sort()).toEqual(["a", "b", "c"])
  })

  it("follows several sources into one step once", () => {
    expect([...reachableFrom(["a", "b"], [edge("a", "c"), edge("b", "c")])]).toEqual([
      "a",
      "b",
      "c",
    ])
  })
})
