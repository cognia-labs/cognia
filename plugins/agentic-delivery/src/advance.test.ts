import { advanceDelivery } from "./advance"
import { createFakeHost, type FakeHost } from "./delivery.test-helpers"
import { startDelivery } from "./intake"
import type { Delivery } from "./records"

async function started(host: FakeHost, runId = "bot-run-1") {
  const { run } = host.botRun(runId)
  const intake = await startDelivery(host.env(run), { issue: "MERC-12" })
  if (intake.outcome !== "started") throw new Error(intake.outcome)
  return intake.delivery
}

async function pass(host: FakeHost, delivery: Pick<Delivery, "id">, runId = "bot-run-2") {
  const { run } = host.botRun(runId)
  const summary = await advanceDelivery(host.env(run), delivery.id)
  host.botRuns.set(runId, "completed")
  return { summary, delivery: (await host.store.get(delivery.id))! }
}

function keyOf(host: FakeHost, kind: string): string {
  const open = host.pending().filter((decision) => decision.kind === kind)
  expect(open).toHaveLength(1)
  return open[0]!.requestKey
}

/** Readiness → plan approved → dispatched → engine finished → published → waiting for acceptance. */
async function toAcceptance(host: FakeHost) {
  const delivery = await started(host)
  await pass(host, delivery, "r1")
  host.answer(keyOf(host, "plan"), "approve")
  const dispatched = await pass(host, delivery, "r2")
  host.settleRun(dispatched.delivery.issueRun!.id, "succeeded")
  const published = await pass(host, delivery, "r3")
  return published.delivery
}

describe("a delivery from readiness to completion (pr-reviewed)", () => {
  it("plans, waits for the plan's approval, and runs nothing before it", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    const { summary, delivery: after } = await pass(host, delivery, "r1")

    expect(summary).toMatchObject({ outcome: "advanced", stage: "plan", waitingOn: "decision" })
    expect(after).toMatchObject({ engine: "agent-task", status: "waiting" })
    expect(after.plan).toMatchObject({ revision: 1, steps: expect.any(Array) })
    const [question] = host.pending()
    expect(question).toMatchObject({
      kind: "plan",
      requestKey: `${delivery.id}:plan:1`,
      subject: { kind: "delivery-plan", id: delivery.id },
      subjectRevision: `1:${after.plan!.digest}:${after.plan!.inputDigest}`,
      notify: {
        installationId: "install-1",
        eventType: "agentic-delivery.decision",
        correlationKey: `${delivery.id}:plan:1`,
      },
    })
    expect(question!.title).toContain("MERC-12")
    expect(host.agent.run).toHaveBeenCalledWith(
      expect.stringContaining("Issue MERC-12: Add retries to the uploader"),
      expect.objectContaining({ characterId: "agent-1", outputFormat: expect.anything() })
    )
    // Nothing was dispatched: no hold, no worktree, no engine run.
    expect(host.holds.size).toBe(0)
    expect(host.runs.size).toBe(0)
  })

  it("dispatches once the plan is approved, then waits on the engine run", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: after } = await pass(host, delivery, "r2")

    expect(after).toMatchObject({
      stage: "execute",
      status: "waiting",
      attempt: 1,
      wait: { kind: "run", issueRunId: "run-1" },
      workspace: { bundleId: `bundle-${after.rootId}`, branch: "cognia/delivery/merc-12-1" },
    })
    expect(host.holds.get("issue-1")).toEqual({ rootId: after.rootId, profile: "pr-reviewed" })
    expect(host.runs.get("run-1")).toMatchObject({
      parentRunId: after.rootId,
      requestKey: `${delivery.id}:attempt:1`,
    })
    expect(host.briefs[0]).toContain("Approved plan:")
  })

  it("verifies, publishes, asks for acceptance at the published head, and completes the issue", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    expect(waiting).toMatchObject({
      stage: "accept",
      changeset: { id: "cs-1", headSha: "head-1" },
      pullRequest: { url: "https://github.com/acme/app/pull/7", headSha: "head-1" },
    })
    const acceptance = host.pending()[0]!
    expect(acceptance).toMatchObject({
      kind: "acceptance",
      subject: { kind: "changeset", id: "cs-1" },
      subjectRevision: "head-1",
    })

    host.answer(acceptance.requestKey, "approve")
    const { summary, delivery: done } = await pass(host, waiting, "r4")

    expect(summary).toMatchObject({ outcome: "ended", status: "completed" })
    expect(done.outcome).toMatchObject({ kind: "completed", reason: "delivery-acceptance" })
    const root = host.roots.get(done.rootId)!
    expect(root.status).toBe("completed")
    expect(root.completionObligation?.closed).toMatchObject({
      kind: "delivery-acceptance",
      ref: acceptance.id,
    })
    // The acceptance satisfied the hold, so the issue completed without an override.
    expect(host.issues.get("issue-1")).toMatchObject({ status: "done" })
    expect(host.holds.has("issue-1")).toBe(false)
    expect(host.calls).toContain(`release:${done.rootId}`)
    const kinds = (await host.store.events(done.id)).map((event) => event.kind)
    expect(kinds).toEqual(
      expect.arrayContaining([
        "started",
        "ready",
        "planned",
        "attempt-started",
        "captured",
        "published",
        "hold-accepted",
        "obligation",
        "ended",
      ])
    )
  })

  it("asks the same question only once across passes", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    await pass(host, delivery, "r2")
    await pass(host, delivery, "r3")
    expect(host.decisions.size).toBe(1)
    expect(host.agent.run).toHaveBeenCalledTimes(1)
  })
})

describe("plan decisions", () => {
  it("drafts the next revision with the person's notes, and ends on a rejection", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    host.answer(keyOf(host, "plan"), "revise", "Cap retries at five")
    const { delivery: second } = await pass(host, delivery, "r2")

    expect(second.plan).toMatchObject({ revision: 2 })
    expect(second.notes).toEqual([
      expect.objectContaining({ source: "plan", text: "Cap retries at five" }),
    ])
    expect(host.agent.run).toHaveBeenLastCalledWith(
      expect.stringContaining("(plan) Cap retries at five"),
      expect.anything()
    )
    const next = keyOf(host, "plan")
    expect(next).toBe(`${delivery.id}:plan:2`)

    host.answer(next, "reject")
    const { delivery: ended } = await pass(host, delivery, "r3")
    expect(ended).toMatchObject({ status: "rejected", outcome: { reason: "plan-rejected" } })
    expect(host.roots.get(ended.rootId)!.status).toBe("cancelled")
  })

  it("asks a person when the plan cannot be drafted, and drafts again on approval", async () => {
    const host = createFakeHost()
    host.setPlan({ summary: "", steps: [] })
    const delivery = await started(host)
    const { delivery: stuck } = await pass(host, delivery, "r1")
    expect(stuck.wait).toMatchObject({ kind: "decision", decisionKind: "recovery" })
    host.setPlan({ summary: "Retry uploads", steps: ["Add retries"], risks: [] })
    host.answer(keyOf(host, "recovery"), "approve")
    const { delivery: planned } = await pass(host, delivery, "r2")
    expect(planned.plan).toMatchObject({ revision: 1, summary: "Retry uploads" })
  })
})

