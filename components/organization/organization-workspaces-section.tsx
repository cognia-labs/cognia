"use client"

/**
 * Settings → Shared workspaces (ADR-0149 §4).
 *
 * The org's owners and admins create a shared workspace, rename it, archive
 * it (it stays readable; every write is refused), restore it, and retire it
 * (readable until its grace period ends, then its content is purged). The
 * server decides each step: the controls follow the lifecycle it publishes
 * (`workspaceActionsFor`) and a refusal says why. Nothing here stores
 * workspaces; every change re-reads the list and refreshes the mirror the
 * switcher and the shared view read.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import { toast } from "sonner"
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  FolderKanbanIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react"

import {
  SettingsAlert,
  SettingsCard,
  SettingsEmptyState,
  SettingsPageHeader,
} from "@/components/settings/common/settings-section"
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { WorkspaceMembers } from "@/components/workspace/workspace-members"
import { WorkspaceActivity } from "@/components/workspace/workspace-activity"
import { isWorkspaceSeatActive, WORKSPACE_ROLES, type WorkspaceRole } from "@/types/identity"
import { Label } from "@/components/ui/label"
import { Skeleton } from "@/components/ui/skeleton"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  useMembershipAdmin,
  type MembershipAdminFailure,
  type UseMembershipAdminDeps,
} from "@/hooks/workspace/use-membership-admin"
import type { CollabWorkspace, CollabWorkspaceState } from "@/lib/collab/client"
import { sharedWorkspaceStateOf, SHARED_WORKSPACE_STATES } from "@/lib/collab/shared-workspaces"

/** The server's limit on a workspace name, in characters. */
export const MAX_SHARED_WORKSPACE_NAME = 120

/** Lifecycle management action available on an organization shared workspace. */
export type SharedWorkspaceAction = "rename" | "archive" | "retire" | "restore"

/**
 * What the lifecycle allows from a state: a rename and an archive only while
 * active, a retire from active or archived, a restore from either before the
 * purge.
 */
export function workspaceActionsFor(state: CollabWorkspaceState): SharedWorkspaceAction[] {
  switch (state) {
    case "active":
      return ["rename", "archive", "retire"]
    case "archived":
      return ["restore", "retire"]
    case "retired":
      return ["restore"]
  }
}

const STATE_ORDER: Record<CollabWorkspaceState, number> = { active: 0, archived: 1, retired: 2 }

/** Active first, then archived, then retired; each by name. */
export function orderSharedWorkspaces(
  workspaces: readonly CollabWorkspace[]
): Array<CollabWorkspace & { state: CollabWorkspaceState }> {
  return workspaces
    .map((workspace) => ({ ...workspace, state: sharedWorkspaceStateOf(workspace) }))
    .sort(
      (left, right) =>
        STATE_ORDER[left.state] - STATE_ORDER[right.state] ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id)
    )
}

/** A trimmed name the server takes, or `null`. */
export function validWorkspaceName(raw: string): string | null {
  const name = raw.trim()
  if (!name || [...name].length > MAX_SHARED_WORKSPACE_NAME) return null
  if (/[\u0000-\u001f\u007f]/.test(name)) return null
  return name
}

type SeatHolder = { name: string; role: WorkspaceRole; expiresAt?: number }
type Filters = { term: string; state: string; person: string; role: string }
const DEFAULT_FILTERS: Filters = { term: "", state: "all", person: "", role: "all" }

type ListView =
  | { status: "idle" | "loading" }
  | { status: "ready"; workspaces: CollabWorkspace[] }
  | { status: "error"; failure: MembershipAdminFailure }

type NameDialog = { mode: "create" } | { mode: "rename"; workspace: CollabWorkspace }

const STATE_FOR: Record<Exclude<SharedWorkspaceAction, "rename">, CollabWorkspaceState> = {
  archive: "archived",
  retire: "retired",
  restore: "active",
}

/** Props for {@link OrganizationWorkspacesSection}. */
export interface OrganizationWorkspacesSectionProps {
  /** Test seam for the admin hook. Production passes nothing. */
  adminDeps?: UseMembershipAdminDeps
}

