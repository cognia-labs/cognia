import {
  runProjectPreflight,
  isFormalHoldout,
  type EvalEnvironmentCompatibility,
  type EvalExperimentManifest,
  type EvalPreflightResult,
  type EvalTaskState,
  type EvalVariant,
  type EvalProject,
} from "@cognia/eval-core"
import {
  createEvalExperiment,
  getEvalExperiment,
  loadCurrentEvalRecommendations,
  type EvalExperimentRow,
  type EvalPersistenceScope,
} from "@/lib/db/eval-lab"
import { DEFAULT_PROJECT_ID } from "@/lib/db/project-defaults"
import { getDb } from "@/lib/db/schema"
import { createSeededRandom } from "@cognia/eval-core/seeded-random"

type EvalEnvironmentChecker = (project: EvalProject) => Promise<EvalEnvironmentCompatibility>

export interface EvalProjectServiceOptions {
  scope?: EvalPersistenceScope
  now?: () => number
  newId?: () => string
  checkEnvironment?: EvalEnvironmentChecker
  readTargetDependency?: (variant: EvalVariant) => Promise<unknown>
}

export interface EvalStartOptions {
  signal?: AbortSignal
  checkedProject?: EvalProject
  appVersion: string
  scorerVersions: Record<string, string>
  randomSeed: number
  environmentCompatibility: EvalEnvironmentCompatibility
  executionProtocol?: EvalExperimentManifest["executionProtocol"]
}

function canonicalJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export async function sha256PrefixedText(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const hash = await crypto.subtle.digest(
    "SHA-256",
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  )
  return `sha256:${Array.from(new Uint8Array(hash))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`
}

export async function sha256PrefixedJson(value: unknown): Promise<string> {
  return sha256PrefixedText(JSON.stringify(value))
}

export async function digestEvalDependency(value: unknown): Promise<string> {
  return sha256PrefixedText(canonicalJson(value))
}

export function estimateEvalTaskCost(
  variant: EvalVariant,
  judgePolicy: EvalProject["judgePolicy"],
  evalCase?: unknown,
  peerCount = 0
): number {
  const payloadBytes =
    evalCase === undefined
      ? 0
      : new TextEncoder().encode(JSON.stringify([evalCase, variant.parameters?.systemPrompt]))
          .byteLength + 512
  const inputTokens = Math.max(
    payloadBytes,
    Number(variant.parameters?.estimatedInputTokens ?? 8_192)
  )
  const outputTokens = Number(variant.parameters?.maxOutputTokens ?? 4_096)
  const configuredCap = variant.parameters?.maxCostUsd
  const targetCost =
    variant.kind === "team" &&
    typeof configuredCap === "number" &&
    Number.isFinite(configuredCap) &&
    configuredCap > 0
      ? configuredCap
      : !variant.price
        ? 0
        : (inputTokens * variant.price.inputPerMillion +
            outputTokens * variant.price.outputPerMillion) /
          1_000_000
  if (!judgePolicy.enabled) return targetCost
  const judgeInputTokens = inputTokens + outputTokens * (peerCount > 0 ? 2 : 1)
  const judgeOutputTokens = judgePolicy.maxOutputTokens ?? 300
  const judgeCallCount = 3 + 2 * Math.max(1, peerCount)
  const primaryJudgeCost = !judgePolicy.price
    ? 0
    : (judgeCallCount *
        (judgeInputTokens * judgePolicy.price.inputPerMillion +
          judgeOutputTokens * judgePolicy.price.outputPerMillion)) /
      1_000_000
  const secondJudgeCost = !judgePolicy.secondJudgePrice
    ? 0
    : (judgeCallCount *
        (judgeInputTokens * judgePolicy.secondJudgePrice.inputPerMillion +
          judgeOutputTokens * judgePolicy.secondJudgePrice.outputPerMillion)) /
      1_000_000
  return targetCost + primaryJudgeCost + secondJudgeCost
}

