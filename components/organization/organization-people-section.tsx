"use client"

/**
 * Settings → Organization people (F04, ADR-0149 §4).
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
import { useFormatter, useTranslations } from "next-intl"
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
import type { CollabOrgRoster, CollabOrgRosterPerson } from "@/lib/collab/client"
import type { OrgRole } from "@/types/identity"

/** Org role first, guests last, then by name: the order an admin scans in. */
const STANDING_ORDER: Record<string, number> = { owner: 0, admin: 1, member: 2, guest: 3 }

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
  | { status: "ready"; roster: CollabOrgRoster }
  | { status: "error"; failure: MembershipAdminFailure }

export interface OrganizationPeopleSectionProps {
  /** Test seam for the admin hook. Production passes nothing. */
  adminDeps?: UseMembershipAdminDeps
}

export function OrganizationPeopleSection({ adminDeps }: OrganizationPeopleSectionProps = {}) {
  const t = useTranslations("organization.people")
  const tSection = useTranslations("organization.settingsSection.people")
  const tMembers = useTranslations("workspace.members")
  const tCommon = useTranslations("common")
  const format = useFormatter()
  const admin = useMembershipAdmin(null, adminDeps)
  const [scopedView, setScopedView] = useState<{ scope: string; view: RosterView } | null>(null)
  const [query, setQuery] = useState("")
  const [reload, setReload] = useState(0)
  const [offboardState, setOffboardState] = useState<{
    scope: string
    target: CollabOrgRosterPerson
  } | null>(null)
  const [transferState, setTransferState] = useState<{
    scope: string
    target: { userId: string; name: string }
  } | null>(null)

  const allowed = admin.status === "ready" && admin.canManageOrg && admin.context !== null
  // Bind roster data and destructive dialogs to (baseUrl, orgId, userId) so switching
  // orgs, users or servers immediately hides stale rows and closes stale confirms (F17).
  const scopeKey =
    allowed && admin.context
      ? [admin.context.client.baseUrl, admin.context.orgId, admin.context.userId].join("\u0000")
      : null
  const view: RosterView = useMemo(
    () => (scopeKey && scopedView?.scope === scopeKey ? scopedView.view : { status: "idle" }),
    [scopeKey, scopedView]
  )
  const offboardTarget = scopeKey && offboardState?.scope === scopeKey ? offboardState.target : null
  const transferTarget = scopeKey && transferState?.scope === scopeKey ? transferState.target : null
  const setOffboardTarget = (target: CollabOrgRosterPerson | null) =>
    setOffboardState(target && scopeKey ? { scope: scopeKey, target } : null)
  const setTransferTarget = (target: { userId: string; name: string } | null) =>
    setTransferState(target && scopeKey ? { scope: scopeKey, target } : null)

  const latestRef = useRef({ context: admin.context, scopeKey })
  useEffect(() => {
    latestRef.current = { context: admin.context, scopeKey }
  })

  const load = useCallback(async (signal: AbortSignal, askedScope: string) => {
    const context = latestRef.current.context
    if (!context || latestRef.current.scopeKey !== askedScope) return
    setScopedView({ scope: askedScope, view: { status: "loading" } })
    try {
      const roster = await context.client.listOrgRoster(context.orgId, { signal })
      if (!signal.aborted && latestRef.current.scopeKey === askedScope) {
        setScopedView({ scope: askedScope, view: { status: "ready", roster } })
      }
    } catch (cause) {
      if (!signal.aborted && latestRef.current.scopeKey === askedScope) {
        setScopedView({
          scope: askedScope,
          view: { status: "error", failure: toMembershipAdminFailure(cause) },
        })
      }
    }
  }, [])

  useEffect(() => {
    if (!scopeKey) return
    const controller = new AbortController()
    queueMicrotask(() => void load(controller.signal, scopeKey))
    return () => controller.abort()
  }, [scopeKey, reload, load])

  const people = useMemo(
    () => (view.status === "ready" ? filterRoster(view.roster.people, query) : []),
    [view, query]
  )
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
  const reread = () => setReload((value) => value + 1)
  const changeOrgRole = async (userId: string, role: OrgRole) => {
    try {
      await admin.changeOrgRole({ userId, role, reason: t("reason.orgRoleChanged") })
      toast.success(tMembers("toast.orgRoleChanged"))
      reread()
    } catch (cause) {
      toast.error(tMembers("toast.failed"), { description: explain(cause) })
    }
  }
  const offboard = async (userId: string) => {
    try {
      await admin.offboardFromOrg({ userId, reason: t("reason.offboarded") })
      toast.success(tMembers("toast.offboarded"))
      setOffboardTarget(null)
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
          <div className="relative max-w-sm">
            <SearchIcon
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("searchPlaceholder")}
              aria-label={t("searchPlaceholder")}
              className="h-8 pl-8 text-sm"
              data-testid="org-people-search"
            />
          </div>
          {view.status === "ready" && view.roster.truncated ? (
            <p className="text-xs text-muted-foreground" data-testid="org-people-truncated">
              {t("truncated")}
            </p>
          ) : null}
          {view.status !== "ready" ? (
            view.status === "error" ? null : (
              <Skeleton className="h-16 w-full" data-testid="org-people-roster-loading" />
            )
          ) : people.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="org-people-empty">
              {query.trim() ? t("noMatches") : t("empty")}
            </p>
          ) : (
            <ul className="flex flex-col divide-y">
              {people.map((person) => {
                const isSelf = admin.selfUserIds.includes(person.userId)
                const standing = standingOf(person)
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
                      <span className="min-w-24 flex-1 truncate font-medium" title={person.userId}>
                        {name}
                      </span>
                      {isSelf ? <Badge variant="secondary">{tMembers("you")}</Badge> : null}
                      {choices.roles.length > 1 ? (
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
                      {!isSelf &&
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
                          onClick={() => setOffboardTarget(person)}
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
      {view.status === "ready" && view.roster.pendingHandovers.length > 0 ? (
        <SettingsCard
          icon={<MessagesSquareIcon className="size-4" />}
          title={t("handoversTitle", { count: view.roster.pendingHandovers.length })}
          description={t("handoversBody")}
        >
          <ul className="flex flex-col gap-1.5 text-xs" data-testid="org-people-handovers">
            {view.roster.pendingHandovers.map((session) => (
              <li key={session.sessionId} className="flex flex-wrap items-center gap-2">
                <span className="font-medium">
                  {workspaceNames.get(session.workspaceId) ?? session.workspaceId}
                </span>
                <span className="text-muted-foreground">
                  {t("handoverRow", {
                    creator: names.get(session.createdByUserId) ?? session.createdByUserId,
                    members: session.memberCount,
                  })}
                </span>
              </li>
            ))}
          </ul>
        </SettingsCard>
      ) : null}
      <TransferOwnershipDialog
        target={transferTarget}
        busy={admin.busy}
        onCancel={() => setTransferTarget(null)}
        onConfirm={(input) => void transferOwnership(input)}
      />
      <AlertDialog
        open={offboardTarget !== null}
        onOpenChange={(open) => !open && setOffboardTarget(null)}
      >
        <AlertDialogContent data-testid="org-person-offboard-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {tMembers("confirmOffboardTitle", {
                name: offboardTarget?.displayName || offboardTarget?.userId || "",
              })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {tMembers("confirmOffboardBody")}
              {offboardTarget && offboardTarget.ownedConversations > 0
                ? ` ${t("offboardHandsOn", { count: offboardTarget.ownedConversations })}`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              disabled={admin.busy}
              onClick={() => {
                if (offboardTarget) void offboard(offboardTarget.userId)
              }}
              data-testid="org-person-offboard-confirm-action"
            >
              {tMembers("offboard")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default OrganizationPeopleSection
