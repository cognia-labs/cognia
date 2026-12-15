/** @jest-environment jsdom */

import {
  ONLINE_EVAL_CLAIM_LEASE_MS,
  claimQueuedOnlineEvals,
  deferOnlineEval,
  pruneOnlineEvalData,
  deleteOnlinePolicy,
  enqueueOnlineEval,
  listEnabledOnlinePolicies,
  listObservationsForTrace,
  listOnlinePolicies,
  listRecentObservations,
  putObservations,
  putOnlinePolicy,
  readBudget,
  recordNegativeOnlineFeedback,
  reserveOnlineEvalBudget,
  settleOnlineEvalBudget,
  setOnlineEvalState,
  skipOnlineEval,
} from "./eval-online"
import { InvalidOnlineEvalPolicyError } from "./eval-online"
import { budgetDayKey, queueDedupeKey, type EvalOnlinePolicyRow } from "./eval-online-types"
import { buildObservation, type EvalObservationV1 } from "@cognia/eval-core"
import { getDb } from "./schema"
import { createDbTestFixture, DB_TEST_TIMEOUT_MS } from "./test-fixture"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().evalObservations.clear()
  await getDb().evalOnlinePolicies.clear()
  await getDb().evalOnlineQueue.clear()
  await getDb().evalOnlineBudget.clear()
}, DB_TEST_TIMEOUT_MS)

