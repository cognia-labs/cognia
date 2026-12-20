import { createHash } from "node:crypto"
import { appendFile, rm, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import {
  buildEvalDecisionEvidence,
  SCORING_VERSION,
  recommendVariants,
  planEvalRepetition,
  type EvalEvidenceInput,
  type EvalRecommendationResult,
  type EvalVariant,
} from "@cognia/eval-core"
import type {
  EvalCase,
  EvalSample,
  RepetitionVerdict,
  Score,
} from "@cognia/plugin-contract/types/eval/eval"
import { readPromptSlotParameter, renderPromptSlotCase } from "@/lib/ai/eval/prompt-slot-params"
import { acquireWriterLease } from "../serve/persistence/writer-lock"
import { createPureModelEvalTarget, EvalCostLimitError } from "@/lib/ai/eval/targets/model"
import { deterministicScorers } from "@cognia/eval-core"
import { safeScore } from "@cognia/eval-core"
import { repetitionVerdict } from "@cognia/eval-core"
import type { CliEvalExecutionResult, CliEvalProjectDocument } from "../cli/eval-command"
import { plannedCliCases, unsupportedCliProtocol } from "./preflight"
import { APP_VERSION } from "@/lib/app-version"

interface CliEvalSampleRecord {
  variantId: string
  caseId: string
  repetition: number
  status: "running" | "completed" | "failed" | "interrupted"
  /**
   * The shared scorers' verdict. `ungraded` means no selected scorer could
   * grade this case — it is neither a pass nor a failure and is EXCLUDED from
   * the quality vector rather than silently counted as 1.
   */
  verdict?: RepetitionVerdict
  /** Every scorer observation, kept as run evidence for export. */
  scores?: Score[]
  requiredScorerIds?: string[]
  quality: number | null
  executionStatus?: EvalSample["executionStatus"]
  metricAvailability?: EvalSample["metricAvailability"]
  costAvailability?: string
  cost: number
  latencyMs: number
  output?: string
  error?: string
  redactionPolicy?: EvalSample["redactionPolicy"]
  redactionDigest?: string
}

export interface CliEvalCheckpoint {
  schema: "cognia-eval-checkpoint/v1"
  projectId: string
  planDigest?: string
  sequence?: number
  status: "running" | "paused" | "interrupted" | "completed" | "failed" | "cancelled"
  outcome?: "recommended" | "no_conclusion"
  recommendation?: EvalRecommendationResult
  spentCost: number
  hardCap: number
  completedTasks: number
  totalTasks: number
  samples: CliEvalSampleRecord[]
  error?: string
  updatedAt: string
  portableProject?: {
    name: string
    mode: "model" | "agent"
    datasetDigest: string
    variants: Array<{ id: string; name: string; providerId?: string; modelId?: string }>
    appVersion: string
    randomSeed: number
  }
}

interface TaskEntry {
  planDigest: string
  sequence: number
  index: number
  sample: CliEvalSampleRecord
  spentCost: number
  completedTasks: number
  totalTasks: number
  updatedAt: string
}

/** Replay only entries newer than the atomic snapshot. A partial line cannot authorize another dispatch. */
export async function readCliJournal(pathname: string, checkpoint: CliEvalCheckpoint) {
  if (!checkpoint.planDigest) return checkpoint
  let content: string
  try {
    content = await readFile(path.resolve(pathname) + ".tasks", "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return checkpoint
    throw error
  }
  const records = content.split("\n")
  // Only the newline commits a journal entry. Never skip damage inside the prefix.
  const tail = records.pop()
  const snapshotSequence = checkpoint.sequence ?? 0
  for (const line of records) {
    const entry: TaskEntry = JSON.parse(line)
    if (entry.planDigest !== checkpoint.planDigest)
      throw new Error("Checkpoint journal belongs to a different plan")
    if (entry.sequence <= snapshotSequence) continue
    if (
      entry.sequence !== (checkpoint.sequence ?? 0) + 1 ||
      !Number.isSafeInteger(entry.index) ||
      entry.index < 0 ||
      entry.index > checkpoint.samples.length
    )
      throw new Error("Incomplete checkpoint journal")
    checkpoint.samples[entry.index] = entry.sample
    checkpoint.sequence = entry.sequence
    checkpoint.spentCost = entry.spentCost
    checkpoint.completedTasks = entry.completedTasks
    checkpoint.totalTasks = entry.totalTasks
    checkpoint.updatedAt = entry.updatedAt
  }
  if (tail) {
    checkpoint.status = "interrupted"
    checkpoint.error = "Incomplete final journal entry. The last request requires reconciliation."
    delete checkpoint.recommendation
    delete checkpoint.outcome
  }
  return checkpoint
}

async function loadCheckpoint(
  pathname: string,
  projectId: string
): Promise<CliEvalCheckpoint | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path.resolve(pathname), "utf8")) as CliEvalCheckpoint
    if (parsed.schema !== "cognia-eval-checkpoint/v1") {
      throw new Error("Unsupported evaluation checkpoint schema")
    }
    if (parsed.projectId !== projectId) {
      throw new Error("Evaluation checkpoint belongs to a different project")
    }
    return readCliJournal(pathname, parsed)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

