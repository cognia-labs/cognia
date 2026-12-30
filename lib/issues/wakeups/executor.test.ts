/**
 * @jest-environment jsdom
 */

/**
 * The executor against a real tracker (Dexie fixture) and a stand-in run
 * engine. Scheduler writes are injected, so each case asserts exactly which
 * lifecycle call a fire made: pause and why, hold, consume, or none.
 */

jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: jest.fn(),
  registerTaskExecutor: jest.fn(),
  registerEventFireGate: jest.fn(),
  registerTaskExpiryHandler: jest.fn(),
}))

import type { IssueActor, IssueWakeupEvidence } from "@cognia/plugin-contract/types/issues/index"
import { syncActorFor } from "@cognia/plugin-contract/types/issues/index"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import { activateAccountDatabase, clearAccountDatabaseSelection } from "@/lib/db/schema"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { createIssueProject, updateIssueProject } from "@/lib/db/issue-projects"
import {
  createIssue,
  getIssue,
  linkIssueExternal,
  moveIssue,
  recordIssuePullRequestState,
} from "@/lib/db/issues"
import { judgeIssueRunResult } from "@/lib/issues/verdict"
import { claimIssueRun, getIssueRun, listIssueRuns } from "@/lib/db/issue-runs"
import { listIssueEvents } from "@/lib/db/issue-events"
import {
  cancelIssueRun,
  listIssueRunOptions,
  registerIssueRunAdapter,
  resetIssueRunRegistry,
  settleIssueRunAndIssue,
  startIssueRun,
} from "@/lib/issues/run/registry"
import type { IssueRunAdapter, IssueRunStartContext } from "@/lib/issues/run/types"
import {
  getTaskScheduler,
  registerEventFireGate,
  registerTaskExecutor,
  registerTaskExpiryHandler,
} from "@/lib/scheduler/task-scheduler"
import {
  WAKEUP_TIMEOUT_FLAG,
  createIssueWakeupExecutor,
  registerIssueWakeupExecutor,
  releaseAllHeldIssueWakeups,
  releaseHeldIssueWakeupsForIssue,
  releaseHeldIssueWakeupsForProject,
  resetIssueWakeupExecutorRegistration,
  wakeOnTimeout,
  type IssueWakeupExecutorDeps,
} from "./executor"
import { WAKEUP_BARRIER_KEY, WAKEUP_HELD_FLAG, WAKEUP_RELEASE_FLAG } from "./gate"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(resetIssueRunRegistry)

const HUMAN: IssueActor = { kind: "human" }
const AGENT: IssueActor = { kind: "agent", id: "char-1", label: "Ada" }
let containerId: string

beforeEach(async () => {
  containerId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
})

function makeIssue(over: Partial<Parameters<typeof createIssue>[0]> = {}) {
  return createIssue({
    projectId: "w1",
    issueProjectId: containerId,
    title: "x",
    createdBy: HUMAN,
    status: "todo",
    ...over,
  })
}

const starts: IssueRunStartContext[] = []

function engine(over: Partial<IssueRunAdapter> = {}): IssueRunAdapter {
  return {
    id: "fake",
    kind: "agent-task",
    canRun: async () => ({ ok: true }),
    start: async (_target, context) => {
      starts.push(context)
      return { targetId: "task-1", status: "running" }
    },
    poll: async () => null,
    ...over,
  }
}

function wakeupTask(
  issueId: string,
  over: Partial<ScheduledTask> = {},
  payload: Record<string, unknown> = {}
): ScheduledTask {
  return {
    id: "wk1",
    name: "wakeup",
    type: "issue-wakeup",
    trigger: { type: "event", eventType: "issue:activity", eventSource: `issue:${issueId}` },
    payload: { issueId, instruction: "Answer it.", author: AGENT, ...payload },
    config: {
      timeout: 60_000,
      maxRetries: 0,
      retryDelay: 0,
      runMissedOnStartup: false,
      maxRuns: 20,
    },
    notification: { onStart: false, onComplete: false, onError: true },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  }
}

/** The task as the scheduler hands it to the executor after an event fire. */
function fired(
  task: ScheduledTask,
  data: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): ScheduledTask {
  return {
    ...task,
    payload: {
      ...task.payload,
      event: { type: "issue:activity", source: task.trigger.eventSource, data },
      ...extra,
    },
  }
}

const EXECUTION = { id: "exec-1" } as TaskExecution
const SIGNAL = new AbortController().signal

function harness(task: ScheduledTask, over: Partial<IssueWakeupExecutorDeps> = {}) {
  const calls = {
    pause: [] as string[],
    deleted: [] as string[],
    consumed: [] as string[],
    deferred: [] as IssueWakeupEvidence[][],
  }
  // The rule's stored row: what a fire takes off it, the next read no longer sees.
  let row = task
  const deps: Partial<IssueWakeupExecutorDeps> = {
    now: () => 10 * 3_600_000,
    loadTask: async () => row,
    priorEventFires: async () => [],
    deleteTask: async (id) => void calls.deleted.push(id),
    pause: async (_id, reason) => void calls.pause.push(reason),
    consume: async (id) => void calls.consumed.push(id),
    updateInputs: async (_id, change, notes = () => ({})) => {
      const { deferred, ...others } = row.payload as { deferred?: IssueWakeupEvidence[] }
      const next = change(deferred ?? [], row.payload as Parameters<typeof change>[1])
      const rest = { ...others, ...notes() }
      row = { ...row, payload: next.length > 0 ? { ...rest, deferred: next } : rest }
      calls.deferred.push(next)
    },
    steer: async () => false,
    startRun: startIssueRun,
    listRunOptions: listIssueRunOptions,
    ...over,
  }
  return {
    execute: createIssueWakeupExecutor(deps),
    calls,
    row: () => row,
    held: () => (row.payload as { deferred?: IssueWakeupEvidence[] }).deferred ?? [],
    setRow: (change: (now: ScheduledTask) => ScheduledTask) => {
      row = change(row)
    },
  }
}

const comment = (issueId: string, over: Record<string, unknown> = {}) => ({
  issueId,
  subjectId: issueId,
  kind: "commented",
  ts: 1,
  actor: HUMAN,
  chain: [],
  summary: "comment: why?",
  ...over,
})

