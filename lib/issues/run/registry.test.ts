/**
 * @jest-environment jsdom
 */

import type { IssueActor, IssueRun } from "@cognia/plugin-contract/types/issues/index"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import { createIssueProject, updateIssueProject } from "@/lib/db/issue-projects"
import {
  addIssueBlocker,
  createIssue,
  getIssue,
  moveIssue,
  removeIssueBlocker,
  setIssueAssignee,
  updateIssue,
} from "@/lib/db/issues"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "@/lib/db/schema"
import {
  claimIssueRun,
  issueRunStopKey,
  markIssueRunStopUnconfirmed,
  clearIssueRunStopUnconfirmed,
  getIssueRun,
  ISSUE_RUN_DISPATCH_STALE_MS,
  listIssueRuns,
  settleIssueRun,
} from "@/lib/db/issue-runs"
import { listIssueEvents } from "@/lib/db/issue-events"
import { createExecutionRun } from "@/lib/db/execution-runs"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import {
  CANCEL_AWAITING_ENGINE,
  ISSUE_FINISHED_DURING_DISPATCH,
  ISSUE_RUN_POLL_FAILURE_LIMIT,
  ISSUE_RUN_POLL_FAILURE_WINDOW_MS,
  ISSUE_RUN_STOP_RETRY_MS,
  IssueRunInputChangedError,
  IssueRunRefusedError,
  IssueRunRegistry,
  issueRunInputDigest,
  canSteerIssueRun,
  cancelIssueRun,
  checkInIssueRun,
  getIssueRunRegistry,
  issueRunSessionIds,
  steerIssueRun,
  listIssueRunOptions,
  loadIssueRunTarget,
  reconcileIssueRuns,
  registerIssueRunAdapter,
  repairStrandedIssues,
  resetIssueRunRegistry,
  runStatusBefore,
  runtimeActorFor,
  settleIssueRunAndIssue,
  startIssueRun,
  startIssueRunOnce,
  takeOverUnconfirmedIssueRun,
} from "./registry"
import type { IssueRunAdapter, IssueRunPollResult, IssueRunTarget } from "./types"
import { IssueRunStopUnconfirmedError, isNamedRunOrigin } from "./types"

const dbFixture = createDbTestFixture()
beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)
afterEach(resetIssueRunRegistry)

const HUMAN: IssueActor = { kind: "human" }

let projectId: string

beforeEach(async () => {
  projectId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
})

function makeIssue(over: Partial<Parameters<typeof createIssue>[0]> = {}) {
  return createIssue({
    projectId: "w1",
    issueProjectId: projectId,
    title: "x",
    createdBy: HUMAN,
    status: "todo",
    ...over,
  })
}

/** A controllable adapter: canRun / poll driven by the test. */
function fakeAdapter(
  over: Partial<IssueRunAdapter> & { pollResult?: IssueRunPollResult } = {}
): IssueRunAdapter & { starts: IssueRunTarget[]; cancels: IssueRun[] } {
  const starts: IssueRunTarget[] = []
  const cancels: IssueRun[] = []
  const adapter: IssueRunAdapter & { starts: IssueRunTarget[]; cancels: IssueRun[] } = {
    id: "fake",
    kind: "agent-task",
    starts,
    cancels,
    canRun: async () => ({ ok: true }),
    start: async (target) => {
      starts.push(target)
      return { targetId: "t-1", status: "running" }
    },
    poll: async () => over.pollResult ?? null,
    cancel: async (run) => {
      cancels.push(run)
    },
    ...over,
  }
  return adapter
}

describe("IssueRunRegistry", () => {
  it("registers last-write-wins, lists by kind, and resolves waiters", async () => {
    const registry = new IssueRunRegistry()
    expect(registry.has("fake")).toBe(false)
    const waiting = registry.waitFor("fake", 1_000)
    registry.register(fakeAdapter())
    expect(await waiting).toBe(true)
    expect(registry.get("fake")?.id).toBe("fake")
    expect(registry.listByKind("agent-task")).toHaveLength(1)
    expect(registry.listByKind("github-loop")).toHaveLength(0)
    registry.register(fakeAdapter({ kind: "agent-team" }))
    expect(registry.list()).toHaveLength(1)
    expect(registry.get("fake")?.kind).toBe("agent-team")
    expect(await registry.waitFor("fake", 10)).toBe(true)
    registry.unregister("fake")
    expect(await registry.waitFor("fake", 5)).toBe(false)
    registry.register(fakeAdapter())
    registry.clear()
    expect(registry.list()).toEqual([])
  })

  it("exposes a lazily created singleton", () => {
    const first = getIssueRunRegistry()
    expect(getIssueRunRegistry()).toBe(first)
    registerIssueRunAdapter(fakeAdapter())
    expect(first.has("fake")).toBe(true)
    resetIssueRunRegistry()
    expect(getIssueRunRegistry()).not.toBe(first)
  })
})

describe("loadIssueRunTarget / listIssueRunOptions", () => {
  it("loads the issue with its container and asks every adapter", async () => {
    const issue = await makeIssue()
    const target = await loadIssueRunTarget(issue.id)
    expect(target?.issue.id).toBe(issue.id)
    expect(target?.project?.key).toBe("MERC")
    expect(await loadIssueRunTarget("missing")).toBeUndefined()

    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    registry.register(
      fakeAdapter({ id: "refuser", canRun: async () => ({ ok: false, reason: "no-github-ref" }) })
    )
    const options = await listIssueRunOptions(issue.id, registry)
    expect(options.map((o) => [o.adapter.id, o.verdict.ok])).toEqual([
      ["fake", true],
      ["refuser", false],
    ])
    expect(await listIssueRunOptions("missing", registry)).toEqual([])
  })

  it("applies the tracker-level refusals to every adapter", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const done = await makeIssue({ status: "done" })
    expect((await listIssueRunOptions(done.id, registry))[0].verdict).toEqual({
      ok: false,
      reason: "issue-finished",
    })
    const busy = await makeIssue()
    await claimIssueRun({
      status: "running",
      issueId: busy.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
    })
    expect((await listIssueRunOptions(busy.id, registry))[0].verdict).toEqual({
      ok: false,
      reason: "run-active",
    })
  })

  it("refuses a blocked issue and names the open blockers, not the finished ones", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const { addIssueBlocker, moveIssue } = await import("@/lib/db/issues")
    const open = await makeIssue()
    const finished = await makeIssue()
    await moveIssue({ id: finished.id, to: "done", by: HUMAN })
    const target = await makeIssue()
    await addIssueBlocker(target.id, open.id, HUMAN)
    await addIssueBlocker(target.id, finished.id, HUMAN)
    expect((await listIssueRunOptions(target.id, registry))[0].verdict).toEqual({
      ok: false,
      reason: "blocked",
      detail: open.identifier,
    })
    await moveIssue({ id: open.id, to: "done", by: HUMAN })
    expect((await listIssueRunOptions(target.id, registry))[0].verdict).toEqual({ ok: true })
  })
})

describe("triage", () => {
  it("refuses derived runs on an issue in triage and lets a named one through", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter()
    registry.register(adapter)
    const issue = await makeIssue({ triage: "pending" })
    for (const origin of ["im", "wakeup", "plugin"] as const) {
      expect((await listIssueRunOptions(issue.id, registry, origin))[0].verdict).toEqual({
        ok: false,
        reason: "issue-in-triage",
      })
      await expect(
        startIssueRun({ issueId: issue.id, adapterId: "fake", by: HUMAN, origin }, registry)
      ).rejects.toMatchObject({ reason: "issue-in-triage" })
    }
    expect(adapter.starts).toHaveLength(0)
    expect((await listIssueRunOptions(issue.id, registry))[0].verdict).toEqual({ ok: true })
    await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(adapter.starts).toHaveLength(1)
  })

  it.each([
    ["paused", "project-paused"],
    ["completed", "project-closed"],
    ["canceled", "project-closed"],
  ] as const)(
    "refuses derived runs under a %s project and lets a named one through",
    async (status, reason) => {
      const registry = new IssueRunRegistry()
      const adapter = fakeAdapter()
      registry.register(adapter)
      const issue = await makeIssue()
      await updateIssueProject(projectId, { status })
      for (const origin of ["im", "wakeup", "plugin"] as const) {
        expect((await listIssueRunOptions(issue.id, registry, origin))[0].verdict).toEqual({
          ok: false,
          reason,
        })
        await expect(
          startIssueRun({ issueId: issue.id, adapterId: "fake", by: HUMAN, origin }, registry)
        ).rejects.toMatchObject({ reason })
      }
      expect(adapter.starts).toHaveLength(0)
      await startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
      expect(adapter.starts).toHaveLength(1)
    }
  )

  it("starts derived runs again once the project is resumed", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const issue = await makeIssue()
    await updateIssueProject(projectId, { status: "paused" })
    await updateIssueProject(projectId, { status: "in_progress" })
    expect((await listIssueRunOptions(issue.id, registry, "wakeup"))[0].verdict).toEqual({
      ok: true,
    })
  })

  it("names only an interactive origin", () => {
    expect(isNamedRunOrigin("interactive")).toBe(true)
    expect(isNamedRunOrigin("im")).toBe(false)
    expect(isNamedRunOrigin("wakeup")).toBe(false)
    expect(isNamedRunOrigin("plugin")).toBe(false)
    expect(isNamedRunOrigin("agent")).toBe(false)
  })
})

