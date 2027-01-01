import type {
  AgentPlan,
  CreatePlanInput,
  PlanExecutionMode,
  PlanRefinementTrigger,
  PlanRefinementType,
  PlanSource,
  PlanStatus,
  PlanStepStatus,
} from "@cognia/plugin-contract/types/agent/plan"
import type { StepExecutionContext } from "@cognia/plugin-contract/types/workflow/visual"
import { registerNodeExecutor } from "../registry"
import { getPlanRuntime } from "@/lib/agent/plan/runtime"
import { buildPlanRepairClient } from "@/lib/agent/plan/repair-client"
import { planIdOfPlanWorkflowId } from "@/lib/agent/plan/synthesize-workflow"
import { listAllPlans, listPlanEvents } from "@/lib/db/plans"
import { workflowExecutionRunId } from "@/lib/execution/workflow-bridge"
import { noteActedOn, planSubject, whileActingOn } from "@/lib/workflow/runtime/event-cause"
import { getSession } from "@/lib/db/sessions"
import { buildRendererLlmClient } from "@/lib/ai/renderer-llm-client"
import { sessionWorkspaceId } from "@/lib/workspace/session-workspace"
import { useSettingsStore } from "@/stores/settings/settings-store"
import {
  buildPlanDraftPatch,
  buildPlanStepPatch,
  clampPlanEventLimit,
  clampPlanLimit,
  nonRetryable,
  normalizePlanExecutionMode,
  normalizePlanRefinementTrigger,
  normalizePlanRefinementType,
  normalizePlanSource,
  normalizePlanStepStatus,
  parsePlanConfig,
  parsePlanCreateSteps,
  parsePlanMetadata,
  requirePlanId,
  requirePlanSessionId,
  toWorkflowPlan,
} from "../shared/executor-support"

/**
 * Change a plan on behalf of the running workflow. The entries this writes
 * name no author, so `trigger.plan.event` learns from here which workflow they
 * must not start again.
 */
function changePlan<T>(
  ctx: Pick<StepExecutionContext, "workflowId">,
  planId: string,
  act: () => Promise<T>
): Promise<T> {
  return whileActingOn(planSubject(planId), ctx.workflowId, act)
}

// ── action.plan.* ─────────────────────────────────────────────────────────
registerNodeExecutor({
  kind: "action.plan.create",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      sessionId?: string
      characterId?: string
      title?: string
      description?: string
      source?: PlanSource
      executionMode?: PlanExecutionMode
      stepsJson?: string
      steps?: unknown
      configJson?: string
      config?: Record<string, unknown>
      metadataJson?: string
      metadata?: Record<string, unknown>
    }
    const sessionId = requirePlanSessionId(params.sessionId, "action.plan.create")
    const title = params.title?.trim()
    if (!title) throw nonRetryable("action.plan.create requires non-empty 'title'")
    const input: CreatePlanInput = {
      sessionId,
      title,
      source: normalizePlanSource(params.source),
      steps: parsePlanCreateSteps(params),
      ...(params.characterId?.trim() ? { characterId: params.characterId.trim() } : {}),
      ...(params.description !== undefined ? { description: params.description } : {}),
      ...(params.executionMode
        ? { executionMode: normalizePlanExecutionMode(params.executionMode) }
        : {}),
      ...(parsePlanConfig(params) ? { config: parsePlanConfig(params) } : {}),
      ...(parsePlanMetadata(params) ? { metadata: parsePlanMetadata(params) } : {}),
    }
    const startedAt = Date.now()
    const plan = await getPlanRuntime().createPlan(input)
    noteActedOn(planSubject(plan.id), ctx.workflowId, startedAt)
    return { output: { planId: plan.id, plan: toWorkflowPlan(plan) } }
  },
})

registerNodeExecutor({
  kind: "action.plan.get",
  typeVersion: 1,
  execute: async (ctx) => {
    const planId = requirePlanId(ctx, "action.plan.get")
    const plan = await getPlanRuntime().getPlan(planId)
    return { output: { planId, plan: toWorkflowPlan(plan) } }
  },
})

registerNodeExecutor({
  kind: "action.plan.list",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      mode?: "all" | "session" | "openForSession" | "executingForSession"
      sessionId?: string
      status?: PlanStatus | ""
      projectId?: string
      limit?: number
    }
    const mode = params.mode ?? "all"
    const limit = clampPlanLimit(params.limit)
    const runtime = getPlanRuntime()
    let plans: AgentPlan[]
    if (mode === "all") {
      plans = await listAllPlans(limit, params.projectId?.trim() || undefined)
    } else {
      const sessionId = requirePlanSessionId(params.sessionId, "action.plan.list")
      if (mode === "openForSession") {
        const plan = await runtime.getOpenPlanForSession(sessionId)
        plans = plan ? [plan] : []
      } else if (mode === "executingForSession") {
        const plan = await runtime.getExecutingPlanForSession(sessionId)
        plans = plan ? [plan] : []
      } else {
        plans = await runtime.listPlansBySession(sessionId)
      }
    }
    if (params.status) plans = plans.filter((plan) => plan.status === params.status)
    const safePlans = plans.slice(0, limit).map(toWorkflowPlan)
    return {
      output: {
        mode,
        count: safePlans.length,
        plans: safePlans,
        plan: safePlans[0] ?? null,
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.plan.events",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { limit?: number }
    const planId = requirePlanId(ctx, "action.plan.events")
    const events = await listPlanEvents(planId, clampPlanEventLimit(params.limit))
    return { output: { planId, count: events.length, events, event: events[0] ?? null } }
  },
})