beforeEach(() => {
  starts.length = 0
})

describe("stopping the rule", () => {
  it("deletes a rule whose issue is gone", async () => {
    const task = wakeupTask("missing")
    const { execute, calls } = harness(task)
    const result = await execute(fired(task, comment("missing")), EXECUTION, SIGNAL)
    expect(calls.deleted).toEqual(["wk1"])
    expect(result).toMatchObject({ success: false, terminalReason: "wakeup-paused-issue-closed" })
  })

  it("pauses as issue-closed when the issue finished", async () => {
    const issue = await makeIssue({ status: "done" })
    const task = wakeupTask(issue.id)
    const { execute, calls } = harness(task)
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(calls.pause).toEqual(["issue-closed"])
    expect(result.terminalReason).toBe("wakeup-paused-issue-closed")
  })

  it("lets the merge that woke it finish an accepted issue instead of running again", async () => {
    const issue = await makeIssue({ status: "in_progress", assignee: AGENT })
    registerIssueRunAdapter(engine())
    await linkIssueExternal(issue.id, { provider: "github-pr", externalId: "o/r#1" }, HUMAN)
    const run = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "task-0",
      by: HUMAN,
    })
    await settleIssueRunAndIssue(run.id, { status: "succeeded" })
    await judgeIssueRunResult({ runId: run.id, outcome: "accepted", by: HUMAN })
    expect((await getIssue(issue.id))?.status).toBe("in_review")
    await recordIssuePullRequestState(issue.id, "o/r#1", "merged", syncActorFor("github"))

    const task = wakeupTask(issue.id)
    const { execute, calls } = harness(task)
    const result = await execute(
      fired(task, comment(issue.id, { kind: "pull_request_changed" })),
      EXECUTION,
      SIGNAL
    )
    expect((await getIssue(issue.id))?.status).toBe("done")
    expect(calls.pause).toEqual(["issue-closed"])
    expect(result.terminalReason).toBe("wakeup-paused-issue-closed")
    expect(starts).toEqual([])
  })

  it("pauses as loop when the chain already visited this rule twice", async () => {
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id)
    const { execute, calls } = harness(task)
    const result = await execute(
      fired(task, comment(issue.id, { chain: ["wk1", "wk2", "wk1"], actor: AGENT })),
      EXECUTION,
      SIGNAL
    )
    expect(calls.pause).toEqual(["loop"])
    expect(result.terminalReason).toBe("wakeup-paused-loop")
    expect(await listIssueRuns({ issueId: issue.id })).toHaveLength(0)
  })

  it("exempts the platform rule from loop detection", async () => {
    const issue = await makeIssue()
    const task = wakeupTask(issue.id, {}, { system: "children-done" })
    const { execute, calls } = harness(task)
    await execute(fired(task, comment(issue.id, { chain: ["wk1", "wk1"] })), EXECUTION, SIGNAL)
    expect(calls.pause).toEqual([])
  })

  it("pauses an event rule over its hourly cap, but not a release of held inputs", async () => {
    const issue = await makeIssue()
    const task = wakeupTask(issue.id)
    const busy = Array.from({ length: 12 }, () => new Date(10 * 3_600_000 - 1000))
    const { execute, calls } = harness(task, { priorEventFires: async () => busy })
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(calls.pause).toEqual(["rate"])
    expect(result.terminalReason).toBe("wakeup-paused-rate")

    const released = harness(task, { priorEventFires: async () => busy })
    await released.execute(
      fired(task, comment(issue.id), { [WAKEUP_RELEASE_FLAG]: true }),
      EXECUTION,
      SIGNAL
    )
    expect(released.calls.pause).toEqual([])
  })
})

