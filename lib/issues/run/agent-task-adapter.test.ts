/**
 * @jest-environment jsdom
 */

import type { AgentTask, AgentTaskAttempt } from "@/types/agent/agent-task"
import type { Issue, IssueProject, IssueRun } from "@cognia/plugin-contract/types/issues/index"
import type { WorkspaceBundle } from "@/lib/task-workspace/types"
import {
  AGENT_TASK_RUN_ADAPTER_ID,
  agentTaskArtifacts,
  buildAgentTaskDescription,
  createAgentTaskRunAdapter,
  sessionHref,
  type AgentTaskRunAdapterDeps,
} from "./agent-task-adapter"
import { ensureAgentTaskSchedule, type AgentTaskRuntimeDeps } from "@/lib/agent-tasks/runtime"
import { IssueRunStopUnconfirmedError, type IssueRunTarget } from "./types"

const HUMAN = { kind: "human" } as const

function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: "iss-1",
    identifier: "MERC-1",
    number: 1,
    projectId: "w1",
    issueProjectId: "ip-1",
    title: "Fix the thing",
    description: "It is broken",
    status: "todo",
    statusCategory: "unstarted",
    priority: "high",
    assignee: { kind: "agent", id: "char-1", label: "Ada" },
    assigneeKind: "agent",
    assigneeId: "char-1",
    createdBy: HUMAN,
    labelIds: [],
    order: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function project(over: Partial<IssueProject> = {}): IssueProject {
  return {
    id: "ip-1",
    projectId: "w1",
    key: "MERC",
    name: "Mercury",
    description: "The Mercury project",
    status: "in_progress",
    priority: "none",
    resources: [],
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function target(over: Partial<IssueRunTarget> = {}): IssueRunTarget {
  return { issue: issue(), project: project(), ...over }
}

function task(over: Partial<AgentTask> = {}): AgentTask {
  return {
    id: "agent-task:abc",
    agentId: "char-1",
    title: "MERC-1: Fix the thing",
    description: "…",
    status: "pending",
    priority: "high",
    dependencies: [],
    tags: [],
    order: 0,
    approvalPolicy: "on-risk",
    latestAttemptNo: 0,
    comments: [],
    createdAt: 1,
    updatedAt: 1,
    revision: 1,
    ...over,
  }
}

function attempt(over: Partial<AgentTaskAttempt> = {}): AgentTaskAttempt {
  return {
    id: "att-1",
    taskId: "agent-task:abc",
    agentId: "char-1",
    attemptNo: 1,
    status: "completed",
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function run(over: Partial<IssueRun> = {}): IssueRun {
  return {
    id: "run-1",
    issueId: "iss-1",
    projectId: "w1",
    adapterId: AGENT_TASK_RUN_ADAPTER_ID,
    kind: "agent-task",
    targetId: "agent-task:abc",
    status: "running",
    by: HUMAN,
    startedAt: 1,
    updatedAt: 1,
    artifacts: [],
    ...over,
  }
}

function makeDeps(over: Partial<AgentTaskRunAdapterDeps> = {}) {
  const created: Parameters<AgentTaskRunAdapterDeps["createTask"]>[0][] = []
  const started: string[] = []
  const cancelled: string[] = []
  const deps: AgentTaskRunAdapterDeps = {
    resolveCharacter: async (id) => (id === "char-1" ? { id, name: "Ada" } : undefined),
    createTask: async (input) => {
      created.push(input)
      return task({ id: "agent-task:new", agentId: input.agentId, title: input.title })
    },
    startTaskNow: async (id) => {
      started.push(id)
      return { status: "running" }
    },
    cancelTask: async (id) => {
      cancelled.push(id)
    },
    hasStart: async () => true,
    getTask: async () => undefined,
    listAttempts: async () => [],
    getBundle: async () => null,
    now: () => 42,
    ...over,
  }
  return { deps, created, started, cancelled }
}

function bundle(over: Partial<WorkspaceBundle> = {}): WorkspaceBundle {
  return {
    bundleId: "b1",
    environmentKind: "managed",
    ownerType: "user",
    ownerRef: "execution:delegation:d1",
    state: "active",
    leases: [
      {
        bundleId: "b1",
        workspaceId: "ws-primary",
        logicalRootId: "primary",
        role: "primary",
        aliasPath: "/managed/b1/app",
      },
    ],
    lastUsedAt: 1,
    pinned: false,
    createdAt: 1,
    layoutVersion: 2,
    flatLayout: null,
    ...over,
  }
}

const CTX = { runId: "run-claim", by: HUMAN } as const

describe("helpers", () => {
  it("builds the task prompt from identifier, project context and description", () => {
    expect(buildAgentTaskDescription(target())).toBe(
      "Issue MERC-1: Fix the thing\n\nProject context: The Mercury project\n\nIt is broken"
    )
    expect(
      buildAgentTaskDescription(
        target({ issue: issue({ description: undefined }), project: undefined })
      )
    ).toBe("Issue MERC-1: Fix the thing")
  })

  it("builds artifacts from attempts with sessions", () => {
    expect(sessionHref("s 1")).toBe("/?session=s%201")
    expect(agentTaskArtifacts([attempt(), attempt({ attemptNo: 2, sessionId: "s2" })])).toEqual([
      { label: "Session (attempt 2)", href: "/?session=s2" },
    ])
  })
})

it("links a conversation that several attempts shared once, by the last of them", () => {
  expect(
    agentTaskArtifacts([
      attempt({ id: "a1", attemptNo: 1, sessionId: "s1" }),
      attempt({ id: "a2", attemptNo: 2, sessionId: "s1" }),
      attempt({ id: "a3", attemptNo: 3, sessionId: "s2" }),
    ])
  ).toMatchObject([{ label: "Session (attempt 2)" }, { label: "Session (attempt 3)" }])
})

describe("going on from an earlier run", () => {
  it("starts that run's task again instead of making another", async () => {
    const made = makeDeps()
    const adapter = createAgentTaskRunAdapter(made.deps)
    await expect(
      adapter.start(target(), {
        runId: "run-2",
        by: HUMAN,
        origin: "interactive",
        continues: run({ status: "succeeded" }),
      })
    ).resolves.toEqual({ targetId: "agent-task:abc", status: "running" })
    expect(made.started).toEqual(["agent-task:abc"])
    expect(made.created).toEqual([])
  })

  it("leaves the task ready to be started again when the start is refused", async () => {
    const made = makeDeps({
      startTaskNow: async () => {
        throw new Error("no worker")
      },
    })
    await expect(
      createAgentTaskRunAdapter(made.deps).start(target(), {
        runId: "run-2",
        by: HUMAN,
        origin: "interactive",
        continues: run(),
      })
    ).rejects.toThrow("no worker")
    expect(made.cancelled).toEqual([])
  })

  it("is only for the agent that did the work", async () => {
    const withTask = (agentId: string) =>
      createAgentTaskRunAdapter(makeDeps({ getTask: async () => task({ agentId }) }).deps)
    await expect(withTask("char-1").canContinue!(target(), run())).resolves.toBe(true)
    await expect(withTask("char-2").canContinue!(target(), run())).resolves.toBe(false)
  })
})

describe("canRun", () => {
  it("accepts an agent assignee that resolves to a Character", async () => {
    const adapter = createAgentTaskRunAdapter(makeDeps().deps)
    expect(await adapter.canRun(target())).toEqual({ ok: true })
  })

  it("refuses missing / wrong-kind / id-less / unresolvable assignees", async () => {
    const adapter = createAgentTaskRunAdapter(makeDeps().deps)
    expect(await adapter.canRun(target({ issue: issue({ assignee: undefined }) }))).toEqual({
      ok: false,
      reason: "assignee-kind-mismatch",
    })
    expect(
      await adapter.canRun(target({ issue: issue({ assignee: { kind: "team", id: "t" } }) }))
    ).toMatchObject({ ok: false, reason: "assignee-kind-mismatch" })
    expect(
      await adapter.canRun(target({ issue: issue({ assignee: { kind: "agent" } }) }))
    ).toMatchObject({ ok: false, reason: "assignee-kind-mismatch" })
    expect(
      await adapter.canRun(target({ issue: issue({ assignee: { kind: "agent", id: "ghost" } }) }))
    ).toEqual({ ok: false, reason: "assignee-not-found", detail: "ghost" })
  })
})

describe("start", () => {
  it("creates the AgentTask, starts it, and hands back the accepted dispatch", async () => {
    const { deps, created, started } = makeDeps()
    const adapter = createAgentTaskRunAdapter(deps)
    const dispatch = await adapter.start(target(), { ...CTX, origin: "interactive" })
    expect(created[0]).toMatchObject({
      agentId: "char-1",
      projectId: "w1",
      title: "MERC-1: Fix the thing",
      priority: "high",
      tags: ["issue", "issue:iss-1", "MERC-1"],
      now: 42,
    })
    expect(started).toEqual(["agent-task:new"])
    expect(dispatch).toEqual({ targetId: "agent-task:new", status: "running" })
  })

  it("reports queued when the Scheduler buffered the start", async () => {
    const { deps } = makeDeps({ startTaskNow: async () => ({ status: "queued" }) })
    expect(
      await createAgentTaskRunAdapter(deps).start(target(), { ...CTX, origin: "interactive" })
    ).toEqual({ targetId: "agent-task:new", status: "queued" })
  })

  it("does not wait for the task to finish", async () => {
    let finish: () => void = () => {}
    const { deps } = makeDeps({
      // Accepted immediately; the work itself would take as long as it takes.
      startTaskNow: async () => {
        void new Promise<void>((resolve) => {
          finish = resolve
        })
        return { status: "running" }
      },
    })
    await expect(
      createAgentTaskRunAdapter(deps).start(target(), { ...CTX, origin: "interactive" })
    ).resolves.toMatchObject({ status: "running" })
    finish()
  })

  it("appends a wakeup brief to the task", async () => {
    const { deps, created } = makeDeps()
    const wakeup = { taskId: "wk", chain: ["wk"], statusBefore: "todo" as const, periodic: true }
    await createAgentTaskRunAdapter(deps).start(target(), {
      ...CTX,
      origin: "wakeup",
      brief: "[WAKEUP wk] MERC-1",
      wakeup,
    })
    expect(created[0]!.description.endsWith("\n\n[WAKEUP wk] MERC-1")).toBe(true)
  })

  it("throws when the target is not runnable, and cancels the task the Scheduler refused", async () => {
    const { deps, cancelled } = makeDeps({
      startTaskNow: async () => {
        throw new Error("scheduler down")
      },
    })
    const adapter = createAgentTaskRunAdapter(deps)
    await expect(
      adapter.start(target({ issue: issue({ assignee: undefined }) }), { ...CTX, origin: "im" })
    ).rejects.toThrow(/refused: assignee-kind-mismatch/)
    await expect(adapter.start(target(), { ...CTX, origin: "im" })).rejects.toThrow(
      "scheduler down"
    )
    expect(cancelled).toEqual(["agent-task:new"])
  })

  it("names the task that may still run when the refused start cannot be cancelled", async () => {
    const { deps } = makeDeps({
      startTaskNow: async () => {
        throw new Error("scheduler down")
      },
      cancelTask: async () => {
        throw new Error("cancel failed")
      },
    })
    const error = await createAgentTaskRunAdapter(deps)
      .start(target(), { ...CTX, origin: "im" })
      .catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(IssueRunStopUnconfirmedError)
    expect(error).toMatchObject({
      dispatch: { targetId: "agent-task:new", status: "queued" },
      startError: new Error("scheduler down"),
      message: "scheduler down; stopping the engine failed: cancel failed",
    })
  })
})

describe("run tree (ADR-0264 §5)", () => {
  it("declares that it runs under a parent and in a workspace", () => {
    expect(createAgentTaskRunAdapter(makeDeps().deps).runTree).toEqual({
      parent: true,
      workspace: true,
    })
  })

  it("checks the workspace before the claim and accepts a parent alone", async () => {
    const getBundle = jest.fn(async (id: string) => (id === "b1" ? bundle() : null))
    const adapter = createAgentTaskRunAdapter(makeDeps({ getBundle }).deps)
    expect(await adapter.checkRunTree!(target(), { parentRunId: "p" })).toEqual({ ok: true })
    expect(getBundle).not.toHaveBeenCalled()
    expect(await adapter.checkRunTree!(target(), { workspace: { bundleId: "b1" } })).toEqual({
      ok: true,
    })
    expect(await adapter.checkRunTree!(target(), { workspace: { bundleId: "gone" } })).toEqual({
      ok: false,
      reason: "workspace-unavailable",
      detail: "gone",
    })
    const ended = createAgentTaskRunAdapter(
      makeDeps({ getBundle: async () => bundle({ state: "archived" }) }).deps
    )
    expect(await ended.checkRunTree!(target(), { workspace: { bundleId: "b1" } })).toMatchObject({
      ok: false,
      reason: "workspace-unavailable",
      detail: expect.stringMatching(/not active/),
    })
  })

  it("carries the parent run and the bundle's execution context on the task", async () => {
    const { deps, created } = makeDeps({
      getBundle: async (id) => (id === "b1" ? bundle() : null),
    })
    await createAgentTaskRunAdapter(deps).start(target(), {
      ...CTX,
      origin: "interactive",
      parentRunId: "execution:delegation:d1",
      workspace: { bundleId: "b1" },
    })
    expect(created[0]).toMatchObject({
      parentRunId: "execution:delegation:d1",
      executionContext: {
        projectId: "w1",
        execution: { bundleId: "b1" },
        taskWorkspace: { taskId: "task-workspace:bundle:b1", workspaceKey: "bundle:b1" },
      },
    })
  })

  it("keeps on the task which conversation asked for the run", async () => {
    const { deps, created } = makeDeps()
    const dispatchedBy = { sessionId: "chat-1", runId: "run-1" }
    await createAgentTaskRunAdapter(deps).start(target(), {
      ...CTX,
      origin: "agent",
      dispatchedBy,
    })
    expect(created[0]).toMatchObject({ dispatchedBy })
  })

  it("adds neither when the run is not in a tree", async () => {
    const { deps, created } = makeDeps()
    await createAgentTaskRunAdapter(deps).start(target(), { ...CTX, origin: "interactive" })
    expect(created[0]).not.toHaveProperty("parentRunId")
    expect(created[0]).not.toHaveProperty("executionContext")
    expect(created[0]).not.toHaveProperty("dispatchedBy")
  })

  it.each([
    ["a missing bundle", async () => null, /Workspace bundle b1 not found/],
    ["an ended bundle", async () => bundle({ state: "archived" }), /not active/],
  ])("refuses %s before a task exists", async (_label, getBundle, message) => {
    const { deps, created, started } = makeDeps({ getBundle })
    await expect(
      createAgentTaskRunAdapter(deps).start(target(), {
        ...CTX,
        origin: "interactive",
        workspace: { bundleId: "b1" },
      })
    ).rejects.toThrow(message)
    expect(created).toEqual([])
    expect(started).toEqual([])
  })

  it("reports the latest attempt's child run while running and when settled", async () => {
    const attempts = [
      attempt({ attemptNo: 1, status: "failed", executionRunId: "execution:job:a1" }),
      attempt({ id: "att-2", attemptNo: 2, status: "running", executionRunId: "execution:job:a2" }),
    ]
    const running = makeDeps({
      getTask: async () => task({ status: "in_progress", parentRunId: "root" }),
      listAttempts: async () => attempts,
    })
    const adapter = createAgentTaskRunAdapter(running.deps)
    expect(await adapter.poll(run({ executionRunId: "execution:job:a1" }))).toEqual({
      status: "running",
      executionRunId: "execution:job:a2",
    })
    // Nothing new: the row already names the current child run.
    expect(await adapter.poll(run({ executionRunId: "execution:job:a2" }))).toBeNull()
    expect(await adapter.poll(run({ status: "queued" }))).toEqual({
      status: "running",
      executionRunId: "execution:job:a2",
    })

    const settled = createAgentTaskRunAdapter(
      makeDeps({
        getTask: async () => task({ status: "completed", parentRunId: "root" }),
        listAttempts: async () => attempts,
      }).deps
    )
    expect(await settled.poll(run())).toMatchObject({
      status: "succeeded",
      executionRunId: "execution:job:a2",
    })
    const cancelled = createAgentTaskRunAdapter(
      makeDeps({
        getTask: async () => task({ status: "cancelled", parentRunId: "root" }),
        listAttempts: async () => attempts,
      }).deps
    )
    expect(await cancelled.poll(run())).toEqual({
      status: "cancelled",
      executionRunId: "execution:job:a2",
    })
  })

  it("reports the run of a task outside a tree while it works (ADR-0288 §1)", async () => {
    const adapter = createAgentTaskRunAdapter(
      makeDeps({
        getTask: async () => task({ status: "in_progress" }),
        listAttempts: async () => [attempt({ executionRunId: "execution:a1" })],
      }).deps
    )
    expect(await adapter.poll(run())).toEqual({
      status: "running",
      executionRunId: "execution:a1",
    })
    expect(await adapter.poll(run({ executionRunId: "execution:a1" }))).toBeNull()
  })
})

describe("poll", () => {
  it("does not let the issue wait for a start that left the queue without running", async () => {
    const pending = task({ status: "pending", scheduledTaskId: "s1" })
    const queued = run({ status: "queued" })
    const waiting = makeDeps({ getTask: async () => pending })
    expect(await createAgentTaskRunAdapter(waiting.deps).poll(queued)).toBeNull()
    expect(waiting.cancelled).toEqual([])

    const dropped = makeDeps({ getTask: async () => pending, hasStart: async () => false })
    expect(await createAgentTaskRunAdapter(dropped.deps).poll(queued)).toEqual({
      status: "failed",
      error: "The start was withdrawn or expired before a slot was free",
    })
    // The card must not start later with no run watching it.
    expect(dropped.cancelled).toEqual([pending.id])
    // A run that already started one waits for a person here, not for a slot.
    expect(await createAgentTaskRunAdapter(dropped.deps).poll(run())).toBeNull()
  })

  it("returns null while the task is not terminal", async () => {
    for (const status of ["pending", "blocked", "in_progress", "paused"] as const) {
      const { deps } = makeDeps({ getTask: async () => task({ status }) })
      expect(await createAgentTaskRunAdapter(deps).poll(run())).toBeNull()
    }
  })

  it("reports running once a queued run's task is in progress", async () => {
    const { deps } = makeDeps({ getTask: async () => task({ status: "in_progress" }) })
    expect(await createAgentTaskRunAdapter(deps).poll(run({ status: "queued" }))).toEqual({
      status: "running",
    })
    const pending = makeDeps({ getTask: async () => task({ status: "pending" }) })
    expect(await createAgentTaskRunAdapter(pending.deps).poll(run({ status: "queued" }))).toBeNull()
  })

  it("settles from the task's terminal status with attempts as evidence", async () => {
    const attempts = [attempt({ sessionId: "s1", result: "did the thing" })]
    const completed = createAgentTaskRunAdapter(
      makeDeps({
        getTask: async () => task({ status: "completed" }),
        listAttempts: async () => attempts,
      }).deps
    )
    expect(await completed.poll(run())).toEqual({
      status: "succeeded",
      summary: "did the thing",
      artifacts: [{ label: "Session (attempt 1)", href: "/?session=s1" }],
    })

    const stored = createAgentTaskRunAdapter(
      makeDeps({
        getTask: async () => task({ status: "review" }),
        listAttempts: async () => [
          attempt({ result: JSON.stringify({ sessionId: "s1", text: "did the thing" }) }),
        ],
      }).deps
    )
    // What the Agent said, not the envelope the Scheduler stores around it.
    expect(await stored.poll(run())).toMatchObject({ summary: "did the thing" })

    const review = createAgentTaskRunAdapter(
      makeDeps({ getTask: async () => task({ status: "review" }), listAttempts: async () => [] })
        .deps
    )
    expect(await review.poll(run())).toEqual({ status: "succeeded", artifacts: [] })

    const failed = createAgentTaskRunAdapter(
      makeDeps({
        getTask: async () => task({ status: "failed" }),
        listAttempts: async () => [attempt({ status: "failed", errorCode: "E1" })],
      }).deps
    )
    expect(await failed.poll(run())).toEqual({ status: "failed", error: "E1", artifacts: [] })

    const failedNoAttempt = createAgentTaskRunAdapter(
      makeDeps({ getTask: async () => task({ status: "failed" }) }).deps
    )
    expect(await failedNoAttempt.poll(run())).toMatchObject({ error: "agent task failed" })

    const cancelled = createAgentTaskRunAdapter(
      makeDeps({ getTask: async () => task({ status: "cancelled" }) }).deps
    )
    expect(await cancelled.poll(run())).toEqual({ status: "cancelled" })

    const gone = createAgentTaskRunAdapter(makeDeps().deps)
    expect(await gone.poll(run())).toEqual({
      status: "failed",
      error: "agent task no longer exists",
    })
  })
})

describe("cancel", () => {
  it("cancels the AgentTask", async () => {
    const { deps, cancelled } = makeDeps()
    await createAgentTaskRunAdapter(deps).cancel!(run())
    expect(cancelled).toEqual(["agent-task:abc"])
  })
})

describe("sessionIds", () => {
  it("names the sessions of live attempts only, newest attempt first", async () => {
    const attempt = (
      attemptNo: number,
      status: AgentTaskAttempt["status"],
      sessionId?: string
    ): AgentTaskAttempt => ({
      id: `a${attemptNo}`,
      taskId: "agent-task:abc",
      agentId: "char-1",
      attemptNo,
      status,
      ...(sessionId ? { sessionId } : {}),
      createdAt: 0,
      updatedAt: 0,
    })
    const adapter = createAgentTaskRunAdapter(
      makeDeps({
        listAttempts: async () => [
          attempt(1, "failed", "s1"),
          attempt(2, "running", "s2"),
          attempt(3, "queued", "s3"),
          attempt(4, "running"),
        ],
      }).deps
    )
    expect(await adapter.sessionIds!(run())).toEqual(["s3", "s2"])
  })

  it("preserves the issue Workspace ID across the Scheduler boundary on plain single-Agent dispatch (P1-06)", async () => {
    let createdTask: AgentTask | undefined
    const createScheduledTask = jest.fn(async (input: { id?: string; projectId?: string }) => ({
      id: input.id ?? "sched-1",
    }))
    const runtimeDeps: AgentTaskRuntimeDeps = {
      now: () => 42,
      getTask: async (id) => (createdTask?.id === id ? createdTask : undefined),
      bindSchedule: async (_taskId, scheduledTaskId) => {
        if (createdTask && !createdTask.scheduledTaskId) {
          createdTask = { ...createdTask, scheduledTaskId }
        }
        return createdTask?.scheduledTaskId ?? scheduledTaskId
      },
      moveTask: async () => createdTask,
      prepareNext: async () => ({ ok: false, reason: "not-found" }),
      requestPause: async () => undefined,
      stopExecution: async () => ({ cancelled: false, reason: "not-found" }),
      wait: async () => undefined,
      createTask: createScheduledTask,
      runTaskNow: async () => null,
      startTaskNow: async () => ({ executionId: "exec-1", status: "running" }),
      pauseTask: async () => true,
      pauseTaskIfIdle: async () => true,
      resumeTask: async () => true,
      deleteTask: async () => true,
      getExecution: async () => null,
      reconcile: async () => ({ interrupted: [], settled: [] }),
    }
    const { deps } = makeDeps({
      createTask: async (input) => {
        createdTask = task({
          id: "agent-task:issue-ws",
          agentId: input.agentId,
          projectId: input.projectId,
          title: input.title,
          description: input.description,
        })
        return createdTask
      },
      startTaskNow: async (taskId) => {
        await ensureAgentTaskSchedule(taskId, runtimeDeps)
        return { status: "running" }
      },
    })
    const adapter = createAgentTaskRunAdapter(deps)
    await adapter.start(target({ issue: issue({ projectId: "ws-owned-a" }) }), {
      runId: "run-ws",
      by: HUMAN,
      origin: "interactive",
    })
    expect(createScheduledTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "ws-owned-a",
        workspaceResolved: true,
      })
    )
  })
})
