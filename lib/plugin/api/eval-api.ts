import { ALL_SCORER_IDS } from "@cognia/eval-core/scorers/catalog"
import { EVAL_K_RANGE, resolveEvalSettings } from "@/lib/ai/eval/settings"
import { runCalibration as runCalibrationService } from "@/lib/ai/eval/calibration/runner"
import { EvalProjectService } from "@/lib/ai/eval/project-service"
import { loadEvalAppSettings } from "@/lib/ai/eval/runtime-context"
import type { TargetSpec } from "@cognia/eval-core/domain/run-config"
import { capturePluginAccountGuard } from "../security/account-runtime-gate"
import { openWorkspaceRoots } from "./workspace-api"
import type {
  PluginEvalAPI,
  PluginRunDatasetArgs,
} from "@cognia/plugin-contract/lib/plugin/api/eval-api"
export type {
  PluginEvalAPI,
  PluginEvalProjectArgs,
  PluginRunCalibrationArgs,
  PluginRunDatasetArgs,
} from "@cognia/plugin-contract/lib/plugin/api/eval-api"

async function knownWorkspaceRoot(cwd: string): Promise<boolean> {
  const normalized = cwd.replace(/[\\/]+$/, "")
  const roots = await openWorkspaceRoots({ includeDbFallback: true })
  return roots.some((root) => root.replace(/[\\/]+$/, "") === normalized)
}

async function withEvalService<T>(
  run: (service: typeof import("@/lib/ai/eval/service")) => Promise<T>
) {
  const assertCurrent = capturePluginAccountGuard()
  const service = await import("@/lib/ai/eval/service")
  assertCurrent()
  return run(service)
}

// Resolve execution before changing durable state. Loading the chunk can fail
// or take long enough for the caller to cancel or switch accounts.
async function loadProjectExecution(signal?: AbortSignal) {
  const assertCurrent = capturePluginAccountGuard()
  const { getEvalExecutionRuntime } = await import("@/lib/ai/eval/execution-runtime")
  assertCurrent()
  signal?.throwIfAborted()
  return getEvalExecutionRuntime()
}

async function buildTarget(args: PluginRunDatasetArgs): Promise<TargetSpec> {
  const kind = args.targetKind ?? "chat"
  if (kind === "team") {
    if (!args.teamId) throw new Error("eval_run_dataset: teamId is required for a team target")
    return { kind, label: args.teamId, teamId: args.teamId }
  }
  if (kind === "workflow") {
    if (!args.workflowId) {
      throw new Error("eval_run_dataset: workflowId is required for a workflow target")
    }
    return {
      kind,
      label: args.workflowId,
      workflowId: args.workflowId,
      ...(args.versionId ? { versionId: args.versionId } : {}),
    }
  }
  if (!args.model) throw new Error("eval_run_dataset: model is required for a chat target")
  if (args.cwd !== undefined && !(await knownWorkspaceRoot(args.cwd))) {
    throw new Error("eval_run_dataset: cwd must be a root of one of your workspaces")
  }
  return {
    kind: "chat",
    label: args.model,
    ...(args.provider ? { providerId: args.provider } : {}),
    model: args.model,
    ...(args.characterId ? { characterId: args.characterId } : {}),
    ...(args.cwd ? { cwd: args.cwd } : {}),
  }
}

