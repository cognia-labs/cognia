/**
 * Pre-publish & staging → production promotion preflight (Gap 2).
 *
 * Evaluates four concrete readiness signals for a candidate workflow graph or
 * immutable `WorkflowVersion`:
 *   1. Graph publishability (`collectWorkflowPublishProblems`) — always blocking.
 *   2. Eval results against `db.evalRuns` via `@cognia/eval-core` `evaluateGate`
 *      — advisory by default, blocking when `promotionGate.requireEval` is true.
 *   3. Target Host placement readiness (`workflow.settings.runOn`) against
 *      enrolled `workflow.execution` hosts — advisory by default, blocking when
 *      `promotionGate.requireHostReady` is true.
 *   4. Credential ref resolution via `SecretResolver` — advisory by default,
 *      blocking when `promotionGate.requireCredentialsReady` is true. The keys
 *      of HTTP steps are not readable through it: their store says which exist.
 */

import { workflowEvalEvidence } from "@/lib/workflow/quality/deployment-gate"
import {
  collectWorkflowPublishProblems,
  type WorkflowPublishProblem,
} from "@/lib/workflow/publish/publish-validation"
import { workflowCredentialStatus } from "@/lib/workflow/credentials/credential-gateway"
import { isHttpCredentialId } from "@/lib/credentials/http-credential"
import { isLocalWorkflowHostRef } from "@/lib/workflow/runtime/local-host-ref"
import {
  listWorkflowExecutionHosts,
  TRIGGER_HANDOFF_OPERATIONS,
} from "@/lib/workflow/runtime/placed-trigger"
import type { WorkflowEnvironment } from "@cognia/plugin-contract/types/workflow/deployment"
import type { WorkflowPromotionGatePolicy } from "@/types/workflow/host-fields"
import type { VisualWorkflow } from "@cognia/plugin-contract/types/workflow/visual"

export type PreflightCheckStatus = "pass" | "warn" | "fail" | "skipped"

export interface WorkflowPreflightGraphCheck {
  status: "pass" | "fail"
  problems: WorkflowPublishProblem[]
}

export interface WorkflowPreflightEvalCheck {
  status: PreflightCheckStatus
  required: boolean
  runId?: string
  datasetId?: string
  verdict?: "pass" | "fail" | "inconclusive"
  passRate?: number
  avgLatencyMs?: number
  failures: string[]
}

export interface WorkflowPreflightHostCheck {
  status: PreflightCheckStatus
  required: boolean
  mode: "colocate" | "auto" | "pinned"
  targetRef?: string
  availableHosts: string[]
  reason?: string
}

export interface WorkflowPreflightCredentialsCheck {
  status: PreflightCheckStatus
  required: boolean
  checkedRefIds: string[]
  missingRefIds: string[]
}

export interface WorkflowPromotionPreflightReport {
  ok: boolean
  workflowId: string
  versionId?: string
  targetEnvironment: WorkflowEnvironment
  evaluatedAt: number
  blockingReasons: string[]
  checks: {
    graph: WorkflowPreflightGraphCheck
    eval: WorkflowPreflightEvalCheck
    host: WorkflowPreflightHostCheck
    credentials: WorkflowPreflightCredentialsCheck
  }
}

export class WorkflowPromotionBlockedError extends Error {
  readonly code = "workflow-promotion-blocked" as const

  constructor(readonly report: WorkflowPromotionPreflightReport) {
    super(
      `Workflow ${report.workflowId} promotion to ${report.targetEnvironment} blocked: ${report.blockingReasons.join("; ")}`
    )
    this.name = "WorkflowPromotionBlockedError"
  }
}

export function isWorkflowPromotionBlockedError(
  error: unknown
): error is WorkflowPromotionBlockedError {
  return error instanceof WorkflowPromotionBlockedError
}

export interface EvaluatePromotionPreflightInput {
  workflow: VisualWorkflow
  versionId?: string
  targetEnvironment?: WorkflowEnvironment
  policy?: WorkflowPromotionGatePolicy
  now?: number
  /** Override host discovery in tests or UI components that already queried devices. */
  listExecutionHosts?: () => Promise<readonly { ref: string }[]>
}

const DEFAULT_EVAL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

function collectReferencedCredentialIds(workflow: VisualWorkflow): string[] {
  const ids = new Set<string>()
  for (const ref of Object.values(workflow.credentials ?? {})) {
    if (ref?.id?.trim()) ids.add(ref.id.trim())
  }
  for (const node of workflow.nodes) {
    if (node.data.disabled) continue
    for (const refId of Object.values(node.data.credentialRefs ?? {})) {
      if (typeof refId === "string" && refId.trim()) ids.add(refId.trim())
    }
  }
  return [...ids].sort()
}

async function evaluateEvalCheck(input: {
  workflowId: string
  versionId?: string
  policy: WorkflowPromotionGatePolicy
  now: number
}): Promise<WorkflowPreflightEvalCheck> {
  const required = input.policy.requireEval === true
  const datasetId = input.policy.evalDatasetId?.trim() || undefined
  const { report, failures, gate } = await workflowEvalEvidence({
    workflowId: input.workflowId,
    versionId: input.versionId,
    datasetId,
    evalSplit: input.policy.evalSplit,
    now: input.now,
    maxRunAgeMs: input.policy.maxRunAgeMs ?? DEFAULT_EVAL_MAX_AGE_MS,
    maxAvgLatencyMs: input.policy.maxAvgLatencyMs,
    thresholds:
      input.policy.minPassRate !== undefined ? { minPassAt1: input.policy.minPassRate } : {},
  })
  if (!report && !required && !datasetId)
    return { status: "skipped", required: false, failures: [] }
  const status: PreflightCheckStatus = failures.length === 0 ? "pass" : required ? "fail" : "warn"

  return {
    status,
    required,
    ...(gate ? { verdict: gate.verdict } : {}),
    ...(report
      ? {
          runId: report.runId,
          datasetId: report.datasetId,
          passRate: report.passAt1,
          avgLatencyMs: report.avgLatencyMs,
        }
      : datasetId
        ? { datasetId }
        : {}),
    failures,
  }
}

