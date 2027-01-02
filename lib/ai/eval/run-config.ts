/**
 * Configured matrix runner — expands an {@link EvalRunConfig} (targets ×
 * scorer-subset × k × case-subset) into one pinned {@link EvalReport} per
 * target variant.
 *
 * Flow: snapshot the dataset version ONCE (Approach A), resolve the case
 * subset, then for each target run the engine, persisting the report (tagged
 * with `datasetVersionId` + a config summary) and a compact per-case verdict
 * row per case (feeding the comparison grid). Dependency-injected so it is
 * unit-testable without Dexie / a sidecar.
 */

import type {
  EvalCase,
  EvalDataset,
  EvalReport,
  Scorer,
} from "@cognia/plugin-contract/types/eval/eval"
import type { EvalDatasetVersion } from "@cognia/eval-core/domain/version"
import type { EvalRunConfig, TargetSpec, CaseSubset } from "@cognia/eval-core/domain/run-config"
import type { SaveCaseResultInput } from "@/lib/db/eval-run-cases"
import {
  resolveOperationAvailability,
  type OperationAvailability,
  type RuntimeSnapshot,
} from "@/lib/runtime/operation-availability"
import { runDatasetEval } from "./index"
import { gateTextForModel } from "@cognia/redact"
import {
  repetitionVerdict,
  SCORING_VERSION,
  selectScorers,
  type EvalTarget,
} from "@cognia/eval-core"

function reportError(message: string) {
  const result = gateTextForModel(message)
  return result.ok ? result.text.slice(0, 500) : undefined
}

export interface RunConfiguredDeps {
  judgeModel?: string
  judgeProvider?: string
  freezeDataset?(
    id: string
  ): Promise<{ dataset: EvalDataset; cases: EvalCase[]; version: EvalDatasetVersion }>
  loadDataset(id: string): Promise<EvalDataset | undefined>
  loadCases(datasetId: string): Promise<EvalCase[]>
  snapshot(datasetId: string): Promise<EvalDatasetVersion>
  buildTarget(spec: TargetSpec): EvalTarget
  allScorers: Scorer[]
  saveRun(report: EvalReport): Promise<void>
  saveCaseResult(row: SaveCaseResultInput): Promise<void>
  now(): number
  newRunId(): string
  /**
   * Characters of the agent's answer to persist per case. `0` stores none.
   * Defaults to {@link DEFAULT_STORED_OUTPUT_CHARS} when the caller says
   * nothing, so a run always leaves something to look at.
   */
  maxStoredOutputChars?: number
}

/** Fallback when a caller supplies no `maxStoredOutputChars`. */
export const DEFAULT_STORED_OUTPUT_CHARS = 4096

export class EvalTargetUnavailableError extends Error {
  constructor(readonly availability: OperationAvailability) {
    super(availability.reason)
    this.name = "EvalTargetUnavailableError"
  }
}

/** Chat and Twin evaluations share the Host capture path, including on a standalone chat client. */
export function evalTargetBlocker(
  targets: readonly Pick<TargetSpec, "kind">[],
  snapshot: RuntimeSnapshot
) {
  if (!targets.some(({ kind }) => kind === "chat" || kind === "twin")) return
  const availability = resolveOperationAvailability({ snapshot, command: "agent_send" })
  return availability.state === "available" ? undefined : availability
}

/** Apply a case subset (AND-combined). Undefined subset → all cases. */
export function filterCases(cases: EvalCase[], subset?: CaseSubset): EvalCase[] {
  if (!subset) return cases
  const ids = subset.caseIds && subset.caseIds.length > 0 ? new Set(subset.caseIds) : undefined
  const caps =
    subset.capabilities && subset.capabilities.length > 0 ? new Set(subset.capabilities) : undefined
  const modes =
    subset.failureModes && subset.failureModes.length > 0 ? new Set(subset.failureModes) : undefined
  return cases.filter((c) => {
    if (subset.split && c.split !== subset.split) return false
    if (caps && !caps.has(c.capability)) return false
    if (modes && (!c.failureMode || !modes.has(c.failureMode))) return false
    if (ids && !ids.has(c.id)) return false
    return true
  })
}

export async function loadRunDataset(datasetId: string, deps: RunConfiguredDeps) {
  if (deps.freezeDataset) return deps.freezeDataset(datasetId)
  const dataset = await deps.loadDataset(datasetId)
  if (!dataset) throw new Error(`runConfiguredEval: dataset "${datasetId}" not found`)
  const version = await deps.snapshot(datasetId)
  return { dataset, version, cases: await deps.loadCases(datasetId) }
}

export function resolveConfiguredScorers(config: EvalRunConfig, allScorers: Scorer[]) {
  if (config.collectOnly) return []
  const scorers = selectScorers(allScorers, config.scorerIds)
  if (config.scorerIds.length && !scorers.length) {
    throw new Error(`No selected scorer is available: ${config.scorerIds.join(", ")}`)
  }
  return scorers
}