/**
 * Presentation and bookkeeping on a stored row. Only the row's own top level
 * is trimmed: nested values are what the target runs (a workflow node's
 * `sortOrder` or `isFavorite` parameter is an argument it sends).
 */
const ROW_PRESENTATION_KEYS = [
  "avatarColor",
  "avatarEmoji",
  "avatarUrl",
  "avatarId",
  "createdAt",
  "updatedAt",
  "lastUsedAt",
  "lastRunAt",
  "usageCount",
  "isFavorite",
  "sortOrder",
] as const

/**
 * What earlier Squad runs wrote back onto the team, teammate and task rows.
 * An isolated evaluation run replaces the team's request and every task's
 * status and starts with none of this state (`team-execution.ts`).
 */
const TEAM_RUN_STATE_KEYS = [
  "task",
  "status",
  "progress",
  "totalTokenUsage",
  "finalResult",
  "error",
  "startedAt",
  "completedAt",
  "totalDuration",
  "executionReport",
  "messageIds",
  "consensusIds",
  "delegationIds",
] as const
const TEAMMATE_RUN_STATE_KEYS = [
  "teamId",
  "status",
  "currentTaskId",
  "proposedPlan",
  "planFeedback",
  "completedTaskIds",
  "tokenUsage",
  "progress",
  "lastActivity",
  "lastActiveAt",
  "error",
] as const
const TASK_RUN_STATE_KEYS = [
  "teamId",
  "status",
  "claimedBy",
  "result",
  "error",
  "startedAt",
  "completedAt",
  "actualDuration",
  "tokenUsage",
  "retryCount",
  "delegationRecord",
] as const

function omitRowKeys(row: unknown, ...keySets: ReadonlyArray<readonly string[]>): unknown {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row ?? null
  const omitted = new Set(keySets.flat())
  return Object.fromEntries(
    Object.entries(row as Record<string, unknown>).filter(([key]) => !omitted.has(key))
  )
}

/**
 * Whether a published override reaches what this target sends. A chat or
 * workflow run belongs to the workspace active when it starts (the eval
 * session is created there, and a workflow run binds to it), so that
 * workspace's overrides apply. A workflow can run any agent through its nodes
 * and post into existing sessions, so every agent and session override counts
 * for it. The isolated team run sends each member's own system prompt through a
 * pure model target and resolves no Prompt Center slot.
 */
function bindingAppliesToEvalVariant(
  binding: { scope: string; targetId: string },
  variant: EvalVariant,
  runWorkspaceId: string
): boolean {
  if (variant.kind === "team" || variant.kind === "model") return false
  if (binding.scope === "account") return true
  if (binding.scope === "workspace") return binding.targetId === runWorkspaceId
  if (variant.kind === "workflow") return true
  return (
    binding.scope === "agent" && Boolean(variant.targetId) && binding.targetId === variant.targetId
  )
}

