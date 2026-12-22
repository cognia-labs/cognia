"use client"

/**
 * What the signed-in person may do to a workspace's roster, and the calls to
 * do it. ADR-0149 section 4.
 *
 * # Two sources, one answer
 *
 * Whether the controls are ENABLED comes from the local projection
 * (`resolveWorkspaceAccessFor`, `getOrgMembership`): it needs no network and
 * it is what the roster itself is drawn from, so the affordance and the list
 * never disagree. Whether a write is ALLOWED is the server's decision on every
 * request. A refused write surfaces as an error on this hook. That split is
 * the one `lib/db/identity.ts` insists on, and it is why nothing here
 * pre-checks a role before calling.
 *
 * # Who "you" are
 *
 * The binding names the canonical user id and, after a reconciliation, the
 * derived ids the profile used to carry. A roster row still under one of
 * those is still this person, so `selfUserIds` carries all of them. That is
 * the reader `legacyUserIds` was written for.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import { useLiveQuery } from "dexie-react-hooks"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { CollabError } from "@/lib/collab/client"
import type { RefreshCollabPlaneResult } from "@/lib/collab/refresh"
import {
  assignWorkspaceSeats,
  type AssignWorkspaceSeatsInput,
  type SeatAssignmentResult,
  changeOrgRole,
  changeSharedWorkspace,
  changeWorkspaceRole,
  createSharedWorkspace,
  inviteToOrg,
  inviteToWorkspace,
  leaveWorkspace,
  listInvitations,
  offboardFromOrg,
  setOrgMemberPaused,
  removeFromWorkspace,
  renewWorkspaceSeat,
  revokeInvitation,
  transferOrgOwnership,
  type ChangeOrgRoleInput,
  type ChangeSharedWorkspaceInput,
  type ChangeWorkspaceRoleInput,
  type CreateSharedWorkspaceInput,
  type InviteToOrgInput,
  type InviteToWorkspaceInput,
  type LeaveWorkspaceInput,
  type MembershipAdminDeps,
  type OffboardFromOrgInput,
  type SetOrgMemberPausedInput,
  type RemoveFromWorkspaceInput,
  type RenewWorkspaceSeatInput,
  type TransferOrgOwnershipInput,
} from "@/lib/collab/membership-admin"
import { type CollabAction, type CollabAuthority } from "@/lib/collab/capabilities"
import { subscribeCollabScopeChanged } from "@/lib/collab/scope-events"
import {
  isCapabilityRefusal,
  useOrgCapabilities,
  type OrgCapabilitiesView,
  type UseOrgCapabilitiesDeps,
} from "@/hooks/collab/use-org-capabilities"
import { resolveCurrentCollabContext, type CurrentCollabContext } from "@/lib/collab/runtime-client"
import { getOrgMembership, resolveWorkspaceAccessFor } from "@/lib/db/identity"
import { UserBindingRegistry } from "@/lib/identity/user-binding"

import type {
  CollabInvitation,
  CollabInvitationQuery,
  CollabWorkspace,
  IssuedCollabInvitation,
} from "@/lib/collab/client"
import {
  allowsCapability,
  allowsOrgRole,
  type EffectiveWorkspaceAccess,
  type OrgRole,
} from "@/types/identity"

export type MembershipAdminUnavailableReason = "not-configured" | "not-signed-in" | "no-org"

export interface MembershipAdminState {
  status: "loading" | "unavailable" | "ready"
  reason: MembershipAdminUnavailableReason | null
  context: CurrentCollabContext | null
  /** The workspace this roster is for, as the caller passed it. */
  workspaceId: string | null
  /** This person's access in the workspace, from the projection. */
  access: EffectiveWorkspaceAccess | null
  orgRole: OrgRole | null
  /** Maintainer of this workspace, or an org owner/admin traversing into it. */
  canManageWorkspace: boolean
  /** Org owner or admin: may change org roles and offboard. */
  canManageOrg: boolean
  /** Org owner: may hand the org to another member. */
  canTransferOwnership: boolean
  /**
   * What this person holds, in the contract's terms: the server's action list
   * and `via` once it has answered, otherwise the same shape read off the
   * projection. The role pickers ask it (`orgRoleChoices`,
   * `workspaceRoleChoices`) rather than re-deriving the server's rule.
   */
  authority: CollabAuthority
  /**
   * The server's capabilities answer. When it is `ready`, the three `can*`
   * flags above come from its action list; otherwise from the projection.
   */
  capabilities: OrgCapabilitiesView
  selfUserId: string | null
  /** The canonical id plus every legacy alias the binding remembers. */
  selfUserIds: string[]
  busy: boolean
  /** The last refused or failed write. Cleared by the next attempt. */
  error: MembershipAdminFailure | null
  inviteToWorkspace: (
    input: Omit<InviteToWorkspaceInput, "workspaceId">
  ) => Promise<IssuedCollabInvitation>
  inviteToOrg: (input: InviteToOrgInput) => Promise<IssuedCollabInvitation>
  assignWorkspaceSeats: (input: AssignWorkspaceSeatsInput) => Promise<SeatAssignmentResult[]>
  changeWorkspaceRole: (input: Omit<ChangeWorkspaceRoleInput, "workspaceId">) => Promise<void>
  removeFromWorkspace: (input: Omit<RemoveFromWorkspaceInput, "workspaceId">) => Promise<void>
  /** Give a seat here an end, renew it, or make it last. */
  renewWorkspaceSeat: (input: Omit<RenewWorkspaceSeatInput, "workspaceId">) => Promise<void>
  /** Give up the signed-in person's own seat here. */
  leaveWorkspace: (input: Omit<LeaveWorkspaceInput, "workspaceId">) => Promise<void>
  changeOrgRole: (input: Omit<ChangeOrgRoleInput, "workspaceId">) => Promise<void>
  setOrgMemberPaused: (input: SetOrgMemberPausedInput) => Promise<void>
  offboardFromOrg: (input: OffboardFromOrgInput) => Promise<void>
  transferOwnership: (input: TransferOrgOwnershipInput) => Promise<void>
  /** Create a shared workspace. The org's owners and admins only. */
  createSharedWorkspace: (input: CreateSharedWorkspaceInput) => Promise<CollabWorkspace>
  /** Rename, archive, restore or retire a shared workspace. */
  changeSharedWorkspace: (input: ChangeSharedWorkspaceInput) => Promise<CollabWorkspace>
  /**
   * One filtered page, read from the server each time: invitations are not
   * mirrored locally. A read is not a write: it neither sets `busy` nor
   * replaces `error`, so a list that loads does not wipe a refused write's
   * message, and the caller shows its own load failure.
   */
  listInvitations: (query?: CollabInvitationQuery) => Promise<CollabInvitation[]>
  revokeInvitation: (invitationId: string, reason: string) => Promise<CollabInvitation>
}