function policy(overrides: Partial<EvalOnlinePolicyRow> = {}): EvalOnlinePolicyRow {
  return {
    schema: "cognia-online-eval-policy/v1",
    id: "p1",
    versionId: "p1@1",
    name: "Chat quality",
    enabled: true,
    shadow: false,
    selector: {},
    deterministicEvaluatorVersionIds: ["det@1"],
    judgeEvaluatorVersionIds: [],
    sampling: { judgeRate: 0.05, judgeDailyMax: 200 },
    budget: { dailyUsdCap: 5 },
    escalation: {
      thresholdBand: 0.1,
      onEvaluatorConflict: true,
      onJudgeParseFailure: true,
      onNegativeFeedback: true,
    },
    workspaceId: "w1",
    enabledFlag: 1,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function observation(id: string, traceId: string): EvalObservationV1 {
  return buildObservation({
    id,
    scope: { traceId },
    origin: "online",
    evaluatorVersionId: "det@1",
    score: {
      scorerId: "tool-selection",
      dimension: "tool-use",
      status: "scored",
      value: 1,
      passed: true,
    },
    createdAt: 10,
  })
}

describe("policies", () => {
  it("derives enabledFlag from enabled so Dexie can index it", async () => {
    await putOnlinePolicy(policy({ enabled: false, enabledFlag: 1 }))
    const [stored] = await listOnlinePolicies("w1")
    expect(stored.enabledFlag).toBe(0)
  })

  it("lists only the enabled policies for a workspace", async () => {
    await putOnlinePolicy(policy({ id: "on" }))
    await putOnlinePolicy(policy({ id: "off", enabled: false }))
    await putOnlinePolicy(policy({ id: "elsewhere", workspaceId: "w2" }))
    const enabled = await listEnabledOnlinePolicies("w1")
    expect(enabled.map((row) => row.id)).toEqual(["on"])
  })

  it("deletes a policy", async () => {
    await putOnlinePolicy(policy())
    await deleteOnlinePolicy("p1")
    expect(await listOnlinePolicies()).toEqual([])
  })
})

describe("queue", () => {
  it("dedupes a trace re-offered under the same policy version", async () => {
    // A retry, a second transport, or a replayed buffer must resolve to the
    // SAME work item — otherwise the trace is scored, and charged, twice.
    const first = await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 1,
    })
    const second = await enqueueOnlineEval({
      id: "q2",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 2,
    })
    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.row.id).toBe("q1")
    expect(await getDb().evalOnlineQueue.count()).toBe(1)
    expect(first.row.dedupeKey).toBe(queueDedupeKey("p1@1", "t1"))
  })

  it("treats a NEW policy version as new work on the same trace", async () => {
    await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 1,
    })
    const next = await enqueueOnlineEval({
      id: "q2",
      policyId: "p1",
      policyVersionId: "p1@2",
      traceId: "t1",
      now: 2,
    })
    expect(next.created).toBe(true)
  })

  it("claims queued rows oldest-first and leaves settled ones alone", async () => {
    await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 5,
    })
    await enqueueOnlineEval({
      id: "q2",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t2",
      now: 1,
    })
    await setOnlineEvalState("q1", "done")
    const claimed = await claimQueuedOnlineEvals(10)
    expect(claimed.map((row) => row.id)).toEqual(["q2"])
    expect(claimed[0]).toMatchObject({ state: "running", attempts: 1 })
    expect(await claimQueuedOnlineEvals(10)).toEqual([])
  })

  // Audit A14: a row claimed by a process that died stayed `running` across
  // every restart until the abandonment sweep deleted it unscored.
  it("re-claims a row whose claim lease expired, and only then", async () => {
    await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 1,
    })
    const claimedAt = 1_000
    expect((await claimQueuedOnlineEvals(10, claimedAt)).map((row) => row.id)).toEqual(["q1"])
    // Still inside the lease: another drain must not take it.
    expect(await claimQueuedOnlineEvals(10, claimedAt + ONLINE_EVAL_CLAIM_LEASE_MS - 1)).toEqual([])
    const reclaimed = await claimQueuedOnlineEvals(10, claimedAt + ONLINE_EVAL_CLAIM_LEASE_MS)
    expect(reclaimed.map((row) => row.id)).toEqual(["q1"])
    expect(reclaimed[0]).toMatchObject({ state: "running", attempts: 2 })
  })

  it("charges a reservation an interrupted claim left behind, on the day it was taken", async () => {
    await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 1,
    })
    const reservedAt = Date.parse("2026-08-30T23:59:00Z")
    await claimQueuedOnlineEvals(10, reservedAt)
    expect(await reserveOnlineEvalBudget("p1", 2, 5, reservedAt, "q1")).toBe(true)
    expect(await getDb().evalOnlineQueue.get("q1")).toMatchObject({ reservedUsd: 2, reservedAt })
    // The process dies here. The next claim, after midnight and the lease:
    const later = reservedAt + ONLINE_EVAL_CLAIM_LEASE_MS
    const [row] = await claimQueuedOnlineEvals(10, later)
    expect(row).toMatchObject({ id: "q1", reservedUsd: 0 })
    expect(row.reservedAt).toBeUndefined()
    // The call may have been made: charged in full, on the reservation's day.
    expect(await readBudget("p1", reservedAt)).toMatchObject({ reservedUsd: 0, spentUsd: 2 })
  })

  it("clears the row's reservation when it settles", async () => {
    await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 1,
    })
    const now = Date.parse("2026-08-30T10:00:00Z")
    await reserveOnlineEvalBudget("p1", 2, 5, now, "q1")
    await settleOnlineEvalBudget("p1", 2, 0, false, now, now, "q1")
    const row = await getDb().evalOnlineQueue.get("q1")
    expect(row?.reservedUsd).toBe(0)
    expect(row?.reservedAt).toBeUndefined()
  })

  // Audit A12: a trace not yet evaluable goes back to the queue — not
  // claimable before its retry time, so it does not starve the rows behind it.
  it("holds a deferred row back until its retry time", async () => {
    await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 1,
    })
    await enqueueOnlineEval({
      id: "q2",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t2",
      now: 2,
    })
    await claimQueuedOnlineEvals(1, 100)
    await deferOnlineEval("q1", 5_000, 100)
    expect((await claimQueuedOnlineEvals(1, 200)).map((row) => row.id)).toEqual(["q2"])
    expect(await claimQueuedOnlineEvals(10, 4_999)).toEqual([])
    const [row] = await claimQueuedOnlineEvals(10, 5_000)
    expect(row).toMatchObject({ id: "q1", attempts: 2 })
    expect(row.retryAt).toBeUndefined()
  })

  it("records WHY a trace was skipped instead of dropping or retrying it", async () => {
    await enqueueOnlineEval({
      id: "q1",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t1",
      now: 1,
    })
    await skipOnlineEval("q1", "skipped-budget")
    const row = await getDb().evalOnlineQueue.get("q1")
    expect(row?.state).toBe("skipped")
    expect(row?.skipReason).toBe("skipped-budget")
    // Terminal: a budget refusal must not come back around as queued work.
    expect(await claimQueuedOnlineEvals(10)).toEqual([])
  })
})

