/**
 * Accessors for the online-evaluation tables (Dexie v211).
 *
 * The budget functions mirror `DexieEvalOrchestratorRepository.reserveTask`:
 * spend is RESERVED inside an `rw` transaction before dispatch and settled
 * after. Checking spend after the call is how a cap gets exceeded by exactly
 * one request, every time.
 */

import { getDb } from "./schema"
import {
  budgetDayKey,
  budgetRowId,
  queueDedupeKey,
  type EvalObservationRow,
  type EvalOnlineBudgetRow,
  type EvalOnlinePolicyRow,
  type EvalOnlineQueueRow,
  type EvalOnlineQueueState,
  type OnlineEvalSkipReason,
  type OnlineJudgeSettlement,
} from "./eval-online-types"
import { validateOnlineEvalPolicy } from "@cognia/eval-core"

// ── Policies ────────────────────────────────────────────────────────────────

export async function listOnlinePolicies(workspaceId?: string): Promise<EvalOnlinePolicyRow[]> {
  const table = getDb().evalOnlinePolicies
  return workspaceId ? table.where("workspaceId").equals(workspaceId).toArray() : table.toArray()
}

/** Enabled policies only — the read the trace path makes on every root span. */
export async function listEnabledOnlinePolicies(
  workspaceId: string
): Promise<EvalOnlinePolicyRow[]> {
  return getDb()
    .evalOnlinePolicies.where("[workspaceId+enabledFlag]")
    .equals([workspaceId, 1])
    .toArray()
}

/**
 * Thrown instead of writing a policy that cannot be honoured. The budget rule
 * in particular is not advisory: an LLM judge with no daily cap, pointed at a
 * production trace stream, is an unbounded bill.
 */
export class InvalidOnlineEvalPolicyError extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(`Invalid online evaluation policy: ${problems.join("; ")}`)
    this.name = "InvalidOnlineEvalPolicyError"
    this.problems = problems
  }
}

/**
 * Validation lives HERE, on the only write path, rather than in the caller.
 * A rule enforced by whoever remembers to call the validator is a rule that
 * holds until the second caller.
 */
export async function putOnlinePolicy(policy: EvalOnlinePolicyRow): Promise<void> {
  const problems = validateOnlineEvalPolicy(policy)
  if (problems.length > 0) throw new InvalidOnlineEvalPolicyError(problems)
  const db = getDb()
  await db.transaction("rw", db.evalOnlinePolicies, db.evalOnlineQueue, async () => {
    const previous = await db.evalOnlinePolicies.get(policy.id)
    if (previous?.versionId === policy.versionId) {
      const spec = (row: EvalOnlinePolicyRow) => ({
        selector: row.selector,
        deterministic: row.deterministicEvaluatorVersionIds,
        judge: row.judge,
        judges: row.judgeEvaluatorVersionIds,
        sampling: row.sampling,
        budget: row.budget,
        escalation: row.escalation,
        shadow: row.shadow,
      })
      if (JSON.stringify(spec(previous)) !== JSON.stringify(spec(policy)))
        throw new InvalidOnlineEvalPolicyError(["editing a policy requires a new version"])
    }
    await db.evalOnlinePolicies.put({ ...policy, enabledFlag: policy.enabled ? 1 : 0 })
    await retireWork(policy.id, policy.enabled ? policy.versionId : undefined)
  })
}

export async function deleteOnlinePolicy(id: string): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.evalOnlinePolicies, db.evalOnlineQueue, async () => {
    await db.evalOnlinePolicies.delete(id)
    await retireWork(id)
  })
}

async function retireWork(id: string, currentVersion?: string) {
  await getDb()
    .evalOnlineQueue.where("[policyId+state]")
    .equals([id, "queued"])
    .filter((row) => !row.pendingSettlement && row.policyVersionId !== currentVersion)
    .modify({ state: "skipped", skipReason: "skipped-policy-gone", updatedAt: Date.now() })
}

// ── Queue ───────────────────────────────────────────────────────────────────

export interface EnqueueOnlineEvalInput {
  id: string
  policyId: string
  policyVersionId: string
  traceId: string
  now: number
}

