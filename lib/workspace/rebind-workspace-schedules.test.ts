import {
  applyWorkspaceScheduleRebind,
  planWorkspaceScheduleRebind,
  previewWorkspaceSchedules,
  sameSchedulePlan,
  type RebindWorkspaceSchedulesDeps,
  type ScheduleRebindStep,
} from "./rebind-workspace-schedules"

it("uses one task snapshot for both removal choices", async () => {
  const d = deps([task({ id: "once", projectId: "p" })])
  const plans = await previewWorkspaceSchedules({ id: "p" }, [], d)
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
    await expect(
      planWorkspaceScheduleRebind({ id: "p_gone" }, "detach", ["s1"], d)
    ).resolves.toEqual([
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
    await expect(
      planWorkspaceScheduleRebind({ id: "p_gone" }, "delete-data", ["s1"], d)
    ).resolves.toEqual([
      { taskId: "self-starting", name: "self-starting", action: "unbind", remote: false },
      { taskId: "posts-owned", name: "posts-owned", action: "pause", remote: false },
      { taskId: "posts-unbound", name: "posts-unbound", action: "pause", remote: false },
    ])
  })

  it("clears a binding that names the workspace on a task it does not own", async () => {
    const d = deps([
      task({ id: "bound", projectId: "p_other", payload: { executionContext: binding } as never }),
    ])
    await expect(planWorkspaceScheduleRebind({ id: "p_gone" }, "detach", [], d)).resolves.toEqual([
      { taskId: "bound", name: "bound", action: "clear-binding", remote: false },
    ])
  })

  it("leaves a Bot's schedules to the Bot, which takes them along", async () => {
    const d = deps([task({ id: "bot-tick", projectId: "p_gone", type: "bot" })])
    const plans = await previewWorkspaceSchedules({ id: "p_gone", isArchived: true }, [], d)
    expect(plans).toEqual({ detach: [], "delete-data": [] })
  })

  it("marks a placeholder of a task that runs on another Host (F34)", async () => {
    const d = deps([
      task({ id: "remote", projectId: "p_gone", owner: { kind: "remote-host" } as never }),
    ])
    const [step] = await planWorkspaceScheduleRebind({ id: "p_gone" }, "detach", [], d)
    expect(step).toMatchObject({ taskId: "remote", remote: true })
  })
})

describe("an archived workspace's schedules (W04)", () => {
  const archived = { id: "p_gone", isArchived: true }

  it("holds every running one the archive kept from starting, in both modes", async () => {
    const d = deps([
      // A background command: nothing else in it names a conversation or a binding.
      task({ id: "command", projectId: "p_gone", type: "background-command" } as never),
      task({ id: "posts", payload: { sessionId: "s1" } as never }),
      task({ id: "already-off", projectId: "p_gone", status: "paused" }),
      task({ id: "elsewhere", projectId: "p_other" }),
    ])
    const plans = await previewWorkspaceSchedules(archived, ["s1"], d)
    expect(plans.detach).toEqual([
      { taskId: "command", name: "command", action: "move", remote: false, hold: true },
      {
        taskId: "posts",
        name: "posts",
        action: "hold",
        remote: false,
        hold: true,
        sessionId: "s1",
      },
      { taskId: "already-off", name: "already-off", action: "move", remote: false },
    ])
    expect(plans["delete-data"].filter((step) => step.hold).map((step) => step.taskId)).toEqual([
      "command",
      "posts",
    ])
    // One that is not archived was running them already.
    const live = await previewWorkspaceSchedules({ id: "p_gone" }, ["s1"], d)
    expect(live.detach.map((step) => [step.taskId, step.hold])).toEqual([
      ["command", undefined],
      ["already-off", undefined],
    ])
  })

  /** `updateTask` writes here, as the scheduler's does. */
  function writing(tasks: Task[], kept?: string[]) {
    const d = deps(tasks, kept)
    d.updateTask.mockImplementation(async (id, input) => {
      const row = { ...d.rows.get(id)!, ...input } as Task
      d.rows.set(id, row)
      return row
    })
    return d
  }

  it("pauses the held ones in the write that moves them, and can be repeated", async () => {
    const d = writing(
      [
        task({ id: "command", projectId: "p_gone" }),
        task({ id: "posts", payload: { sessionId: "s1" } as never }),
        task({ id: "remote", projectId: "p_gone", owner: { kind: "remote-host" } as never }),
        task({ id: "off", projectId: "p_gone", status: "disabled" }),
      ],
      ["s1"]
    )
    const plan = await planWorkspaceScheduleRebind(archived, "detach", ["s1"], d)
    const settle = () => applyWorkspaceScheduleRebind(plan, "p_gone", "project-default", d)
    await settle()
    expect(d.updateTask.mock.calls).toEqual([
      ["command", { projectId: "project-default", status: "paused" }],
      ["posts", { status: "paused" }],
      ["off", { projectId: "project-default" }],
    ])
    d.updateTask.mockClear()
    await expect(settle()).resolves.toEqual(
      plan.map((step) => ({ ...step, outcome: step.remote ? "remote" : "settled" }))
    )
    expect(d.updateTask).not.toHaveBeenCalled()
  })

  it("leaves one running that was pointed somewhere else since it was planned", async () => {
    const d = writing(
      [
        task({ id: "moved", projectId: "p_gone" }),
        task({ id: "posts", payload: { sessionId: "s1" } as never }),
      ],
      ["s1", "s-other"]
    )
    const plan = await planWorkspaceScheduleRebind(archived, "detach", ["s1"], d)
    d.rows.set("moved", task({ id: "moved", projectId: "p_other" }))
    d.rows.set("posts", task({ id: "posts", payload: { sessionId: "s-other" } as never }))
    const results = await applyWorkspaceScheduleRebind(plan, "p_gone", "project-default", d)
    expect(results.map(({ taskId, outcome }) => [taskId, outcome])).toEqual([
      ["moved", "retargeted"],
      ["posts", "retargeted"],
    ])
    expect(d.updateTask).not.toHaveBeenCalled()
  })

  it("stops the removal when a held one cannot be paused, but not when it is gone", async () => {
    const d = deps([task({ id: "command", projectId: "p_gone" })])
    const plan = await planWorkspaceScheduleRebind(archived, "detach", [], d)
    const settle = () => applyWorkspaceScheduleRebind(plan, "p_gone", "project-default", d)
    d.updateTask.mockResolvedValueOnce(null)
    await expect(settle()).rejects.toThrow("changed while the workspace was being removed")
    d.updateTask.mockImplementationOnce(async () => {
      d.rows.delete("command")
      return null
    })
    await expect(settle()).resolves.toMatchObject([{ outcome: "missing" }])
  })
})

describe("sameSchedulePlan (W07)", () => {
  const step = { taskId: "a", name: "A", action: "move", remote: false } as const
  const other = { ...step, taskId: "b" }

  it("ignores order and names", () => {
    expect(sameSchedulePlan([step, other], [other, { ...step, name: "Renamed" }])).toBe(true)
  })

  it.each([
    ["one more", [step, other]],
    ["one less", []],
    ["another action", [{ ...step, action: "unbind" as const }]],
    ["a hold", [{ ...step, hold: true as const }]],
    ["a move to another Host", [{ ...step, remote: true }]],
  ])("tells %s", (_, now) => {
    expect(sameSchedulePlan([step], now)).toBe(false)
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
