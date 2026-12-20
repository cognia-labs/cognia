import type { EvalCase } from "@cognia/plugin-contract/types/eval/eval"
import type { CliEvalProjectDocument } from "../cli/eval-command"
import { readPromptSlotParameter, renderPromptSlotCase } from "@/lib/ai/eval/prompt-slot-params"
import { statfs } from "node:fs/promises"
import path from "node:path"

import { freeBytesAt } from "../util/disk"
import {
  runProjectPreflight,
  type EvalEnvironmentCompatibility,
  type EvalPreflightResult,
  type EvalProject,
} from "@cognia/eval-core"

const MINIMUM_RESERVATION_BYTES = 64 * 1024 * 1024
const ESTIMATED_BYTES_PER_TASK = 256 * 1024

export interface CliEvalPreflightDependencies {
  env: NodeJS.ProcessEnv
  statfs(pathname: string): Promise<{ bavail: bigint | number; bsize: bigint | number }>
  now(): number
}

const defaultDependencies: CliEvalPreflightDependencies = {
  env: process.env,
  statfs,
  now: Date.now,
}

function environmentName(providerId: string): string {
  return `COGNIA_${providerId.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_API_KEY`
}

function requiredBytes(project: EvalProject): number {
  return Math.max(
    MINIMUM_RESERVATION_BYTES,
    project.dataset.caseIds.length * project.variants.length * 3 * ESTIMATED_BYTES_PER_TASK
  )
}

export async function checkCliEvalPreflight(
  project: EvalProject,
  projectPath: string,
  dependencies: CliEvalPreflightDependencies = defaultDependencies
): Promise<{
  project: EvalProject
  environmentCompatibility: EvalEnvironmentCompatibility
  result: EvalPreflightResult
}> {
  const resolvedProject: EvalProject = {
    ...project,
    variants: project.variants.map((variant) => ({
      ...variant,
      runtimeReady: variant.runtimeTarget === "web",
      credentialReady:
        variant.isLocal ||
        Boolean(variant.providerId && dependencies.env[environmentName(variant.providerId)]),
    })),
  }
  const required = requiredBytes(resolvedProject)
  const availableBytes = await freeBytesAt(
    path.dirname(path.resolve(projectPath)),
    dependencies.statfs
  )
  const environmentCompatibility: EvalEnvironmentCompatibility = {
    checkedAt: dependencies.now(),
    runtimeByVariant: Object.fromEntries(
      resolvedProject.variants.map((variant) => [
        variant.id,
        variant.runtimeReady
          ? { available: true }
          : { available: false, reason: "cli-runtime-unavailable" },
      ])
    ),
    storage:
      availableBytes === undefined
        ? { status: "unknown", requiredBytes: required }
        : {
            status: availableBytes >= required ? "available" : "insufficient",
            requiredBytes: required,
            availableBytes,
          },
  }
  const result = runProjectPreflight(resolvedProject, environmentCompatibility)
  const unsupported = unsupportedCliProtocol(project)
  if (unsupported) {
    result.ok = false
    result.issues.push({ code: "RUNTIME_UNAVAILABLE", severity: "error", message: unsupported })
  }
  return {
    project: resolvedProject,
    environmentCompatibility,
    result,
  }
}

export function unsupportedCliProtocol(project: EvalProject): string | undefined {
  if (project.mode !== "model" || project.variants.some((v) => v.kind !== "model"))
    return "CLI execution supports pure-model projects. Run Agent projects in Eval Lab."
  if (project.decisionPolicy.formal || project.judgePolicy.enabled)
    return "This project requires judge or review evidence. Run it in Eval Lab. CLI execution supports deterministic exploratory scoring."
  if (project.dataset.requiredModalities.some((kind) => kind !== "text"))
    return "CLI execution cannot resolve device-local attachments. Run this project in Eval Lab."
}

export function plannedCliCases({ project, cases }: CliEvalProjectDocument): EvalCase[] {
  if (!Array.isArray(cases) || !cases.length)
    throw new Error("CLI evaluation project must embed a non-empty cases array")
  const byId = new Map<string, EvalCase>()
  for (const row of cases as EvalCase[]) {
    if (
      typeof row?.id !== "string" ||
      !row.id.trim() ||
      typeof row.input !== "string" ||
      byId.has(row.id)
    )
      throw new Error("Expected uniquely identified evaluation cases with text input")
    byId.set(row.id, row)
  }
  const { effectiveCaseIds, issues } = runProjectPreflight(project)
  const identityError = issues.find((issue) => issue.code === "VARIANT_ID_INVALID")
  if (identityError) throw new Error(identityError.message)
  const datasetIds = new Set(project.dataset.caseIds)
  if (!effectiveCaseIds.length || new Set(effectiveCaseIds).size !== effectiveCaseIds.length)
    throw new Error("Expected a non-empty set of unique planned cases")
  const planned = effectiveCaseIds.map((id) => {
    const row = byId.get(id)
    if (
      !row ||
      !datasetIds.has(id) ||
      (row.datasetId !== undefined && row.datasetId !== project.dataset.datasetId) ||
      (project.decisionPolicy.formal && row.split === "train")
    )
      throw new Error("Planned case missing or inconsistent with the dataset: " + id)
    if (
      row.history !== undefined &&
      (!Array.isArray(row.history) ||
        row.history.some(
          (turn) =>
            (turn?.role !== "user" && turn?.role !== "assistant") ||
            typeof turn.content !== "string"
        ))
    )
      throw new Error("Expected user or assistant history turns with text content: " + id)
    if (
      row.contentParts !== undefined &&
      (!Array.isArray(row.contentParts) ||
        row.contentParts.some((part) => part?.type !== "text" || typeof part.text !== "string"))
    )
      throw new Error("CLI requires text content parts. Use Eval Lab for local assets: " + id)
    return row
  })
  for (const { parameters } of project.variants) {
    const maxTokens = Number(parameters?.maxOutputTokens ?? 4096)
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)
      throw new Error("Invalid output token limit")
    const slot = readPromptSlotParameter(parameters)
    if (slot) for (const row of planned) renderPromptSlotCase(slot, row)
  }
  return planned
}

export async function checkCliDocument(
  project: EvalProject,
  projectPath: string,
  cases?: unknown[]
) {
  const verified = await checkCliEvalPreflight(project, projectPath)
  if (verified.result.ok) {
    try {
      plannedCliCases({ project: verified.project, cases })
    } catch (error) {
      verified.result.ok = false
      verified.result.issues.push({
        code: "CASE_PLAN_INVALID",
        severity: "error",
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return verified
}
