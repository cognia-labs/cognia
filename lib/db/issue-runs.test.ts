/**
 * @jest-environment jsdom
 */

import type { IssueActor } from "@cognia/plugin-contract/types/issues/index"
import { activateAccountDatabase, clearAccountDatabaseSelection, getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { createIssueProject, deleteIssueProject } from "./issue-projects"
import { createIssue, deleteIssue, getIssue, holdIssueCompletion } from "./issues"
import { listIssueEvents } from "./issue-events"
import {
  acceptIssueDeliverable,
  bindIssueRunDispatch,
  claimIssueRun,
  isUnboundIssueRun,
  issueRunStopKey,
  IssueRunActiveError,
  IssueRunRequestKeyError,
  deleteIssueRuns,
  deleteIssueRunsForIssues,
  findIssueRunByRequestKey,
  getIssueRun,
  getIssueRunByTarget,
  hasActiveIssueRun,
  linkIssueRunArtifact,
  listActiveIssueRunIssueIds,
  listIssueRuns,
  mapIssueRunsByTarget,
  markIssueRunRunning,
  markIssueRunStopUnconfirmed,
  recordIssueRunExecution,
  settleIssueRun,
} from "./issue-runs"
import { createDeliveryReceipt } from "@/lib/issues/deliverables"

it("keeps versions of the same URL and confirms only the selected receipt, idempotently", async () => {
  const run = await start()
  const href = "https://example.com/report"
  const first = createDeliveryReceipt(href, { externalVersion: "commit:1" })
  const second = createDeliveryReceipt(href, { externalVersion: "commit:2" })
  for (const delivery of [first, first, second])
    await linkIssueRunArtifact(run.id, { href, label: "Report", deliverable: true, delivery })
  expect((await getIssueRun(run.id))?.artifacts).toHaveLength(2)
  await expect(acceptIssueDeliverable(run.id, first.id, second.digest)).rejects.toThrow(
    "version changed"
  )
  expect(await acceptIssueDeliverable(run.id, first.id, first.digest, 123)).toBe(123)
  expect(await acceptIssueDeliverable(run.id, first.id, first.digest, 456)).toBe(123)
  expect((await getIssueRun(run.id))?.artifacts.map((row) => row.delivery?.acceptedAt)).toEqual([
    123,
    undefined,
  ])
  expect((await kindsOf(issueId)).filter((kind) => kind === "deliverable_accepted")).toHaveLength(1)
  await expect(
    linkIssueRunArtifact(run.id, { href, label: "forged", delivery: { ...second, acceptedAt: 1 } })
  ).rejects.toThrow("Invalid delivery")
  await expect(
    settleIssueRun(run.id, {
      status: "succeeded",
      artifacts: [
        {
          href: "https://example.com/other",
          label: "forged",
          delivery: { ...second, acceptedAt: 1 },
        },
      ],
    })
  ).rejects.toThrow("Invalid delivery")
  expect((await getIssueRun(run.id))?.status).toBe("running")
})

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(dbFixture.restore)
afterAll(dbFixture.dispose)

const HUMAN: IssueActor = { kind: "human" }

let projectId: string
let issueId: string

beforeEach(async () => {
  projectId = (await createIssueProject({ projectId: "w1", name: "Mercury", key: "MERC" })).id
  issueId = (
    await createIssue({ projectId: "w1", issueProjectId: projectId, title: "x", createdBy: HUMAN })
  ).id
})

/** A bound, running claim on `issueId` (or `over.issueId`). */
function start(over: Partial<Parameters<typeof claimIssueRun>[0]> = {}) {
  return claimIssueRun({
    issueId,
    projectId: "w1",
    adapterId: "agent-task",
    kind: "agent-task",
    targetId: "agent-task:1",
    status: "running",
    by: HUMAN,
    ...over,
  })
}

/** A fresh issue in the same container, for tests that need several active runs. */
async function anotherIssue(title = "y"): Promise<string> {
  return (
    await createIssue({ projectId: "w1", issueProjectId: projectId, title, createdBy: HUMAN })
  ).id
}

describe("acceptance and the completion hold (ADR-0264 §2)", () => {
  const ROOT = "execution:delegation:d1"
  const AGENT: IssueActor = { kind: "agent", id: "plugin:agentic-delivery" }

  async function deliver(run: { id: string }) {
    const href = "https://example.com/pr/1"
    const receipt = createDeliveryReceipt(href, { externalVersion: "commit:abc" })
    await linkIssueRunArtifact(run.id, { href, label: "PR", deliverable: true, delivery: receipt })
    return receipt
  }

  it("marks the hold accepted by the deciding actor for a run started under it", async () => {
    await holdIssueCompletion(issueId, { rootRunId: ROOT, profile: "merged" }, 0)
    const run = await start()
    const receipt = await deliver(run)
    expect(await acceptIssueDeliverable(run.id, receipt.id, receipt.digest, 5_000, AGENT)).toBe(
      5_000
    )
    expect((await getIssue(issueId))!.completionHold?.accepted).toEqual({
      at: 5_000,
      by: AGENT,
      runId: run.id,
      deliveryId: receipt.id,
      digest: receipt.digest,
    })
    const accepted = (await listIssueEvents({ issueId })).find(
      (event) => event.kind === "deliverable_accepted"
    )
    expect(accepted?.payload).toMatchObject({ by: AGENT })
  })

  it("keeps a person as the default deciding actor", async () => {
    const run = await start()
    const receipt = await deliver(run)
    await acceptIssueDeliverable(run.id, receipt.id, receipt.digest, 5_000)
    const accepted = (await listIssueEvents({ issueId })).find(
      (event) => event.kind === "deliverable_accepted"
    )
    expect(accepted?.payload).toMatchObject({ by: HUMAN })
  })

  it("does not let a run from before the hold satisfy it", async () => {
    const run = await start()
    await holdIssueCompletion(issueId, { rootRunId: ROOT, profile: "merged" }, Date.now() + 60_000)
    const receipt = await deliver(run)
    await acceptIssueDeliverable(run.id, receipt.id, receipt.digest, Date.now() + 120_000)
    expect((await getIssue(issueId))!.completionHold?.accepted).toBeUndefined()
  })
})

async function kindsOf(id: string) {
  return (await listIssueEvents({ issueId: id })).map((e) => e.kind)
}

describe("claimIssueRun", () => {
  it("stores a wakeup's lineage on the row", async () => {
    const wakeup = {
      taskId: "wk1",
      chain: ["wk0", "wk1"],
      statusBefore: "todo" as const,
      periodic: true,
    }
    const run = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
      wakeup,
    })
    expect((await getIssueRun(run.id))!.wakeup).toEqual(wakeup)
    // The row keeps whose authority it runs under; the trail says who acted.
    expect((await getIssueRun(run.id))!.by).toEqual(HUMAN)
    const started = (await listIssueEvents({ issueId })).find((e) => e.kind === "run_started")
    expect(started!.payload).toMatchObject({ by: { kind: "agent", id: "wk1" } })
  })

  it("T005 rolls back both the pending claim and its event after revocation during insert", async () => {
    const table = getDb().issueRuns
    const switchAccount = () => {
      activateAccountDatabase("switch-during-claim")
      clearAccountDatabaseSelection()
    }
    table.hook("creating", switchAccount)
    let error: unknown
    try {
      await claimIssueRun({
        issueId,
        projectId: "w1",
        adapterId: "fake",
        kind: "agent-task",
        by: HUMAN,
        pendingDispatchId: "pending",
      })
    } catch (cause) {
      error = cause
    } finally {
      table.hook("creating").unsubscribe(switchAccount)
    }
    expect((await listIssueEvents({ issueId })).map((event) => event.kind)).not.toContain(
      "run_started"
    )
    expect(await listIssueRuns({ issueId })).toEqual([])
    expect(error).toMatchObject({ code: "database_scope_changed" })
  })

  it("T005 preserves dispatch intent until binding or settlement", async () => {
    const input = {
      issueId,
      projectId: "w",
      adapterId: "fake",
      kind: "agent-task" as const,
      by: { kind: "human" as const },
      pendingDispatchId: "first",
    }
    const run = await claimIssueRun(input)
    expect(await getIssueRun(run.id)).toMatchObject({ pendingDispatchId: "first", targetId: "" })
    const bound = await bindIssueRunDispatch(
      run.id,
      { targetId: "accepted", status: "running" },
      "todo"
    )
    expect(bound).not.toHaveProperty("pendingDispatchId")
    await settleIssueRun(run.id, { status: "succeeded" })
    const other = await claimIssueRun({ ...input, pendingDispatchId: "second" })
    expect(await getIssueRun(other.id)).toMatchObject({ pendingDispatchId: "second" })
    expect(
      await settleIssueRun(other.id, { status: "failed", error: "engine refused" })
    ).not.toHaveProperty("pendingDispatchId")
  })

  it("writes an unbound queued claim and appends run_started in one go", async () => {
    const run = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
      now: 5,
    })
    expect(run).toMatchObject({ status: "queued", targetId: "", startedAt: 5, artifacts: [] })
    expect(isUnboundIssueRun(run)).toBe(true)
    expect(await getIssueRun(run.id)).toEqual(run)
    expect(await kindsOf(issueId)).toEqual(["created", "run_started"])
  })

  it("stores the run a delivery started it under (ADR-0264 §5)", async () => {
    const run = await start({ parentRunId: "execution:delegation:d1" })
    expect((await getIssueRun(run.id))!.parentRunId).toBe("execution:delegation:d1")
    expect(await start({ issueId: await anotherIssue() })).not.toHaveProperty("parentRunId")
  })

  it("binds a target known at claim time", async () => {
    const run = await start({ targetRef: { taskId: "tt-1" } })
    expect(run).toMatchObject({ status: "running", targetId: "agent-task:1" })
    expect(run.targetRef).toEqual({ taskId: "tt-1" })
    expect(isUnboundIssueRun(run)).toBe(false)
  })

  it("refuses a second claim while one is active, and writes nothing for it", async () => {
    const first = await start()
    await expect(start()).rejects.toEqual(new IssueRunActiveError(issueId, first.id))
    await expect(start()).rejects.toBeInstanceOf(IssueRunActiveError)
    expect(await listIssueRuns({ issueId })).toHaveLength(1)
    expect((await kindsOf(issueId)).filter((kind) => kind === "run_started")).toHaveLength(1)
    await settleIssueRun(first.id, { status: "succeeded" })
    expect((await start()).id).not.toBe(first.id)
  })

  it("answers a repeated request key with the run it claimed, even after that run settled", async () => {
    const first = await start({ requestKey: "plugin:p:k1" })
    expect((await getIssueRun(first.id))!.requestKey).toBe("plugin:p:k1")
    expect(await findIssueRunByRequestKey(issueId, "plugin:p:k1")).toEqual(first)
    await settleIssueRun(first.id, { status: "succeeded" })
    await expect(start({ requestKey: "plugin:p:k1" })).rejects.toEqual(
      new IssueRunRequestKeyError(issueId, first.id)
    )
    expect(await listIssueRuns({ issueId })).toHaveLength(1)
    // Another key, and a run without one, still start.
    expect((await start({ requestKey: "plugin:p:k2" })).requestKey).toBe("plugin:p:k2")
    expect(await findIssueRunByRequestKey(issueId, "plugin:p:k3")).toBeUndefined()
    expect(await findIssueRunByRequestKey(await anotherIssue(), "plugin:p:k1")).toBeUndefined()
  })

  it("lets exactly one of two racing claims through", async () => {
    const outcomes = await Promise.allSettled([start(), start(), start()])
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1)
    expect(await listIssueRuns({ issueId, activeOnly: true })).toHaveLength(1)
  })
})

