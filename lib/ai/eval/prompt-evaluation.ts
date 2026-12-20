/**
 * Prompt Center slot comparisons (ADR-0236): the shipped, published and
 * edited text of one slot, frozen and scored over the same dataset version,
 * and the evaluations that back a publish.
 *
 * A comparison freezes each distinct text with its digest (`digestPrompt`,
 * the digest Prompt Center already stores for the shipped default), so a run
 * is tied to the exact words it scored rather than to a revision id: a
 * revision whose body has that digest is backed by that run, whichever
 * editor, import or restore wrote it. Linking is evidence only; nothing here
 * blocks a publish.
 *
 * Both evaluation systems are served. The default run system scores every
 * version in one configured run (`prompt-slot` targets, one report each over
 * one dataset snapshot). Eval Lab, when the build enables it, gets a project
 * whose model variants carry the frozen version in `parameters.promptSlot`,
 * rendered per case by its executor.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import type { EvalProject, EvalVariant } from "@cognia/eval-core"
import type { EvalCase, EvalReport } from "@cognia/plugin-contract/types/eval/eval"
import type {
  PromptSlotTargetSpec,
  PromptSlotVariable,
  PromptSlotVersion,
} from "@cognia/eval-core/domain/run-config"
import { digestPrompt } from "@/lib/agent/composition/digest"
import { getDb } from "@/lib/db/schema"
import type { EvalExperimentRow } from "@/lib/db/eval-lab"
import {
  DEFAULT_EVAL_BUDGET_USD,
  DEFAULT_EVAL_DECISION_POLICY,
  DEFAULT_EVAL_PRIVACY_POLICY,
  DEFAULT_EVAL_RETENTION_DAYS,
  initialEvalVariant,
} from "./project-defaults"
import { loadEvalDatasetSelection, resolveEvalVariantReadiness } from "./project-inputs"
import {
  missingPromptVariables,
  readPromptSlotParameter,
  type PromptSlotVariantParameter,
} from "./targets/prompt-slot"

export type { PromptSlotVersion } from "@cognia/eval-core/domain/run-config"

/** One of the slot's versions as the editor has it. */
export interface PromptVersionInput {
  key: PromptSlotVersion
  body: string
}

/** A distinct text and every version that has it. */
export interface FrozenPromptVersion {
  versions: PromptSlotVersion[]
  template: string
  templateDigest: string
}

/** The digest a version's text is linked by. */
export function promptTemplateDigest(body: string): Promise<string> {
  return digestPrompt(body)
}

/**
 * The distinct texts among `inputs`, in first-seen order. Versions with the
 * same text merge: scoring one text twice spends twice and compares nothing.
 */
export async function freezePromptVersions(
  inputs: readonly PromptVersionInput[]
): Promise<FrozenPromptVersion[]> {
  const frozen: FrozenPromptVersion[] = []
  for (const input of inputs) {
    const existing = frozen.find((item) => item.template === input.body)
    if (existing) {
      if (!existing.versions.includes(input.key)) existing.versions.push(input.key)
      continue
    }
    frozen.push({
      versions: [input.key],
      template: input.body,
      templateDigest: await promptTemplateDigest(input.body),
    })
  }
  return frozen
}

/** Which cases can render every required variable, and which cannot. */
export interface PromptVariableCoverage {
  coveredCaseIds: string[]
  missing: Array<{ caseId: string; names: string[] }>
}

export function promptVariableCoverage(
  variables: readonly PromptSlotVariable[],
  cases: readonly Pick<EvalCase, "id" | "inputVars">[]
): PromptVariableCoverage {
  const coverage: PromptVariableCoverage = { coveredCaseIds: [], missing: [] }
  for (const evalCase of cases) {
    const names = missingPromptVariables(variables, evalCase)
    if (names.length === 0) coverage.coveredCaseIds.push(evalCase.id)
    else coverage.missing.push({ caseId: evalCase.id, names })
  }
  return coverage
}

export interface PromptComparisonTargetsInput {
  promptId: string
  variables: readonly PromptSlotVariable[]
  frozen: readonly FrozenPromptVersion[]
  providerId: string
  model: string
  /** The display label of one frozen text, e.g. "Published = Shipped". */
  label(versions: readonly PromptSlotVersion[]): string
}

/** One `prompt-slot` target per distinct text, for the default run system. */
export function promptComparisonTargets(
  input: PromptComparisonTargetsInput
): PromptSlotTargetSpec[] {
  return input.frozen.map((version) => ({
    kind: "prompt-slot",
    label: input.label(version.versions),
    promptId: input.promptId,
    versions: [...version.versions],
    template: version.template,
    templateDigest: version.templateDigest,
    variables: input.variables.map(({ name, required, maxChars }) => ({
      name,
      required,
      maxChars,
    })),
    providerId: input.providerId,
    model: input.model,
  }))
}

export interface PromptComparisonProjectInput extends PromptComparisonTargetsInput {
  /** The project's name, e.g. the slot's title. */
  name: string
  datasetId: string
  /** The cases that render every required variable; the project runs only these. */
  coveredCaseIds: readonly string[]
  appSettings: AppSettings | null
  now?: () => number
  newId?: () => string
}

