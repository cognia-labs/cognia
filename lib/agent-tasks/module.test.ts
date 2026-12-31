import agentTasksModule from "./module"

describe("agent-tasks module manifest", () => {
  it("declares a stable module whose real-world smoke is still owed", () => {
    expect(agentTasksModule).toMatchObject({ id: "agent-tasks", kind: "module", stage: "stable" })
    expect(agentTasksModule.acceptance).toEqual({ realSmoke: "pending" })
  })

  it("owns the assistant's board tools and hands them to the skill tier", async () => {
    expect(agentTasksModule.owns).toContain("lib/skills/built-in/agent-tasks/")
    expect(agentTasksModule.api).toContain("lib/agent-tasks/runtime.ts")
    expect(typeof agentTasksModule.builtinSkills?.load).toBe("function")
  })
})