describe("readiness", () => {
  it("asks a clarification for an issue no engine can run, and takes the person's text", async () => {
    const host = createFakeHost()
    host.issues.set("issue-1", {
      ...host.issues.get("issue-1")!,
      assignee: undefined,
      description: "",
    })
    const delivery = await started(host)
    const { delivery: asking } = await pass(host, delivery, "r1")
    expect(asking).toMatchObject({ stage: "readiness", wait: { decisionKind: "clarification" } })
    expect(host.pending()[0]!.title).toContain("assign an agent or a team")

    host.issues.set("issue-1", {
      ...host.issues.get("issue-1")!,
      assignee: { kind: "team", id: "team-1" },
    })
    host.answer(keyOf(host, "clarification"), "revise", "Deliver retries for uploads only")
    const { delivery: planned } = await pass(host, delivery, "r2")
    expect(planned).toMatchObject({ stage: "plan", engine: "agent-team" })
    expect(planned.notes[0]).toMatchObject({ source: "clarification" })
  })

  it("waits out a paused project without asking anyone", async () => {
    const host = createFakeHost()
    host.projects.set("ip-1", { ...host.projects.get("ip-1")!, status: "paused" })
    const delivery = await started(host)
    const { delivery: after } = await pass(host, delivery, "r1")
    expect(after.wait).toMatchObject({ kind: "project-paused", issueProjectId: "ip-1" })
    expect(host.decisions.size).toBe(0)
  })

  it("stops a delivery whose issue was finished meanwhile", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    host.issues.set("issue-1", {
      ...host.issues.get("issue-1")!,
      status: "canceled",
      statusCategory: "canceled",
    })
    const { delivery: after } = await pass(host, delivery, "r1")
    expect(after).toMatchObject({ status: "stopped", outcome: { reason: "issue-finished" } })
  })
})

describe("engine attempts", () => {
  async function executing(host: FakeHost) {
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    host.answer(keyOf(host, "plan"), "approve")
    return (await pass(host, delivery, "r2")).delivery
  }

  it("never publishes an attempt that did not finish, and retries only on a person's word", async () => {
    const host = createFakeHost()
    const running = await executing(host)
    host.settleRun("run-1", "failed", "turn-incomplete: reached the turn cap")
    const { delivery: asking } = await pass(host, running, "r3")
    expect(asking.wait).toMatchObject({ kind: "decision", decisionKind: "recovery" })
    expect(host.changesets.size).toBe(0)
    expect(host.pending()[0]!.title).toContain("the engine attempt did not finish")

    host.answer(keyOf(host, "recovery"), "revise", "Split the work in two")
    const { delivery: retried } = await pass(host, running, "r4")
    expect(retried).toMatchObject({ attempt: 2, wait: { kind: "run", issueRunId: "run-2" } })
    expect(host.briefs[1]).toContain("(recovery) Split the work in two")
  })

  it("stops the delivery when the person declines another attempt", async () => {
    const host = createFakeHost()
    const running = await executing(host)
    host.settleRun("run-1", "failed", "boom")
    await pass(host, running, "r3")
    host.answer(keyOf(host, "recovery"), "reject")
    const { delivery: ended } = await pass(host, running, "r4")
    expect(ended).toMatchObject({ status: "stopped", outcome: { reason: "recovery-declined" } })
    expect(host.holds.has("issue-1")).toBe(false)
  })

  it("waits when the issue already has another run going", async () => {
    const host = createFakeHost()
    host.setStartRefusal("run-active")
    const running = await executing(host)
    expect(running.wait).toMatchObject({ kind: "control", reason: "run-active" })
    expect(running.attempt).toBe(0)
  })

  it("returns to readiness when the project is paused after readiness passed", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    host.answer(keyOf(host, "plan"), "approve")
    // The Host refuses the start because the project was paused meanwhile.
    host.projects.set("ip-1", { ...host.projects.get("ip-1")!, status: "paused" })
    host.setStartRefusal("project-paused")
    const { delivery: waiting } = await pass(host, delivery, "r2")
    expect(waiting.wait).toMatchObject({ kind: "project-paused", issueProjectId: "ip-1" })
    expect(waiting.attempt).toBe(0)
    expect(host.pending().some((decision) => decision.title.includes("run-project-paused"))).toBe(
      false
    )
  })

  it("asks a clarification when the assignee can no longer run the engine", async () => {
    const host = createFakeHost()
    host.setStartRefusal("assignee-kind-mismatch")
    const running = await executing(host)
    expect(running.wait).toMatchObject({ kind: "decision", decisionKind: "clarification" })
    host.setStartRefusal(undefined)
    host.answer(keyOf(host, "clarification"), "approve")
    const { delivery: after } = await pass(host, running, "r3")
    expect(after.wait).toMatchObject({ kind: "run" })
  })
})

describe("verification", () => {
  async function finished(host: FakeHost) {
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: running } = await pass(host, delivery, "r2")
    host.settleRun(running.issueRun!.id, "succeeded")
    return running
  }

  it("sends review findings back to the engine while attempts remain, then asks a person", async () => {
    const host = createFakeHost({ config: { maxAttempts: 2 } })
    host.setReview("requestChanges")
    const running = await finished(host)
    const { delivery: reworked } = await pass(host, running, "r3")
    expect(reworked).toMatchObject({ stage: "execute", attempt: 2, reworks: 1 })
    expect(host.briefs[1]).toContain("Missing test for the retry limit")
    expect(host.calls.filter((call) => call.startsWith("publish"))).toHaveLength(0)

    host.setHead("head-2")
    host.settleRun("run-2", "succeeded")
    const { delivery: asking } = await pass(host, running, "r4")
    expect(asking.wait).toMatchObject({ kind: "decision", decisionKind: "recovery" })
    expect(host.changesets.size).toBe(1)
  })

  it("treats an attempt that changed nothing as not delivered", async () => {
    const host = createFakeHost({ config: { maxAttempts: 1 } })
    host.setEmptyCapture(true)
    const running = await finished(host)
    const { delivery: asking } = await pass(host, running, "r3")
    expect(asking.wait).toMatchObject({ decisionKind: "recovery" })
    expect(host.pending()[0]!.title).toContain("the engine left no change")
  })

  it("asks a person to approve the head before publishing when the review requires it", async () => {
    const host = createFakeHost()
    host.setReview("approve", true)
    const running = await finished(host)
    const { delivery: asking } = await pass(host, running, "r3")
    expect(asking).toMatchObject({ stage: "publish", publishApproval: { headSha: "head-1" } })
    expect(host.pending()[0]).toMatchObject({ kind: "acceptance", subjectRevision: "head-1" })
    expect(host.calls.filter((call) => call.startsWith("publish"))).toHaveLength(0)

    host.answer(host.pending()[0]!.requestKey, "approve")
    const { delivery: published } = await pass(host, running, "r4")
    expect(published).toMatchObject({ stage: "accept", pullRequest: { number: 7 } })
    expect(host.changesets.get("cs-1")!.approval).toMatchObject({ headSha: "head-1" })
  })

  it("waits for a held publish and publishes on a later pass", async () => {
    const host = createFakeHost()
    host.setPublish("held")
    const running = await finished(host)
    const { delivery: held } = await pass(host, running, "r3")
    expect(held.wait).toMatchObject({ kind: "publish-retry", reason: "held" })
    host.setPublish("published")
    const { delivery: published } = await pass(host, running, "r4")
    expect(published.stage).toBe("accept")
  })
})