export interface UseMembershipAdminDeps extends MembershipAdminDeps {
  resolveContext?: () => Promise<CurrentCollabContext | null>
  capabilities?: UseOrgCapabilitiesDeps
  registry?: Pick<UserBindingRegistry, "get">
  refresh?: (localAccountId: string) => Promise<RefreshCollabPlaneResult | null>
}

/**
 * Why a write did not happen, in a shape the component can translate.
 *
 * The hook never produces user-facing text: a string here would be English
 * in every locale. `refused` carries the server's status and its own message,
 * which the component shows as detail under a translated headline.
 */
export type MembershipAdminFailure =
  | { kind: "not-available" }
  | { kind: "no-workspace" }
  | { kind: "refused"; status: number; message: string; reason?: string }
  | { kind: "failed"; message: string }

export class MembershipAdminError extends Error {
  constructor(readonly failure: MembershipAdminFailure) {
    super(failure.kind)
    this.name = "MembershipAdminError"
  }
}

export function toMembershipAdminFailure(error: unknown): MembershipAdminFailure {
  if (error instanceof MembershipAdminError) return error.failure
  if (error instanceof CollabError) {
    return {
      kind: "refused",
      status: error.status,
      message: error.message,
      ...(error.reason ? { reason: error.reason } : {}),
    }
  }
  return { kind: "failed", message: describeAdminError(error) }
}

