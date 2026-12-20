/**
 * Judge calibration runner (eval spec §10).
 *
 * Runs a chosen LLM-judge over a human-labeled calibration set and compares the
 * judge's binary verdict to the human gold label, producing agreement metrics
 * (confusion matrix + TPR/TNR/precision/F1/accuracy + Cohen's κ). The judge
 * engine is REUSED verbatim — `makeJudgeScorer` scores a synthetic
 * `(EvalSample, EvalCase)` pair built from each calibration item; the only glue
 * is that adapter. Cross-model judging (don't judge with the model that wrote
 * the answer) is the caller's concern, same as the eval judge.
 *
 * DI-friendly like `lib/ai/eval/service.ts`: inject `deps` in tests to avoid a
 * real LLM / Dexie. The default deps build a renderer judge via
 * `buildRendererLlmClient`; unlike eval (which degrades to deterministic-only),
 * calibration is meaningless without a judge, so a missing client throws
 * {@link CalibrationNoJudgeError}.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { EvalCase, EvalSample, Scorer } from "@cognia/plugin-contract/types/eval/eval"
import { buildRendererLlmClient } from "@/lib/ai/renderer-llm-client"
import { makeJudgeScorer } from "@cognia/eval-core/scorers/judge"
import { listItemsBySet, type CalibrationItemRow } from "@/lib/db/calibration-items"
import {
  saveCalibrationRun,
  type CalibrationRunRow,
  type CalibrationVerdict,
} from "@/lib/db/calibration-runs"
import { computeAgreement, type LabelPair } from "./metrics"
import {
  judgeBlindPair,
  LAB_PAIR_PROTOCOL_VERSION,
  PAIR_JUDGE_SYSTEM,
  SCORING_VERSION,
} from "@cognia/eval-core"
import { applyPiiGate } from "@/lib/workflow/nodes/ai/pii-gate"

/** Thrown by the default deps when no renderer judge client resolves. */
export class CalibrationNoJudgeError extends Error {
  constructor() {
    super("No renderer judge model resolved — calibration requires an LLM judge.")
    this.name = "CalibrationNoJudgeError"
  }
}

export class CalibrationPairError extends Error {
  constructor() {
    super("Each paired calibration question needs two distinct, confirmed answers")
    this.name = "CalibrationPairError"
  }
}

export interface CalibrationRunDeps {
  askPair?: (prompt: string, signal?: AbortSignal) => Promise<string>
  loadItems: (setId: string) => Promise<CalibrationItemRow[]>
  saveRun: (row: CalibrationRunRow) => Promise<void>
  /** Build the judge scorer for one (criterion, rubric). Test seam. */
  makeJudge: (criterion: string, rubric: string) => Scorer
  /** Cross-model judge model label, recorded for provenance. */
  judgeModel: string
  judgeProvider?: string
  now: () => number
  newRunId: () => string
}

export interface RunCalibrationInput {
  paired?: boolean
  setId: string
  appSettings: AppSettings | null
  /** Override the judge model (cross-model). Defaults to the resolver's choice. */
  judgeModel?: string
  judgeProvider?: string
  signal?: AbortSignal
  onProgress?: (p: { done: number; total: number }) => void
  /** Defaults to the browser wiring. */
  deps?: CalibrationRunDeps
}

function newCalibrationRunId(): string {
  return "calrun_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8)
}

/**
 * Build the default (browser) deps. Throws {@link CalibrationNoJudgeError} when
 * no renderer judge client resolves — there is nothing to calibrate without it.
 */
export function buildCalibrationRunDeps(
  appSettings: AppSettings | null,
  judgeModel?: string,
  judgeProvider?: string
): CalibrationRunDeps {
  const client = buildRendererLlmClient({
    session: null,
    appSettings,
    featureId: "eval-calibration",
    ...(judgeProvider ? { providerOverride: judgeProvider } : {}),
    ...(judgeModel ? { modelOverride: judgeModel } : {}),
  })
  if (!client) throw new CalibrationNoJudgeError()

  return {
    loadItems: listItemsBySet,
    askPair: (prompt, signal) =>
      client.complete(applyPiiGate("redact", { user: prompt }).user, {
        system: PAIR_JUDGE_SYSTEM,
        temperature: 0,
        maxTokens: 300,
        maxRetries: 0,
        abortSignal: signal,
      }),
    saveRun: saveCalibrationRun,
    makeJudge: (criterion, rubric) => makeJudgeScorer({ client, criterion, rubric }),
    judgeProvider: client.provider ?? judgeProvider,
    judgeModel: client.model ?? judgeModel ?? "(resolver default)",
    now: () => Date.now(),
    newRunId: newCalibrationRunId,
  }
}