describe("acceptance", () => {
  it("sends the delivery back to the engine with the person's notes", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "revise", "Also log each retry")
    const { delivery: back } = await pass(host, waiting, "r4")
    expect(back).toMatchObject({ stage: "execute", attempt: 2 })
    expect(host.briefs.at(-1)).toContain("(acceptance) Also log each retry")
  })

  it("waits for the merge under the merged profile, and completes with the merge receipt", async () => {
    const host = createFakeHost({ config: { profile: "merged" } })
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")
    const { delivery: merging } = await pass(host, waiting, "r4")
    expect(merging.wait).toMatchObject({ kind: "merge", changesetId: "cs-1" })
    expect(host.changesets.get("cs-1")!.approval).toMatchObject({ headSha: "head-1" })

    await host.context.changesets.merge({ changesetId: "cs-1", rootId: merging.rootId })
    const { delivery: done } = await pass(host, waiting, "r5")
    expect(done).toMatchObject({
      status: "completed",
      receipt: { kind: "pull-request-merge", ref: "cs-1/m1" },
    })
  })

  describe("when the Host asked again after a new opinion", () => {
    async function merging() {
      const host = createFakeHost({ config: { profile: "merged" } })
      const waiting = await toAcceptance(host)
      const key = keyOf(host, "acceptance")
      host.answer(key, "approve")
      const { delivery } = await pass(host, waiting, "r4")
      const renew = (status: string, outcome?: { outcome: string; text?: string }) => {
        const accepted = [...host.decisions.values()].find(
          (entry) => entry.id === delivery.acceptance!.decisionId
        )!
        Object.assign(accepted, {
          renewal: { decisionId: "dd-renewed", status, outcome },
        })
      }
      return { host, delivery, renew }
    }

    it("keeps waiting for the merge while it is open, and once accepted again", async () => {
      const { host, delivery, renew } = await merging()
      for (const status of ["pending", "approved"]) {
        renew(status)
        const { delivery: after } = await pass(host, delivery, `r-${status}`)
        expect(after.wait).toMatchObject({
          kind: "merge",
          changesetId: "cs-1",
        })
        expect(after.acceptance).toEqual(delivery.acceptance)
      }
    })

    it("takes the changes asked for there back to execution", async () => {
      const { host, delivery, renew } = await merging()
      renew("denied", { outcome: "revise", text: "Offline first" })
      const { delivery: after } = await pass(host, delivery, "r5")
      expect(after.acceptance).toBeUndefined()
      expect(after.notes.at(-1)).toMatchObject({
        source: "acceptance",
        text: "Offline first",
      })
      expect(["execute", "dispatch"]).toContain(after.stage)
    })

    it("ends when the person rejects it there", async () => {
      const { host, delivery, renew } = await merging()
      renew("denied", { outcome: "reject" })
      const { delivery: ended } = await pass(host, delivery, "r5")
      expect(ended).toMatchObject({
        status: "rejected",
        outcome: { reason: "acceptance-rejected" },
      })
    })

    it("asks anew when that question was withdrawn", async () => {
      const { host, delivery, renew } = await merging()
      renew("expired")
      const { delivery: after } = await pass(host, delivery, "r5")
      expect(after).toMatchObject({
        stage: "accept",
        wait: { kind: "decision" },
      })
      expect(host.pending()[0]).toMatchObject({
        kind: "acceptance",
        subjectRevision: "head-1",
      })
    })
  })

  it("voids an acceptance when the head moved and asks again at the new head", async () => {
    const host = createFakeHost({ config: { profile: "merged" } })
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")
    await pass(host, waiting, "r4")
    // Re-captured at a newer head (a rework landed): the old acceptance no longer counts.
    host.setHead("head-2")
    await host.context.changesets.capture({
      rootId: waiting.rootId,
      title: "x",
      changesetId: "cs-1",
    })
    const { delivery: after } = await pass(host, waiting, "r5")
    expect(after.acceptance).toBeUndefined()
    expect(after.stage).toBe("accept")
    expect(host.calls.filter((call) => call.startsWith("publish"))).toHaveLength(2)
    expect(host.pending()[0]).toMatchObject({ kind: "acceptance", subjectRevision: "head-2" })
  })

  it("abandons the changeset when the person rejects the delivery", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "reject")
    const { delivery: ended } = await pass(host, waiting, "r4")
    expect(ended).toMatchObject({ status: "rejected", outcome: { reason: "acceptance-rejected" } })
    expect(host.changesets.get("cs-1")!.state).toBe("abandoned")
  })
})

describe("control", () => {
  it("holds a delivery while its root is paused", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    host.roots.get(delivery.rootId)!.status = "paused"
    const { delivery: after } = await pass(host, delivery, "r1")
    expect(after.wait).toMatchObject({ kind: "control", reason: "paused" })
    expect(host.agent.run).not.toHaveBeenCalled()
  })

  it("stops when the root was stopped mid-run, cancelling the engine and starting nothing new (A03)", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: running } = await pass(host, delivery, "r2")
    host.roots.get(running.rootId)!.status = "cancelled"
    const { delivery: ended } = await pass(host, running, "r3")
    expect(ended).toMatchObject({ status: "stopped", outcome: { reason: "root-cancelled" } })
    expect(host.runs.get("run-1")!.status).toBe("cancelled")
    expect(host.runs.size).toBe(1)
    // A late wake-up does nothing.
    const late = await pass(host, running, "r4")
    expect(late.summary.outcome).toBe("ended")
    expect(host.runs.size).toBe(1)
  })

  it("stops when the issue was deleted mid-run, asking nobody and starting nothing new (A03)", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "r1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: running } = await pass(host, delivery, "r2")
    // Deleting an issue cancels its run first, then removes the issue and its runs.
    host.settleRun(running.issueRun!.id, "cancelled")
    host.runs.clear()
    host.issues.delete("issue-1")
    const { delivery: ended } = await pass(host, running, "r3")
    expect(ended).toMatchObject({ status: "stopped", outcome: { reason: "issue-missing" } })
    expect(host.roots.get(running.rootId)!.status).toBe("cancelled")
    expect(host.pending()).toEqual([])
    // A late wake-up does nothing.
    expect((await pass(host, running, "r4")).summary.outcome).toBe("ended")
    expect(host.calls.filter((call) => call.startsWith("startRun:"))).toHaveLength(1)
  })

  it("leaves a delivery alone while another live run holds it", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await host.store.put({ ...delivery, lease: { runId: "holder", at: 1 } })
    host.botRuns.set("holder", "waiting")
    const { summary } = await pass(host, delivery, "r1")
    expect(summary.outcome).toBe("busy")
    host.botRuns.set("holder", "completed")
    expect((await pass(host, delivery, "r2")).summary.outcome).toBe("advanced")
  })
})