describe("bindIssueRunDispatch", () => {
  it("keeps where the earlier run took the issue from when it goes on from one", async () => {
    const continues = {
      runId: "earlier",
      kind: "rework",
      by: { kind: "human" },
      at: 1,
      reason: "Add sources",
    } as const
    const claim = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: { kind: "human" },
      continues,
      statusBefore: "backlog",
    })
    // The issue waited in review, which is not where a hand-back should leave it.
    await expect(
      bindIssueRunDispatch(claim.id, { targetId: "t", status: "running" }, "in_review")
    ).resolves.toMatchObject({ continues, statusBefore: "backlog" })
  })

  it("records the engine item and statusBefore onto the claim", async () => {
    const claim = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-team",
      kind: "agent-team",
      by: HUMAN,
    })
    const bound = await bindIssueRunDispatch(
      claim.id,
      { targetId: "team-1", targetRef: { taskId: "t-1" }, status: "running" },
      "backlog",
      42
    )
    expect(bound).toMatchObject({
      targetId: "team-1",
      targetRef: { taskId: "t-1" },
      status: "running",
      statusBefore: "backlog",
      updatedAt: 42,
    })
    expect(await getIssueRun(claim.id)).toEqual(bound)
  })

  it("returns undefined for a claim that was settled meanwhile", async () => {
    const claim = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
    })
    await settleIssueRun(claim.id, { status: "cancelled" })
    expect(
      await bindIssueRunDispatch(claim.id, { targetId: "t", status: "running" }, "todo")
    ).toBeUndefined()
    expect((await getIssueRun(claim.id))!.targetId).toBe("")
    expect(
      await bindIssueRunDispatch("missing", { targetId: "t", status: "running" }, "todo")
    ).toBeUndefined()
  })
})

