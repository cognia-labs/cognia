"use client"

/**
 * The org's membership audit, for its owners and admins.
 *
 * Every write the roster makes lands here with the reason the writer gave,
 * which is the point of asking for one. Read live from the server on demand,
 * like the invitation list: nothing mirrors it, and an audit that could be
 * stale would not be worth reading.
 *
 * # Finding an event, however old
 *
 * The filters (what kind of change, whose, which period, this workspace or
 * the whole org) are sent to the server, which applies them before it cuts a
 * page, and "Load more" pages on from the last row. The same filters drive
 * the export, which the server itself records in the audit before it sends
 * a row. Each row says which workspace it touched, or that it was org-wide.
 *
 * # Whose answer
 *
 * A page belongs to the org, person and server it was asked for. Switching
 * any of them hides the old rows at once and drops an answer that arrives
 * late.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { DownloadIcon, HistoryIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  type MembershipAdminFailure,
  type MembershipAdminState,
} from "@/hooks/workspace/use-membership-admin"
import { downloadBlob } from "@/lib/files/download"

import type { CollabAuditFilter, CollabMembershipAuditEvent } from "@/lib/collab/client"

export const AUDIT_PAGE = 50

/**
 * Every membership action the collaboration server writes to the audit, as
 * the server spells it (`crates/cognia-collab-server/src/{store,api,chat_api}.rs`).
 * The "membership" view asks for exactly these, so a busy org's grant mints
 * and conversation reads do not bury them, and the test holds both locales
 * to a label for each. The renderer still falls back to the raw value for an
 * action added server-side before the client learns it.
 */
export const MEMBERSHIP_AUDIT_ACTIONS = [
  "account.bootstrapped",
  "audit.exported",
  "directory.user.updated",
  "invitation.created",
  "invitation.redeemed",
  "invitation.revoked",
  "org.access_review.policy_changed",
  "org.desktop_disk.deletion_confirmed",
  "org.member.changed",
  "org.member.offboarded",
  "org.member.paused",
  "org.member.resumed",
  "org.member.reviewed",
  "org.ownership.transferred",
  "session.ownership.reclaimed",
  "session.ownership.succeeded",
  "session.ownership.vacated",
  "workspace.access.approved",
  "workspace.access.denied",
  "workspace.access.requested",
  "workspace.access.withdrawn",
  "workspace.archived",
  "workspace.created",
  "workspace.member.changed",
  "workspace.member.expired",
  "workspace.member.expiry",
  "workspace.member.left",
  "workspace.member.removed",
  "workspace.member.reviewed",
  "workspace.service.handed_over",
  "workspace.purged",
  "workspace.renamed",
  "workspace.restored",
  "workspace.retired",
] as const

/** Shared-conversation access and emergency reads. */
export const CONVERSATION_AUDIT_ACTIONS = [
  "session.breakGlassRead",
  "session.breakGlassRevoked",
  "session.ownership.reclaimed",
  "session.ownership.succeeded",
  "session.ownership.vacated",
] as const

/**
 * The message key for a server action: `org.member.changed` → `orgMemberChanged`.
 *
 * Flattened because next-intl reads dots as nesting, so the raw value would
 * address a path rather than a message.
 */
export function auditActionKey(action: string): string {
  return action
    .split(/[._-]+/)
    .filter(Boolean)
    .map((word, index) => (index === 0 ? word : word[0]!.toUpperCase() + word.slice(1)))
    .join("")
}

export type AuditCategory = "membership" | "conversations" | "all"
export type AuditWorkspaceScope = "org" | "workspace"

export interface AuditFilterState {
  category: AuditCategory
  scope: AuditWorkspaceScope
  /** A person as actor or target (`usr_…`). */
  person: string
  /** `YYYY-MM-DD`, local time; inclusive. */
  since: string
  /** `YYYY-MM-DD`, local time; inclusive of that whole day. */
  until: string
}

/** Midnight local time of a `YYYY-MM-DD` date, or `undefined` for none or a bad one. */
function localMidnight(date: string, dayOffset = 0): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined
  const [year, month, day] = date.split("-").map(Number)
  const at = new Date(year!, month! - 1, day! + dayOffset).getTime()
  return Number.isNaN(at) ? undefined : at
}

