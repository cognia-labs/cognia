/**
 * P02 readiness: can this issue be delivered now, and by which engine?
 *
 * Gathering reads the host; `evaluateReadiness` is pure, so every verdict is
 * pinned by a test without one. A problem is one of three kinds: a person
 * resolves it by answering a clarification (an engine to assign, a missing
 * description, an issue still in triage, a Workspace with no folder), the
 * delivery waits it out (a paused project), or it ends the delivery (the
 * issue is gone or already finished).
 */
import type { PluginContext } from "@cognia/plugin-sdk"
import type { IssueActor, IssueProject, IssueWire } from "@cognia/plugin-sdk/api/issues"

import type { DeliveryEngine } from "./records"

export type ReadinessCode =
  | "issue-missing"
  | "issue-finished"
  | "issue-in-triage"
  | "issue-undescribed"
  | "no-engine"
  | "project-paused"
  | "project-closed"
  | "no-repository"

export interface ReadinessFacts {
  issue: IssueWire | null
  /** The issue's project (its delivery container). */
  project: IssueProject | null
  /** The issue's Workspace has a folder to check out. */
  hasRepository: boolean
  /** A person already answered a clarification with text. */
  clarified: boolean
}

export interface ReadinessReport {
  ready: boolean
  engine?: DeliveryEngine
  /** A person resolves these by answering a clarification. */
  clarify: ReadinessCode[]
  /** The delivery waits these out. */
  wait: ReadinessCode[]
  /** These end the delivery. */
  fatal: ReadinessCode[]
}

/** The engine an assignee runs on: an agent runs an AgentTask, a team a Squad. */
export function engineFor(assignee: IssueActor | undefined): DeliveryEngine | undefined {
  if (!assignee?.id) return undefined
  if (assignee.kind === "agent") return "agent-task"
  if (assignee.kind === "team") return "agent-team"
  return undefined
}

export function evaluateReadiness(facts: ReadinessFacts): ReadinessReport {
  const report: ReadinessReport = { ready: false, clarify: [], wait: [], fatal: [] }
  const { issue, project } = facts
  if (!issue) {
    report.fatal.push("issue-missing")
    return report
  }
  if (issue.statusCategory === "completed" || issue.statusCategory === "canceled") {
    report.fatal.push("issue-finished")
    return report
  }
  if (issue.triage === "pending") report.clarify.push("issue-in-triage")
  if (!issue.description?.trim() && !facts.clarified) report.clarify.push("issue-undescribed")
  const engine = engineFor(issue.assignee)
  if (engine) report.engine = engine
  else report.clarify.push("no-engine")
  if (!facts.hasRepository) report.clarify.push("no-repository")
  if (project?.status === "paused") report.wait.push("project-paused")
  else if (project?.status === "completed" || project?.status === "canceled") {
    report.clarify.push("project-closed")
  }
  report.ready = report.clarify.length === 0 && report.wait.length === 0
  return report
}

/** Read what readiness needs from the host. */
export async function gatherReadiness(
  ctx: PluginContext,
  issueId: string,
  clarified: boolean
): Promise<ReadinessFacts> {
  const issue = await ctx.issues.get(issueId)
  if (!issue) return { issue: null, project: null, hasRepository: false, clarified }
  const [project, workspace] = await Promise.all([
    ctx.issues.getProject(issue.issueProjectId),
    ctx.project.getProject(issue.projectId),
  ])
  return {
    issue,
    project,
    hasRepository: Boolean(workspace && workspace.roots.length > 0),
    clarified,
  }
}