export async function runConfiguredEval(
  datasetId: string,
  config: EvalRunConfig,
  deps: RunConfiguredDeps,
  signal?: AbortSignal
): Promise<EvalReport[]> {
  const scorers = resolveConfiguredScorers(config, deps.allScorers)
  const { dataset, version, cases: allCases } = await loadRunDataset(datasetId, deps)
  if (!config.targets.length) throw new Error("Evaluation requires at least one target")
  const cases = filterCases(allCases, config.subset)
  const unsupported = config.targets.find(
    (spec) => spec.kind === "workflow" || spec.kind === "team"
  )
  if (unsupported && cases.some((row) => row.contentParts?.some((part) => part.type === "asset")))
    throw new Error(`${unsupported.kind} evaluation does not support asset content`)
  const k = Math.max(1, Math.floor(config.k || 1))

  const reports: EvalReport[] = []
  for (const spec of config.targets) {
    const target = deps.buildTarget(spec)
    const runId = deps.newRunId()
    const configSummary: EvalReport["config"] = {
      targetKind: spec.kind,
      ...(spec.kind === "workflow" ? { targetId: spec.workflowId } : {}),
      ...(spec.kind === "workflow" && spec.versionId ? { targetVersionId: spec.versionId } : {}),
      // A slot version's run names the slot and its text's digest, so a publish
      // of that text finds it as evidence.
      ...(spec.kind === "prompt-slot"
        ? { targetId: spec.promptId, targetVersionId: spec.templateDigest }
        : {}),
      ...("model" in spec
        ? {
            targetModel: spec.model,
            ...(spec.providerId ? { targetProvider: spec.providerId } : {}),
          }
        : {}),
      scorerIds: scorers.map((scorer) => scorer.id),
      ...(config.collectOnly ? { collectOnly: true } : {}),
      ...(deps.judgeModel && scorers.some((s) => s.requiresLlm)
        ? {
            judgeModel: deps.judgeModel,
            ...(deps.judgeProvider ? { judgeProvider: deps.judgeProvider } : {}),
          }
        : {}),
      k,
      ...(config.subset ? { subset: config.subset } : {}),
    }
    // Claim the run row BEFORE the first case. Per-case rows are written as
    // they land, so a run that never wrote its parent left orphan
    // `evalRunCaseResults` rows: unreachable from every view, and never
    // reclaimed because deletion cascades from the run.
    await deps.saveRun({
      runId,
      datasetId,
      datasetVersion: dataset.version,
      targetLabel: spec.label,
      k,
      caseCount: cases.length,
      gradedCaseCount: 0,
      ungradedCaseCount: 0,
      scorers: {},
      passAt1: 0,
      passHatK: 0,
      totalCostUsd: 0,
      avgLatencyMs: 0,
      createdAt: deps.now(),
      scoringVersion: SCORING_VERSION,
      status: "running",
      datasetVersionId: version.id,
      config: configSummary,
    })
    const { report } = await runDatasetEval({
      dataset,
      cases,
      scorers,
      target,
      runId,
      now: deps.now(),
      k,
      ...(signal ? { signal } : {}),
      onCaseComplete: async (result) => {
        const cap = deps.maxStoredOutputChars ?? DEFAULT_STORED_OUTPUT_CHARS
        const attempts = result.repetitions.map((rep, index) => {
          const { sample } = rep
          const scores: SaveCaseResultInput["scores"] = {}
          for (const s of rep.scores)
            scores[s.scorerId] = {
              value: s.value,
              passed: s.passed,
              status: s.status,
              ...(s.status === "errored" && s.error ? { error: reportError(s.error) } : {}),
              ...(s.reasoning ? { reasoning: s.reasoning } : {}),
            }
          return {
            repetition: index + 1,
            verdict: repetitionVerdict(rep),
            scores,
            latencyMs: sample.latencyMs,
            traceCollectionMs: sample.traceCollectionMs,
            costUsd: sample.costUsd,
            usage: sample.usage,
            executionStatus: sample.executionStatus,
            metricAvailability: sample.metricAvailability,
            ...(sample.error ? { sampleError: reportError(sample.error) } : {}),
            ...(cap > 0 && sample.output
              ? {
                  output: sample.output.slice(0, cap),
                  ...(sample.output.length > cap ? { outputTruncated: true } : {}),
                }
              : {}),
          }
        })
        const first = attempts[0]
        if (!first) return
        await deps.saveCaseResult({
          runId,
          caseId: result.caseId,
          caseDigest: version.caseDigests?.[result.caseId],
          attempts,
          verdict: first.verdict,
          passAt1: first.verdict === "pass",
          scores: first.scores,
          ...(first.output ? { output: first.output } : {}),
          ...(first.outputTruncated ? { outputTruncated: true } : {}),
          ...(first.sampleError ? { sampleError: first.sampleError } : {}),
          ...(result.repetitions[0].sample.executionProfile
            ? { executionProfile: result.repetitions[0].sample.executionProfile }
            : {}),
        })
      },
    })
    // A run stopped mid-way reports rates over the cases that DID finish, so
    // it must not look like a completed run — `aborted` withholds the gate.
    const aborted = signal?.aborted === true || report.caseCount < cases.length
    const enriched: EvalReport = {
      ...report,
      status: aborted ? "aborted" : "completed",
      datasetVersionId: version.id,
      config: configSummary,
    }
    await deps.saveRun(enriched)
    reports.push(enriched)
    if (aborted) break
  }
  return reports
}
