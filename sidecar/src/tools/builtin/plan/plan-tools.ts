// create_plan / update_plan — the agent-authored half of the Unified Plan
// Execution Hub (ADR-0045 §3.2, `PlanSource: "agent_tool"`).
//
// `exit_plan_mode` is the *plan mode* signal: one shot, at the end of a
// research turn, gated behind an approval. These two are the opposite — they
// let the agent structure a multi-step job and then keep it honest as it works
// (mark step 2 in progress, step 1 done, add a step it discovered). Together
// they cover both ways a plan comes into existence.
//
// The Host owns Dexie. A relay waits for its persisted receipt. Assistant
// snapshots are display-only and can be replayed without another mutation.

import { z } from "zod"

import { toolText, type ToolResult } from "../../kernel/result.ts"
import { tool, type ToolHandlerExtra } from "../../kernel/define.ts"

/** Bare tool names (namespaced as `mcp__cognia-tools__<name>`). */
export const CREATE_PLAN_TOOL_NAME = "create_plan"
export const UPDATE_PLAN_TOOL_NAME = "update_plan"

/** Step kinds the plan executor implements (`lib/agent/plan/step-dispatch.ts`). */
export const PLAN_STEP_KINDS = [
  "agent_turn",
  "teammate_dispatch",
  "tool_call",
  "mcp_tool_call",
  "sub_workflow",
  "approval_gate",
  "editor_review",
]

/** Step statuses the agent may report (terminal + live). */
export const PLAN_STEP_STATUSES = [
  "pending",
  "ready",
  "in_progress",
  "completed",
  "failed",
  "skipped",
  "blocked",
]

export const PLAN_EXECUTION_MODES = ["in_session", "orchestrated", "auto"]

/**
 * Plan statuses (mirror of `PlanStatus` in `types/agent/plan.ts`). The tools
 * never receive them — the renderer owns the plan row — but the descriptions
 * below tell the model how to read the terminal ones, and this list is what
 * keeps that wording honest when a status is added.
 */
export const PLAN_STATUSES = [
  "draft",
  "awaiting_approval",
  "approved",
  "executing",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "rejected",
]

/** Statuses a plan never leaves — `update_plan` has no effect on these. */
export const TERMINAL_PLAN_STATUSES = ["completed", "failed", "cancelled", "rejected"]

const baseStep = {
  title: z.string().min(1).describe("One short imperative sentence naming the step."),
  description: z.string().optional().describe("Optional detail for this step."),
  dependsOn: z
    .array(z.number().int().min(0))
    .optional()
    .describe(
      "Zero-based indices of steps in THIS list that must finish first. Omit for a simple sequence — steps then run top to bottom."
    ),
}

const identifier = z.string().trim().min(1)
const prompt = z.object({ prompt: z.string().optional() }).optional()
const toolParams = { toolName: identifier, input: z.record(z.string(), z.unknown()).optional() }
// The step kind selects the same required fields as validatePlanStepParams.
// Bindings for approved sub-workflows are assigned by the Host.
const stepShape = z.union([
  z.object({ ...baseStep, kind: z.literal("agent_turn").optional(), params: prompt }),
  z.object({ ...baseStep, kind: z.literal("approval_gate"), params: prompt }),
  z.object({ ...baseStep, kind: z.literal("tool_call"), params: z.object(toolParams) }),
  z.object({
    ...baseStep,
    kind: z.literal("mcp_tool_call"),
    params: z.object({ ...toolParams, serverId: identifier }),
  }),
  z.object({
    ...baseStep,
    kind: z.literal("teammate_dispatch"),
    params: z.object({
      teamId: identifier,
      teammateId: identifier.optional(),
      spawnPrompt: z.string().optional(),
    }),
  }),
  z.object({
    ...baseStep,
    kind: z.literal("sub_workflow"),
    params: z.object({ workflowId: identifier, triggerPayload: z.unknown().optional() }),
  }),
  z.object({
    ...baseStep,
    kind: z.literal("editor_review"),
    params: z.object({
      path: identifier,
      content: z.string(),
      root: identifier.optional(),
      title: z.string().optional(),
      prompt: z.string().optional(),
    }),
  }),
])

const createPlanShape = {
  title: z.string().min(1).describe("Short name for the whole plan."),
  description: z.string().optional().describe("Optional one-paragraph summary of the plan."),
  steps: z.array(stepShape).min(1).describe("The ordered steps, 2-16 for most work."),
  executionMode: z
    .enum(PLAN_EXECUTION_MODES)
    .optional()
    .describe(
      "`auto` (default) lets the runtime choose: a simple chain of your own turns runs in this conversation, anything with delegation or parallelism runs on the orchestrator."
    ),
}

const stepUpdateShape = z.object({
  step: z
    .union([z.number().int().min(0), z.string()])
    .describe("Zero-based step index, or the step's id."),
  status: z.enum(PLAN_STEP_STATUSES).describe("The step's new status."),
  result: z.string().optional().describe("Short summary of what the step produced."),
})

const updatePlanShape = {
  planId: identifier
    .optional()
    .describe(
      "Plan to update. Omit to update this session's open plan (the usual case). A plan the user REJECTED (or that was cancelled / finished) is closed: updates to it fail."
    ),
  title: z.string().optional().describe("Rename the plan."),
  description: z.string().optional().describe("Replace the plan summary."),
  steps: z
    .array(stepShape)
    .min(1)
    .optional()
    .describe(
      "Replace the whole step list. Only allowed while the plan is still a draft / awaiting approval — a running plan's steps are owned by the executor."
    ),
  stepUpdates: z
    .array(stepUpdateShape)
    .optional()
    .describe("Report progress on individual steps without rewriting the list."),
}

export type PlanRelay = (
  name: string,
  args: Record<string, unknown>,
  extra?: ToolHandlerExtra
) => Promise<ToolResult>

export function createPlanTools(relay?: PlanRelay) {
  const relayCall =
    (name: string) => async (args: Record<string, unknown>, extra?: ToolHandlerExtra) =>
      relay ? relay(name, args, extra) : toolText({ received: true, persisted: false })
  return [
    tool(
      CREATE_PLAN_TOOL_NAME,
      "Create a structured, trackable plan for a multi-step job. The user sees it as a live checklist and can approve, edit, or reject it. A rejected plan is closed for good — if the user then asks for another attempt, create a new plan that addresses their reason rather than updating the rejected one. Use this when the work has several distinct steps worth tracking — not for a single action, and not to ask a question.",
      createPlanShape,
      relayCall(CREATE_PLAN_TOOL_NAME)
    ),
    tool(
      UPDATE_PLAN_TOOL_NAME,
      "Update the plan you created: rename it, replace its steps while it is still a draft, or report progress (`stepUpdates`) as you finish each step. Keep it current — the user is watching this checklist. Check the returned planId and status. Updates fail on a plan the user rejected or cancelled.",
      updatePlanShape,
      relayCall(UPDATE_PLAN_TOOL_NAME)
    ),
  ] as const
}
