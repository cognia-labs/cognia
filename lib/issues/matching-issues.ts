/**
 * Whether a workspace has an open issue in a view, for a scheduled task's
 * `matching-issues` condition (ADR-0288 §16).
 *
 * The same rows, scope and filter as the board, read once from this device's
 * database. A closed issue stays in its view for good, so only open ones
 * count: the question is whether there is work, not whether there ever was.
 */

import { readCollabSelf } from "@/lib/issues/collab-actor"
import { applyIssueFilter, EMPTY_ISSUE_FILTER } from "@/lib/issues/board-model"
import { readGithubSelfLogins } from "@/lib/issues/github-self"
import { loadIssueViewerContext } from "@/lib/issues/run/running"
import { agentTaskIssueSource } from "@/lib/issues/sources/agent-task-source"
import { agentTeamIssueSource } from "@/lib/issues/sources/agent-team-source"
import { collabIssueSource } from "@/lib/issues/sources/collab-source"
import { githubIssueSource } from "@/lib/issues/sources/github-source"
import { localIssueSource } from "@/lib/issues/sources/local-source"
import { applyViewScope, findIssueView, type IssueViewerContext } from "@/lib/issues/views"
import { ISSUE_SOURCE_KINDS, type IssueSourceAdapter } from "@/types/issues/unified"
import type { TaskRunCondition } from "@/types/scheduler"

/**
 * Named here rather than read from the registry: the tracker registers them
 * while the app starts, and a missed run may be asking before it has.
 */
const SOURCES: readonly IssueSourceAdapter[] = [
  localIssueSource,
  githubIssueSource,
  agentTaskIssueSource,
  agentTeamIssueSource,
  collabIssueSource,
]

const CLOSED = new Set(["completed", "canceled"])

/** Who is looking, in every source: the account, the agents, and the linked logins. */
async function viewerHere(): Promise<IssueViewerContext> {
  const [viewer, collab, githubLogins] = await Promise.all([
    loadIssueViewerContext(),
    readCollabSelf(),
    readGithubSelfLogins(),
  ])
  return { ...viewer, ...(collab ? { collabUserId: collab.userId } : {}), githubLogins }
}

export async function hasOpenIssueInView(
  projectId: string,
  {
    viewId,
    filter,
  }: Pick<Extract<TaskRunCondition, { kind: "matching-issues" }>, "viewId" | "filter">,
  {
    sources = SOURCES,
    viewer = viewerHere,
  }: { sources?: readonly IssueSourceAdapter[]; viewer?: () => Promise<IssueViewerContext> } = {}
): Promise<boolean> {
  const view = findIssueView(viewId)
  if (!view) throw new Error(`there is no view "${viewId}"`)
  const wanted = {
    ...EMPTY_ISSUE_FILTER,
    ...filter,
    sources: ISSUE_SOURCE_KINDS.filter((kind) => filter?.sources?.includes(kind)),
  }
  if (filter?.sources?.length && wanted.sources.length === 0) return false
  const me = view.scope === "all" ? { selfKey: "", agentKeys: [] } : await viewer()
  let failure: unknown
  for (const source of sources) {
    if (wanted.sources.length > 0 && !wanted.sources.includes(source.kind)) continue
    try {
      const rows = (await source.list({ projectId })).filter(
        (issue) => !CLOSED.has(issue.statusCategory)
      )
      if (applyIssueFilter(applyViewScope(rows, view.scope, me), wanted).length > 0) return true
    } catch (error) {
      failure ??= error
    }
  }
  // A source that could not be read may hold the issue nobody else had.
  if (failure !== undefined) throw failure
  return false
}