/**
 * The translation key and values for a failure, under `workspace.members`.
 * A 401 and a 403 have their own sentences because they have their own
 * remedies. Everything else quotes the server.
 */
export function membershipFailureMessage(failure: MembershipAdminFailure): {
  key: string
  values?: Record<string, string>
} {
  switch (failure.kind) {
    case "not-available":
      return { key: "errors.notAvailable" }
    case "no-workspace":
      return { key: "errors.noWorkspace" }
    case "refused":
      if (failure.status === 401) return { key: "errors.notSignedIn" }
      if (failure.reason && Object.hasOwn(MEMBERSHIP_REFUSALS, failure.reason)) {
        return { key: MEMBERSHIP_REFUSALS[failure.reason]! }
      }
      if (failure.status === 403) return { key: "errors.forbidden" }
      if (failure.status === 404) return { key: "errors.notFound" }
      return { key: "errors.server", values: { message: failure.message } }
    case "failed":
      return { key: "errors.server", values: { message: failure.message } }
  }
}

/** Membership and lifecycle decisions named by the collaboration server. */
const MEMBERSHIP_REFUSALS: Record<string, string> = {
  seat_changed: "errors.seatChanged",
  seat_expiry_changed: "errors.seatExpiryChanged",
  session_has_owner: "ownerless.alreadyOwned",
  request_already_resolved: "errors.requestResolved",
  review_subject_changed: "errors.reviewSubjectChanged",
  service_changed: "errors.serviceChanged",
  run_ended: "errors.runEnded",
  run_grant_ended: "errors.runGrantEnded",
  recipient_ineligible: "errors.recipientIneligible",
  last_maintainer: "errors.lastMaintainer",
  successor_ineligible: "errors.successorIneligible",
  recipient_unverifiable: "errors.recipientUnverifiable",
  directory_paused: "errors.directoryPaused",
  member_paused: "errors.memberPaused",
  workspace_archived: "errors.workspaceArchived",
  workspace_retired: "errors.workspaceRetired",
  workspace_exists: "errors.workspaceExists",
  invalid_transition: "errors.invalidTransition",
  not_found: "errors.notFound",
  storage_unavailable: "errors.unavailable",
  access_already_held: "errors.accessAlreadyHeld",
  access_request_exists: "errors.accessRequestExists",
  requester_ineligible: "errors.requesterIneligible",
}

/** Which "unavailable" the absence of a context is. */
async function unavailableReason(
  registry: Pick<UserBindingRegistry, "get">
): Promise<MembershipAdminUnavailableReason> {
  const binding = await registry.get(getActiveAccountId())
  if (!binding) return "not-signed-in"
  if (!binding.orgId) return "no-org"
  return "not-configured"
}

