"use client"

/**
 * Membership administration against the collaboration plane. ADR-0149 section 4.
 *
 * # Why a module and not calls from the component
 *
 * The server has offered invitation, role and offboarding routes since the
 * membership control plane landed, and `CollabClient` now exposes them. What
 * was missing is the discipline around a write: every one of these mutates
 * rows the local projection MIRRORS, and the one writer allowed to touch that
 * projection is `lib/collab/sync.ts`, pulling from the server. So each
 * operation here does exactly two things. It asks the server, and it asks for
 * a refresh. Nothing here writes a membership row locally, and
 * `lib/db/workspace-membership-producers.test.ts` keeps it that way.
 *
 * # Authorization
 *
 * Decided by the server on every request. The `access` a caller resolved from
 * the projection is an affordance for what to SHOW. A refused write comes back
 * as a `CollabError` with the server's status and is surfaced, not retried.
 */

import { refreshCollabPlaneQuietly, type RefreshCollabPlaneResult } from "./refresh"
import { requestFreshCollabRefresh } from "./refresh-scheduler"
import { CollabError, MAX_ASSIGN_MEMBERS } from "./client"
import type {
  CollabClient,
  CollabWorkspace,
  CollabWorkspaceState,
  CollabInvitation,
  CollabInvitationQuery,
  CreateCollabInvitationInput,
  IssuedCollabInvitation,
} from "./client"
import type { CurrentCollabContext } from "./runtime-client"

import type { OrgRole, WorkspaceRole } from "@/types/identity"

export interface MembershipAdminDeps {
  /** Injectable so a test observes the refresh without a network. */
  refresh?: (localAccountId: string) => Promise<RefreshCollabPlaneResult | null>
}

function refreshAfter(
  context: CurrentCollabContext,
  deps: MembershipAdminDeps,
  rosterWorkspaceIds?: string[]
): Promise<RefreshCollabPlaneResult | null> {
  const refresh =
    deps.refresh ??
    ((localAccountId: string) =>
      refreshCollabPlaneQuietly({
        localAccountId,
        legs: ["workspaces"],
        ...(rosterWorkspaceIds ? { rosterWorkspaceIds } : {}),
      }))
  return requestFreshCollabRefresh(
    context.localAccountId,
    refresh,
    // Writes to the same workspaces can share the read that follows them.
    JSON.stringify(["workspaces", rosterWorkspaceIds ? [...rosterWorkspaceIds].sort() : null])
  )
}

export interface InviteToWorkspaceInput {
  workspaceId: string
  role: WorkspaceRole
  reason: string
  expiresInDays?: number
  /** Only this recipient's verified email redeems it. */
  recipientEmail?: string
  /** The seat ends this many days after issue; longer than the link. */
  seatExpiresInDays?: number
}

export interface InviteToOrgInput {
  role: OrgRole
  reason: string
  expiresInDays?: number
  /** Only this recipient's verified email redeems it. */
  recipientEmail?: string
}

/**
 * Mint a one-time invitation. The token in the result is shown ONCE and never
 * stored locally: the server keeps only its hash, and so does this app.
 */
export async function inviteToWorkspace(
  context: CurrentCollabContext,
  input: InviteToWorkspaceInput
): Promise<IssuedCollabInvitation> {
  const body: CreateCollabInvitationInput = {
    workspaceId: input.workspaceId,
    workspaceRole: input.role,
    reason: input.reason,
    ...(input.expiresInDays !== undefined ? { expiresInDays: input.expiresInDays } : {}),
    ...(input.recipientEmail ? { recipientEmail: input.recipientEmail } : {}),
    ...(input.seatExpiresInDays !== undefined
      ? { seatExpiresInDays: input.seatExpiresInDays }
      : {}),
  }
  return context.client.createInvitation(context.orgId, body)
}

export async function inviteToOrg(
  context: CurrentCollabContext,
  input: InviteToOrgInput
): Promise<IssuedCollabInvitation> {
  const body: CreateCollabInvitationInput = {
    orgRole: input.role,
    reason: input.reason,
    ...(input.expiresInDays !== undefined ? { expiresInDays: input.expiresInDays } : {}),
    ...(input.recipientEmail ? { recipientEmail: input.recipientEmail } : {}),
  }
  return context.client.createInvitation(context.orgId, body)
}

/**
 * One page of the invitations this person may see, filtered by the server.
 * Read straight from the server: nothing mirrors them.
 */
export async function listInvitations(
  context: CurrentCollabContext,
  query: CollabInvitationQuery = {}
): Promise<CollabInvitation[]> {
  return context.client.listInvitations(context.orgId, query)
}

export async function revokeInvitation(
  context: CurrentCollabContext,
  invitationId: string,
  reason?: string
): Promise<CollabInvitation> {
  return context.client.revokeInvitation(context.orgId, invitationId, reason)
}

export interface ChangeWorkspaceRoleInput {
  workspaceId: string
  userId: string
  role: WorkspaceRole
  reason: string
}

/**
 * Change the role of a seat somebody holds, then re-pull the roster. The
 * server refuses with `seat_changed` when the seat was removed or ran out
 * since this roster was read; the list that offered the change is re-pulled
 * then too, so it stops showing a seat that is gone.
 */
