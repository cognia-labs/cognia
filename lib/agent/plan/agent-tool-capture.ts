"use client"

/** Host-side owner of the plan tools. Only explicit execution requests
 * enter the plan runtime. Assistant events can be replayed freely. */
import type { PluginToolExecRequest } from "@/lib/plugin/bridge/agent-tool-types"
import { isTerminalPlanStatus } from "@cognia/plugin-contract/types/agent/plan"
import { linearAgentTurnSteps, materializeSteps } from "./steps"
import { validatePlanStepParams } from "./step-params"
import { findPlanCapturedFrom } from "./exit-plan-capture"
import type {
  AgentPlan,
  CreatePlanInput,
  CreatePlanStepInput,
  PlanExecutionMode,
  PlanStepKind,
  PlanStepStatus,
} from "@cognia/plugin-contract/types/agent/plan"

const CORE_TOOL_PREFIX = "mcp__cognia-tools__"
const CREATE_NAMES = new Set(["create_plan"])
const UPDATE_NAMES = new Set(["update_plan"])

const STEP_KINDS: readonly PlanStepKind[] = [
  "agent_turn",
  "teammate_dispatch",
  "tool_call",
  "mcp_tool_call",
  "sub_workflow",
  "approval_gate",
  "editor_review",
]
const STEP_STATUSES: readonly PlanStepStatus[] = [
  "pending",
  "ready",
  "in_progress",
  "completed",
  "failed",
  "skipped",
  "blocked",
]
const EXECUTION_MODES: readonly PlanExecutionMode[] = ["in_session", "orchestrated", "auto"]

/** One execution request from the sidecar. */
export interface PlanToolCall {
  tool: "create" | "update"
  input: Record<string, unknown>
  /** The tool_use id — a repeated event must not create the plan twice. */
  id: string
}

function bare(name: string | undefined): string {
  if (!name) return ""
  return name.startsWith(CORE_TOOL_PREFIX) ? name.slice(CORE_TOOL_PREFIX.length) : name
}

