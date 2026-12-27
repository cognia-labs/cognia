import { checkWaitLimits } from "./wait-limit"
import type { VisualWorkflow, WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"

const RUN_LIMIT_MS = 600_000

function wf(...nodes: Array<Pick<WorkflowNode, "type"> & { params: object; disabled?: boolean }>) {
  return {
    nodes: nodes.map(({ type, params, disabled }, i) => ({
      id: `n${i}`,
      type,
      typeVersion: 1,
      position: { x: 0, y: 0 },
      data: { label: type, params, disabled },
    })),
    settings: { timeoutMs: RUN_LIMIT_MS },
  } as unknown as VisualWorkflow
}

const found = (workflow: VisualWorkflow) =>
  checkWaitLimits(workflow).map(({ nodeId, field, severity }) => ({ nodeId, field, severity }))

describe("checkWaitLimits", () => {
  it("warns about a wait the run's time limit always ends first", () => {
    expect(found(wf({ type: "flow.wait", params: { durationMs: RUN_LIMIT_MS } }))).toEqual([
      { nodeId: "n0", field: "durationMs", severity: "warning" },
    ])
  })

  it("reads the field the wait actually uses", () => {
    expect(
      found(
        wf(
          { type: "flow.wait", params: { mode: "event", durationMs: 1, timeoutMs: 700_000 } },
          { type: "flow.wait", params: { mode: "duration", durationMs: 1, timeoutMs: 700_000 } },
          { type: "action.approval.request", params: { timeoutMs: 700_000 } },
          { type: "action.humanInput.request", params: { timeoutMs: 700_000 } }
        )
      ).map((it) => it.nodeId)
    ).toEqual(["n0", "n2", "n3"])
  })

  it("says nothing about waits that fit, have no fixed length or never run", () => {
    expect(
      found(
        wf(
          { type: "flow.wait", params: { durationMs: RUN_LIMIT_MS - 1 } },
          { type: "flow.wait", params: { durationMs: "{{ $trigger.payload.ms }}" } },
          { type: "flow.wait", params: { durationMs: 9_000_000 }, disabled: true },
          { type: "io.http", params: { timeoutMs: 9_000_000 } }
        )
      )
    ).toEqual([])
  })
})