export async function changeWorkspaceRole(
  context: CurrentCollabContext,
  input: ChangeWorkspaceRoleInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  try {
    await context.client.changeWorkspaceMemberRole(context.orgId, input.workspaceId, input.userId, {
      role: input.role,
      reason: input.reason,
    })
  } catch (cause) {
    if (cause instanceof CollabError && cause.reason === "seat_changed") {
      await refreshAfter(context, deps, [input.workspaceId]).catch(() => null)
    }
    throw cause
  }
  await refreshAfter(context, deps, [input.workspaceId])
}

export interface AssignWorkspaceSeatsInput {
  userIds: string[]
  workspaceIds: string[]
  role: WorkspaceRole
  /** Absent for seats that last. */
  expiresAt?: number
  reason: string
}

export type SeatAssignmentResult = { userId: string; workspaceId: string } & (
  | { status: "existing" | "assigned"; role: WorkspaceRole; expiresAt?: number }
  | { status: "failed"; cause: unknown }
)

/** The status the server gives the same refusal when it is asked about one person. */
const ASSIGNMENT_REFUSAL_STATUS: Record<string, number> = {
  forbidden: 403,
  not_found: 404,
  storage_unavailable: 503,
}

/**
 * Seat several people in several workspaces, one request per workspace. The
 * server decides who already holds a seat and answers with it, so nothing here
 * compares against the roster the choice was made from; a workspace that
 * refuses outright fails for each person named in it.
 */
export async function assignWorkspaceSeats(
  context: CurrentCollabContext,
  input: AssignWorkspaceSeatsInput,
  deps: MembershipAdminDeps = {}
): Promise<SeatAssignmentResult[]> {
  const results: SeatAssignmentResult[] = []
  const changed = new Set<string>()
  for (const workspaceId of input.workspaceIds) {
    for (let start = 0; start < input.userIds.length; start += MAX_ASSIGN_MEMBERS) {
      const userIds = input.userIds.slice(start, start + MAX_ASSIGN_MEMBERS)
      try {
        const answers = await context.client.assignWorkspaceMembers(context.orgId, workspaceId, {
          userIds,
          role: input.role,
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          reason: input.reason,
        })
        for (const answer of answers) {
          if (answer.status === "assigned") changed.add(workspaceId)
          results.push(
            answer.status === "failed"
              ? {
                  userId: answer.userId,
                  workspaceId,
                  status: "failed",
                  cause: new CollabError(
                    ASSIGNMENT_REFUSAL_STATUS[answer.reason] ?? 409,
                    answer.reason,
                    answer.reason
                  ),
                }
              : { ...answer, workspaceId }
          )
        }
      } catch (cause) {
        for (const userId of userIds) results.push({ userId, workspaceId, status: "failed", cause })
      }
    }
  }
  if (changed.size) await refreshAfter(context, deps, [...changed])
  return results
}

export interface RemoveFromWorkspaceInput {
  workspaceId: string
  userId: string
  reason?: string
}

export async function removeFromWorkspace(
  context: CurrentCollabContext,
  input: RemoveFromWorkspaceInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  await context.client.removeWorkspaceMember(
    context.orgId,
    input.workspaceId,
    input.userId,
    input.reason
  )
  await refreshAfter(context, deps, [input.workspaceId])
}

export interface RenewWorkspaceSeatInput {
  workspaceId: string
  userId: string
  /** The seat's new end, or `null` for a seat that lasts. */
  expiresAt: number | null
  /** The end shown to the person deciding; `null` for a seat that lasted. */
  expectedExpiresAt: number | null
  reason: string
}

/**
 * Give a seat an end, renew it, or make it last, then re-pull. Refused with
 * `seat_expiry_changed` when somebody else changed the end since it was shown;
 * the roster is re-pulled then too, so the choice can be made again against
 * the end the seat really has.
 */
export async function renewWorkspaceSeat(
  context: CurrentCollabContext,
  input: RenewWorkspaceSeatInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  try {
    await context.client.setWorkspaceSeatExpiry(context.orgId, input.workspaceId, input.userId, {
      expiresAt: input.expiresAt,
      expectedExpiresAt: input.expectedExpiresAt,
      reason: input.reason,
    })
  } catch (cause) {
    if (cause instanceof CollabError && cause.reason === "seat_expiry_changed") {
      await refreshAfter(context, deps, [input.workspaceId]).catch(() => null)
    }
    throw cause
  }
  await refreshAfter(context, deps, [input.workspaceId])
}

export interface ChangeOrgRoleInput {
  /** Refresh the open workspace immediately when the edit started there. */
  workspaceId?: string
  userId: string
  role: OrgRole
  reason: string
}

export async function changeOrgRole(
  context: CurrentCollabContext,
  input: ChangeOrgRoleInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  await context.client.setOrgMemberRole(context.orgId, input.userId, {
    role: input.role,
    reason: input.reason,
  })
  // People re-reads its own server page as soon as the role commits.
  // A workspace panel needs its changed seat before reporting completion.
  if (input.workspaceId) await refreshAfter(context, deps, [input.workspaceId])
  else void refreshAfter(context, deps)
}