/** Only the executor sends this frame. A tool_use in a transcript has no authority. */
export function findPlanToolCalls(evt: unknown): PlanToolCall[] {
  const request = evt as Partial<PluginToolExecRequest> | null
  if (request?.type !== "plugin_tool_exec" || !request.toolUseId || !request.args) return []
  const name = bare(request.name)
  const tool = CREATE_NAMES.has(name) ? "create" : UPDATE_NAMES.has(name) ? "update" : null
  return tool ? [{ tool, input: request.args, id: request.planCallId || request.toolUseId }] : []
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/**
 * Project the tool's step array onto `CreatePlanStepInput[]`.
 *
 * Titles + the implicit linear chain come from the shared
 * {@link linearAgentTurnSteps} (so clamping and default deps match every other
 * producer); an explicit `dependsOn` replaces the implicit predecessor link,
 * and invalid execution parameters are refused before any draft is replaced.
 */
export function planStepsFromToolInput(raw: unknown): CreatePlanStepInput[] {
  if (!Array.isArray(raw)) return []
  const entries = raw
    .map((item) => {
      if (typeof item === "string") return { title: item.trim() }
      if (!item || typeof item !== "object") return null
      const o = item as Record<string, unknown>
      const title = text(o.title) || text(o.content) || text(o.name)
      if (!title) return null
      return { title, source: o }
    })
    .filter((e): e is { title: string; source?: Record<string, unknown> } => e !== null)
  if (entries.length === 0) return []

  return linearAgentTurnSteps(entries.map((e) => e.title)).map((step, i) => {
    const o = entries[i].source
    if (!o) return step
    if (o.kind !== undefined && !STEP_KINDS.includes(o.kind as PlanStepKind))
      throw new Error("Unknown plan step kind")
    const kind = (o.kind ?? step.kind) as PlanStepKind
    const dependsOn = Array.isArray(o.dependsOn)
      ? o.dependsOn.filter(
          (d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d < i
        )
      : undefined
    const validated = validatePlanStepParams(kind, o.params)
    if ("error" in validated)
      throw new Error(`Missing required parameters for plan step ${i} (${kind})`)
    const description = text(o.description)
    return {
      ...step,
      kind,
      ...(description ? { description } : {}),
      // An explicit (valid) dependency list wins; an empty one detaches the
      // step so it can start in parallel, which is a real authoring choice.
      ...(dependsOn ? { dependsOn } : {}),
      ...("params" in validated && validated.params ? { params: validated.params } : {}),
    }
  })
}

/** Build the `CreatePlanInput` for a `create_plan` call. */
export function planInputFromCreateTool(
  input: Record<string, unknown>,
  ctx: { sessionId: string; characterId?: string; config?: CreatePlanInput["config"] }
): CreatePlanInput | null {
  const title = text(input.title)
  const steps = planStepsFromToolInput(input.steps)
  if (!title || steps.length === 0) return null
  const description = text(input.description)
  const mode = input.executionMode
  return {
    sessionId: ctx.sessionId,
    ...(ctx.characterId ? { characterId: ctx.characterId } : {}),
    title: title.slice(0, 120),
    ...(description ? { description } : {}),
    source: "agent_tool",
    executionMode: EXECUTION_MODES.includes(mode as PlanExecutionMode)
      ? (mode as PlanExecutionMode)
      : "auto",
    steps,
    ...(ctx.config ? { config: ctx.config } : {}),
  }
}

/** Resolve a `stepUpdates[].step` reference (index or id) to a step id. */
export function resolveStepId(plan: AgentPlan, ref: unknown): string | null {
  if (typeof ref === "number" && Number.isInteger(ref)) {
    const ordered = [...plan.steps].sort((a, b) => a.order - b.order)
    return ordered[ref]?.id ?? null
  }
  const id = text(ref)
  if (!id) return null
  return plan.steps.some((s) => s.id === id) ? id : null
}

/** What a capture pass actually changed (surfaced for logging / tests). */
export interface PlanToolCaptureResult {
  created?: AgentPlan
  updated?: AgentPlan
  stepUpdates: number
}

/** Handle one execution request and report the committed row, including replays. */
export async function applyPlanToolCalls(
  request: PluginToolExecRequest,
  sessionId: string,
  characterId?: string
): Promise<PlanToolCaptureResult | null> {
  const [call] = findPlanToolCalls(request)
  if (!call) return null
  const signal = request.abortSignal
  signal?.throwIfAborted()
  const [{ getPlanRuntime }, { loadPlanConfigDefaults }, { withPlanToolUpdate, updatePlan }] =
    await Promise.all([import("./runtime"), import("./plan-settings"), import("@/lib/db/plans")])
  const runtime = getPlanRuntime()
  if (call.tool === "create") {
    const config = await loadPlanConfigDefaults()
    const planInput = planInputFromCreateTool(call.input, { sessionId, characterId, config })
    if (!planInput) throw new Error("Plan requires a title and at least one step")
    const already = await findPlanCapturedFrom(sessionId, call.id)
    signal?.throwIfAborted()
    const created =
      already ??
      (await runtime.createPlan(
        {
          ...planInput,
          metadata: { ...planInput.metadata, toolUseId: call.id },
        },
        signal
      ))
    return { created, stepUpdates: 0 }
  }
  const planId = text(call.input.planId)
  const title = text(call.input.title)
  const description = text(call.input.description)
  const steps = planStepsFromToolInput(call.input.steps)
  if (call.input.steps !== undefined && !steps.length)
    throw new Error("A plan needs at least one step")
  const editing = Boolean(title || description || steps.length)
  const updates = Array.isArray(call.input.stepUpdates) ? call.input.stepUpdates : []
  if (!editing && !updates.length) throw new Error("Empty plan update")
  return withPlanToolUpdate(signal, async () => {
    const target = planId
      ? await runtime.getPlan(planId)
      : await runtime.getOpenPlanForSession(sessionId)
    if (!target || target.sessionId !== sessionId) throw new Error("Plan not found in this session")
    const prior = target.metadata?.agentUpdateIds
    const seen = Array.isArray(prior)
      ? prior.filter((id): id is string => typeof id === "string")
      : []
    if (seen.includes(call.id)) return { updated: target, stepUpdates: 0 }
    if (isTerminalPlanStatus(target.status)) throw new Error(`Plan is ${target.status}`)
    if (editing && target.status !== "draft" && target.status !== "awaiting_approval")
      throw new Error("Only a draft plan can be edited")
    const replacement = steps.length ? materializeSteps(steps) : undefined
    const resolved = updates.map((raw: unknown) => {
      const u = raw as Record<string, unknown> | null
      if (!u || !STEP_STATUSES.includes(u.status as PlanStepStatus))
        throw new Error("Invalid plan step status")
      const id = resolveStepId(replacement ? { ...target, steps: replacement } : target, u.step)
      if (!id) throw new Error("Unknown plan step")
      return { id, status: u.status as PlanStepStatus, summary: text(u.result) }
    })
    if (editing) {
      const saved = await runtime.updatePlanDraft(target.id, {
        ...(title ? { title: title.slice(0, 120) } : {}),
        ...(description ? { description } : {}),
        ...(replacement ? { steps: replacement } : {}),
      })
      if (!saved) throw new Error("Plan draft could not be saved")
    }
    for (const { id, status, summary } of resolved) {
      signal?.throwIfAborted()
      if (!(await runtime.setStepStatus(target.id, id, status, summary ? { result: summary } : {})))
        throw new Error("Plan step could not be updated")
    }
    await updatePlan(target.id, {
      metadata: { ...target.metadata, agentUpdateIds: [...seen.slice(-255), call.id] },
    })
    const updated = await runtime.getPlan(target.id)
    if (!updated) throw new Error("Updated plan not found")
    return { updated, stepUpdates: resolved.length }
  })
}

export async function runAgentPlanTool(request: PluginToolExecRequest) {
  const { getSession } = await import("@/lib/db/sessions")
  const session = await getSession(request.sessionId)
  if (!session) return { received: true, persisted: false }
  const result = await applyPlanToolCalls(request, session.id, session.characterId)
  const plan = result?.created ?? result?.updated
  if (!plan) throw new Error("No plan was saved")
  return {
    persisted: true,
    planId: plan.id,
    version: plan.generationId,
    updatedAt: plan.updatedAt,
    status: plan.status,
    totalSteps: plan.totalSteps,
    completedSteps: plan.completedSteps,
    stepUpdates: result?.stepUpdates,
  }
}