describe("markIssueRunStopUnconfirmed", () => {
  const stop = { at: 5, reason: "cancel requested", stopRequested: { dispatchRefused: true } }

  it("T005 preserves the takeover key through a legacy run's first retry", async () => {
    const run = await start()
    const prior = { ...run, stopUnconfirmed: stop }
    await getDb().issueRuns.put(prior)
    const retry = (await markIssueRunStopUnconfirmed(run.id, { ...stop, at: 9 }))!
    expect(retry.stopUnconfirmed!.at).toBe(9)
    expect(issueRunStopKey(retry)).toBe(issueRunStopKey(prior))
  })

  it("records a stop on a claim the engine has not accepted, when asked to require that", async () => {
    const claim = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
    })
    expect(
      await markIssueRunStopUnconfirmed(claim.id, { ...stop, requireUnbound: true }, 6)
    ).toMatchObject({
      status: "queued",
      error: "cancel requested",
      stopUnconfirmed: {
        at: 5,
        reason: "cancel requested",
        stopRequested: { dispatchRefused: true },
      },
      updatedAt: 6,
    })
  })

  it("refuses a claim the engine already accepted, leaving it as it was (the bind won the race)", async () => {
    const claim = await claimIssueRun({
      issueId,
      projectId: "w1",
      adapterId: "agent-task",
      kind: "agent-task",
      by: HUMAN,
    })
    const bound = await bindIssueRunDispatch(claim.id, { targetId: "t", status: "running" }, "todo")
    expect(
      await markIssueRunStopUnconfirmed(claim.id, { ...stop, requireUnbound: true })
    ).toBeUndefined()
    expect(await getIssueRun(claim.id)).toEqual(bound)
    // Without the requirement a bound run takes the stop as before.
    expect(await markIssueRunStopUnconfirmed(claim.id, stop)).toMatchObject({
      stopUnconfirmed: { stopRequested: { dispatchRefused: true } },
    })
  })
})