describe("crashes (A04)", () => {
  /** The process died: the run's signal aborts and the call it was in never returns. */
  class Crash extends Error {
    constructor() {
      super("crash")
      this.name = "Crash"
    }
  }

  type CrashPoint = { call: string; when: "before" | "after" }

  /** Every host write a pass makes on the way from start to Done, each crashed on both sides. */
  const CRASH_POINTS: CrashPoint[] = [
    "deliveryDecisions.request",
    "issues.holdCompletion",
    "executionRoots.acquireWorkspace",
    "issues.startRun",
    "issues.getRun",
    "changesets.capture",
    "changesets.review",
    "changesets.eligibility",
    "changesets.publish",
    "issues.acceptCompletion",
    "executionRoots.closeObligation",
    "issues.update",
  ].flatMap((call) => [
    { call, when: "before" as const },
    { call, when: "after" as const },
  ])

  /**
   * Arm one crash: the first call to `call` dies, before or after the host
   * did its work, aborting whichever run made it.
   */
  function arm(host: FakeHost, point: CrashPoint, current: { abort?: () => void }) {
    const [namespace, method] = point.call.split(".") as [string, string]
    const api = (host.context as unknown as Record<string, Record<string, unknown>>)[namespace]!
    const real = api[method] as (...args: unknown[]) => Promise<unknown>
    const state = { fired: false }
    api[method] = async (...args: unknown[]) => {
      api[method] = real
      state.fired = true
      if (point.when === "after") await real(...args)
      current.abort?.()
      throw new Crash()
    }
    return state
  }

  /**
   * Drive a delivery to its end as the host would around one crash: a person
   * approves what is asked and the engine finishes. The crashed run is then
   * either re-entered with its memo (the host retries the attempt) or
   * replaced by a fresh run (the attempt was dead-lettered and the watch
   * woke the delivery again).
   */
  async function drive(host: FakeHost, delivery: Delivery, point: CrashPoint, restart: string) {
    const current: { abort?: () => void } = {}
    const crash = arm(host, point, current)
    const afterCrash: Array<{ status: string; closed: unknown }> = []
    for (let pass = 0; pass < 20; pass++) {
      const runId = `pass-${pass}`
      const fresh = host.botRun(runId)
      current.abort = fresh.abort
      try {
        await advanceDelivery(host.env(fresh.run), delivery.id)
        host.botRuns.set(runId, "completed")
      } catch (error) {
        if (!(error instanceof Crash)) throw error
        const root = host.roots.get(delivery.rootId)!
        afterCrash.push({ status: root.status, closed: root.completionObligation?.closed })
        if (restart === "re-entered") {
          const again = host.botRun(runId, {}, fresh.memo)
          current.abort = again.abort
          await advanceDelivery(host.env(again.run), delivery.id)
          host.botRuns.set(runId, "completed")
        } else {
          host.botRuns.set(runId, "failed")
          continue
        }
      }
      const now = (await host.store.get(delivery.id))!
      if (now.status !== "active" && now.status !== "waiting") break
      if (now.wait?.kind === "decision") host.answer(now.wait.requestKey, "approve")
      else if (now.wait?.kind === "run") host.settleRun(now.wait.issueRunId, "succeeded")
      else throw new Error(`Unexpected wait ${JSON.stringify(now.wait)}`)
    }
    return { crashed: crash.fired, afterCrash, delivery: (await host.store.get(delivery.id))! }
  }

  describe.each(["re-entered", "replaced"])("a crashed run %s", (restart) => {
    it.each(CRASH_POINTS)(
      "keeps the obligation open and recovers from a crash $when $call",
      async (point) => {
        const host = createFakeHost()
        const delivery = await started(host)
        const result = await drive(host, delivery, point, restart)

        expect(result.crashed).toBe(true)
        // Until a person accepted the delivery, the crash left the root
        // running and its completion obligation open.
        for (const after of result.afterCrash) {
          if (after.closed) {
            expect(after.closed).toMatchObject({ kind: "delivery-acceptance" })
          } else {
            expect(after.status).toBe("running")
          }
        }

        // The delivery recovered to the same end as without the crash...
        expect(result.delivery).toMatchObject({ status: "completed", stage: "complete" })
        expect(host.issues.get("issue-1")!.status).toBe("done")
        expect(host.roots.get(delivery.rootId)!.completionObligation?.closed).toMatchObject({
          kind: "delivery-acceptance",
        })
        // ...and repeated nothing a person would notice: one engine attempt,
        // one changeset with one pull request, one question of each kind.
        expect(host.runs.size).toBe(1)
        expect(host.changesets.size).toBe(1)
        expect([...host.changesets.values()][0]!.pullRequest?.number).toBe(7)
        expect([...host.decisions.values()].map((decision) => decision.kind).sort()).toEqual([
          "acceptance",
          "plan",
        ])
      }
    )
  })
})

describe("an acceptance is about one head (audit A01)", () => {
  /** Waiting for acceptance at head-1, then the worktree moves to head-2. */
  async function movedUnderTheQuestion(host: FakeHost) {
    const waiting = await toAcceptance(host)
    const asked = host.pending().find((decision) => decision.kind === "acceptance")!
    host.setHead("head-2")
    await host.context.changesets.capture({
      rootId: waiting.rootId,
      title: "a newer change",
      changesetId: "cs-1",
    })
    return { waiting, asked }
  }

  it("asks again at the new head, and the old question can no longer be answered", async () => {
    const host = createFakeHost()
    const { waiting, asked } = await movedUnderTheQuestion(host)
    const { delivery } = await pass(host, waiting, "a1")

    expect(host.changesets.get("cs-1")!.pullRequest?.headSha).toBe("head-2")
    expect(host.decisions.get(`${waiting.rootId}::${asked.requestKey}`)!.status).toBe("expired")
    const current = host.pending()
    expect(current).toHaveLength(1)
    expect(current[0]).toMatchObject({ kind: "acceptance", subjectRevision: "head-2" })
    expect(delivery.wait).toMatchObject({ kind: "decision", requestKey: current[0]!.requestKey })
    // A rejection meant for head-1 cannot reach head-2.
    expect(() => host.answer(asked.requestKey, "reject")).toThrow(/expired/)
    expect(host.changesets.get("cs-1")!.state).not.toBe("abandoned")

    host.answer(current[0]!.requestKey, "approve")
    const { delivery: done } = await pass(host, waiting, "a2")
    expect(done).toMatchObject({ status: "completed", acceptance: { headSha: "head-2" } })
    expect(host.roots.get(waiting.rootId)!.completionObligation?.closed).toMatchObject({
      ref: current[0]!.id,
    })
  })

  it("takes no approval given at the old head as the new head's acceptance", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    const asked = host.pending().find((decision) => decision.kind === "acceptance")!
    // The person approved head-1; the head moved before the delivery read it.
    host.answer(asked.requestKey, "approve")
    host.setHead("head-2")
    await host.context.changesets.capture({
      rootId: waiting.rootId,
      title: "t",
      changesetId: "cs-1",
    })
    const { delivery } = await pass(host, waiting, "a1")

    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(delivery.acceptance).toBeUndefined()
    expect(host.pending()).toEqual([
      expect.objectContaining({ kind: "acceptance", subjectRevision: "head-2" }),
    ])
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.roots.get(waiting.rootId)!.completionObligation?.closed).toBeUndefined()
    expect((await host.store.events(waiting.id)).some((event) => event.kind === "superseded")).toBe(
      true
    )
  })

  it("voids head-1 acceptance and asks again when head-2 publishes during holdCompletion", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")
    const realHold = host.context.issues.holdCompletion
    host.context.issues.holdCompletion = async (...args) => {
      host.setHead("head-2")
      await host.context.changesets.capture({
        rootId: waiting.rootId,
        title: "new revision",
        changesetId: "cs-1",
      })
      await host.context.changesets.publish({ changesetId: "cs-1" })
      return realHold(...args)
    }

    const { delivery } = await pass(host, waiting, "a-hold-race")
    expect(host.changesets.get("cs-1")?.pullRequest?.headSha).toBe("head-2")
    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(delivery.acceptance).toBeUndefined()
    expect(delivery.receipt).toBeUndefined()
    expect(host.issues.get("issue-1")?.status).not.toBe("done")
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()
    expect(host.pending()).toEqual([
      expect.objectContaining({ kind: "acceptance", subjectRevision: "head-2" }),
    ])

    // Approving head-2 completes with head-2's decision.
    const nextAsk = host.pending()[0]!
    host.answer(nextAsk.requestKey, "approve")
    const { delivery: done } = await pass(host, waiting, "a-hold-race-2")
    expect(done).toMatchObject({ status: "completed", acceptance: { headSha: "head-2" } })
    expect(host.issues.get("issue-1")?.status).toBe("done")
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toMatchObject({
      ref: nextAsk.id,
    })
  })

  it("voids acceptance and resets the hold when head-2 publishes after acceptCompletion before Done", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")
    const realAccept = host.context.issues.acceptCompletion
    host.context.issues.acceptCompletion = async (...args) => {
      const res = await realAccept(...args)
      host.setHead("head-2")
      await host.context.changesets.capture({
        rootId: waiting.rootId,
        title: "late revision",
        changesetId: "cs-1",
      })
      await host.context.changesets.publish({ changesetId: "cs-1" })
      return res
    }

    const { delivery } = await pass(host, waiting, "a-accept-race")
    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(delivery.acceptance).toBeUndefined()
    expect(host.issues.get("issue-1")?.status).not.toBe("done")
    expect(host.holds.get("issue-1")).toMatchObject({ rootId: waiting.rootId })
    expect(host.holds.get("issue-1")?.accepted).toBeUndefined()
    expect(host.pending()).toEqual([
      expect.objectContaining({ kind: "acceptance", subjectRevision: "head-2" }),
    ])
  })
})

