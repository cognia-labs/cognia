import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import {
  assertWorkflowPublishable,
  collectWorkflowPublishProblems,
  isWorkflowPublishBlockedError,
  WorkflowPublishBlockedError,
} from "./publish-validation"

/** `ai.prompt` is only supported at @2; every other kind here is @1. */
function node(id: string, type: string, params: Record<string, unknown> = {}): WorkflowNode {
  return {
    id,
    type: type as WorkflowNode["type"],
    typeVersion: type === "ai.prompt" ? 2 : 1,
    position: { x: 0, y: 0 },
    data: { label: id, params },
  }
}

function workflow(nodes: WorkflowNode[], extra: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf_gate",
    schemaVersion: 2,
    name: "Gate",
    createdAt: 1,
    updatedAt: 1,
    nodes,
    edges: nodes.slice(1).map((target, index) => ({
      id: `e${index}`,
      source: nodes[index].id,
      target: target.id,
    })),
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
    ...extra,
  }
}

describe("publish gate", () => {
  it("accepts a graph the editor reports no errors for", () => {
    const wf = workflow([node("t", "trigger.manual"), node("p", "ai.prompt", { userPrompt: "hi" })])
    expect(collectWorkflowPublishProblems(wf)).toEqual([])
    expect(() => assertWorkflowPublishable(wf)).not.toThrow()
  })

  it("refuses node parameter errors the editor's Problems panel shows", () => {
    const wf = workflow([node("t", "trigger.manual"), node("p", "ai.prompt")])
    let caught: unknown
    try {
      assertWorkflowPublishable(wf)
    } catch (error) {
      caught = error
    }
    expect(isWorkflowPublishBlockedError(caught)).toBe(true)
    const blocked = caught as WorkflowPublishBlockedError
    expect(blocked.code).toBe("workflow-publish-blocked")
    expect(blocked.workflowId).toBe("wf_gate")
    expect(blocked.problems).toEqual([
      expect.objectContaining({ code: "nodeParam", nodeId: "p", field: "userPrompt" }),
    ])
    expect(blocked.message).toContain("nodeParam at node p field userPrompt")
  })

  it("refuses a schedule the daemon could not arm, before it replaces the live one (T07, T10)", () => {
    const problems = (params: Record<string, unknown>) =>
      collectWorkflowPublishProblems(workflow([node("t", "trigger.cron", params)]))
    expect(problems({ cron: "0 0 9 * * *", timezone: "UTC" })).toEqual([])
    expect(problems({ cron: "0 19 * * *", timezone: "Mars/Olympus" })).toEqual([
      expect.objectContaining({ nodeId: "t" }),
    ])
  })

  it("refuses an undeclared credential reference", () => {
    const prompt = node("p", "ai.prompt", { userPrompt: "hi" })
    prompt.data.credentialRefs = { apiKey: "wfcred_missing0000000000" }
    const problems = collectWorkflowPublishProblems(workflow([node("t", "trigger.manual"), prompt]))
    expect(problems).toContainEqual(
      expect.objectContaining({ code: "credentialMissing", nodeId: "p" })
    )
  })

  it("refuses a reference to a secret of another part of the app, even a declared one", () => {
    const ref = "keyring:cognia-provider-secrets:main"
    const prompt = node("p", "ai.prompt", { userPrompt: "hi" })
    prompt.data.credentialRefs = { apiKey: ref }
    const problems = collectWorkflowPublishProblems({
      ...workflow([node("t", "trigger.manual"), prompt]),
      credentials: { [ref]: { id: ref, name: "OpenAI" } },
    })
    expect(problems).toContainEqual(
      expect.objectContaining({ code: "credentialForeign", nodeId: "p" })
    )
  })

  it("accepts a code node, and refuses one without code", () => {
    const problems = (code: string) =>
      collectWorkflowPublishProblems(
        workflow([node("t", "trigger.manual"), node("c", "data.code", { code })])
      )
    expect(problems("return 1")).toEqual([])
    expect(problems("")).toEqual([
      expect.objectContaining({ code: "nodeParam", nodeId: "c", field: "code" }),
    ])
  })

  it("reports envelope errors alone when the schema rejects the definition", () => {
    const wf = workflow([node("t", "trigger.manual")])
    const problems = collectWorkflowPublishProblems({
      ...wf,
      edges: [{ id: "dangling", source: "t", target: "missing" }],
    })
    expect(problems.length).toBeGreaterThan(0)
    expect(problems.every((problem) => problem.code === "invalidWorkflow")).toBe(true)
  })

  it("never blocks on warnings such as an orphan node", () => {
    const wf = workflow([node("t", "trigger.manual")])
    const orphan = node("lonely", "ai.prompt", { userPrompt: "hi" })
    expect(collectWorkflowPublishProblems({ ...wf, nodes: [...wf.nodes, orphan] })).toEqual([])
  })
})
