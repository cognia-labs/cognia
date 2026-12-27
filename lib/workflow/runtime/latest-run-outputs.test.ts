/**
 * @jest-environment jsdom
 */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { getLatestRunOutputs } from "./latest-run-outputs"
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

describe("getLatestRunOutputs (runtime)", () => {
  it("returns {} when workflowId is undefined or has no runs", async () => {
    expect(await getLatestRunOutputs(undefined)).toEqual({})
    expect(await getLatestRunOutputs("wf_missing")).toEqual({})
  })

  it("picks the latest succeeded run by default and latest overall with anyStatus", async () => {
    await seedRunWithStep("run_ok", "wf_a", 100, "succeeded", "n_a", { v: 1 })
    await seedRunWithStep("run_fail", "wf_a", 200, "failed", "n_a", { v: 2 })
    expect(await getLatestRunOutputs("wf_a")).toEqual({ n_a: { v: 1 } })
    expect(await getLatestRunOutputs("wf_a", { anyStatus: true })).toEqual({ n_a: { v: 2 } })
  })

  it("finds the last success behind any number of failures", async () => {
    await seedRunWithStep("run_ok", "wf_h", 100, "succeeded", "n_a", 42)
    for (let i = 1; i <= 12; i++)
      await seedRunWithStep(`run_f${i}`, "wf_h", 100 + i, "failed", "n_a", "failed")
    expect(await getLatestRunOutputs("wf_h")).toEqual({ n_a: 42 })
  })

  it("ignores non-step_completed events and payloads without output", async () => {
    await getDb().workflowRuns.put(makeRun("run_x", "wf_b", 50, "succeeded"))
    await getDb().workflowRunEvents.bulkPut([
      { id: "e1", runId: "run_x", ts: 51, type: "step_started", stepId: "n_a", payload: {} },
      { id: "e2", runId: "run_x", ts: 52, type: "step_completed", stepId: "n_a", payload: {} },
      {
        id: "e3",
        runId: "run_x",
        ts: 53,
        type: "step_completed",
        stepId: "n_b",
        payload: { output: "ok" },
      },
    ])
    expect(await getLatestRunOutputs("wf_b")).toEqual({ n_b: "ok" })
  })
})
