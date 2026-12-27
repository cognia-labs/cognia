import type { EvalConfigurationApplyRow } from "@/lib/db/eval-lab"

export class EvalReviewChangedError extends Error {
  constructor() {
    super("Review changed. Refresh and preview the current recommendation.")
    this.name = "EvalReviewChangedError"
  }
}

export interface EvalConfigurationTarget {
  targetType: EvalConfigurationApplyRow["targetType"]
  targetId: string
}

export interface EvalConfigurationDiffEntry {
  path: string
  before: unknown
  after: unknown
}

export interface EvalConfigurationApplicationDeps {
  read(target: EvalConfigurationTarget): Promise<Record<string, unknown>>
  write(target: EvalConfigurationTarget, value: Record<string, unknown>): Promise<void>
  saveRecord(record: EvalConfigurationApplyRow): Promise<void>
  getRecord(id: string): Promise<EvalConfigurationApplyRow | undefined>
  updateRecord(id: string, patch: Partial<EvalConfigurationApplyRow>): Promise<void>
  now(): number
  newId(): string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])])
  )
}

function sameConfiguration(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
}

function flattenDiff(
  before: unknown,
  after: unknown,
  path: string,
  output: EvalConfigurationDiffEntry[]
): void {
  if (isRecord(before) && isRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    for (const key of keys)
      flattenDiff(before[key], after[key], path ? `${path}.${key}` : key, output)
    return
  }
  if (!sameConfiguration(before, after)) output.push({ path, before, after })
}

export function projectApplicationFields(
  target: EvalConfigurationTarget,
  current: Record<string, unknown>,
  configuration: Record<string, unknown>
): Record<string, unknown> {
  if (target.targetType !== "character" && target.targetType !== "workflow") return current
  return Object.fromEntries(Object.keys(configuration).map((key) => [key, current[key]]))
}

export function previewConfigurationDiff(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): EvalConfigurationDiffEntry[] {
  const output: EvalConfigurationDiffEntry[] = []
  flattenDiff(before, after, "", output)
  return output
}

export async function applyEvalRecommendation(
  experimentId: string,
  target: EvalConfigurationTarget,
  configuration: Record<string, unknown>,
  deps: EvalConfigurationApplicationDeps,
  preview?: Pick<import("@cognia/eval-core").EvalReportRecommendation, "id" | "evidenceDigest">
): Promise<EvalConfigurationApplyRow> {
  if (target.targetType === "default-model" && !(configuration.providerId && configuration.modelId))
    throw new Error("A recommended default model needs a provider and a model")
  const previousConfiguration = projectApplicationFields(
    target,
    await deps.read(target),
    configuration
  )
  const diff = previewConfigurationDiff(previousConfiguration, configuration)
  if (!diff.length) throw new Error("Recommended configuration is already applied")
  const record: EvalConfigurationApplyRow = {
    id: deps.newId(),
    experimentId,
    ...target,
    previousConfiguration: structuredClone(previousConfiguration),
    appliedConfiguration: structuredClone(configuration),
    appliedAt: deps.now(),
  }
  let save = () => deps.saveRecord(record)
  if (preview) {
    const [{ loadCurrentEvalRecommendations }, { getDb }] = await Promise.all([
      import("@/lib/db/eval-lab"),
      import("@/lib/db/schema"),
    ])
    const db = getDb()
    const checkReview = async () => {
      const [current] = await loadCurrentEvalRecommendations(experimentId, db)
      if (
        current?.result.status !== "recommended" ||
        current.id !== preview.id ||
        current.evidenceDigest !== preview.evidenceDigest
      )
        throw new EvalReviewChangedError()
    }
    await checkReview()
    // Target writers own their transactions. Serialize the final check and
    // application record with review mutations, then compensate a stale write.
    save = () =>
      db.transaction(
        "rw",
        [db.evalReviewBatches, db.evalRecommendations, db.evalConfigurationApplies],
        async () => {
          await checkReview()
          await deps.saveRecord(record)
        }
      )
  }
  await deps.write(target, record.appliedConfiguration)
  try {
    await save()
  } catch (error) {
    await restoreConfiguration(record, deps)
    throw error
  }
  return record
}

export async function rollbackEvalRecommendation(
  applicationId: string,
  deps: EvalConfigurationApplicationDeps
): Promise<void> {
  const record = await deps.getRecord(applicationId)
  if (!record) throw new Error(`Recommendation application ${applicationId} not found`)
  if (record.rolledBackAt) throw new Error("Recommendation application was already rolled back")
  await restoreConfiguration(record, deps)
  await deps.updateRecord(record.id, { rolledBackAt: deps.now() })
}

async function restoreConfiguration(
  record: EvalConfigurationApplyRow,
  deps: EvalConfigurationApplicationDeps
): Promise<void> {
  const target = { targetType: record.targetType, targetId: record.targetId }
  const current = await deps.read(target)
  if (
    !sameConfiguration(
      projectApplicationFields(target, current, record.appliedConfiguration),
      record.appliedConfiguration
    )
  ) {
    throw new Error("Target configuration changed after recommendation application")
  }
  await deps.write(target, record.previousConfiguration)
}