describe("T005 wakeup handoff", () => {
  it.each(["missing", "finished"] as const)(
    "does not clean up a %s issue in another account",
    async (state) => {
      const id = state === "missing" ? "gone" : (await makeIssue({ status: "done" })).id
      const task = wakeupTask(id)
      const { execute, calls } = harness(task, {
        loadTask: async () => {
          activateAccountDatabase("wakeup-cleanup")
          clearAccountDatabaseSelection()
          return task
        },
      })
      await execute(fired(task, comment(id)), EXECUTION, SIGNAL)
      expect(calls.deleted).toEqual([])
      expect(calls.pause).toEqual([])
    }
  )

  it.each(["replacement", "abort", "account"] as const)(
    "does not write a delivery to a withdrawn rule after steering (%s)",
    async (change) => {
      const issue = await makeIssue({ assignee: AGENT })
      const task = wakeupTask(issue.id, { definitionRevision: "original" }, { once: true })
      await claimIssueRun({
        issueId: issue.id,
        projectId: issue.projectId,
        adapterId: "fake",
        kind: "agent-task",
        by: HUMAN,
      })
      const controller = new AbortController()
      const h = harness(task, {
        steer: async () => {
          if (change === "replacement") h.setRow((row) => ({ ...row, definitionRevision: "other" }))
          if (change === "abort") controller.abort("user-cancelled")
          if (change === "account") {
            activateAccountDatabase("wakeup-hand-off")
            clearAccountDatabaseSelection()
          }
          return true
        },
      })
      await h.execute(fired(task, comment(issue.id)), EXECUTION, controller.signal)
      expect(h.calls.deferred).toEqual([])
      expect(h.calls.consumed).toEqual([])
      expect(
        (await listIssueEvents({ issueId: issue.id })).filter((row) => row.kind === "wakeup_fired")
      ).toEqual([])
    }
  )

  it("does not dispatch a replacement selected during scheduled adapter lookup", async () => {
    const issue = await makeIssue({ assignee: AGENT })
    registerIssueRunAdapter(engine())
    const task = wakeupTask(issue.id, {
      trigger: { type: "interval", intervalMs: 3600000 },
      definitionRevision: "first",
    })
    const h = harness(task, {
      listRunOptions: async (...args) => {
        h.setRow((row) => ({ ...row, definitionRevision: "second" }))
        return listIssueRunOptions(...args)
      },
    })
    await h.execute(task, { ...EXECUTION, triggerSource: "schedule" }, SIGNAL)
    expect(starts).toEqual([])
    expect(await listIssueRuns({ issueId: issue.id })).toEqual([])
  })

  it("does not claim a run if an adapter checks a withdrawn rule", async () => {
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, { definitionRevision: "first" }, { adapterId: "fake" })
    const h = harness(task)
    registerIssueRunAdapter(
      engine({
        canRun: async () => {
          h.setRow((row) => ({ ...row, definitionRevision: "next" }))
          return { ok: true }
        },
      })
    )
    await h.execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(starts).toEqual([])
    expect(await listIssueRuns({ issueId: issue.id })).toEqual([])
    expect(h.calls.deferred).toEqual([])
  })

  it.each(["replace", "abort"] as const)(
    "T005 stops a withdrawn engine handoff before advancing the issue (%s)",
    async (change) => {
      const issue = await makeIssue({ assignee: AGENT })
      const task = wakeupTask(
        issue.id,
        { definitionRevision: "initial" },
        { once: true, adapterId: "fake" }
      )
      const controller = new AbortController()
      const h = harness(task)
      const cancel = jest.fn(async () => undefined)
      registerIssueRunAdapter(
        engine({
          start: async () => {
            if (change === "abort") controller.abort("user-cancelled")
            else h.setRow((row) => ({ ...row, definitionRevision: "next" }))
            return { targetId: "withdrawn-engine-task", status: "running" }
          },
          cancel,
        })
      )
      await h.execute(fired(task, comment(issue.id)), EXECUTION, controller.signal)
      expect(cancel).toHaveBeenCalledWith(
        expect.objectContaining({ targetId: "withdrawn-engine-task" })
      )
      expect((await getIssue(issue.id))?.status).toBe("todo")
      expect(await listIssueRuns({ issueId: issue.id, activeOnly: true })).toEqual([])
      expect(h.calls.consumed).toEqual([])
      expect(h.calls.deferred).toEqual([])
      expect(
        (await listIssueEvents({ issueId: issue.id })).filter((row) => row.kind === "wakeup_fired")
      ).toEqual([])
    }
  )

  it("still allows the explicit manual fire of a paused rule", async () => {
    const issue = await makeIssue()
    const task = wakeupTask(issue.id, { status: "paused" })
    const h = harness(task)
    const result = await h.execute(task, { ...EXECUTION, triggerSource: "run-now" }, SIGNAL)
    expect(result).toMatchObject({ success: true, output: { outcome: "trail" } })
  })
})

