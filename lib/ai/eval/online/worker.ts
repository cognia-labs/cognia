/**
 * Drains the online-evaluation queue.
 *
 * This is the half that makes the queue a queue rather than a growing table:
 * every claimed row leaves in a terminal state — `done`, `failed`, or `skipped`
 * with the reason — which is also the only state the retention sweep will
 * prune. A row that could never settle could never be deleted.
 *
 * Budget is reserved BEFORE a judge runs and settled after, on both the success
 * and failure paths. Deterministic evaluators are free and take no reservation;
 * sampling them would turn a fact into a sample statistic for no saving.
 *
 * A row is only scored over a trace that is there and settled. The transport
 * offers a trace once its root COMMITTED, but a span the root's turn left
 * running — or one whose terminal write is still in flight — sits in the table
 * as `pending`; scoring then wrote a verdict over half a trajectory and settled
 * the row for good (audit A12). Such a row is deferred and retried until the
 * stale-span reaper has had its chance to close what is left, and settles
 * `skipped` with the missing-data reason after that — never `done`.
 */

import {
  decideJudgeSampling,
  buildObservation,
  makeJudgeScorer,
  validateOnlineEvalPolicy,
  type EvalJudgeClient,
  type JudgeSamplingDecision,
  type OnlineEvalPolicyV1,
} from "@cognia/eval-core"
import type { UsageDelta } from "@/lib/ai/llm-client-contract"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import { queryByTrace } from "@/lib/db/agent-traces"
import {
  claimQueuedOnlineEvals,
  deferOnlineEval,
  putObservations,
  readBudget,
  reserveOnlineEvalBudget,
  setOnlineEvalState,
  settleOnlineEvalBudget,
  skipOnlineEval,
} from "@/lib/db/eval-online"
import type {
  EvalOnlineQueueRow,
  OnlineJudgeSettlement,
  EvalObservationRow,
} from "@/lib/db/eval-online-types"
import { getCachedOnlineEvalPolicies } from "./policy-cache"
import { evaluateTraceDeterministically, traceToEvalInput } from "./evaluate-trace"

const MAX_JUDGE_TOKENS = 300
type Judge = NonNullable<OnlineEvalPolicyV1["judge"]>

async function resolveJudge(config: Judge, workspaceId?: string): Promise<EvalJudgeClient | null> {
  const [{ buildRendererLlmClient }, { loadEvalRuntimeContext }] = await Promise.all([
    import("@/lib/ai/renderer-llm-client"),
    import("../runtime-context"),
  ])
  const context = await loadEvalRuntimeContext()
  if (!context) return null
  return buildRendererLlmClient({
    session: null,
    appSettings: context.settings,
    workspaceId,
    featureId: "eval-online",
    providerOverride: config.providerId,
    modelOverride: config.modelId,
  })
}

/**
 * How long after enqueue a trace may stay not-yet-evaluable before its row
 * settles as missing data. Longer than the emitter's 30-minute stale-span
 * reaper, so a span its turn left open is reaped (`incomplete`) and the trace
 * scored, rather than skipped while the reaper was still due.
 */
export const ONLINE_EVAL_READINESS_WAIT_MS = 35 * 60_000

/** How soon a deferred row is claimable again. */
export const ONLINE_EVAL_RETRY_MS = 60_000

export type TraceReadiness = "ready" | "missing" | "unsettled"

/**
 * Whether a trace can be scored as it stands: `missing` with no span or no
 * root to read, `unsettled` while any span in it is still `pending`.
 */
export function traceReadiness(spans: readonly AgentTraceSpan[]): TraceReadiness {
  if (spans.length === 0 || !spans.some((span) => !span.parentSpanId)) return "missing"
  return spans.some((span) => span.status === "pending") ? "unsettled" : "ready"
}

export interface OnlineEvalWorkerDependencies {
  claim: (limit: number, now?: number) => Promise<EvalOnlineQueueRow[]>
  policies: () => readonly OnlineEvalPolicyV1[]
  loadSpans: (traceId: string) => Promise<AgentTraceSpan[]>
  writeObservations: typeof putObservations
  setState: typeof setOnlineEvalState
  defer: typeof deferOnlineEval
  skip: typeof skipOnlineEval
  reserve: typeof reserveOnlineEvalBudget
  settle: typeof settleOnlineEvalBudget
  budget: typeof readBudget
  now: () => number
  newId: (parts: string) => string
  resolveJudge?: typeof resolveJudge
}

const defaultDependencies: OnlineEvalWorkerDependencies = {
  claim: claimQueuedOnlineEvals,
  policies: getCachedOnlineEvalPolicies,
  loadSpans: queryByTrace,
  writeObservations: putObservations,
  setState: setOnlineEvalState,
  defer: deferOnlineEval,
  skip: skipOnlineEval,
  reserve: reserveOnlineEvalBudget,
  settle: settleOnlineEvalBudget,
  budget: readBudget,
  now: () => Date.now(),
  newId: (parts) => `obs_${parts}`,
}