describe("completion is what the Host confirmed (audit A02)", () => {
  async function accepted(host: FakeHost) {
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")
    return waiting
  }

  it("asks again when the Host does not count the acceptance, and completes nothing", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    const real = host.context.issues.acceptCompletion
    host.context.issues.acceptCompletion = async () =>
      ({ outcome: "refused", reason: "not_accepted" }) as never
    const { delivery } = await pass(host, waiting, "c1")

    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(delivery.acceptance).toBeUndefined()
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.roots.get(waiting.rootId)).toMatchObject({ status: "running" })
    expect(host.pending()).toEqual([expect.objectContaining({ kind: "acceptance" })])

    host.context.issues.acceptCompletion = real
    host.answer(keyOf(host, "acceptance"), "approve")
    expect((await pass(host, waiting, "c2")).delivery.status).toBe("completed")
  })

  it("asks a person when the issue does not move to Done, with the root still open", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    const real = host.context.issues.update
    host.context.issues.update = async () => ({ applied: 0, skipped: 1, failed: 0 })
    const { delivery } = await pass(host, waiting, "c1")

    expect(delivery).toMatchObject({ status: "waiting", stage: "complete" })
    expect(host.pending()).toEqual([expect.objectContaining({ kind: "recovery" })])
    expect(host.roots.get(waiting.rootId)!.completionObligation?.closed).toBeUndefined()

    host.context.issues.update = real
    host.answer(keyOf(host, "recovery"), "approve")
    const { delivery: done } = await pass(host, waiting, "c2")
    expect(done.status).toBe("completed")
    expect(host.issues.get("issue-1")!.status).toBe("done")
  })

  it("waits and tries again when closing the obligation keeps racing", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    const real = host.context.executionRoots.closeObligation
    host.context.executionRoots.closeObligation = async () =>
      ({ outcome: "stale", currentRevision: 9 }) as never
    const { delivery } = await pass(host, waiting, "c1")

    expect(delivery).toMatchObject({
      status: "waiting",
      stage: "complete",
      wait: { kind: "control", reason: "settling" },
    })
    expect(host.roots.get(waiting.rootId)!.completionObligation?.closed).toBeUndefined()

    host.context.executionRoots.closeObligation = real
    expect((await pass(host, waiting, "c2")).delivery.status).toBe("completed")
  })

  it("ends as stopped when a person stops the root while it settles", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    const real = host.context.issues.update
    // The person presses Stop right after the issue moved.
    host.context.issues.update = async (ref: string, patch: { status?: string }) => {
      const moved = await real(ref, patch)
      host.roots.get(waiting.rootId)!.status = "cancelled"
      return moved
    }
    const statusBefore = host.issues.get("issue-1")!.status
    const { delivery } = await pass(host, waiting, "c1")

    expect(delivery).toMatchObject({ status: "stopped", outcome: { reason: "root-cancelled" } })
    expect(host.issues.get("issue-1")!.status).toBe(statusBefore)
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.roots.get(waiting.rootId)!.completionObligation?.closed).toBeUndefined()
  })

  it("does not mark completed when closeObligation returns already-closed with another receipt", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    host.context.executionRoots.closeObligation = async () =>
      ({
        outcome: "already-closed",
        receipt: { kind: "other-receipt", ref: "someone-else" },
      }) as never
    const statusBefore = host.issues.get("issue-1")!.status
    const { delivery } = await pass(host, waiting, "c1")

    expect(delivery).toMatchObject({
      status: "stopped",
      outcome: { reason: "obligation-closed-other" },
    })
    expect(host.issues.get("issue-1")!.status).toBe(statusBefore)
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
  })

  it("leaves the issue not Done when the root is stopped after acceptCompletion before writing Done", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    const realAccept = host.context.issues.acceptCompletion
    host.context.issues.acceptCompletion = async (...args) => {
      const res = await realAccept(...args)
      host.roots.get(waiting.rootId)!.status = "cancelled"
      return res
    }

    const { delivery } = await pass(host, waiting, "c-stop-before-done")
    expect(delivery).toMatchObject({ status: "stopped", outcome: { reason: "root-cancelled" } })
    expect(host.issues.get("issue-1")?.status).not.toBe("done")
    expect(host.holds.get("issue-1")).toBeUndefined()
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()
  })

  it("leaves the issue not Done when another receipt closes the obligation before writing Done", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    const realAccept = host.context.issues.acceptCompletion
    host.context.issues.acceptCompletion = async (...args) => {
      const res = await realAccept(...args)
      host.roots.get(waiting.rootId)!.completionObligation = {
        profile: waiting.profile,
        openedAt: 0,
        closed: { kind: "manual-report", ref: "another-receipt", at: 1 },
      }
      return res
    }

    const { delivery } = await pass(host, waiting, "c-rival-before-done")
    expect(delivery).toMatchObject({
      status: "stopped",
      outcome: { reason: "obligation-closed-other" },
    })
    expect(host.issues.get("issue-1")?.status).not.toBe("done")
    expect(host.holds.get("issue-1")).toBeUndefined()
  })

  it("pauses without writing Done when the root is paused before the Done write", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    const realAccept = host.context.issues.acceptCompletion
    host.context.issues.acceptCompletion = async (...args) => {
      const res = await realAccept(...args)
      host.roots.get(waiting.rootId)!.status = "paused"
      return res
    }

    const { delivery } = await pass(host, waiting, "c-pause-before-done")
    expect(delivery).toMatchObject({
      status: "waiting",
      stage: "complete",
      wait: { kind: "control", reason: "paused" },
    })
    expect(host.issues.get("issue-1")?.status).not.toBe("done")
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()
  })

  it("refuses completing pr-reviewed when the remote PR was closed without merging", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    host.context.changesets.verifyPullRequest = async () => ({
      outcome: "invalid",
      reason: "closed",
    })
    const { delivery } = await pass(host, waiting, "c1")

    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.pending()).toEqual([expect.objectContaining({ kind: "recovery" })])
  })

  it("uses distinct changeset-publish subject for P07 publish approval", async () => {
    const host = createFakeHost()
    host.setReview("approve", true)
    const started = await startDelivery(host.env(host.botRun("r1").run), { issue: "MERC-12" })
    if (started.outcome !== "started") throw new Error()
    await pass(host, started.delivery, "a1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: running } = await pass(host, started.delivery, "a2")
    host.settleRun(running.issueRun!.id, "succeeded")
    await pass(host, running, "a3")
    const publishAsk = host.pending().find((d) => d.kind === "acceptance")
    expect(publishAsk?.subject).toEqual({ kind: "changeset-publish", id: "cs-1" })
  })

  it("restores the issue from Done when a Stop lands while waiting to retry settling", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    host.context.executionRoots.closeObligation = async () =>
      ({ outcome: "stale", currentRevision: 9 }) as never
    const statusBefore = host.issues.get("issue-1")!.status
    const { delivery: settling } = await pass(host, waiting, "c-settle-1")
    expect(settling).toMatchObject({
      status: "waiting",
      stage: "complete",
      wait: { kind: "control", reason: "settling" },
    })
    expect(host.issues.get("issue-1")!.status).toBe("done")

    // The person stops the root before the settling retry runs.
    host.roots.get(waiting.rootId)!.status = "cancelled"
    const { delivery: stopped } = await pass(host, waiting, "c-settle-2")
    expect(stopped).toMatchObject({ status: "stopped", outcome: { reason: "root-cancelled" } })
    expect(host.issues.get("issue-1")!.status).toBe(statusBefore)
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
  })

  it("does not revert Done when a person had already marked the issue Done before complete ran", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    // A person already completed the issue before the completion stage writes.
    const issue = host.issues.get("issue-1")!
    issue.status = "done"
    issue.statusCategory = "completed"
    host.context.executionRoots.closeObligation = async () => {
      host.roots.get(waiting.rootId)!.status = "cancelled"
      return { outcome: "settled" } as never
    }
    const { delivery } = await pass(host, waiting, "c-human-done")
    expect(delivery).toMatchObject({ status: "stopped", outcome: { reason: "root-cancelled" } })
    expect(host.issues.get("issue-1")!.status).toBe("done")
  })

  it("refuses moving pr-reviewed to Done when the remote PR head moved after acceptCompletion", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    let verifyCalls = 0
    const realVerify = host.context.changesets.verifyPullRequest!
    host.context.changesets.verifyPullRequest = async (id: string) => {
      verifyCalls += 1
      // First call (in accept) sees head-1 valid; second call (in complete right
      // before writing Done) observes a direct remote push.
      if (verifyCalls === 1) return realVerify(id)
      return { outcome: "invalid", reason: "head_moved" }
    }
    // Stub publish so we observe the return to publish without looping.
    host.context.changesets.publish = async () => ({
      outcome: "refused",
      reason: "head_mismatch",
    })

    const { delivery } = await pass(host, waiting, "c-remote-head-moved")
    expect(delivery).toMatchObject({
      status: "waiting",
      stage: "publish",
      wait: { kind: "publish-retry", reason: "head_mismatch" },
    })
    expect(delivery.acceptance).toBeUndefined()
    expect(delivery.receipt).toBeUndefined()
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.holds.get("issue-1")?.accepted).toBeUndefined()
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()
  })

  it("catches local head-2 published during remote verifyPullRequest before satisfying the hold", async () => {
    const host = createFakeHost()
    const waiting = await accepted(host)
    let verifyCalls = 0
    const realVerify = host.context.changesets.verifyPullRequest!
    host.context.changesets.verifyPullRequest = async (id: string) => {
      verifyCalls += 1
      const res = await realVerify(id)
      if (verifyCalls === 2) {
        host.setHead("head-2")
        await host.context.changesets.capture({
          rootId: waiting.rootId,
          title: "captured during verify",
          changesetId: "cs-1",
        })
        await host.context.changesets.publish({ changesetId: "cs-1" })
      }
      return res
    }

    const { delivery } = await pass(host, waiting, "c-head-during-verify")
    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(delivery.acceptance).toBeUndefined()
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.holds.get("issue-1")?.accepted).toBeUndefined()
    expect(host.pending()).toEqual([
      expect.objectContaining({ kind: "acceptance", subjectRevision: "head-2" }),
    ])
  })

  it("marks acceptance superseded when head-2 arrives while parked inside waitForEvent", async () => {
    const host = createFakeHost()
    const startedDelivery = await started(host)
    const { delivery: planned } = await pass(host, startedDelivery, "w1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: running } = await pass(host, planned, "w2")
    host.settleRun(running.issueRun!.id, "succeeded")

    // On the pass that enters accept and parks in waitForEvent, answer head-1
    // AND capture/publish head-2 while waiting.
    const { run } = host.botRun("w3")
    const realWait = run.step.waitForEvent as jest.Mock
    realWait.mockImplementationOnce(async () => {
      host.answer(keyOf(host, "acceptance"), "approve")
      host.setHead("head-2")
      await host.context.changesets.capture({
        rootId: running.rootId,
        title: "arrived during waitForEvent",
        changesetId: "cs-1",
      })
      await host.context.changesets.publish({ changesetId: "cs-1" })
      return { eventId: "ans" }
    })

    await advanceDelivery(host.env(run), running.id)
    const after = (await host.store.get(running.id))!
    expect(after).toMatchObject({ status: "waiting", stage: "accept" })
    expect(after.acceptance).toBeUndefined()
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.pending()).toEqual([
      expect.objectContaining({ kind: "acceptance", subjectRevision: "head-2" }),
    ])
    expect((await host.store.events(running.id)).some((e) => e.kind === "superseded")).toBe(true)
  })
})

