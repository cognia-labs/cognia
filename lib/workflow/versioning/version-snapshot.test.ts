import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"
import {
  createWorkflowVersion,
  deriveWorkflowDependencyManifest,
  workflowCallTargetOf,
  workflowVersionDigest,
} from "./version-snapshot"

function workflow(): VisualWorkflow {
  return {
    id: "wf_demo",
    schemaVersion: 2,
    name: "Demo",
    createdAt: 1,
    updatedAt: 2,
    nodes: [
      {
        id: "sub",
        type: "flow.subworkflow",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "sub", params: { workflowId: "wf_child" } },
      },
    ],
    edges: [],
    settings: {
      errorPolicy: "stop",
      timeoutMs: 60_000,
      concurrency: 1,
      maxConcurrency: 4,
      retryDefaults: { attempts: 1, backoff: "fixed", baseMs: 0 },
    },
    credentials: { llm: { id: "cred_1", name: "LLM", kind: "api-key" } },
    variables: { REGION: "us-east" },
    pinData: { sub: { ignored: true } },
    published: { at: 2, toolName: "wf_demo" },
  }
}

describe("workflow version snapshot", () => {
  it("derives deterministic dependencies without retaining editor pin data", () => {
    const definition = workflow()
    const version = createWorkflowVersion({
      workflow: definition,
      workflowInterface: { inputSchema: { type: "object" } },
      accountId: "acct_1",
      sequence: 3,
      createdAt: 10,
    })

    expect(version.id).toMatch(/^wfv_/)
    expect(version.sequence).toBe(3)
    expect(version.definition).not.toBe(definition)
    expect(version.definition.pinData).toBeUndefined()
    expect(version.definition.published).toBeUndefined()
    expect(version.dependencyManifest).toEqual({
      nodeTypes: [{ kind: "flow.subworkflow", typeVersion: 1 }],
      workflows: [{ workflowId: "wf_child", nodeId: "sub" }],
      credentials: [{ key: "llm", refId: "cred_1", kind: "api-key" }],
    })
    expect(version.configDefinition).toEqual({
      constants: { REGION: "us-east" },
      secretRefs: [{ key: "llm", refId: "cred_1", kind: "api-key" }],
    })
  })

  it("is key-order independent and changes when executable content changes", () => {
    expect(workflowVersionDigest({ b: 2, a: 1 })).toBe(workflowVersionDigest({ a: 1, b: 2 }))
    expect(workflowVersionDigest({ a: 1 })).not.toBe(workflowVersionDigest({ a: 2 }))
  })

  it("records only workflows a node calls, never the ones it merely names", () => {
    const definition = workflow()
    const at = (id: string, type: string, params: Record<string, unknown>, disabled = false) =>
      ({
        id,
        type,
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: id, params, ...(disabled ? { disabled } : {}) },
      }) as VisualWorkflow["nodes"][number]
    definition.nodes = [
      ...definition.nodes,
      // The workflow whose completions this subscribes to is an event source.
      at("on_done", "trigger.workflow.completed", { workflowId: "wf_source" }),
      // An evaluation target is what gets measured, not a locked call.
      at("eval", "eval.run", { targetKind: "workflow", workflowId: "wf_evaluated" }),
      // A disabled call never runs.
      at("off", "flow.subworkflow", { workflowId: "wf_disabled" }, true),
    ]
    expect(workflowCallTargetOf(definition.nodes[1])).toBeUndefined()
    expect(deriveWorkflowDependencyManifest(definition).workflows).toEqual([
      { workflowId: "wf_child", nodeId: "sub" },
    ])
  })
})