export interface OnlineEvalDrainResult {
  claimed: number
  claimMs: number
  maxQueueWaitMs: number
  /** Terminal rows. The remaining outcome counters may overlap. */
  processed: number
  /** Rows with a scored verdict, including a surviving deterministic verdict. */
  evaluated: number
  measured: number
  partialFailures: number
  /** Claimed rows put back because their trace was not evaluable yet. */
  deferred: number
  skipped: number
  failed: number
  observations: number
  judgeDecisions: Record<string, number>
  judge: {
    selected: number
    dispatched: number
    completed: number
    bookedUsd: number
    observations: number
  }
}

/**
 * Process up to `limit` queued items.
 *
 * A row whose policy version no longer exists is `skipped`, not retried: the
 * policy that asked the question has been edited or deleted, and answering it
 * under a different one would attribute a verdict to a version that never
 * requested it.
 */
export async function drainOnlineEvalQueue(
  limit = 20,
  dependencies: Partial<OnlineEvalWorkerDependencies> = {}
): Promise<OnlineEvalDrainResult> {
  const deps = { ...defaultDependencies, ...dependencies }
  const result: OnlineEvalDrainResult = {
    claimed: 0,
    claimMs: 0,
    maxQueueWaitMs: 0,
    evaluated: 0,
    processed: 0,
    measured: 0,
    partialFailures: 0,
    deferred: 0,
    skipped: 0,
    failed: 0,
    observations: 0,
    judgeDecisions: {},
    judge: { selected: 0, dispatched: 0, completed: 0, bookedUsd: 0, observations: 0 },
  }

  const started = performance.now()
  const claimedAt = deps.now()
  const rows = await deps.claim(limit, claimedAt)
  result.claimMs = performance.now() - started
  result.claimed = rows.length
  if (rows.length === 0) return result

  async function finishJudge(row: EvalOnlineQueueRow, pending: OnlineJudgeSettlement) {
    try {
      await deps.settle(
        row.policyId,
        pending.reservedUsd,
        pending.actualUsd,
        pending.judged,
        pending.reservedAt,
        deps.now(),
        row.id
      )
    } catch {
      // Only the ledger remains. Never dispatch again, even if the policy
      // has since been replaced or retired.
      const now = deps.now()
      try {
        await deps.defer(row.id, now + ONLINE_EVAL_RETRY_MS, now)
      } catch {
        // The running claim still has its durable pending settlement.
        // If the database remains unavailable, lease recovery takes over.
      }
      result.deferred++
      return
    }
    result.judge.bookedUsd += pending.actualUsd
    if (pending.state === "failed") result.failed++
    if (pending.graded) result.evaluated++
    if (pending.measured) result.measured++
    if (pending.partialFailure) result.partialFailures++
  }

  async function processRow(row: EvalOnlineQueueRow) {
    result.maxQueueWaitMs = Math.max(
      result.maxQueueWaitMs,
      claimedAt - row.enqueuedAt + performance.now() - started
    )
    if (row.pendingSettlement) {
      await finishJudge(row, row.pendingSettlement)
      return
    }
    const policy = deps
      .policies()
      .find(
        (candidate) =>
          candidate.enabled &&
          candidate.id === row.policyId &&
          candidate.versionId === row.policyVersionId
      )
    if (!policy) {
      // Distinct from "this policy has no judge": the policy version was
      // edited, disabled, or deleted while this row waited. Reusing
      // `skipped-no-judge` for it is the four-meanings collapse the enum
      // exists to prevent.
      await deps.skip(row.id, "skipped-policy-gone", deps.now())
      result.skipped += 1
      return
    }

    try {
      // No `setState("running")` here: `claimQueuedOnlineEvals` already flipped
      // the row and counted the attempt inside its claim transaction, which is
      // what stops two drains taking the same row. Repeating it here counted
      // every attempt twice.
      const spans = await deps.loadSpans(row.traceId)
      const now = deps.now()

      const readiness = traceReadiness(spans)
      if (readiness !== "ready") {
        if (now - row.enqueuedAt < ONLINE_EVAL_READINESS_WAIT_MS) {
          await deps.defer(row.id, now + ONLINE_EVAL_RETRY_MS, now)
          result.deferred += 1
        } else {
          await deps.skip(
            row.id,
            readiness === "missing" ? "skipped-trace-missing" : "skipped-trace-incomplete",
            now
          )
          result.skipped += 1
        }
        return
      }

      const deterministic = await evaluateTraceDeterministically({
        policy,
        traceId: row.traceId,
        spans,
        now,
        newId: (evaluatorId) => deps.newId(`${row.id}_${evaluatorId}`),
      })
      const { id, versionId, name, deterministicEvaluatorVersionIds, judgeEvaluatorVersionIds } =
        policy
      const policySnapshot = {
        id,
        versionId,
        name,
        deterministicEvaluatorVersionIds,
        judgeEvaluatorVersionIds,
      }
      if (deterministic.observations.length)
        await deps.writeObservations(
          deterministic.observations.map((o) => ({ ...o, policySnapshot }))
        )
      result.observations += deterministic.observations.length

      const judged = await runJudgeLeg(row, policy, spans, deps, result.judge)
      const { decision, observation } = judged
      result.judgeDecisions[decision] = (result.judgeDecisions[decision] ?? 0) + 1
      if (!observation && !deterministic.observations.length) {
        await deps.skip(
          row.id,
          decision === "skipped-no-judge" ? "skipped-no-evaluator" : decision,
          deps.now()
        )
        result.skipped++
        return
      }
      const confidence = observation?.score.metadata?.confidence
      const needsReview =
        !policy.shadow &&
        ((row.negativeFeedbackAt !== undefined && policy.escalation.onNegativeFeedback) ||
          (observation?.score.status === "errored" && policy.escalation.onJudgeParseFailure) ||
          (typeof confidence === "number" && confidence <= 0.5 + policy.escalation.thresholdBand) ||
          (policy.escalation.onEvaluatorConflict &&
            observation?.score.status === "scored" &&
            deterministic.observations.some(
              (d) => d.score.status === "scored" && d.score.passed !== observation.score.passed
            )))
      const detail = { judgeDecision: decision, needsReview }
      const measured = deterministic.observations.some((o) => o.score.status === "measurement")
      const error =
        deterministic.observations.some((o) => o.score.status === "errored") ||
        observation?.score.status === "errored"
      const graded = deterministic.graded || observation?.score.status === "scored"
      const partialFailure = error && (measured || graded)
      if (observation) {
        const pending: OnlineJudgeSettlement = {
          ...judged.charge,
          needsReview,
          graded,
          measured,
          partialFailure,
          state: error ? "failed" : "done",
        }
        try {
          await deps.writeObservations(
            [{ ...observation, policySnapshot: { ...policySnapshot, judge: judged.judge } }],
            { queueRowId: row.id, pending }
          )
        } catch {
          // If even the staging transaction failed, keep the claim running.
          // Lease recovery will book the uncertain call at its reservation.
          result.deferred++
          return
        }
        result.judge.observations++
        result.observations++
        await finishJudge(row, pending)
        return
      }
      if (measured) result.measured++
      if (graded) result.evaluated++
      if (partialFailure) result.partialFailures++
      if (error) {
        await deps.setState(row.id, "failed", detail, deps.now())
        result.failed++
      } else if (!graded && decision !== "skipped-no-judge") {
        await deps.skip(row.id, decision, deps.now())
        result.skipped++
      } else {
        await deps.setState(row.id, "done", detail, deps.now())
      }
    } catch (error) {
      // A failure is terminal for this row rather than an endless retry: the
      // trace is not going to change, so the same evaluator will fail the same
      // way, and a row that never settles is a row that never gets pruned.
      await deps.setState(
        row.id,
        "failed",
        { error: error instanceof Error ? error.message : String(error) },
        deps.now()
      )
      result.failed += 1
    }
  }

  // At most one batch is leased. A saturated provider cannot block another
  // provider or a deterministic row. Each paid call still needs the atomic
  // reservation (daily call limit and spend including outstanding requests).
  const providers = new Map(deps.policies().map((p) => [p.versionId, p.judge?.providerId]))
  const pending = rows.map((row) => ({
    row,
    provider: row.pendingSettlement ? undefined : providers.get(row.policyVersionId),
  }))
  const active = new Map<string, number>()
  async function consume() {
    while (pending.length) {
      const index = pending.findIndex(
        ({ provider }) => !provider || (active.get(provider) ?? 0) < 2
      )
      if (index < 0) return
      const [{ row, provider }] = pending.splice(index, 1)
      if (provider) active.set(provider, (active.get(provider) ?? 0) + 1)
      try {
        await processRow(row)
      } finally {
        if (provider) active.set(provider, active.get(provider)! - 1)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, rows.length) }, consume))
  result.processed = result.claimed - result.deferred
  return result
}

