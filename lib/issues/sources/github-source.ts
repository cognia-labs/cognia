/**
 * GitHub issue source — the first READ-ONLY federated adapter.
 *
 * Projects `githubIssueMirror` rows onto the same board as local issues. Every
 * capability except commenting is off: GitHub owns these rows, and the board
 * must grey the affordances out rather than accept a gesture it would fail to
 * honour. (Commenting is on because `plugins/github-delivery` already has a
 * write path for it — see slice ②'s write-back.)
 *
 * Reads from Dexie only. Refreshing the mirror is a separate concern owned by
 * the scheduler executor, so opening the board never blocks on the network and
 * an expired token degrades to stale-but-visible rather than empty.
 */

import type { GithubIssueMirrorRow, GithubIssueState } from "@/lib/db/github-issue-mirror-types"
import { listGithubIssues } from "@/lib/db/github-issue-mirror"
import { remoteAssigneeActor } from "@/lib/issues/sync/apply"
import { resolveWorkspaceGithubBindings } from "@/lib/issues/sync-runner"
import type { IssueStatus } from "@cognia/plugin-contract/types/issues/index"
import { statusCategoryOf } from "@cognia/plugin-contract/types/issues/index"
import type { IssueSourceAdapter, IssueSourceQuery, UnifiedIssueItem } from "@/types/issues/unified"
import { makeUnifiedIssueId, READ_ONLY_ISSUE_CAPABILITIES } from "@/types/issues/unified"
import { observeIssueList } from "./live"
import { getIssueSourceRegistry, type IssueSourceRegistry } from "./registry"

/**
 * GitHub has two states where the board has six, so the mapping is lossy by
 * nature. It goes through `statusCategoryOf` rather than inventing a parallel
 * category, which is exactly what the `statusCategory` anchor exists for:
 *
 *   open                       → todo        (unstarted)
 *   closed + completed/absent  → done        (completed)
 *   closed + not_planned       → canceled    (canceled)
 *
 * `not_planned` is the one distinction worth keeping — "we decided not to" is
 * not the same outcome as "we finished it", and collapsing them would inflate
 * every project's progress bar.
 */
export function githubStateToStatus(state: GithubIssueState, stateReason?: string): IssueStatus {
  if (state === "open") return "todo"
  return stateReason === "not_planned" ? "canceled" : "done"
}

/** Project a mirrored row into the board's normalized shape. */
export function toUnifiedGithubIssue(row: GithubIssueMirrorRow): UnifiedIssueItem {
  const status = githubStateToStatus(row.state, row.stateReason)
  const assigneeLogin = row.assigneeLogins[0]

  return {
    unifiedId: makeUnifiedIssueId("github", row.id),
    kind: "github",
    sourceId: row.id,
    // Deliberately NOT a local `KEY-n` identifier: two numbering schemes on one
    // board makes `MERC-7` and `#7` indistinguishable in conversation.
    identifier: `${row.repoFullName}#${row.number}`,
    title: row.title,
    ...(row.body ? { description: row.body } : {}),
    status,
    statusCategory: statusCategoryOf(status),
    // GitHub has no priority field; a fabricated one would sort wrongly.
    priority: "none",
    ...(assigneeLogin ? { assignee: remoteAssigneeActor("github", assigneeLogin) } : {}),
    ...(row.authorLogin ? { createdBy: remoteAssigneeActor("github", row.authorLogin) } : {}),
    // Label ids are namespaced so a GitHub label can never collide with a row
    // in the local `labels` catalogue.
    labelIds: row.labels.map((label) => `github:${label.name}`),
    ...(row.issueProjectId ? { issueProjectId: row.issueProjectId } : {}),
    // GitHub has no manual board order; recency is the only honest ordering.
    order: 0,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    origin: {
      tableName: "githubIssueMirror",
      deepLinkHref: row.htmlUrl,
      sourceLabel: "GitHub",
    },
    capabilities: { ...READ_ONLY_ISSUE_CAPABILITIES, canComment: true },
  }
}

async function listGithubMirrorIssues(query: IssueSourceQuery): Promise<UnifiedIssueItem[]> {
  // A cached row outlives its binding: unbinding a repository, switching it to
  // import mode or handing it to another project leaves the rows behind. Only
  // the pairs that are mirrored right now reach a board, which also keeps
  // another workspace's rows off it.
  const bindings = (await resolveWorkspaceGithubBindings(query.projectId)).filter(
    (binding) => !query.issueProjectId || binding.issueProjectId === query.issueProjectId
  )
  if (bindings.length === 0) return []
  const mirrored = new Set(
    bindings.map((binding) => mirrorKey(binding.issueProjectId, binding.repoFullName))
  )
  const rows = await listGithubIssues(
    query.issueProjectId ? { issueProjectId: query.issueProjectId } : {}
  )
  return rows
    .filter(
      (row) =>
        row.issueProjectId !== undefined &&
        mirrored.has(mirrorKey(row.issueProjectId, row.repoFullName))
    )
    .map(toUnifiedGithubIssue)
}

function mirrorKey(issueProjectId: string, repoFullName: string): string {
  return `${issueProjectId}:${repoFullName.toLowerCase()}`
}

export const githubIssueSource: IssueSourceAdapter = {
  kind: "github",
  label: "GitHub",
  list: listGithubMirrorIssues,
  // A refresh, a write-back's re-read and a container rebinding all write the
  // mirror or `issueProjects`, both of which this read touches.
  subscribe: (query, observer) => observeIssueList(() => listGithubMirrorIssues(query), observer),
}

export function registerGithubIssueSource(
  registry: IssueSourceRegistry = getIssueSourceRegistry()
) {
  registry.register(githubIssueSource)
}