export function createEvalAPI(pluginId: string): PluginEvalAPI {
  return {
    listDatasets: () => withEvalService((service) => service.listDatasetSummaries()),
    getRun: (runId) => withEvalService((service) => service.getRunDetail(runId)),
    runDataset: async (input) => {
      const args = {
        ...input,
        scorerIds: input.scorerIds?.slice(),
        capabilities: input.capabilities?.slice(),
      }
      const unknown = args.scorerIds?.filter((id) => !ALL_SCORER_IDS.includes(id))
      if (unknown?.length) {
        throw new Error(`eval_run_dataset: unknown scorerIds: ${unknown.join(", ")}`)
      }
      if (
        args.k !== undefined &&
        (!Number.isInteger(args.k) || args.k < EVAL_K_RANGE.min || args.k > EVAL_K_RANGE.max)
      ) {
        throw new Error(
          `eval_run_dataset: k must be an integer in ${EVAL_K_RANGE.min}–${EVAL_K_RANGE.max}`
        )
      }
      if (!args.datasetId) throw new Error("eval_run_dataset: datasetId is required")
      if (args.signal?.aborted) {
        throw new DOMException("eval_run_dataset aborted", "AbortError")
      }
      const assertCurrent = capturePluginAccountGuard()
      const appSettings = await loadEvalAppSettings()
      const defaults = resolveEvalSettings(appSettings)
      const target = await buildTarget(args)
      const { runEvalService } = await import("@/lib/ai/eval/service")
      assertCurrent()
      if (args.signal?.aborted) throw new DOMException("eval_run_dataset aborted", "AbortError")
      const result = await runEvalService({
        ...(args.forceDeterministic ? { forceDeterministic: true } : {}),
        ...(args.judgeModel ? { judgeModel: args.judgeModel } : {}),
        ...(args.judgeModel && args.judgeProvider ? { judgeProvider: args.judgeProvider } : {}),
        ...(args.signal ? { signal: args.signal } : {}),
        datasetId: args.datasetId,
        config: {
          targets: [target],
          scorerIds: args.scorerIds ?? defaults.defaultScorerIds,
          k: args.k ?? defaults.defaultK,
          ...(args.split || args.capabilities?.length
            ? {
                subset: {
                  ...(args.split ? { split: args.split } : {}),
                  ...(args.capabilities?.length ? { capabilities: args.capabilities } : {}),
                },
              }
            : {}),
        },
        appSettings,
        reviewPlan: async (plan) => {
          assertCurrent()
          if (!plan.scorerIds.length) throw new Error("eval_run_dataset: no available scorer")
          if (args.k !== undefined && args.scorerIds?.length === plan.scorerIds.length) return
          const { getPluginConsentBroker } = await import("../security/consent-broker")
          assertCurrent()
          const allowed = await getPluginConsentBroker().request(
            { pluginId, permission: "tests:run" },
            {
              signal: args.signal,
              preview: {
                kind: "evaluation",
                ...plan,
                datasetId: args.datasetId,
                target: target.label,
              },
            }
          )
          assertCurrent()
          args.signal?.throwIfAborted()
          if (!allowed) throw new Error("eval_run_dataset: evaluation plan declined")
        },
      })
      const report = result.reports[0]
      if (!report) throw new Error("eval_run_dataset: produced no report")
      return {
        runIds: result.reports.map((row) => row.runId),
        targetLabel: report.targetLabel,
        status: report.status,
        k: report.config?.k ?? report.k,
        scorerIds: report.config?.scorerIds,
        caseCount: report.caseCount,
        graded: report.gradedCaseCount,
        ungraded: report.ungradedCaseCount,
        passAt1: report.passAt1,
        passHatK: report.passHatK,
        totalCostUsd: report.totalCostUsd,
        config: report.config,
        judgeCalls: report.judgeUsage?.calls ?? 0,
        judgeUsage: report.judgeUsage,
        ...(result.gatePassed !== undefined ? { gatePassed: result.gatePassed } : {}),
        ...(result.gates ? { gates: result.gates } : {}),
        deterministicOnly: result.deterministicOnly,
      }
    },
    runCalibration: async (args) => {
      if (!args.setId) throw new Error("eval_run_calibration: setId is required")
      if (args.signal?.aborted) {
        throw new DOMException("eval_run_calibration aborted", "AbortError")
      }
      const row = await runCalibrationService({
        setId: args.setId,
        appSettings: await loadEvalAppSettings(),
        ...(args.judgeModel ? { judgeModel: args.judgeModel } : {}),
        ...(args.judgeModel && args.judgeProvider ? { judgeProvider: args.judgeProvider } : {}),
        ...(args.signal ? { signal: args.signal } : {}),
      })
      return {
        runId: row.runId,
        criterion: row.criterion,
        judgeModel: row.judgeModel,
        itemCount: row.itemCount,
        scoredCount: row.scoredCount,
        erroredCount: row.erroredCount,
        metrics: row.metrics,
      }
    },
    runProject: async (input) => {
      const args = { ...input }
      if (args.signal?.aborted) {
        throw new DOMException("eval_project_v2 aborted", "AbortError")
      }
      const service = new EvalProjectService()
      if (args.action === "preflight") {
        if (!args.projectId) throw new Error("eval_project_v2: projectId is required")
        return service.verifiedPreflight(args.projectId)
      }
      if (args.action === "start") {
        if (!args.projectId) throw new Error("eval_project_v2: projectId is required")
        const runtime = await loadProjectExecution(args.signal)
        const verified = await service.verifiedPreflight(args.projectId)
        if (!verified.result.ok) return verified
        const experimentId = await runtime.start(args.projectId, {
          executionProtocol: null,
          signal: args.signal,
          verified,
        })
        const { state } = await runtime.status(experimentId)
        return { experimentId, state }
      }
      if (!args.experimentId) throw new Error("eval_project_v2: experimentId is required")
      if (args.action === "pause") await service.pause(args.experimentId)
      if (args.action === "cancel") {
        const runtime = await loadProjectExecution(args.signal)
        await runtime.cancel(args.experimentId)
      }
      if (args.action === "extend-budget") {
        if (typeof args.budgetCap !== "number") {
          throw new Error("eval_project_v2: budgetCap is required for extend-budget")
        }
        await service.extendBudget(args.experimentId, args.budgetCap)
      }
      if (args.action === "resume") {
        const runtime = await loadProjectExecution(args.signal)
        await runtime.resume(args.experimentId, args.signal)
      }
      return args.action === "report"
        ? service.report(args.experimentId)
        : service.status(args.experimentId)
    },
  }
}