/** Hash the live definition and published prompt revisions, never persist content. */
export async function readEvalTargetDependency(
  variant: EvalVariant,
  scope?: EvalPersistenceScope
): Promise<unknown> {
  scope?.assertActive()
  const db = scope?.db ?? getDb()
  const { getSettings } = await import("@/lib/db/settings")
  const settings = await getSettings(scope)
  // Only the digest is persisted. Execution-affecting provider/prompt/tool
  // settings are compared without retaining their contents or credentials.
  const executionSettings = Object.fromEntries(
    Object.entries(settings).filter(([key]) =>
      /provider|model|prompt|agent|permission|routing|twin|tool|skill|mcp|hook/i.test(key)
    )
  )
  if (variant.kind === "model") {
    scope?.assertActive()
    return { variant, executionSettings }
  }
  // `resolveScopeProjectId` without its first-run write: no active workspace
  // means the run lands in the Default one.
  const runWorkspaceId = settings.activeProjectId || DEFAULT_PROJECT_ID
  const { bindings, revisions } = await db.transaction(
    "r",
    db.promptOverrides,
    db.promptOverrideRevisions,
    async () => {
      const applicable = (await db.promptOverrides.toArray()).filter(
        (binding) =>
          binding.activeRevisionId && bindingAppliesToEvalVariant(binding, variant, runWorkspaceId)
      )
      const rows = await db.promptOverrideRevisions.bulkGet(
        applicable.map((binding) => binding.activeRevisionId!)
      )
      return { bindings: applicable, revisions: rows }
    }
  )
  let definition: unknown
  if (variant.kind === "team") {
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    const store = useAgentTeamStore.getState()
    const teamId = variant.targetId ?? ""
    // The tasks are the graph the isolated run executes, so they count.
    definition = {
      team: omitRowKeys(store.getTeam(teamId), ROW_PRESENTATION_KEYS, TEAM_RUN_STATE_KEYS),
      teammates: store
        .getTeammates(teamId)
        .map((row) => omitRowKeys(row, ROW_PRESENTATION_KEYS, TEAMMATE_RUN_STATE_KEYS)),
      tasks: store
        .getTeamTasks(teamId)
        .map((row) => omitRowKeys(row, ROW_PRESENTATION_KEYS, TASK_RUN_STATE_KEYS)),
    }
  } else if (variant.kind === "chat") {
    // The chat target runs `resolveCharacterById`: a variant with its base's
    // current profile, a plugin pack's projection. A live scope guarantees the
    // active database is the scope's, so this reads the same account.
    const { resolveCharacterById } = await import("@/lib/db/characters")
    const character = variant.targetId ? await resolveCharacterById(variant.targetId) : null
    definition = omitRowKeys(character, ROW_PRESENTATION_KEYS)
  } else {
    const versionId = variant.parameters?.workflowVersionId
    const workflow =
      typeof versionId === "string"
        ? await db.workflowVersions.get(versionId)
        : await db.workflows.get(variant.targetId ?? "")
    definition = omitRowKeys(workflow, ROW_PRESENTATION_KEYS)
  }
  scope?.assertActive()
  return {
    variant,
    executionSettings,
    workspaceId: runWorkspaceId,
    definition,
    // What the target runs, never the editing state or unrelated targets around
    // it: a saved draft, another agent's or another workspace's override, or a
    // row's avatar and timestamps change nothing this target sends.
    prompts: bindings
      .map((binding, index) => {
        const revision = revisions[index]
        return {
          promptId: binding.promptId,
          scope: binding.scope,
          targetId: binding.targetId,
          published:
            revision?.kind === "published"
              ? { contractVersion: revision.contractVersion, body: revision.body }
              : null,
        }
      })
      .sort(
        (a, b) =>
          a.promptId.localeCompare(b.promptId) ||
          a.scope.localeCompare(b.scope) ||
          a.targetId.localeCompare(b.targetId)
      ),
  }
}

export class EvalProjectService {
  private readonly now: () => number
  private readonly newId: () => string
  private readonly checkEnvironment: EvalEnvironmentChecker

  constructor(private readonly options: EvalProjectServiceOptions = {}) {
    this.now = options.now ?? Date.now
    this.newId = options.newId ?? (() => crypto.randomUUID())
    this.checkEnvironment =
      options.checkEnvironment ??
      (async (project) =>
        (await import("./environment-preflight")).checkEvalEnvironmentCompatibility(project))
  }

  private database() {
    this.options.scope?.assertActive()
    return this.options.scope?.db ?? getDb()
  }

  async environment(projectId: string): Promise<EvalEnvironmentCompatibility> {
    const project = await this.database().evalProjects.get(projectId)
    if (!project) throw new Error(`Evaluation project ${projectId} not found`)
    return this.checkEnvironment(project)
  }

