/**
 * Workspaces (ADR-0129): switch the active project. Reads the project store's
 * list from the context; archived workspaces are hidden unless `is:archived`.
 * Workspaces shared with this person that have no folder on this device are
 * listed beside them and open their read-only view instead.
 */

import { FolderIcon, UsersRoundIcon } from "lucide-react"

import { sharedWorkspaceHref } from "@/lib/collab/shared-workspaces"
import { primaryRootOf } from "@/lib/workspace/roots"
import { matchTitles } from "./helpers"
import type {
  GlobalSearchContext,
  GlobalSearchItem,
  GlobalSearchProvider,
  SharedWorkspaceResult,
} from "../types"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

export const WORKSPACES_PROVIDER_ID = "builtin.workspaces"

/** The row id of a workspace, which its recent is stored under. */
export function workspaceItemId(projectId: string): string {
  return `workspace:${projectId}`
}

function toItem(
  project: Project,
  activeProjectId: string | null,
  score: number,
  positions: readonly number[] = []
): GlobalSearchItem {
  const root = primaryRootOf(project)?.path
  return {
    id: workspaceItemId(project.id),
    kind: "workspace",
    title: project.name,
    titlePositions: positions,
    subtitle: root,
    icon: { lucide: FolderIcon },
    keywords: [project.id, ...(project.tags ?? [])],
    score,
    timestamp: toEpoch(project.lastAccessedAt ?? project.updatedAt),
    extra: { current: activeProjectId === project.id, archived: Boolean(project.isArchived) },
    action: { type: "switch-workspace", projectId: project.id },
  }
}

function toEpoch(value: Date | number | string | undefined): number | undefined {
  if (value === undefined || value === null) return undefined
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(ms) ? ms : undefined
}

/** The row id of a shared workspace: an id alone can name two workspaces in two orgs. */
export function sharedWorkspaceItemId(orgId: string, workspaceId: string): string {
  return `workspace-shared:${orgId}:${workspaceId}`
}

/** Org, role and state: what tells a shared workspace from a local one of the same name. */
function sharedSubtitle(shared: SharedWorkspaceResult, t: GlobalSearchContext["t"]): string {
  return [
    t("globalSearch.workspaces.shared"),
    shared.orgName,
    shared.role ? t(`workspace.members.role.${shared.role}`) : undefined,
    shared.state === "retired" ? t("workspace.shared.state.retired") : undefined,
  ]
    .filter(Boolean)
    .join(" · ")
}

/**
 * A shared workspace has no folder here, so it opens its read-only view and
 * leaves the active workspace, where the next run would happen, alone.
 */
function toSharedItem(
  shared: SharedWorkspaceResult,
  t: GlobalSearchContext["t"],
  score: number,
  positions: readonly number[] = []
): GlobalSearchItem {
  return {
    id: sharedWorkspaceItemId(shared.orgId, shared.id),
    kind: "workspace",
    title: shared.name,
    titlePositions: positions,
    subtitle: sharedSubtitle(shared, t),
    icon: { lucide: UsersRoundIcon },
    keywords: [shared.id],
    score,
    extra: { archived: shared.state === "archived" },
    action: { type: "navigate", href: sharedWorkspaceHref(shared.orgId, shared.id) },
  }
}

type WorkspaceRow = { local: Project } | { shared: SharedWorkspaceResult }

export const workspacesProvider: GlobalSearchProvider = {
  id: WORKSPACES_PROVIDER_ID,
  kind: "workspace",
  search({ query, ctx, limit }) {
    const rows: WorkspaceRow[] = [
      ...ctx.workspaces
        .filter((p) => query.filters.archived || !p.isArchived)
        .map((local) => ({ local })),
      ...(ctx.sharedWorkspaces ?? [])
        .filter((row) => query.filters.archived || row.state !== "archived")
        .map((shared) => ({ shared })),
    ]
    const { hits, total, truncated } = matchTitles(rows, query.needle, {
      getTitle: (row) => ("local" in row ? row.local.name : row.shared.name),
      getSecondary: (row) =>
        "local" in row
          ? (primaryRootOf(row.local)?.path ?? row.local.description)
          : row.shared.orgName,
      getKeywords: (row) =>
        "local" in row ? [row.local.id, ...(row.local.tags ?? [])] : [row.shared.id],
      // The server's `updatedAt` is about the workspace, not about this person
      // opening it, so a shared row takes no recency.
      getTimestamp: (row) =>
        "local" in row ? toEpoch(row.local.lastAccessedAt ?? row.local.updatedAt) : undefined,
      now: ctx.now,
      limit,
    })
    return {
      items: hits.map(({ row, match }) =>
        "local" in row
          ? toItem(row.local, ctx.activeProjectId, match.score, match.positions)
          : toSharedItem(row.shared, ctx.t, match.score, match.positions)
      ),
      total,
      truncated,
    }
  },
  suggest({ ctx, limit }) {
    return ctx.workspaces
      .filter((p) => !p.isArchived)
      .slice()
      .sort((a, b) => (toEpoch(b.lastAccessedAt) ?? 0) - (toEpoch(a.lastAccessedAt) ?? 0))
      .slice(0, limit)
      .map((p, index) => toItem(p, ctx.activeProjectId, 1 - index / (limit + 1)))
  },
}
