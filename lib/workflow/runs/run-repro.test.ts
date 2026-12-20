import {
  REDACTED_MARKER,
  buildReproPins,
  consumeRunReproHandoff,
  diffRunSnapshotVsDraft,
  extractRunReproCandidates,
  redactReproValue,
  stageRunReproHandoff,
} from "./run-repro"
import {
  DEFAULT_WORKFLOW_SETTINGS,
  type VisualWorkflow,
  type WorkflowRunEventRow,
  type WorkflowRunRow,
} from "@cognia/plugin-contract/types/workflow/visual"

function makeWorkflow(overrides: Partial<VisualWorkflow> = {}): VisualWorkflow {
  return {
    id: "wf_repro",
    schemaVersion: 2,
    name: "Repro Flow",
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: "n_trg",
        type: "trigger.manual",
        typeVersion: 1,
        position: { x: 0, y: 0 },
        data: { label: "Trigger", params: {} },
      },
      {
        id: "n_fetch",
        type: "io.http",
        typeVersion: 1,
        position: { x: 200, y: 0 },
        data: { label: "Fetch", params: { url: "https://example.com" } },
      },
      {
        id: "n_ai",
        type: "ai.prompt",
        typeVersion: 2,
        position: { x: 400, y: 0 },
        data: { label: "Summarize", params: { userPrompt: "Go" } },
      },
    ],
    edges: [
      { id: "e1", source: "n_trg", target: "n_fetch" },
      { id: "e2", source: "n_fetch", target: "n_ai" },
    ],
    settings: DEFAULT_WORKFLOW_SETTINGS,
    ...overrides,
  }
}

describe("run-repro (Gap 1)", () => {
  it("redacts sensitive keys and secret/PII string patterns recursively", () => {
    const result = redactReproValue({
      apiKey: "super-secret-value",
      nested: {
        authorization: "Bearer abcdef12345678",
        note: "Contact alice@example.com with sk-1234567890abcdef",
        safeCount: 42,
      },
    })
    expect(result.value).toEqual({
      apiKey: REDACTED_MARKER,
      nested: {
        authorization: REDACTED_MARKER,
        note: `Contact ${REDACTED_MARKER} with ${REDACTED_MARKER}`,
        safeCount: 42,
      },
    })
    expect(result.redactedCount).toBe(4)
    expect(result.redactedPaths).toEqual(
      expect.arrayContaining(["$.apiKey", "$.nested.authorization", "$.nested.note"])
    )
  })

  it("extracts trigger payload and completed step outputs and builds redacted pins", () => {
    const snapshot = makeWorkflow()
    const run: WorkflowRunRow = {
      id: "run_fail_1",
      workflowId: snapshot.id,
      versionId: "ver_1",
      status: "failed",
      triggerKind: "trigger.manual",
      triggerId: "n_trg",
      triggerPayload: { query: "hello", token: "secret-tok" },
      startedAt: 1000,
      completedAt: 2000,
      error: { message: "boom", nodeId: "n_ai" },
      workflowSnapshot: snapshot,
    }
    const events: WorkflowRunEventRow[] = [
      {
        id: "ev_1",
        runId: run.id,
        sequence: 1,
        ts: 1100,
        type: "step_completed",
        stepId: "n_fetch",
        payload: { output: { status: 200, body: "ok", email: "user@test.dev" } },
      },
      {
        id: "ev_2",
        runId: run.id,
        sequence: 2,
        ts: 1500,
        type: "step_failed",
        stepId: "n_ai",
        payload: { error: "boom" },
      },
    ]

    const candidates = extractRunReproCandidates(run, events)
    expect(candidates.map((c) => c.nodeId)).toEqual(["n_trg", "n_fetch"])
    expect(candidates[0].redactedCount).toBe(1)
    expect(candidates[1].redactedCount).toBe(1)

    const built = buildReproPins(candidates, new Set(["n_trg", "n_fetch"]), {
      applyRedaction: true,
    })
    expect(built.pinnedNodeIds).toEqual(["n_trg", "n_fetch"])
    expect(built.redactedCount).toBe(2)
    expect(built.pinData).toEqual({
      n_trg: { query: "hello", token: REDACTED_MARKER },
      n_fetch: { status: 200, body: "ok", email: REDACTED_MARKER },
    })
  })

  it("diffs historical snapshot against edited draft accurately", () => {
    const snapshot = makeWorkflow()
    const draft = makeWorkflow({
      published: { at: 10, toolName: "wf_repro", versionId: "ver_2" },
      nodes: [
        snapshot.nodes[0],
        {
          ...snapshot.nodes[1],
          data: { label: "Fetch", params: { url: "https://changed.example.com" } },
        },
        {
          id: "n_new",
          type: "io.output",
          typeVersion: 1,
          position: { x: 600, y: 0 },
          data: { label: "Output", params: {} },
        },
      ],
    })

    const diff = diffRunSnapshotVsDraft(snapshot, draft, "ver_1")
    expect(diff).toEqual({
      sameVersion: false,
      addedNodeIds: ["n_new"],
      removedNodeIds: ["n_ai"],
      modifiedNodeIds: ["n_fetch"],
    })
  })

  it("stages and consumes a one-shot repro handoff session", () => {
    stageRunReproHandoff({
      workflowId: "wf_1",
      sourceRunId: "run_1",
      sourceRunStatus: "failed",
      sourceRunStartedAt: 100,
      sourceVersionId: "ver_1",
      pinnedNodeIds: ["n_trg"],
      pinData: { n_trg: { a: 1 } },
      redactedCount: 1,
      redactionConfirmed: true,
      stagedAt: 200,
    })

    const first = consumeRunReproHandoff("wf_1", "run_1")
    expect(first?.sourceRunId).toBe("run_1")
    expect(first?.pinData).toEqual({ n_trg: { a: 1 } })
    expect(consumeRunReproHandoff("wf_1", "run_1")).toBeUndefined()
  })
})