describe("budget ledger", () => {
  it("starts a day at zero without writing a row", async () => {
    const row = await readBudget("p1", Date.parse("2026-08-30T10:00:00Z"))
    expect(row).toMatchObject({ spentUsd: 0, reservedUsd: 0, judgedCount: 0, day: "2026-08-30" })
    expect(await getDb().evalOnlineBudget.count()).toBe(0)
  })

  it("reserves up to the cap and refuses the request that would breach it", async () => {
    const now = Date.parse("2026-08-30T10:00:00Z")
    expect(await reserveOnlineEvalBudget("p1", 4, 5, now)).toBe(true)
    // 4 + 1.5 > 5 — refused BEFORE the call, not apologised for after.
    expect(await reserveOnlineEvalBudget("p1", 1.5, 5, now)).toBe(false)
    expect(await reserveOnlineEvalBudget("p1", 1, 5, now)).toBe(true)
    expect((await readBudget("p1", now)).reservedUsd).toBe(5)
  })

  it("counts a concurrent reservation, so two callers cannot both fit", async () => {
    const now = Date.parse("2026-08-30T10:00:00Z")
    await reserveOnlineEvalBudget("p1", 3, 5, now)
    expect(await reserveOnlineEvalBudget("p1", 3, 5, now)).toBe(false)
  })

  it("releases the reservation and records actual spend on settle", async () => {
    const now = Date.parse("2026-08-30T10:00:00Z")
    await reserveOnlineEvalBudget("p1", 2, 5, now)
    await settleOnlineEvalBudget("p1", 2, 0.4, true, now)
    const row = await readBudget("p1", now)
    expect(row.reservedUsd).toBe(0)
    expect(row.spentUsd).toBe(0.4)
    expect(row.judgedCount).toBe(1)
  })

  it("charges a FAILED call that still cost money", async () => {
    // Releasing without charging leaks a little of the cap on every error.
    const now = Date.parse("2026-08-30T10:00:00Z")
    await reserveOnlineEvalBudget("p1", 2, 5, now)
    await settleOnlineEvalBudget("p1", 2, 0.25, false, now)
    const row = await readBudget("p1", now)
    expect(row.spentUsd).toBe(0.25)
    expect(row.judgedCount).toBe(0)
  })

  it("keeps a separate ledger per UTC day", async () => {
    const monday = Date.parse("2026-08-30T23:00:00Z")
    const tuesday = Date.parse("2026-08-31T01:00:00Z")
    await reserveOnlineEvalBudget("p1", 4, 5, monday)
    expect(budgetDayKey(monday)).not.toBe(budgetDayKey(tuesday))
    // Yesterday's spend must not consume today's cap.
    expect(await reserveOnlineEvalBudget("p1", 4, 5, tuesday)).toBe(true)
  })

  it("settles against the reservation day across UTC midnight", async () => {
    const reservedAt = Date.parse("2026-08-30T23:59:00Z")
    const settledAt = Date.parse("2026-08-31T00:01:00Z")
    await reserveOnlineEvalBudget("p1", 2, 5, reservedAt)
    await settleOnlineEvalBudget("p1", 2, 0.5, true, reservedAt, settledAt)
    expect(await readBudget("p1", reservedAt)).toMatchObject({
      reservedUsd: 0,
      spentUsd: 0.5,
      judgedCount: 1,
    })
  })
})

describe("observations", () => {
  it("stores and reads back by trace", async () => {
    await putObservations([observation("o1", "t1"), observation("o2", "t2")])
    const forTrace = await listObservationsForTrace("t1")
    expect(forTrace.map((row) => row.id)).toEqual(["o1"])
  })

  it("is a no-op on an empty write rather than opening a transaction", async () => {
    await putObservations([])
    expect(await getDb().evalObservations.count()).toBe(0)
  })

  it("reads recent observations by origin", async () => {
    await putObservations([observation("o1", "t1")])
    expect((await listRecentObservations("online", 0)).map((row) => row.id)).toEqual(["o1"])
    expect(await listRecentObservations("offline", 0)).toEqual([])
    expect(await listRecentObservations("online", 100)).toEqual([])
  })
})

