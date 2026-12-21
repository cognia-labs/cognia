/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { renderHook, waitFor } from "@testing-library/react"
import { getDb } from "@/lib/db/schema"
import { useLatestRunOutputs } from "./use-latest-run-outputs"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"

const restoreDb = setupDbTestFixture()
beforeEach(restoreDb)

function makeRun(
  id: string,
  workflowId: string,
  startedAt: number,
  status: WorkflowRunRow["status"]
): WorkflowRunRow {
  return {
    id,
    workflowId,
    status,
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt,
    workflowSnapshot: {} as WorkflowRunRow["workflowSnapshot"],
  }
}

async function seedRunWithStep(
  runId: string,
  workflowId: string,
  startedAt: number,
  status: WorkflowRunRow["status"],
  stepId: string,
  output: unknown
) {
  await getDb().workflowRuns.put(makeRun(runId, workflowId, startedAt, status))
  await getDb().workflowRunEvents.put({
    id: `evt_${runId}`,
    runId,
    ts: startedAt + 1,
    type: "step_completed",
    stepId,
    payload: { output },
  })
}

describe("useLatestRunOutputs", () => {
  it("resolves the latest run outputs when enabled", async () => {
    await seedRunWithStep("run_ok", "wf_h", 10, "succeeded", "n_a", { hello: "world" })
    const { result } = renderHook(() => useLatestRunOutputs("wf_h", true, { anyStatus: true }))
    await waitFor(() => expect(result.current).toEqual({ n_a: { hello: "world" } }))
  })

  it("returns the default empty map while disabled", async () => {
    await seedRunWithStep("run_ok", "wf_h", 10, "succeeded", "n_a", { hello: "world" })
    const { result } = renderHook(() => useLatestRunOutputs("wf_h", false))
    expect(result.current).toEqual({})
  })
})