export function describeAdminError(error: unknown): string {
  if (error instanceof CollabError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

export function useMembershipAdmin(
  workspaceId: string | null,
  deps: UseMembershipAdminDeps = {}
): MembershipAdminState {
  const [context, setContext] = useState<CurrentCollabContext | null>(null)
  const [status, setStatus] = useState<MembershipAdminState["status"]>("loading")
  const [reason, setReason] = useState<MembershipAdminUnavailableReason | null>(null)
  const [selfUserIds, setSelfUserIds] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<MembershipAdminFailure | null>(null)
  /** Bumped when the profile switches org, so the context is resolved again. */
  const [scopeVersion, setScopeVersion] = useState(0)
  useEffect(() => subscribeCollabScopeChanged(() => setScopeVersion((value) => value + 1)), [])

  const resolveContext = deps.resolveContext ?? resolveCurrentCollabContext
  const registry = useMemo(() => deps.registry ?? new UserBindingRegistry(), [deps.registry])

  useEffect(() => {
    let cancelled = false
    // Deferred so the async resolution never sets state synchronously inside
    // the effect body (react-hooks/set-state-in-effect), the same shape the
    // collaboration card uses.
    queueMicrotask(() => {
      void (async () => {
        try {
          const [resolved, binding] = await Promise.all([
            resolveContext(),
            registry.get(getActiveAccountId()),
          ])
          if (cancelled) return
          setSelfUserIds(binding ? [binding.userId, ...(binding.legacyUserIds ?? [])] : [])
          if (resolved) {
            setContext(resolved)
            setReason(null)
            setStatus("ready")
          } else {
            setContext(null)
            setReason(await unavailableReason(registry))
            setStatus("unavailable")
          }
        } catch (cause) {
          if (cancelled) return
          setContext(null)
          setReason("not-configured")
          setStatus("unavailable")
          setError(toMembershipAdminFailure(cause))
        }
      })()
    })
    return () => {
      cancelled = true
    }
  }, [resolveContext, registry, scopeVersion])

  const accessQuery = useLiveQuery<EffectiveWorkspaceAccess | null>(
    () =>
      typeof window === "undefined" || !context || !workspaceId
        ? Promise.resolve(null)
        : resolveWorkspaceAccessFor({
            userId: context.userId,
            orgId: context.orgId,
            workspaceId,
          }),
    [context, workspaceId]
  )
  const access = accessQuery ?? null

  const orgRoleQuery = useLiveQuery<OrgRole | null>(async () => {
    if (typeof window === "undefined" || !context) return null
    const membership = await getOrgMembership(context.orgId, context.userId)
    return membership?.role ?? null
  }, [context])
  const orgRole = orgRoleQuery ?? null

  const run = useCallback(
    async <T>(action: (ready: CurrentCollabContext) => Promise<T>): Promise<T> => {
      if (!context) {
        const failure: MembershipAdminFailure = { kind: "not-available" }
        setError(failure)
        throw new MembershipAdminError(failure)
      }
      setBusy(true)
      setError(null)
      try {
        return await action(context)
      } catch (cause) {
        setError(toMembershipAdminFailure(cause))
        throw cause
      } finally {
        setBusy(false)
      }
    },
    [context]
  )

  const adminDeps: MembershipAdminDeps = useMemo(
    () => (deps.refresh ? { refresh: deps.refresh } : {}),
    [deps.refresh]
  )

  const capabilityDeps = useMemo<UseOrgCapabilitiesDeps>(
    () => ({ resolveContext, ...deps.capabilities }),
    [resolveContext, deps.capabilities]
  )
  const capabilities = useOrgCapabilities(workspaceId, capabilityDeps)

  // The server's action list wins once it has answered. The projection is the
  // fallback for offline or the first paint: it can show a control the server
  // then refuses, never authorize one. It names the same actions the contract
  // gives these roles (`protocol/collab-capabilities-v1.json`): owner and admin
  // manage members, only the owner manages admins and hands the org over, and
  // a guest never manages a workspace's members whatever its seat. A server that
  // answered "nothing" is not offline: the mirror may still hold the old seat
  // for a moment, and must not put the controls back (R04).
  const refused = isCapabilityRefusal(capabilities)
  const fromServer = capabilities.status === "ready" ? capabilities.capabilities : null
  const authority = useMemo<CollabAuthority>(() => {
    if (fromServer) return { actions: fromServer.actions, via: fromServer.standing.via }
    const actions = new Set<CollabAction>()
    if (refused) return { actions, via: null }
    if (allowsOrgRole(orgRole, "admin")) actions.add("org.members.manage")
    if (allowsOrgRole(orgRole, "owner")) {
      actions.add("org.admins.manage")
      actions.add("org.ownership.transfer")
    }
    if (allowsCapability(access, "manage") && !access?.guest) {
      actions.add("workspace.members.manage")
    }
    return { actions, via: access?.via ?? null }
  }, [fromServer, refused, orgRole, access])
  const canManageOrg = authority.actions.has("org.members.manage")
  const canManageWorkspace = authority.actions.has("workspace.members.manage")
  const canTransferOwnership = authority.actions.has("org.ownership.transfer")

  // A role or ownership write can change the writer's own standing (stepping
  // down after a transfer is the obvious one), so ask again once it settles.
  const refreshCapabilities = capabilities.refresh
  const afterWrite = <T>(write: Promise<T>): Promise<T> => write.finally(refreshCapabilities)

  return {
    status,
    reason,
    context,
    workspaceId,
    access,
    orgRole,
    canManageWorkspace,
    canManageOrg,
    canTransferOwnership,
    authority,
    capabilities,
    selfUserId: context?.userId ?? selfUserIds[0] ?? null,
    selfUserIds,
    busy,
    error,
    inviteToWorkspace: (input) =>
      run((ready) => {
        if (!workspaceId) throw new MembershipAdminError({ kind: "no-workspace" })
        return inviteToWorkspace(ready, { ...input, workspaceId })
      }),
    inviteToOrg: (input) => run((ready) => inviteToOrg(ready, input)),
    assignWorkspaceSeats: (input) => run((ready) => assignWorkspaceSeats(ready, input, adminDeps)),
    changeWorkspaceRole: (input) =>
      afterWrite(
        run((ready) => {
          if (!workspaceId) throw new MembershipAdminError({ kind: "no-workspace" })
          return changeWorkspaceRole(ready, { ...input, workspaceId }, adminDeps)
        })
      ),
    removeFromWorkspace: (input) =>
      afterWrite(
        run((ready) => {
          if (!workspaceId) throw new MembershipAdminError({ kind: "no-workspace" })
          return removeFromWorkspace(ready, { ...input, workspaceId }, adminDeps)
        })
      ),
    renewWorkspaceSeat: (input) =>
      afterWrite(
        run((ready) => {
          if (!workspaceId) throw new MembershipAdminError({ kind: "no-workspace" })
          return renewWorkspaceSeat(ready, { ...input, workspaceId }, adminDeps)
        })
      ),
    leaveWorkspace: (input) =>
      afterWrite(
        run((ready) => {
          if (!workspaceId) throw new MembershipAdminError({ kind: "no-workspace" })
          return leaveWorkspace(ready, { ...input, workspaceId }, adminDeps)
        })
      ),
    changeOrgRole: (input) =>
      afterWrite(
        run((ready) => {
          // A change to our own org role can affect all our workspaces.
          const peer = input.userId !== ready.userId && !selfUserIds.includes(input.userId)
          return changeOrgRole(
            ready,
            peer && workspaceId ? { ...input, workspaceId } : input,
            adminDeps
          )
        })
      ),
    setOrgMemberPaused: (input) =>
      afterWrite(run((ready) => setOrgMemberPaused(ready, input, adminDeps))),
    offboardFromOrg: (input) =>
      afterWrite(run((ready) => offboardFromOrg(ready, input, adminDeps))),
    transferOwnership: (input) =>
      afterWrite(run((ready) => transferOrgOwnership(ready, input, adminDeps))),
    createSharedWorkspace: (input) =>
      run((ready) => createSharedWorkspace(ready, input, adminDeps)),
    changeSharedWorkspace: (input) =>
      run((ready) => changeSharedWorkspace(ready, input, adminDeps)),
    listInvitations: async (query) => {
      if (!context) throw new MembershipAdminError({ kind: "not-available" })
      return listInvitations(context, query)
    },
    revokeInvitation: (invitationId, reason) =>
      run((ready) => revokeInvitation(ready, invitationId, reason)),
  }
}