export interface TransferOrgOwnershipInput {
  toUserId: string
  previousOwnerRole: Exclude<OrgRole, "owner">
  reason: string
}

/**
 * Make another member the owner and step the caller down, atomically. The
 * server refuses unless the caller is an owner and the target is a member.
 */
export async function transferOrgOwnership(
  context: CurrentCollabContext,
  input: TransferOrgOwnershipInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  await context.client.transferOrgOwnership(context.orgId, {
    toUserId: input.toUserId,
    previousOwnerRole: input.previousOwnerRole,
    reason: input.reason,
  })
  await refreshAfter(context, deps)
}

export interface SetOrgMemberPausedInput {
  userId: string
  paused: boolean
  reason: string
}

export async function setOrgMemberPaused(
  context: CurrentCollabContext,
  { userId, paused, reason }: SetOrgMemberPausedInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  await context.client.setOrgMemberPaused(context.orgId, userId, { paused, reason })
  await refreshAfter(context, deps)
}

export interface OffboardFromOrgInput {
  userId: string
  reason?: string
}

/**
 * Remove every standing the person holds in the org: org membership, every
 * workspace seat, and any invitation they minted. One server transaction.
 */
export async function offboardFromOrg(
  context: CurrentCollabContext,
  input: OffboardFromOrgInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  await context.client.offboardOrgMember(context.orgId, input.userId, input.reason)
  await refreshAfter(context, deps)
}

export interface LeaveWorkspaceInput {
  workspaceId: string
  /** Required by the server when the caller holds the last maintainer seat. */
  successorUserId?: string
  reason?: string
}

/**
 * Give up one's own seat, then re-pull: the roster, the switcher and the
 * caller's access all come from the mirror the refresh rewrites. Coming back
 * takes a fresh invitation.
 */
export async function leaveWorkspace(
  context: CurrentCollabContext,
  input: LeaveWorkspaceInput,
  deps: MembershipAdminDeps = {}
): Promise<void> {
  await context.client.leaveWorkspace(context.orgId, input.workspaceId, {
    ...(input.successorUserId ? { successorUserId: input.successorUserId } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  })
  await refreshAfter(context, deps)
}

export interface CreateSharedWorkspaceInput {
  /**
   * Chosen once by the surface for one intent, and sent again when the person
   * retries it: an attempt whose answer was lost is then found, not repeated.
   */
  id: string
  name: string
  reason?: string
}

/** Create a shared workspace. The org's owners and admins only. */
export async function createSharedWorkspace(
  context: CurrentCollabContext,
  input: CreateSharedWorkspaceInput,
  deps: MembershipAdminDeps = {}
): Promise<CollabWorkspace> {
  const { id, name, reason } = input
  let workspace: CollabWorkspace
  try {
    workspace = await context.client.createSharedWorkspace(context.orgId, {
      id,
      name,
      ...(reason ? { reason } : {}),
    })
  } catch (error) {
    if (!(error instanceof CollabError) || error.reason !== "workspace_exists") throw error
    const landed = (await context.client.listWorkspaces(context.orgId)).find((row) => row.id === id)
    if (!landed) throw error
    workspace =
      landed.name === name
        ? landed
        : await context.client.changeSharedWorkspace(context.orgId, id, {
            name,
            expectedUpdatedAt: landed.updatedAt,
            reason: reason ?? "renamed while it was being created",
          })
  }
  await refreshAfter(context, deps)
  return workspace
}

export interface ChangeSharedWorkspaceInput {
  workspaceId: string
  name?: string
  state?: CollabWorkspaceState
  /** `updatedAt` of the row the person decided on; a change made since is a conflict. */
  expectedUpdatedAt: number
  reason: string
}

/**
 * Rename, archive, restore or retire a shared workspace. Archived and
 * retired workspaces stay readable and refuse every write; a retired one is
 * purged once its grace period ends.
 */
export async function changeSharedWorkspace(
  context: CurrentCollabContext,
  input: ChangeSharedWorkspaceInput,
  deps: MembershipAdminDeps = {}
): Promise<CollabWorkspace> {
  const workspace = await context.client.changeSharedWorkspace(context.orgId, input.workspaceId, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.state ? { state: input.state } : {}),
    expectedUpdatedAt: input.expectedUpdatedAt,
    reason: input.reason,
  })
  await refreshAfter(context, deps)
  return workspace
}

/** The client this module needs, for tests that build a bare stub. */
export type MembershipAdminClient = Pick<
  CollabClient,
  | "listWorkspaces"
  | "createInvitation"
  | "listInvitations"
  | "revokeInvitation"
  | "assignWorkspaceMembers"
  | "changeWorkspaceMemberRole"
  | "removeWorkspaceMember"
  | "leaveWorkspace"
  | "setWorkspaceSeatExpiry"
  | "setOrgMemberRole"
  | "setOrgMemberPaused"
  | "transferOrgOwnership"
  | "offboardOrgMember"
  | "createSharedWorkspace"
  | "changeSharedWorkspace"
>
