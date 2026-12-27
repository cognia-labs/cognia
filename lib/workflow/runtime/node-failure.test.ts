import {
  buildErrorOutput,
  completionFollowsEdge,
  handleNodeFailure,
  isErrorEdge,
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

describe("handleNodeFailure", () => {
  const err = new Error("boom")
  const failed = { failed: true, error: "boom", errorType: "Error" }
  const scope = (over: Partial<Parameters<typeof handleNodeFailure>[2]> = {}) => ({
    errorPolicy: "stop" as const,
    hasErrorEdge: false,
    ...over,
  })

  it("leaves the failure to the run without errorHandling or with onError=fail", () => {
    expect(handleNodeFailure(node("io.http"), err, scope())).toBeNull()
    expect(handleNodeFailure(node("io.http", { onError: "fail" }), err, scope())).toBeNull()
  })

  it("runs downstream with the error or the default value the node asks for", () => {
    expect(handleNodeFailure(node("io.http", { onError: "continue" }), err, scope())).toEqual({
      output: failed,
      routing: {},
    })
    const fallback = node("data.code", { onError: "defaultValue", defaultValue: { x: 1 } })
    expect(handleNodeFailure(fallback, err, scope())).toEqual({ output: { x: 1 }, routing: {} })
  })

  it("takes the error branch only when there is one", () => {
    const branching = node("ai.prompt", { onError: "errorBranch" })
    const taken = { output: failed, routing: { route: "error" } }
    expect(handleNodeFailure(branching, err, scope({ hasErrorEdge: true }))).toEqual(taken)
    expect(
      handleNodeFailure(
        node("ai.prompt"),
        err,
        scope({ hasErrorEdge: true, errorPolicy: "branch" })
      )
    ).toEqual(taken)
    expect(handleNodeFailure(branching, err, scope())).toBeNull()
    expect(handleNodeFailure(node("ai.prompt"), err, scope({ errorPolicy: "branch" }))).toBeNull()
  })

  it("ignores onError on kinds that don't support error handling", () => {
    expect(handleNodeFailure(node("flow.branch", { onError: "continue" }), err, scope())).toBeNull()
  })

  it("halts the step's own branch under the workflow's continue policy", () => {
    expect(handleNodeFailure(node("io.http"), err, scope({ errorPolicy: "continue" }))).toEqual({
      output: undefined,
      routing: { route: "halt" },
    })
  })

  it("lets a loop's own item policy decide before the workflow's continue policy", () => {
    const inLoop = scope({ errorPolicy: "continue", itemPolicy: true })
    expect(handleNodeFailure(node("io.http"), err, inLoop)).toBeNull()
    // The step's own choice is closer still.
    expect(handleNodeFailure(node("io.http", { onError: "continue" }), err, inLoop)).toEqual({
      output: failed,
      routing: {},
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
