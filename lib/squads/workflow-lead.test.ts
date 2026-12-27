import { parseAssignments, collectApproved } from "./workflow-lead"

const a = {
  title: "Inspect",
  description: "Read nodes",
  expectedOutput: "Count",
  assignedTo: 1,
  dependencies: [],
}
const b = { ...a, title: "Verify", assignedTo: 0, dependencies: [0] }
const plan = (...tasks: unknown[]) => parseAssignments(JSON.stringify({ tasks }), 2)

it("keeps a Lead's assignments and refuses incomplete, foreign or cyclic plans", () => {
  expect(plan(a, b)).toEqual([a, b])
  for (const tasks of [
    [a],
    [a, a],
    [a, { ...b, assignedTo: 2 }],
    [a, { ...b, dependencies: [1] }],
    [a, { ...b, tools: ["write"] }],
  ]) {
    expect(() => plan(...tasks)).toThrow()
  }
})

it("requires exactly the approved member submissions before composing a report", async () => {
  const finish = jest.fn(async () => "joint answer")
  const accept = collectApproved(
    [
      { id: "a", assignedTo: "first", title: "inspect" },
      { id: "b", assignedTo: "second", title: "verify" },
    ],
    finish
  )
  await expect(accept("a", "second", "wrong")).rejects.toThrow()
  await expect(accept("a", "first", "a".repeat(8001))).rejects.toThrow()
  await expect(accept("a", "first", "one")).resolves.toBeUndefined()
  await expect(accept("a", "first", "changed")).rejects.toThrow()
  expect(finish).not.toHaveBeenCalled()
  await expect(accept("b", "second", "two")).resolves.toBe("joint answer")
  expect(finish).toHaveBeenCalledWith([
    expect.objectContaining({ text: "one" }),
    expect.objectContaining({ text: "two" }),
  ])
})

jest.mock("@/lib/task-workspace/remote-workflow", () => ({ requireWorkflowSquad: jest.fn() }))
jest.mock("@/lib/prompts/resolve", () => ({ resolvePromptAsync: async () => ({ text: "Plan" }) }))
it("binds real plan dependencies to this run and rejects a replaced lease at synthesis", async () => {
  const { prepareWorkflowLead } = await import("./workflow-lead")
  const { requireWorkflowSquad } = await import("@/lib/task-workspace/remote-workflow")
  const lease = { workflowId: "flow", check: jest.fn() }
  jest.mocked(requireWorkflowSquad).mockReturnValue(lease as never)
  const addTask = jest.fn((t) => ({ ...t, id: "task-" + t.order }))
  const turn = jest.fn(async () => JSON.stringify({ tasks: [a, b] }))
  const accept = await prepareWorkflowLead(
    { id: "team", task: "objective" } as never,
    [{ id: "first" }, { id: "second" }] as never,
    { id: "lead" } as never,
    {
      workflowWorkspace: {},
      runWorkflowLead: turn,
      runLeadReview: jest.fn(),
      storeReader: { getTeamTasks: () => [] },
      storeWriter: { addTask, addMessage: jest.fn() },
    } as never,
    "run1",
    new AbortController().signal
  )
  expect(addTask.mock.calls[0][0]).toMatchObject({
    assignedTo: "second",
    metadata: { access: "read", addedByRunId: "run1" },
  })
  expect(addTask.mock.calls[1][0]).toMatchObject({ assignedTo: "first", dependencies: ["task-0"] })
  await accept("task-0", "second", "evidence")
  jest.mocked(requireWorkflowSquad).mockReturnValue({ ...lease } as never)
  await expect(accept("task-1", "first", "more")).rejects.toThrow("selection changed")
  expect(turn).toHaveBeenCalledTimes(1)
})
