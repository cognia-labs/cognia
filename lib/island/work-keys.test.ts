import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { executionRunWorkKey, scheduledRunWorkKey } from "./work-keys"

it("names a workflow by its own run id, whatever kind the journal gives it", () => {
  const id = workflowExecutionRunId("w1")
  expect(executionRunWorkKey({ id, kind: "workflow" })).toBe("workflow:w1")
  expect(executionRunWorkKey({ id, kind: "team" })).toBe("workflow:w1")
  expect(executionRunWorkKey({ id: "r1", kind: "team" })).toBe("squad:r1")
  expect(executionRunWorkKey({ id: "r1", kind: "agent-turn" })).toBeNull()
})

it("names the scheduler page's runs", () => {
  expect(scheduledRunWorkKey({ unifiedId: "app:e1" })).toBe("scheduled:e1")
  expect(scheduledRunWorkKey({ unifiedId: "plugin:a:b" })).toBe("scheduled:a:b")
  expect(scheduledRunWorkKey({ unifiedId: "connector:e2" })).toBe("scheduled:e2")
  expect(scheduledRunWorkKey({ unifiedId: "workflow:w1" })).toBe("workflow:w1")
  expect(scheduledRunWorkKey({ unifiedId: "backup:b1" })).toBeNull()
})