/** Build the synthetic (sample, case) pair the judge scorer consumes. */
function itemToScorable(item: CalibrationItemRow): { sample: EvalSample; evalCase: EvalCase } {
  const sample: EvalSample = {
    output: item.output,
    toolCalls: [],
    retrievedChunks: [],
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
    costUsd: 0,
    latencyMs: 0,
    stepCount: 0,
    degraded: false,
  }
  const evalCase: EvalCase = {
    id: item.id,
    datasetId: "",
    input: item.input,
    capability: "",
    source: "handwritten",
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(item.history ? { history: item.history } : {}),
    ...(item.reference ? { reference: { expectedOutput: item.reference } } : {}),
  }
  return { sample, evalCase }
}

function pairedAnchors(items: CalibrationItemRow[]) {
  const questions = new Map<string, CalibrationItemRow[]>()
  for (const item of items) {
    const key = JSON.stringify([item.input.trim(), item.history ?? [], item.reference ?? ""])
    const answers = questions.get(key) ?? []
    answers.push(item)
    questions.set(key, answers)
  }
  const anchors = [...questions.values()]
  if (
    !anchors.length ||
    anchors.some(
      (answers) => answers.length !== 2 || answers[0].output.trim() === answers[1].output.trim()
    )
  )
    throw new CalibrationPairError()
  return anchors
}

/**
 * Calibrate the judge over a set and persist the agreement report.
 *
 * Errored judge verdicts (fail-open) are recorded but excluded from the metric
 * denominator. Aborts (via `signal`) throw `AbortError` and persist nothing,
 * matching the eval runner.
 */
export async function runCalibration(input: RunCalibrationInput): Promise<CalibrationRunRow> {
  const deps =
    input.deps ?? buildCalibrationRunDeps(input.appSettings, input.judgeModel, input.judgeProvider)
  const items = (await deps.loadItems(input.setId)).filter(
    (item) =>
      item.confirmedAt !== undefined &&
      !item.sourceTraceId &&
      ((item.source === "handwritten" && item.origin === "authored") ||
        (item.source === "eval-case" && item.origin === "verified-run"))
  )
  const criterion = items[0]?.criterion ?? ""
  const rubric = items[0]?.rubric ?? ""
  if (items.some((item) => item.criterion !== criterion || item.rubric !== rubric))
    throw new Error("Calibration set contains multiple criteria or rubrics")
  const verdicts: CalibrationVerdict[] = []
  const pairs: LabelPair[] = []
  const record = (
    item: CalibrationItemRow,
    passed: boolean,
    error?: string,
    reasoning?: string
  ) => {
    const errored = error !== undefined
    verdicts.push({
      itemId: item.id,
      goldLabel: item.goldLabel,
      judgeValue: passed ? 1 : 0,
      judgePassed: passed,
      errored,
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(errored ? { error } : {}),
    })
    if (!errored) pairs.push({ gold: item.goldLabel === "pass", judge: passed })
  }
  if (input.paired) {
    const ask = deps.askPair
    if (!ask) throw new CalibrationNoJudgeError()
    for (const [first, second] of pairedAnchors(items)) {
      input.signal?.throwIfAborted()
      const evaluate = (swap: boolean) =>
        judgeBlindPair(
          {
            question: first.input,
            history: first.history,
            reference: first.reference,
            rubric,
            first: first.output,
            second: second.output,
            swap,
          },
          (prompt) => ask(prompt, input.signal)
        )
      const direct = await evaluate(false)
      input.signal?.throwIfAborted()
      const reversed = "first" in direct ? await evaluate(true) : direct
      input.signal?.throwIfAborted()
      // Count each question once, and only when both answer orders agree.
      if (
        "first" in direct &&
        "first" in reversed &&
        direct.first === reversed.first &&
        direct.second === reversed.second
      ) {
        record(first, direct.first)
        record(second, direct.second)
      } else {
        const error = reversed.error ?? "Verdict changed with answer order."
        record(first, false, error)
        record(second, false, error)
      }
      input.onProgress?.({ done: verdicts.length, total: items.length })
    }
  } else if (items.length) {
    const judge = deps.makeJudge(criterion, rubric)
    for (const item of items) {
      input.signal?.throwIfAborted()
      const { sample, evalCase } = itemToScorable(item)
      const score = await judge.score(sample, evalCase, input.signal)
      input.signal?.throwIfAborted()
      const error = score.error ?? (score.status !== "scored" ? score.status : undefined)
      record(item, error === undefined && score.passed, error, score.reasoning)
      input.onProgress?.({ done: verdicts.length, total: items.length })
    }
  }

  const erroredCount = verdicts.filter((v) => v.errored).length
  const row: CalibrationRunRow = {
    runId: deps.newRunId(),
    setId: input.setId,
    criterion,
    rubric,
    judgeModel: deps.judgeModel,
    judgeProvider: deps.judgeProvider,
    scoringVersion: SCORING_VERSION,
    ...(input.paired ? { protocol: LAB_PAIR_PROTOCOL_VERSION, scoredPairs: pairs.length / 2 } : {}),
    itemCount: items.length,
    scoredCount: pairs.length,
    erroredCount,
    metrics: computeAgreement(pairs),
    verdicts,
    createdAt: deps.now(),
  }
  await deps.saveRun(row)
  return row
}
