"use client"

/**
 * ADR-0245 per-workspace grant client for paired devices (D2.2).
 *
 * Manages `files.read`, `files.write`, and `sessions.read` grants scoped to
 * specific Host workspaces, plus zero-grant restricted pairing invitations.
 * Shell / agent / browser access stays Host-level (never relabelled here)
 * unless a workspace enforces a container sandbox.
 *
 * Every command here administers the Host this app is or is paired to
 * (`callHostAdmin("self", …)`): on the desktop its own IPC, whichever remote
 * Host is selected, because the paired devices a grant names are this
 * machine's; off the desktop, the paired Host, which checks `host.admin`.
 */

import { hostWorkspaceRegistrations } from "@/lib/files/allowed-roots-sync"
import { isTauri, transport } from "@/lib/tauri"
import { callHostAdmin } from "@/lib/tauri/host-admin-target"
import { useProjectStore } from "@/stores/project/project-store"

export const WORKSPACE_CAPABILITIES = ["files.read", "files.write", "sessions.read"] as const
export type WorkspaceCapability = (typeof WORKSPACE_CAPABILITIES)[number]

/**
 * Grantable and stored, but dormant: the Host honours no command for it yet,
 * because a session read names no workspace it could check
 * (`WorkspaceCapability::for_command` in `cognia-companion-security`). The
 * grant UI shows it as not yet in effect and offers no new grant of it.
 */
export const DORMANT_WORKSPACE_CAPABILITIES: ReadonlySet<WorkspaceCapability> = new Set([
  "sessions.read",
])

/** A Host workspace a grant can name. */
export interface GrantableWorkspace {
  workspaceId: string
  displayName: string
}

/**
 * The workspaces a grant can name, by the id the Host resolves (ADR-0245 §3):
 * on the desktop Host, its own project roots, as it registers them; from a
 * paired owner device, the Host's list (`git_workspace_list`).
 */
export async function listGrantableWorkspaces(): Promise<GrantableWorkspace[]> {
  const workspaces = isTauri()
    ? hostWorkspaceRegistrations(useProjectStore.getState().projects)
    : await transport.call<GrantableWorkspace[]>("git_workspace_list", {})
  return workspaces.map(({ workspaceId, displayName }) => ({ workspaceId, displayName }))
}

export interface WorkspaceGrantRecord {
  id: string
  deviceId: string
  workspaceId: string
  capability: WorkspaceCapability
  createdAt: number
  revokedAt?: number | null
}

export interface RestrictedInvitationIssue {
  invitation: string
  expiresAtMs: number
  baseUrl: string
  fingerprint: string
  appVersion: string
  hostId: string
  tenantId: string
  invitationKind?: "owner" | "restricted"
  relay?: unknown
  relayUnavailable?: string | null
}

export async function createRestrictedInvitation(): Promise<RestrictedInvitationIssue> {
  return callHostAdmin<RestrictedInvitationIssue>(
    "self",
    "companion_create_restricted_invitation",
    {}
  )
}

export async function listWorkspaceGrants(deviceId?: string): Promise<WorkspaceGrantRecord[]> {
  return callHostAdmin<WorkspaceGrantRecord[]>(
    "self",
    "companion_workspace_grants_list",
    deviceId ? { deviceId } : {}
  )
}

export async function grantWorkspaceCapability(input: {
  deviceId: string
  workspaceId: string
  capability: WorkspaceCapability
}): Promise<WorkspaceGrantRecord> {
  return callHostAdmin<WorkspaceGrantRecord>("self", "companion_workspace_grant_set", input)
}

export async function revokeWorkspaceCapability(input: {
  deviceId: string
  workspaceId: string
  capability: WorkspaceCapability
}): Promise<boolean> {
  const result = await callHostAdmin<{ revoked: boolean }>(
    "self",
    "companion_workspace_grant_revoke",
    input
  )
  return result.revoked === true
}

/** Group flat grant rows by `workspaceId` -> set of granted capabilities. */
export function groupWorkspaceGrants(
  grants: readonly WorkspaceGrantRecord[]
): Map<string, Set<WorkspaceCapability>> {
  const grouped = new Map<string, Set<WorkspaceCapability>>()
  for (const grant of grants) {
    if (grant.revokedAt != null) continue
    let set = grouped.get(grant.workspaceId)
    if (!set) {
      set = new Set()
      grouped.set(grant.workspaceId, set)
    }
    set.add(grant.capability)
  }
  return grouped
}