describe("T005 issue handoff", () => {
  it.each(["resume", "team", "restart", "expired"] as const)(
    "keeps late acceptance locked after account revocation (%s)",
    async (mode) => {
      const registry = new IssueRunRegistry()
      const issue = await makeIssue()
      let switched = false
      let callbacksAfterSwitch = 0
      const adapter = fakeAdapter({
        kind: mode === "team" ? "agent-team" : "agent-task",
        start: async () => {
          activateAccountDatabase("late-target-account")
          if (mode === "expired") jest.useFakeTimers()
          switched = true
          return {
            targetId: "accepted",
            targetRef: { taskId: "task", squadRunId: "squad", input: "must-not-be-cached" },
            status: "running",
          }
        },
      })
      registry.register(adapter)
      const input = { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" as const }
      try {
        await expect(
          startIssueRun(input, registry, async () => {
            if (switched) callbacksAfterSwitch++
            return true
          })
        ).rejects.toMatchObject({ code: "database_scope_changed" })
        expect(adapter.cancels).toEqual([])
        expect(callbacksAfterSwitch).toBe(0)
        if (mode === "expired") jest.advanceTimersByTime(24 * 60 * 60_000)
      } finally {
        if (mode === "expired") jest.useRealTimers()
        clearAccountDatabaseSelection()
      }
      const [claim] = await listIssueRuns({ issueId: issue.id })
      expect(claim.status).toBe("queued")
      if (mode === "restart") resetIssueRunRegistry()
      const resumed = await reconcileIssueRuns(
        registry,
        claim.startedAt + ISSUE_RUN_DISPATCH_STALE_MS + 1
      )
      const stored = await getIssueRun(claim.id)
      if (mode === "resume" || mode === "team") {
        expect(adapter.cancels).toMatchObject([{ id: claim.id, targetId: "accepted" }])
        expect(adapter.cancels[0]?.targetRef).toEqual(
          mode === "team" ? { taskId: "task", squadRunId: "squad" } : undefined
        )
        expect(stored).toMatchObject({ status: "cancelled", targetId: "accepted" })
        expect(resumed.settled).toEqual([claim.id])
        expect(stored).not.toHaveProperty("pendingDispatchId")
      } else {
        expect(resumed.settled).toEqual([])
        expect(stored).toMatchObject({
          status: "queued",
          pendingDispatchId: expect.any(String),
          stopUnconfirmed: { stopRequested: { dispatchRefused: true } },
        })
        await expect(startIssueRun(input, registry)).rejects.toMatchObject({ reason: "run-active" })
        expect(adapter.cancels).toEqual([])
        await expect(
          takeOverUnconfirmedIssueRun(claim.id, { by: HUMAN, reason: "Checked underlying worker" })
        ).resolves.toMatchObject({ status: "cancelled" })
        expect(await getIssueRun(claim.id)).not.toHaveProperty("pendingDispatchId")
      }
      expect((await getIssue(issue.id))!.status).toBe("todo")
    }
  )

  it.each(["service", "transaction"])(
    "T005 refuses a stale takeover in the %s even with the same timestamp",
    async (mode) => {
      const issue = await makeIssue()
      const registry = new IssueRunRegistry()
      registry.register(fakeAdapter())
      const run = await startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" },
        registry
      )
      const input = { at: 10, reason: "poll failed" }
      const first = (await markIssueRunStopUnconfirmed(run.id, input))!
      const expectedStopKey = issueRunStopKey(first)!
      await clearIssueRunStopUnconfirmed(run.id)
      const second = (await markIssueRunStopUnconfirmed(run.id, input))!
      const value =
        mode === "service"
          ? await takeOverUnconfirmedIssueRun(run.id, {
              by: HUMAN,
              reason: "checked first failure",
              expectedStopKey,
            })
          : await settleIssueRun(run.id, { status: "cancelled", expectedStopKey })
      expect(value).toBeUndefined()
      expect((await getIssueRun(run.id))?.status).toBe("running")
      expect((await getIssue(issue.id))?.status).toBe("in_progress")
      expect(second.stopUnconfirmed!.id).not.toBe(first.stopUnconfirmed!.id)
      const retry = (await markIssueRunStopUnconfirmed(run.id, { ...input, at: 11 }))!
      expect(retry.stopUnconfirmed!.id).toBe(second.stopUnconfirmed!.id)
    }
  )

  it("keeps an unconfirmed lock when takeover changes accounts between read and write", async () => {
    const issue = await makeIssue()
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter()
    delete adapter.cancel
    registry.register(adapter)
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" },
      registry
    )
    await cancelIssueRun(run.id, registry)
    const pending = takeOverUnconfirmedIssueRun(run.id, {
      by: HUMAN,
      reason: "Verified externally",
    })
    activateAccountDatabase("takeover-switch")
    clearAccountDatabaseSelection()
    await expect(pending).rejects.toMatchObject({ code: "database_scope_changed" })
    expect((await getIssueRun(run.id))!.status).toBe("running")
    expect((await getIssue(issue.id))!.status).toBe("in_progress")
  })

  it("keeps a live non-cancellable target after poll failures and only settles on confirmation", async () => {
    const issue = await makeIssue()
    const registry = new IssueRunRegistry()
    let offline = true
    const adapter = fakeAdapter({
      poll: async () => {
        if (offline) throw new Error("temporarily offline")
        return { status: "succeeded" }
      },
    })
    delete adapter.cancel
    registry.register(adapter)
    const input = { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" as const }
    const run = await startIssueRun(input, registry)
    for (let i = 0; i < ISSUE_RUN_POLL_FAILURE_LIMIT - 1; i++)
      await reconcileIssueRuns(registry, run.startedAt + i)
    const now = run.startedAt + ISSUE_RUN_POLL_FAILURE_WINDOW_MS
    expect((await reconcileIssueRuns(registry, now)).settled).toEqual([])
    expect(await getIssueRun(run.id)).toMatchObject({
      status: "running",
      stopUnconfirmed: { failedPolls: ISSUE_RUN_POLL_FAILURE_LIMIT },
    })
    await expect(startIssueRun(input, registry)).rejects.toMatchObject({ reason: "run-active" })
    offline = false
    expect((await reconcileIssueRuns(registry, now + 1)).settled).toEqual([run.id])
    expect((await getIssueRun(run.id))!.status).toBe("succeeded")
  })

  it("holds a late engine that cannot cancel until its terminal poll", async () => {
    const registry = new IssueRunRegistry()
    const issue = await makeIssue()
    let live = true
    let authorized = true
    const adapter = fakeAdapter({
      start: async () => {
        authorized = false
        return { targetId: "accepted", status: "running" }
      },
      poll: async () => (live ? null : { status: "succeeded" }),
    })
    delete adapter.cancel
    registry.register(adapter)
    const input = { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" as const }
    const held = await startIssueRun(input, registry, async () => authorized)
    expect(held).toMatchObject({
      status: "running",
      stopUnconfirmed: { stopRequested: { dispatchRefused: true } },
    })
    await expect(startIssueRun(input, registry)).rejects.toMatchObject({ reason: "run-active" })
    const retryAt = held.updatedAt + ISSUE_RUN_STOP_RETRY_MS + 1
    expect((await reconcileIssueRuns(registry, retryAt)).settled).toEqual([])
    expect((await getIssueRun(held.id))!.status).toBe("running")
    live = false
    expect((await reconcileIssueRuns(registry, retryAt + 1)).settled).toEqual([held.id])
    expect((await getIssueRun(held.id))!.status).toBe("cancelled")
    expect((await getIssue(issue.id))!.status).toBe("todo")
  })

  it.each(["poll", "cancel", "retry"] as const)(
    "will not settle a run in a reactivated database after %s",
    async (phase) => {
      const issue = await makeIssue()
      const registry = new IssueRunRegistry()
      const leave = () => {
        activateAccountDatabase("switched-before-settlement")
        clearAccountDatabaseSelection()
      }
      let attempts = 0
      const adapter = fakeAdapter({
        poll: async () => {
          if (phase === "poll") leave()
          return { status: "succeeded" }
        },
        cancel: async () => {
          attempts++
          if (phase === "retry" && attempts === 1) throw new Error("waiting")
          leave()
        },
      })
      registry.register(adapter)
      const run = await startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" },
        registry
      )
      if (phase === "retry")
        await expect(cancelIssueRun(run.id, registry)).rejects.toThrow("waiting")
      if (phase === "cancel")
        await expect(cancelIssueRun(run.id, registry)).rejects.toMatchObject({
          code: "database_scope_changed",
        })
      else
        expect(
          (await reconcileIssueRuns(registry, Date.now() + ISSUE_RUN_STOP_RETRY_MS + 1)).settled
        ).toEqual([])
      expect((await getIssueRun(run.id))!.status).toBe("running")
      expect((await getIssue(issue.id))!.status).toBe("in_progress")
    }
  )

  it("does not claim a run after an account epoch switch during the engine check", async () => {
    const registry = new IssueRunRegistry()
    const checkRunTree = jest.fn(async () => ({ ok: true as const }))
    const canDispatch = jest.fn(async () => true)
    const adapter = fakeAdapter({
      runTree: { parent: false, workspace: true },
      checkRunTree,
      canRun: async () => {
        activateAccountDatabase("wakeup-claim")
        clearAccountDatabaseSelection()
        return { ok: true }
      },
    })
    registry.register(adapter)
    const issue = await makeIssue()
    await expect(
      startIssueRun(
        {
          issueId: issue.id,
          adapterId: "fake",
          by: HUMAN,
          origin: "wakeup",
          workspace: { bundleId: "w1" },
        },
        registry,
        canDispatch
      )
    ).rejects.toMatchObject({ code: "database_scope_changed" })
    expect(checkRunTree).not.toHaveBeenCalled()
    expect(canDispatch).not.toHaveBeenCalled()
    expect(adapter.starts).toEqual([])
    expect(await listIssueRuns({ issueId: issue.id })).toEqual([])
  })

  it("does not steer the session selected in another account", async () => {
    const registry = new IssueRunRegistry()
    registry.register(
      fakeAdapter({
        sessionIds: async () => {
          activateAccountDatabase("wakeup-steer")
          clearAccountDatabaseSelection()
          return ["new-session"]
        },
      })
    )
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    const steer = jest.fn(async () => true)
    await expect(
      steerIssueRun(run, "prior input", { registry, steer, origin: "derived" })
    ).resolves.toBe(false)
    expect(steer).not.toHaveBeenCalled()
  })
})

