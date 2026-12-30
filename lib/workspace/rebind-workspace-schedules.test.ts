import {
  applyWorkspaceScheduleRebind,
  planWorkspaceScheduleRebind,
  previewWorkspaceSchedules,
  type RebindWorkspaceSchedulesDeps,
  type ScheduleRebindStep,
} from "./rebind-workspace-schedules"

it("uses one task snapshot for both removal choices", async () => {
  const d = deps([task({ id: "once", projectId: "p" })])
  const plans = await previewWorkspaceSchedules("p", [], d)
  expect(d.listTasks).toHaveBeenCalledTimes(1)
  expect(plans.detach[0]?.action).toBe("move")
  expect(plans["delete-data"][0]?.action).toBe("unbind")
})

type Task = Awaited<ReturnType<RebindWorkspaceSchedulesDeps["listTasks"]>>[number]

function task(overrides: Partial<Task> & { id: string }): Task {
  return { name: overrides.id, status: "active", ...overrides } as Task
}

/** `kept` are the conversations still there; every other id was deleted. */
function deps(tasks: Task[], kept: string[] = []) {
  const rows = new Map(tasks.map((t) => [t.id, t]))
  const updateTask = jest.fn<
    Promise<unknown>,
    Parameters<RebindWorkspaceSchedulesDeps["updateTask"]>
  >(async (taskId) => rows.get(taskId) ?? null)
  return {
    rows,
    listTasks: jest.fn(async () => [...rows.values()]),
    getTask: jest.fn(async (taskId: string) => rows.get(taskId)),
    updateTask,
    sessionExists: jest.fn(async (id: string) => kept.includes(id)),
  } satisfies RebindWorkspaceSchedulesDeps & { rows: Map<string, Task> }
}

const binding = { location: "local", projectId: "p_gone", projectRoot: "/repo" }

describe("planWorkspaceScheduleRebind", () => {
  it("moves the workspace's schedules when its conversations move", async () => {
    const d = deps([
      task({ id: "owned", projectId: "p_gone" }),
      task({ id: "unbound" }),
      task({ id: "other", projectId: "p_other" }),
      // Its conversation moves with the rest and keeps its id: nothing to pause.
      task({ id: "posts", projectId: "p_gone", payload: { sessionId: "s1" } as never }),
    ])
    await expect(planWorkspaceScheduleRebind("p_gone", "detach", ["s1"], d)).resolves.toEqual([
      { taskId: "owned", name: "owned", action: "move", remote: false },
      { taskId: "posts", name: "posts", action: "move", remote: false },
    ])
  })

  it("pauses every schedule posting into a deleted conversation, and unbinds the rest (F09)", async () => {
    const d = deps([
      task({ id: "self-starting", projectId: "p_gone" }),
      task({ id: "posts-owned", projectId: "p_gone", payload: { sessionId: "s1" } as never }),
      // Posts into the workspace's conversation from no workspace at all.
      task({ id: "posts-unbound", payload: { sessionId: "s1" } as never }),
      task({ id: "posts-elsewhere", payload: { sessionId: "s-kept" } as never }),
    ])
    await expect(planWorkspaceScheduleRebind("p_gone", "delete-data", ["s1"], d)).resolves.toEqual([
      { taskId: "self-starting", name: "self-starting", action: "unbind", remote: false },
      { taskId: "posts-owned", name: "posts-owned", action: "pause", remote: false },
      { taskId: "posts-unbound", name: "posts-unbound", action: "pause", remote: false },
    ])
  })

  it("clears a binding that names the workspace on a task it does not own", async () => {
    const d = deps([
      task({ id: "bound", projectId: "p_other", payload: { executionContext: binding } as never }),
    ])
    await expect(planWorkspaceScheduleRebind("p_gone", "detach", [], d)).resolves.toEqual([
      { taskId: "bound", name: "bound", action: "clear-binding", remote: false },
    ])
  })

  it("marks a placeholder of a task that runs on another Host (F34)", async () => {
    const d = deps([
      task({ id: "remote", projectId: "p_gone", owner: { kind: "remote-host" } as never }),
    ])
    const [step] = await planWorkspaceScheduleRebind("p_gone", "detach", [], d)
    expect(step).toMatchObject({ taskId: "remote", remote: true })
  })
})