describe("delivering", () => {
  it("records a trail-only delivery when nobody is assigned", async () => {
    const issue = await makeIssue()
    const task = wakeupTask(issue.id)
    const { execute } = harness(task)
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(result).toMatchObject({ success: true, output: { outcome: "trail", inputs: 1 } })
    const events = await listIssueEvents({ issueId: issue.id })
    expect(events.at(-1)?.payload).toMatchObject({
      kind: "wakeup_fired",
      delivery: "trail",
      taskId: "wk1",
    })
  })

  it("notifies a person assignee through the trail", async () => {
    const issue = await makeIssue({ assignee: HUMAN })
    const task = wakeupTask(issue.id)
    const { execute } = harness(task)
    await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    const events = await listIssueEvents({ issueId: issue.id })
    expect(events.at(-1)?.payload).toMatchObject({ kind: "wakeup_fired", delivery: "notified" })
  })

  it("starts a run for an agent assignee, carrying the brief and the lineage onward", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id)
    const { execute } = harness(task)
    const result = await execute(
      fired(task, comment(issue.id, { chain: ["wk0"] })),
      EXECUTION,
      SIGNAL
    )
    expect(result).toMatchObject({ success: true, output: { outcome: "run", adapterId: "fake" } })
    expect(starts[0]?.origin).toBe("wakeup")
    expect(starts[0]?.brief).toContain("[WAKEUP wk1]")
    expect(starts[0]?.brief).toContain("comment: why?")
    expect(starts[0]?.wakeup).toEqual({
      taskId: "wk1",
      chain: ["wk0", "wk1"],
      statusBefore: "todo",
      periodic: false,
    })
    expect((await getIssue(issue.id))?.status).toBe("in_progress")
    const run = (await listIssueRuns({ issueId: issue.id }))[0]!
    expect(run.wakeup?.taskId).toBe("wk1")
  })

  it("consumes a one-shot rule and clears what it held once delivered", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const held: IssueWakeupEvidence = {
      kind: "commented",
      subjectId: issue.id,
      ts: 0,
      summary: "earlier",
      chain: [],
    }
    const task = wakeupTask(issue.id, {}, { once: true, deferred: [held] })
    const { execute, calls } = harness(task)
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(result.output).toMatchObject({ inputs: 2 })
    expect(calls.consumed).toEqual(["wk1"])
    expect(calls.deferred).toEqual([[]])
    expect(starts[0]?.brief).toContain("earlier")
  })

  it("steers the input into an active run and records the join", async () => {
    const issue = await makeIssue({ assignee: AGENT })
    const active = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
    })
    const task = wakeupTask(issue.id)
    const steered: string[] = []
    const origins: unknown[] = []
    const { execute } = harness(task, {
      steer: async (_run, text, deps) => {
        steered.push(text)
        origins.push(deps?.origin)
        return true
      },
    })
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(result.output).toMatchObject({ outcome: "joined", runId: active.id })
    expect(steered[0]).toContain("joined this run")
    // A wakeup joins the running turn as a derived input (ADR-0252 §5).
    expect(origins).toEqual(["derived"])
    const events = await listIssueEvents({ issueId: issue.id })
    expect(events.at(-1)?.payload).toMatchObject({
      kind: "wakeup_fired",
      delivery: "joined",
      runId: active.id,
    })
  })

  it("holds the input when the active run cannot take it", async () => {
    const issue = await makeIssue({ assignee: AGENT })
    await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
    })
    const task = wakeupTask(issue.id, {}, { once: true })
    const { execute, calls } = harness(task)
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(result).toMatchObject({ success: true, terminalReason: "wakeup-deferred" })
    expect(calls.deferred[0]).toHaveLength(1)
    // Nothing was delivered, so a one-shot rule is not spent.
    expect(calls.consumed).toEqual([])
  })

  it("delivers only the held inputs on a release fire", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const held: IssueWakeupEvidence = {
      kind: "commented",
      subjectId: issue.id,
      ts: 0,
      summary: "held one",
      chain: [],
    }
    const task = wakeupTask(issue.id, {}, { deferred: [held] })
    const { execute } = harness(task)
    const settle = {
      issueId: issue.id,
      subjectId: issue.id,
      kind: "run_succeeded",
      ts: 5,
      chain: [],
      summary: "run succeeded",
    }
    const result = await execute(
      fired(task, settle, { [WAKEUP_RELEASE_FLAG]: true }),
      EXECUTION,
      SIGNAL
    )
    expect(result.output).toMatchObject({ inputs: 1 })
    expect(starts[0]?.brief).toContain("held one")
    expect(starts[0]?.brief).not.toContain("run succeeded")
  })

  it("never restarts work a person stopped: holds the input until a person runs it again", async () => {
    const cancel = jest.fn(async () => undefined)
    registerIssueRunAdapter(engine({ cancel }))
    const issue = await makeIssue({ assignee: AGENT })
    // A person ran it and then cancelled the run; the cancel handed it back to Todo.
    const first = await startIssueRun({
      issueId: issue.id,
      adapterId: "fake",
      by: HUMAN,
      origin: "interactive",
    })
    await cancelIssueRun(first.id)
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({ id: first.id, targetId: "task-1" })
    )
    expect((await getIssue(issue.id))!.status).toBe("todo")
    starts.length = 0

    const task = wakeupTask(issue.id)
    const { execute, calls } = harness(task)
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(result).toMatchObject({
      success: true,
      terminalReason: "wakeup-deferred",
      output: { outcome: "deferred", why: "stopped" },
    })
    expect(calls.deferred[0]).toHaveLength(1)
    expect(starts).toEqual([])
    expect(await listIssueRuns({ issueId: issue.id, activeOnly: true })).toEqual([])

    // A release of held inputs is an event too: it does not resume the work.
    const release = harness(task)
    await release.execute(
      fired(task, comment(issue.id), { [WAKEUP_RELEASE_FLAG]: true }),
      EXECUTION,
      SIGNAL
    )
    expect(starts).toEqual([])

    // A person running it again lifts the stop for later inputs.
    const resumed = await startIssueRun({
      issueId: issue.id,
      adapterId: "fake",
      by: HUMAN,
      origin: "interactive",
    })
    await settleIssueRunAndIssue(resumed.id, { status: "succeeded" })
    starts.length = 0
    const after = harness(task)
    const next = await after.execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(next.output).toMatchObject({ outcome: "run" })
    expect(starts).toHaveLength(1)
  })

  it("reports a refusal the engines gave, without retrying", async () => {
    registerIssueRunAdapter(engine({ canRun: async () => ({ ok: false, reason: "team-busy" }) }))
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id)
    const { execute } = harness(task)
    const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(result).toMatchObject({ success: false, terminalReason: "wakeup-refused" })
    expect(result.error).toContain("fake: team-busy")
  })

  it("holds the input while the issue waits in triage, whichever engine the rule names", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT, triage: "pending" })
    for (const payload of [{}, { adapterId: "fake" }]) {
      const task = wakeupTask(issue.id, {}, payload)
      const { execute, calls } = harness(task)
      const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
      expect(result).toMatchObject({
        success: true,
        terminalReason: "wakeup-deferred",
        output: { outcome: "deferred", why: "issue-in-triage" },
      })
      expect(calls.deferred[0]).toHaveLength(1)
    }
    expect(starts).toHaveLength(0)
  })

  it.each([
    ["paused", "project-paused"],
    ["completed", "project-closed"],
    ["canceled", "project-closed"],
  ] as const)(
    "holds the input while the project is %s, whichever engine the rule names",
    async (status, why) => {
      registerIssueRunAdapter(engine())
      const issue = await makeIssue({ assignee: AGENT })
      await updateIssueProject(containerId, { status })
      for (const payload of [{}, { adapterId: "fake" }]) {
        const task = wakeupTask(issue.id, {}, payload)
        const { execute, calls } = harness(task)
        const result = await execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
        expect(result).toMatchObject({
          success: true,
          terminalReason: "wakeup-deferred",
          output: { outcome: "deferred", why },
        })
        expect(calls.deferred[0]).toHaveLength(1)
      }
      expect(starts).toHaveLength(0)
    }
  )

  it("holds the wakeup and resumes cleanly when the project pauses mid-dispatch", async () => {
    let pauseOnce = true
    const cancels: string[] = []
    registerIssueRunAdapter({
      ...engine(),
      start: async (_target, context) => {
        starts.push(context)
        if (pauseOnce) {
          pauseOnce = false
          await updateIssueProject(containerId, { status: "paused" })
        }
        return { targetId: `t-${starts.length}`, status: "running" }
      },
      cancel: async (run) => {
        cancels.push(run.targetId)
      },
    })
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { adapterId: "fake" })
    const first = harness(task)
    const deferred = await first.execute(fired(task, comment(issue.id)), EXECUTION, SIGNAL)
    expect(deferred).toMatchObject({
      success: true,
      terminalReason: "wakeup-deferred",
      output: { outcome: "deferred", why: "project-paused" },
    })
    expect(cancels).toEqual(["t-1"])

    // Reopening the project must NOT treat the pause-aborted claim as stoppedByPerson.
    await updateIssueProject(containerId, { status: "in_progress" })
    const second = harness(
      wakeupTask(issue.id, {}, { adapterId: "fake", deferred: first.calls.deferred[0] })
    )
    const resumed = await second.execute(
      { ...task, payload: { ...task.payload, [WAKEUP_RELEASE_FLAG]: true } },
      EXECUTION,
      SIGNAL
    )
    expect(resumed).toMatchObject({ success: true, output: { outcome: "run" } })
    expect(starts).toHaveLength(2)
  })

  it("carries the sub-issue barrier a gate reached into the brief", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { system: "children-done" })
    const { execute } = harness(task)
    await execute(
      fired(task, comment(issue.id), { [WAKEUP_BARRIER_KEY]: { kind: "stage", stage: 2 } }),
      EXECUTION,
      SIGNAL
    )
    expect(starts[0]!.brief).toContain("Sub-issue stage 2 and every earlier stage are finished.")
  })

  it("asks the platform rule's run for the parent's override, else the project default", async () => {
    registerIssueRunAdapter(engine())
    const { updateIssueProject } = await import("@/lib/db/issue-projects")
    await updateIssueProject(containerId, { childrenDoneInstruction: "Project default." })
    const issue = await makeIssue({ assignee: AGENT })
    const platform = wakeupTask(issue.id, {}, { system: "children-done" })
    const first = harness(platform)
    await first.execute(fired(platform, comment(issue.id)), EXECUTION, SIGNAL)
    expect(starts[0]!.brief).toContain("Project default.")
    const trail = await listIssueEvents({ issueId: issue.id })
    expect(trail.find((e) => e.kind === "wakeup_fired")?.payload).toMatchObject({
      instruction: "Project default.",
    })

    const other = await makeIssue({ assignee: AGENT })
    const overridden = wakeupTask(
      other.id,
      {},
      { system: "children-done", instructionOverride: "This parent's own words." }
    )
    const second = harness(overridden)
    await second.execute(fired(overridden, comment(other.id)), EXECUTION, SIGNAL)
    expect(starts[1]!.brief).toContain("This parent's own words.")
    expect(starts[1]!.brief).not.toContain("Project default.")
  })

  it("marks a periodic rule's run as periodic", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, { trigger: { type: "interval", intervalMs: 3_600_000 } })
    const { execute } = harness(task)
    await execute(task, EXECUTION, SIGNAL)
    expect(starts[0]?.wakeup?.periodic).toBe(true)
    expect(starts[0]?.brief).toContain("issue_wakeup_checkin")
    const run = (await listIssueRuns({ issueId: issue.id }))[0]!
    expect((await getIssueRun(run.id))?.wakeup?.periodic).toBe(true)
  })

  it("refuses a task whose payload is not a wakeup", async () => {
    const task = { ...wakeupTask("i"), payload: { nope: true } }
    const { execute } = harness(task)
    await expect(execute(task, EXECUTION, SIGNAL)).resolves.toMatchObject({
      success: false,
      terminalReason: "wakeup-refused",
    })
  })
})