describe("startIssueRun", () => {
  it("dispatches through the adapter and takes in_progress for the runtime", async () => {
    const registry = new IssueRunRegistry()
    const contexts: unknown[] = []
    const adapter = fakeAdapter({
      start: async (target, ctx) => {
        adapter.starts.push(target)
        contexts.push(ctx)
        return { targetId: "engine-1", targetRef: { taskId: "tk" }, status: "queued" }
      },
    })
    registry.register(adapter)
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive", options: { a: 1 } },
      registry
    )
    expect(adapter.starts).toHaveLength(1)
    expect(contexts[0]).toMatchObject({ runId: run.id, options: { a: 1 } })
    expect(run).toMatchObject({
      status: "queued",
      targetId: "engine-1",
      targetRef: { taskId: "tk" },
      statusBefore: "todo",
    })
    expect(await getIssueRun(run.id)).toEqual(run)
    expect((await getIssue(issue.id))!.status).toBe("in_progress")
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)
    expect(kinds).toEqual(["created", "run_started", "status_changed"])
  })

  it("lets exactly one of two concurrent dispatches through and refuses the other run-active", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter()
    registry.register(adapter)
    const issue = await makeIssue()
    const start = () =>
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    const outcomes = await Promise.allSettled([start(), start()])
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1)
    const refused = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult
    expect(refused.reason).toBeInstanceOf(IssueRunRefusedError)
    expect(refused.reason).toMatchObject({ reason: "run-active" })
    expect(adapter.starts).toHaveLength(1)
    expect(await listIssueRuns({ issueId: issue.id })).toHaveLength(1)
  })

  it("holds the issue from the claim: a person cannot drag it into in_progress mid-dispatch", async () => {
    const registry = new IssueRunRegistry()
    const { moveIssue } = await import("@/lib/db/issues")
    let denial: unknown
    registry.register(
      fakeAdapter({
        start: async (target) => {
          denial = await moveIssue({ id: target.issue.id, to: "in_progress", by: HUMAN })
          return { targetId: "t-1", status: "running" }
        },
      })
    )
    const issue = await makeIssue()
    await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(denial).toBe("runtime-owned")
  })

  it("records statusBefore as the column the issue was in when the engine accepted", async () => {
    const registry = new IssueRunRegistry()
    const { moveIssue } = await import("@/lib/db/issues")
    registry.register(
      fakeAdapter({
        start: async (target) => {
          // Any column but the runtime's own is still the person's to change.
          expect(await moveIssue({ id: target.issue.id, to: "backlog", by: HUMAN })).toBeNull()
          return { targetId: "t-1", status: "running" }
        },
      })
    )
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(run.statusBefore).toBe("backlog")
    expect(runStatusBefore(run)).toBe("backlog")
  })

  it("returns the cancelled row and cancels the engine item when a cancel lands mid-dispatch", async () => {
    const registry = new IssueRunRegistry()
    let held: IssueRun | undefined
    const adapter: ReturnType<typeof fakeAdapter> = fakeAdapter({
      start: async (_target, ctx) => {
        held = await cancelIssueRun(ctx.runId, registry)
        return { targetId: "engine-9", targetRef: { taskId: "tk" }, status: "running" }
      },
    })
    registry.register(adapter)
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    // The cancel found nothing to stop yet: it kept the claim, and its lock,
    // with the stop recorded for the dispatch to carry out.
    expect(held).toMatchObject({
      status: "queued",
      targetId: "",
      stopUnconfirmed: { reason: CANCEL_AWAITING_ENGINE, stopRequested: { dispatchRefused: true } },
    })
    expect(run.status).toBe("cancelled")
    expect(adapter.cancels).toHaveLength(1)
    expect(adapter.cancels[0]).toMatchObject({ targetId: "engine-9", targetRef: { taskId: "tk" } })
    expect((await getIssue(issue.id))!.status).toBe("todo")
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)
    expect(kinds).toEqual(["created", "run_started", "run_cancelled"])
  })

  it("holds the lock after a mid-dispatch cancel until the engine confirms it stopped what it accepted", async () => {
    const registry = new IssueRunRegistry()
    let engineAnswers = false
    const adapter: ReturnType<typeof fakeAdapter> = fakeAdapter({
      start: async (_target, ctx) => {
        await cancelIssueRun(ctx.runId, registry)
        return { targetId: "engine-9", targetRef: { taskId: "tk" }, status: "running" }
      },
      cancel: async (run) => {
        adapter.cancels.push(run)
        if (!engineAnswers) throw new Error("engine unreachable")
      },
    })
    registry.register(adapter)
    const issue = await makeIssue()
    const start = () =>
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    const run = await start()
    // Bound to what the engine accepted, still active, the issue unmoved.
    expect(run).toMatchObject({
      status: "running",
      targetId: "engine-9",
      stopUnconfirmed: { stopRequested: { dispatchRefused: true } },
    })
    expect(run.stopUnconfirmed!.reason).toMatch(/stopping the engine failed: engine unreachable/)
    expect((await getIssue(issue.id))!.status).toBe("todo")
    // The engine may still be working, so no second run may start.
    await expect(start()).rejects.toMatchObject({ reason: "run-active" })

    engineAnswers = true
    const result = await reconcileIssueRuns(registry, Date.now() + ISSUE_RUN_STOP_RETRY_MS)
    expect(result.settled).toEqual([run.id])
    expect(await getIssueRun(run.id)).toMatchObject({ status: "cancelled" })
    expect(adapter.cancels.map((r) => r.targetId)).toEqual(["engine-9", "engine-9"])
    expect((await getIssue(issue.id))!.status).toBe("todo")
  })

  it.each(["canceled", "done"] as const)(
    "stops the engine when a person marks the issue %s while its engine accepts",
    async (finished) => {
      const registry = new IssueRunRegistry()
      const adapter: ReturnType<typeof fakeAdapter> = fakeAdapter({
        start: async (target) => {
          // The claim locks only in_progress: any other column is a person's.
          expect(await moveIssue({ id: target.issue.id, to: finished, by: HUMAN })).toBeNull()
          return { targetId: "engine-7", targetRef: { taskId: "tk" }, status: "running" }
        },
      })
      registry.register(adapter)
      const issue = await makeIssue()
      const run = await startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
      expect(run.status).toBe("cancelled")
      expect(run.error).toBe(ISSUE_FINISHED_DURING_DISPATCH)
      expect(adapter.cancels).toHaveLength(1)
      expect(adapter.cancels[0]).toMatchObject({
        id: run.id,
        targetId: "engine-7",
        targetRef: { taskId: "tk" },
      })
      expect((await getIssue(issue.id))!.status).toBe(finished)
      expect(await listIssueRuns({ issueId: issue.id, activeOnly: true })).toEqual([])
    }
  )

  it("stops the engine item even when the claim row is gone by the time it accepts", async () => {
    const registry = new IssueRunRegistry()
    const adapter: ReturnType<typeof fakeAdapter> = fakeAdapter({
      start: async (_target, ctx) => {
        await getDb().issueRuns.delete(ctx.runId)
        return { targetId: "engine-8", status: "running" }
      },
    })
    registry.register(adapter)
    const issue = await makeIssue()
    await expect(
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    ).rejects.toThrow(/vanished during dispatch/)
    expect(adapter.cancels.map((run) => run.targetId)).toEqual(["engine-8"])
  })

  it("refuses with a machine-readable reason and never touches the issue", async () => {
    const registry = new IssueRunRegistry()
    const issue = await makeIssue()
    await expect(
      startIssueRun({ issueId: issue.id, adapterId: "nope", by: HUMAN, origin: "im" }, registry)
    ).rejects.toMatchObject({ name: "IssueRunRefusedError", reason: "adapter-missing" })

    registry.register(
      fakeAdapter({ canRun: async () => ({ ok: false, reason: "team-busy", detail: "executing" }) })
    )
    let caught: unknown
    try {
      await startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "im" },
        registry
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(IssueRunRefusedError)
    expect((caught as IssueRunRefusedError).reason).toBe("team-busy")
    expect((caught as IssueRunRefusedError).detail).toBe("executing")
    expect((caught as Error).message).toBe("team-busy: executing")
    expect((await getIssue(issue.id))!.status).toBe("todo")
    expect(await listIssueRuns({ issueId: issue.id })).toEqual([])

    const done = await makeIssue({ status: "done" })
    await expect(
      startIssueRun({ issueId: done.id, adapterId: "fake", by: HUMAN, origin: "im" }, registry)
    ).rejects.toMatchObject({ reason: "issue-finished" })
    await expect(
      startIssueRun({ issueId: "missing", adapterId: "fake", by: HUMAN, origin: "im" }, registry)
    ).rejects.toThrow(/Issue not found/)
  })

  it("rethrows engine failures untouched, settles the claim failed and leaves the issue alone", async () => {
    const registry = new IssueRunRegistry()
    registry.register(
      fakeAdapter({
        start: async () => {
          throw new Error("scheduler exploded")
        },
      })
    )
    const issue = await makeIssue()
    await expect(
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    ).rejects.toThrow("scheduler exploded")
    expect((await getIssue(issue.id))!.status).toBe("todo")
    const [run] = await listIssueRuns({ issueId: issue.id })
    expect(run).toMatchObject({ status: "failed", error: "scheduler exploded", targetId: "" })
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)
    expect(kinds).toEqual(["created", "run_started", "run_failed"])
    // The failed claim released the issue: the next Run is not refused run-active.
    registry.register(fakeAdapter())
    await expect(
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    ).resolves.toMatchObject({ status: "running" })
  })
})

describe("startIssueRunOnce", () => {
  const PLUGIN: IssueActor = { kind: "agent", id: "plugin:p", label: "p" }

  it("starts once per key, and answers a repeat with that run in whatever state it reached", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter()
    registry.register(adapter)
    const issue = await makeIssue()
    const input = {
      issueId: issue.id,
      adapterId: "fake",
      by: PLUGIN,
      origin: "plugin" as const,
      requestKey: " plugin:p:k1 ",
    }
    const first = await startIssueRunOnce(input, registry)
    expect(first.created).toBe(true)
    expect(first.run.requestKey).toBe("plugin:p:k1")
    // Active: a plain start would be refused run-active; the repeat is answered.
    expect(await startIssueRunOnce(input, registry)).toEqual({ run: first.run, created: false })
    await settleIssueRun(first.run.id, { status: "succeeded" })
    const repeat = await startIssueRunOnce(input, registry)
    expect(repeat).toMatchObject({ created: false, run: { id: first.run.id, status: "succeeded" } })
    expect(adapter.starts).toHaveLength(1)
    // A new key is a new run.
    expect(
      (await startIssueRunOnce({ ...input, requestKey: "plugin:p:k2" }, registry)).created
    ).toBe(true)
    expect(adapter.starts).toHaveLength(2)
  })

  it("leaves one run when two starts with one key race", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter()
    registry.register(adapter)
    const issue = await makeIssue()
    const start = () =>
      startIssueRunOnce(
        { issueId: issue.id, adapterId: "fake", by: PLUGIN, origin: "plugin", requestKey: "k" },
        registry
      )
    const [left, right] = await Promise.all([start(), start()])
    expect(left.run.id).toBe(right.run.id)
    expect([left.created, right.created].sort()).toEqual([false, true])
    expect(adapter.starts).toHaveLength(1)
  })

  it("still refuses for any other reason, and a blank key", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const issue = await makeIssue({ triage: "pending" })
    await expect(
      startIssueRunOnce(
        { issueId: issue.id, adapterId: "fake", by: PLUGIN, origin: "plugin", requestKey: "k" },
        registry
      )
    ).rejects.toMatchObject({ reason: "issue-in-triage" })
    await expect(
      startIssueRunOnce(
        { issueId: issue.id, adapterId: "fake", by: PLUGIN, origin: "plugin", requestKey: " " },
        registry
      )
    ).rejects.toThrow(/blank/)
  })

  it("does not answer another issue's run for the same key", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const one = await makeIssue()
    const two = await makeIssue({ title: "y" })
    const input = { adapterId: "fake", by: PLUGIN, origin: "plugin" as const, requestKey: "k" }
    const first = await startIssueRunOnce({ ...input, issueId: one.id }, registry)
    const second = await startIssueRunOnce({ ...input, issueId: two.id }, registry)
    expect(second.created).toBe(true)
    expect(second.run.id).not.toBe(first.run.id)
  })
})

