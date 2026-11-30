/**
 * P03: an agent drafts the delivery plan a person approves before any work.
 *
 * The draft is a text-only turn (`ctx.agent.run` without tools): planning
 * reads the issue, its project and what people already said, and never
 * touches the delivery's worktree, which the engine must find clean. The
 * plan's digest binds the plan decision to the exact text a person read.
 */
import type { PluginContext } from "@cognia/plugin-sdk"
import type { IssueProject, IssueWire } from "@cognia/plugin-sdk/api/issues"

import { digestOf } from "./digest"
import type { DeliveryNote, DeliveryPlan } from "./records"

export interface PlanDraft {
  summary: string
  steps: string[]
  risks: string[]
}

const SUMMARY_MAX = 2_000
const STEP_MAX = 500
const STEPS_MAX = 20
const RISKS_MAX = 10

export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "steps", "risks"],
  properties: {
    summary: { type: "string", description: "What will be delivered, in two to four sentences." },
    steps: {
      type: "array",
      items: { type: "string" },
      description: "Ordered implementation steps, each one sentence.",
    },
    risks: {
      type: "array",
      items: { type: "string" },
      description: "What could go wrong or needs a person's attention.",
    },
  },
} as const

const PLAN_INSTRUCTIONS = [
  "You plan a code change for an issue before anyone starts on it.",
  "A person approves the plan, then an engineer agent implements it in the repository.",
  "Plan only from what you are given: do not invent file names you have not seen.",
  "Keep steps concrete and verifiable; say how the change will be checked.",
].join(" ")

/** What the planning agent reads. Notes are the people's words, quoted verbatim. */
export function planPrompt(input: {
  issue: IssueWire
  project: IssueProject | null
  notes: readonly DeliveryNote[]
  previous?: DeliveryPlan
}): string {
  const { issue, project, notes, previous } = input
  const lines = [`Issue ${issue.identifier}: ${issue.title}`]
  if (issue.description?.trim()) lines.push("", "Description:", issue.description.trim())
  if (project?.description?.trim()) lines.push("", "Project context:", project.description.trim())
  const said = notes.filter((note) => note.text.trim())
  if (said.length) {
    lines.push("", "What people said about this delivery, oldest first:")
    for (const note of said) lines.push(`- (${note.source}) ${note.text.trim()}`)
  }
  if (previous) {
    lines.push(
      "",
      `Your previous plan (revision ${previous.revision}) was sent back. It was:`,
      previous.summary,
      ...previous.steps.map((step, index) => `${index + 1}. ${step}`)
    )
  }
  return lines.join("\n")
}

function clip(text: string, max: number): string {
  const trimmed = text.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

function strings(value: unknown, max: number, each: number): string[] | null {
  if (!Array.isArray(value)) return null
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .slice(0, max)
    .map((entry) => clip(entry, each))
}

/** The agent's structured answer, checked and bounded; throws when it is unusable. */
export function parsePlan(object: unknown): PlanDraft {
  const value = object as Record<string, unknown> | null
  const summary = typeof value?.summary === "string" ? clip(value.summary, SUMMARY_MAX) : ""
  const steps = strings(value?.steps, STEPS_MAX, STEP_MAX)
  const risks = strings(value?.risks, RISKS_MAX, STEP_MAX) ?? []
  if (!summary || !steps?.length) throw new Error("The planning agent returned no usable plan")
  return { summary, steps, risks }
}

export async function draftPlan(
  ctx: PluginContext,
  input: Parameters<typeof planPrompt>[0] & { signal?: AbortSignal }
): Promise<PlanDraft> {
  const assignee = input.issue.assignee
  const result = await ctx.agent.run(planPrompt(input), {
    appendSystem: PLAN_INSTRUCTIONS,
    // The assignee plans in its own voice and model when it is an agent.
    ...(assignee?.kind === "agent" && assignee.id ? { characterId: assignee.id } : {}),
    outputFormat: {
      type: "json_schema",
      schema: PLAN_SCHEMA as unknown as Record<string, unknown>,
    },
    ...(input.signal ? { abortSignal: input.signal } : {}),
  })
  if (result.parseError) throw new Error(`The plan could not be read: ${result.parseError}`)
  return parsePlan(result.object)
}

/** A drafted plan as the delivery stores it; the digest covers what a person reads. */
export function planRecord(draft: PlanDraft, revision: number, now: number): DeliveryPlan {
  return {
    revision,
    digest: digestOf({ revision, ...draft }),
    summary: draft.summary,
    steps: draft.steps,
    risks: draft.risks,
    draftedAt: now,
  }
}

/** What the engine receives on top of the issue: the approved plan and every note since. */
export function engineBrief(
  plan: DeliveryPlan | undefined,
  notes: readonly DeliveryNote[],
  since = 0
): string {
  const lines: string[] = []
  if (plan) {
    lines.push("Approved plan:", plan.summary, ...plan.steps.map((step, i) => `${i + 1}. ${step}`))
  }
  const later = notes.filter((note) => note.at >= since && note.text.trim())
  if (later.length) {
    lines.push("", "Feedback to address in this attempt:")
    for (const note of later) lines.push(`- (${note.source}) ${note.text.trim()}`)
  }
  lines.push(
    "",
    "Work in the current directory, which is this delivery's branch. Leave the change in the working tree; it is captured, reviewed and published after you finish."
  )
  return lines.join("\n").slice(0, 20_000)
}
