import { advanceDelivery } from "./advance"
import { createFakeHost, type FakeHost } from "./delivery.test-helpers"
import { startDelivery } from "./intake"
import type { Delivery } from "./records"
import { REQUEUE_INTERVALS, STALL_MS, enqueueAdvance, wakeReason, watchDeliveries } from "./watch"

async function waitingOnPlan(host: FakeHost) {
  const start = await startDelivery(host.env(host.botRun("r1").run), { issue: "MERC-12" })
  if (start.outcome !== "started") throw new Error()
  await advanceDelivery(host.env(host.botRun("r2").run), start.delivery.id)
  host.botRuns.set("r1", "completed")
  host.botRuns.set("r2", "completed")
  return (await host.store.get(start.delivery.id))!
}

function watcher(host: FakeHost) {
  return host.env(host.botRun("watch").run)
}

/** The requeue window the watch names its event ids with now. */
function windowOf(host: FakeHost): number {
  return Math.floor(
    host.env(host.botRun("clock").run).now() / (host.config.watchIntervalMs * REQUEUE_INTERVALS)
  )
}

it("wakes a delivery once its decision is answered, once per answer", async () => {
  const host = createFakeHost()
  const delivery = await waitingOnPlan(host)
  expect(await wakeReason(watcher(host), delivery)).toBeNull()
  host.answer(`${delivery.id}:plan:1`, "approve")
  expect(await wakeReason(watcher(host), delivery)).toBe(`decision:${delivery.id}:plan:1:approved`)
  const env = watcher(host)
  await watchDeliveries(env)
  await watchDeliveries(env)
  expect(host.enqueued).toEqual([
    {
      triggerId: "advance",
      eventId: `advance:${delivery.id}:decision:${delivery.id}:plan:1:approved:${windowOf(host)}`,
      type: "agentic-delivery.advance",
      payload: { delivery: delivery.id },
      resource: { kind: "delivery", id: delivery.id },
    },
  ])
})

it("wakes on a settled engine run, a resumed root or project, a merge, and a retry tick", async () => {
  const host = createFakeHost()
  const delivery = await waitingOnPlan(host)
  const env = watcher(host)
  const at = (wait: Delivery["wait"]) => ({ ...delivery, wait })

  await host.context.issues.startRun("issue-1", { engine: "agent-task", requestKey: "k" })
  expect(await wakeReason(env, at({ kind: "run", issueRunId: "run-1", since: 0 }))).toBeNull()
  host.settleRun("run-1", "failed")
  expect(await wakeReason(env, at({ kind: "run", issueRunId: "run-1", since: 0 }))).toBe(
    "run:run-1:failed"
  )

  const root = host.roots.get(delivery.rootId)!
  root.status = "paused"
  expect(await wakeReason(env, at({ kind: "control", reason: "paused", since: 0 }))).toBeNull()
  root.status = "running"
  expect(await wakeReason(env, at({ kind: "control", reason: "paused", since: 0 }))).toBe(
    `resumed:${root.revision}`
  )
  expect(await wakeReason(env, at({ kind: "control", reason: "run-active", since: 0 }))).toMatch(
    /^retry:\d+$/
  )

  host.projects.set("ip-1", { ...host.projects.get("ip-1")!, status: "paused" })
  expect(
    await wakeReason(env, at({ kind: "project-paused", issueProjectId: "ip-1", since: 0 }))
  ).toBeNull()
  host.projects.set("ip-1", { ...host.projects.get("ip-1")!, status: "in_progress", updatedAt: 77 })
  expect(
    await wakeReason(env, at({ kind: "project-paused", issueProjectId: "ip-1", since: 0 }))
  ).toBe("project:77")

  await host.context.changesets.capture({ rootId: delivery.rootId, title: "t" })
  const merging = {
    ...at({ kind: "merge", changesetId: "cs-1", since: 0 }),
    acceptance: { decisionId: "x", headSha: "head-1", at: 0 },
  }
  expect(await wakeReason(env, merging)).toBeNull()
  const accepted = (await host.context.deliveryDecisions.list(delivery.rootId))[0]!
  const renewed = {
    ...merging,
    acceptance: { ...merging.acceptance, decisionId: accepted.id },
  }
  for (const [status, reason] of [
    ["pending", null],
    ["approved", null],
    ["denied", "renewed:dd-r:denied"],
    ["expired", "renewed:dd-r:expired"],
  ] as const) {
    Object.assign(accepted, { renewal: { decisionId: "dd-r", status } })
    expect(await wakeReason(env, renewed)).toBe(reason)
  }
  await host.context.changesets.publish({ changesetId: "cs-1" })
  await host.context.changesets.merge({ changesetId: "cs-1", rootId: delivery.rootId })
  expect(await wakeReason(env, merging)).toBe("merged:cs-1")

  expect(await wakeReason(env, at({ kind: "publish-retry", reason: "held", since: 0 }))).toMatch(
    /^retry:\d+$/
  )

  // Remote PR already merged on GitHub while local receipt is still missing -> wake to reconcile.
  const cs2 = await host.context.changesets.capture({ rootId: delivery.rootId, title: "t2" })
  await host.context.changesets.publish({ changesetId: cs2.id })
  const origVerify = host.context.changesets.verifyPullRequest
  host.context.changesets.verifyPullRequest = async () => ({
    outcome: "valid",
    state: "merged",
    mergeSha: "remote-sha",
  })
  expect(
    await wakeReason(env, {
      ...at({ kind: "merge", changesetId: cs2.id, since: 0 }),
      acceptance: { decisionId: "x", headSha: cs2.headSha, at: 0 },
    })
  ).toBe(`remote-merged:${cs2.id}:remote-sha`)
  host.context.changesets.verifyPullRequest = origVerify
})