describe("run trees (ADR-0264 §5)", () => {
  function parentRun(over: Partial<ExecutionRun> = {}): Promise<ExecutionRun> {
    return createExecutionRun({
      id: "execution:delegation:d1",
      kind: "delegation",
      sourceId: "d1",
      title: "Deliver MERC",
      status: "running",
      currentRevision: 1,
      startedAt: 1,
      updatedAt: 1,
      ...over,
    })
  }

  function treeAdapter(over: Partial<IssueRunAdapter> = {}) {
    const contexts: unknown[] = []
    const adapter = fakeAdapter({
      runTree: { parent: true, workspace: true },
      start: async (target, ctx) => {
        adapter.starts.push(target)
        contexts.push(ctx)
        return { targetId: "engine-1", status: "running" }
      },
      ...over,
    })
    return { adapter, contexts }
  }

  it("hands the parent run and the workspace to the engine and stores the parent", async () => {
    await parentRun()
    const registry = new IssueRunRegistry()
    const { adapter, contexts } = treeAdapter()
    registry.register(adapter)
    const issue = await makeIssue()
    const run = await startIssueRun(
      {
        issueId: issue.id,
        adapterId: "fake",
        by: HUMAN,
        origin: "interactive",
        parentRunId: " execution:delegation:d1 ",
        workspace: { bundleId: "b1" },
      },
      registry
    )
    expect(contexts[0]).toMatchObject({
      parentRunId: "execution:delegation:d1",
      workspace: { bundleId: "b1" },
    })
    expect((await getIssueRun(run.id))!.parentRunId).toBe("execution:delegation:d1")
  })

  it.each([
    ["a parent", { parentRunId: "execution:delegation:d1" }, { parent: false, workspace: true }],
    ["a workspace", { workspace: { bundleId: "b1" } }, { parent: true, workspace: false }],
    ["either", { parentRunId: "execution:delegation:d1" }, undefined],
  ])(
    "refuses %s to an engine that cannot take it, before claiming",
    async (_label, tree, runTree) => {
      await parentRun()
      const registry = new IssueRunRegistry()
      registry.register(fakeAdapter({ runTree }))
      const issue = await makeIssue()
      await expect(
        startIssueRun(
          { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive", ...tree },
          registry
        )
      ).rejects.toMatchObject({ reason: "run-tree-unsupported", detail: "fake" })
      expect(await listIssueRuns({ issueId: issue.id })).toEqual([])
      expect((await getIssue(issue.id))!.status).toBe("todo")
    }
  )

  it.each([
    ["missing", async () => undefined],
    ["finished", async () => parentRun({ status: "completed", endedAt: 2 })],
  ])("refuses a run whose parent is %s", async (_label, seed) => {
    await seed()
    const registry = new IssueRunRegistry()
    const { adapter } = treeAdapter()
    registry.register(adapter)
    const issue = await makeIssue()
    await expect(
      startIssueRun(
        {
          issueId: issue.id,
          adapterId: "fake",
          by: HUMAN,
          origin: "interactive",
          parentRunId: "execution:delegation:d1",
        },
        registry
      )
    ).rejects.toMatchObject({
      reason: "parent-run-unavailable",
      detail: "execution:delegation:d1",
    })
    expect(adapter.starts).toEqual([])
    expect(await listIssueRuns({ issueId: issue.id })).toEqual([])
  })

  it("asks the engine about the tree before the claim, and refuses with its reason", async () => {
    await parentRun()
    const registry = new IssueRunRegistry()
    const checkRunTree = jest.fn(async () => ({
      ok: false as const,
      reason: "workspace-not-clean" as const,
    }))
    const { adapter } = treeAdapter({ checkRunTree })
    registry.register(adapter)
    const issue = await makeIssue()
    await expect(
      startIssueRun(
        {
          issueId: issue.id,
          adapterId: "fake",
          by: HUMAN,
          origin: "interactive",
          parentRunId: "execution:delegation:d1",
          workspace: { bundleId: " b1 " },
        },
        registry
      )
    ).rejects.toMatchObject({ reason: "workspace-not-clean" })
    expect(checkRunTree).toHaveBeenCalledWith(
      expect.objectContaining({ issue: expect.anything() }),
      {
        parentRunId: "execution:delegation:d1",
        workspace: { bundleId: "b1" },
      }
    )
    expect(adapter.starts).toEqual([])
    expect(await listIssueRuns({ issueId: issue.id })).toEqual([])
  })

  it("does not ask the engine about a tree a run is not in, or whose parent is gone", async () => {
    const registry = new IssueRunRegistry()
    const checkRunTree = jest.fn(async () => ({ ok: true as const }))
    registry.register(treeAdapter({ checkRunTree }).adapter)
    await startIssueRun(
      { issueId: (await makeIssue()).id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    await expect(
      startIssueRun(
        {
          issueId: (await makeIssue()).id,
          adapterId: "fake",
          by: HUMAN,
          origin: "interactive",
          parentRunId: "execution:delegation:gone",
        },
        registry
      )
    ).rejects.toMatchObject({ reason: "parent-run-unavailable" })
    expect(checkRunTree).not.toHaveBeenCalled()
  })

  it("rejects a workspace without a bundle id", async () => {
    const registry = new IssueRunRegistry()
    registry.register(treeAdapter().adapter)
    const issue = await makeIssue()
    await expect(
      startIssueRun(
        {
          issueId: issue.id,
          adapterId: "fake",
          by: HUMAN,
          origin: "interactive",
          workspace: { bundleId: " " },
        },
        registry
      )
    ).rejects.toThrow(/bundle id/)
  })

  it("records the child run a poll reports, and settles without it", async () => {
    const registry = new IssueRunRegistry()
    let answer: IssueRunPollResult = { status: "running", executionRunId: "execution:job:a1" }
    registry.register(fakeAdapter({ poll: async () => answer }))
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    await reconcileIssueRuns(registry)
    expect((await getIssueRun(run.id))!.executionRunId).toBe("execution:job:a1")

    answer = { status: "succeeded", summary: "done", executionRunId: "execution:job:a2" }
    const result = await reconcileIssueRuns(registry)
    expect(result.settled).toEqual([run.id])
    const settled = (await getIssueRun(run.id))!
    expect(settled).toMatchObject({
      status: "succeeded",
      summary: "done",
      executionRunId: "execution:job:a2",
    })
  })
})

describe("settleIssueRunAndIssue / reconcileIssueRuns / cancelIssueRun", () => {
  async function running(registry: IssueRunRegistry, adapterId = "fake") {
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId, by: HUMAN, origin: "interactive" },
      registry
    )
    return { issue, run }
  }

  it("success and failure both advance to in_review; cancel hands back to statusBefore", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const a = await running(registry)
    expect((await settleIssueRunAndIssue(a.run.id, { status: "succeeded" }))?.status).toBe(
      "succeeded"
    )
    expect((await getIssue(a.issue.id))!.status).toBe("in_review")
    expect(
      await settleIssueRunAndIssue(a.run.id, { status: "failed", error: "late" })
    ).toBeUndefined()

    const b = await running(registry)
    await settleIssueRunAndIssue(b.run.id, { status: "failed", error: "boom" })
    expect((await getIssue(b.issue.id))!.status).toBe("in_review")

    const c = await running(registry)
    await settleIssueRunAndIssue(c.run.id, { status: "cancelled" })
    expect((await getIssue(c.issue.id))!.status).toBe("todo")

    const fromBacklog = await makeIssue({ status: "backlog" })
    const d = await startIssueRun(
      { issueId: fromBacklog.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    await settleIssueRunAndIssue(d.id, { status: "cancelled" })
    expect((await getIssue(fromBacklog.id))!.status).toBe("backlog")

    const fromReview = await makeIssue({ status: "in_review" })
    const e = await startIssueRun(
      { issueId: fromReview.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    await settleIssueRunAndIssue(e.id, { status: "cancelled" })
    expect((await getIssue(fromReview.id))!.status).toBe("in_review")
  })

  it("a cancel never pulls back an issue that left in_progress", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const { issue, run } = await running(registry)
    const { getDb } = await import("@/lib/db/schema")
    await getDb().issues.update(issue.id, { status: "done", statusCategory: "completed" })
    await settleIssueRunAndIssue(run.id, { status: "cancelled" })
    expect((await getIssue(issue.id))!.status).toBe("done")
  })

  it("links the pull requests a settled run opened onto its issue", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const { issue, run } = await running(registry)
    await settleIssueRunAndIssue(run.id, {
      status: "succeeded",
      artifacts: [
        { label: "Pull request #9", href: "https://github.com/acme/app/pull/9" },
        { label: "Branch", href: "/workspace?tab=environments" },
      ],
    })
    expect((await getIssue(issue.id))!.externalRefs).toEqual([
      {
        provider: "github-pr",
        externalId: "acme/app#9",
        url: "https://github.com/acme/app/pull/9",
        label: "Pull request #9",
      },
    ])
  })

  it("runtimeActorFor names the engine on status changes", () => {
    const base = {
      id: "r",
      issueId: "i",
      projectId: "w",
      targetId: "t",
      status: "running",
    } as IssueRun
    expect(runtimeActorFor({ ...base, kind: "agent-team", adapterId: "agent-team" })).toEqual({
      kind: "team",
      id: "t",
      label: "agent-team",
    })
    expect(runtimeActorFor({ ...base, kind: "github-loop", adapterId: "github-loop" })).toEqual({
      kind: "agent",
      id: "t",
      label: "github-loop",
    })
  })

  it("reconcile polls active runs, settles terminal ones, isolates adapter errors", async () => {
    const registry = new IssueRunRegistry()
    const stillRunning = fakeAdapter({ id: "slow" })
    const finished = fakeAdapter({ id: "done", pollResult: { status: "succeeded", summary: "ok" } })
    const broken = fakeAdapter({
      id: "broken",
      poll: async () => {
        throw new Error("poll boom")
      },
    })
    registry.register(stillRunning)
    registry.register(finished)
    registry.register(broken)
    const a = await running(registry, "slow")
    const b = await running(registry, "done")
    const c = await running(registry, "broken")

    const result = await reconcileIssueRuns(registry)
    expect(result.polled).toBe(3)
    expect(result.settled).toEqual([b.run.id])
    expect(result.errored.map((e) => e.runId)).toEqual([c.run.id])
    expect((await getIssueRun(a.run.id))!.status).toBe("running")
    expect((await getIssueRun(b.run.id))!.status).toBe("succeeded")
    expect((await getIssue(b.issue.id))!.status).toBe("in_review")
    expect((await getIssueRun(c.run.id))!.status).toBe("running")
  })

  it("gives up on a run whose engine keeps failing to answer: stops it and fails the run", async () => {
    const registry = new IssueRunRegistry()
    const broken = fakeAdapter({
      poll: async () => {
        throw new Error("poll boom")
      },
    })
    registry.register(broken)
    const { run, issue } = await running(registry)
    const t0 = Date.now()

    // Failing, but not yet for the whole window: the run stays active.
    for (const at of [t0, t0 + 60_000, t0 + ISSUE_RUN_POLL_FAILURE_WINDOW_MS - 1]) {
      const pass = await reconcileIssueRuns(registry, at)
      expect(pass.errored.map((e) => e.runId)).toEqual([run.id])
      expect(pass.settled).toEqual([])
    }
    expect((await getIssueRun(run.id))!.status).toBe("running")
    expect(broken.cancels).toEqual([])

    const last = await reconcileIssueRuns(registry, t0 + ISSUE_RUN_POLL_FAILURE_WINDOW_MS)
    expect(last.settled).toEqual([run.id])
    const settled = (await getIssueRun(run.id))!
    expect(settled.status).toBe("failed")
    expect(settled.error).toBe("engine status unavailable after 4 failed polls: poll boom")
    expect(broken.cancels.map((r) => r.id)).toEqual([run.id])
    expect((await getIssue(issue.id))!.status).toBe("in_review")
  })

  it("starts the failure window over once a poll answers", async () => {
    const registry = new IssueRunRegistry()
    let fail = true
    registry.register(
      fakeAdapter({
        poll: async () => {
          if (fail) throw new Error("flaky")
          return null
        },
      })
    )
    const { run } = await running(registry)
    const t0 = Date.now()
    await reconcileIssueRuns(registry, t0)
    await reconcileIssueRuns(registry, t0 + 60_000)
    fail = false
    await reconcileIssueRuns(registry, t0 + 120_000)
    fail = true
    expect(
      (await reconcileIssueRuns(registry, t0 + ISSUE_RUN_POLL_FAILURE_WINDOW_MS)).settled
    ).toEqual([])
    expect(
      (await reconcileIssueRuns(registry, t0 + 2 * ISSUE_RUN_POLL_FAILURE_WINDOW_MS)).settled
    ).toEqual([])
    expect((await getIssueRun(run.id))!.status).toBe("running")
    expect(
      (await reconcileIssueRuns(registry, t0 + 3 * ISSUE_RUN_POLL_FAILURE_WINDOW_MS)).settled
    ).toEqual([run.id])
  })

  it("keeps the run lock when engine stop fails after poll exhaustion until stop confirms or human takes over (P1-03)", async () => {
    const registry = new IssueRunRegistry()
    let cancelShouldFail = true
    let startCalls = 0
    registry.register(
      fakeAdapter({
        start: async () => {
          startCalls += 1
          return { targetId: `t-${startCalls}`, status: "running" }
        },
        poll: async () => {
          throw new Error("poll boom")
        },
        cancel: async () => {
          if (cancelShouldFail) throw new Error("unreachable")
        },
      })
    )
    const { run, issue } = await running(registry)
    const t0 = Date.now()
    for (let i = 0; i < ISSUE_RUN_POLL_FAILURE_LIMIT - 1; i += 1) {
      await reconcileIssueRuns(registry, t0 + i)
    }
    const exhausted = await reconcileIssueRuns(registry, t0 + ISSUE_RUN_POLL_FAILURE_WINDOW_MS)
    expect(exhausted.settled).toEqual([])
    const locked = (await getIssueRun(run.id))!
    expect(locked.status).toBe("running")
    expect(locked.error).toBe(
      "engine status unavailable after 3 failed polls: poll boom; stopping the engine also failed: unreachable"
    )
    expect(locked.stopUnconfirmed).toMatchObject({
      failedPolls: 3,
      reason: locked.error,
    })
    expect((await getIssue(issue.id))!.status).toBe("in_progress")

    // Re-dispatch is refused while stop remains unconfirmed.
    await expect(
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    ).rejects.toMatchObject({ reason: "run-active" })
    expect(startCalls).toBe(1)

    // Once engine cancel succeeds on a later pass, the run settles and unlocks.
    cancelShouldFail = false
    const confirmed = await reconcileIssueRuns(
      registry,
      t0 + ISSUE_RUN_POLL_FAILURE_WINDOW_MS + ISSUE_RUN_STOP_RETRY_MS
    )
    expect(confirmed.settled).toEqual([run.id])
    const settled = (await getIssueRun(run.id))!
    expect(settled.status).toBe("failed")
    expect(settled.stopUnconfirmed).toBeUndefined()
    expect((await getIssue(issue.id))!.status).toBe("in_review")

    // Retry is permitted once stop was confirmed.
    const nextRun = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(nextRun.status).toBe("running")
    expect(startCalls).toBe(2)
  })

  it("allows explicit human takeover of an unconfirmed-stop run with traceable decision, and refuses automation (P1-03)", async () => {
    const registry = new IssueRunRegistry()
    registry.register(
      fakeAdapter({
        poll: async () => {
          throw new Error("poll boom")
        },
        cancel: async () => {
          throw new Error("unreachable")
        },
      })
    )
    const { run, issue } = await running(registry)
    const t0 = Date.now()
    for (let i = 0; i < ISSUE_RUN_POLL_FAILURE_LIMIT - 1; i += 1) {
      await reconcileIssueRuns(registry, t0 + i)
    }
    await reconcileIssueRuns(registry, t0 + ISSUE_RUN_POLL_FAILURE_WINDOW_MS)

    await expect(
      takeOverUnconfirmedIssueRun(run.id, { by: { kind: "agent", id: "a1" }, reason: "auto" })
    ).rejects.toThrow(/Only a person/)
    await expect(takeOverUnconfirmedIssueRun(run.id, { by: HUMAN, reason: "   " })).rejects.toThrow(
      /reason is required/
    )

    const taken = await takeOverUnconfirmedIssueRun(run.id, {
      by: { kind: "human", id: "u-1", label: "Alice" },
      reason: "Confirmed process exited on host",
      now: t0 + 999_999,
    })
    expect(taken?.status).toBe("cancelled")
    expect(taken?.stopUnconfirmed).toBeUndefined()
    expect(taken?.takeover).toEqual({
      by: { kind: "human", id: "u-1", label: "Alice" },
      reason: "Confirmed process exited on host",
      at: t0 + 999_999,
    })
    expect((await getIssue(issue.id))!.status).toBe("todo")
    const events = await listIssueEvents({ issueId: issue.id })
    expect(events.find((event) => event.kind === "run_cancelled")?.payload).toMatchObject({
      kind: "run_cancelled",
      runId: run.id,
      takeover: true,
      by: { kind: "human", id: "u-1", label: "Alice" },
    })
  })

  it("refuses binding and cancels the engine item when a blocker is added during dispatch (P1-07)", async () => {
    const issue = await makeIssue()
    const blocker = await makeIssue({ title: "Must land first" })
    const registry = new IssueRunRegistry()
    let addBlockerOnce = true
    const adapter = fakeAdapter({
      start: async () => {
        if (addBlockerOnce) {
          addBlockerOnce = false
          await addIssueBlocker(issue.id, blocker.id, HUMAN)
        }
        return { targetId: "t-late-blocked", status: "running" }
      },
    })
    registry.register(adapter)

    await expect(
      startIssueRunOnce(
        {
          issueId: issue.id,
          adapterId: "fake",
          by: HUMAN,
          origin: "plugin",
          requestKey: "req-blocker-race",
        },
        registry
      )
    ).rejects.toMatchObject({ reason: "blocked", detail: blocker.identifier })

    expect((await getIssue(issue.id))!.status).toBe("todo")
    expect(adapter.cancels.map((r) => r.targetId)).toEqual(["t-late-blocked"])

    // Once the blocker is removed, the same requestKey can start cleanly.
    await removeIssueBlocker(issue.id, blocker.id, HUMAN)
    const retry = await startIssueRunOnce(
      {
        issueId: issue.id,
        adapterId: "fake",
        by: HUMAN,
        origin: "plugin",
        requestKey: "req-blocker-race",
      },
      registry
    )
    expect(retry.created).toBe(true)
    expect(retry.run.status).toBe("running")
  })

  it("keeps a refused dispatch holding the lock until its engine confirms the stop (P1-03, P1-07)", async () => {
    const issue = await makeIssue()
    const blocker = await makeIssue({ title: "Must land first" })
    const registry = new IssueRunRegistry()
    let cancelShouldFail = true
    let startCalls = 0
    const adapter = fakeAdapter({
      start: async () => {
        startCalls += 1
        if (startCalls === 1) await addIssueBlocker(issue.id, blocker.id, HUMAN)
        return { targetId: `t-${startCalls}`, targetRef: { taskId: "tk" }, status: "running" }
      },
      poll: async () => ({ status: "running" }),
      cancel: async (run) => {
        if (cancelShouldFail) throw new Error("engine unreachable")
        adapter.cancels.push(run)
      },
    })
    registry.register(adapter)
    const start = () =>
      startIssueRunOnce(
        {
          issueId: issue.id,
          adapterId: "fake",
          by: HUMAN,
          origin: "plugin",
          requestKey: "req-held",
        },
        registry
      )

    await expect(start()).rejects.toMatchObject({ reason: "blocked" })
    const [held] = await listIssueRuns({ issueId: issue.id, activeOnly: true })
    expect(held).toMatchObject({ status: "running", targetId: "t-1", targetRef: { taskId: "tk" } })
    expect(held!.stopUnconfirmed?.stopRequested).toEqual({
      reason: "issue became blocked while its engine was accepting the run",
      releaseRequestKey: true,
      dispatchRefused: true,
    })
    // The refused run never took the issue's column.
    expect((await getIssue(issue.id))!.status).toBe("todo")

    // The engine may still be working: no second run starts, even unblocked.
    await removeIssueBlocker(issue.id, blocker.id, HUMAN)
    await expect(
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    ).rejects.toMatchObject({ reason: "run-active" })
    expect(startCalls).toBe(1)

    // An engine that answers polls is not a confirmed stop.
    await reconcileIssueRuns(registry, Date.now() + ISSUE_RUN_STOP_RETRY_MS)
    expect((await getIssueRun(held!.id))!.stopUnconfirmed?.stopRequested).toBeDefined()
    expect((await getIssueRun(held!.id))!.status).toBe("running")

    cancelShouldFail = false
    expect(
      (await reconcileIssueRuns(registry, Date.now() + 2 * ISSUE_RUN_STOP_RETRY_MS)).settled
    ).toEqual([held!.id])
    const stopped = (await getIssueRun(held!.id))!
    expect(stopped.status).toBe("cancelled")
    expect(stopped.error).toBe("issue became blocked while its engine was accepting the run")
    expect(stopped.requestKey).toBeUndefined()
    expect(stopped.stopUnconfirmed).toBeUndefined()
    expect(adapter.cancels.map((r) => r.targetId)).toEqual(["t-1"])
    expect((await getIssue(issue.id))!.status).toBe("todo")

    // Confirmed stopped and the key released: the same request starts cleanly.
    const retry = await start()
    expect(retry.created).toBe(true)
    expect(retry.run.status).toBe("running")
  })

  it("keeps the issue locked when a refused start may still run, until the stop is confirmed", async () => {
    const issue = await makeIssue()
    const registry = new IssueRunRegistry()
    let engineReachable = false
    const adapter = fakeAdapter({
      start: async () => {
        throw new IssueRunStopUnconfirmedError(
          { targetId: "t-1", status: "queued" },
          new Error("start refused"),
          new Error("engine unreachable")
        )
      },
      cancel: async (run) => {
        if (!engineReachable) throw new Error("engine unreachable")
        adapter.cancels.push(run)
      },
    })
    registry.register(adapter)
    const start = () =>
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )

    await expect(start()).rejects.toThrow("start refused")
    const [held] = await listIssueRuns({ issueId: issue.id, activeOnly: true })
    expect(held).toMatchObject({
      targetId: "t-1",
      stopUnconfirmed: { stopRequested: { reason: "start refused", dispatchRefused: true } },
    })
    await expect(start()).rejects.toMatchObject({ reason: "run-active" })

    engineReachable = true
    expect(
      (await reconcileIssueRuns(registry, Date.now() + ISSUE_RUN_STOP_RETRY_MS)).settled
    ).toEqual([held!.id])
    expect(adapter.cancels.map((run) => run.targetId)).toEqual(["t-1"])
    expect((await getIssueRun(held!.id))!).toMatchObject({
      status: "cancelled",
      error: "start refused",
    })
    expect((await getIssue(issue.id))!.status).toBe("todo")
  })

  it("keeps a person's cancel requested when the engine answers polls again (P1-03)", async () => {
    const registry = new IssueRunRegistry()
    let cancelShouldFail = true
    let pollFails = true
    const adapter = fakeAdapter({
      poll: async () => {
        if (pollFails) throw new Error("poll boom")
        return { status: "running" }
      },
      cancel: async (run) => {
        if (cancelShouldFail) throw new Error("engine unreachable")
        adapter.cancels.push(run)
      },
    })
    registry.register(adapter)
    const { run, issue } = await running(registry)

    await expect(cancelIssueRun(run.id, registry)).rejects.toThrow("engine unreachable")
    expect((await getIssueRun(run.id))!.stopUnconfirmed).toMatchObject({
      reason: "stopping the engine failed: engine unreachable",
      stopRequested: {},
    })

    // Polls failing past the give-up window do not turn the request into a
    // `failed` give-up, and polls answering again do not drop it.
    const t0 = Date.now()
    for (let i = 0; i <= ISSUE_RUN_POLL_FAILURE_LIMIT; i += 1) {
      await reconcileIssueRuns(registry, t0 + i * ISSUE_RUN_POLL_FAILURE_WINDOW_MS)
    }
    pollFails = false
    await reconcileIssueRuns(registry, t0 + 10 * ISSUE_RUN_POLL_FAILURE_WINDOW_MS)
    const pending = (await getIssueRun(run.id))!
    expect(pending.status).toBe("running")
    expect(pending.stopUnconfirmed?.stopRequested).toEqual({})
    expect((await getIssue(issue.id))!.status).toBe("in_progress")

    cancelShouldFail = false
    expect(
      (await reconcileIssueRuns(registry, t0 + 11 * ISSUE_RUN_POLL_FAILURE_WINDOW_MS)).settled
    ).toEqual([run.id])
    expect((await getIssueRun(run.id))!.status).toBe("cancelled")
    expect((await getIssue(issue.id))!.status).toBe("todo")
  })

  it("settles a stop-requested run with the engine's own outcome when it finishes first", async () => {
    const registry = new IssueRunRegistry()
    let outcome: IssueRunPollResult = { status: "running" }
    registry.register(
      fakeAdapter({
        poll: async () => outcome,
        cancel: async () => {
          throw new Error("engine unreachable")
        },
      })
    )
    const { run, issue } = await running(registry)
    await expect(cancelIssueRun(run.id, registry)).rejects.toThrow("engine unreachable")
    outcome = { status: "succeeded", summary: "done before the stop landed" }
    expect((await reconcileIssueRuns(registry)).settled).toEqual([run.id])
    const settled = (await getIssueRun(run.id))!
    expect(settled.status).toBe("succeeded")
    expect(settled.stopUnconfirmed).toBeUndefined()
    expect((await getIssue(issue.id))!.status).toBe("in_review")
  })

  it("T005 keeps legacy unbound claims locked after timeout until a person verifies the stop", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter({ pollResult: { status: "failed", error: "never asked" } })
    registry.register(adapter)
    const issue = await makeIssue()
    const claim = await claimIssueRun({
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      by: HUMAN,
      now: 1_000,
    })
    const fresh = await reconcileIssueRuns(registry, 1_000 + ISSUE_RUN_DISPATCH_STALE_MS)
    expect(fresh).toMatchObject({ polled: 0, settled: [] })
    expect((await getIssueRun(claim.id))!.status).toBe("queued")

    const stale = await reconcileIssueRuns(registry, 1_001 + ISSUE_RUN_DISPATCH_STALE_MS)
    expect(stale).toMatchObject({ polled: 0, settled: [] })
    expect(await getIssueRun(claim.id)).toMatchObject({
      status: "queued",
      stopUnconfirmed: { stopRequested: { dispatchRefused: true } },
    })
    await expect(
      startIssueRun({ issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" }, registry)
    ).rejects.toMatchObject({ reason: "run-active" })
    await expect(
      takeOverUnconfirmedIssueRun(claim.id, { by: HUMAN, reason: "Verified engine stopped" })
    ).resolves.toMatchObject({ status: "cancelled" })
    expect((await getIssue(issue.id))!.status).toBe("todo")
  })

  it("reconcile marks a queued run running when its engine picked it up", async () => {
    const registry = new IssueRunRegistry()
    registry.register(
      fakeAdapter({
        start: async () => ({ targetId: "t-1", status: "queued" }),
        pollResult: { status: "running" },
      })
    )
    const { run } = await running(registry)
    expect(run.status).toBe("queued")
    const result = await reconcileIssueRuns(registry)
    expect(result).toMatchObject({ polled: 1, settled: [] })
    expect((await getIssueRun(run.id))!.status).toBe("running")
  })

  it("T005 keeps the lock until a missing adapter reports a terminal result", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const { run, issue } = await running(registry)
    registry.unregister("fake")
    const result = await reconcileIssueRuns(registry)
    expect(result.settled).toEqual([])
    expect(result.errored.map((e) => e.runId)).toEqual([run.id])
    expect(await getIssueRun(run.id)).toMatchObject({
      status: "running",
      stopUnconfirmed: { reason: expect.stringMatching(/not registered/) },
    })
    expect((await getIssue(issue.id))!.status).toBe("in_progress")
    registry.register(fakeAdapter({ pollResult: { status: "failed", error: "engine stopped" } }))
    expect((await reconcileIssueRuns(registry)).settled).toEqual([run.id])
    const settled = (await getIssueRun(run.id))!
    expect(settled.status).toBe("failed")
    expect(settled.error).toBe("engine stopped")
    expect((await getIssue(issue.id))!.status).toBe("in_review")
  })

  it("cancelIssueRun asks the adapter to cancel, then settles cancelled", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter()
    registry.register(adapter)
    const { run, issue } = await running(registry)
    const settled = await cancelIssueRun(run.id, registry)
    expect(settled?.status).toBe("cancelled")
    expect(adapter.cancels.map((r) => r.id)).toEqual([run.id])
    expect((await getIssue(issue.id))!.status).toBe("todo")
    expect(await cancelIssueRun(run.id, registry)).toBeUndefined()
    expect(await cancelIssueRun("missing", registry)).toBeUndefined()
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((e) => e.kind)
    expect(kinds).toContain("run_cancelled")
    expect(kinds).not.toContain("run_failed")
  })

  it("keeps what a run handed over while its stop was on the way", async () => {
    const registry = new IssueRunRegistry()
    let finished = false
    const adapter = fakeAdapter({
      poll: async () => (finished ? { status: "succeeded", summary: "Done in time" } : null),
      cancel: async () => {
        finished = true
      },
    })
    registry.register(adapter)
    const { run, issue } = await running(registry)
    await expect(cancelIssueRun(run.id, registry)).resolves.toMatchObject({
      status: "succeeded",
      summary: "Done in time",
    })
    expect((await getIssue(issue.id))!.status).toBe("in_review")
  })

  it("settles as cancelled when the engine cannot be read after it stopped", async () => {
    const registry = new IssueRunRegistry()
    let stopped = false
    registry.register(
      fakeAdapter({
        poll: async () => {
          if (stopped) throw new Error("engine row is gone")
          return null
        },
        cancel: async () => {
          stopped = true
        },
      })
    )
    const { run, issue } = await running(registry)
    await expect(cancelIssueRun(run.id, registry)).resolves.toMatchObject({ status: "cancelled" })
    expect((await getIssue(issue.id))!.status).toBe("todo")
  })

  it("T005 keeps a cancellation pending when a legacy dispatch never answers", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter()
    registry.register(adapter)
    const issue = await makeIssue()
    const claim = await claimIssueRun({
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      by: HUMAN,
      now: 1_000,
    })
    expect(await cancelIssueRun(claim.id, registry, 2_000)).toMatchObject({
      status: "queued",
      stopUnconfirmed: { reason: CANCEL_AWAITING_ENGINE, stopRequested: { dispatchRefused: true } },
    })
    expect(adapter.cancels).toEqual([])
    // Asking again changes nothing about the request.
    expect(await cancelIssueRun(claim.id, registry, 3_000)).toMatchObject({ status: "queued" })

    const fresh = await reconcileIssueRuns(registry, 1_000 + ISSUE_RUN_DISPATCH_STALE_MS)
    expect(fresh.settled).toEqual([])
    const stale = await reconcileIssueRuns(registry, 1_001 + ISSUE_RUN_DISPATCH_STALE_MS)
    expect(stale.settled).toEqual([])
    expect(await getIssueRun(claim.id)).toMatchObject({
      status: "queued",
      stopUnconfirmed: { stopRequested: { dispatchRefused: true } },
    })
    await takeOverUnconfirmedIssueRun(claim.id, { by: HUMAN, reason: "Verified engine stopped" })
    const settled = (await getIssueRun(claim.id))!
    expect(settled.status).toBe("cancelled")
    expect(settled.stopUnconfirmed).toBeUndefined()
    expect(adapter.cancels).toEqual([])
    expect((await getIssue(issue.id))!.status).toBe("todo")
  })

  it("cancelIssueRun keeps the run active when the engine refuses to cancel", async () => {
    const registry = new IssueRunRegistry()
    registry.register(
      fakeAdapter({
        cancel: async () => {
          throw new Error("engine unreachable")
        },
      })
    )
    const { run, issue } = await running(registry)
    await expect(cancelIssueRun(run.id, registry)).rejects.toThrow("engine unreachable")
    expect((await getIssueRun(run.id))!.status).toBe("running")
    expect((await getIssue(issue.id))!.status).toBe("in_progress")
  })

  it("T005 keeps a requested stop until an adapter without cancel confirms by poll", async () => {
    const registry = new IssueRunRegistry()
    let live = true
    const adapter = fakeAdapter({ poll: async () => (live ? null : { status: "cancelled" }) })
    delete adapter.cancel
    registry.register(adapter)
    const { run } = await running(registry)
    const stop = await cancelIssueRun(run.id, registry)
    expect(stop).toMatchObject({ status: "running", stopUnconfirmed: { stopRequested: {} } })
    const retryAt = Date.now() + ISSUE_RUN_STOP_RETRY_MS + 1
    expect((await reconcileIssueRuns(registry, retryAt)).settled).toEqual([])
    live = false
    expect((await reconcileIssueRuns(registry, retryAt + 1)).settled).toEqual([run.id])
    expect((await getIssueRun(run.id))!.status).toBe("cancelled")
  })
})