describe("pruneOnlineEvalData", () => {
  const DAY = 86_400_000

  it("keeps unsettled queue work however old it is", async () => {
    // Age is not a reason to forget something that has not finished; deleting
    // a `queued` row because it is old drops the work silently.
    await enqueueOnlineEval({
      id: "stale-queued",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t-old",
      now: 0,
    })
    await enqueueOnlineEval({
      id: "stale-done",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t-done",
      now: 0,
    })
    await setOnlineEvalState("stale-done", "done", {}, 0)

    const removed = await pruneOnlineEvalData({
      observationsBefore: 10 * DAY,
      queueBefore: 10 * DAY,
      budgetBefore: 10 * DAY,
      abandonedBefore: 0,
    })

    expect(removed).toBe(1)
    expect(await getDb().evalOnlineQueue.get("stale-queued")).toBeDefined()
    expect(await getDb().evalOnlineQueue.get("stale-done")).toBeUndefined()
  })

  it("prunes observations and budget rows past their windows, keeping fresh ones", async () => {
    await putObservations([
      { ...observation("old", "t1"), createdAt: 1 },
      { ...observation("fresh", "t2"), createdAt: 20 * DAY },
    ])
    await reserveOnlineEvalBudget("p1", 1, 5, 1)
    await reserveOnlineEvalBudget("p1", 1, 5, 20 * DAY)

    await pruneOnlineEvalData({
      observationsBefore: 10 * DAY,
      queueBefore: 10 * DAY,
      budgetBefore: 10 * DAY,
      abandonedBefore: 0,
    })

    expect((await getDb().evalObservations.toArray()).map((row) => row.id)).toEqual(["fresh"])
    expect((await getDb().evalOnlineBudget.toArray()).map((row) => row.day)).toEqual([
      budgetDayKey(20 * DAY),
    ])
  })
})

describe("policy validation on the write path", () => {
  it("refuses to store a judging policy with no daily cap", async () => {
    // The invariant has to live on the write path. Enforced only in a
    // validator the caller may forget, it holds until the second caller.
    await expect(
      putOnlinePolicy(
        policy({ judgeEvaluatorVersionIds: ["rubric@1"], budget: { dailyUsdCap: 0 } })
      )
    ).rejects.toThrow(InvalidOnlineEvalPolicyError)
    expect(await getDb().evalOnlinePolicies.count()).toBe(0)
  })

  it("reports every problem, not just the first", async () => {
    await expect(
      putOnlinePolicy(
        policy({
          name: "  ",
          sampling: { judgeRate: 2, judgeDailyMax: 200 },
        })
      )
    ).rejects.toMatchObject({ problems: expect.arrayContaining(["name is required"]) })
  })

  it("still stores a valid policy", async () => {
    await putOnlinePolicy(policy())
    expect(await getDb().evalOnlinePolicies.count()).toBe(1)
  })
})

describe("abandoned queue rows", () => {
  it("reaps unsettled work whose worker never came back", async () => {
    // The settled-only sweep can never reach these, so without this they are
    // immortal and the queue grows without bound.
    await enqueueOnlineEval({
      id: "stranded",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t-stranded",
      now: 0,
    })
    await enqueueOnlineEval({
      id: "recent",
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: "t-recent",
      now: 40 * 86_400_000,
    })

    await pruneOnlineEvalData({
      observationsBefore: 0,
      queueBefore: 0,
      budgetBefore: 0,
      abandonedBefore: 30 * 86_400_000,
    })

    expect((await getDb().evalOnlineQueue.toArray()).map((row) => row.id)).toEqual(["recent"])
  })
})

it("settles obsolete queued work on disable, delete or version replacement", async () => {
  await putOnlinePolicy(policy())
  for (const [i, mode] of ["replace", "disable", "delete"].entries()) {
    const versionId = "version-" + i
    await putOnlinePolicy(policy({ versionId }))
    await enqueueOnlineEval({
      id: mode,
      traceId: "t1",
      policyId: "p1",
      policyVersionId: versionId,
      now: i,
    })
    if (mode === "delete") await deleteOnlinePolicy("p1")
    else
      await putOnlinePolicy(
        policy({
          versionId: mode === "replace" ? "replaced" : versionId,
          enabled: mode !== "disable",
        })
      )
    expect(await getDb().evalOnlineQueue.get(mode)).toMatchObject({
      state: "skipped",
      skipReason: "skipped-policy-gone",
    })
  }
})

it("reserves the judge count once and refuses stale policies before dispatch", async () => {
  const p = policy({ sampling: { judgeRate: 1, judgeDailyMax: 1 } })
  await putOnlinePolicy(p)
  for (const id of ["first", "second"])
    await enqueueOnlineEval({
      id,
      policyId: p.id,
      policyVersionId: p.versionId,
      traceId: id,
      now: 1,
    })
  await claimQueuedOnlineEvals(2, 10)
  const results = await Promise.all(
    ["first", "second"].map((id) => reserveOnlineEvalBudget(p.id, 1, 10, 10, id, p))
  )
  expect(results.filter(Boolean)).toHaveLength(1)
  expect((await readBudget(p.id, 10)).dispatchedCount).toBe(1)
  await deleteOnlinePolicy(p.id)
  expect(await reserveOnlineEvalBudget(p.id, 1, 10, 20, "second", p)).toBe(false)
})

