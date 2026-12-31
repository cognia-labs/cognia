import { AGENT_TASK_TOOL, agentTaskWriteVerb } from "./agent-task-tools"

it("knows the tools that change a task from the ones that read it", () => {
  expect(agentTaskWriteVerb(AGENT_TASK_TOOL.stop)).toBe("stop")
  expect(agentTaskWriteVerb(AGENT_TASK_TOOL.steer)).toBe("steer")
  expect(agentTaskWriteVerb(AGENT_TASK_TOOL.retry)).toBe("retry")
  expect(agentTaskWriteVerb(AGENT_TASK_TOOL.rework)).toBe("rework")
  for (const name of [AGENT_TASK_TOOL.list, AGENT_TASK_TOOL.get, "issue_run", undefined]) {
    expect(agentTaskWriteVerb(name)).toBeUndefined()
  }
})