describe("listIssueRuns", () => {
  it("filters by issue, project, status and activeOnly, newest first", async () => {
    const a = await start({ now: 1 })
    await settleIssueRun(a.id, { status: "succeeded" })
    const b = await start({ now: 2, status: "queued" })
    // A second workspace needs its own container: an issue whose workspace
    // disagrees with its container's is refused at write time.
    const otherContainer = (
      await createIssueProject({ projectId: "w2", name: "Venus", key: "VEN" })
    ).id
    const other = await createIssue({
      projectId: "w2",
      issueProjectId: otherContainer,
      title: "y",
      createdBy: HUMAN,
    })
    const c = await start({ issueId: other.id, projectId: "w2", now: 3 })

    expect((await listIssueRuns({ issueId })).map((r) => r.id)).toEqual([b.id, a.id])
    expect((await listIssueRuns({ issueId, status: "succeeded" })).map((r) => r.id)).toEqual([a.id])
    expect((await listIssueRuns({ issueId, activeOnly: true })).map((r) => r.id)).toEqual([b.id])
    expect((await listIssueRuns({ projectId: "w2" })).map((r) => r.id)).toEqual([c.id])
    expect((await listIssueRuns({ projectId: "w1", status: "queued" })).map((r) => r.id)).toEqual([
      b.id,
    ])
    expect((await listIssueRuns({ status: "running" })).map((r) => r.id)).toEqual([c.id])
    expect((await listIssueRuns({ activeOnly: true })).map((r) => r.id)).toEqual([c.id, b.id])
    expect(await listIssueRuns()).toHaveLength(3)
  })

  it("reads only the active rows for activeOnly, however long the history", async () => {
    for (let i = 0; i < 5; i++) {
      await settleIssueRun((await start({ now: i })).id, { status: "succeeded" })
    }
    const active = await start({ now: 9 })
    const reads: string[] = []
    const onRead = (row: { id: string }) => {
      reads.push(row.id)
      return row
    }
    const table = getDb().issueRuns
    table.hook("reading", onRead as never)
    try {
      for (const query of [{}, { projectId: "w1" }, { issueId }]) {
        reads.length = 0
        const rows = await listIssueRuns({ ...query, activeOnly: true })
        expect(rows.map((row) => row.id)).toEqual([active.id])
        expect(new Set(reads)).toEqual(new Set([active.id]))
      }
    } finally {
      table.hook("reading").unsubscribe(onRead as never)
    }
  })
})

