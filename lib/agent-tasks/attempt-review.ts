/**
 * Whether a finished attempt's result has to be looked at by a person, and why
 * (ADR-0288 §5). Read from the run the attempt ran as. Following ADR-0070, a
 * fact the run did not report is not a risk; an attempt with no run at all has
 * nothing to go by, so a person is asked.
 */

import type { ExecutionRunStatus, RunEvent } from "@cognia/plugin-contract/types/execution/run"
import type { AgentTask, AttemptReview, AttemptRisk } from "@/types/agent/agent-task"

/** The run an attempt ran as, once the attempt ended. */
export interface AttemptRecord {
  status: ExecutionRunStatus
  events: readonly Pick<RunEvent, "type" | "payload">[]
}

/** Every risk there is, in the order they are told. */
const RISKS = [
  "unfinished",
  "check-failed",
  "sent-outside",
  "desktop-used",
  "files-changed",
] as const satisfies readonly AttemptRisk[]

/**
 * A change in the workspace that is part of the result. What a build or a test
 * run left behind is not, and neither is what the person edited meanwhile.
 */
function changedByTheWork({ type, payload }: AttemptRecord["events"][number]): boolean {
  if (type === "resource.changed") {
    return (
      typeof payload.path === "string" &&
      payload.captureClass !== "generated" &&
      payload.origin !== "user"
    )
  }
  return type === "tool.completed" && payload.changedFiles === true
}

/** The risks a run reported. A check counts as it went the last time it ran. */
export function attemptRisks(record: AttemptRecord, finishReason?: string): AttemptRisk[] {
  const found = new Set<AttemptRisk>()
  const checks = new Map<unknown, unknown>()
  for (const event of record.events) {
    const { type, payload } = event
    if (changedByTheWork(event)) found.add("files-changed")
    if (type === "tool.completed" && payload.sentOutside === true) found.add("sent-outside")
    if (type === "tool.completed" || type === "tool.failed") {
      if (payload.usedDesktop === true) found.add("desktop-used")
      const check = payload.check as { id?: unknown; result?: unknown } | undefined
      if (check) checks.set(check.id, check.result)
    }
  }
  if ([...checks.values()].includes("failed")) found.add("check-failed")
  if (record.status !== "completed" || (finishReason && finishReason !== "completed")) {
    found.add("unfinished")
  }
  return RISKS.filter((risk) => found.has(risk))
}

/** Whether a person is asked about a result that arrived, by what the task was set to. */
export function reviewOf(
  task: Pick<AgentTask, "approvalPolicy" | "parentRunId">,
  input: {
    /** Absent when the attempt ran as no run, or it could not be read. */
    record?: AttemptRecord
    finishReason?: string
    /** An issue started this work, and a person accepts what an issue gets. */
    forIssue?: boolean
  }
): AttemptReview {
  if (task.parentRunId) return { asked: false, reasons: ["delivery"] }
  if (task.approvalPolicy === "auto") return { asked: false, reasons: ["never"] }
  if (task.approvalPolicy === "manual") return { asked: true, reasons: ["always"] }
  const { record, finishReason, forIssue } = input
  const reasons = [
    ...(forIssue ? (["issue"] as const) : []),
    ...(record ? attemptRisks(record, finishReason) : (["no-record"] as const)),
  ]
  return reasons.length > 0 ? { asked: true, reasons } : { asked: false, reasons: ["no-risk"] }
}
