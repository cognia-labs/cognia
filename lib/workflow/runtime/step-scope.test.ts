import type { WorkflowNode } from "@cognia/plugin-contract/types/workflow/visual"
import { assertRunnableAlone, StepInLoopError } from "./step-scope"

const node = (id: string, type: WorkflowNode["type"], parentId?: string): WorkflowNode => ({
  id,
  type,
  typeVersion: 1,
  position: { x: 0, y: 0 },
  data: { label: id, params: {} },
  ...(parentId ? { parentId } : {}),
})
const workflow = {
  nodes: [
    node("loop", "flow.loop"),
    node("frame", "annotation.group", "loop"),
    node("body", "io.http", "frame"),
    node("top", "io.http"),
  ],
}

it("refuses a step in a loop's body, also inside a frame", () => {
  expect(() => assertRunnableAlone(workflow, "body")).toThrow(StepInLoopError)
  expect(() => assertRunnableAlone(workflow, "body")).toThrow(/loop loop/)
})

it("accepts top-level steps and the loop itself", () => {
  expect(() => assertRunnableAlone(workflow, "top")).not.toThrow()
  expect(() => assertRunnableAlone(workflow, "loop")).not.toThrow()
})