/**
 * Returns the row, whether it was just created or already existed.
 *
 * `dedupeKey` is a unique index, so a trace offered twice — a retry, a second
 * transport, a restarted session replaying its buffer — resolves to the SAME
 * work item instead of a second charge against the budget.
 */
export async function enqueueOnlineEval(
  input: EnqueueOnlineEvalInput
): Promise<{ row: EvalOnlineQueueRow; created: boolean }> {
  const db = getDb()
  const dedupeKey = queueDedupeKey(input.policyVersionId, input.traceId)
  return db.transaction("rw", db.evalOnlineQueue, async () => {
    const existing = await db.evalOnlineQueue.where("dedupeKey").equals(dedupeKey).first()
    if (existing) return { row: existing, created: false }
    const row: EvalOnlineQueueRow = {
      id: input.id,
      policyId: input.policyId,
      policyVersionId: input.policyVersionId,
      traceId: input.traceId,
      dedupeKey,
      state: "queued",
      reservedUsd: 0,
      attempts: 0,
      enqueuedAt: input.now,
      updatedAt: input.now,
    }
    await db.evalOnlineQueue.add(row)
    return { row, created: true }
  })
}

/**
 * How long a claim holds a row. A drain settles its rows within seconds; a row
 * still `running` past this was claimed by a process that died (a closed
 * window, a crashed renderer) and is claimable again. Without the lease such a
 * row stayed `running` across every restart until the abandonment sweep
 * deleted it unscored (audit A14) — startup recovery only ever covered the
 * offline experiment table.
 */
export const ONLINE_EVAL_CLAIM_LEASE_MS = 10 * 60_000

/**
 * Claim up to `limit` rows: `queued` rows whose `retryAt` has passed, then
 * `running` rows whose claim lease expired.
 *
 * A reservation an expired claim still holds is charged in full rather than
 * released: the process died between reserving and settling, so the judge call
 * may have been made, and a cap that forgets a call it cannot disprove leaks.
 */
export async function claimQueuedOnlineEvals(
  limit: number,
  now = Date.now(),
  leaseMs = ONLINE_EVAL_CLAIM_LEASE_MS
): Promise<EvalOnlineQueueRow[]> {
  const db = getDb()
  return db.transaction("rw", db.evalOnlineQueue, db.evalOnlineBudget, async () => {
    // Reserve slots for expired claims and both queued populations.
    const range = (state: string) =>
      db.evalOnlineQueue.where("[state+enqueuedAt]").between([state, 0], [state, Infinity])
    const expired = await range("running")
      .filter((row) => row.updatedAt <= now - leaseMs)
      .limit(Math.ceil(limit / 4))
      .toArray()
    const room = limit - expired.length
    const pending = await range("queued")
      .filter((row) => row.retryAt === undefined || row.retryAt <= now)
      .limit(room)
      .toArray()
    let queued = pending
    if (room > 1 && pending.length === room && pending.every((row) => row.retryAt !== undefined)) {
      const fresh = await range("queued")
        .filter((row) => row.retryAt === undefined)
        .limit(Math.ceil(room / 2))
        .toArray()
      queued = [...pending.slice(0, room - fresh.length), ...fresh]
    }
    for (const row of expired) {
      if (row.reservedUsd > 0 && !row.pendingSettlement) {
        await chargeInterruptedReservation(
          row.policyId,
          row.reservedUsd,
          row.reservedAt ?? row.updatedAt,
          now
        )
      }
    }
    const claimed = [...queued, ...expired].map((row) => {
      const next: EvalOnlineQueueRow = {
        ...row,
        state: "running",
        attempts: row.attempts + 1,
        reservedUsd: row.pendingSettlement ? row.reservedUsd : 0,
        updatedAt: now,
      }
      delete next.retryAt
      if (!row.pendingSettlement) delete next.reservedAt
      return next
    })
    await db.evalOnlineQueue.bulkPut(claimed)
    return claimed
  })
}