function environmentName(providerId: string, suffix: "API_KEY" | "BASE_URL"): string {
  return `COGNIA_${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_${suffix}`
}

function providerSettings(variant: EvalVariant) {
  const providerId = variant.providerId ?? ""
  return {
    defaultProvider: providerId,
    providerSettings: {
      [providerId]: {
        enabled: true,
        apiKey: process.env[environmentName(providerId, "API_KEY")],
        baseURL: process.env[environmentName(providerId, "BASE_URL")],
        defaultModel: variant.modelId,
      },
    },
    customProviders: [],
  }
}

/**
 * The CLI grades with the SAME scorers the in-app engine uses. It previously
 * carried its own binary heuristic whose last branch returned 1 for any
 * non-empty answer — so a dataset with no reference answers scored a perfect
 * 1.0 on every case, which is exactly the failure mode `ScoreStatus` and
 * `gradedCaseCount` exist to prevent.
 */
const CLI_SCORERS = deterministicScorers()

async function scoreSample(
  sample: EvalSample,
  evalCase: EvalCase
): Promise<{ verdict: RepetitionVerdict; scores: Score[] }> {
  const scores = await Promise.all(CLI_SCORERS.map((scorer) => safeScore(scorer, sample, evalCase)))
  return {
    verdict: repetitionVerdict({
      sample,
      scores,
      requiredScorerIds: evalCase.reference?.requiredScorerIds,
    }),
    scores,
  }
}

