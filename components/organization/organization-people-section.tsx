"use client"

/**
 * Settings → Organization people (ADR-0149 §4).
 *
 * # Why a page of its own
 *
 * Every org action (role, offboarding, ownership) used to hang off a
 * workspace's roster, so somebody holding only an org seat, or seated in a
 * workspace the admin had not opened, had nowhere to be found. This page
 * lists the org's people from the server's roster: each person's org role
 * (or that they are a guest), every workspace seat, and how many shared
 * conversations they own, which is what offboarding them would hand on. The
 * conversations already waiting for a new owner are listed below.
 *
 * # Who sees it
 *
 * Owners and admins only, and the server decides: a refused read says so
 * rather than showing an empty list. The writes are the same server routes
 * the workspace roster uses (`useMembershipAdmin`), with the same role rules
 * read off the published actions (`orgRoleChoices`), and every write re-reads
 * the roster. Nothing here stores membership.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { useFormatter, useNow, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  CrownIcon,
  MessagesSquareIcon,
  RefreshCwIcon,
  SearchIcon,
  UsersIcon,
  UserXIcon,
} from "lucide-react"

import {
  SettingsAlert,
  SettingsCard,
  SettingsEmptyState,
  SettingsPageHeader,
} from "@/components/settings/common/settings-section"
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
import { WorkspaceInvitations } from "@/components/workspace/workspace-invitations"
import { WorkspaceMembershipAudit } from "@/components/workspace/workspace-membership-audit"
import { WorkspaceInviteDialog } from "@/components/workspace/workspace-invite-dialog"
import { SessionHandoverList } from "@/components/workspace/workspace-ownerless-sessions"
import {
  OffboardingQuarantinePanel,
  type OffboardingQuarantinePanelProps,
} from "./offboarding-quarantine-panel"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog"
import { sharedWorkspaceStateOf } from "@/lib/collab/shared-workspaces"
import type { SeatAssignmentResult } from "@/lib/collab/membership-admin"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  useMembershipAdmin,
  type MembershipAdminState,
  type MembershipAdminFailure,
  type UseMembershipAdminDeps,
} from "@/hooks/workspace/use-membership-admin"
import { orgRoleChoices } from "@/lib/collab/capabilities"
import {
  CollabError,
  type DirectoryReview,
  type CollabOrgRoster,
  type CollabOrgRosterPerson,
  type CollabWorkspace,
} from "@/lib/collab/client"
import { isWorkspaceSeatActive, type OrgRole } from "@/types/identity"

/** Org role first, guests last, then by name: the order an admin scans in. */
const STANDING_ORDER: Record<string, number> = { owner: 0, admin: 1, member: 2, guest: 3 }

/** Return the organization standing (`orgRole` or `"guest"`) used for roster sorting and permission checks. */
export function standingOf(person: CollabOrgRosterPerson): OrgRole | "guest" {
  return person.orgRole ?? "guest"
}

/**
 * The people matching a search, in scanning order. The search matches a
 * name, a `usr_` id or a workspace a person sits in.
 */
export function filterRoster(
  people: readonly CollabOrgRosterPerson[],
  query: string
): CollabOrgRosterPerson[] {
  const needle = query.trim().toLowerCase()
  return people
    .filter(
      (person) =>
        !needle ||
        person.displayName.toLowerCase().includes(needle) ||
        person.userId.toLowerCase().includes(needle) ||
        person.seats.some((seat) => seat.workspaceName.toLowerCase().includes(needle))
    )
    .sort(
      (left, right) =>
        STANDING_ORDER[standingOf(left)]! - STANDING_ORDER[standingOf(right)]! ||
        (left.displayName || left.userId).localeCompare(right.displayName || right.userId) ||
        left.userId.localeCompare(right.userId)
    )
}

type RosterView =
  | { status: "idle" | "loading" }
  | { status: "ready"; roster: CollabOrgRoster; more?: boolean }
  | { status: "error"; failure: MembershipAdminFailure }