/**
 * An Eval Lab project comparing the frozen texts: one model variant each,
 * over the covered cases of the dataset's current version, with the
 * workbench's defaults. The judge and budget stay for the person to confirm
 * in the workbench before anything runs. Formal mode needs held-out cases, so
 * it is on only when covered ones exist.
 */
export async function buildPromptComparisonProject(
  input: PromptComparisonProjectInput
): Promise<EvalProject> {
  const now = (input.now ?? Date.now)()
  const newId = input.newId ?? (() => crypto.randomUUID())
  const covered = new Set(input.coveredCaseIds)
  const selection = await loadEvalDatasetSelection(input.datasetId)
  const dataset = {
    ...selection,
    caseIds: selection.caseIds.filter((id) => covered.has(id)),
    holdoutCaseIds: selection.holdoutCaseIds.filter((id) => covered.has(id)),
  }
  if (dataset.caseIds.length === 0)
    throw new Error("No case in the dataset has every required prompt variable")
  const formal = dataset.holdoutCaseIds.length > 0
  const variants: EvalVariant[] = promptComparisonTargets(input).map((target) => {
    const promptSlot: PromptSlotVariantParameter = {
      promptId: target.promptId,
      versions: target.versions,
      template: target.template,
      templateDigest: target.templateDigest,
      variables: target.variables,
    }
    return resolveEvalVariantReadiness(
      {
        ...initialEvalVariant(`variant-${newId()}`, target.label),
        providerId: target.providerId,
        modelId: target.model,
        parameters: { promptSlot },
      },
      input.appSettings
    )
  })
  return {
    id: `eval-project-${newId()}`,
    name: input.name,
    mode: "model",
    dataset,
    variants,
    decisionPolicy: { ...structuredClone(DEFAULT_EVAL_DECISION_POLICY), formal },
    budget: { currency: "USD", hardCap: DEFAULT_EVAL_BUDGET_USD, confirmed: true },
    judgePolicy: {
      enabled: formal,
      isLocal: false,
      maxOutputTokens: 300,
      secondJudgeIsLocal: false,
      calibrated: false,
      anchorCount: 0,
      kappa: 0,
      accuracy: 0,
    },
    privacyPolicy: structuredClone(DEFAULT_EVAL_PRIVACY_POLICY),
    retentionDays: DEFAULT_EVAL_RETENTION_DAYS,
    createdAt: now,
    updatedAt: now,
  }
}

/** One evaluation that scored a slot text. */
export type PromptEvaluationEvidence =
  | {
      kind: "run"
      runId: string
      datasetId: string
      label: string
      status: NonNullable<EvalReport["status"]>
      /** pass@1 over graded cases, `null` when no case was graded. */
      passAt1: number | null
      caseCount: number
      createdAt: number
    }
  | {
      kind: "experiment"
      experimentId: string
      projectId: string
      datasetId: string
      label: string
      state: EvalExperimentRow["state"]
      createdAt: number
    }

function slotOf(variant: EvalVariant): PromptSlotVariantParameter | undefined {
  if (variant.kind !== "model") return undefined
  try {
    return readPromptSlotParameter(variant.parameters)
  } catch {
    // A malformed version scored nothing under this slot's name.
    return undefined
  }
}

/**
 * Every evaluation that scored exactly this text of this slot, newest first:
 * runs of the default system and Eval Lab experiments.
 */
export async function listPromptEvaluationEvidence(
  promptId: string,
  templateDigest: string,
  db = getDb()
): Promise<PromptEvaluationEvidence[]> {
  const [runs, experiments] = await Promise.all([
    db.evalRuns
      .where("[config.targetKind+config.targetId+config.targetVersionId]")
      .equals(["prompt-slot", promptId, templateDigest])
      .filter(
        (run) =>
          run.config?.targetKind === "prompt-slot" &&
          run.config.targetId === promptId &&
          run.config.targetVersionId === templateDigest
      )
      .toArray(),
    db.evalExperiments
      .where("promptEvidenceKeys")
      .equals(JSON.stringify([promptId, templateDigest]))
      .filter((experiment) =>
        experiment.manifest.variants.some((variant) => {
          const slot = slotOf(variant)
          return slot?.promptId === promptId && slot.templateDigest === templateDigest
        })
      )
      .toArray(),
  ])
  const evidence: PromptEvaluationEvidence[] = [
    ...runs.map((run): PromptEvaluationEvidence => ({
      kind: "run",
      runId: run.runId,
      datasetId: run.datasetId,
      label: run.targetLabel,
      status: run.status ?? "completed",
      passAt1: run.gradedCaseCount > 0 ? run.passAt1 : null,
      caseCount: run.caseCount,
      createdAt: run.createdAt,
    })),
    ...experiments.map((experiment): PromptEvaluationEvidence => {
      const variant = experiment.manifest.variants.find((item) => {
        const slot = slotOf(item)
        return slot?.promptId === promptId && slot.templateDigest === templateDigest
      })
      return {
        kind: "experiment",
        experimentId: experiment.id,
        projectId: experiment.projectId,
        datasetId: experiment.manifest.dataset.datasetId,
        label: variant?.name ?? experiment.id,
        state: experiment.state,
        createdAt: experiment.createdAt,
      }
    }),
  ]
  return evidence.sort((a, b) => b.createdAt - a.createdAt)
}
