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
 * conversations already waiting for a new owner are a list of their own, so a
 * search for a person never reads them.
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
  ShieldQuestionIcon,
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
import { AccessReviews } from "@/components/workspace/access-reviews"
import { impactPending, StandingImpact } from "@/components/workspace/standing-impact"
import { WorkspaceAccessRequests } from "@/components/workspace/workspace-access-requests"
import { WorkspaceOwnerlessSessions } from "@/components/workspace/workspace-ownerless-sessions"
import { useCollabAccessSignal } from "@/hooks/collab/use-collab-access-signal"
import { useMemberResources } from "@/hooks/collab/use-member-resources"
import { AccessExplanationDialog } from "./access-explanation-dialog"
import { SeatAssignmentDialog } from "./seat-assignment-dialog"
import { DeparturesPanel } from "./departures-panel"
import { ExecutionCapacityPanel } from "./execution-capacity-panel"
import { Checkbox } from "@/components/ui/checkbox"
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
  type MembershipAdminFailure,
  type UseMembershipAdminDeps,
} from "@/hooks/workspace/use-membership-admin"
import { orgRoleChoices } from "@/lib/collab/capabilities"
import {
  CollabError,
  type DirectoryReview,
  type CollabOrgRoster,
  type CollabOrgRosterPerson,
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

/** Changes that show in the people list: who is seated where, and what it is called. */
const SHOWN_HERE: ReadonlySet<string> = new Set(["membership", "workspace"])

type RosterView =
  | { status: "idle" | "loading" }
  | {
      status: "ready"
      roster: CollabOrgRoster
      /** The next page is on its way. */
      more?: boolean
      /** The last re-read failed; the rows are from before it. */
      stale?: MembershipAdminFailure
    }
  | { status: "error"; failure: MembershipAdminFailure }

/** Props for {@link OrganizationPeopleSection}. */
export interface OrganizationPeopleSectionProps {
  /** Test seam for the admin hook. Production passes nothing. */
  adminDeps?: UseMembershipAdminDeps
}

/** Settings section for viewing the organization roster, managing org roles, pausing or offboarding members, and reconciling directory state. */
export function OrganizationPeopleSection({ adminDeps }: OrganizationPeopleSectionProps = {}) {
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
    /** Name by user id. */
    people: Map<string, string>
    open: boolean
  } | null>(null)
  const [explained, setExplained] = useState<{
    scope: string
    person: { userId: string; name: string }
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
  // Selected by id, across searches and pages. Whoever the latest roster shows
  // as gone from the organization or paused drops out of the selection; whoever
  // it does not reach stays as they were picked.
  const selected = useMemo(() => {
    const kept = new Map<string, string>()
    if (!scopeKey || assignment?.scope !== scopeKey) return kept
    const roster = view.status === "ready" ? view.roster : null
    const current = new Map(roster?.people.map((person) => [person.userId, person]))
    const reachesEverybody = roster !== null && !roster.truncated && !serverQuery && !pausedOnly
    for (const [userId, name] of assignment.people) {
      const person = current.get(userId)
      if (person ? !person.orgRole || person.pausedAt != null : reachesEverybody) continue
      kept.set(userId, person?.displayName || name)
    }
    return kept
  }, [scopeKey, assignment, view, serverQuery, pausedOnly])
  const action = scopeKey && pendingAction?.scope === scopeKey ? pendingAction : null
  const target = action?.target
  const targetName = target?.displayName || target?.userId || ""
  const impact = useMemberResources(admin.context, target?.userId ?? null)
  const transferTarget = scopeKey && transferState?.scope === scopeKey ? transferState.target : null
  const requestAction = (target: CollabOrgRosterPerson, kind: "offboard" | "pause" | "resume") => {
    if (scopeKey) setPendingAction({ scope: scopeKey, target, kind })
  }
  const setTransferTarget = (target: { userId: string; name: string } | null) =>
    setTransferState(target && scopeKey ? { scope: scopeKey, target } : null)

  const latestRef = useRef({ context: admin.context, scopeKey, tMembers, view })
  useEffect(() => {
    latestRef.current = { context: admin.context, scopeKey, tMembers, view }
  })

  /**
   * `more` appends the next page to `shown`; otherwise the list is read from
   * the top, as deep as `shown` reached, and replaces it in one step.
   */
  const load = useCallback(
    async (
      signal: AbortSignal,
      askedScope: string,
      q: string,
      shown: Extract<RosterView, { status: "ready" }> | null,
      more = false
    ) => {
      const context = latestRef.current.context
      const current = () => !signal.aborted && latestRef.current.scopeKey === askedScope
      if (!context || !current()) return
      const show = (view: RosterView) => {
        if (current()) setScopedView({ scope: askedScope, view, q, paused: pausedOnly })
      }
      if (!shown) show({ status: "loading" })
      else if (more) show({ ...shown, more })
      try {
        const kept = more && shown ? shown.roster.people : []
        const people = [...kept]
        // A page asked for when a re-read overtook it is still owed.
        const depth = shown ? shown.roster.people.length + (more || shown.more ? 1 : 0) : 1
        let page: CollabOrgRoster
        do {
          // The cursor follows the raw page, independent of the UI's role/name sort.
          const after = people.at(-1)?.userId
          page = await context.client.listOrgRoster(context.orgId, {
            signal,
            ...(q ? { q } : {}),
            ...(pausedOnly ? { pausedOnly } : {}),
            ...(after ? { after } : {}),
          })
          if (!current()) return
          people.push(...page.people)
        } while (page.truncated && people.length < depth)
        if (page.truncated) setPagedScope(askedScope)
        show({ status: "ready", roster: { ...page, people } })
      } catch (cause) {
        if (!current()) return
        const failure = toMembershipAdminFailure(cause)
        if (!shown) show({ status: "error", failure })
        else if (more) {
          show({ ...shown, more: false })
          const { tMembers } = latestRef.current
          const { key, values } = membershipFailureMessage(failure)
          toast.error(tMembers("toast.failed"), { description: tMembers(key, values) })
        } else show({ ...shown, more: false, stale: failure })
      }
    },
    [pausedOnly]
  )

  useEffect(() => {
    if (!scopeKey) return
    const controller = new AbortController()
    pageRequest.current = controller
    // `view` answers this very search or is idle, so a re-read keeps what is
    // on screen until the new rows replace it.
    const start = () => {
      const { view } = latestRef.current
      void load(controller.signal, scopeKey, serverQuery, view.status === "ready" ? view : null)
    }
    const timer = serverQuery ? setTimeout(start, 220) : undefined
    if (!timer) queueMicrotask(start)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [scopeKey, serverQuery, reload, load])
  // Another administrator's change: the same rows again, in place.
  useCollabAccessSignal((signals) => {
    if (signals.some((signal) => signal.reason === "gap" || SHOWN_HERE.has(signal.entity))) {
      setReload((value) => value + 1)
    }
  }, scopeKey !== null)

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
      {view.status === "ready" && view.stale ? (
        <SettingsAlert title={t("refreshFailed")}>
          {tMembers(
            membershipFailureMessage(view.stale).key,
            membershipFailureMessage(view.stale).values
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
                    void load(pageRequest.current.signal, scopeKey, serverQuery, view, true)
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
                            if (checked) next.set(person.userId, name)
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
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="size-7"
                        title={t("explainAccess", { name })}
                        aria-label={t("explainAccess", { name })}
                        onClick={() =>
                          scopeKey &&
                          setExplained({ scope: scopeKey, person: { userId: person.userId, name } })
                        }
                        data-testid={`org-person-explain-${person.userId}`}
                      >
                        <ShieldQuestionIcon aria-hidden className="size-3.5" />
                      </Button>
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
      {admin.context && scopeKey ? (
        <>
          <DeparturesPanel key={`departures-${scopeKey}`} context={admin.context} now={now} />
          <ExecutionCapacityPanel key={`capacity-${scopeKey}`} context={admin.context} />
        </>
      ) : null}
      <AccessReviews
        key={`reviews-${scopeKey}`}
        admin={admin}
        workspaceName={(id) => workspaceNames.get(id) ?? id}
        onExplain={(person) => scopeKey && setExplained({ scope: scopeKey, person })}
        onChanged={reread}
      />
      <WorkspaceAccessRequests
        key={`requests-${scopeKey}`}
        admin={admin}
        workspaceName={(id) => workspaceNames.get(id) ?? id}
        onReviewed={reread}
      />
      <WorkspaceOwnerlessSessions
        admin={admin}
        workspaceId={null}
        workspaceName={(id) => workspaceNames.get(id) ?? id}
        personName={(id) => names.get(id) ?? id}
        reloadKey={reload}
        onReclaimed={reread}
      />
      {assignment?.open && selected.size > 0 && admin.context ? (
        <SeatAssignmentDialog
          key={`assign-${scopeKey}`}
          admin={admin}
          context={admin.context}
          people={selected}
          onClose={(complete) =>
            complete ? reread() : setAssignment({ ...assignment, open: false })
          }
        />
      ) : null}
      {explained && explained.scope === scopeKey && admin.context ? (
        <AccessExplanationDialog
          key={explained.person.userId}
          context={admin.context}
          person={explained.person}
          onClose={() => setExplained(null)}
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
          {action ? <StandingImpact answer={impact} restoring={action.kind === "resume"} /> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={admin.busy}>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className={
                action?.kind === "offboard"
                  ? "bg-destructive text-white hover:bg-destructive/90"
                  : undefined
              }
              disabled={admin.busy || impactPending(impact)}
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
              <div data-testid="directory-mapping-changes">
                <p>{t("directory.mappingChanges", { count: review.mappingChanges })}</p>
                <ul className="max-h-56 overflow-auto break-words">
                  {review.mappingDetails.map((item) => (
                    <li key={JSON.stringify([item.groupId, item.workspaceId])}>
                      {t("directory.mappingDetail", {
                        group: item.groupName || item.groupId,
                        workspace: item.workspaceName ?? item.workspaceId,
                        from: item.oldRole
                          ? roles(`role.${item.oldRole}`)
                          : t("directory.noMapping"),
                        to: item.newRole ? roles(`role.${item.newRole}`) : t("directory.noMapping"),
                      })}
                    </li>
                  ))}
                </ul>
              </div>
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
                {review.changes.some((item) => item.operation === "pause") ? (
                  <p className="text-muted-foreground">{t("directory.pauseEffects")}</p>
                ) : null}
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