describe("delivering exactly once", () => {
  const input = (issueId: string, eventId: string): IssueWakeupEvidence => ({
    kind: "commented",
    subjectId: issueId,
    eventId,
    ts: 1,
    actor: HUMAN,
    summary: `comment ${eventId}`,
    chain: [],
  })
  const own = (issueId: string, eventId: string) =>
    comment(issueId, { eventId, summary: `comment ${eventId}` })
  const HELD = { [WAKEUP_HELD_FLAG]: true }
  const RELEASE = { [WAKEUP_RELEASE_FLAG]: true }

  it("takes only what it delivered off the rule: an input that arrived meanwhile stays (D10)", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { deferred: [input(issue.id, "x")] })
    const h = harness(task, {
      startRun: async (request) => {
        h.setRow((now) => ({
          ...now,
          payload: { ...now.payload, deferred: [...h.held(), input(issue.id, "y")] },
        }))
        return startIssueRun(request)
      },
    })
    const result = await h.execute(fired(task, own(issue.id, "x"), HELD), EXECUTION, SIGNAL)
    expect(result.output).toMatchObject({ outcome: "run", inputs: 1 })
    expect(starts[0]!.brief).not.toContain("comment y")
    expect(h.held().map((held) => held.eventId)).toEqual(["y"])
  })

  it("does nothing for an input another fire already carried", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { once: true })
    const { execute, calls } = harness(task)
    const late = await execute(fired(task, own(issue.id, "x"), HELD), EXECUTION, SIGNAL)
    expect(late.output).toEqual({ outcome: "skipped", why: "already-delivered" })
    const empty = await execute(fired(task, own(issue.id, "x"), RELEASE), EXECUTION, SIGNAL)
    expect(empty.output).toEqual({ outcome: "skipped", why: "nothing-held" })
    expect(starts).toEqual([])
    expect(calls.consumed).toEqual([])
  })

  it("drops an input the trail says was delivered before a crash (D12)", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { deferred: [input(issue.id, "x")] })
    await harness(task).execute(fired(task, own(issue.id, "x"), HELD), EXECUTION, SIGNAL)
    const trail = await listIssueEvents({ issueId: issue.id })
    expect(trail.find((e) => e.kind === "wakeup_fired")?.payload).toMatchObject({
      eventIds: ["x"],
    })
    starts.length = 0
    // The process died before the input was taken off the rule.
    const replay = harness(task)
    const again = await replay.execute(
      { ...task, payload: { ...task.payload, ...RELEASE } },
      EXECUTION,
      SIGNAL
    )
    expect(again.output).toEqual({ outcome: "skipped", why: "nothing-held" })
    expect(starts).toEqual([])
    expect(replay.held()).toEqual([])
  })

  it("starts nothing and spends nothing once the fire was aborted (D14)", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { once: true, deferred: [input(issue.id, "x")] })
    const controller = new AbortController()
    const h = harness(task, {
      listRunOptions: async (...args) => {
        controller.abort("user-cancelled")
        return listIssueRunOptions(...args)
      },
    })
    const result = await h.execute(
      fired(task, own(issue.id, "x"), HELD),
      EXECUTION,
      controller.signal
    )
    expect(result.success).toBe(false)
    expect(starts).toEqual([])
    expect(h.calls.consumed).toEqual([])
    expect(h.held().map((held) => held.eventId)).toEqual(["x"])
  })

  it("starts nothing when the rule was paused, or removed, while the fire waited (D14)", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { deferred: [input(issue.id, "x")] })
    const h = harness(task, {
      listRunOptions: async (...args) => {
        h.setRow((now) => ({ ...now, status: "paused" }))
        return listIssueRunOptions(...args)
      },
    })
    const paused = await h.execute(fired(task, own(issue.id, "x"), HELD), EXECUTION, SIGNAL)
    expect(paused.output).toEqual({ outcome: "skipped", why: "wakeup-inactive" })
    const queued = await h.execute(fired(task, own(issue.id, "x"), HELD), EXECUTION, SIGNAL)
    expect(queued.output).toEqual({ outcome: "skipped", why: "wakeup-inactive" })
    const gone = harness(task, { loadTask: async () => null })
    const removed = await gone.execute(fired(task, own(issue.id, "x"), HELD), EXECUTION, SIGNAL)
    expect(removed.output).toEqual({ outcome: "skipped", why: "wakeup-deleted" })
    expect(starts).toEqual([])
  })

  it("does not hand off a stage that was reopened while the input waited (R01)", async () => {
    registerIssueRunAdapter(engine())
    const parent = await makeIssue({ assignee: AGENT })
    const child = await makeIssue({ parentId: parent.id, status: "done" })
    const task = wakeupTask(
      parent.id,
      {},
      {
        system: "children-done",
        condition: { kind: "children-done" },
        deferred: [{ ...input(child.id, "x"), kind: "child_status_changed" }],
      }
    )
    await moveIssue({ id: child.id, to: "in_progress", by: HUMAN })
    const h = harness(task)
    const release = { ...task, payload: { ...task.payload, ...RELEASE } }
    const result = await h.execute(release, EXECUTION, SIGNAL)
    expect(result.output).toEqual({ outcome: "skipped", why: "condition-unmet" })
    expect(starts).toEqual([])
    expect(h.held()).toEqual([])

    // Finished again: the release says which hand-off it is.
    await moveIssue({ id: child.id, to: "done", by: HUMAN })
    const again = harness(task)
    await again.execute(release, EXECUTION, SIGNAL)
    expect(starts[0]!.brief).toContain("All sub-issues are finished.")
  })

  it("keeps a hand-off held while the parent went back to backlog (R01)", async () => {
    registerIssueRunAdapter(engine())
    const parent = await makeIssue({ assignee: AGENT, status: "backlog" })
    const child = await makeIssue({ parentId: parent.id, status: "done" })
    const deferred = [{ ...input(child.id, "x"), kind: "child_status_changed" as const }]
    const task = wakeupTask(
      parent.id,
      {},
      { system: "children-done", condition: { kind: "children-done" }, deferred }
    )
    const h = harness(task)
    const result = await h.execute(
      { ...task, payload: { ...task.payload, ...RELEASE } },
      EXECUTION,
      SIGNAL
    )
    expect(result.output).toMatchObject({ outcome: "deferred", why: "parent-in-backlog" })
    expect(h.held()).toHaveLength(1)
    expect(starts).toEqual([])
  })

  it("runs under the author's name but leaves the trail to the rule (R02)", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { author: HUMAN })
    await harness(task).execute(fired(task, own(issue.id, "x")), EXECUTION, SIGNAL)
    expect((await listIssueRuns({ issueId: issue.id }))[0]!.by).toEqual(HUMAN)
    const mine = (await listIssueEvents({ issueId: issue.id })).filter(
      (e) => e.kind === "run_started" || e.kind === "status_changed"
    )
    expect(mine).toHaveLength(2)
    for (const entry of mine) {
      expect(entry.payload).toMatchObject({ by: { kind: "agent", id: "wk1" } })
    }
  })

  it("does not keep an input whose dispatch failed: its failure would release it again", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = wakeupTask(issue.id, {}, { deferred: [input(issue.id, "x")] })
    const h = harness(task, {
      startRun: async () => {
        throw new Error("engine down")
      },
    })
    await expect(
      h.execute(fired(task, own(issue.id, "x"), HELD), EXECUTION, SIGNAL)
    ).rejects.toThrow("engine down")
    expect(h.held()).toEqual([])
  })
})