describe("active-run queries", () => {
  it("hasActiveIssueRun / listActiveIssueRunIssueIds track queued and running only", async () => {
    expect(await hasActiveIssueRun(issueId)).toBe(false)
    const queued = await start({ status: "queued" })
    expect(await hasActiveIssueRun(issueId)).toBe(true)
    expect(await listActiveIssueRunIssueIds("w1")).toEqual(new Set([issueId]))
    expect(await listActiveIssueRunIssueIds("w-other")).toEqual(new Set())

    await markIssueRunRunning(queued.id)
    expect((await getIssueRun(queued.id))!.status).toBe("running")
    expect(await hasActiveIssueRun(issueId)).toBe(true)

    await settleIssueRun(queued.id, { status: "failed", error: "boom" })
    expect(await hasActiveIssueRun(issueId)).toBe(false)
    expect(await listActiveIssueRunIssueIds("w1")).toEqual(new Set())
  })

  it("markIssueRunRunning is a no-op unless the run is queued", async () => {
    const running = await start()
    await markIssueRunRunning(running.id, 99)
    expect((await getIssueRun(running.id))!.updatedAt).not.toBe(99)
    await markIssueRunRunning("missing")
  })
})

describe("target lookups", () => {
  it("getIssueRunByTarget returns the newest run of that kind for the target", async () => {
    await start({ targetId: "shared", now: 1 })
    const newer = await start({ issueId: await anotherIssue(), targetId: "shared", now: 2 })
    await start({
      issueId: await anotherIssue("z"),
      targetId: "shared",
      kind: "agent-team",
      adapterId: "agent-team",
      now: 3,
    })
    expect((await getIssueRunByTarget("agent-task", "shared"))!.id).toBe(newer.id)
    expect(await getIssueRunByTarget("github-loop", "shared")).toBeUndefined()
    expect(await getIssueRunByTarget("agent-task", "nope")).toBeUndefined()
  })

  it("mapIssueRunsByTarget indexes the newest run per target for a kind", async () => {
    await start({ targetId: "t1", now: 1 })
    const t1 = await start({ issueId: await anotherIssue("b"), targetId: "t1", now: 2 })
    const t2 = await start({ issueId: await anotherIssue("c"), targetId: "t2", now: 1 })
    await start({
      issueId: await anotherIssue("d"),
      targetId: "t3",
      kind: "agent-team",
      adapterId: "agent-team",
    })
    const map = await mapIssueRunsByTarget("w1", "agent-task")
    expect([...map.keys()].sort()).toEqual(["t1", "t2"])
    expect(map.get("t1")!.id).toBe(t1.id)
    expect(map.get("t2")!.id).toBe(t2.id)
  })
})