/** A rate-limited judge sees only captured, PII-gated previews. */
async function runJudgeLeg(
  row: EvalOnlineQueueRow,
  policy: OnlineEvalPolicyV1,
  spans: AgentTraceSpan[],
  deps: OnlineEvalWorkerDependencies,
  counters: OnlineEvalDrainResult["judge"]
): Promise<
  | { decision: JudgeSamplingDecision; observation?: undefined }
  | {
      decision: "run"
      observation: EvalObservationRow
      judge: Judge
      charge: Pick<OnlineJudgeSettlement, "reservedAt" | "reservedUsd" | "actualUsd" | "judged">
    }
> {
  if (!policy.judgeEvaluatorVersionIds.length) return { decision: "skipped-no-judge" }
  if (row.judgeStartedAt !== undefined) return { decision: "skipped-interrupted-judge" }
  const judge = policy.judge
  if (!judge || validateOnlineEvalPolicy(policy).length)
    return { decision: "skipped-judge-unimplemented" }
  const ledger = await deps.budget(policy.id, deps.now())
  const decision = decideJudgeSampling({
    policy,
    candidate: {
      traceId: row.traceId,
      priority:
        (row.negativeFeedbackAt !== undefined && policy.escalation.onNegativeFeedback) ||
        spans.some((s) => s.status === "error"),
    },
    spentUsdToday: ledger.spentUsd + ledger.reservedUsd,
    judgedToday: ledger.dispatchedCount ?? ledger.judgedCount,
    estimatedUsd: (judge.outputPerMillion * MAX_JUDGE_TOKENS) / 1_000_000,
  })
  if (decision !== "run") return { decision }
  counters.selected++
  const root = spans.find((s) => !s.parentSpanId)!
  if ((root.responseModel ?? root.requestModel) === judge.modelId)
    return { decision: "skipped-same-model" }
  const prepared = traceToEvalInput(spans, row.traceId)
  if (!prepared?.evalCase.input.trim() || !prepared.sample.output.trim())
    return { decision: "skipped-missing-preview" }
  const client = await (deps.resolveJudge ?? resolveJudge)(judge, root.projectId)
  if (!client) return { decision: "skipped-judge-unavailable" }
  const { applyPiiGate } = await import("@/lib/workflow/nodes/ai/pii-gate")
  const clean = (text: string) => applyPiiGate("redact", { user: text }).user
  const price = (input: number, output: number) =>
    (input * judge.inputPerMillion + output * judge.outputPerMillion) / 1_000_000
  const version = policy.judgeEvaluatorVersionIds[0]
  let reservedAt = 0,
    reserved = 0
  const rubric = clean(judge.rubric)
  const scorer = makeJudgeScorer({
    criterion: "answer quality",
    id: version,
    rubric,
    maxTokens: MAX_JUDGE_TOKENS,
    client: {
      // The renderer's input total already includes cache reads and writes.
      // A missing count keeps the conservative reservation as the charge.
      priceUsage: (usage: UsageDelta) =>
        usage.incomplete ? undefined : price(usage.inputTokens, usage.outputTokens),
      async complete(prompt, options) {
        // Bound prompt bytes including the rendered rubric and message framing.
        const bytes = new TextEncoder().encode(prompt + (options?.system ?? "")).length
        const amount = price(bytes + 256, MAX_JUDGE_TOKENS)
        reservedAt = deps.now()
        if (
          !(await deps.reserve(
            policy.id,
            amount,
            policy.budget.dailyUsdCap,
            reservedAt,
            row.id,
            policy
          ))
        )
          throw new Error("Judge budget unavailable")
        reserved = amount
        counters.dispatched++
        return client.complete(prompt, {
          ...options,
          maxRetries: 0,
          abortSignal: AbortSignal.timeout(20_000),
        })
      },
    },
  })
  const score = await scorer.score(
    { ...prepared.sample, output: clean(prepared.sample.output) },
    { ...prepared.evalCase, input: clean(prepared.evalCase.input) }
  )
  if (!reserved) return { decision: "skipped-budget" }
  if (score.status === "scored") counters.completed++
  const actual = score.judgeUsage?.costStatus === "estimated" ? score.judgeUsage.costUsd : reserved
  // Provider errors can echo prompts. Only persist the verdict and a reviewed reason.
  if (score.error) score.error = "Online judge did not return a usable verdict"
  if (score.reasoning) score.reasoning = clean(score.reasoning)
  return {
    decision: "run",
    judge: { ...judge, rubric },
    charge: {
      reservedAt,
      reservedUsd: reserved,
      actualUsd: actual,
      judged: score.status === "scored",
    },
    observation: buildObservation({
      id: deps.newId(`${row.id}_judge_${version}`),
      origin: "online",
      evaluatorVersionId: version,
      scope: {
        traceId: row.traceId,
        caseId: prepared.evalCase.id,
        policyVersionId: policy.versionId,
      },
      score,
      createdAt: deps.now(),
    }),
  }
}
