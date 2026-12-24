/** What a receiver's run ended with, as the text its requester gets back (ADR-0278). */

import type { BotHandlerResultV1 } from "@cognia/plugin-contract/types/bot/run"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import { BOT_RUN_RESULT_STEP, getBotRunStep } from "@/lib/db/bot-run-steps"
import { getDb } from "@/lib/db/schema"

export interface ReceiverReport {
  text?: string
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** A structured result as text, when there is anything in it. */
function structured(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined
  if (value === undefined || value === null) return undefined
  return JSON.stringify(value, null, 2)
}

async function squadReport(squadRunId: string): Promise<ReceiverReport> {
  const { readSquadRunReport } = await import("@/lib/squads/squad/squad-run-report")
  return readSquadRunReport(squadRunId)
}

/**
 * A Bot's answer lies where its kind of work leaves it: an agent turn's text, a
 * Squad's report, a workflow's output, or whatever a handler returned.
 */
export async function readReceiverReport(run: ExecutionRun): Promise<ReceiverReport> {
  if (run.kind === "team") return squadReport(run.sourceId)
  const step = await getBotRunStep(run.id, BOT_RUN_RESULT_STEP)
  const result = step?.status === "completed" ? (step.output as BotHandlerResultV1) : undefined
  if (!result) return {}
  const output = result.output
  if (isRecord(output)) {
    if (typeof output.squadRunId === "string") return squadReport(output.squadRunId)
    if (typeof output.workflowRunId === "string") {
      const workflow = await getDb().workflowRuns.get(output.workflowRunId)
      return {
        text: structured(workflow?.output) ?? result.summary,
        ...(workflow?.error?.message ? { error: workflow.error.message } : {}),
      }
    }
    if (typeof output.text === "string") return { text: output.text }
  }
  const text = [result.summary, structured(output)].filter(Boolean).join("\n\n")
  return text ? { text } : {}
}