describe("recordIssueRunExecution", () => {
  it("records the run's child execution run, and touches nothing when it is unchanged", async () => {
    const run = await start({ now: 1 })
    await recordIssueRunExecution(run.id, "execution:job:a1", 7)
    expect(await getIssueRun(run.id)).toMatchObject({
      executionRunId: "execution:job:a1",
      updatedAt: 7,
    })
    await recordIssueRunExecution(run.id, "execution:job:a1", 9)
    expect((await getIssueRun(run.id))!.updatedAt).toBe(7)
    await expect(recordIssueRunExecution("missing", "execution:job:a1")).resolves.toBeUndefined()
  })
})

describe("linkIssueRunArtifact", () => {
  it("appends the artifact and an artifact_linked event, once per href", async () => {
    const run = await start()
    await linkIssueRunArtifact(run.id, { label: "PR #1", href: "https://x/1" })
    await linkIssueRunArtifact(run.id, { label: "PR #1 again", href: "https://x/1" })
    await linkIssueRunArtifact("missing", { label: "n", href: "h" })
    expect((await getIssueRun(run.id))!.artifacts).toEqual([
      { label: "PR #1", href: "https://x/1" },
    ])
    expect(await kindsOf(issueId)).toEqual(["created", "run_started", "artifact_linked"])
  })
})

describe("settleIssueRun", () => {
  it("T005 rolls back a refused dispatch and its event after revocation during the settlement read", async () => {
    const run = await start()
    const table = getDb().issueRuns
    const onRead = <T>(row: T) => {
      activateAccountDatabase("switch-during-stop")
      clearAccountDatabaseSelection()
      return row
    }
    table.hook("reading", onRead)
    let error: unknown
    try {
      await settleIssueRun(run.id, { status: "cancelled" })
    } catch (cause) {
      error = cause
    } finally {
      table.hook("reading").unsubscribe(onRead)
    }
    expect((await getIssueRun(run.id))!.status).toBe("running")
    expect((await listIssueEvents({ issueId })).map((event) => event.kind)).not.toContain(
      "run_cancelled"
    )
    expect(error).toMatchObject({ code: "database_scope_changed" })
  })

  it("succeeded: stamps endedAt, summary, artifacts and run_succeeded", async () => {
    const run = await start()
    const settled = await settleIssueRun(
      run.id,
      { status: "succeeded", summary: "did it", artifacts: [{ label: "branch", href: "b" }] },
      77
    )
    expect(settled).toMatchObject({
      status: "succeeded",
      endedAt: 77,
      summary: "did it",
      artifacts: [{ label: "branch", href: "b" }],
    })
    expect(await kindsOf(issueId)).toEqual([
      "created",
      "run_started",
      "artifact_linked",
      "run_succeeded",
    ])
    const events = await listIssueEvents({ issueId })
    expect(events.at(-1)!.payload).toMatchObject({ kind: "run_succeeded", summary: "did it" })
  })

  it("failed: records the error and run_failed", async () => {
    const run = await start()
    expect((await settleIssueRun(run.id, { status: "failed", error: "boom" }))!.error).toBe("boom")
    const events = await listIssueEvents({ issueId })
    expect(events.at(-1)!.payload).toEqual({
      kind: "run_failed",
      runId: run.id,
      adapterId: run.adapterId,
      error: "boom",
    })
  })

  it("cancelled: says run_cancelled, never run_failed, and keeps a reason on the row", async () => {
    const plain = await start()
    const plainSettled = await settleIssueRun(plain.id, { status: "cancelled" })
    expect(plainSettled).toMatchObject({ status: "cancelled" })
    expect(plainSettled!.error).toBeUndefined()
    const reasoned = await start()
    expect(
      (await settleIssueRun(reasoned.id, { status: "cancelled", reason: "squad run terminated" }))!
        .error
    ).toBe("squad run terminated")
    const events = await listIssueEvents({ issueId })
    expect(events.some((e) => e.kind === "run_failed")).toBe(false)
    expect(events.filter((e) => e.kind === "run_cancelled").map((e) => e.payload)).toEqual([
      { kind: "run_cancelled", runId: plain.id, adapterId: plain.adapterId },
      {
        kind: "run_cancelled",
        runId: reasoned.id,
        adapterId: reasoned.adapterId,
        reason: "squad run terminated",
      },
    ])
  })

  it("is one-shot: a second settle or a missing run returns undefined", async () => {
    const run = await start()
    await settleIssueRun(run.id, { status: "succeeded" })
    expect(await settleIssueRun(run.id, { status: "failed", error: "late" })).toBeUndefined()
    expect(await settleIssueRun("missing", { status: "succeeded" })).toBeUndefined()
    expect((await getIssueRun(run.id))!.status).toBe("succeeded")
  })

  it("checkin: settles succeeded with the note, and says run_checked_in rather than run_succeeded", async () => {
    const run = await start()
    const settled = await settleIssueRun(
      run.id,
      { status: "succeeded", mode: "checkin", note: "all quiet" },
      9
    )
    expect(settled).toMatchObject({ status: "succeeded", summary: "all quiet", endedAt: 9 })
    const events = await listIssueEvents({ issueId })
    expect(events.at(-1)!.payload).toEqual({
      kind: "run_checked_in",
      runId: run.id,
      adapterId: run.adapterId,
      note: "all quiet",
    })
    expect(events.some((event) => event.kind === "run_succeeded")).toBe(false)
  })

  it("does not duplicate an artifact already linked", async () => {
    const run = await start()
    await linkIssueRunArtifact(run.id, { label: "a", href: "h" })
    const settled = await settleIssueRun(run.id, {
      status: "succeeded",
      artifacts: [{ label: "a2", href: "h" }],
    })
    expect(settled!.artifacts).toEqual([{ label: "a", href: "h" }])
  })
})

