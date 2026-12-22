"use client"

/**
 * Who is in this workspace, ADR-0149 section 4.
 *
 * # Why this is where Guest becomes visible
 *
 * A guest is a person with workspace membership and no membership in the org
 * that owns it. Every earlier batch could *describe* that state. None of them
 * could show it to anybody but the guest themselves, because the only
 * membership the client ever learned was the signed-in person's own. The
 * roster pull changed that, and this is the surface that spends it.
 *
 * # Reads the projection, never the network
 *
 * `lib/collab/refresh.ts` owns fetching. This renders whatever the mirror last
 * heard, so opening the tab never blocks and an unreachable server degrades to
 * stale-but-visible rather than empty, the same posture the board takes.
 *
 * That posture is only honest if the surface says so, which is what the
 * freshness note and the shared stale badge are for. A roster that silently
 * shows a week-old answer is a worse failure than one that shows nothing.
 *
 * `guest` is derived on every read by `listWorkspaceRoster`. Nothing stores it,
 * so promoting somebody into the org needs no second write here and cannot be
 * forgotten.
 *
 * # Where the controls get their power
 *
 * The collaboration server publishes invitation, role and offboarding routes,
 * and `lib/collab/membership-admin.ts` calls them. None of that writes a
 * membership row locally: every write is followed by a refresh, and
 * `lib/db/workspace-membership-producers.test.ts` still pins `lib/collab/sync.ts`
 * as the only writer. So the roster stays a mirror, and the controls are
 * requests to the authority that owns it.
 *
 * The controls are rendered disabled with the reason attached, rather than
 * omitted, when the plane is not configured, nobody is signed in, or this
 * person may not manage the workspace: hiding them collapses "not built",
 * "not permitted" and "not available on this device" into one silence.
 */

import { useEffect, useMemo, useRef, useState } from "react"
import { useNow, useFormatter, useTranslations } from "next-intl"
import Link from "next/link"
import {
  CalendarClockIcon,
  CrownIcon,
  LogOutIcon,
  UserMinusIcon,
  UserPlusIcon,
  UserXIcon,
  UsersIcon,
} from "lucide-react"
import { useLiveQuery } from "dexie-react-hooks"
import { toast } from "sonner"

import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { CollabRefreshStaleBadge } from "@/components/issues/collab-refresh-stale-badge"
import { ConsoleSection } from "@/components/surface/console-section"
import {
  TransferOwnershipDialog,
  type PreviousOwnerRole,
} from "@/components/workspace/transfer-ownership-dialog"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useCurrentCollabOrgId } from "@/hooks/collab/use-current-collab-org"
import { useMemberResources } from "@/hooks/collab/use-member-resources"
import { useSharedWorkspaceState } from "@/hooks/collab/use-shared-workspace-state"
import { CollabError } from "@/lib/collab/client"
import { listWorkspaceRoster, type WorkspaceRosterEntry } from "@/lib/db/identity"
import {
  isWorkspaceSeatActive,
  WORKSPACE_ROLES,
  type OrgRole,
  type WorkspaceRole,
} from "@/types/identity"
import { orgRoleChoices, workspaceRoleChoices, type RoleChoices } from "@/lib/collab/capabilities"
import { cn } from "@/lib/utils"
import { settingsHref } from "@/lib/settings/deep-link"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  useMembershipAdmin,
  type UseMembershipAdminDeps,
} from "@/hooks/workspace/use-membership-admin"

import { LeaveWorkspaceDialog } from "./leave-workspace-dialog"
import { RenewSeatDialog, type RenewSeatTarget } from "./renew-seat-dialog"
import { AccessReviews } from "./access-reviews"
import { impactPending, StandingImpact } from "./standing-impact"
import { WorkspaceAccessRequests } from "./workspace-access-requests"
import { WorkspaceInviteDialog } from "./workspace-invite-dialog"
import { WorkspaceInvitations } from "./workspace-invitations"
import { WorkspaceMembershipAudit } from "./workspace-membership-audit"
import { WorkspaceOwnerlessSessions } from "./workspace-ownerless-sessions"

/** Above this the flat list stops being scannable and the role filter appears. */
const FILTER_THRESHOLD = 8

/** Nobody changes their own seat from this list; leaving is a separate path. */
const NO_CHOICES: RoleChoices<never> = { roles: [], mayRemove: false }

