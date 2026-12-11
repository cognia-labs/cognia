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

import type { DeliveryEngine, DeliveryTargetRoot } from "./records"

export type ReadinessCode =
  | "issue-missing"
  | "issue-finished"
  | "issue-in-triage"
  | "issue-undescribed"
  | "no-engine"
  | "project-paused"
  | "project-closed"
  | "no-repository"
  | "target-root-missing"
  | "ambiguous-repository"

export type TargetRootResolution =
  | { status: "resolved"; root: DeliveryTargetRoot }
  | { status: "deferred-to-host"; repos: string[] }
  | { status: "missing"; reason: "no-repository" | "target-root-missing" }
  | { status: "ambiguous"; rootIds: string[] }

export interface ReadinessFacts {
  issue: IssueWire | null
  /** The issue's project (its delivery container). */
  project: IssueProject | null
  /** The issue's Workspace has a folder to check out. */
  hasRepository: boolean
  /** Resolved target root when the Workspace/Project binding was inspected. */
  targetRoot?: TargetRootResolution
  /** A person already answered a clarification with text. */
  clarified: boolean
}

export interface ReadinessReport {
  ready: boolean
  engine?: DeliveryEngine
  targetRoot?: DeliveryTargetRoot
  /** A person resolves these by answering a clarification. */
  clarify: ReadinessCode[]
  /** The delivery waits these out. */
  wait: ReadinessCode[]
  /** These end the delivery. */
  fatal: ReadinessCode[]
}

/**
 * Resolve which mounted Workspace root this delivery targets (P1-08, R3-C1):
 * - If the IssueProject binds explicit `workspace-root` resource(s): refuse if
 *   any bound root is missing; use the single bound root directly; if multiple
 *   are bound alongside `github-repo`, defer disambiguation to Host; otherwise
 *   flag as ambiguous.
 * - If the IssueProject binds `github-repo` without `workspace-root`, defer
 *   root selection to the Host (which matches local checkout git remotes)
 *   rather than guessing the Workspace's primary root A.
 * - Otherwise fall back to the Workspace's primary root (`explicit: false`).
 */
export function resolveDeliveryTargetRoot(
  project: IssueProject | null,
  workspace: {
    roots?: ReadonlyArray<{ id: string; path: string; label?: string; isPrimary?: boolean }>
  } | null
): TargetRootResolution {
  const mounted = (workspace?.roots ?? []).filter((root) => Boolean(root.path?.trim()))
  if (mounted.length === 0) return { status: "missing", reason: "no-repository" }

  const boundIds = [
    ...new Set(
      (project?.resources ?? []).flatMap((resource) =>
        resource.kind === "workspace-root" ? [resource.rootId] : []
      )
    ),
  ]
  const boundRepos = [
    ...new Set(
      (project?.resources ?? []).flatMap((resource) =>
        resource.kind === "github-repo" ? [resource.repoFullName.trim()] : []
      )
    ),
  ].filter(Boolean)

  if (boundIds.length > 0) {
    const missing = boundIds.filter((id) => !mounted.some((root) => root.id === id))
    if (missing.length > 0) return { status: "missing", reason: "target-root-missing" }
    const matched = boundIds
      .map((id) => mounted.find((root) => root.id === id))
      .filter((root): root is (typeof mounted)[number] => Boolean(root))
    if (matched.length > 1) {
      if (boundRepos.length > 0) {
        return { status: "deferred-to-host", repos: boundRepos }
      }
      return { status: "ambiguous", rootIds: matched.map((root) => root.id) }
    }
    const chosen = matched[0]!
    return {
      status: "resolved",
      root: {
        rootId: chosen.id,
        path: chosen.path.trim(),
        ...(chosen.label?.trim() ? { label: chosen.label.trim() } : {}),
        explicit: true,
      },
    }
  }

  if (boundRepos.length > 0) {
    return { status: "deferred-to-host", repos: boundRepos }
  }

  const primary = mounted.find((root) => root.isPrimary) ?? mounted[0]!
  return {
    status: "resolved",
    root: {
      rootId: primary.id,
      path: primary.path.trim(),
      ...(primary.label?.trim() ? { label: primary.label.trim() } : {}),
      explicit: false,
    },
  }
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
  if (facts.targetRoot) {
    if (facts.targetRoot.status === "resolved") {
      report.targetRoot = facts.targetRoot.root
    } else if (facts.targetRoot.status === "deferred-to-host") {
      // Host resolves github-repo bindings against mounted checkouts on acquireWorkspace.
    } else if (facts.targetRoot.status === "missing") {
      report.clarify.push(facts.targetRoot.reason)
    } else {
      report.clarify.push("ambiguous-repository")
    }
  } else if (!facts.hasRepository) {
    report.clarify.push("no-repository")
  }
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
  const targetRoot = resolveDeliveryTargetRoot(project, workspace)
  return {
    issue,
    project,
    hasRepository: targetRoot.status === "resolved" || targetRoot.status === "deferred-to-host",
    targetRoot,
    clarified,
  }
}