/** Props for {@link OrganizationPeopleSection}. */
export interface OrganizationPeopleSectionProps {
  /** Test seam for the admin hook. Production passes nothing. */
  adminDeps?: UseMembershipAdminDeps
  /** Optional ADR-0272 Q2 30-day offboarding quarantine & paused service principal panel. */
  offboardingQuarantine?: Omit<OffboardingQuarantinePanelProps, "className">
}

/** Settings section for viewing the organization roster, managing org roles, pausing or offboarding members, and reconciling directory state. */
export function OrganizationPeopleSection({
  adminDeps,
  offboardingQuarantine,
}: OrganizationPeopleSectionProps = {}) {
  const t = useTranslations("organization.people")
  const tSection = useTranslations("organization.settingsSection.people")
  const tMembers = useTranslations("workspace.members")
  const tCommon = useTranslations("common")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 }).getTime()
  const admin = useMembershipAdmin(null, adminDeps)
  const [scopedView, setScopedView] = useState<{
    scope: string
    q: string
    paused: boolean
    view: RosterView
  } | null>(null)
  const [search, setSearch] = useState<{ scope: string | null; query: string } | null>(null)
  const [pagedScope, setPagedScope] = useState<string | null>(null)
  const [inviteScope, setInviteScope] = useState<string | null>(null)
  const [invites, setInvites] = useState(0)
  const [assignment, setAssignment] = useState<{
    scope: string
    people: Map<string, CollabOrgRosterPerson>
    open: boolean
  } | null>(null)
  const pageRequest = useRef<AbortController | null>(null)
  const [reload, setReload] = useState(0)
  const [pausedScope, setPausedScope] = useState<string | null>(null)
  const [pendingAction, setPendingAction] = useState<{
    scope: string
    target: CollabOrgRosterPerson
    kind: "offboard" | "pause" | "resume"
  } | null>(null)
  const [transferState, setTransferState] = useState<{
    scope: string
    target: { userId: string; name: string }
  } | null>(null)

  const allowed = admin.status === "ready" && admin.canManageOrg && admin.context !== null
  // Bind roster data and destructive dialogs to (baseUrl, orgId, userId) so switching
  // orgs, users or servers immediately hides stale rows and closes stale confirms.
  const scopeKey =
    allowed && admin.context
      ? [admin.context.client.baseUrl, admin.context.orgId, admin.context.userId].join("\u0000")
      : null
  const selected =
    scopeKey && assignment?.scope === scopeKey
      ? assignment.people
      : new Map<string, CollabOrgRosterPerson>()
  const query = scopeKey && scopeKey === search?.scope ? search.query : ""
  // Search small rosters in memory. Once a cap is encountered, the server
  // must search the full directory, even if a filtered page fits in memory.
  const pausedOnly = !!scopeKey && pausedScope === scopeKey
  const serverQuery = scopeKey === pagedScope ? query.trim() : ""
  const view: RosterView = useMemo(
    () =>
      scopeKey &&
      scopedView?.scope === scopeKey &&
      scopedView.q === serverQuery &&
      scopedView.paused === pausedOnly
        ? scopedView.view
        : { status: "idle" },
    [scopeKey, scopedView, serverQuery, pausedOnly]
  )
  const action = scopeKey && pendingAction?.scope === scopeKey ? pendingAction : null
  const target = action?.target
  const targetName = target?.displayName || target?.userId || ""
  const transferTarget = scopeKey && transferState?.scope === scopeKey ? transferState.target : null
  const requestAction = (target: CollabOrgRosterPerson, kind: "offboard" | "pause" | "resume") => {
    if (scopeKey) setPendingAction({ scope: scopeKey, target, kind })
  }
  const setTransferTarget = (target: { userId: string; name: string } | null) =>
    setTransferState(target && scopeKey ? { scope: scopeKey, target } : null)

  const latestRef = useRef({ context: admin.context, scopeKey, tMembers })
  useEffect(() => {
    latestRef.current = { context: admin.context, scopeKey, tMembers }
  })

  const load = useCallback(
    async (signal: AbortSignal, askedScope: string, q: string, previous?: CollabOrgRoster) => {
      const context = latestRef.current.context
      if (signal.aborted || !context || latestRef.current.scopeKey !== askedScope) return
      const show = (view: RosterView) => {
        if (!signal.aborted && latestRef.current.scopeKey === askedScope)
          setScopedView({ scope: askedScope, view, q, paused: pausedOnly })
      }
      show(previous ? { status: "ready", roster: previous, more: true } : { status: "loading" })
      try {
        // The cursor follows the raw page, independent of the UI's role/name sort.
        const after = previous?.people.at(-1)?.userId
        const page = await context.client.listOrgRoster(context.orgId, {
          signal,
          ...(q ? { q } : {}),
          ...(pausedOnly ? { pausedOnly } : {}),
          ...(after ? { after } : {}),
        })
        if (signal.aborted || latestRef.current.scopeKey !== askedScope) return
        if (page.truncated) setPagedScope(askedScope)
        const roster = previous ? { ...page, people: [...previous.people, ...page.people] } : page
        show({ status: "ready", roster })
      } catch (cause) {
        if (signal.aborted || latestRef.current.scopeKey !== askedScope) return
        const failure = toMembershipAdminFailure(cause)
        if (previous) {
          show({ status: "ready", roster: previous })
          const { tMembers } = latestRef.current
          const { key, values } = membershipFailureMessage(failure)
          toast.error(tMembers("toast.failed"), { description: tMembers(key, values) })
        } else show({ status: "error", failure })
      }
    },
    [pausedOnly]
  )

  useEffect(() => {
    if (!scopeKey) return
    const controller = new AbortController()
    pageRequest.current = controller
    const start = () => void load(controller.signal, scopeKey, serverQuery)
    const timer = serverQuery ? setTimeout(start, 220) : undefined
    if (!timer) queueMicrotask(start)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [scopeKey, serverQuery, reload, load])

  const people = useMemo(() => {
    if (view.status !== "ready") return []
    const current = view.roster.people
      .map((person) => ({
        ...person,
        seats: person.seats.filter((seat) => isWorkspaceSeatActive(seat, now)),
      }))
      .filter((person) => person.orgRole || person.seats.length)
    const rows = filterRoster(current, query)
    return pausedOnly ? rows.filter((person) => person.pausedAt != null) : rows
  }, [view, query, pausedOnly, now])
  const names = useMemo(() => {
    const byId = new Map<string, string>()
    if (view.status === "ready") {
      for (const person of view.roster.people) {
        byId.set(person.userId, person.displayName || person.userId)
      }
    }
    return byId
  }, [view])
  const workspaceNames = useMemo(() => {
    const byId = new Map<string, string>()
    if (view.status === "ready") {
      for (const person of view.roster.people) {
        for (const seat of person.seats) byId.set(seat.workspaceId, seat.workspaceName)
      }
    }
    return byId
  }, [view])

  const explain = (cause: unknown): string => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return tMembers(key, values)
  }
  const reread = () => {
    setAssignment(null)
    setReload((value) => value + 1)
  }
  const changeOrgRole = async (userId: string, role: OrgRole) => {
    try {
      await admin.changeOrgRole({ userId, role, reason: t("reason.orgRoleChanged") })
      toast.success(tMembers("toast.orgRoleChanged"))
      reread()
    } catch (cause) {
      toast.error(tMembers("toast.failed"), { description: explain(cause) })
    }
  }
  const confirmMemberAction = async () => {
    if (!action) return
    const userId = action.target.userId
    try {
      if (action.kind === "offboard") {
        await admin.offboardFromOrg({ userId, reason: t("reason.offboarded") })
        toast.success(tMembers("toast.offboarded"))
      } else {
        const paused = action.kind === "pause"
        await admin.setOrgMemberPaused({
          userId,
          paused,
          reason: paused ? t("reason.paused") : t("reason.resumed"),
        })
        toast.success(paused ? t("pauseSuccess") : t("resumeSuccess"))
      }
      setPendingAction(null)
      reread()
    } catch (cause) {
      toast.error(tMembers("toast.failed"), { description: explain(cause) })
    }
  }
  const transferOwnership = async (input: {
    toUserId: string
    previousOwnerRole: PreviousOwnerRole
  }) => {
    try {
      await admin.transferOwnership({ ...input, reason: t("reason.ownershipTransferred") })
      toast.success(tMembers("toast.ownershipTransferred"))
      setTransferTarget(null)
      reread()
    } catch (cause) {
      toast.error(tMembers("toast.failed"), { description: explain(cause) })
    }
  }

  const header = (
    <SettingsPageHeader
      icon={<UsersIcon className="size-4" />}
      title={tSection("label")}
      description={tSection("description")}
      actions={
        allowed ? (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => setInviteScope(scopeKey)}>
              {tMembers("invite")}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={reread}
              disabled={view.status === "loading"}
              data-testid="org-people-refresh"
            >
              <RefreshCwIcon aria-hidden className="size-3.5" />
              {t("refresh")}
            </Button>
          </div>
        ) : null
      }
    />
  )

  if (admin.status === "loading") {
    return (
      <div className="flex flex-col gap-4">
        {header}
        <Skeleton className="h-24 w-full" data-testid="org-people-loading" />
      </div>
    )
  }
  if (admin.status === "unavailable") {
    return (
      <div className="flex flex-col gap-4" data-testid="org-people-unavailable">
        {header}
        <SettingsEmptyState
          icon={<UsersIcon />}
          title={t("unavailableTitle")}
          description={tMembers(`unavailable.${admin.reason ?? "not-configured"}`)}
        />
      </div>
    )
  }
  if (!admin.canManageOrg) {
    return (
      <div className="flex flex-col gap-4" data-testid="org-people-not-permitted">
        {header}
        <SettingsEmptyState
          icon={<UsersIcon />}
          title={t("notPermittedTitle")}
          description={t("notPermittedBody")}
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4" data-testid="org-people">
      {header}
      {view.status === "error" ? (
        <SettingsAlert variant="destructive" title={t("loadFailed")}>
          {tMembers(
            membershipFailureMessage(view.failure).key,
            membershipFailureMessage(view.failure).values
          )}
        </SettingsAlert>
      ) : null}
      <SettingsCard
        icon={<UsersIcon className="size-4" />}
        title={t("peopleTitle")}
        description={
          view.status === "ready"
            ? t("peopleCount", { count: view.roster.people.length })
            : undefined
        }
      >
        <div className="flex flex-col gap-3">
          {selected.size ? (
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                disabled={admin.busy}
                onClick={() => setAssignment((current) => current && { ...current, open: true })}
              >
                {t("assignOpen", { count: selected.size })}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setAssignment(null)}>
                {t("assignClear")}
              </Button>
            </div>
          ) : null}
          <div className="relative max-w-sm">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={query}
              onChange={(event) => setSearch({ scope: scopeKey, query: event.target.value })}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              className="h-8 pl-8 text-sm"
              data-testid="org-people-search"
            />
          </div>
          <label className="flex w-fit items-center gap-2 text-xs">
            <Checkbox
              aria-label={t("pausedOnly")}
              checked={pausedOnly}
              onCheckedChange={(checked) => {
                setAssignment(null)
                setPausedScope(checked ? scopeKey : null)
              }}
            />
            {t("pausedOnly")}
          </label>
          {view.status === "ready" && view.roster.truncated ? (
            <p className="text-xs text-muted-foreground" data-testid="org-people-truncated">
              {t("truncated")}
              <Button
                type="button"
                size="sm"
                variant="link"
                disabled={view.more}
                onClick={() => {
                  if (scopeKey && pageRequest.current)
                    void load(pageRequest.current.signal, scopeKey, serverQuery, view.roster)
                }}
              >
                {t("loadMore")}
              </Button>
            </p>
          ) : null}
          {view.status !== "ready" ? (
            view.status === "error" ? null : (
              <Skeleton className="h-16 w-full" data-testid="org-people-roster-loading" />
            )
          ) : people.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="org-people-empty">
              {query.trim() ? t("noMatches") : pausedOnly ? t("noPaused") : t("empty")}
            </p>
          ) : (
            <ul className="flex flex-col divide-y">
              {people.map((person) => {
                const isSelf = admin.selfUserIds.includes(person.userId)
                const standing = standingOf(person)
                const paused = person.pausedAt != null
                const choices =
                  isSelf || standing === "guest"
                    ? { roles: [] as OrgRole[], mayRemove: false }
                    : orgRoleChoices(admin.authority, standing)
                const name = person.displayName || person.userId
                return (
                  <li
                    key={person.userId}
                    className="flex flex-col gap-1.5 py-2.5 text-sm"
                    data-testid={`org-person-${person.userId}`}
                  >
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      {!isSelf && !paused && person.orgRole && scopeKey ? (
                        <Checkbox
                          aria-label={t("assignPerson", { name })}
                          checked={selected.has(person.userId)}
                          onCheckedChange={(checked) => {
                            const next = new Map(selected)
                            if (checked) next.set(person.userId, person)
                            else next.delete(person.userId)
                            setAssignment({ scope: scopeKey, people: next, open: false })
                          }}
                        />
                      ) : null}
                      <span className="min-w-24 flex-1 truncate font-medium" title={person.userId}>
                        {name}
                      </span>
                      {isSelf ? <Badge variant="secondary">{tMembers("you")}</Badge> : null}
                      {person.pausedAt != null ? (
                        <Badge variant="secondary">
                          {t("pausedSince", { date: format.dateTime(new Date(person.pausedAt)) })}
                        </Badge>
                      ) : null}
                      {!paused && choices.roles.length > 1 ? (
                        <Select
                          value={standing}
                          onValueChange={(value) =>
                            void changeOrgRole(person.userId, value as OrgRole)
                          }
                          disabled={admin.busy}
                        >
                          <SelectTrigger
                            size="sm"
                            className="h-7 w-36 text-xs"
                            aria-label={tMembers("orgRoleAria")}
                            data-testid={`org-person-role-${person.userId}`}
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {choices.roles.map((role) => (
                              <SelectItem key={role} value={role}>
                                {tMembers(`orgRole.${role}`)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      ) : (
                        <Badge
                          variant={standing === "guest" ? "secondary" : "outline"}
                          data-testid={`org-person-standing-${person.userId}`}
                        >
                          {standing === "guest"
                            ? tMembers("guest")
                            : tMembers(`orgRole.${standing}`)}
                        </Badge>
                      )}
                      {person.pausedByDirectory ? (
                        <span className="text-xs text-muted-foreground">
                          {t("directoryPaused")}
                        </span>
                      ) : choices.mayRemove && standing !== "owner" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={admin.busy}
                          aria-label={
                            paused ? t("resumeMember", { name }) : t("pauseMember", { name })
                          }
                          onClick={() => requestAction(person, paused ? "resume" : "pause")}
                        >
                          {paused ? t("resume") : t("pause")}
                        </Button>
                      ) : null}
                      {!isSelf &&
                      !paused &&
                      standing !== "guest" &&
                      standing !== "owner" &&
                      admin.canTransferOwnership ? (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="size-7"
                          disabled={admin.busy}
                          title={tMembers("transfer.action")}
                          aria-label={tMembers("transfer.action")}
                          onClick={() => setTransferTarget({ userId: person.userId, name })}
                          data-testid={`org-person-transfer-${person.userId}`}
                        >
                          <CrownIcon aria-hidden className="size-3.5" />
                        </Button>
                      ) : null}
                      {choices.mayRemove ? (
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="size-7 text-destructive"
                          disabled={admin.busy}
                          title={tMembers("offboard")}
                          aria-label={tMembers("offboard")}
                          onClick={() => requestAction(person, "offboard")}
                          data-testid={`org-person-offboard-${person.userId}`}
                        >
                          <UserXIcon aria-hidden className="size-3.5" />
                        </Button>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {person.seats.length === 0 ? (
                        <span data-testid={`org-person-no-seats-${person.userId}`}>
                          {t("noSeats")}
                        </span>
                      ) : (
                        person.seats.map((seat) => (
                          <Badge
                            key={seat.workspaceId}
                            variant="outline"
                            className="font-normal"
                            title={seat.workspaceId}
                          >
                            {t("seat", {
                              workspace: seat.workspaceName || seat.workspaceId,
                              role: tMembers(`role.${seat.role}`),
                            })}
                            {seat.expiresAt
                              ? ` · ${tMembers("seatEnds", {
                                  date: format.dateTime(new Date(seat.expiresAt), {
                                    dateStyle: "medium",
                                  }),
                                })}`
                              : null}
                          </Badge>
                        ))
                      )}
                      {person.ownedConversations > 0 ? (
                        <span
                          className="flex items-center gap-1"
                          data-testid={`org-person-owned-${person.userId}`}
                        >
                          <MessagesSquareIcon aria-hidden className="size-3" />
                          {t("ownedConversations", { count: person.ownedConversations })}
                        </span>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </SettingsCard>
      {admin.context && scopeKey ? (
        <DirectoryReconciliation
          key={`directory-${scopeKey}`}
          context={admin.context}
          onApplied={reread}
        />
      ) : null}
      {offboardingQuarantine ? <OffboardingQuarantinePanel {...offboardingQuarantine} /> : null}
      {view.status === "ready" && view.roster.pendingHandovers.length > 0 ? (
        <SettingsCard
          icon={<MessagesSquareIcon className="size-4" />}
          title={t("handoversTitle", { count: view.roster.pendingHandovers.length })}
          description={t("handoversBody")}
        >
          <div data-testid="org-people-handovers">
            {admin.context ? (
              <SessionHandoverList
                key={scopeKey}
                context={admin.context}
                rows={view.roster.pendingHandovers}
                onChange={reread}
                label={(session) => (
                  <>
                    <span className="font-medium">
                      {workspaceNames.get(session.workspaceId) ?? session.workspaceId}
                    </span>
                    <span className="text-muted-foreground">
                      {t("handoverRow", {
                        creator: names.get(session.createdByUserId) ?? session.createdByUserId,
                        members: session.memberCount,
                      })}
                    </span>
                  </>
                )}
              />
            ) : null}
          </div>
        </SettingsCard>
      ) : null}
      {assignment?.open && selected.size > 0 && admin.context ? (
        <AssignmentDialog
          key={`assign-${scopeKey}`}
          admin={admin}
          context={admin.context}
          people={selected}
          onClose={(complete) =>
            complete ? reread() : setAssignment({ ...assignment, open: false })
          }
        />
      ) : null}
      <WorkspaceInviteDialog
        key={scopeKey}
        admin={{ ...admin, canManageWorkspace: false }}
        open={!!scopeKey && inviteScope === scopeKey}
        onOpenChange={(open) => setInviteScope(open ? scopeKey : null)}
        onIssued={() => setInvites((count) => count + 1)}
      />
      <WorkspaceInvitations admin={admin} reloadKey={invites + reload} />
      <WorkspaceMembershipAudit admin={admin} reloadKey={invites + reload} />
      <TransferOwnershipDialog
        target={transferTarget}
        busy={admin.busy}
        onCancel={() => setTransferTarget(null)}
        onConfirm={(input) => void transferOwnership(input)}
      />
      <AlertDialog
        open={action !== null}
        onOpenChange={(open) => !open && !admin.busy && setPendingAction(null)}
      >
        <AlertDialogContent data-testid="org-person-offboard-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {action?.kind === "pause"
                ? t("pauseMember", { name: targetName })
                : action?.kind === "resume"
                  ? t("resumeMember", { name: targetName })
                  : tMembers("confirmOffboardTitle", { name: targetName })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {action?.kind === "pause"
                ? t("pauseBody")
                : action?.kind === "resume"
                  ? t("resumeBody")
                  : tMembers("confirmOffboardBody")}
              {action?.kind !== "resume" && target && target.ownedConversations > 0
                ? ` ${t("offboardHandsOn", { count: target.ownedConversations })}`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={admin.busy}>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className={
                action?.kind === "offboard"
                  ? "bg-destructive text-white hover:bg-destructive/90"
                  : undefined
              }
              disabled={admin.busy}
              onClick={(event) => {
                event.preventDefault()
                void confirmMemberAction()
              }}
              data-testid="org-person-offboard-confirm-action"
            >
              {action?.kind === "offboard"
                ? tMembers("offboard")
                : action?.kind === "resume"
                  ? t("resume")
                  : t("pause")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function AssignmentDialog({
  admin,
  context,
  people,
  onClose,
}: {
  admin: MembershipAdminState
  context: NonNullable<MembershipAdminState["context"]>
  people: Map<string, CollabOrgRosterPerson>
  onClose: (complete: boolean) => void
}) {
  const t = useTranslations("organization.people")
  const tMembers = useTranslations("workspace.members")
  const common = useTranslations("common")
  const format = useFormatter()
  const [workspaces, setWorkspaces] = useState<CollabWorkspace[] | null>(null)
  const [chosen, setChosen] = useState<string[]>([])
  const [error, setError] = useState<MembershipAdminFailure | null>(null)
  const [results, setResults] = useState<SeatAssignmentResult[] | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    void context.client.listWorkspaces(context.orgId, { signal }).then(
      (rows) => {
        if (!signal.aborted)
          setWorkspaces(rows.filter((row) => sharedWorkspaceStateOf(row) === "active"))
      },
      (cause) => {
        if (!signal.aborted) setError(toMembershipAdminFailure(cause))
      }
    )
    return () => controller.abort()
  }, [context])
  const describe = (cause: MembershipAdminFailure) => {
    const { key, values } = membershipFailureMessage(cause)
    return tMembers(key, values)
  }
  const assign = async () => {
    try {
      setResults(
        await admin.assignWorkspaceSeats({
          people: [...people.values()],
          workspaceIds: chosen,
          reason: t("reason.assigned"),
        })
      )
    } catch (cause) {
      setError(toMembershipAdminFailure(cause))
    }
  }
  const names = new Map(workspaces?.map((row) => [row.id, row.name]))
  const selectedNames = [...people.values()].map((person) => person.displayName || person.userId)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !admin.busy) onClose(!!results)
      }}
    >
      <DialogContent className="max-h-[85dvh] overflow-y-auto">
        <DialogTitle>{t("assignOpen", { count: people.size })}</DialogTitle>
        <DialogDescription>
          {t("assignHint", { names: selectedNames.join(", ") })}
        </DialogDescription>
        {error ? (
          <p role="alert" className="text-destructive">
            {describe(error)}
          </p>
        ) : null}
        {results ? (
          <ul className="flex flex-col gap-2 text-sm">
            {results.map((result) => {
              const person = people.get(result.userId)!
              const args = {
                person: person.displayName || person.userId,
                workspace: names.get(result.workspaceId) || result.workspaceId,
              }
              const existing = person.seats.find((seat) => seat.workspaceId === result.workspaceId)
              return (
                <li key={JSON.stringify([result.userId, result.workspaceId])}>
                  {result.status === "failed" ? (
                    <span className="text-destructive">
                      {t("assignFailure", {
                        ...args,
                        message: describe(toMembershipAdminFailure(result.cause)),
                      })}
                    </span>
                  ) : result.status === "existing" && existing ? (
                    t("assignExisting", {
                      ...args,
                      role: tMembers(`role.${existing.role}`),
                      term: existing.expiresAt
                        ? tMembers("seatEnds", {
                            date: format.dateTime(new Date(existing.expiresAt), {
                              dateStyle: "medium",
                            }),
                          })
                        : tMembers("inviteDialog.seatTermNone"),
                    })
                  ) : (
                    t("assignSuccess", args)
                  )}
                </li>
              )
            })}
          </ul>
        ) : workspaces ? (
          workspaces.length ? (
            <div className="flex flex-col gap-2">
              {workspaces.map((row) => (
                <label key={row.id} className="flex items-center gap-2 text-sm">
                  <Checkbox
                    aria-label={row.name || row.id}
                    disabled={admin.busy}
                    checked={chosen.includes(row.id)}
                    onCheckedChange={(checked) =>
                      setChosen((previous) =>
                        checked ? [...previous, row.id] : previous.filter((id) => id !== row.id)
                      )
                    }
                  />
                  {row.name || row.id}
                </label>
              ))}
            </div>
          ) : (
            <p>{t("assignEmpty")}</p>
          )
        ) : !error ? (
          <Skeleton className="h-16" />
        ) : null}
        <DialogFooter>
          <Button variant="outline" disabled={admin.busy} onClick={() => onClose(!!results)}>
            {results ? tMembers("inviteDialog.done") : common("cancel")}
          </Button>
          {!results ? (
            <Button disabled={!chosen.length || admin.busy} onClick={() => void assign()}>
              {t("assignConfirm")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function DirectoryReconciliation({
  context,
  onApplied,
}: {
  context: CurrentCollabContext
  onApplied: () => void
}) {
  const t = useTranslations("organization.people")
  const roles = useTranslations("workspace.members")
  const [review, setReview] = useState<DirectoryReview>()
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<string>()
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const check = async (plan?: string) => {
    setPending(true)
    setOutcome(undefined)
    try {
      const result = await context.client.reviewDirectory(context.orgId, plan)
      if (!mounted.current) return
      if (plan && result.configured) {
        setReview(undefined)
        setOutcome(t("directory.applied", { count: result.changes.length }))
        onApplied()
      } else setReview(result)
    } catch (error) {
      setReview(undefined)
      const reason = error instanceof CollabError ? error.reason : undefined
      setOutcome(
        reason === "manual_pause"
          ? t("directory.paused")
          : reason === "manual_seat_conflict"
            ? t("directory.manual")
            : reason === "protected_directory_member"
              ? t("directory.protected")
              : reason === "directory_plan_changed"
                ? t("directory.changed")
                : t("directory.failed")
      )
    } finally {
      if (mounted.current) setPending(false)
    }
  }
  return (
    <SettingsCard title={t("directory.title")} description={t("directory.description")}>
      <div className="flex flex-col items-start gap-2 text-sm">
        <Button size="sm" variant="outline" disabled={pending} onClick={() => void check()}>
          {t("directory.preview")}
        </Button>
        {outcome ? <p role="status">{outcome}</p> : null}
        {review && !review.configured ? <p role="status">{t("directory.disabled")}</p> : null}
        {review?.configured ? (
          <>
            <p role="status">
              {t("directory.report", {
                users: review.users,
                groups: review.groups,
                count: review.changes.length,
              })}
            </p>
            {review.unmapped.length ? (
              <p>{t("directory.unmapped", { groups: review.unmapped.join(", ") })}</p>
            ) : null}
            {review.mappingChanges ? (
              <p>{t("directory.mappingChanges", { count: review.mappingChanges })}</p>
            ) : null}
            {review.changes.length || review.mappingChanges ? (
              <>
                <ul className="max-h-56 w-full overflow-auto break-words">
                  {review.changes.map((item) => (
                    <li key={item.user} className="py-1">
                      {item.user} · {t(`directory.operation.${item.operation}`)}
                      {Object.entries(item.updates).map(([workspace, role]) => (
                        <div className="pl-3" key={workspace}>
                          {workspace} · {role ? roles(`role.${role}`) : t("directory.remove")}
                        </div>
                      ))}
                    </li>
                  ))}
                </ul>
                <Button size="sm" disabled={pending} onClick={() => void check(review.plan)}>
                  {t("directory.apply")}
                </Button>
              </>
            ) : null}
          </>
        ) : null}
      </div>
    </SettingsCard>
  )
}

export default OrganizationPeopleSection
