/**
 * Shared workspaces this person can open without a folder on this device.
 *
 * Somebody invited into a workspace they did not create holds a seat on the
 * collaboration plane but no local `projects` row for it, so the ordinary
 * workspace switcher, which lists local rows only, never showed it. These are
 * the rows of the org-keyed directory mirror (`collabOrgWorkspaces`) that no
 * local workspace stands for; the switcher lists them under "Shared with you"
 * and each opens the read-only shared view at {@link sharedWorkspaceHref}.
 *
 * A same-id local row wins: the workspace is already on this device, and its
 * own page (`/workspace`) is where it lives.
 */

import type { CollabWorkspaceMirrorRow } from "@/lib/db/collab-workspace-mirror-types"

/**
 * Where a shared workspace stands on the server. `active` is the only state a
 * server without workspace lifecycle reports; `archived` keeps it readable and
 * `retired` marks it on its way out.
 */
export const SHARED_WORKSPACE_STATES = ["active", "archived", "retired"] as const
export type SharedWorkspaceState = (typeof SHARED_WORKSPACE_STATES)[number]

/** The mirror row, with the lifecycle state a server that has one reports. */
export type SharedWorkspaceRow = Pick<
  CollabWorkspaceMirrorRow,
  "id" | "orgId" | "name" | "updatedAt" | "fetchedAt"
> & { state?: string | null }

export interface SharedWorkspaceEntry {
  orgId: string
  id: string
  name: string
  state: SharedWorkspaceState
  updatedAt: number
  fetchedAt: number
}

/**
 * The row's lifecycle state. A row without one, or with a state this client
 * does not know, reads as `active`: an unknown word is not a reason to hide a
 * workspace the server still lists.
 */
export function sharedWorkspaceStateOf(
  row: Pick<SharedWorkspaceRow, "id" | "state">
): SharedWorkspaceState {
  const state = row.state
  return (SHARED_WORKSPACE_STATES as readonly string[]).includes(state ?? "")
    ? (state as SharedWorkspaceState)
    : "active"
}

/**
 * The directory rows no local workspace stands for, active ones first, each
 * group by name. `localIds` is every local workspace id, archived ones
 * included: an archived local copy is still this device's own row.
 */
export function sharedWorkspacesWithoutLocal(
  rows: readonly SharedWorkspaceRow[],
  localIds: ReadonlySet<string>
): SharedWorkspaceEntry[] {
  const order = (state: SharedWorkspaceState) => SHARED_WORKSPACE_STATES.indexOf(state)
  return rows
    .filter((row) => !localIds.has(row.id))
    .map((row) => ({
      orgId: row.orgId,
      id: row.id,
      name: row.name,
      state: sharedWorkspaceStateOf(row),
      updatedAt: row.updatedAt,
      fetchedAt: row.fetchedAt,
    }))
    .sort(
      (left, right) =>
        order(left.state) - order(right.state) ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id)
    )
}

/** `/workspace/shared`: query parameters, never a `[id]` segment (static export). */
export const SHARED_WORKSPACE_PATH = "/workspace/shared"

/** The read-only shared view of one workspace in one org. */
export function sharedWorkspaceHref(orgId: string, workspaceId: string): string {
  const params = new URLSearchParams({ org: orgId, id: workspaceId })
  return `${SHARED_WORKSPACE_PATH}?${params.toString()}`
}

/** A shared workspace opened for somebody who decides about access there, at what they decide. */
export function reviewAccessHref(
  orgId: string,
  workspaceId: string,
  section: "workspace-access-requests" | "access-reviews" | "run-grants"
): string {
  return `${sharedWorkspaceHref(orgId, workspaceId)}&review=access#${section}`
}

/** The requests for access this person made in one org. */
export function ownAccessRequestsHref(orgId: string): string {
  return `${SHARED_WORKSPACE_PATH}?${new URLSearchParams({ org: orgId, requests: "mine" })}`
}