describe("applyWorkspaceScheduleRebind", () => {
  it("does not write the schedule after its removal scope changes", async () => {
    const d = deps([task({ id: "moving", projectId: "p_gone" })])
    let active = true
    d.getTask.mockImplementationOnce(async (id) => {
      active = false
      return d.rows.get(id)
    })
    const scope = {
      assertActive() {
        if (!active) throw new Error("removal target changed")
      },
    }
    await expect(
      applyWorkspaceScheduleRebind([step("moving", "move")], "p_gone", "project-default", d, scope)
    ).rejects.toThrow("removal target changed")
    expect(d.updateTask).not.toHaveBeenCalled()
  })

  const step = (taskId: string, action: ScheduleRebindStep["action"]): ScheduleRebindStep => ({
    taskId,
    name: taskId,
    action,
    remote: false,
  })

  it("writes each step and reports it settled", async () => {
    const d = deps([
      task({ id: "a", projectId: "p_gone" }),
      task({ id: "b", projectId: "p_gone", payload: { executionContext: binding } as never }),
    ])
    const results = await applyWorkspaceScheduleRebind(
      [step("a", "move"), step("b", "move")],
      "p_gone",
      "project-default",
      d
    )
    expect(results.map((r) => r.outcome)).toEqual(["settled", "settled"])
    expect(d.updateTask.mock.calls).toEqual([
      ["a", { projectId: "project-default" }],
      // Only the binding goes; the rest of the payload is merged, not replaced.
      ["b", { projectId: "project-default", payload: { executionContext: undefined } }],
    ])
  })

  it("unbinds with the data, and pauses a task whose conversation is deleted", async () => {
    const d = deps([
      task({ id: "self", projectId: "p_gone" }),
      task({ id: "posts", projectId: "p_gone", payload: { sessionId: "s1" } as never }),
      task({ id: "paused", status: "paused", payload: { sessionId: "s1" } as never }),
    ])
    await applyWorkspaceScheduleRebind(
      [step("self", "unbind"), step("posts", "pause"), step("paused", "pause")],
      "p_gone",
      null,
      d
    )
    expect(d.updateTask.mock.calls).toEqual([
      ["self", { projectId: null }],
      ["posts", { projectId: null, payload: { sessionId: undefined }, status: "paused" }],
      // Already not running: it loses the conversation and keeps its status.
      ["paused", { payload: { sessionId: undefined } }],
    ])
  })

  it("skips a remote placeholder without stopping the rest (F34)", async () => {
    const d = deps([
      task({ id: "remote", projectId: "p_gone", owner: { kind: "remote-host" } as never }),
      task({ id: "local", projectId: "p_gone" }),
    ])
    const results = await applyWorkspaceScheduleRebind(
      [step("remote", "move"), step("local", "move")],
      "p_gone",
      "project-default",
      d
    )
    expect(results.map((r) => [r.taskId, r.outcome, r.remote])).toEqual([
      ["remote", "remote", true],
      ["local", "settled", false],
    ])
    expect(d.updateTask).toHaveBeenCalledTimes(1)
  })

  it("reports a task that vanished instead of counting it as settled (F34)", async () => {
    const d = deps([task({ id: "racy", projectId: "p_gone" })])
    d.updateTask.mockImplementationOnce(async () => {
      d.rows.delete("racy")
      return null
    })
    const results = await applyWorkspaceScheduleRebind(
      [step("gone-before", "move"), step("racy", "move")],
      "p_gone",
      "project-default",
      d
    )
    expect(results.map((r) => r.outcome)).toEqual(["missing", "missing"])
  })

  it("throws when a local write did not land, so the removal can be retried", async () => {
    const d = deps([task({ id: "a", projectId: "p_gone" })])
    d.updateTask.mockResolvedValueOnce(null)
    await expect(
      applyWorkspaceScheduleRebind([step("a", "move")], "p_gone", "project-default", d)
    ).rejects.toThrow(/changed/)
    d.updateTask.mockRejectedValueOnce(new Error("scheduler db closed"))
    await expect(
      applyWorkspaceScheduleRebind([step("a", "move")], "p_gone", "project-default", d)
    ).rejects.toThrow("scheduler db closed")
  })

  it("leaves a schedule running that was pointed at a surviving conversation since (W03)", async () => {
    const d = deps(
      [task({ id: "a", projectId: "p2", payload: { sessionId: "s2" } as never })],
      ["s2"]
    )
    await expect(
      applyWorkspaceScheduleRebind([step("a", "pause")], "p_gone", null, d)
    ).resolves.toEqual([{ ...step("a", "pause"), outcome: "retargeted" }])
    expect(d.updateTask).not.toHaveBeenCalled()
  })

  it("still unbinds a retargeted schedule the removed workspace owns", async () => {
    const d = deps(
      [task({ id: "a", projectId: "p_gone", payload: { sessionId: "s2" } as never })],
      ["s2"]
    )
    await applyWorkspaceScheduleRebind([step("a", "pause")], "p_gone", null, d)
    expect(d.updateTask).toHaveBeenCalledWith("a", { projectId: null })
  })

  it("reports a schedule moved to another workspace since, and a finished retry as settled", async () => {
    const d = deps([
      task({ id: "elsewhere", projectId: "p2" }),
      task({ id: "done", projectId: "project-default" }),
    ])
    const results = await applyWorkspaceScheduleRebind(
      [step("elsewhere", "move"), step("done", "move")],
      "p_gone",
      "project-default",
      d
    )
    expect(results.map((r) => r.outcome)).toEqual(["retargeted", "settled"])
    expect(d.updateTask).not.toHaveBeenCalled()
  })
})