describe("wakeup support", () => {
  it("passes the brief and the lineage through to the adapter", async () => {
    const registry = new IssueRunRegistry()
    const contexts: unknown[] = []
    registry.register(
      fakeAdapter({
        start: async (_target, ctx) => {
          contexts.push(ctx)
          return { targetId: "t-1", status: "running" }
        },
      })
    )
    const issue = await makeIssue()
    const wakeup = { taskId: "wk", chain: ["wk"], statusBefore: "todo" as const, periodic: true }
    await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup", brief: "B", wakeup },
      registry
    )
    expect(contexts[0]).toMatchObject({ origin: "wakeup", brief: "B", wakeup })
    // The claim, not the adapter, stores the lineage now.
    const [row] = await listIssueRuns({ issueId: issue.id })
    expect(row.wakeup).toEqual(wakeup)
    expect(contexts[0]).toMatchObject({ runId: row.id })
    // The dispatch moved the issue; no person did, whoever wrote the rule.
    const moved = (await listIssueEvents({ issueId: issue.id })).filter(
      (event) => event.kind === "status_changed"
    )
    expect(moved.map((event) => event.payload)).toEqual([
      expect.objectContaining({ to: "in_progress", by: expect.objectContaining({ id: "wk" }) }),
    ])
  })

  it("names sessions only for an active run whose adapter can", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter({ sessionIds: async () => ["s2", "s1"] }))
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(await issueRunSessionIds(run, registry)).toEqual(["s2", "s1"])
    expect(await issueRunSessionIds({ ...run, status: "succeeded" }, registry)).toEqual([])
    expect(await issueRunSessionIds({ ...run, adapterId: "gone" }, registry)).toEqual([])
  })

  it("steers the newest session, and reports false instead of throwing", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter({ sessionIds: async () => ["s2", "s1"] }))
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    const steer = jest.fn(async () => true)
    expect(await steerIssueRun(run, "hi", { registry, steer })).toBe(true)
    expect(steer).toHaveBeenCalledWith("s2", "hi", "person")
    // A wakeup's brief is a derived input (ADR-0252 §5).
    expect(await steerIssueRun(run, "brief", { registry, steer, origin: "derived" })).toBe(true)
    expect(steer).toHaveBeenLastCalledWith("s2", "brief", "derived")
    expect(await steerIssueRun(run, "hi", { registry, steer: async () => false })).toBe(false)
    const refuse = jest.fn(async (): Promise<boolean> => {
      throw new Error("PII")
    })
    expect(await steerIssueRun(run, "hi", { registry, steer: refuse })).toBe(false)

    const bare = new IssueRunRegistry()
    bare.register(fakeAdapter())
    expect(await steerIssueRun(run, "hi", { registry: bare, steer })).toBe(false)
  })

  it("steers an adapter with a run-level steerTarget (Squad durable steer, P2-02)", async () => {
    const registry = new IssueRunRegistry()
    registry.register(
      fakeAdapter({
        steerTarget: async () => ({ runId: "execution:team:run_team_1" }),
      })
    )
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(await canSteerIssueRun(run, registry)).toBe(true)
    const steerTarget = jest.fn(async () => true)
    expect(await steerIssueRun(run, "focus on tests", { registry, steerTarget })).toBe(true)
    expect(steerTarget).toHaveBeenCalledWith(
      { runId: "execution:team:run_team_1" },
      "focus on tests",
      "person"
    )
  })

  it("checks in a periodic wakeup run: settles with the note and hands the issue back", async () => {
    const issue = await makeIssue({ status: "backlog" })
    const run = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
      wakeup: { taskId: "wk", chain: ["wk"], statusBefore: "backlog", periodic: true },
    })
    const { applyRuntimeIssueStatus } = await import("@/lib/db/issues")
    await applyRuntimeIssueStatus(issue.id, "in_progress", HUMAN)

    const result = await checkInIssueRun(run.id, "nothing to do")
    expect(result).toMatchObject({
      status: "checked-in",
      run: { status: "succeeded", summary: "nothing to do" },
    })
    expect((await getIssue(issue.id))!.status).toBe("backlog")
    const kinds = (await listIssueEvents({ issueId: issue.id })).map((event) => event.kind)
    expect(kinds).toContain("run_checked_in")
    expect(kinds).not.toContain("run_succeeded")
    expect(await checkInIssueRun(run.id, "again")).toEqual({
      status: "refused",
      reason: "not-active",
    })
  })

  it("hands back to the run's own statusBefore, preferring it over the wakeup's", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const issue = await makeIssue({ status: "in_review" })
    const run = await startIssueRun(
      {
        issueId: issue.id,
        adapterId: "fake",
        by: HUMAN,
        origin: "wakeup",
        wakeup: { taskId: "wk", chain: ["wk"], statusBefore: "todo", periodic: true },
      },
      registry
    )
    expect(run.statusBefore).toBe("in_review")
    await checkInIssueRun(run.id, "quiet")
    expect((await getIssue(issue.id))!.status).toBe("in_review")
  })

  it("refuses to check in a run no periodic wakeup started", async () => {
    const issue = await makeIssue()
    const plain = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
    })
    expect(await checkInIssueRun(plain.id, "x")).toEqual({
      status: "refused",
      reason: "not-periodic-wakeup",
    })
    expect(await checkInIssueRun("missing", "x")).toEqual({
      status: "refused",
      reason: "not-found",
    })
  })

  it("leaves an issue a person moved meanwhile where they put it", async () => {
    const issue = await makeIssue()
    const run = await claimIssueRun({
      status: "running",
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      by: HUMAN,
      wakeup: { taskId: "wk", chain: ["wk"], statusBefore: "todo", periodic: true },
    })
    const { getDb } = await import("@/lib/db/schema")
    await getDb().issues.update(issue.id, { status: "in_review", statusCategory: "started" })
    await checkInIssueRun(run.id, "ok")
    expect((await getIssue(issue.id))!.status).toBe("in_review")
  })
})