it("wakes a delivery whose root ended, so the advance can end it", async () => {
  const host = createFakeHost()
  const delivery = await waitingOnPlan(host)
  host.roots.get(delivery.rootId)!.status = "cancelled"
  expect(await wakeReason(watcher(host), delivery)).toBe("root-ended:cancelled")
})

it("leaves a delivery a live run holds, and wakes one that lost its run", async () => {
  const host = createFakeHost()
  const delivery = await waitingOnPlan(host)
  const active = { ...delivery, status: "active" as const, wait: undefined }
  const env = watcher(host)
  expect(await wakeReason(env, { ...active, lease: { runId: "live", at: 0 } })).toBeNull()
  host.botRuns.set("live", "running")
  expect(await wakeReason(env, { ...active, lease: { runId: "live", at: 0 } })).toBeNull()
  expect(await wakeReason(env, active)).toBeNull()
  host.tick(STALL_MS)
  expect(await wakeReason(env, active)).toBe(`stalled:${active.updatedAt}`)
})

it("ignores ended deliveries and keeps going past one it cannot read", async () => {
  const host = createFakeHost()
  const delivery = await waitingOnPlan(host)
  host.answer(`${delivery.id}:plan:1`, "approve")
  await host.store.put({ ...delivery, id: "broken", rootId: "boom" })
  await host.store.put({ ...delivery, id: "done", status: "completed" })
  const env = watcher(host)
  const original = host.context.executionRoots.get
  host.context.executionRoots.get = async (id: string) => {
    if (id === "boom") throw new Error("unreadable")
    return original(id)
  }
  const summary = await watchDeliveries(env)
  expect(summary).toEqual({ open: 2, woken: [delivery.id], deferred: [], failed: ["broken"] })
  expect(env.run.log).toHaveBeenCalledWith(
    "warn",
    "Could not look at a delivery",
    expect.objectContaining({ delivery: "broken" })
  )
})