  private async plan(
    project: EvalProject,
    environment?: EvalEnvironmentCompatibility,
    starting = false
  ) {
    const { dataset, decisionPolicy } = project
    const ids = decisionPolicy.formal ? dataset.holdoutCaseIds : dataset.caseIds
    const db = this.database()
    const [rows, source] = await Promise.all([
      decisionPolicy.formal || starting ? db.evalCases.bulkGet(ids) : [],
      decisionPolicy.formal ? db.evalDatasets.get(dataset.datasetId) : undefined,
    ])
    const caseById = new Map(rows.map((row, index) => [ids[index], row]))
    // Re-open saved projects using the same eligibility rules as fresh selections.
    const selection = decisionPolicy.formal
      ? {
          ...dataset,
          holdoutCaseIds: source?.incompleteImport
            ? []
            : ids.filter((id) => {
                const item = caseById.get(id)
                return item && item.datasetId === dataset.datasetId && isFormalHoldout(item)
              }),
        }
      : dataset
    const ready = {
      ...project,
      dataset: selection,
      variants: environment
        ? project.variants.map((variant) => ({
            ...variant,
            runtimeReady: environment.runtimeByVariant[variant.id]?.available ?? false,
          }))
        : project.variants,
    }
    return { ready, caseById, result: runProjectPreflight(ready, environment) }
  }

  async verifiedPreflight(projectId: string): Promise<{
    projectRevision: string
    environmentCompatibility: EvalEnvironmentCompatibility
    result: EvalPreflightResult
  }> {
    const project = await this.database().evalProjects.get(projectId)
    if (!project) throw new Error(`Evaluation project ${projectId} not found`)
    const environmentCompatibility = await this.checkEnvironment(project)
    return {
      projectRevision: await digestEvalDependency(project),
      environmentCompatibility,
      result: (await this.plan(project, environmentCompatibility)).result,
    }
  }

  async preflight(
    projectId: string,
    environmentCompatibility?: EvalEnvironmentCompatibility
  ): Promise<EvalPreflightResult> {
    const project = await this.database().evalProjects.get(projectId)
    if (!project) throw new Error(`Evaluation project ${projectId} not found`)
    return (await this.plan(project, environmentCompatibility)).result
  }