/**
 * Two letters from a display name, or from the id when the projection holds a
 * membership but not yet the person.
 *
 * Deliberately not a generated colour: an avatar plate that changes hue per
 * person is a second identity signal competing with the name, and this list is
 * short enough that the name is already the fastest thing to read.
 */
export function initialsFor(entry: WorkspaceRosterEntry): string {
  // The prefix comes off BEFORE the split. Every id carries `usr_`, and it is
  // also a word boundary, so splitting first made every nameless person's
  // avatar start with U.
  const source = (entry.user?.displayName?.trim() || entry.membership.userId).replace(/^usr_/, "")
  const words = source.split(/[\s_-]+/).filter(Boolean)
  if (words.length >= 2) return (words[0]![0]! + words[1]![0]!).toUpperCase()
  return source.slice(0, 2).toUpperCase()
}

export interface WorkspaceMembersProps {
  renewal?: { userId: string; end: number }
  workspaceId: string | null
  /** Test seam for the admin hook. Production passes nothing. */
  adminDeps?: UseMembershipAdminDeps
  /** Fired once the current user has left this workspace on the server. */
  onLeft?: () => void
}

export function WorkspaceMembers({
  workspaceId,
  adminDeps,
  onLeft,
  renewal,
}: WorkspaceMembersProps) {
  const t = useTranslations("workspace.members")
  const tCommon = useTranslations("common")
  const format = useFormatter()
  const [renewTarget, setRenewTarget] = useState<RenewSeatTarget | null>(null)
  // Removing someone, and above all offboarding them from the organization,
  // took one tap on a 24px icon with no second chance. Both now name the
  // person and what they lose before anything is sent.
  const [pendingConfirmation, setConfirm] = useState<{
    kind: "remove" | "offboard"
    userId: string
    name: string
  } | null>(null)
  const [pendingTransfer, setTransferTarget] = useState<{ userId: string; name: string } | null>(
    null
  )
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [windowDays, setWindowDays] = useState<{ scope: string; days: number }>()
  const [savingWindow, setSavingWindow] = useState(false)
  const [failedWindow, setFailedWindow] = useState<{ scope: string; write?: number }>()
  const [reloadWindow, setReloadWindow] = useState(0)
  const [dismissedRenewal, setDismissedRenewal] = useState(false)
  const now = useNow({ updateInterval: 60_000 }).getTime()
  const [roleFilter, setRoleFilter] = useState<string>("all")
  const [inviteOpen, setInviteOpen] = useState(false)
  /** Bumped after every server write, so the live sections below re-read. */
  const [writes, setWrites] = useState(0)
  const admin = useMembershipAdmin(workspaceId, adminDeps)
  // The roster is read for the current collaboration org only: the server keys
  // a workspace by `(org_id, id)`, and another org may hold the same id.
  // `undefined` while the binding is read keeps the skeleton up.
  const currentOrgId = useCurrentCollabOrgId()
  const orgId = currentOrgId ?? null
  // An archived or retired workspace takes no new seat and no change to one.
  // Removing somebody and leaving stay possible, and so does reading.
  const lifecycle = useSharedWorkspaceState(currentOrgId, workspaceId)
  const closedState = lifecycle && lifecycle !== "active" ? lifecycle : null
  const closedReason = closedState
    ? t(closedState === "archived" ? "errors.workspaceArchived" : "errors.workspaceRetired")
    : null

  const rosterQuery = useLiveQuery<WorkspaceRosterEntry[] | undefined>(
    () =>
      currentOrgId === undefined
        ? Promise.resolve(undefined)
        : typeof window === "undefined" || !workspaceId || !currentOrgId
          ? Promise.resolve([])
          : listWorkspaceRoster(currentOrgId, workspaceId),
    [currentOrgId, workspaceId]
  )
  const roster = useMemo(
    () => (rosterQuery ?? []).filter(({ membership }) => isWorkspaceSeatActive(membership, now)),
    [rosterQuery, now]
  )

  /**
   * Which of these people is the reader.
   *
   * The binding is the profile-to-person link the sign-in writes, so it answers
   * "who am I on this device" without a network call. A roster that does not
   * mark you makes you scan for your own name, which is the first thing anyone
   * looks for. Legacy aliases count: a row still under an id this profile was
   * reconciled away from is still this person.
   */
  const selfUserIds = admin.selfUserIds
  const canTransfer = (entry: WorkspaceRosterEntry) =>
    admin.canTransferOwnership &&
    !selfUserIds.includes(entry.membership.userId) &&
    !!entry.orgRole &&
    entry.orgRole !== "owner"
  // A live roster can change while a confirmation is open.
  const transferTarget =
    pendingTransfer &&
    roster.some((entry) => entry.membership.userId === pendingTransfer.userId && canTransfer(entry))
      ? pendingTransfer
      : null
  const confirm =
    pendingConfirmation &&
    roster.some((entry) => {
      if (
        entry.membership.userId !== pendingConfirmation.userId ||
        selfUserIds.includes(entry.membership.userId)
      )
        return false
      return pendingConfirmation.kind === "offboard"
        ? entry.orgRole && orgRoleChoices(admin.authority, entry.orgRole).mayRemove
        : workspaceRoleChoices(admin.authority, entry.membership.role).mayRemove
    })
      ? pendingConfirmation
      : null
  const impact = useMemberResources(
    admin.canManageOrg ? admin.context : null,
    confirm?.kind === "offboard" ? confirm.userId : null
  )

  const temporary = roster.filter(
    ({ membership }) => membership.expiresAt && membership.expiresAt > now
  )
  const person = admin.context
  const scope = JSON.stringify([
    person?.localAccountId,
    person?.client.baseUrl,
    orgId,
    person?.userId,
  ])
  const leadDays = windowDays?.scope === scope ? windowDays.days : 7
  const showWindow = temporary.some(
    ({ membership }) => admin.canManageWorkspace || selfUserIds.includes(membership.userId)
  )
  const request = useRef(0)
  useEffect(() => {
    if (!orgId || !showWindow || !person || person.orgId !== orgId) return
    let cancelled = false
    const generation = ++request.current
    void person.client
      .seatReminderDays(orgId)
      .then((days) => {
        if (!cancelled && generation === request.current) {
          setWindowDays({ scope, days })
          setFailedWindow(undefined)
        }
      })
      .catch(() => {
        if (!cancelled && generation === request.current) setFailedWindow({ scope })
      })
    return () => {
      cancelled = true
    }
  }, [orgId, scope, showWindow, person, reloadWindow])
  const saveWindow = async (days: number) => {
    if (!orgId || !person || person.orgId !== orgId) return
    const generation = ++request.current
    setWindowDays({ scope, days })
    setSavingWindow(true)
    try {
      await person.client.seatReminderDays(orgId, days)
      if (generation === request.current) setFailedWindow(undefined)
    } catch {
      if (generation === request.current) setFailedWindow({ scope, write: days })
    } finally {
      setSavingWindow(false)
    }
  }
  // Only the live roster can open the seat indicated by a notification.
  const linkedSeat =
    renewal &&
    !dismissedRenewal &&
    !closedState &&
    admin.canManageWorkspace &&
    !selfUserIds.includes(renewal.userId)
      ? temporary.find(
          (entry) =>
            entry.membership.userId === renewal.userId &&
            entry.membership.expiresAt === renewal.end &&
            workspaceRoleChoices(admin.authority, entry.membership.role).mayRemove
        )
      : undefined
  const shownRenewal =
    renewTarget ??
    (linkedSeat
      ? {
          userId: linkedSeat.membership.userId,
          name: linkedSeat.user?.displayName ?? linkedSeat.membership.userId,
          expiresAt: linkedSeat.membership.expiresAt,
        }
      : null)
  const closeRenewal = () => {
    setDismissedRenewal(true)
    setRenewTarget(null)
  }

  const upcoming = temporary.filter(
    ({ membership }) => membership.expiresAt! <= now + leadDays * 86_400_000
  )
  const mine = upcoming.find(({ membership }) => selfUserIds.includes(membership.userId))
  const due = upcoming.filter(
    ({ membership }) =>
      !selfUserIds.includes(membership.userId) &&
      workspaceRoleChoices(admin.authority, membership.role).mayRemove
  )
  const showingDue = roleFilter === "due"
  const filtered = showingDue
    ? due
    : roleFilter === "all"
      ? roster
      : roster.filter((entry) => entry.membership.role === roleFilter)

  if (!workspaceId) return null

  // `useLiveQuery` answers `undefined` until the first read lands. Treating
  // that as an empty roster flashed the "set up collaboration" call to action
  // at every workspace that does have members.
  const loading = rosterQuery === undefined
  const showFilter = roster.length > FILTER_THRESHOLD || roleFilter !== "all"
  const inviteDisabledReason =
    admin.status === "loading"
      ? null
      : admin.status === "unavailable"
        ? t(`unavailable.${admin.reason ?? "not-configured"}`)
        : admin.canManageWorkspace
          ? closedReason
          : t("unavailable.not-permitted")

  // The hook reports failures as codes. The words are chosen here, in the
  // reader's locale, and the server's own sentence rides along as detail.
  const explain = (cause: unknown): string => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return t(key, values)
  }
  const wrote = () => setWrites((value) => value + 1)
  const changeRole = async (userId: string, role: WorkspaceRole) => {
    try {
      await admin.changeWorkspaceRole({ userId, role, reason: t("reason.roleChanged") })
      toast.success(t("toast.roleChanged"))
      wrote()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }
  const changeOrgRole = async (userId: string, role: OrgRole) => {
    try {
      await admin.changeOrgRole({ userId, role, reason: t("reason.orgRoleChanged") })
      toast.success(t("toast.orgRoleChanged"))
      wrote()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }
  const remove = async (userId: string) => {
    try {
      await admin.removeFromWorkspace({ userId, reason: t("reason.removed") })
      toast.success(t("toast.removed"))
      wrote()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }
  const transferOwnership = async (input: {
    toUserId: string
    previousOwnerRole: PreviousOwnerRole
  }) => {
    try {
      await admin.transferOwnership({ ...input, reason: t("reason.ownershipTransferred") })
      toast.success(t("toast.ownershipTransferred"))
      setTransferTarget(null)
      wrote()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }
  const renew = async (target: RenewSeatTarget, expiresAt: number | null) => {
    try {
      await admin.renewWorkspaceSeat({
        userId: target.userId,
        expiresAt,
        expectedExpiresAt: target.expiresAt ?? null,
        reason: t("reason.seatRenewed"),
      })
      toast.success(t("toast.seatRenewed"))
      closeRenewal()
      wrote()
    } catch (cause) {
      if (
        cause instanceof CollabError &&
        cause.reason === "seat_expiry_changed" &&
        orgId &&
        workspaceId
      ) {
        // The refusal re-pulled the roster. Ask again against the end the seat
        // has now; a seat that is gone has none to decide about.
        const seat = (await listWorkspaceRoster(orgId, workspaceId)).find(
          (entry) => entry.membership.userId === target.userId
        )
        if (seat) {
          setRenewTarget({
            userId: target.userId,
            name: target.name,
            expiresAt: seat.membership.expiresAt,
            changedMeanwhile: true,
          })
          return
        }
        closeRenewal()
      }
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }
  const leave = async (input: { successorUserId?: string }) => {
    try {
      await admin.leaveWorkspace({ ...input, reason: t("reason.left") })
      toast.success(t(admin.canManageOrg ? "toast.leftSeat" : "toast.left"))
      setLeaveOpen(false)
      if (!admin.canManageOrg) onLeft?.()
      wrote()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }
  const offboard = async (userId: string) => {
    try {
      await admin.offboardFromOrg({ userId, reason: t("reason.offboarded") })
      toast.success(t("toast.offboarded"))
      wrote()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }

  return (
    <ConsoleSection
      id="members"
      pane="workspace-pane"
      idPrefix="workspace-section"
      icon={UsersIcon}
      title={t("title")}
      meta={
        <span className="flex items-center gap-1.5">
          <CollabRefreshStaleBadge workspaceId={workspaceId} orgId={orgId} />
          {loading ? null : <span className="tabular-nums">{roster.length}</span>}
        </span>
      }
    >
      <div id="workspace-members" className="flex flex-col gap-2" data-testid="workspace-members">
        {showWindow ? (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <NativeSelect
              aria-label={t("renewal.lead")}
              value={leadDays}
              disabled={savingWindow || !person}
              onChange={(event) => void saveWindow(Number(event.target.value))}
            >
              {[1, 7, 14, 30].map((days) => (
                <NativeSelectOption key={days} value={days}>
                  {t("renewal.window", { days })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            {failedWindow?.scope === scope ? (
              <Button
                variant="link"
                size="sm"
                disabled={savingWindow || !person}
                onClick={() =>
                  failedWindow.write === undefined
                    ? setReloadWindow((v) => v + 1)
                    : void saveWindow(failedWindow.write)
                }
              >
                {failedWindow.write === undefined ? t("renewal.retryLoad") : t("renewal.retry")}
              </Button>
            ) : (
              <span>{t("renewal.scope")}</span>
            )}
            {mine ? (
              <p role="status" className="font-medium">
                {t("renewal.self", {
                  date: format.dateTime(new Date(mine.membership.expiresAt!), {
                    dateStyle: "medium",
                  }),
                })}
              </p>
            ) : null}
            {due.length > 0 && !showingDue ? (
              <Button size="sm" variant="outline" onClick={() => setRoleFilter("due")}>
                {t("renewal.show", { count: due.length })}
              </Button>
            ) : null}
          </div>
        ) : null}
        {showFilter ? (
          <Select value={roleFilter} onValueChange={setRoleFilter}>
            <SelectTrigger
              size="sm"
              className="w-40"
              aria-label={t("roleFilterAria")}
              data-testid="workspace-members-role-filter"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("allRoles")}</SelectItem>
              {due.length || showingDue ? (
                <SelectItem value="due">{t("renewal.show", { count: due.length })}</SelectItem>
              ) : null}
              {WORKSPACE_ROLES.map((role) => (
                <SelectItem key={role} value={role}>
                  {t(`role.${role}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}

        {loading ? (
          <div
            role="status"
            aria-busy="true"
            aria-label={t("loading")}
            className="flex flex-col gap-1.5"
            data-testid="workspace-members-loading"
          >
            {[0, 1, 2].map((index) => (
              <div key={index} className="flex items-center gap-2">
                <Skeleton className="size-6 shrink-0 rounded-full" />
                <Skeleton className="h-3 max-w-40 flex-1" />
              </div>
            ))}
          </div>
        ) : roster.length === 0 ? (
          /*
            Deliberately not an error. A workspace nobody shares is the ordinary
            case, and "no members" alone reads as a failure to load. Saying that
            the collaboration server is optional, and where to point at one, is
            the difference between an empty list and a broken one.
          */
          <div className="flex flex-col items-start gap-1.5" data-testid="workspace-members-empty">
            <p className="text-xs text-muted-foreground">{t("empty")}</p>
            <Button asChild size="sm" variant="ghost" className="-ml-2 h-7 text-xs">
              <Link href="/settings?section=companion">{t("configureCollaboration")}</Link>
            </Button>
          </div>
        ) : filtered.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="workspace-members-no-matches">
            {t("noMatches")}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {filtered.map((entry) => {
              const isSelf = selfUserIds.includes(entry.membership.userId)
              // What the server would accept for THIS person, read off the
              // published actions: an admin reaches plain members only, a
              // maintainer below maintainer, a guest maintainer nobody.
              const seat: RoleChoices<WorkspaceRole> = isSelf
                ? NO_CHOICES
                : workspaceRoleChoices(admin.authority, entry.membership.role)
              const orgSeat: RoleChoices<OrgRole> =
                isSelf || !entry.orgRole
                  ? NO_CHOICES
                  : orgRoleChoices(admin.authority, entry.orgRole)
              return (
                /*
                  Wraps rather than squeezes. An admin's row carries two
                  selects and two buttons, which left the name, the only
                  part that says who is being changed, a few pixels wide. The
                  name keeps a floor and the controls drop to their own line
                  when the card cannot seat both.
                */
                <li
                  key={entry.membership.id}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                  data-testid={`workspace-member-${entry.membership.userId}`}
                >
                  <span
                    aria-hidden
                    className={cn(
                      "flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                      isSelf ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"
                    )}
                  >
                    {initialsFor(entry)}
                  </span>
                  {/*
                    Falls back to the raw `usr_` id rather than a placeholder
                    word: an id somebody can search for beats "unknown person",
                    the same call the device console and the Feishu principals
                    card make.
                  */}
                  <span className="min-w-24 flex-1 truncate" title={entry.membership.userId}>
                    {entry.user?.displayName ?? entry.membership.userId}
                  </span>
                  {isSelf ? (
                    <Badge
                      variant="secondary"
                      data-testid={`workspace-member-self-${entry.membership.userId}`}
                    >
                      {t("you")}
                    </Badge>
                  ) : null}
                  {entry.guest ? (
                    <Badge
                      variant="secondary"
                      aria-label={t("standingAria")}
                      data-testid={`workspace-member-guest-${entry.membership.userId}`}
                    >
                      {t("guest")}
                    </Badge>
                  ) : null}
                  {entry.membership.expiresAt ? (
                    <Badge
                      variant="outline"
                      className="font-normal"
                      data-testid={`workspace-member-seat-end-${entry.membership.userId}`}
                    >
                      {t("seatEnds", {
                        date: format.dateTime(new Date(entry.membership.expiresAt), {
                          dateStyle: "medium",
                        }),
                      })}
                    </Badge>
                  ) : null}
                  <span className="ml-auto flex shrink-0 items-center gap-1">
                    {!closedState &&
                    seat.roles.length > 1 &&
                    seat.roles.includes(entry.membership.role) ? (
                      <Select
                        value={entry.membership.role}
                        onValueChange={(value) =>
                          void changeRole(entry.membership.userId, value as WorkspaceRole)
                        }
                        disabled={admin.busy}
                      >
                        <SelectTrigger
                          size="sm"
                          className="h-6 w-28 text-[11px]"
                          aria-label={t("roleAria")}
                          data-testid={`workspace-member-role-${entry.membership.userId}`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {seat.roles.map((role) => (
                            <SelectItem key={role} value={role}>
                              {t(`role.${role}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Badge variant="outline" aria-label={t("roleAria")}>
                        {t(`role.${entry.membership.role}`)}
                      </Badge>
                    )}
                    {!isSelf && !entry.guest && !entry.orgRole && admin.canManageOrg ? (
                      <Badge variant="secondary">{t("unknownOrgRole")}</Badge>
                    ) : null}
                    {entry.orgRole && orgSeat.roles.length > 1 ? (
                      <Select
                        value={entry.orgRole}
                        onValueChange={(value) =>
                          void changeOrgRole(entry.membership.userId, value as OrgRole)
                        }
                        disabled={admin.busy}
                      >
                        <SelectTrigger
                          size="sm"
                          className="h-6 w-28 text-[11px]"
                          aria-label={t("orgRoleAria")}
                          data-testid={`workspace-member-org-role-${entry.membership.userId}`}
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {orgSeat.roles.map((role) => (
                            <SelectItem key={role} value={role}>
                              {t(`orgRole.${role}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : null}
                    {seat.mayRemove && !closedState ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="size-6"
                        disabled={admin.busy}
                        title={t("renew.action")}
                        aria-label={t("renew.action")}
                        onClick={() =>
                          setRenewTarget({
                            userId: entry.membership.userId,
                            name: entry.user?.displayName ?? entry.membership.userId,
                            ...(entry.membership.expiresAt
                              ? { expiresAt: entry.membership.expiresAt }
                              : {}),
                          })
                        }
                        data-testid={`workspace-member-renew-${entry.membership.userId}`}
                      >
                        <CalendarClockIcon aria-hidden className="size-3.5" />
                      </Button>
                    ) : null}
                    {seat.mayRemove ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="size-6"
                        disabled={admin.busy}
                        title={t("remove")}
                        aria-label={t("remove")}
                        onClick={() =>
                          setConfirm({
                            kind: "remove",
                            userId: entry.membership.userId,
                            name: entry.user?.displayName ?? entry.membership.userId,
                          })
                        }
                        data-testid={`workspace-member-remove-${entry.membership.userId}`}
                      >
                        <UserMinusIcon aria-hidden className="size-3.5" />
                      </Button>
                    ) : null}
                    {/* The handover is the server's one-transaction route,
                        never the org-role select (see the dialog's header). */}
                    {canTransfer(entry) ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="size-6"
                        disabled={admin.busy}
                        title={t("transfer.action")}
                        aria-label={t("transfer.action")}
                        onClick={() =>
                          setTransferTarget({
                            userId: entry.membership.userId,
                            name: entry.user?.displayName ?? entry.membership.userId,
                          })
                        }
                        data-testid={`workspace-member-transfer-${entry.membership.userId}`}
                      >
                        <CrownIcon aria-hidden className="size-3.5" />
                      </Button>
                    ) : null}
                    {/* Anyone may give up their own seat; the server decides
                        whether a successor is owed. */}
                    {isSelf && admin.status === "ready" ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="size-6"
                        disabled={admin.busy}
                        title={t("leave.action")}
                        aria-label={t("leave.action")}
                        onClick={() => setLeaveOpen(true)}
                        data-testid={`workspace-member-leave-${entry.membership.userId}`}
                      >
                        <LogOutIcon aria-hidden className="size-3.5" />
                      </Button>
                    ) : null}
                    {orgSeat.mayRemove ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="size-6 text-destructive"
                        disabled={admin.busy}
                        title={t("offboard")}
                        aria-label={t("offboard")}
                        onClick={() =>
                          setConfirm({
                            kind: "offboard",
                            userId: entry.membership.userId,
                            name: entry.user?.displayName ?? entry.membership.userId,
                          })
                        }
                        data-testid={`workspace-member-offboard-${entry.membership.userId}`}
                      >
                        <UserXIcon aria-hidden className="size-3.5" />
                      </Button>
                    ) : null}
                  </span>
                </li>
              )
            })}
          </ul>
        )}

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t pt-2">
          {/*
            Present and refused, not absent. See the file header: the reason
            the button is off is the useful fact, so it rides on the button.
          */}
          <Button
            size="sm"
            variant="ghost"
            className="-ml-2 h-7 text-xs"
            disabled={inviteDisabledReason !== null || admin.status === "loading"}
            title={inviteDisabledReason ?? undefined}
            data-unavailable={inviteDisabledReason !== null ? "true" : undefined}
            onClick={() => setInviteOpen(true)}
            data-testid="workspace-members-invite"
          >
            <UserPlusIcon aria-hidden className="size-3.5" />
            {t("invite")}
          </Button>
          {inviteDisabledReason ? (
            // Wraps rather than truncates: the reason is the useful fact, and
            // on a phone one line held only its first few words.
            <p
              className="min-w-0 flex-1 basis-48 text-[11px] text-muted-foreground"
              data-testid="workspace-members-invite-reason"
            >
              {inviteDisabledReason}
              {admin.status === "unavailable" && admin.reason === "not-signed-in" ? (
                <>
                  {" "}
                  <Link
                    href={settingsHref("account")}
                    className="text-foreground underline underline-offset-2 hover:text-primary"
                    data-testid="workspace-members-sign-in"
                  >
                    {t("signIn")}
                  </Link>
                </>
              ) : null}
            </p>
          ) : (
            <p className="min-w-0 flex-1 text-right text-[11px] text-muted-foreground">
              {t("cachedNote")}
            </p>
          )}
        </div>
        <AccessReviews admin={admin} onChanged={wrote} />
        <WorkspaceAccessRequests admin={admin} onReviewed={wrote} />
        <WorkspaceInvitations admin={admin} reloadKey={writes} />
        {admin.canManageOrg ? (
          <WorkspaceOwnerlessSessions
            admin={admin}
            workspaceId={workspaceId}
            reloadKey={writes}
            onReclaimed={wrote}
          />
        ) : null}
        <WorkspaceMembershipAudit admin={admin} reloadKey={writes} />
      </div>
      <RenewSeatDialog
        target={shownRenewal}
        busy={admin.busy}
        onCancel={closeRenewal}
        onConfirm={(expiresAt) => {
          if (shownRenewal) void renew(shownRenewal, expiresAt)
        }}
      />
      <LeaveWorkspaceDialog
        open={leaveOpen}
        retainsOrgAccess={admin.canManageOrg}
        roster={roster}
        selfUserIds={selfUserIds}
        busy={admin.busy}
        onCancel={() => setLeaveOpen(false)}
        onConfirm={(input) => void leave(input)}
      />
      <TransferOwnershipDialog
        target={transferTarget}
        busy={admin.busy}
        onCancel={() => setTransferTarget(null)}
        onConfirm={(input) => void transferOwnership(input)}
      />
      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent data-testid="workspace-member-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.kind === "offboard"
                ? t("confirmOffboardTitle", { name: confirm.name })
                : t("confirmRemoveTitle", { name: confirm?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirm?.kind === "offboard" ? t("confirmOffboardBody") : t("confirmRemoveBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirm?.kind === "offboard" ? <StandingImpact answer={impact} /> : null}
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              disabled={admin.busy || (confirm?.kind === "offboard" && impactPending(impact))}
              onClick={() => {
                if (!confirm) return
                void (confirm.kind === "offboard" ? offboard : remove)(confirm.userId)
              }}
              data-testid="workspace-member-confirm-action"
            >
              {confirm?.kind === "offboard" ? t("offboard") : t("remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <WorkspaceInviteDialog
        key={JSON.stringify([
          admin.context?.client.baseUrl,
          orgId,
          admin.context?.userId,
          workspaceId,
        ])}
        open={inviteOpen}
        onOpenChange={setInviteOpen}
        admin={admin}
        onIssued={wrote}
      />
    </ConsoleSection>
  )
}
