import {
  buildErrorOutput,
  completionFollowsEdge,
  isErrorEdge,
  resolveNodeFailure,
} from "./node-failure"
import type { WorkflowEdge, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

function node(
  type: WorkflowNode["type"],
  errorHandling?: WorkflowNode["data"]["errorHandling"]
): WorkflowNode {
  return {
    id: "n1",
    type,
    typeVersion: 1,
    position: { x: 0, y: 0 },
    data: { label: "n", params: {}, ...(errorHandling ? { errorHandling } : {}) },
  }
}

describe("resolveNodeFailure", () => {
  it("defers to legacy handling without errorHandling or with onError=fail", () => {
    expect(resolveNodeFailure(node("io.http"))).toEqual({ mode: null })
    expect(resolveNodeFailure(node("io.http", { onError: "fail" }))).toEqual({ mode: null })
  })

  it("returns continue / errorBranch modes for supported kinds", () => {
    expect(resolveNodeFailure(node("io.http", { onError: "continue" }))).toEqual({
      mode: "continue",
    })
    expect(resolveNodeFailure(node("ai.prompt", { onError: "errorBranch" }))).toEqual({
      mode: "errorBranch",
    })
  })

  it("carries the defaultValue for defaultValue mode", () => {
    expect(
      resolveNodeFailure(node("data.code", { onError: "defaultValue", defaultValue: { x: 1 } }))
    ).toEqual({ mode: "defaultValue", defaultValue: { x: 1 } })
  })

  it("ignores onError on kinds that don't support error handling", () => {
    expect(resolveNodeFailure(node("flow.branch", { onError: "continue" }))).toEqual({
      mode: null,
    })
    expect(resolveNodeFailure(node("trigger.manual", { onError: "errorBranch" }))).toEqual({
      mode: null,
    })
  })
})

describe("buildErrorOutput", () => {
  it("shapes an Error into a downstream-readable output", () => {
    const err = new TypeError("boom")
    expect(buildErrorOutput(err)).toEqual({ failed: true, error: "boom", errorType: "TypeError" })
  })

  it("stringifies non-Error throwables", () => {
    expect(buildErrorOutput("raw")).toEqual({ failed: true, error: "raw", errorType: "Error" })
  })
})

describe("completionFollowsEdge", () => {
  const edge = (extra: Partial<WorkflowEdge> = {}): WorkflowEdge => ({
    id: "e",
    source: "n1",
    target: "n2",
    ...extra,
  })
  const plain = edge()
  const errorHandle = edge({ sourceHandle: "error" })
  const errorKind = edge({ data: { kind: "error" } })

  it("recognizes both markings of an error edge", () => {
    expect([plain, errorHandle, errorKind].map(isErrorEdge)).toEqual([false, true, true])
  })

  it("takes every edge but the error ones when a step succeeds", () => {
    const http = node("io.http", { onError: "errorBranch" })
    expect(completionFollowsEdge(http, plain, {})).toBe(true)
    expect(completionFollowsEdge(http, edge({ label: "A" }), {})).toBe(true)
    expect(completionFollowsEdge(http, errorHandle, {})).toBe(false)
    expect(completionFollowsEdge(http, errorKind, {})).toBe(false)
  })

  it("replays a handled failure onto the error edges only, and a halt onto none", () => {
    const http = node("io.http")
    for (const [e, onError] of [
      [plain, false],
      [errorHandle, true],
      [errorKind, true],
    ] as const) {
      expect(completionFollowsEdge(http, e, { route: "error" })).toBe(onError)
      expect(completionFollowsEdge(http, e, { route: "halt" })).toBe(false)
    }
  })

  it("matches a decision by handle before label", () => {
    const branch = node("flow.branch")
    expect(
      completionFollowsEdge(branch, edge({ sourceHandle: "true" }), { decision: "true" })
    ).toBe(true)
    expect(
      completionFollowsEdge(branch, edge({ sourceHandle: "false", label: "true" }), {
        decision: "true",
      })
    ).toBe(false)
    expect(
      completionFollowsEdge(branch, edge({ sourceHandle: "b" }), { decision: ["a", "b"] })
    ).toBe(true)
  })

  it("follows a plain edge out of a classifier, next to its labeled routes", () => {
    const classify = node("ai.classify")
    const result = { decision: "urgent" }
    expect(completionFollowsEdge(classify, plain, result)).toBe(true)
    expect(completionFollowsEdge(classify, edge({ label: "urgent" }), result)).toBe(true)
    expect(completionFollowsEdge(classify, edge({ label: "normal" }), result)).toBe(false)
    expect(completionFollowsEdge(classify, errorHandle, result)).toBe(false)
    expect(completionFollowsEdge(classify, errorKind, result)).toBe(false)
  })

  it("does not follow a plain edge past a gate that declares its routes", () => {
    const approval = node("action.approval.request")
    expect(completionFollowsEdge(approval, plain, { decision: "rejected" })).toBe(false)
    expect(completionFollowsEdge(approval, plain, { decision: "approved" })).toBe(false)
    expect(completionFollowsEdge(node("flow.switch"), plain, { decision: "default" })).toBe(true)
  })
})