registerNodeExecutor({
  kind: "action.plan.updateDraft",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      title?: string
      description?: string
      executionMode?: PlanExecutionMode | ""
      stepsJson?: string
      steps?: unknown
      configJson?: string
      config?: Record<string, unknown>
      metadataJson?: string
      metadata?: Record<string, unknown>
    }
    const planId = requirePlanId(ctx, "action.plan.updateDraft")
    const patch = buildPlanDraftPatch(params)
    if (Object.keys(patch).length === 0) {
      throw nonRetryable("action.plan.updateDraft requires at least one patch field")
    }
    const plan = await changePlan(ctx, planId, () =>
      getPlanRuntime().updatePlanDraft(planId, patch)
    )
    return { output: { planId, changed: plan !== null, plan: toWorkflowPlan(plan) } }
  },
})

registerNodeExecutor({
  kind: "action.plan.approve",
  typeVersion: 1,
  execute: async (ctx) => {
    const planId = requirePlanId(ctx, "action.plan.approve")
    const plan = await changePlan(ctx, planId, () => getPlanRuntime().approvePlan(planId))
    return { output: { planId, changed: plan !== null, plan: toWorkflowPlan(plan) } }
  },
})

// A rejection is terminal (`rejected`) and only applies to a plan that has not
// started; the runtime hands back the unchanged row otherwise. `rejected` tells
// a downstream branch which of the two happened without re-reading the plan.
registerNodeExecutor({
  kind: "action.plan.reject",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as { feedback?: string }
    const planId = requirePlanId(ctx, "action.plan.reject")
    const plan = await changePlan(ctx, planId, () =>
      getPlanRuntime().rejectPlan(planId, params.feedback)
    )
    return {
      output: {
        planId,
        changed: plan !== null,
        rejected: plan?.status === "rejected",
        plan: toWorkflowPlan(plan),
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.plan.refine",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      refinementType?: PlanRefinementType
      trigger?: PlanRefinementTrigger
      failedStepId?: string
      customInstructions?: string
    }
    const planId = requirePlanId(ctx, "action.plan.refine")
    const current = await getPlanRuntime().getPlan(planId)
    if (!current) return { output: { planId, changed: false, plan: null } }
    const session = await getSession(current.sessionId)
    const client = buildRendererLlmClient({
      session: session ?? null,
      appSettings: useSettingsStore.getState().settings,
      featureId: "plan-refine",
      // A workflow step's call: agentsWorkflows, not the utility surface
      // (ADR-0188). The plan is its conversation's data, so that
      // workspace's data-class rules apply; the workflow's own is the fallback.
      ledgerSurface: "agentsWorkflows",
      workspaceId: sessionWorkspaceId(session) ?? ctx.projectId ?? null,
    })
    if (!client) {
      throw nonRetryable("action.plan.refine requires a configured planner model")
    }
    const refined = await changePlan(ctx, planId, () =>
      getPlanRuntime().refinePlan(
        {
          planId,
          refinementType: normalizePlanRefinementType(params.refinementType),
          trigger: normalizePlanRefinementTrigger(params.trigger),
          ...(params.failedStepId?.trim() ? { failedStepId: params.failedStepId.trim() } : {}),
          ...(params.customInstructions?.trim()
            ? { customInstructions: params.customInstructions.trim() }
            : {}),
        },
        client,
        { signal: ctx.signal }
      )
    )
    return {
      output: {
        planId,
        changed: refined !== null && refined.generationId !== current.generationId,
        plan: toWorkflowPlan(refined),
      },
    }
  },
})

registerNodeExecutor({
  kind: "action.plan.pause",
  typeVersion: 1,
  execute: async (ctx) => {
    const planId = requirePlanId(ctx, "action.plan.pause")
    const plan = await changePlan(ctx, planId, () => getPlanRuntime().pausePlan(planId))
    return { output: { planId, changed: plan !== null, plan: toWorkflowPlan(plan) } }
  },
})

registerNodeExecutor({
  kind: "action.plan.resume",
  typeVersion: 1,
  execute: async (ctx) => {
    const planId = requirePlanId(ctx, "action.plan.resume")
    const plan = await changePlan(ctx, planId, () => getPlanRuntime().resumePlan(planId))
    return { output: { planId, changed: plan !== null, plan: toWorkflowPlan(plan) } }
  },
})

