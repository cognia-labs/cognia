/**
 * Which workspaces surface in the workspace picker's Pinned / Recent groups
 * (`components/workspace/workspace-picker-list.tsx`).
 */

import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"

/** How many most-recently-used workspaces a shortcut list carries. */
export const RECENT_WORKSPACE_COUNT = 3

type QuickAccessRow = Pick<Project, "id" | "name"> &
  Partial<Pick<Project, "pinned" | "lastAccessedAt" | "isArchived">>

/**
 * When the workspace was last opened, in ms. `lastAccessedAt` is a `Date` in
 * the store but can arrive as an ISO string from a persisted row; a missing or
 * unreadable value sorts as never used rather than poisoning the comparator
 * with `NaN`.
 */
function lastUsedAt(row: QuickAccessRow): number {
  const at = new Date(row.lastAccessedAt ?? 0).getTime()
  return Number.isFinite(at) ? at : 0
}

/** Pinned workspaces, by name. */
export function pinnedWorkspaces<T extends QuickAccessRow>(rows: readonly T[]): T[] {
  return rows.filter((row) => row.pinned).sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * The `count` most recently used workspaces, newest first. The sort is stable,
 * so workspaces never opened keep the order they came in.
 */
export function recentWorkspaces<T extends QuickAccessRow>(
  rows: readonly T[],
  {
    count = RECENT_WORKSPACE_COUNT,
    exclude,
  }: { count?: number; exclude?: (row: T) => boolean } = {}
): T[] {
  return rows
    .filter((row) => !exclude?.(row))
    .sort((a, b) => lastUsedAt(b) - lastUsedAt(a))
    .slice(0, count)
}