/** Move a reservation an interrupted claim left behind into spend, on its own day. */
async function chargeInterruptedReservation(
  policyId: string,
  reservedUsd: number,
  reservedAt: number,
  now: number
): Promise<void> {
  const db = getDb()
  const id = budgetRowId(policyId, budgetDayKey(reservedAt))
  const row = await db.evalOnlineBudget.get(id)
  if (!row) return
  await db.evalOnlineBudget.put({
    ...row,
    reservedUsd: Math.max(0, row.reservedUsd - reservedUsd),
    spentUsd: row.spentUsd + reservedUsd,
    updatedAt: now,
  })
}

/**
 * The trace was not evaluable yet (its spans still landing). Back to `queued`,
 * not claimable before `retryAt`, so it neither settles on a partial snapshot
 * nor starves the rows queued behind it.
 */
export async function deferOnlineEval(
  id: string,
  retryAt: number,
  now = Date.now()
): Promise<void> {
  await getDb().evalOnlineQueue.update(id, { state: "queued", retryAt, updatedAt: now })
}

export async function setOnlineEvalState(
  id: string,
  state: EvalOnlineQueueState,
  patch: Partial<
    Pick<EvalOnlineQueueRow, "error" | "skipReason" | "attempts" | "judgeDecision" | "needsReview">
  > = {},
  now = Date.now()
): Promise<void> {
  const db = getDb()
  await db.transaction("rw", db.evalOnlineQueue, async () => {
    const row = await db.evalOnlineQueue.get(id)
    if (!row) return
    // Feedback can arrive while the worker still holds a pre-feedback claim.
    const escalate = row.negativeFeedbackAt !== undefined
    const retry = escalate && (patch.skipReason ?? patch.judgeDecision) === "skipped-not-sampled"
    await db.evalOnlineQueue.update(id, {
      state: retry ? "queued" : state,
      ...patch,
      ...(escalate && { needsReview: true }),
      ...(retry && { skipReason: undefined, judgeDecision: undefined }),
      updatedAt: now,
    })
  })
}

/**
 * A trace the budget refused. Recorded as a terminal `skipped` row carrying the
 * reason — never dropped, and never left `queued` to be retried forever. A
 * policy that has gone quiet must be able to say which control silenced it.
 */
export async function skipOnlineEval(
  id: string,
  reason: OnlineEvalSkipReason,
  now = Date.now()
): Promise<void> {
  await setOnlineEvalState(id, "skipped", { skipReason: reason }, now)
}

/** Human feedback upgrades an unsampled trace once. It can flag an existing
 * verdict for review but cannot buy a second verdict or undo a budget refusal. */
export async function recordNegativeOnlineFeedback(
  traceId: string,
  now = Date.now()
): Promise<number> {
  const db = getDb()
  return db.transaction("rw", db.evalOnlineQueue, db.evalOnlinePolicies, async () => {
    const rows = await db.evalOnlineQueue.where("traceId").equals(traceId).toArray()
    let flagged = 0
    for (const row of rows) {
      const policy = await db.evalOnlinePolicies.get(row.policyId)
      if (
        !policy?.enabled ||
        policy.shadow ||
        policy.versionId !== row.policyVersionId ||
        !policy.escalation.onNegativeFeedback ||
        row.negativeFeedbackAt !== undefined
      )
        continue
      const retry =
        row.judgeStartedAt === undefined &&
        (row.skipReason ?? row.judgeDecision) === "skipped-not-sampled"
      await db.evalOnlineQueue.update(row.id, {
        negativeFeedbackAt: now,
        needsReview: true,
        ...(retry && {
          state: "queued" as const,
          skipReason: undefined,
          judgeDecision: undefined,
          updatedAt: now,
        }),
      })
      flagged++
    }
    return flagged
  })
}

// ── Budget ledger ───────────────────────────────────────────────────────────

export async function readBudget(policyId: string, now = Date.now()): Promise<EvalOnlineBudgetRow> {
  const day = budgetDayKey(now)
  const existing = await getDb().evalOnlineBudget.get(budgetRowId(policyId, day))
  return (
    existing ?? {
      id: budgetRowId(policyId, day),
      policyId,
      day,
      spentUsd: 0,
      reservedUsd: 0,
      judgedCount: 0,
      updatedAt: now,
    }
  )
}

