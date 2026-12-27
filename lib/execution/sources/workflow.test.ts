import type { RunEventType } from "@cognia/plugin-contract/types/workflow/visual"

import { mapWorkflowRunEvent, PROJECTED_WORKFLOW_EVENT_TYPES } from "./workflow"

/** What each run event becomes in the shared journal; a new event type must say. */
const PROJECTION: Record<RunEventType, string | null> = {
  run_started: "run.started",
  run_progress: "step.progress",
  run_completed: "run.completed",
  run_failed: "run.failed",
  run_cancelled: "run.cancelled",
  step_started: "step.started",
  step_completed: "step.completed",
  step_failed: "step.failed",
  step_skipped: "step.skipped",
  loop_item_failed: null,
  step_retrying: "milestone.created",
  step_commentary: "step.progress",
  "step.long_running.checkpoint": "step.progress",
  "step.long_running.progress": "step.progress",
  step_stream: null,
  step_usage: null,
  run_log: null,
}
const types = Object.keys(PROJECTION) as RunEventType[]

const map = (type: RunEventType) =>
  mapWorkflowRunEvent({ id: "e", runId: "r", ts: 1, type, stepId: "s", payload: { delta: "hi" } })

it.each(types)("maps %s", (type) => {
  expect(map(type)?.type ?? null).toBe(PROJECTION[type])
})

it("lists exactly the events it maps, which is what the bridge reads", () => {
  expect([...PROJECTED_WORKFLOW_EVENT_TYPES].sort()).toEqual(
    types.filter((type) => map(type) !== null).sort()
  )
})