describe("cascade", () => {
  it("deleteIssueRuns / deleteIssueRunsForIssues remove only the targeted issues' runs", async () => {
    const other = await createIssue({
      projectId: "w1",
      issueProjectId: projectId,
      title: "y",
      createdBy: HUMAN,
    })
    await start()
    await start({ issueId: other.id })
    await deleteIssueRuns(issueId)
    expect(await listIssueRuns({ issueId })).toEqual([])
    expect(await listIssueRuns({ issueId: other.id })).toHaveLength(1)
    await deleteIssueRunsForIssues([])
    await deleteIssueRunsForIssues([other.id])
    expect(await listIssueRuns({ issueId: other.id })).toEqual([])
  })

  it("deleteIssue and deleteIssueProject cascade to runs once they have settled", async () => {
    const other = await createIssue({
      projectId: "w1",
      issueProjectId: projectId,
      title: "y",
      createdBy: HUMAN,
    })
    const first = await start()
    const second = await start({ issueId: other.id })
    // A live run is refused, so its engine is never left working without a
    // record (B03); once a person stopped it, the record goes with the issue.
    await expect(deleteIssue(issueId)).rejects.toBeInstanceOf(IssueRunActiveError)
    await settleIssueRun(first.id, { status: "cancelled", reason: "stopped by a person" })
    await deleteIssue(issueId)
    expect(await listIssueRuns({ issueId })).toEqual([])

    await expect(deleteIssueProject(projectId)).rejects.toBeInstanceOf(IssueRunActiveError)
    await settleIssueRun(second.id, { status: "cancelled", reason: "stopped by a person" })
    await deleteIssueProject(projectId)
    expect(await listIssueRuns({ issueId: other.id })).toEqual([])
  })

  it("releases requestKey when a cancelled settlement asks for it", async () => {
    const claimed = await start({ requestKey: "req-paused" })
    const settled = await settleIssueRun(claimed.id, {
      status: "cancelled",
      reason: "project paused while its engine was accepting the run",
      releaseRequestKey: true,
    })
    expect(settled?.status).toBe("cancelled")
    expect(settled?.requestKey).toBeUndefined()
    expect(await findIssueRunByRequestKey(issueId, "req-paused")).toBeUndefined()
    const retried = await start({ requestKey: "req-paused" })
    expect(retried.id).not.toBe(claimed.id)
  })
})