/**
 * Reserve worst-case spend before dispatch. Returns false when the reservation
 * would breach the cap — the caller then records a `skipped-budget` result
 * rather than making the call and apologising afterwards.
 */
export async function reserveOnlineEvalBudget(
  policyId: string,
  amountUsd: number,
  dailyCapUsd: number,
  now = Date.now(),
  /**
   * The queue row the reservation is for. Recorded on it in the same
   * transaction, so a claim that dies before settling leaves a reservation the
   * next claim can find and settle (`claimQueuedOnlineEvals`).
   */
  queueRowId?: string,
  policy?: Pick<EvalOnlinePolicyRow, "versionId" | "sampling">
): Promise<boolean> {
  const db = getDb()
  const day = budgetDayKey(now)
  const id = budgetRowId(policyId, day)
  return db.transaction(
    "rw",
    db.evalOnlineBudget,
    db.evalOnlineQueue,
    db.evalOnlinePolicies,
    async () => {
      const row = (await db.evalOnlineBudget.get(id)) ?? {
        id,
        policyId,
        day,
        spentUsd: 0,
        reservedUsd: 0,
        judgedCount: 0,
        updatedAt: now,
      }
      if (row.spentUsd + row.reservedUsd + amountUsd > dailyCapUsd) return false
      const count = row.dispatchedCount ?? row.judgedCount
      if (policy) {
        const active = await db.evalOnlinePolicies.get(policyId)
        if (
          !active?.enabled ||
          active.versionId !== policy.versionId ||
          count >= policy.sampling.judgeDailyMax
        )
          return false
        const task = queueRowId ? await db.evalOnlineQueue.get(queueRowId) : undefined
        if (task?.state !== "running" || task.judgeStartedAt !== undefined) return false
      }
      await db.evalOnlineBudget.put({
        ...row,
        reservedUsd: row.reservedUsd + amountUsd,
        ...(policy ? { dispatchedCount: count + 1 } : {}),
        updatedAt: now,
      })
      if (queueRowId) {
        await db.evalOnlineQueue.update(queueRowId, {
          reservedUsd: amountUsd,
          reservedAt: now,
          ...(policy ? { judgeStartedAt: now } : {}),
        })
      }
      return true
    }
  )
}

/**
 * Settle a reservation: release it and record what was actually spent. Called
 * on BOTH success and failure — a failed judge call that still cost money must
 * charge the budget, or the cap leaks a little on every error.
 *
 * `reservedAt` must be the instant the reservation was TAKEN: it names the day
 * row the reservation sits on, which is not the day the call ended when the
 * call straddled UTC midnight (audit A14).
 */
export async function settleOnlineEvalBudget(
  policyId: string,
  reservedUsd: number,
  actualUsd: number,
  judged: boolean,
  reservedAt: number,
  now = Date.now(),
  /** The queue row whose recorded reservation this settles. */
  queueRowId?: string
): Promise<void> {
  const db = getDb()
  const day = budgetDayKey(reservedAt)
  const id = budgetRowId(policyId, day)
  await db.transaction("rw", db.evalOnlineBudget, db.evalOnlineQueue, async () => {
    if (queueRowId) {
      const claim = await db.evalOnlineQueue.get(queueRowId)
      // A late worker and a recovered lease can both finish. Consume this
      // specific reservation once, in the same transaction as the charge.
      if (claim?.reservedAt !== reservedAt || claim.policyId !== policyId) return
      const pending = claim.pendingSettlement
      await db.evalOnlineQueue.update(queueRowId, {
        ...(pending && {
          state: pending.state,
          needsReview: pending.needsReview || claim.needsReview === true,
          judgeDecision: "run" as const,
          pendingSettlement: undefined,
          updatedAt: now,
        }),
        reservedUsd: 0,
        reservedAt: undefined,
        judgeCostUsd: actualUsd,
      })
    }
    const row = await db.evalOnlineBudget.get(id)
    if (!row) throw new Error("Missing online judge budget reservation")
    await db.evalOnlineBudget.put({
      ...row,
      reservedUsd: Math.max(0, row.reservedUsd - reservedUsd),
      spentUsd: row.spentUsd + actualUsd,
      judgedCount: row.judgedCount + (judged ? 1 : 0),
      updatedAt: now,
    })
  })
}

