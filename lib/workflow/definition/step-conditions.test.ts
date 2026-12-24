import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { ALWAYS, NEVER, sameCondition, stepConditions } from "./step-conditions"

const node = (id: string, type = "flow.set", data: Partial<WorkflowNode["data"]> = {}) =>
  ({
    id,
    type,
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: id, params: {}, ...data },
  }) as WorkflowNode
const edge = (source: string, target: string, route?: string): WorkflowEdge => ({
  id: `${source}-${target}-${route ?? ""}`,
  source,
  target,
  ...(route ? { sourceHandle: route } : {}),
})
const from = (...ids: string[]) => new Map(ids.map((id) => [id, ALWAYS]))

describe("stepConditions", () => {
  it("runs what an unconditional route leads to, and nothing else", () => {
    const conditions = stepConditions(
      [
        node("t", "trigger.manual"),
        node("a"),
        node("off", "flow.set", { disabled: true }),
        node("b"),
        node("orphan"),
      ],
      [edge("t", "a"), edge("t", "off"), edge("off", "b")],
      from("t")
    )
    expect(conditions.of("a")).toEqual(ALWAYS)
    expect(conditions.of("off")).toEqual(NEVER)
    expect(conditions.of("b")).toEqual(NEVER)
    expect(conditions.of("orphan")).toEqual(NEVER)
  })

  it("tells the routes of a branch apart and forgets the branch where they meet again", () => {
    const conditions = stepConditions(
      [node("if", "flow.branch"), node("yes"), node("no"), node("both"), node("more")],
      [
        edge("if", "yes", "true"),
        edge("if", "no", "false"),
        edge("yes", "both"),
        edge("no", "both"),
        edge("yes", "more"),
      ],
      from("if")
    )
    expect(sameCondition(conditions.of("yes"), conditions.of("no"))).toBe(false)
    expect(sameCondition(conditions.of("yes"), conditions.of("more"))).toBe(true)
    expect(conditions.of("both")).toEqual(ALWAYS)
  })

  it("keeps the outer branch when only the inner one meets again", () => {
    const conditions = stepConditions(
      [node("outer", "flow.branch"), node("inner", "flow.branch"), node("end")],
      [edge("outer", "inner", "true"), edge("inner", "end", "true"), edge("inner", "end", "false")],
      from("outer")
    )
    expect(sameCondition(conditions.of("end"), conditions.of("inner"))).toBe(true)
    expect(conditions.of("end")).not.toEqual(ALWAYS)
  })

  it("needs every outcome of a switch before the switch stops mattering", () => {
    const cases = { params: { cases: [{ id: "a" }, { id: "b" }] } }
    const nodes = [node("sw", "flow.switch", cases), node("end")]
    const partial = [edge("sw", "end", "a"), edge("sw", "end", "b")]
    expect(stepConditions(nodes, partial, from("sw")).of("end")).not.toEqual(ALWAYS)
    const all = [...partial, edge("sw", "end", "default")]
    expect(stepConditions(nodes, all, from("sw")).of("end")).toEqual(ALWAYS)
  })

  it("treats failure as a route of its own", () => {
    const conditions = stepConditions(
      [node("call", "io.http"), node("next"), node("rescue"), node("end")],
      [
        edge("call", "next"),
        edge("call", "rescue", "error"),
        edge("next", "end"),
        edge("rescue", "end"),
      ],
      from("call")
    )
    expect(sameCondition(conditions.of("next"), conditions.of("rescue"))).toBe(false)
    expect(conditions.of("end")).toEqual(ALWAYS)
  })

  it("reads an edge's name as a route only where the kind decides by it", () => {
    const named = (source: string, target: string, label: string) => ({
      ...edge(source, target),
      label,
    })
    const conditions = stepConditions(
      [node("sort", "ai.classify"), node("bill"), node("note"), node("after")],
      [named("sort", "bill", "billing"), edge("sort", "note"), named("note", "after", "then")],
      from("sort")
    )
    expect(conditions.of("bill")).not.toEqual(ALWAYS)
    expect(conditions.of("after")).toEqual(ALWAYS)
  })

  it("gives up on telling very many routes apart, and still ends", () => {
    const nodes = [node("s0", "ai.classify")]
    const edges: WorkflowEdge[] = []
    for (let level = 1; level <= 6; level++) {
      nodes.push(node(`s${level}`, "ai.classify"))
      for (const label of ["a", "b", "c", "d"]) {
        edges.push({ ...edge(`s${level - 1}`, `s${level}`), id: `${level}${label}`, label })
      }
    }
    const conditions = stepConditions(nodes, edges, from("s0"))
    expect(conditions.of("s6").length).toBeLessThanOrEqual(64)
    expect(conditions.of("s6")).not.toEqual(ALWAYS)
  })
})