  async start(projectId: string, options: EvalStartOptions): Promise<EvalExperimentRow> {
    if (
      options.executionProtocol &&
      (options.executionProtocol.kind !== "balanced" ||
        ![1, 2, 3].includes(options.executionProtocol.repetitions) ||
        options.executionProtocol.outerConcurrency !== 1)
    )
      throw new Error(
        "Balanced evaluation requires one to three repetitions and outer concurrency one"
      )
    const db = this.database()
    options.signal?.throwIfAborted()
    const project = options.checkedProject ?? (await db.evalProjects.get(projectId))
    if (!project || project.id !== projectId)
      throw new Error(`Evaluation project ${projectId} not found`)
    const baseline = canonicalJson(project)
    const {
      ready: projectWithRuntime,
      caseById,
      result: preflight,
    } = await this.plan(project, options.environmentCompatibility, true)
    if (!preflight.ok) {
      throw new Error(
        `Evaluation preflight failed: ${preflight.issues.map((issue) => issue.code).join(", ")}`
      )
    }
    this.options.scope?.assertActive()
    const createdAt = this.now()
    const experimentId = this.newId()
    const compatible = projectWithRuntime.variants.filter((variant) =>
      preflight.compatibleVariantIds.includes(variant.id)
    )
    const pairedJudging =
      project.decisionPolicy.formal && project.judgePolicy.enabled && compatible.length > 1
    const manifest: EvalExperimentManifest = {
      id: experimentId,
      projectId: project.id,
      projectRevision: await sha256PrefixedText(baseline),
      dataset: structuredClone(projectWithRuntime.dataset),
      variants: structuredClone(compatible),
      mode: projectWithRuntime.mode,
      appVersion: options.appVersion,
      scorerVersions: structuredClone(options.scorerVersions),
      privacyPolicy: structuredClone(projectWithRuntime.privacyPolicy),
      randomSeed: options.randomSeed,
      budget: structuredClone(projectWithRuntime.budget),
      judgePolicy: structuredClone(projectWithRuntime.judgePolicy),
      decisionPolicy: structuredClone(projectWithRuntime.decisionPolicy),
      retentionDays: projectWithRuntime.retentionDays,
      adaptiveRepetitions: { stageOne: 1, maximum: 3 },
      ...(options.executionProtocol
        ? { executionProtocol: structuredClone(options.executionProtocol) }
        : {}),
      caseDigests: Object.fromEntries(
        await Promise.all(
          preflight.effectiveCaseIds.map(
            async (caseId) =>
              [caseId, await digestEvalDependency(caseById.get(caseId) ?? null)] as const
          )
        )
      ),
      targetDigests: Object.fromEntries(
        await Promise.all(
          compatible.map(
            async (variant) =>
              [
                variant.id,
                await digestEvalDependency(
                  await (this.options.readTargetDependency?.(variant) ??
                    readEvalTargetDependency(variant, this.options.scope))
                ),
              ] as const
          )
        )
      ),
      environmentCompatibility: structuredClone(options.environmentCompatibility),
      createdAt,
    }
    options.signal?.throwIfAborted()
    const repetitions = options.executionProtocol?.repetitions ?? 1
    const random = createSeededRandom(options.randomSeed)
    const shuffle = <T>(values: T[]): T[] => {
      for (let index = values.length - 1; index > 0; index--) {
        const other = Math.floor(random() * (index + 1))
        ;[values[index], values[other]] = [values[other], values[index]]
      }
      return values
    }
    const blocks = options.executionProtocol
      ? Array.from({ length: repetitions }, (_, repetition) =>
          shuffle([...preflight.effectiveCaseIds]).flatMap((caseId) =>
            shuffle([...compatible]).map((variant) => ({
              variant,
              caseId,
              repetition: (repetition + 1) as 1 | 2 | 3,
            }))
          )
        ).flat()
      : compatible.flatMap((variant) =>
          preflight.effectiveCaseIds.map((caseId) => ({ variant, caseId, repetition: 1 as const }))
        )
    const tasks = blocks.map(({ variant, caseId, repetition }, scheduleOrder) => ({
      id: this.newId(),
      experimentId,
      variantId: variant.id,
      caseId,
      repetition,
      state: "queued" as const,
      attempt: 0,
      reservedCost: 0,
      estimatedWorstCaseCost: estimateEvalTaskCost(
        variant,
        project.judgePolicy,
        caseById.get(caseId),
        pairedJudging ? compatible.length - 1 : 0
      ),
      ...(pairedJudging ? { pairedJudging: true } : {}),
      ...(variant.kind === "team" && variant.targetId
        ? { concurrencyKey: `team:${variant.targetId}` }
        : {}),
      ...(options.executionProtocol ? { scheduleOrder } : {}),
      providerId: variant.providerId,
      updatedAt: createdAt,
    }))
    await db.transaction("rw", [db.evalProjects, db.evalTasks, db.evalExperiments], async () => {
      const current = await db.evalProjects.get(projectId)
      this.options.scope?.assertActive()
      options.signal?.throwIfAborted()
      if (!current || canonicalJson(current) !== baseline) {
        throw new Error("Evaluation project changed during preflight")
      }
      await createEvalExperiment(manifest, this.options.scope)
      if (tasks.length) await db.evalTasks.bulkAdd(tasks)
      this.options.scope?.assertActive()
      await db.evalExperiments.update(experimentId, { state: "queued", updatedAt: createdAt })
      options.signal?.throwIfAborted()
    })
    const created = await getEvalExperiment(experimentId, this.options.scope)
    if (!created) throw new Error(`Evaluation experiment ${experimentId} was not persisted`)
    return created
  }

  private async setUserState(
    experimentId: string,
    state: "paused" | "queued",
    signal?: AbortSignal
  ): Promise<void> {
    const db = this.database()
    await db.transaction("rw", db.evalExperiments, async () => {
      const experiment = await db.evalExperiments.get(experimentId)
      this.options.scope?.assertActive()
      if (!experiment) throw new Error(`Evaluation experiment ${experimentId} not found`)
      if (["completed", "cancelled", "failed"].includes(experiment.state)) return
      signal?.throwIfAborted()
      await db.evalExperiments.update(experimentId, {
        state,
        pauseReason: state === "paused" ? "user" : undefined,
        updatedAt: this.now(),
      })
      signal?.throwIfAborted()
    })
  }