describe("a timer that comes due while the issue cannot take it", () => {
  const DUE = new Date(9 * 3_600_000)
  const timer = (issueId: string) =>
    wakeupTask(
      issueId,
      { trigger: { type: "once", runAt: DUE } },
      { once: true, adapterId: "fake" }
    )

  it("waits out a paused project and goes out once, saying when it was due", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    await updateIssueProject(containerId, { status: "paused" })
    const rule = harness(timer(issue.id))
    await expect(rule.execute(timer(issue.id), EXECUTION, SIGNAL)).resolves.toMatchObject({
      success: true,
      terminalReason: "wakeup-deferred",
      output: { why: "project-paused" },
    })
    expect(rule.calls.consumed).toEqual([])

    const run = jest.fn(async () => {
      await rule.execute(
        { ...rule.row(), payload: { ...rule.row().payload, [WAKEUP_RELEASE_FLAG]: true } },
        EXECUTION,
        SIGNAL
      )
      rule.setRow((now) => ({ ...now, status: "expired" }))
    })
    const release = () =>
      releaseHeldIssueWakeupsForProject(containerId, { listWakeups: async () => [rule.row()], run })
    await expect(release()).resolves.toEqual([])
    await updateIssueProject(containerId, { status: "in_progress" })
    await expect(release()).resolves.toEqual(["wk1"])
    await expect(release()).resolves.toEqual([])
    expect(starts).toHaveLength(1)
    expect(starts[0]!.brief).toContain(`came due at ${DUE.toISOString()}`)
    expect(rule.calls.consumed).toEqual(["wk1"])
    expect(rule.row().payload?.heldDueAt).toBeUndefined()
  })

  it("is delivered at boot when the project was reopened with nothing running", async () => {
    const issue = await makeIssue({ assignee: AGENT })
    const held = timer(issue.id)
    held.payload = { ...held.payload, heldDueAt: DUE.getTime() }
    const run = jest.fn(async () => undefined)
    await expect(
      releaseAllHeldIssueWakeups({ listAllWakeups: async () => [held, timer(issue.id)], run })
    ).resolves.toEqual(["wk1"])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("leaves a recurring tick to its next slot", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    await updateIssueProject(containerId, { status: "paused" })
    const task = wakeupTask(issue.id, { trigger: { type: "interval", intervalMs: 60_000 } })
    const rule = harness(task)
    await rule.execute(task, EXECUTION, SIGNAL)
    expect(rule.calls.deferred).toEqual([])
  })
})

