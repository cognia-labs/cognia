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
import { issueHostAdminLease } from "@/lib/tauri/admin-lease"
import {
  callHostAdmin,
  hostAdminTransport,
  type HostAdminTarget,
} from "@/lib/tauri/host-admin-target"
import { withInteractiveApproval } from "@/lib/tauri/interactive-approval"
import { isRemoteHostActive } from "@/lib/tauri/transport-routing"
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
export async function listGrantableWorkspaces(
  target: HostAdminTarget = "self"
): Promise<GrantableWorkspace[]> {
  const workspaces = isTauri()
    ? target === "execution" && isRemoteHostActive()
      ? await callHostAdmin<GrantableWorkspace[]>("execution", "git_workspace_list", {})
      : hostWorkspaceRegistrations(useProjectStore.getState().projects)
    : await transport.call<GrantableWorkspace[]>("git_workspace_list", {})
  return workspaces.map(({ workspaceId, displayName }) => ({ workspaceId, displayName }))
}

export interface WorkspaceGrantRecord {
  id: string
  deviceId: string
  workspaceId: string
  capability: WorkspaceCapability
  /** Unix seconds; a renewal moves it, so `expiresAt - createdAt` is the term. */
  createdAt: number
  revokedAt?: number | null
  /** Unix seconds after which a temporary grant lapses; absent when standing. */
  expiresAt?: number | null
  /**
   * Whether the grant is in effect on the folder its workspace names now
   * (ADR-0245 §2): made on it, made on another folder under the same id,
   * the workspace gone from the Host, or a temporary grant past its expiry.
   * Absent from a Host that predates the field, which reads as in effect.
   */
  resourceState?: "current" | "stale" | "missing" | "expired"
}

/** How long a grant made from the console lasts; `never` is standing. */
export const WORKSPACE_GRANT_DURATIONS = ["never", "1h", "1d", "7d", "30d"] as const
export type WorkspaceGrantDuration = (typeof WORKSPACE_GRANT_DURATIONS)[number]

const DURATION_SECONDS: Record<Exclude<WorkspaceGrantDuration, "never">, number> = {
  "1h": 60 * 60,
  "1d": 24 * 60 * 60,
  "7d": 7 * 24 * 60 * 60,
  "30d": 30 * 24 * 60 * 60,
}

/** The expiry (unix seconds) a grant made at `nowMs` for `duration` gets. */
export function expiresAtFor(
  duration: WorkspaceGrantDuration,
  nowMs: number = Date.now()
): number | undefined {
  if (duration === "never") return undefined
  return Math.floor(nowMs / 1000) + DURATION_SECONDS[duration]
}

/**
 * The expiry a renewal gives: the grant's own term again, counted from now.
 * `undefined` for a standing grant, which has nothing to renew.
 */
export function renewedExpiresAt(
  grant: Pick<WorkspaceGrantRecord, "createdAt" | "expiresAt">,
  nowMs: number = Date.now()
): number | undefined {
  if (grant.expiresAt == null) return undefined
  const term = Math.max(60, grant.expiresAt - grant.createdAt)
  return Math.floor(nowMs / 1000) + term
}

/** Whether a temporary grant has lapsed at `nowMs`. */
export function isWorkspaceGrantExpired(
  grant: Pick<WorkspaceGrantRecord, "expiresAt" | "resourceState">,
  nowMs: number = Date.now()
): boolean {
  if (grant.resourceState === "expired") return true
  return grant.expiresAt != null && grant.expiresAt * 1000 <= nowMs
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

export async function createRestrictedInvitation(
  target: HostAdminTarget = "self"
): Promise<RestrictedInvitationIssue> {
  return callHostAdmin<RestrictedInvitationIssue>(
    target,
    "companion_create_restricted_invitation",
    {}
  )
}

export async function listWorkspaceGrants(
  deviceId?: string,
  target: HostAdminTarget = "self"
): Promise<WorkspaceGrantRecord[]> {
  return callHostAdmin<WorkspaceGrantRecord[]>(
    target,
    "companion_workspace_grants_list",
    deviceId ? { deviceId } : {}
  )
}

export async function grantWorkspaceCapability(
  input: {
    deviceId: string
    workspaceId: string
    capability: WorkspaceCapability
    /** Unix seconds; omit for a standing grant. Granting again renews it. */
    expiresAt?: number
  },
  target: HostAdminTarget = "self"
): Promise<WorkspaceGrantRecord> {
  return callHostAdmin<WorkspaceGrantRecord>(target, "companion_workspace_grant_set", input)
}

export async function revokeWorkspaceCapability(
  input: {
    deviceId: string
    workspaceId: string
    capability: WorkspaceCapability
  },
  target: HostAdminTarget = "self"
): Promise<boolean> {
  const result = await callHostAdmin<{ revoked: boolean }>(
    target,
    "companion_workspace_grant_revoke",
    input
  )
  return result.revoked === true
}

/** What the Host reports after the class change of a restricted device. */
export interface DeviceClassChange {
  deviceId: string
  previousRole: string
  role: "owner"
  restricted: false
  capabilities: string[]
  workspaceGrantsEnded: number
}

/**
 * Make a restricted device a Host-level device (ADR-0245 §1): the one
 * operation that changes its class. It takes the Owner class and grant set,
 * as an Owner invitation would have given it, and its workspace grants end.
 * The caller holds the biometric guard. From a paired device the Host asks
 * for an admin lease minted for this click (`approval: interactive`); the
 * desktop's own IPC needs none.
 */
export async function promoteRestrictedDevice(
  deviceId: string,
  target: HostAdminTarget = "self"
): Promise<DeviceClassChange> {
  const command = "companion_device_promote"
  // Capture the target transport once so lease minting and the command itself
  // always address the exact same Host even if the user switches Hosts mid-flow.
  const host = hostAdminTransport(target)
  const remote = isTauri() ? target === "execution" && isRemoteHostActive() : undefined
  const args = await withInteractiveApproval(
    command,
    { deviceId },
    {
      ...(remote !== undefined ? { isRemote: () => remote } : {}),
      issue: (operations) => issueHostAdminLease(operations, undefined, host),
    }
  )
  return host.call<DeviceClassChange>(command, args)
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