registerNodeExecutor({
  kind: "action.plan.cancel",
  typeVersion: 1,
  execute: async (ctx) => {
    const planId = requirePlanId(ctx, "action.plan.cancel")
    const plan = await changePlan(ctx, planId, () => getPlanRuntime().cancelPlan(planId))
    return { output: { planId, changed: plan !== null, plan: toWorkflowPlan(plan) } }
  },
})

registerNodeExecutor({
  kind: "action.plan.delete",
  typeVersion: 1,
  execute: async (ctx) => {
    const planId = requirePlanId(ctx, "action.plan.delete")
    const existing = await getPlanRuntime().getPlan(planId)
    if (!existing) return { output: { planId, deleted: false } }
    await getPlanRuntime().deletePlan(planId)
    return { output: { planId, deleted: true } }
  },
})

registerNodeExecutor({
  kind: "action.plan.run",
  typeVersion: 1,
  execute: async (ctx) => {
    const planId = requirePlanId(ctx, "action.plan.run")
    const runtime = getPlanRuntime()
    const plan = await runtime.getPlan(planId)
    const client = await buildPlanRepairClient(plan, "workflow-plan-repair", ctx.projectId)
    const result = await changePlan(ctx, planId, () =>
      runtime.runPlan(planId, {
        signal: ctx.signal,
        callerRunId: workflowExecutionRunId(ctx.runId),
        ...(client ? { client } : {}),
      })
    )
    if (!result) throw nonRetryable(`action.plan.run: plan ${planId} not found`)
    return { output: { planId, status: result.status, result: result.output } }
  },
})

registerNodeExecutor({
  kind: "action.plan.setStepStatus",
  typeVersion: 1,
  execute: async (ctx) => {
    const params = ctx.params as {
      stepId?: string
      status?: PlanStepStatus
      result?: string
      error?: string
      outputJson?: string
      output?: unknown
      attempts?: number
    }
    const planId = requirePlanId(ctx, "action.plan.setStepStatus")
    const stepId = params.stepId?.trim()
    if (!stepId) throw nonRetryable("action.plan.setStepStatus requires 'stepId'")
    const status = normalizePlanStepStatus(params.status)
    const patch = buildPlanStepPatch(params)
    const plan = await changePlan(ctx, planId, () =>
      getPlanRuntime().setStepStatus(planId, stepId, status, patch)
    )
    return {
      output: { planId, stepId, status, changed: plan !== null, plan: toWorkflowPlan(plan) },
    }
  },
})

// ── action.plan.step.dispatch ─────────────────────────────────────────────
// Per ADR-0045 P2. Synthesizer-emitted node: one per PlanStep, inside the
// plan's OWN run (`__plan__:<planId>:<nonce>`). Looks up the per-run
// PlanRunContext (registered by `runPlan` before runWorkflow) and delegates to
// `dispatchPlanStepNode`, which marks the step in_progress, runs the
// kind-specific work and writes the terminal status back to the plan.
// Retryable so the orchestrator can re-run a step that did nothing yet; the
// dispatcher marks the failures after which that is unsafe.
//
// It never runs anywhere else: a workflow that reads and writes a plan it
// does not belong to would change with the plan, and every run of it would
// share the plan's step state. `/plan to-workflow` therefore exports the
// steps as ordinary nodes (`lib/agent/plan/workflow-conversion.ts`), and the
// editor flags a hand-placed copy of this node (`synthesizerOnly`).

/** Is this run the plan's own (`synthesizePlanWorkflow`'s `__plan__:<planId>:<nonce>`)? */
function isOwnPlanRun(workflowId: string | undefined, planId: string): boolean {
  return planIdOfPlanWorkflowId(workflowId) === planId
}

registerNodeExecutor({
  kind: "action.plan.step.dispatch",
  typeVersion: 1,
  retryable: true,
  execute: async (ctx) => {
    const params = ctx.params as { planId?: string; stepId?: string }
    if (!params.planId || !params.stepId) {
      throw nonRetryable("action.plan.step.dispatch requires 'planId' and 'stepId'")
    }
    if (!isOwnPlanRun(ctx.workflowId, params.planId)) {
      throw nonRetryable(
        `action.plan.step.dispatch runs only inside plan ${params.planId}'s own run; ` +
          "export the plan with /plan to-workflow for a workflow that runs on its own"
      )
    }
    const [{ getPlanRunContext }, { dispatchPlanStepNode }] = await Promise.all([
      import("@/lib/agent/plan/plan-run-context"),
      import("@/lib/agent/plan/step-dispatch"),
    ])
    // Registered by the plan's driver before the run starts: `runPlan`, or
    // `resumePlanRun` when a crashed run is continued. Without one nothing
    // would settle the plan when the run ends, so the step does not run.
    const runCtx = getPlanRunContext(ctx.runId)
    if (!runCtx) {
      throw nonRetryable(
        `action.plan.step.dispatch: no driver holds plan ${params.planId}'s run ${ctx.runId}; ` +
          "run the plan again to continue it"
      )
    }
    return dispatchPlanStepNode(runCtx, params.stepId, ctx.signal)
  },
})