  pause(experimentId: string): Promise<void> {
    return this.setUserState(experimentId, "paused")
  }

  resume(experimentId: string, signal?: AbortSignal): Promise<void> {
    return this.setUserState(experimentId, "queued", signal)
  }

  async cancel(experimentId: string): Promise<void> {
    const db = this.database()
    const now = this.now()
    await db.transaction("rw", [db.evalTasks, db.evalExperiments], async () => {
      const experiment = await db.evalExperiments.get(experimentId)
      this.options.scope?.assertActive()
      if (!experiment || ["completed", "cancelled", "failed"].includes(experiment.state)) return
      await db.evalTasks
        .where("experimentId")
        .equals(experimentId)
        .filter((task) => !["completed", "failed", "cancelled", "interrupted"].includes(task.state))
        .modify({ state: "cancelled", reservedCost: 0, updatedAt: now })
      this.options.scope?.assertActive()
      await db.evalExperiments.update(experimentId, {
        state: "cancelled",
        reservedCost: 0,
        updatedAt: now,
      })
    })
  }

  async extendBudget(experimentId: string, nextCap: number): Promise<void> {
    const db = this.database()
    await db.transaction("rw", db.evalExperiments, async () => {
      const experiment = await db.evalExperiments.get(experimentId)
      if (!experiment) throw new Error(`Evaluation experiment ${experimentId} not found`)
      this.options.scope?.assertActive()
      const currentCap = experiment.budgetCap ?? experiment.manifest.budget.hardCap
      if (!Number.isFinite(nextCap) || nextCap <= currentCap) {
        throw new Error("The extended evaluation budget must be greater than the current cap")
      }
      this.options.scope?.assertActive()
      await db.evalExperiments.update(experimentId, {
        budgetCap: nextCap,
        budgetExtensions: [
          ...(experiment.budgetExtensions ?? []),
          { previousCap: currentCap, nextCap, createdAt: this.now() },
        ],
        updatedAt: this.now(),
      })
    })
  }

  async status(experimentId: string): Promise<{
    experiment: EvalExperimentRow
    tasks: Partial<Record<EvalTaskState, number>>
  }> {
    const db = this.database()
    const experiment = await db.evalExperiments.get(experimentId)
    if (!experiment) throw new Error(`Evaluation experiment ${experimentId} not found`)
    const tasks: Partial<Record<EvalTaskState, number>> = {}
    const states: EvalTaskState[] = [
      "queued",
      "running",
      "paused",
      "interrupted",
      "completed",
      "failed",
      "cancelled",
    ]
    await Promise.all(
      states.map(async (state) => {
        const count = await db.evalTasks
          .where("[experimentId+state]")
          .equals([experimentId, state])
          .count()
        if (count) tasks[state] = count
      })
    )
    this.options.scope?.assertActive()
    return { experiment, tasks }
  }

  async report(experimentId: string) {
    const db = this.database()
    const status = await this.status(experimentId)
    const [samples, scores, recommendations, reviewBatches, votes] = await Promise.all([
      db.evalSamples.where("experimentId").equals(experimentId).toArray(),
      db.evalScores.where("experimentId").equals(experimentId).toArray(),
      loadCurrentEvalRecommendations(experimentId, db),
      db.evalReviewBatches.where("experimentId").equals(experimentId).toArray(),
      db.evalReviewVotes.where("experimentId").equals(experimentId).toArray(),
    ])
    const batchIds = reviewBatches.map((batch) => batch.id)
    const adjudications =
      batchIds.length > 0
        ? await db.evalAdjudications.where("batchId").anyOf(batchIds).toArray()
        : []
    return {
      ...status,
      samples,
      scores,
      recommendations,
      review: {
        batches: reviewBatches,
        votes,
        adjudications,
      },
    }
  }
}