it("makes progress for both fresh work and due retries in the same burst", async () => {
  for (let i = 0; i < 24; i++) {
    const id = "work-" + i
    await enqueueOnlineEval({
      id,
      policyId: "p1",
      policyVersionId: "p1@1",
      traceId: id,
      now: i + 1,
    })
    if (i < 20) await deferOnlineEval(id, 100, 80)
  }
  const claimed = await claimQueuedOnlineEvals(10, 100)
  expect(claimed.filter((r) => r.enqueuedAt > 20)).toHaveLength(4)
  expect(claimed.filter((r) => r.enqueuedAt <= 20)).toHaveLength(6)
})

it("commits the verdict before settlement and retries only the ledger after retirement", async () => {
  const { drainOnlineEvalQueue } = await import("@/lib/ai/eval/online/worker")
  const active = policy({
    deterministicEvaluatorVersionIds: [],
    judgeEvaluatorVersionIds: ["rubric@1"],
    judge: {
      providerId: "judge",
      modelId: "independent",
      rubric: "Be exact",
      inputPerMillion: 1,
      outputPerMillion: 2,
    },
    sampling: { judgeRate: 1, judgeDailyMax: 10 },
  })
  await putOnlinePolicy(active)
  const now = Date.parse("2026-08-30T23:59:59Z")
  await enqueueOnlineEval({
    id: "q1",
    policyId: active.id,
    policyVersionId: active.versionId,
    traceId: "t1",
    now,
  })
  const complete = jest.fn(async () => '{"pass":true,"confidence":1}')
  const result = await drainOnlineEvalQueue(20, {
    now: () => now,
    policies: () => [active],
    loadSpans: async () => [
      {
        id: "root",
        spanId: "root",
        traceId: "t1",
        sessionId: "s",
        startTime: 1,
        endTime: 2,
        surface: "chat",
        operationName: "invoke_agent",
        providerName: "anthropic",
        status: "ok",
        inputPreview: "question",
        outputPreview: "answer",
      },
    ],
    resolveJudge: async () => ({ complete }),
    settle: async () => {
      throw new Error("transaction aborted")
    },
  })
  const held = (await readBudget(active.id, now)).reservedUsd
  expect(held).toBeGreaterThan(0)
  expect(await listObservationsForTrace("t1")).toHaveLength(1)
  expect(result).toMatchObject({ deferred: 1, failed: 0 })
  await deleteOnlinePolicy(active.id)
  const resume = () =>
    drainOnlineEvalQueue(20, {
      now: () => now + ONLINE_EVAL_CLAIM_LEASE_MS + 1,
      policies: () => [],
      resolveJudge: async () => ({ complete }),
    })
  expect((await resume()).claimed).toBe(1)
  expect((await resume()).claimed).toBe(0)
  expect(complete).toHaveBeenCalledTimes(1)
  expect(await readBudget(active.id, now)).toMatchObject({
    reservedUsd: 0,
    spentUsd: held,
    judgedCount: 1,
    dispatchedCount: 1,
  })
  expect(await getDb().evalOnlineQueue.get("q1")).toMatchObject({ state: "done", reservedUsd: 0 })
  expect(await listObservationsForTrace("t1")).toHaveLength(1)
})

it("does not reopen a budget refusal or escalate an opted-out policy on feedback", async () => {
  const optedOut = policy({
    id: "off",
    versionId: "off@1",
    escalation: { ...policy().escalation, onNegativeFeedback: false },
  })
  for (const p of [policy(), optedOut]) {
    await putOnlinePolicy(p)
    await enqueueOnlineEval({
      id: p.id,
      policyId: p.id,
      policyVersionId: p.versionId,
      traceId: "trace",
      now: 1,
    })
    await skipOnlineEval(p.id, "skipped-budget", 2)
  }
  expect(await recordNegativeOnlineFeedback("trace", 3)).toBe(1)
  expect(await recordNegativeOnlineFeedback("trace", 4)).toBe(0)
  expect(await claimQueuedOnlineEvals(20, 5)).toEqual([])
  expect(await getDb().evalOnlineQueue.get("p1")).toMatchObject({
    state: "skipped",
    skipReason: "skipped-budget",
    needsReview: true,
  })
  expect((await getDb().evalOnlineQueue.get("off"))?.needsReview).toBeUndefined()
})