/** Settings section for creating, filtering, renaming, archiving, restoring, and retiring organization shared workspaces. */
export function OrganizationWorkspacesSection({
  adminDeps,
}: OrganizationWorkspacesSectionProps = {}) {
  const t = useTranslations("organization.workspaces")
  const tSection = useTranslations("organization.settingsSection.workspaces")
  const tMembers = useTranslations("workspace.members")
  const tCommon = useTranslations("common")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 }).getTime()
  const admin = useMembershipAdmin(null, adminDeps)
  const [scopedView, setScopedView] = useState<{ scope: string; view: ListView } | null>(null)
  const [filterView, setFilterView] = useState<{ scope: string | null; filters: Filters } | null>(
    null
  )
  const [holders, setHolders] = useState<{
    key: string
    rows?: Map<string, SeatHolder[]>
    error?: MembershipAdminFailure
  } | null>(null)
  const [detail, setDetail] = useState<{
    scope: string | null
    id: string
    section: "members" | "activity"
  } | null>(null)
  const [reload, setReload] = useState(0)
  const [nameDialogState, setNameDialogState] = useState<{
    scope: string
    dialog: NameDialog
  } | null>(null)
  const [nameDraft, setNameDraft] = useState("")
  const [retireState, setRetireState] = useState<{
    scope: string
    target: CollabWorkspace
  } | null>(null)

  const allowed = admin.status === "ready" && admin.canManageOrg && admin.context !== null
  // Bind workspace data and destructive dialogs to (baseUrl, orgId, userId) so switching
  // orgs, users or servers immediately hides stale rows and closes stale confirms.
  const scopeKey =
    allowed && admin.context
      ? [admin.context.client.baseUrl, admin.context.orgId, admin.context.userId].join("\u0000")
      : null
  const view: ListView = useMemo(
    () => (scopeKey && scopedView?.scope === scopeKey ? scopedView.view : { status: "idle" }),
    [scopeKey, scopedView]
  )
  const nameDialog = scopeKey && nameDialogState?.scope === scopeKey ? nameDialogState.dialog : null
  const retireTarget = scopeKey && retireState?.scope === scopeKey ? retireState.target : null
  const setNameDialog = (dialog: NameDialog | null) =>
    setNameDialogState(dialog && scopeKey ? { scope: scopeKey, dialog } : null)
  const setRetireTarget = (target: CollabWorkspace | null) =>
    setRetireState(target && scopeKey ? { scope: scopeKey, target } : null)

  const latestRef = useRef({ context: admin.context, scopeKey })
  useEffect(() => {
    latestRef.current = { context: admin.context, scopeKey }
  })

  const load = useCallback(async (signal: AbortSignal, askedScope: string) => {
    const context = latestRef.current.context
    if (!context || latestRef.current.scopeKey !== askedScope) return
    setScopedView({ scope: askedScope, view: { status: "loading" } })
    try {
      const workspaces = await context.client.listWorkspaces(context.orgId, { signal })
      if (!signal.aborted && latestRef.current.scopeKey === askedScope) {
        setScopedView({ scope: askedScope, view: { status: "ready", workspaces } })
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

  const filters = filterView?.scope === scopeKey ? filterView.filters : DEFAULT_FILTERS
  const update = (patch: Partial<Filters>) =>
    setFilterView({ scope: scopeKey, filters: { ...filters, ...patch } })
  const person = filters.person.trim()
  const role = filters.role
  // Only read the roster when looking up seat holders. The organization
  // directory can be much larger than the workspace directory.
  const lookup =
    scopeKey && (person || role !== "all") ? JSON.stringify([scopeKey, person, role, reload]) : null
  useEffect(() => {
    if (!lookup) return
    const controller = new AbortController()
    const { signal } = controller
    const fetchHolders = async () => {
      const context = latestRef.current.context
      if (!context) return
      const rows = new Map<string, SeatHolder[]>()
      try {
        let after: string | undefined
        do {
          const page = await context.client.listOrgRoster(context.orgId, {
            signal,
            ...(person ? { q: person } : {}),
            ...(after ? { after } : {}),
          })
          if (signal.aborted) return
          for (const entry of page.people) {
            // Retained seats describe what may return when a member resumes.
            if (entry.pausedAt != null) continue
            // Server matches workspace names too. Here we match the person only.
            if (
              person &&
              ![entry.displayName, entry.userId].some((value) =>
                value.toLowerCase().includes(person.toLowerCase())
              )
            )
              continue
            for (const seat of entry.seats) {
              if (role !== "all" && seat.role !== role) continue
              let matches = rows.get(seat.workspaceId)
              if (!matches) {
                matches = []
                rows.set(seat.workspaceId, matches)
              }
              matches.push({
                name: entry.displayName || entry.userId,
                role: seat.role,
                expiresAt: seat.expiresAt,
              })
            }
          }
          after = page.truncated ? page.people.at(-1)?.userId : undefined
        } while (after)
        setHolders({ key: lookup, rows })
      } catch (cause) {
        if (!signal.aborted) setHolders({ key: lookup, error: toMembershipAdminFailure(cause) })
      }
    }
    const timer = setTimeout(() => void fetchHolders(), 220)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [lookup, person, role])
  const matches = useMemo(() => {
    if (!holders || holders.key !== lookup) return null
    if (!holders.rows) return holders
    const rows = new Map<string, SeatHolder[]>()
    for (const [workspaceId, people] of holders.rows) {
      const active = people.filter((seat) => isWorkspaceSeatActive(seat, now))
      if (active.length) rows.set(workspaceId, active)
    }
    return { ...holders, rows }
  }, [holders, lookup, now])
  const workspaces = useMemo(() => {
    if (view.status !== "ready") return []
    const term = filters.term.trim().toLowerCase()
    return orderSharedWorkspaces(view.workspaces).filter(
      (row) =>
        (filters.state === "all" || filters.state === row.state) &&
        (!lookup || matches?.rows?.has(row.id)) &&
        (!term || row.id.toLowerCase().includes(term) || row.name.toLowerCase().includes(term))
    )
  }, [view, filters, lookup, matches])
  const opened = detail?.scope === scopeKey ? workspaces.find((row) => row.id === detail.id) : null

  const explain = (cause: unknown): string => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return tMembers(key, values)
  }
  const reread = () => setReload((value) => value + 1)

  const busy = admin.busy
  const run = async (write: () => Promise<unknown>, success: string): Promise<boolean> => {
    try {
      await write()
      toast.success(success)
      reread()
      return true
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
      return false
    }
  }

  const openCreate = () => {
    setNameDraft("")
    setNameDialog({ mode: "create" })
  }
  const openRename = (workspace: CollabWorkspace) => {
    setNameDraft(workspace.name)
    setNameDialog({ mode: "rename", workspace })
  }
  const submitName = async () => {
    const name = validWorkspaceName(nameDraft)
    if (!nameDialog || !name) return
    const done =
      nameDialog.mode === "create"
        ? await run(
            () => admin.createSharedWorkspace({ name, reason: t("reason.created") }),
            t("toast.created", { name })
          )
        : await run(
            () =>
              admin.changeSharedWorkspace({
                workspaceId: nameDialog.workspace.id,
                name,
                reason: t("reason.renamed"),
              }),
            t("toast.renamed", { name })
          )
    if (done) setNameDialog(null)
  }
  const transition = async (
    workspace: CollabWorkspace,
    action: Exclude<SharedWorkspaceAction, "rename">
  ) => {
    const done = await run(
      () =>
        admin.changeSharedWorkspace({
          workspaceId: workspace.id,
          state: STATE_FOR[action],
          reason: t(`reason.${action}`),
        }),
      t(`toast.${action}`, { name: workspace.name })
    )
    if (done && action === "retire") setRetireTarget(null)
  }

  const header = (
    <SettingsPageHeader
      icon={<FolderKanbanIcon className="size-4" />}
      title={tSection("label")}
      description={tSection("description")}
      actions={
        allowed ? (
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={reread}
              disabled={view.status === "loading"}
              data-testid="org-workspaces-refresh"
            >
              <RefreshCwIcon aria-hidden className="size-3.5" />
              {t("refresh")}
            </Button>
            <Button
              size="sm"
              onClick={openCreate}
              disabled={busy}
              data-testid="org-workspaces-create"
            >
              <PlusIcon aria-hidden className="size-3.5" />
              {t("create")}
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
        <Skeleton className="h-24 w-full" data-testid="org-workspaces-loading" />
      </div>
    )
  }
  if (admin.status === "unavailable") {
    return (
      <div className="flex flex-col gap-4" data-testid="org-workspaces-unavailable">
        {header}
        <SettingsEmptyState
          icon={<FolderKanbanIcon />}
          title={t("unavailableTitle")}
          description={tMembers(`unavailable.${admin.reason ?? "not-configured"}`)}
        />
      </div>
    )
  }
  if (!admin.canManageOrg) {
    return (
      <div className="flex flex-col gap-4" data-testid="org-workspaces-not-permitted">
        {header}
        <SettingsEmptyState
          icon={<FolderKanbanIcon />}
          title={t("notPermittedTitle")}
          description={t("notPermittedBody")}
        />
      </div>
    )
  }

  const nameValid = validWorkspaceName(nameDraft) !== null
  const purgeDate = (workspace: CollabWorkspace) =>
    workspace.purgeAfter
      ? format.dateTime(new Date(workspace.purgeAfter), { dateStyle: "medium" })
      : null

  return (
    <div className="flex flex-col gap-4" data-testid="org-workspaces">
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
        icon={<FolderKanbanIcon className="size-4" />}
        title={t("listTitle")}
        description={
          view.status === "ready"
            ? t("listCount", { count: view.workspaces.length })
            : t("lifecycle")
        }
      >
        <div className="grid gap-2 pb-2 sm:grid-cols-2">
          <Input
            aria-label={t("filterWorkspace")}
            placeholder={t("filterWorkspace")}
            value={filters.term}
            onChange={(event) => update({ term: event.target.value })}
          />
          <NativeSelect
            aria-label={t("filterState")}
            value={filters.state}
            onChange={(event) => update({ state: event.target.value })}
          >
            <NativeSelectOption value="all">{t("filterAnyState")}</NativeSelectOption>
            {SHARED_WORKSPACE_STATES.map((state) => (
              <NativeSelectOption key={state} value={state}>
                {t(`state.${state}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <Input
            aria-label={t("filterPerson")}
            placeholder={t("filterPerson")}
            value={filters.person}
            onChange={(event) => update({ person: event.target.value })}
          />
          <NativeSelect
            aria-label={t("filterRole")}
            value={filters.role}
            onChange={(event) => update({ role: event.target.value })}
          >
            <NativeSelectOption value="all">{tMembers("allRoles")}</NativeSelectOption>
            {WORKSPACE_ROLES.map((role) => (
              <NativeSelectOption key={role} value={role}>
                {tMembers(`role.${role}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {matches?.error ? (
          <p role="alert">{t("loadFailed")}</p>
        ) : view.status !== "ready" || (lookup && !matches) ? (
          view.status === "error" ? null : (
            <Skeleton className="h-16 w-full" data-testid="org-workspaces-list-loading" />
          )
        ) : workspaces.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="org-workspaces-empty">
            {t(view.workspaces.length ? "noMatches" : "empty")}
          </p>
        ) : (
          <ul className="flex flex-col divide-y">
            {workspaces.map((workspace) => {
              const actions = workspaceActionsFor(workspace.state)
              const purge = purgeDate(workspace)
              return (
                <li
                  key={workspace.id}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2.5 text-sm"
                  data-testid={`org-workspace-${workspace.id}`}
                >
                  <span className="min-w-24 flex-1 truncate font-medium" title={workspace.id}>
                    {workspace.name || workspace.id}
                  </span>
                  <Badge
                    variant={workspace.state === "active" ? "outline" : "secondary"}
                    data-testid={`org-workspace-state-${workspace.id}`}
                  >
                    {t(`state.${workspace.state}`)}
                  </Badge>
                  {workspace.state === "retired" && purge ? (
                    <span
                      className="text-xs text-muted-foreground"
                      data-testid={`org-workspace-purge-${workspace.id}`}
                    >
                      {t("purgeOn", { date: purge })}
                    </span>
                  ) : null}
                  {(["members", "activity"] as const).map((section) => (
                    <Button
                      size="sm"
                      variant="ghost"
                      key={section}
                      aria-label={t(section, { name: workspace.name || workspace.id })}
                      onClick={() => setDetail({ scope: scopeKey, id: workspace.id, section })}
                    >
                      {t(section === "members" ? "openMembers" : "openActivity")}
                    </Button>
                  ))}
                  {matches?.rows?.get(workspace.id)?.map((holder, index) => (
                    <Badge key={index} variant="secondary">
                      {t("seatHolder", {
                        name: holder.name,
                        role: tMembers(`role.${holder.role}`),
                      })}
                    </Badge>
                  ))}
                  {actions.includes("rename") ? (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="size-7"
                      disabled={busy}
                      title={t("action.rename")}
                      aria-label={t("action.rename")}
                      onClick={() => openRename(workspace)}
                      data-testid={`org-workspace-rename-${workspace.id}`}
                    >
                      <PencilIcon aria-hidden className="size-3.5" />
                    </Button>
                  ) : null}
                  {actions.includes("archive") ? (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="size-7"
                      disabled={busy}
                      title={t("action.archive")}
                      aria-label={t("action.archive")}
                      onClick={() => void transition(workspace, "archive")}
                      data-testid={`org-workspace-archive-${workspace.id}`}
                    >
                      <ArchiveIcon aria-hidden className="size-3.5" />
                    </Button>
                  ) : null}
                  {actions.includes("restore") ? (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="size-7"
                      disabled={busy}
                      title={t("action.restore")}
                      aria-label={t("action.restore")}
                      onClick={() => void transition(workspace, "restore")}
                      data-testid={`org-workspace-restore-${workspace.id}`}
                    >
                      <ArchiveRestoreIcon aria-hidden className="size-3.5" />
                    </Button>
                  ) : null}
                  {actions.includes("retire") ? (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="size-7 text-destructive"
                      disabled={busy}
                      title={t("action.retire")}
                      aria-label={t("action.retire")}
                      onClick={() => setRetireTarget(workspace)}
                      data-testid={`org-workspace-retire-${workspace.id}`}
                    >
                      <Trash2Icon aria-hidden className="size-3.5" />
                    </Button>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </SettingsCard>
      {opened && detail ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setDetail(null)
          }}
        >
          <DialogContent
            className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl"
            aria-describedby={undefined}
          >
            <DialogTitle>{t(detail.section, { name: opened.name || opened.id })}</DialogTitle>
            {detail.section === "members" ? (
              <WorkspaceMembers workspaceId={opened.id} adminDeps={adminDeps} />
            ) : (
              <WorkspaceActivity workspaceId={opened.id} />
            )}
          </DialogContent>
        </Dialog>
      ) : null}

      <Dialog open={nameDialog !== null} onOpenChange={(open) => !open && setNameDialog(null)}>
        <DialogContent data-testid="org-workspace-name-dialog">
          <DialogHeader>
            <DialogTitle>
              {nameDialog?.mode === "rename" ? t("renameTitle") : t("createTitle")}
            </DialogTitle>
            <DialogDescription>
              {nameDialog?.mode === "rename" ? t("renameBody") : t("createBody")}
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void submitName()
            }}
          >
            <Label htmlFor="org-workspace-name">{t("nameLabel")}</Label>
            <Input
              id="org-workspace-name"
              value={nameDraft}
              maxLength={MAX_SHARED_WORKSPACE_NAME}
              onChange={(event) => setNameDraft(event.target.value)}
              placeholder={t("namePlaceholder")}
              data-testid="org-workspace-name-input"
              autoFocus
            />
            <DialogFooter className="mt-2">
              <Button type="button" variant="outline" onClick={() => setNameDialog(null)}>
                {tCommon("cancel")}
              </Button>
              <Button
                type="submit"
                disabled={busy || !nameValid}
                data-testid="org-workspace-name-submit"
              >
                {nameDialog?.mode === "rename" ? t("action.rename") : t("create")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={retireTarget !== null}
        onOpenChange={(open) => !open && setRetireTarget(null)}
      >
        <AlertDialogContent data-testid="org-workspace-retire-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("retireTitle", { name: retireTarget?.name || retireTarget?.id || "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>{t("retireBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault()
                if (retireTarget) void transition(retireTarget, "retire")
              }}
              data-testid="org-workspace-retire-confirm-action"
            >
              {t("action.retire")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export default OrganizationWorkspacesSection