async function persistCheckpoint(pathname: string, checkpoint: CliEvalCheckpoint): Promise<void> {
  const target = path.resolve(pathname)
  const temporary = `${target}.task-${process.pid}`
  await writeFile(temporary, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8")
  await rename(temporary, target)
  await rm(target + ".tasks", { force: true })
}

function evidenceRows(rows: CliEvalSampleRecord[]): EvalEvidenceInput {
  const samples = rows.map((row, index) => ({
    id: String(index),
    variantId: row.variantId,
    caseId: row.caseId,
    requiredScorerIds: row.requiredScorerIds,
    repetition: row.repetition,
    actualCost: row.cost,
    latencyMs: row.latencyMs,
    metricAvailability: row.metricAvailability,
    executionStatus: row.executionStatus,
    error: row.error,
  }))
  const scores = rows.flatMap((row, i) =>
    (row.scores ?? []).map((score) => ({ ...score, sampleId: String(i) }))
  )
  return { samples, scores }
}

export { plannedCliCases } from "./preflight"

export async function executeCliEvalProject(
  document: CliEvalProjectDocument,
  checkpointPath: string
): Promise<CliEvalExecutionResult> {
  const file = path.resolve(checkpointPath)
  const release = acquireWriterLease(path.dirname(file), `eval-${path.basename(file)}`)
  try {
    return await runProject(document, file)
  } finally {
    release()
  }
}

async function runProject(
  document: CliEvalProjectDocument,
  checkpointPath: string
): Promise<CliEvalExecutionResult> {
  const { project } = document
  if (project.mode !== "model") {
    throw new Error("CLI execution supports pure-model projects; Agent projects run on desktop")
  }
  const cases = plannedCliCases(document)
  const unsupported = unsupportedCliProtocol(project)
  if (unsupported) throw new Error(unsupported)
  const variants = project.variants
  const randomSeed = document.randomSeed ?? project.updatedAt >>> 0
  const manifest = { ...project, randomSeed }
  const endpoints = variants.map(
    (v) => process.env[environmentName(v.providerId ?? "", "BASE_URL")]
  )
  const planDigest = createHash("sha256")
    .update(
      JSON.stringify({
        dataset: project.dataset,
        variants,
        endpoints,
        cases,
        randomSeed,
        decision: project.decisionPolicy,
        judge: project.judgePolicy,
        privacy: project.privacyPolicy,
        version: SCORING_VERSION,
        app: APP_VERSION,
      })
    )
    .digest("hex")
  const restored = await loadCheckpoint(checkpointPath, project.id)
  const ambiguous = restored?.samples.some((sample) => sample.status === "running")
  // Legacy in-flight checkpoints have no digest and can only be quarantined.
  if (restored && restored.planDigest !== planDigest && (restored.planDigest || !ambiguous))
    throw new Error(
      "Checkpoint plan differs from this evaluation. Use a new --checkpoint path to preserve the previous evidence."
    )
  if (restored?.status === "interrupted") return { exitCode: 1, checkpoint: restored }
  if (restored && ambiguous) {
    restored.status = "interrupted"
    restored.samples = restored.samples.map((sample) =>
      sample.status === "running"
        ? {
            ...sample,
            status: "interrupted",
            error:
              "Provider outcome is ambiguous after process interruption; task was not replayed",
          }
        : sample
    )
    restored.updatedAt = new Date().toISOString()
    await persistCheckpoint(checkpointPath, restored)
    return { exitCode: 1, checkpoint: restored }
  }
  if (restored?.status === "cancelled") return { exitCode: 130, checkpoint: restored }
  const finished = restored?.status === "completed"
  if (
    restored &&
    (restored.completedTasks !== restored.samples.length ||
      (finished && restored.totalTasks !== restored.completedTasks))
  )
    throw new Error("Checkpoint counts do not match planned tasks")
  const checkpoint: CliEvalCheckpoint = restored ?? {
    planDigest,
    sequence: 0,
    schema: "cognia-eval-checkpoint/v1",
    projectId: project.id,
    status: "running",
    spentCost: 0,
    hardCap: project.budget.hardCap,
    completedTasks: 0,
    totalTasks: variants.length * cases.length,
    samples: [],
    updatedAt: new Date().toISOString(),
    portableProject: {
      name: project.name,
      mode: project.mode,
      datasetDigest: project.dataset.digest,
      variants: project.variants.map((variant) => ({
        id: variant.id,
        name: variant.name,
        ...(variant.providerId ? { providerId: variant.providerId } : {}),
        ...(variant.modelId ? { modelId: variant.modelId } : {}),
      })),
      appVersion: APP_VERSION,
      randomSeed,
    },
  }
  const controller = new AbortController()
  const onInterrupt = () => controller.abort()
  process.once("SIGINT", onInterrupt)

  // The CLI dispatches sequentially. Replay the exact ordered prefix, including
  // adaptive stages, before allowing a new request or returning a saved winner.
  let cursor = 0
  let writing = false
  const append = async (index: number) => {
    checkpoint.updatedAt = new Date().toISOString()
    const sequence = (checkpoint.sequence ?? 0) + 1
    const entry: TaskEntry = {
      index,
      planDigest,
      sequence,
      sample: checkpoint.samples[index],
      spentCost: checkpoint.spentCost,
      completedTasks: checkpoint.completedTasks,
      totalTasks: checkpoint.totalTasks,
      updatedAt: checkpoint.updatedAt,
    }
    await appendFile(path.resolve(checkpointPath) + ".tasks", JSON.stringify(entry) + "\n", {
      encoding: "utf8",
      flush: true,
    })
    checkpoint.sequence = sequence
  }
  const executeRepetition = async (variant: EvalVariant, repetition: number) => {
    for (const evalCase of cases) {
      if (controller.signal.aborted) return
      const identity = { variantId: variant.id, caseId: evalCase.id, repetition }
      const saved = checkpoint.samples[cursor++]
      if (saved) {
        if (
          saved.variantId !== variant.id ||
          saved.caseId !== evalCase.id ||
          saved.repetition !== repetition ||
          (saved.status !== "completed" && saved.status !== "failed")
        )
          throw new Error("Checkpoint evidence does not match planned tasks")
        continue
      }
      if (finished || cursor <= checkpoint.samples.length)
        throw new Error("Checkpoint is missing planned tasks")
      if (!writing) {
        checkpoint.status = "running"
        checkpoint.hardCap = project.budget.hardCap
        await persistCheckpoint(checkpointPath, checkpoint)
        writing = true
      }
      const params = variant.parameters
      const slot = readPromptSlotParameter(params)
      const systemPrompt = slot
        ? renderPromptSlotCase(slot, evalCase)
        : typeof params?.systemPrompt === "string"
          ? params.systemPrompt
          : undefined
      let reservation = 0
      const target = createPureModelEvalTarget({
        label: variant.name,
        providerId: variant.providerId ?? "",
        modelId: variant.modelId ?? "",
        isLocal: variant.isLocal,
        price: variant.price,
        settings: providerSettings(variant),
        maxCostUsd: checkpoint.hardCap - checkpoint.spentCost,
        onDispatch: (cost) => {
          reservation = cost
        },
        systemPrompt,
        parameters: {
          maxOutputTokens: Number(params?.maxOutputTokens ?? 4096),
          ...(typeof params?.temperature === "number" ? { temperature: params.temperature } : {}),
          ...(typeof params?.topP === "number" ? { topP: params.topP } : {}),
        },
      })
      const index =
        checkpoint.samples.push({
          ...identity,
          status: "running",
          quality: null,
          cost: 0,
          latencyMs: 0,
        }) - 1
      await append(index)
      const startedAt = performance.now()
      try {
        const sample = await target.run(evalCase, controller.signal)
        const { verdict, scores } = await scoreSample(sample, evalCase)
        const costAvailability = sample.metricAvailability?.cost ?? "known"
        const uncertain = costAvailability === "unavailable" || costAvailability === "partial"
        checkpoint.spentCost += uncertain ? Math.max(reservation, sample.costUsd) : sample.costUsd
        checkpoint.samples[index] = {
          ...identity,
          status: sample.error ? "failed" : "completed",
          verdict,
          requiredScorerIds: evalCase.reference?.requiredScorerIds,
          scores,
          quality: verdict === "ungraded" ? null : verdict === "pass" ? 1 : 0,
          cost: sample.costUsd,
          costAvailability,
          latencyMs: sample.latencyMs,
          metricAvailability: sample.metricAvailability,
          executionStatus: sample.executionStatus,
          error: sample.error,
          output: sample.output,
          redactionPolicy: sample.redactionPolicy,
          redactionDigest: sample.redactionDigest,
        }
      } catch (error) {
        if (error instanceof EvalCostLimitError) {
          checkpoint.samples.pop()
          checkpoint.status = "paused"
          return
        }
        checkpoint.spentCost += reservation
        checkpoint.samples[index] = {
          ...identity,
          status: "failed",
          verdict: "fail",
          quality: 0,
          executionStatus: controller.signal.aborted
            ? "cancelled"
            : error instanceof Error && error.name === "TimeoutError"
              ? "timed_out"
              : "failed",
          cost: 0,
          costAvailability: "unavailable",
          latencyMs: performance.now() - startedAt,
          metricAvailability: {
            cost: "unavailable",
            usage: "unavailable",
            steps: "unavailable",
            latency: "known",
          },
          error: error instanceof Error ? error.message : String(error),
        }
      }
      checkpoint.completedTasks++
      await append(index)
      if (checkpoint.spentCost > checkpoint.hardCap) {
        checkpoint.status = "paused"
        return
      }
    }
  }

  try {
    let active = variants
    for (let stage = 1; stage <= 3; stage++) {
      checkpoint.totalTasks = cursor + active.length * cases.length
      for (const variant of active) {
        await executeRepetition(variant, stage)
        if (controller.signal.aborted) {
          checkpoint.status = "cancelled"
          return { exitCode: 130, checkpoint }
        }
        if (writing && checkpoint.status === "paused") return { exitCode: 2, checkpoint }
      }
      const rows = checkpoint.samples.slice(0, cursor)
      if (rows.length !== checkpoint.totalTasks)
        throw new Error("Evaluation stage did not complete its planned tasks")
      const { evidence, pairedUtilities } = buildEvalDecisionEvidence(manifest, evidenceRows(rows))
      const next = planEvalRepetition(evidence, project.decisionPolicy, stage)
      if (!next.length) {
        if (cursor !== checkpoint.samples.length)
          throw new Error("Checkpoint contains unplanned tasks")
        if (finished) return { exitCode: checkpoint.outcome === "recommended" ? 0 : 2, checkpoint }
        checkpoint.recommendation = recommendVariants(
          project.decisionPolicy,
          evidence,
          pairedUtilities
        )
        checkpoint.outcome = checkpoint.recommendation.status
        checkpoint.status = "completed"
        writing = true
        return { exitCode: checkpoint.outcome === "recommended" ? 0 : 2, checkpoint }
      }
      active = variants.filter((v) => next.some((item) => item.variantId === v.id))
    }
    throw new Error("Adaptive stage limit exceeded")
  } finally {
    process.off("SIGINT", onInterrupt)
    if (writing) {
      checkpoint.updatedAt = new Date().toISOString()
      await persistCheckpoint(checkpointPath, checkpoint)
    }
  }
}