it("keys a wake-up by its reason", async () => {
  const host = createFakeHost()
  const env = watcher(host)
  await enqueueAdvance(env, { id: "d:1" }, "x")
  await enqueueAdvance(env, { id: "d:1" }, "x")
  await enqueueAdvance(env, { id: "d:1" }, "y")
  expect(host.enqueued.map((entry) => entry.eventId)).toEqual(["advance:d:1:x", "advance:d:1:y"])
})

describe("a change no advance took (audit A03)", () => {
  it("queues nothing more while an advance for the delivery waits to run", async () => {
    const host = createFakeHost()
    const delivery = await waitingOnPlan(host)
    host.answer(`${delivery.id}:plan:1`, "approve")
    const env = watcher(host)
    expect((await watchDeliveries(env)).woken).toEqual([delivery.id])
    host.tick(host.config.watchIntervalMs * REQUEUE_INTERVALS)
    // Still pending in the queue: a later window adds nothing.
    expect(await watchDeliveries(env)).toMatchObject({ woken: [], deferred: [] })
    expect(host.enqueued).toHaveLength(1)
  })

  it("does not call a dead-lettered change woken, and queues it again in the next window", async () => {
    const host = createFakeHost()
    const delivery = await waitingOnPlan(host)
    host.answer(`${delivery.id}:plan:1`, "approve")
    const env = watcher(host)
    await watchDeliveries(env)
    const [first] = host.enqueued
    // The advance gave up without moving the delivery.
    host.settleQueued(first!.eventId, "deadletter")
    expect(await watchDeliveries(env)).toMatchObject({ woken: [], deferred: [delivery.id] })
    expect(env.run.log).toHaveBeenCalledWith(
      "warn",
      "An advance gave up before taking a change; queued again later",
      expect.objectContaining({ delivery: delivery.id })
    )
    expect(host.enqueued).toHaveLength(1)

    host.tick(host.config.watchIntervalMs * REQUEUE_INTERVALS)
    expect(await watchDeliveries(env)).toMatchObject({ woken: [delivery.id], deferred: [] })
    expect(host.enqueued.map((entry) => entry.eventId)).toEqual([
      first!.eventId,
      `advance:${delivery.id}:decision:${delivery.id}:plan:1:approved:${windowOf(host)}`,
    ])
  })

  it("wakes a stopped delivery while pendingCleanup remains, and stops once cleaned (P1-05)", async () => {
    const host = createFakeHost()
    const delivery = await waitingOnPlan(host)
    const stopped = {
      ...(await host.store.get(delivery.id))!,
      status: "stopped" as const,
      wait: undefined,
      pendingCleanup: ["release-hold" as const],
      endedAt: watcher(host).now(),
    }
    await host.store.put(stopped)

    const env = watcher(host)
    expect(await wakeReason(env, stopped)).toBe("cleanup:release-hold")
    // Stable across ticks so REQUEUE_INTERVALS window governs retry cadence (R3-M6).
    host.tick(host.config.watchIntervalMs)
    expect(await wakeReason(env, stopped)).toBe("cleanup:release-hold")
    expect(await watchDeliveries(env)).toMatchObject({ open: 1, woken: [delivery.id] })

    const cleaned = { ...stopped, pendingCleanup: undefined }
    await host.store.put(cleaned)
    expect(await wakeReason(env, cleaned)).toBeNull()
    expect(await watchDeliveries(env)).toMatchObject({ open: 0, woken: [] })
  })

  it("wakes a delivery waiting on plan approval when substantive issue inputs change (P1-04)", async () => {
    const host = createFakeHost()
    const delivery = await waitingOnPlan(host)
    const waiting = (await host.store.get(delivery.id))!
    const env = watcher(host)
    expect(await wakeReason(env, waiting)).toBeNull()

    host.issues.get("issue-1")!.description = "Completely different requirements."
    expect(await wakeReason(env, waiting)).toMatch(/^plan-stale:/)
  })
})