describe("repairStrandedIssues", () => {
  async function strand(
    issueStatus: "todo" | "backlog",
    settle: Parameters<typeof settleIssueRun>[1]
  ) {
    const { applyRuntimeIssueStatus } = await import("@/lib/db/issues")
    const issue = await makeIssue({ status: issueStatus })
    const run = await claimIssueRun({
      issueId: issue.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      targetId: "t",
      status: "running",
      by: HUMAN,
      now: Date.now() - 1_000,
    })
    const { bindIssueRunDispatch } = await import("@/lib/db/issue-runs")
    await bindIssueRunDispatch(run.id, { targetId: "t", status: "running" }, issueStatus)
    await applyRuntimeIssueStatus(issue.id, "in_progress", HUMAN)
    // The pre-atomic settle: the row settles, the window closes before the issue moves.
    await settleIssueRun(run.id, settle)
    return issue
  }

  it("finishes what an interrupted settle left: review for an outcome, hand-back for a cancel", async () => {
    const succeeded = await strand("todo", { status: "succeeded" })
    const failed = await strand("todo", { status: "failed", error: "boom" })
    const cancelled = await strand("backlog", { status: "cancelled" })
    const checkedIn = await strand("backlog", { status: "succeeded", mode: "checkin", note: "q" })
    const result = await repairStrandedIssues()
    expect(new Set(result.repaired)).toEqual(
      new Set([succeeded.id, failed.id, cancelled.id, checkedIn.id])
    )
    expect((await getIssue(succeeded.id))!.status).toBe("in_review")
    expect((await getIssue(failed.id))!.status).toBe("in_review")
    expect((await getIssue(cancelled.id))!.status).toBe("backlog")
    expect((await getIssue(checkedIn.id))!.status).toBe("backlog")
    expect((await repairStrandedIssues()).repaired).toEqual([])
  })

  it("leaves alone an issue a person put in in_progress, an active run, and a claim that never bound", async () => {
    const { moveIssue } = await import("@/lib/db/issues")
    const byHand = await makeIssue()
    await moveIssue({ id: byHand.id, to: "in_progress", by: HUMAN })

    const afterRun = await strand("todo", { status: "succeeded" })
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    // Settled properly, then a person moved it back into in_progress.
    const { getDb } = await import("@/lib/db/schema")
    await getDb().issues.update(afterRun.id, { status: "in_review", statusCategory: "started" })
    await new Promise((resolve) => setTimeout(resolve, 2))
    await moveIssue({ id: afterRun.id, to: "in_progress", by: HUMAN })

    const active = await makeIssue()
    await startIssueRun(
      { issueId: active.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )

    const unbound = await makeIssue()
    await moveIssue({ id: unbound.id, to: "in_progress", by: HUMAN })
    const claim = await claimIssueRun({
      issueId: unbound.id,
      projectId: "w1",
      adapterId: "fake",
      kind: "agent-task",
      by: HUMAN,
    })
    await settleIssueRun(claim.id, { status: "failed", error: "refused" })

    expect((await repairStrandedIssues()).repaired).toEqual([])
    for (const issue of [byHand, afterRun, active, unbound]) {
      expect((await getIssue(issue.id))!.status).toBe("in_progress")
    }
  })
})

it("preserves Host credential proof for adapter availability and dispatch without inferring it from origin", async () => {
  const registry = new IssueRunRegistry()
  const adapter = fakeAdapter({
    canRun: async (target) =>
      target.credentialContext?.localAuthorization === LOCAL_PERSON_RUN
        ? { ok: true }
        : { ok: false, reason: "no-github-account" },
  })
  registry.register(adapter)
  const issue = await makeIssue()
  expect((await listIssueRunOptions(issue.id, registry))[0].verdict.ok).toBe(false)
  const credentialContext = { localAuthorization: LOCAL_PERSON_RUN } as const
  expect(
    (await listIssueRunOptions(issue.id, registry, "interactive", credentialContext))[0].verdict.ok
  ).toBe(true)
  await startIssueRun(
    { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive", credentialContext },
    registry
  )
  expect(adapter.starts[0].credentialContext).toBe(credentialContext)
})

describe("pause and close races during derived dispatch", () => {
  it.each([
    ["paused", "project-paused"],
    ["completed", "project-closed"],
    ["canceled", "project-closed"],
  ] as const)(
    "refuses a derived run before engine start when the project becomes %s during canRun",
    async (status, reason) => {
      const registry = new IssueRunRegistry()
      const adapter = fakeAdapter({
        canRun: async () => {
          await updateIssueProject(projectId, { status })
          return { ok: true }
        },
      })
      registry.register(adapter)
      const issue = await makeIssue()
      await expect(
        startIssueRun(
          { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "wakeup" },
          registry
        )
      ).rejects.toMatchObject({ reason })
      expect(adapter.starts).toHaveLength(0)
      expect(await listIssueRuns({ issueId: issue.id })).toEqual([])
      expect((await getIssue(issue.id))!.status).toBe("todo")
    }
  )

  it.each([
    ["paused", "project-paused"],
    ["completed", "project-closed"],
    ["canceled", "project-closed"],
  ] as const)(
    "cancels the engine item, refuses, and preserves requestKey when the project becomes %s during start",
    async (status, reason) => {
      const registry = new IssueRunRegistry()
      let pauseOnce = true
      const adapter = fakeAdapter({
        start: async (target) => {
          adapter.starts.push(target)
          if (pauseOnce) {
            pauseOnce = false
            await updateIssueProject(projectId, { status })
          }
          return { targetId: `engine-${adapter.starts.length}`, status: "running" }
        },
      })
      registry.register(adapter)
      const issue = await makeIssue()

      await expect(
        startIssueRunOnce(
          {
            issueId: issue.id,
            adapterId: "fake",
            by: HUMAN,
            origin: "plugin",
            requestKey: "delivery:attempt:1",
          },
          registry
        )
      ).rejects.toMatchObject({ reason })

      expect(adapter.cancels).toHaveLength(1)
      expect(adapter.cancels[0]).toMatchObject({ targetId: "engine-1" })
      expect((await getIssue(issue.id))!.status).toBe("todo")
      expect(await listIssueRuns({ issueId: issue.id, activeOnly: true })).toEqual([])

      // Reopening the project lets the same requestKey dispatch cleanly.
      await updateIssueProject(projectId, { status: "in_progress" })
      const resumed = await startIssueRunOnce(
        {
          issueId: issue.id,
          adapterId: "fake",
          by: HUMAN,
          origin: "plugin",
          requestKey: "delivery:attempt:1",
        },
        registry
      )
      expect(resumed.created).toBe(true)
      expect(resumed.run.status).toBe("running")
      expect((await getIssue(issue.id))!.status).toBe("in_progress")
    }
  )

  it("still lets a named interactive run bind when the project pauses during canRun or start", async () => {
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter({
      canRun: async () => {
        await updateIssueProject(projectId, { status: "paused" })
        return { ok: true }
      },
    })
    registry.register(adapter)
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(run.status).toBe("running")
    expect(adapter.starts).toHaveLength(1)
    expect(adapter.cancels).toHaveLength(0)
  })

  it("still returns the existing run for a duplicate requestKey when the project pauses during canRun", async () => {
    const registry = new IssueRunRegistry()
    let releaseCanRun!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseCanRun = resolve
    })
    let calls = 0
    const adapter = fakeAdapter({
      canRun: async () => {
        calls += 1
        if (calls === 2) await gate
        return { ok: true }
      },
    })
    registry.register(adapter)
    const issue = await makeIssue()

    // Start two concurrent calls with the same requestKey: call 1 claims and
    // settles, then the project pauses while call 2 is still in canRun.
    const firstPromise = startIssueRunOnce(
      {
        issueId: issue.id,
        adapterId: "fake",
        by: HUMAN,
        origin: "plugin",
        requestKey: "dup-key",
      },
      registry
    )
    const secondPromise = startIssueRunOnce(
      {
        issueId: issue.id,
        adapterId: "fake",
        by: HUMAN,
        origin: "plugin",
        requestKey: "dup-key",
      },
      registry
    )
    const first = await firstPromise
    await settleIssueRun(first.run.id, { status: "succeeded" })
    await updateIssueProject(projectId, { status: "paused" })
    releaseCanRun()

    const second = await secondPromise
    expect(second.created).toBe(false)
    expect(second.run.id).toBe(first.run.id)
  })

  it("keeps a persisted stopUnconfirmed lock intact if reconcile runs before its adapter registers (R1-H5)", async () => {
    const registry = new IssueRunRegistry()
    registry.register(
      fakeAdapter({
        cancel: async () => {
          throw new Error("unreachable")
        },
      })
    )
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    await expect(cancelIssueRun(run.id, registry)).rejects.toThrow("unreachable")

    // Reconcile against an empty registry (simulating reload before deferred adapter boot).
    const emptyRegistry = new IssueRunRegistry()
    const pass = await reconcileIssueRuns(emptyRegistry)
    expect(pass.settled).toEqual([])
    expect(pass.errored.map((e) => e.runId)).toEqual([run.id])
    expect((await getIssueRun(run.id))?.status).toBe("running")
    expect((await getIssueRun(run.id))?.stopUnconfirmed).toBeDefined()
  })

  it("refuses transactional settle with a stale stop key once stopUnconfirmed is gone (R1-M3)", async () => {
    const registry = new IssueRunRegistry()
    registry.register(fakeAdapter())
    const issue = await makeIssue()
    const run = await startIssueRun(
      { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
      registry
    )
    expect(
      await settleIssueRun(run.id, {
        status: "cancelled",
        reason: "stale takeover",
        expectedStopKey: "prior-stop",
      })
    ).toBeUndefined()
    expect((await getIssueRun(run.id))?.status).toBe("running")
  })
})

describe("a dispatch refused after its engine accepted it", () => {
  /** Blocks the issue while the engine accepts; the stop never confirms. */
  async function refusedDispatch(poll: IssueRunAdapter["poll"]) {
    const issue = await makeIssue()
    const blocker = await makeIssue({ title: "b" })
    const registry = new IssueRunRegistry()
    let blockOnStart = true
    registry.register(
      fakeAdapter({
        start: async () => {
          if (blockOnStart) await addIssueBlocker(issue.id, blocker.id, HUMAN)
          return { targetId: `t-${blockOnStart ? 1 : 2}`, status: "running" }
        },
        cancel: async () => {
          throw new Error("engine unreachable")
        },
        poll,
      })
    )
    const start = () =>
      startIssueRunOnce(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive", requestKey: "k" },
        registry
      )
    await expect(start()).rejects.toMatchObject({ reason: "blocked" })
    const unblock = async () => {
      await removeIssueBlocker(issue.id, blocker.id, HUMAN)
      blockOnStart = false
    }
    return { issue, registry, start, unblock }
  }

  it("settles as the refusal when the engine later reports success, and the same key starts again", async () => {
    const { issue, registry, start, unblock } = await refusedDispatch(async () => ({
      status: "succeeded",
      summary: "done anyway",
    }))
    await reconcileIssueRuns(registry)

    const [refused] = await listIssueRuns({ issueId: issue.id })
    expect(refused).toMatchObject({
      status: "cancelled",
      error: "issue became blocked while its engine was accepting the run",
    })
    expect(refused!.requestKey).toBeUndefined()
    expect((await getIssue(issue.id))?.status).toBe("todo")

    await unblock()
    await expect(start()).resolves.toMatchObject({ created: true, run: { targetId: "t-2" } })
  })

  it("records the stop with the bind, so a poll during the stop cannot admit it", async () => {
    const issue = await makeIssue()
    const blocker = await makeIssue({ title: "b" })
    const registry = new IssueRunRegistry()
    let seen: IssueRun | undefined
    registry.register(
      fakeAdapter({
        start: async () => {
          await addIssueBlocker(issue.id, blocker.id, HUMAN)
          return { targetId: "t-1", status: "running" }
        },
        cancel: async (run) => {
          seen = await getIssueRun(run.id)
        },
      })
    )
    await expect(
      startIssueRun(
        { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
        registry
      )
    ).rejects.toMatchObject({ reason: "blocked" })
    expect(seen).toMatchObject({
      status: "running",
      stopUnconfirmed: { stopRequested: { dispatchRefused: true, releaseRequestKey: true } },
    })
  })
})

describe("a run prepared from an older issue", () => {
  const AGENT_A: IssueActor = { kind: "agent", id: "char-1" }
  const AGENT_B: IssueActor = { kind: "agent", id: "char-2" }

  it("is refused at the claim when the issue changed hands while eligibility was checked", async () => {
    const issue = await makeIssue({ assignee: AGENT_A })
    const inputDigest = issueRunInputDigest((await loadIssueRunTarget(issue.id))!)
    const registry = new IssueRunRegistry()
    const adapter = fakeAdapter({
      canRun: async () => {
        await setIssueAssignee(issue.id, AGENT_B, HUMAN)
        return { ok: true }
      },
    })
    registry.register(adapter)
    const input = {
      issueId: issue.id,
      adapterId: "fake",
      by: HUMAN,
      origin: "plugin" as const,
      brief: "the plan approved for char-1",
      requestKey: "k",
    }
    await expect(startIssueRunOnce({ ...input, inputDigest }, registry)).rejects.toBeInstanceOf(
      IssueRunInputChangedError
    )
    expect(adapter.starts).toEqual([])
    expect(await listIssueRuns({ issueId: issue.id })).toEqual([])

    // Read again, the same key starts for the new executor.
    const fresh = issueRunInputDigest((await loadIssueRunTarget(issue.id))!)
    await expect(
      startIssueRunOnce({ ...input, inputDigest: fresh }, registry)
    ).resolves.toMatchObject({ created: true })
    expect(adapter.starts[0]?.issue.assignee).toEqual(AGENT_B)
  })

  it("ignores edits an engine is not started on", async () => {
    const issue = await makeIssue({ assignee: AGENT_A })
    const before = issueRunInputDigest((await loadIssueRunTarget(issue.id))!)
    await moveIssue({ id: issue.id, to: "backlog", by: HUMAN })
    expect(issueRunInputDigest((await loadIssueRunTarget(issue.id))!)).toBe(before)
    await updateIssue(issue.id, { description: "more" }, HUMAN)
    expect(issueRunInputDigest((await loadIssueRunTarget(issue.id))!)).not.toBe(before)
  })
})

it("sends an unconfirmed stop again at its own pace, however often a pass runs", async () => {
  const issue = await makeIssue()
  const registry = new IssueRunRegistry()
  const cancel = jest.fn(async () => {
    throw new Error("engine unreachable")
  })
  let ended = false
  registry.register(
    fakeAdapter({
      cancel,
      poll: async () => (ended ? { status: "cancelled" } : { status: "running" }),
    })
  )
  const run = await startIssueRun(
    { issueId: issue.id, adapterId: "fake", by: HUMAN, origin: "interactive" },
    registry
  )
  const t0 = run.startedAt
  await expect(cancelIssueRun(run.id, registry, t0)).rejects.toThrow("unreachable")

  // Ten minutes of a busy Squad elsewhere: a pass every five seconds.
  const minutes = 10
  for (let at = 5_000; at <= minutes * 60_000; at += 5_000)
    await reconcileIssueRuns(registry, t0 + at)
  expect(cancel.mock.calls.length).toBeLessThanOrEqual(
    1 + (minutes * 60_000) / ISSUE_RUN_STOP_RETRY_MS
  )
  expect((await getIssueRun(run.id))!.stopUnconfirmed).toBeDefined()

  // The engine reporting its end settles at once, without waiting for a retry.
  ended = true
  const settled = await reconcileIssueRuns(registry, t0 + minutes * 60_000 + 1)
  expect(settled.settled).toEqual([run.id])
})