describe("releasing what the gate cannot (D12, D13)", () => {
  const held = (issueId: string): IssueWakeupEvidence => ({
    kind: "status_changed",
    subjectId: issueId,
    ts: 1,
    summary: "status todo → done",
    chain: [],
  })
  const watching = (issueId: string, id: string, source: string, over = {}) =>
    wakeupTask(
      issueId,
      { id, trigger: { type: "event", eventType: "issue:activity", eventSource: source }, ...over },
      { deferred: [held(issueId)] }
    )

  it("releases the rules that listen elsewhere, and leaves the issue's own to the gate", async () => {
    const issue = await makeIssue({ assignee: AGENT })
    const tasks = [
      watching(issue.id, "elsewhere", "issue:other"),
      watching(issue.id, "own", `issue:${issue.id}`),
    ]
    const run = jest.fn(async () => undefined)
    const deps = { listWakeups: async () => tasks, run }
    await expect(releaseHeldIssueWakeupsForIssue(issue.id, deps)).resolves.toEqual(["elsewhere"])
    await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
    })
    await expect(releaseHeldIssueWakeupsForIssue(issue.id, deps)).resolves.toEqual([])
    await expect(releaseHeldIssueWakeupsForIssue("gone", deps)).resolves.toEqual([])
    expect(run).toHaveBeenCalledTimes(1)
  })

  it("T007 a stale held rule is neither run nor reported as released", async () => {
    const ready = await makeIssue({ assignee: AGENT })
    const task = watching(ready.id, "held", "issue:x", { definitionRevision: "selected" })
    const runTaskNow = jest.fn(async () => null)
    jest.mocked(getTaskScheduler).mockReturnValue({ runTaskNow } as never)
    const released = await releaseAllHeldIssueWakeups({ listAllWakeups: async () => [task] })
    expect(runTaskNow).toHaveBeenCalledWith(task.id, {
      triggerSource: "event",
      expectedCreatedAt: task.createdAt.toISOString(),
      expectedUpdatedAt: task.updatedAt.toISOString(),
      expectedDefinitionRevision: "selected",
      payload: { [WAKEUP_RELEASE_FLAG]: true },
    })
    expect(released).toEqual([])
  })

  it("T005 stops releasing held inputs after the account was locked and reopened", async () => {
    const ready = await makeIssue({ assignee: AGENT })
    const task = watching(ready.id, "held", "issue:x")
    const run = jest.fn()
    const released = await releaseAllHeldIssueWakeups({
      listAllWakeups: async () => {
        activateAccountDatabase("held-wakeups")
        clearAccountDatabaseSelection()
        return [task]
      },
      run,
    })
    expect(released).toEqual([])
    expect(run).not.toHaveBeenCalled()
  })

  it("boots out only what an issue can take, and one failing rule stops no other", async () => {
    const ready = await makeIssue({ assignee: AGENT })
    const triaged = await makeIssue({ assignee: AGENT, triage: "pending" })
    const person = await makeIssue({ assignee: HUMAN, triage: "pending" })
    const tasks = [
      watching(ready.id, "broken", "issue:x"),
      watching(ready.id, "ready", `issue:${ready.id}`),
      watching(triaged.id, "triaged", "issue:x"),
      watching(person.id, "person", "issue:x"),
      watching("gone", "gone", "issue:x"),
    ]
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    await expect(
      releaseAllHeldIssueWakeups({
        listAllWakeups: async () => tasks,
        run: async (id) => {
          if (id === "broken") throw new Error("runs on another host")
        },
      })
    ).resolves.toEqual(["ready", "person"])
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe("releasing a reopened project's held inputs", () => {
  it("runs each active rule that holds inputs once, on the open issues only", async () => {
    const open = await makeIssue({ assignee: AGENT })
    const done = await makeIssue({ assignee: AGENT, status: "done" })
    const other = await createIssueProject({ projectId: "w1", name: "Other", key: "OTH" })
    const elsewhere = await createIssue({
      projectId: "w1",
      issueProjectId: other.id,
      title: "elsewhere",
      createdBy: HUMAN,
    })
    const held: IssueWakeupEvidence = {
      kind: "commented",
      subjectId: open.id,
      ts: 1,
      summary: "comment: x",
      chain: [],
    }
    const tasks: Record<string, ScheduledTask[]> = {
      [open.id]: [
        wakeupTask(open.id, { id: "holding" }, { deferred: [held] }),
        wakeupTask(open.id, { id: "empty" }),
        wakeupTask(open.id, { id: "paused", status: "paused" }, { deferred: [held] }),
      ],
      [done.id]: [wakeupTask(done.id, { id: "finished" }, { deferred: [held] })],
      [elsewhere.id]: [wakeupTask(elsewhere.id, { id: "elsewhere" }, { deferred: [held] })],
    }
    const run = jest.fn(async () => undefined)
    const released = await releaseHeldIssueWakeupsForProject(containerId, {
      listWakeups: async (issueId) => tasks[issueId] ?? [],
      run,
    })
    expect(released).toEqual(["holding"])
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith("holding", {
      expectedCreatedAt: new Date(0).toISOString(),
      expectedUpdatedAt: new Date(0).toISOString(),
      expectedDefinitionRevision: null,
    })
  })
})

describe("registerIssueWakeupExecutor", () => {
  it("registers the executor and the fire gate once", () => {
    resetIssueWakeupExecutorRegistration()
    registerIssueWakeupExecutor()
    registerIssueWakeupExecutor()
    expect(registerTaskExecutor).toHaveBeenCalledTimes(1)
    expect(registerTaskExecutor).toHaveBeenCalledWith("issue-wakeup", expect.any(Function))
    expect(registerEventFireGate).toHaveBeenCalledWith("issue-wakeup", expect.any(Function))
    expect(registerTaskExpiryHandler).toHaveBeenCalledWith("issue-wakeup", wakeOnTimeout)
  })
})

describe("waking on timeout", () => {
  const timedOutRun = (task: ScheduledTask) => ({
    ...task,
    payload: { ...task.payload, [WAKEUP_TIMEOUT_FLAG]: true },
  })
  const DEADLINE = new Date("2026-10-01T09:00:00.000Z")
  const deadlineExecution: TaskExecution = { ...EXECUTION, triggerSource: "schedule" }
  const expiredRule = (issueId: string) =>
    wakeupTask(
      issueId,
      { endAt: DEADLINE, status: "expired", lastTerminalReason: "ended", lastTerminalAt: DEADLINE },
      { onTimeout: "wake" }
    )

  it.each(["definition", "creation", "unchanged"])(
    "T007 a timeout only wakes its own task under the same ID (%s)",
    async (identity) => {
      const actual = jest.requireActual<typeof import("@/lib/scheduler/task-scheduler")>(
        "@/lib/scheduler/task-scheduler"
      )
      const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
      const scheduler = actual.createTaskScheduler()
      jest.mocked(getTaskScheduler).mockReturnValue(scheduler)
      const task = wakeupTask("i1", { endAt: new Date(Date.now() - 1) }, { onTimeout: "wake" })
      await schedulerDb.createTask(task)
      const execute = jest.fn(async () => ({ success: true }))
      const onExpiry = jest.fn(
        async (expired: ScheduledTask, reason: "ended" | "max-runs-reached") => {
          if (identity !== "unchanged") {
            await schedulerDb.deleteTask(task.id)
            await schedulerDb.createTask(
              wakeupTask("i2", {
                createdAt: identity === "creation" ? new Date(1) : expired.createdAt,
                definitionRevision: identity === "definition" ? "new" : expired.definitionRevision,
              })
            )
          }
          return wakeOnTimeout(expired, reason)
        }
      )
      actual.registerTaskExecutor("issue-wakeup", execute)
      actual.registerTaskExpiryHandler("issue-wakeup", onExpiry)
      try {
        const fire = () => scheduler.fireEventTasks("issue:activity", "issue:i1")
        await Promise.all([fire(), fire()])
        expect(onExpiry).toHaveBeenCalledTimes(1)
        const expected = identity === "unchanged" ? 1 : 0
        expect(execute).toHaveBeenCalledTimes(expected)
        expect((await schedulerDb.getTask(task.id))?.runCount).toBe(expected)
        if (expected)
          expect(execute).toHaveBeenCalledWith(
            expect.objectContaining({
              payload: expect.objectContaining({ [WAKEUP_TIMEOUT_FLAG]: true }),
            }),
            expect.objectContaining({ triggerSource: "schedule" }),
            expect.anything()
          )
      } finally {
        actual.unregisterTaskExpiryHandler("issue-wakeup")
        actual.unregisterTaskExecutor("issue-wakeup")
        scheduler.stop()
      }
    }
  )

  it("runs the rule once more only when its deadline passed and it asked to wake", async () => {
    const waking = wakeupTask("i1", { endAt: DEADLINE }, { onTimeout: "wake" })
    await expect(wakeOnTimeout(waking, "ended")).resolves.toEqual({
      payload: { [WAKEUP_TIMEOUT_FLAG]: true },
    })
    // A spent budget is not a timeout, and a rule that did not ask stays quiet.
    await expect(wakeOnTimeout(waking, "max-runs-reached")).resolves.toBeUndefined()
    await expect(
      wakeOnTimeout(wakeupTask("i1", { endAt: DEADLINE }), "ended")
    ).resolves.toBeUndefined()
  })

  it.each(["manual", "replacement", "replacement before handover"])(
    "T007 refuses a timeout on a %s after admission",
    async (change) => {
      registerIssueRunAdapter(engine())
      const issue = await makeIssue({ assignee: AGENT })
      const expired = { ...expiredRule(issue.id), definitionRevision: "a" }
      const h = harness(
        change === "replacement" ? { ...expired, definitionRevision: "b" } : expired,
        {
          listRunOptions: async (...args) => {
            if (change === "replacement before handover")
              h.setRow((current) => ({ ...current, definitionRevision: "b" }))
            return listIssueRunOptions(...args)
          },
        }
      )
      const execution: TaskExecution = {
        ...EXECUTION,
        triggerSource: change === "manual" ? "run-now" : "schedule",
      }
      const result = await h.execute(timedOutRun(expired), execution, SIGNAL)
      expect(result).toMatchObject({ success: true, output: { outcome: "skipped" } })
      expect(starts).toEqual([])
    }
  )

  it("tells the woken agent the wait ran out, and says so on the trail", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    const task = expiredRule(issue.id)
    // A timeout is never charged against the hourly cap.
    const { execute, calls } = harness(task, {
      priorEventFires: async () => Array.from({ length: 50 }, () => new Date(10 * 3_600_000)),
    })
    const result = await execute(timedOutRun(task), deadlineExecution, SIGNAL)
    expect(result).toMatchObject({ success: true, output: { outcome: "run" } })
    expect(calls.pause).toEqual([])
    expect(starts[0]!.brief).toContain("deadline (2026-10-01T09:00:00.000Z) passed")
    const fired = (await listIssueEvents({ issueId: issue.id })).find(
      (e) => e.kind === "wakeup_fired"
    )
    expect(fired?.payload).toMatchObject({ delivery: "run", timedOut: true })
  })

  it("records the timeout on the trail when the run in flight cannot take it", async () => {
    registerIssueRunAdapter(engine())
    const issue = await makeIssue({ assignee: AGENT })
    await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
    })
    const task = expiredRule(issue.id)
    const { execute, calls } = harness(task)
    const result = await execute(timedOutRun(task), deadlineExecution, SIGNAL)
    expect(result).toMatchObject({ success: true, output: { outcome: "trail" } })
    // Nothing is held on a rule that will never fire again.
    expect(calls.deferred).toEqual([])
  })

  it("wakes nobody on a finished issue, and leaves the expired rule expired", async () => {
    const issue = await makeIssue({ status: "done" })
    const task = expiredRule(issue.id)
    const { execute, calls } = harness(task)
    await expect(execute(timedOutRun(task), deadlineExecution, SIGNAL)).resolves.toMatchObject({
      success: true,
      output: { outcome: "skipped" },
    })
    expect(calls.pause).toEqual([])
  })
})