// ── Observations ────────────────────────────────────────────────────────────

export async function putObservations(
  rows: readonly EvalObservationRow[],
  settlement?: { queueRowId: string; pending: OnlineJudgeSettlement }
): Promise<void> {
  if (rows.length === 0) return
  const db = getDb()
  if (!settlement) {
    await db.evalObservations.bulkPut([...rows])
    return
  }
  await db.transaction("rw", db.evalObservations, db.evalOnlineQueue, async () => {
    const { queueRowId, pending } = settlement
    const row = await db.evalOnlineQueue.get(queueRowId)
    if (row?.reservedAt !== pending.reservedAt) throw new Error("Online judge claim expired")
    await db.evalObservations.bulkPut([...rows])
    await db.evalOnlineQueue.update(queueRowId, { pendingSettlement: pending })
  })
}

export async function listObservationsForTrace(traceId: string): Promise<EvalObservationRow[]> {
  return getDb().evalObservations.where("scope.traceId").equals(traceId).toArray()
}

export async function listRecentObservations(
  origin: EvalObservationRow["origin"],
  since: number,
  limit?: number
): Promise<EvalObservationRow[]> {
  const range = getDb()
    .evalObservations.where("[origin+createdAt]")
    .between([origin, since], [origin, Infinity])
  return (limit === undefined ? range : range.reverse().limit(limit)).toArray()
}

// ── Retention ───────────────────────────────────────────────────────────────

export interface OnlineEvalPruneCutoffs {
  /** Observations created before this epoch are removed. */
  observationsBefore: number
  /** SETTLED queue rows updated before this epoch are removed. */
  queueBefore: number
  /** Budget rows for days before this epoch are removed. */
  budgetBefore: number
  /**
   * Unsettled rows older than this are abandoned and removed too.
   *
   * Without it, a row enqueued on a device whose worker never ran again — an
   * app closed for good, a policy deleted mid-flight — is immortal, because the
   * settled-only sweep can never reach it. Set far beyond the settled window so
   * it only ever catches genuinely stranded work.
   */
  abandonedBefore: number
}

/**
 * Central-sweep prune for the three online tables.
 *
 * Cutoffs are passed in rather than computed here so the windows stay declared
 * in one place — the governance catalog — instead of being restated as
 * constants that can drift from the policy they are supposed to implement.
 *
 * Queue rows are pruned only once SETTLED. Deleting a `queued` or `running`
 * item because it is old would drop work silently; age is not a reason to
 * forget something that has not finished.
 */
export async function pruneOnlineEvalData(cutoffs: OnlineEvalPruneCutoffs): Promise<number> {
  const db = getDb()
  const observations = await db.evalObservations
    .where("createdAt")
    .below(cutoffs.observationsBefore)
    .delete()
  const settled = await db.evalOnlineQueue
    .where("state")
    .anyOf("done", "failed", "skipped")
    .filter((row) => row.updatedAt < cutoffs.queueBefore)
    .delete()
  const abandoned = await db.evalOnlineQueue
    .where("state")
    .anyOf("queued", "running")
    .filter((row) => row.enqueuedAt < cutoffs.abandonedBefore)
    .delete()
  const budget = await db.evalOnlineBudget
    .where("day")
    .below(budgetDayKey(cutoffs.budgetBefore))
    .delete()
  return observations + settled + abandoned + budget
}

/** Recent queue diagnostics are bounded independently of the observation archive. */
export async function onlineQueueSnapshot(now = Date.now()) {
  const table = getDb().evalOnlineQueue
  const [rows, oldest, arrivals, queued, running] = await Promise.all([
    table.orderBy("enqueuedAt").reverse().limit(100).toArray(),
    table.where("[state+enqueuedAt]").between(["queued", 0], ["queued", Infinity]).first(),
    table
      .where("enqueuedAt")
      .aboveOrEqual(now - 60_000)
      .count(),
    table.where("state").equals("queued").count(),
    table.where("state").equals("running").count(),
  ])
  return { rows, queued, running, oldestMs: oldest ? now - oldest.enqueuedAt : 0, arrivals }
}