/** What the server is asked for. Exported for the test. */
export function auditFilterFor(
  state: AuditFilterState,
  workspaceId: string | null
): CollabAuditFilter {
  const since = localMidnight(state.since)
  return {
    actions:
      state.category === "membership"
        ? MEMBERSHIP_AUDIT_ACTIONS
        : state.category === "conversations"
          ? CONVERSATION_AUDIT_ACTIONS
          : undefined,
    workspaceId: state.scope === "workspace" ? (workspaceId ?? undefined) : undefined,
    personUserId: state.person.trim() || undefined,
    since,
    // The next local midnight can be 23 or 25 hours away.
    until: localMidnight(state.until, 1),
  }
}

interface AuditPage {
  key: string
  rows: CollabMembershipAuditEvent[]
  complete: boolean
}

export interface WorkspaceMembershipAuditProps {
  admin: Pick<MembershipAdminState, "status" | "canManageOrg" | "context" | "workspaceId">
  /** Bump to reload after a write. */
  reloadKey?: number
}

export function WorkspaceMembershipAudit({ admin, reloadKey = 0 }: WorkspaceMembershipAuditProps) {
  const t = useTranslations("workspace.members")
  const format = useFormatter()
  const [open, setOpen] = useState(false)
  const [filters, setFilters] = useState<AuditFilterState>({
    category: "membership",
    scope: "org",
    person: "",
    since: "",
    until: "",
  })
  // The person box is applied when it is committed, not on every keystroke.
  const [personDraft, setPersonDraft] = useState("")
  const [page, setPage] = useState<AuditPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [failure, setFailure] = useState<{ key: string; error: MembershipAdminFailure } | null>(
    null
  )

  const context = admin.context
  const scope = context
    ? [context.client.baseUrl, context.orgId, context.userId, admin.workspaceId ?? ""].join(
        "\u0000"
      )
    : null
  const filter = auditFilterFor(filters, admin.workspaceId)
  const key = scope ? `${scope}\u0000${JSON.stringify(filter)}` : null

  const latest = useRef({ context, key, filter, page })
  useEffect(() => {
    latest.current = { context, key, filter, page }
  })
  const inflight = useRef<AbortController | null>(null)

  const load = useCallback(async (mode: "fresh" | "more") => {
    const { context: current, key: asked, filter: wanted, page: shown } = latest.current
    if (!asked || !current) return
    const last = mode === "more" && shown?.key === asked ? shown.rows.at(-1) : undefined
    if (mode === "more" && !last) return
    inflight.current?.abort()
    const controller = new AbortController()
    inflight.current = controller
    setLoading(true)
    try {
      const rows = await current.client.listAuthorizationAudit(current.orgId, AUDIT_PAGE, {
        ...wanted,
        before: last ? { createdAt: last.createdAt, id: last.id } : undefined,
        signal: controller.signal,
      })
      if (controller.signal.aborted || latest.current.key !== asked) return
      setFailure(null)
      setPage((previous) => ({
        key: asked,
        rows: mode === "more" && previous?.key === asked ? [...previous.rows, ...rows] : rows,
        complete: rows.length < AUDIT_PAGE,
      }))
    } catch (cause) {
      if (controller.signal.aborted || latest.current.key !== asked) return
      setFailure({ key: asked, error: toMembershipAdminFailure(cause) })
    } finally {
      if (inflight.current === controller) {
        inflight.current = null
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (!open || !key) return
    queueMicrotask(() => void load("fresh"))
  }, [open, key, reloadKey, load])

  useEffect(() => () => inflight.current?.abort(), [])

  const exportAs = async (formatName: "csv" | "json") => {
    const { context: current, filter: wanted } = latest.current
    if (!current) return
    setExporting(true)
    try {
      const file = await current.client.exportAuthorizationAudit(current.orgId, formatName, wanted)
      await downloadBlob(file.blob, file.filename)
      if (file.truncated) toast.warning(t("audit.exportTruncated"))
      else toast.success(t("audit.exported"))
    } catch (cause) {
      const { key: message, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
      toast.error(t("audit.exportFailed"), { description: t(message, values) })
    } finally {
      setExporting(false)
    }
  }

  if (admin.status !== "ready" || !admin.canManageOrg || !admin.context) return null

  const rows = page && page.key === key ? page.rows : null
  const error = failure && failure.key === key ? failure.error : null

  const actionLabel = (action: string): string => {
    const messageKey = `audit.actions.${auditActionKey(action)}`
    return t.has(messageKey) ? t(messageKey) : action
  }
  // A conversation's ownership events carry session roles, a workspace-scoped
  // event carries workspace seats, and everything else (an org invitation, an
  // org role change, the bootstrap claim) carries org roles.
  const roleLabel = (role: string | undefined, event: CollabMembershipAuditEvent): string => {
    if (!role) return ""
    const messageKey = event.action.startsWith("session.")
      ? `sessionRole.${role}`
      : event.workspaceId
        ? `role.${role}`
        : `orgRole.${role}`
    return t.has(messageKey) ? t(messageKey) : role
  }
  // A null end is a seat that lasts, which is an answer; an event that says
  // nothing about ends leaves the field out.
  const seatEnds = (event: CollabMembershipAuditEvent): string | null => {
    const { previousExpiresAt, expiresAt } = event.source ?? {}
    if (expiresAt === undefined) return null
    const end = (at: number | null) =>
      at === null
        ? t("audit.seatLasts")
        : format.dateTime(new Date(at), { dateStyle: "medium", timeStyle: "short" })
    return previousExpiresAt === undefined
      ? t("audit.seatEnd", { to: end(expiresAt) })
      : t("audit.seatEndChange", { from: end(previousExpiresAt), to: end(expiresAt) })
  }
  const where = (event: CollabMembershipAuditEvent): string =>
    !event.workspaceId
      ? t("audit.whereOrg")
      : event.workspaceId === admin.workspaceId
        ? t("audit.whereThisWorkspace")
        : t("audit.whereWorkspace", { id: event.workspaceId })
  const commitPerson = () => setFilters((value) => ({ ...value, person: personDraft }))

  return (
    <section className="flex flex-col gap-1.5" data-testid="workspace-membership-audit">
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          className="-ml-2 h-7 text-xs"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          data-testid="workspace-membership-audit-toggle"
        >
          <HistoryIcon aria-hidden className="size-3.5" />
          {t(open ? "audit.hide" : "audit.show")}
        </Button>
        {open ? (
          <>
            <Button
              size="icon-sm"
              variant="ghost"
              className="size-6"
              disabled={loading}
              title={t("invitations.reload")}
              aria-label={t("invitations.reload")}
              onClick={() => void load("fresh")}
              data-testid="workspace-membership-audit-reload"
            >
              <RefreshCwIcon
                aria-hidden
                className={loading ? "size-3.5 animate-spin" : "size-3.5"}
              />
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto h-7 text-xs"
              disabled={exporting}
              onClick={() => void exportAs("csv")}
              data-testid="workspace-membership-audit-export-csv"
            >
              <DownloadIcon aria-hidden className="size-3.5" />
              {t("audit.exportCsv")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs"
              disabled={exporting}
              onClick={() => void exportAs("json")}
              data-testid="workspace-membership-audit-export-json"
            >
              {t("audit.exportJson")}
            </Button>
          </>
        ) : null}
      </div>

      {open ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <NativeSelect
            size="sm"
            className="w-40"
            aria-label={t("audit.filterCategoryAria")}
            value={filters.category}
            onChange={(event) =>
              setFilters((value) => ({ ...value, category: event.target.value as AuditCategory }))
            }
            data-testid="workspace-membership-audit-category"
          >
            <NativeSelectOption value="membership">
              {t("audit.categoryMembership")}
            </NativeSelectOption>
            <NativeSelectOption value="conversations">
              {t("audit.categoryConversations")}
            </NativeSelectOption>
            <NativeSelectOption value="all">{t("audit.categoryAll")}</NativeSelectOption>
          </NativeSelect>
          {admin.workspaceId ? (
            <NativeSelect
              size="sm"
              className="w-40"
              aria-label={t("audit.filterScopeAria")}
              value={filters.scope}
              onChange={(event) =>
                setFilters((value) => ({
                  ...value,
                  scope: event.target.value as AuditWorkspaceScope,
                }))
              }
              data-testid="workspace-membership-audit-scope"
            >
              <NativeSelectOption value="org">{t("audit.scopeOrg")}</NativeSelectOption>
              <NativeSelectOption value="workspace">
                {t("audit.scopeThisWorkspace")}
              </NativeSelectOption>
            </NativeSelect>
          ) : null}
          <Input
            className="h-8 w-44 text-xs"
            placeholder={t("audit.personPlaceholder")}
            aria-label={t("audit.personAria")}
            value={personDraft}
            onChange={(event) => setPersonDraft(event.target.value)}
            onBlur={commitPerson}
            onKeyDown={(event) => {
              if (event.key === "Enter") commitPerson()
            }}
            data-testid="workspace-membership-audit-person"
          />
          <Input
            type="date"
            className="h-8 w-36 text-xs"
            aria-label={t("audit.sinceAria")}
            value={filters.since}
            onChange={(event) => setFilters((value) => ({ ...value, since: event.target.value }))}
            data-testid="workspace-membership-audit-since"
          />
          <Input
            type="date"
            className="h-8 w-36 text-xs"
            aria-label={t("audit.untilAria")}
            value={filters.until}
            onChange={(event) => setFilters((value) => ({ ...value, until: event.target.value }))}
            data-testid="workspace-membership-audit-until"
          />
        </div>
      ) : null}

      {open ? (
        error ? (
          <p
            role="alert"
            className="text-xs text-destructive"
            data-testid="workspace-membership-audit-error"
          >
            {t(membershipFailureMessage(error).key, membershipFailureMessage(error).values)}
          </p>
        ) : rows === null ? (
          <p className="text-xs text-muted-foreground">{t("audit.loading")}</p>
        ) : rows.length === 0 ? (
          <p
            className="text-xs text-muted-foreground"
            data-testid="workspace-membership-audit-empty"
          >
            {t("audit.empty")}
          </p>
        ) : (
          <>
            <ol className="flex flex-col gap-1">
              {rows.map((event) => (
                <li
                  key={event.id}
                  className="flex flex-col gap-0.5 text-xs"
                  data-testid={`workspace-membership-audit-${event.id}`}
                >
                  <span className="flex flex-wrap items-center gap-x-2">
                    <span className="font-medium">{actionLabel(event.action)}</span>
                    <Badge variant="outline" className="h-4 px-1 text-[10px] font-normal">
                      {where(event)}
                    </Badge>
                    {event.targetUserId ? (
                      <span className="truncate font-mono text-[11px]">{event.targetUserId}</span>
                    ) : null}
                    {event.oldRole || event.newRole ? (
                      <span className="text-muted-foreground">
                        {event.oldRole && event.newRole && event.oldRole !== event.newRole
                          ? t("audit.roleChange", {
                              from: roleLabel(event.oldRole, event),
                              to: roleLabel(event.newRole, event),
                            })
                          : roleLabel(event.oldRole || event.newRole, event)}
                      </span>
                    ) : null}
                    {seatEnds(event) ? (
                      <span
                        className="text-muted-foreground"
                        data-testid={`workspace-membership-audit-end-${event.id}`}
                      >
                        {seatEnds(event)}
                      </span>
                    ) : null}
                    <span className="ml-auto whitespace-nowrap text-muted-foreground">
                      {format.dateTime(new Date(event.createdAt), {
                        dateStyle: "medium",
                        timeStyle: "short",
                      })}
                    </span>
                  </span>
                  <span className="truncate text-muted-foreground">
                    {t("audit.detail", {
                      reason: event.reason,
                      actor: t("audit.actor", { who: event.actorUserId }),
                    })}
                  </span>
                </li>
              ))}
            </ol>
            {page && page.key === key && !page.complete ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 self-start text-xs"
                disabled={loading}
                onClick={() => void load("more")}
                data-testid="workspace-membership-audit-more"
              >
                {t("audit.loadMore")}
              </Button>
            ) : null}
          </>
        )
      ) : null}
    </section>
  )
}

export default WorkspaceMembershipAudit
