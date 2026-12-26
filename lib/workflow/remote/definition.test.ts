import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
} from "@cognia/plugin-contract/types/workflow/visual"

import { workflowDefinitionDigest, workflowDefinitionPayload } from "./definition"

function workflow(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf_phone",
    schemaVersion: 2,
    name: "Phone draft",
    createdAt: 1,
    updatedAt: 2,
    nodes: [
      {
        id: "n1",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Start", params: { inputSchema: undefined } },
      },
    ],
    edges: [],
    settings: { ...DEFAULT_WORKFLOW_SETTINGS },
    ...overrides,
  }
}

describe("workflowDefinitionPayload", () => {
  it("carries the editor's fields, never identity or publication, and clears with null", () => {
    const payload = workflowDefinitionPayload(
      workflow({
        description: undefined,
        published: { versionId: "v1" } as VisualWorkflow["published"],
        triggerPauses: { n_cron: 5 },
      })
    )
    expect(payload).toMatchObject({ name: "Phone draft", description: null })
    for (const key of ["id", "createdAt", "updatedAt", "published", "triggerPauses"]) {
      expect(payload).not.toHaveProperty(key)
    }
  })
})

describe("workflowDefinitionDigest", () => {
  it("names the same definition after the wire and the Host's own stamps", () => {
    const sent = workflow()
    const { name, nodes, edges, settings } = JSON.parse(JSON.stringify(sent)) as VisualWorkflow
    const onHost = workflow({
      name,
      nodes,
      edges,
      settings,
      createdAt: 7,
      updatedAt: 900,
      published: { at: 1, toolName: "wf_phone" },
    })
    expect(workflowDefinitionDigest(onHost)).toBe(workflowDefinitionDigest(sent))
    expect(workflowDefinitionDigest(sent)).toMatch(/^wfv1:[0-9a-f]{32}$/)
  })

  it("changes with anything the author writes", () => {
    const digest = workflowDefinitionDigest(workflow())
    expect(workflowDefinitionDigest(workflow({ name: "Renamed" }))).not.toBe(digest)
    expect(workflowDefinitionDigest(workflow({ pinData: { n1: 1 } }))).not.toBe(digest)
    expect(workflowDefinitionDigest(workflow({ nodes: [] }))).not.toBe(digest)
  })
})