async function evaluateHostCheck(input: {
  workflow: VisualWorkflow
  required: boolean
  listExecutionHosts?: () => Promise<readonly { ref: string }[]>
}): Promise<WorkflowPreflightHostCheck> {
  const runOn = input.workflow.settings.runOn ?? { mode: "colocate" as const }
  if (runOn.mode === "colocate") {
    return {
      status: "pass",
      required: input.required,
      mode: "colocate",
      targetRef: "local",
      availableHosts: ["local"],
    }
  }

  let remoteHosts: readonly { ref: string }[] = []
  try {
    remoteHosts = input.listExecutionHosts
      ? await input.listExecutionHosts()
      : await listWorkflowExecutionHosts(TRIGGER_HANDOFF_OPERATIONS)
  } catch {
    remoteHosts = []
  }
  const availableHosts = remoteHosts.map((host) => host.ref)

  if (runOn.mode === "pinned") {
    const ready = isLocalWorkflowHostRef(runOn.ref) || availableHosts.includes(runOn.ref)
    if (ready) {
      return {
        status: "pass",
        required: input.required,
        mode: "pinned",
        targetRef: runOn.ref,
        availableHosts,
      }
    }
    return {
      status: input.required ? "fail" : "warn",
      required: input.required,
      mode: "pinned",
      targetRef: runOn.ref,
      availableHosts,
      reason: `Pinned target Host "${runOn.ref}" is offline or lacks workflow.execution`,
    }
  }

  return {
    status: "pass",
    required: input.required,
    mode: "auto",
    availableHosts: ["local", ...availableHosts],
  }
}

async function evaluateCredentialsCheck(input: {
  workflow: VisualWorkflow
  required: boolean
}): Promise<WorkflowPreflightCredentialsCheck> {
  const checkedRefIds = collectReferencedCredentialIds(input.workflow)
  if (checkedRefIds.length === 0) {
    return { status: "skipped", required: input.required, checkedRefIds: [], missingRefIds: [] }
  }
  // A ref to anything but a workflow key can never be read, so it is missing too.
  const saved = await workflowCredentialStatus(checkedRefIds.filter(isHttpCredentialId)).catch(
    () => []
  )
  const missingRefIds = checkedRefIds.filter((refId) => !saved.some(({ id }) => id === refId))
  if (missingRefIds.length === 0) {
    return { status: "pass", required: input.required, checkedRefIds, missingRefIds }
  }
  return {
    status: input.required ? "fail" : "warn",
    required: input.required,
    checkedRefIds,
    missingRefIds,
  }
}

/**
 * Evaluate graph, Eval, target Host, and credential readiness before publishing
 * or promoting a workflow version into an environment.
 */
export async function evaluateWorkflowPromotionPreflight(
  input: EvaluatePromotionPreflightInput
): Promise<WorkflowPromotionPreflightReport> {
  const now = input.now ?? Date.now()
  const targetEnvironment = input.targetEnvironment ?? "production"
  const policy: WorkflowPromotionGatePolicy =
    input.policy ?? input.workflow.settings.promotionGate ?? {}

  const graphProblems = collectWorkflowPublishProblems(input.workflow)
  const graph: WorkflowPreflightGraphCheck = {
    status: graphProblems.length === 0 ? "pass" : "fail",
    problems: graphProblems,
  }

  const [evalCheck, hostCheck, credentialsCheck] = await Promise.all([
    evaluateEvalCheck({
      workflowId: input.workflow.id,
      versionId: input.versionId,
      policy,
      now,
    }),
    evaluateHostCheck({
      workflow: input.workflow,
      required: policy.requireHostReady === true,
      listExecutionHosts: input.listExecutionHosts,
    }),
    evaluateCredentialsCheck({
      workflow: input.workflow,
      required: policy.requireCredentialsReady === true,
    }),
  ])

  const blockingReasons: string[] = []
  if (graph.status === "fail") {
    blockingReasons.push(...graph.problems.map((problem) => problem.message))
  }
  if (evalCheck.status === "fail") {
    blockingReasons.push(...evalCheck.failures)
  }
  if (hostCheck.status === "fail" && hostCheck.reason) {
    blockingReasons.push(hostCheck.reason)
  }
  if (credentialsCheck.status === "fail") {
    blockingReasons.push(
      `Missing credentials for refs: ${credentialsCheck.missingRefIds
        .map((id) => (isHttpCredentialId(id) && input.workflow.credentials?.[id]?.name) || id)
        .join(", ")}`
    )
  }

  return {
    ok: blockingReasons.length === 0,
    workflowId: input.workflow.id,
    versionId: input.versionId,
    targetEnvironment,
    evaluatedAt: now,
    blockingReasons,
    checks: {
      graph,
      eval: evalCheck,
      host: hostCheck,
      credentials: credentialsCheck,
    },
  }
}