describe("adversarial delivery hardening (P1-01, P1-04, P1-05, P1-08)", () => {
  it("rolls back Done and re-asks acceptance when head-2 publishes during issues.update (P1-01 / B01)", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")

    let injected = false
    const realUpdate = host.context.issues.update
    host.context.issues.update = async (ref, patch) => {
      const res = await realUpdate(ref, patch)
      if (!injected && patch.status === "done") {
        injected = true
        host.setHead("head-2")
        await host.context.changesets.capture({
          rootId: waiting.rootId,
          title: "late head during Done write",
          changesetId: "cs-1",
        })
        await host.context.changesets.publish({ changesetId: "cs-1" })
      }
      return res
    }

    const { delivery } = await pass(host, waiting, "b01-update-race")
    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(delivery.acceptance).toBeUndefined()
    expect(delivery.receipt).toBeUndefined()
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.holds.get("issue-1")).toMatchObject({ rootId: waiting.rootId })
    expect(host.holds.get("issue-1")?.accepted).toBeUndefined()
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()
    expect(host.pending()).toEqual([
      expect.objectContaining({ kind: "acceptance", subjectRevision: "head-2" }),
    ])

    // Approving head-2 completes with head-2's receipt.
    const nextAsk = host.pending()[0]!
    host.answer(nextAsk.requestKey, "approve")
    const { delivery: finished } = await pass(host, waiting, "b01-head-2")
    expect(finished).toMatchObject({ status: "completed", acceptance: { headSha: "head-2" } })
    expect(host.issues.get("issue-1")!.status).toBe("done")
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toMatchObject({
      ref: nextAsk.id,
    })
  })

  it("rolls back Done when Host closeObligation refuses with receipt-stale (P1-01)", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")

    const realClose = host.context.executionRoots.closeObligation
    host.context.executionRoots.closeObligation = async (input) => {
      host.setHead("head-2")
      await host.context.changesets.capture({
        rootId: waiting.rootId,
        title: "arrived during closeObligation",
        changesetId: "cs-1",
      })
      await host.context.changesets.publish({ changesetId: "cs-1" })
      return realClose(input)
    }

    const { delivery } = await pass(host, waiting, "b01-close-race")
    expect(delivery).toMatchObject({ status: "waiting", stage: "accept" })
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.holds.get("issue-1")).toMatchObject({ rootId: waiting.rootId })
    expect(host.holds.get("issue-1")?.accepted).toBeUndefined()
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()
  })

  it("invalidates a stale plan approval when requirements or assignee change, and preserves approval for unrelated edits (P1-04 / B03)", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "p1")

    // Unrelated metadata edits (priority, labels, estimate) keep approval valid.
    const issue = host.issues.get("issue-1")!
    issue.priority = "urgent"
    issue.labelIds = ["lbl-1"]
    issue.estimate = 5

    // Substantive edit: requirements & Character change while awaiting approval.
    issue.title = "Build archive utility"
    issue.description = "Archive expired items into cold storage."
    issue.assignee = { kind: "agent", id: "agent-2", label: "Archivist" }
    issue.assigneeId = "agent-2"

    // Approve the OLD revision 1 plan card.
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: replanned } = await pass(host, delivery, "p2")

    // Must NOT dispatch with old plan; must re-draft revision 2 with new Character.
    expect(host.runs.size).toBe(0)
    expect(replanned).toMatchObject({
      stage: "plan",
      status: "waiting",
      issueTitle: "Build archive utility",
      plan: { revision: 2 },
    })
    expect(host.agent.run).toHaveBeenLastCalledWith(
      expect.stringContaining("Build archive utility"),
      expect.objectContaining({ characterId: "agent-2" })
    )
    expect(host.pending()).toEqual([
      expect.objectContaining({
        kind: "plan",
        requestKey: `${delivery.id}:plan:2`,
      }),
    ])

    // Unrelated edit on revision 2 preserves approval and dispatches cleanly.
    issue.priority = "low"
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: dispatched } = await pass(host, delivery, "p3")
    expect(dispatched).toMatchObject({ stage: "execute", status: "waiting", attempt: 1 })
    expect(host.runs.size).toBe(1)
  })

  it("never runs a plan that does not record the inputs it was drafted for (P1-04)", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    const { delivery: drafted } = await pass(host, delivery, "p1")
    // A plan stored without its input digest cannot prove it still matches the
    // issue, so approving it must re-draft rather than dispatch.
    const { inputDigest: _dropped, ...withoutInputs } = drafted.plan!
    await host.store.put({ ...drafted, plan: withoutInputs as NonNullable<Delivery["plan"]> })

    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: replanned } = await pass(host, delivery, "p2")
    expect(host.runs.size).toBe(0)
    expect(replanned).toMatchObject({ stage: "plan", status: "waiting", plan: { revision: 2 } })
    expect(replanned.plan!.inputDigest).toMatch(/\S/)
    expect((await host.store.events(delivery.id)).some((e) => e.kind === "plan-stale")).toBe(true)
  })

  it("retries failed completion hold and worktree cleanup after a delivery stops without touching newer holds (P1-05 / B04)", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "s1")
    host.answer(keyOf(host, "plan"), "approve")
    await pass(host, delivery, "s2")
    expect(host.holds.get("issue-1")).toMatchObject({ rootId: delivery.rootId })

    // Stop the root, and inject a transient failure on the first releaseCompletion & releaseWorkspace.
    await host.context.executionRoots.stop(delivery.rootId)
    let failReleaseHold = true
    let failReleaseWs = true
    const realReleaseHold = host.context.issues.releaseCompletion
    const realReleaseWs = host.context.executionRoots.releaseWorkspace
    host.context.issues.releaseCompletion = async (ref, rootId) => {
      if (failReleaseHold) {
        failReleaseHold = false
        throw new Error("transient db lock")
      }
      return realReleaseHold(ref, rootId)
    }
    host.context.executionRoots.releaseWorkspace = async (rootId) => {
      if (failReleaseWs) {
        failReleaseWs = false
        throw new Error("transient ws lock")
      }
      return realReleaseWs(rootId)
    }

    const { delivery: stopped } = await pass(host, delivery, "s-stop")
    expect(stopped.status).toBe("stopped")
    expect(stopped.pendingCleanup).toEqual(["release-hold", "release-workspace"])
    expect(host.holds.get("issue-1")).toMatchObject({ rootId: delivery.rootId })

    // Manual advance retries pendingCleanup on the stopped delivery and frees the hold.
    const { summary, delivery: cleaned } = await pass(host, delivery, "s-cleanup")
    expect(summary.outcome).toBe("ended")
    expect(cleaned.pendingCleanup).toBeUndefined()
    expect(host.holds.get("issue-1")).toBeUndefined()

    // A second delivery starts and places its own hold; re-running cleanup on cycle 1 never affects cycle 2.
    const second = await started(host)
    await pass(host, second, "s2-1")
    host.answer(keyOf(host, "plan"), "approve")
    await pass(host, second, "s2-2")
    expect(host.holds.get("issue-1")).toMatchObject({ rootId: second.rootId })
    await pass(host, delivery, "s-cleanup-again")
    expect(host.holds.get("issue-1")).toMatchObject({ rootId: second.rootId })
  })

  it("targets Project-bound repository root B instead of Workspace primary root A (P1-08)", async () => {
    const host = createFakeHost()
    host.workspaces.set("ws-1", {
      id: "ws-1",
      roots: [
        { id: "root-a", path: "/repos/repo-a", isPrimary: true },
        { id: "root-b", path: "/repos/repo-b", isPrimary: false },
      ],
    })
    host.projects.set("ip-1", {
      ...host.projects.get("ip-1")!,
      resources: [{ kind: "workspace-root", rootId: "root-b", addedAt: 1 }],
    })

    const delivery = await started(host)
    const { delivery: planned } = await pass(host, delivery, "m1")
    expect(planned.targetRoot).toMatchObject({
      rootId: "root-b",
      path: "/repos/repo-b",
      explicit: true,
    })

    host.answer(keyOf(host, "plan"), "approve")
    await pass(host, delivery, "m2")
    expect(host.calls).toContain(`acquire:${delivery.branch}@root-b`)
  })

  it("defers github-repo-only multi-repo Projects to Host without forcing primary root A (R3-C1)", async () => {
    const host = createFakeHost()
    host.workspaces.set("ws-1", {
      id: "ws-1",
      roots: [
        { id: "root-a", path: "/repos/repo-a", isPrimary: true },
        { id: "root-b", path: "/repos/repo-b", isPrimary: false },
      ],
    })
    host.projects.set("ip-1", {
      ...host.projects.get("ip-1")!,
      resources: [{ kind: "github-repo", repoFullName: "acme/repo-b", addedAt: 1 }],
    })
    const acquiredInputs: unknown[] = []
    const realAcquire = host.context.executionRoots.acquireWorkspace
    host.context.executionRoots.acquireWorkspace = async (input) => {
      acquiredInputs.push(input)
      const view = await realAcquire(input)
      return { ...view, sourceRootId: "root-b" }
    }

    const delivery = await started(host)
    await pass(host, delivery, "gh-1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: dispatched } = await pass(host, delivery, "gh-2")

    expect(acquiredInputs[0]).toMatchObject({ issueProjectId: "ip-1" })
    expect(acquiredInputs[0]).not.toHaveProperty("workspaceRootId")
    expect(dispatched.targetRoot).toMatchObject({ rootId: "root-b", path: "/repos/repo-b" })
    expect(dispatched.workspace?.sourceRootId).toBe("root-b")
  })

  it("preserves statusBeforeDone and retries rollback if rolling back Done fails transiently (R3-H2)", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")

    let failRollbackOnce = true
    const realUpdate = host.context.issues.update
    host.context.issues.update = async (ref, patch) => {
      if (patch.status === "done") {
        const res = await realUpdate(ref, patch)
        host.setHead("head-2")
        await host.context.changesets.capture({
          rootId: waiting.rootId,
          title: "late head",
          changesetId: "cs-1",
        })
        await host.context.changesets.publish({ changesetId: "cs-1" })
        return res
      }
      if (failRollbackOnce) {
        failRollbackOnce = false
        return { applied: 0, skipped: 1, failed: 0 }
      }
      return realUpdate(ref, patch)
    }

    // First pass: rollback fails -> stays in complete/settling with statusBeforeDone intact.
    const { delivery: stuck } = await pass(host, waiting, "rb-1")
    expect(stuck).toMatchObject({
      stage: "complete",
      status: "waiting",
      wait: { kind: "control", reason: "settling" },
    })
    expect(stuck.statusBeforeDone).toBeDefined()
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()

    // Second pass: rollback succeeds -> Issue restored, hold re-placed, routes to accept for head-2.
    const { delivery: recovered } = await pass(host, waiting, "rb-2")
    expect(recovered).toMatchObject({ stage: "accept", status: "waiting" })
    expect(recovered.statusBeforeDone).toBeUndefined()
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.holds.get("issue-1")?.accepted).toBeUndefined()
  })

  it("rolls back Done when remote verifyPullRequest detects a direct GitHub push after issues.update (R3-H3)", async () => {
    const host = createFakeHost()
    const waiting = await toAcceptance(host)
    host.answer(keyOf(host, "acceptance"), "approve")

    let verifyCount = 0
    const realVerify = host.context.changesets.verifyPullRequest!
    host.context.changesets.verifyPullRequest = async (id) => {
      verifyCount += 1
      // Call 1: accept stage; Call 2: complete pre-hold; Call 3: complete post-Done before closeObligation.
      if (verifyCount === 3) {
        return { outcome: "invalid", reason: "head_moved" }
      }
      return realVerify(id)
    }

    const { delivery } = await pass(host, waiting, "remote-post-done")
    expect(delivery.status).toBe("waiting")
    expect(host.issues.get("issue-1")!.status).not.toBe("done")
    expect(host.holds.get("issue-1")?.accepted).toBeUndefined()
    expect(host.roots.get(waiting.rootId)?.completionObligation?.closed).toBeUndefined()
  })

  it("releases stale worktree from repo A and acquires repo B when Project target root changes after dispatch (R3-H4)", async () => {
    const host = createFakeHost()
    host.workspaces.set("ws-1", {
      id: "ws-1",
      roots: [
        { id: "root-a", path: "/repos/repo-a", isPrimary: true },
        { id: "root-b", path: "/repos/repo-b", isPrimary: false },
      ],
    })
    host.projects.set("ip-1", {
      ...host.projects.get("ip-1")!,
      resources: [{ kind: "workspace-root", rootId: "root-a", addedAt: 1 }],
    })
    const delivery = await started(host)
    await pass(host, delivery, "sw-1")
    host.answer(keyOf(host, "plan"), "approve")
    const { delivery: running } = await pass(host, delivery, "sw-2")
    expect(host.calls).toContain(`acquire:${delivery.branch}@root-a`)

    // Run fails -> recovery retry, meanwhile Project binding moves to root-b.
    host.settleRun(running.issueRun!.id, "failed")
    await pass(host, delivery, "sw-3")
    host.projects.set("ip-1", {
      ...host.projects.get("ip-1")!,
      resources: [{ kind: "workspace-root", rootId: "root-b", addedAt: 2 }],
    })
    host.answer(keyOf(host, "recovery"), "approve")
    const { delivery: replanned } = await pass(host, delivery, "sw-4")

    expect(replanned).toMatchObject({ stage: "plan", status: "waiting", plan: { revision: 2 } })
    expect(replanned.workspace).toBeUndefined()
    expect(host.calls).toContain(`release:${delivery.rootId}`)

    host.answer(keyOf(host, "plan"), "approve")
    await pass(host, delivery, "sw-5")
    expect(host.calls).toContain(`acquire:${delivery.branch}@root-b`)
  })

  it("retires the pending plan decision via expire when stale plan routes back to readiness (R3-M5)", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    await pass(host, delivery, "exp-1")
    expect(host.pending()).toHaveLength(1)

    // Reassign to human while plan:1 is still pending -> must route to readiness AND expire plan:1.
    host.issues.get("issue-1")!.assignee = { kind: "human", id: "u-1" }
    const { delivery: backToReadiness } = await pass(host, delivery, "exp-2")
    expect(backToReadiness).toMatchObject({ stage: "readiness", status: "waiting" })
    expect(host.pending().filter((d) => d.kind === "plan")).toEqual([])
    expect(host.pending()).toEqual([expect.objectContaining({ kind: "clarification" })])
  })

  it("re-drafts immediately on replay when inputs changed after draft save but before decision request (R3-L7)", async () => {
    const host = createFakeHost()
    const delivery = await started(host)
    const { delivery: planned } = await pass(host, delivery, "l7-1")
    // Simulate crash before decision was created: remove decision from Host while keeping saved plan.
    host.decisions.clear()
    host.issues.get("issue-1")!.description = "Changed before decision requested."

    const { delivery: redrafted } = await pass(host, planned, "l7-2")
    expect(redrafted.plan?.revision).toBe(2)
    expect(host.agent.run).toHaveBeenLastCalledWith(
      expect.stringContaining("Changed before decision requested."),
      expect.anything()
    )
  })
})
