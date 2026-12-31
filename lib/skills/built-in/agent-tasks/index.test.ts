/** @jest-environment jsdom */
import { getSharedBuiltInSkillRegistry } from "../registry"
import { AGENT_TASK_TOOL } from "../_shared/agent-task-tools"
import "./index"

const family = () =>
  getSharedBuiltInSkillRegistry()
    .list()
    .filter((skill) => skill.family === "agent_task")

it("offers six tools, and none that decides about a result", () => {
  expect(family().map((skill) => [skill.id, skill.mcpToolName, skill.mutation])).toEqual([
    ["agent_task.list", AGENT_TASK_TOOL.list, "read"],
    ["agent_task.get", AGENT_TASK_TOOL.get, "read"],
    ["agent_task.stop", AGENT_TASK_TOOL.stop, "write"],
    ["agent_task.steer", AGENT_TASK_TOOL.steer, "write"],
    ["agent_task.retry", AGENT_TASK_TOOL.retry, "write"],
    ["agent_task.rework", AGENT_TASK_TOOL.rework, "write"],
  ])
})

it("checks every write before anybody is asked, and can show what it is about", () => {
  for (const skill of family().filter((row) => row.mutation !== "read")) {
    expect(skill.preflight).toBeDefined()
    const args = { taskId: "t1", attemptId: "a1", message: "Hello", reason: "Why" }
    expect(JSON.stringify(skill.hitlSurface!(args as never))).toContain("t1")
  }
})
