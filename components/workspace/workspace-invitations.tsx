"use client"

/**
 * The org's invitations, read live from the collaboration server.
 *
 * # Not a mirror
 *
 * The roster beside this is a projection the sync pulls. Invitations are
 * not: they carry no local row, so this reads the server on demand, when the
 * section is opened, after each change, and when the change feed says one was
 * minted, pulled or redeemed. Only without a live feed does it ask again on
 * its own, when the window comes back and once a minute while it is open and
 * visible. It says so when it cannot. A stale invitation list would be
 * worse than none, because the one thing anybody opens it for is to pull a
 * token back.
 *
 * # Who sees what, and which page
 *
 * The server narrows and filters before it cuts a page: an owner or
 * admin may see every invitation the org has minted, anybody else only the
 * ones they minted themselves. The filters (state, this workspace or the
 * whole org, mine) are sent to the server, and "Load more" pages on from the
 * last row, so an older outstanding invitation is always reachable.
 *
 * # Whose answer
 *
 * Every page belongs to the org, person and server it was asked for.
 * Switching any of them hides the old rows at once and drops an answer that
 * arrives late, so one org's tokens never show under another's name.
 */

import { useCallback, useEffect, useRef, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { MailIcon, RefreshCwIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useCollabAccessSignal } from "@/hooks/collab/use-collab-access-signal"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  type MembershipAdminFailure,
  type MembershipAdminState,
} from "@/hooks/workspace/use-membership-admin"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { isCollabFeedLive } from "@/lib/collab/refresh-scheduler"

import type {
  CollabInvitation,
  CollabInvitationQuery,
  CollabInvitationState,
} from "@/lib/collab/client"

export type InvitationStatus = CollabInvitationState

/** Redeemed and revoked are facts. Expired is a clock, so it takes `now`. */
export function invitationStatus(invitation: CollabInvitation, now: number): InvitationStatus {
  if (invitation.redeemedAt != null) return "redeemed"
  if (invitation.revokedAt != null) return "revoked"
  if (invitation.expiresAt <= now) return "expired"
  return "pending"
}

/** Rows a page asks for; "Load more" asks for the next as many. */
export const INVITATION_PAGE = 50
/** The server's largest page, the most an automatic refresh re-reads. */
const INVITATION_MAX_PAGE = 200
const DEFAULT_REFRESH_MS = 60_000

/** The changes that can add, end or settle an invitation. */
const CHANGES_LIST: ReadonlySet<string> = new Set(["invitation", "membership"])

type StateFilter = CollabInvitationState | "all"
type ScopeFilter = "workspace" | "org"

interface InvitationFilters {
  state: StateFilter
  scope: ScopeFilter
  mine: boolean
}

interface InvitationPage {
  /** The scope and filters these rows answer. */
  key: string
  rows: CollabInvitation[]
  /** The last page came back short: nothing older matches. */
  complete: boolean
}

/**
 * Who and where an answer is for. `null` while there is nobody to ask for.
 * Exported for the test.
 */
export function invitationScopeKey(
  context: MembershipAdminState["context"],
  workspaceId: string | null
): string | null {
  if (!context) return null
  return [context.client.baseUrl, context.orgId, context.userId, workspaceId ?? ""].join("\u0000")
}

export interface WorkspaceInvitationsProps {
  admin: Pick<
    MembershipAdminState,
    | "status"
    | "canManageWorkspace"
    | "canManageOrg"
    | "busy"
    | "context"
    | "workspaceId"
    | "listInvitations"
    | "revokeInvitation"
  >
  /** Bump to reload, e.g. after the dialog mints one. */
  reloadKey?: number
  now?: () => number
  /** How often an open, visible list asks again. */
  refreshIntervalMs?: number
}

export function WorkspaceInvitations({
  admin,
  reloadKey = 0,
  now,
  refreshIntervalMs = DEFAULT_REFRESH_MS,
}: WorkspaceInvitationsProps) {
  const t = useTranslations("workspace.members")
  const format = useFormatter()
  const [open, setOpen] = useState(false)
  const [filters, setFilters] = useState<InvitationFilters>({
    state: "pending",
    scope: admin.workspaceId ? "workspace" : "org",
    mine: false,
  })
  const [page, setPage] = useState<InvitationPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<{ key: string; error: MembershipAdminFailure } | null>(
    null
  )
  const clock = now ?? Date.now

  const scope = invitationScopeKey(admin.context, admin.workspaceId)
  // Someone who manages no org sees only their own anyway, and only for this
  // workspace's purposes.
  const effective: InvitationFilters = admin.canManageOrg
    ? filters
    : { ...filters, scope: "workspace", mine: false }
  const key = scope ? `${scope}\u0000${JSON.stringify(effective)}` : null

  // The hook hands out fresh closures on every render. Loading must not
  // follow their identity, or every render would be a request, so the load
  // reads the latest values through refs and depends on nothing.
  const latest = useRef({ admin, key, effective, page })
  useEffect(() => {
    latest.current = { admin, key, effective, page }
  })
  const inflight = useRef<AbortController | null>(null)

  const explain = (cause: unknown): string => {
    const { key: message, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return t(message, values)
  }

  /**
   * `fresh`: the first page again (as many rows as are shown, for a refresh);
   * otherwise the page after the last row.
   */
  const load = useCallback(async (mode: "fresh" | "more", displayed?: InvitationPage) => {
    const { admin: current, key: asked, effective: wanted, page: shown } = latest.current
    if (!asked || !current.context) return
    const pageAtRequest = displayed ?? shown
    const shownHere = pageAtRequest?.key === asked ? pageAtRequest : null
    const last = mode === "more" ? shownHere?.rows.at(-1) : undefined
    if (mode === "more" && !last) return
    inflight.current?.abort()
    const controller = new AbortController()
    inflight.current = controller
    const query: CollabInvitationQuery = {
      state: wanted.state === "all" ? undefined : wanted.state,
      workspaceId: wanted.scope === "workspace" ? (current.workspaceId ?? undefined) : undefined,
      createdBy: wanted.mine ? current.context.userId : undefined,
      before: last ? { createdAt: last.createdAt, id: last.id } : undefined,

      signal: controller.signal,
    }
    setLoading(true)
    try {
      // Preserve the whole expanded window. Publish it atomically so a later
      // page failure leaves the existing rows and their cursor intact.
      const depth =
        mode === "more" ? INVITATION_PAGE : Math.max(shownHere?.rows.length ?? 0, INVITATION_PAGE)
      const rows: CollabInvitation[] = []
      let complete = false
      while (rows.length < depth) {
        const limit = Math.min(depth - rows.length, INVITATION_MAX_PAGE)
        const batch = await current.listInvitations({ ...query, limit })
        if (controller.signal.aborted || latest.current.key !== asked) return
        rows.push(...batch)
        if (batch.length < limit) {
          complete = true
          break
        }
        const tail = batch[batch.length - 1]!
        query.before = { createdAt: tail.createdAt, id: tail.id }
      }
      setFailure(null)
      setPage((previous) => ({
        key: asked,
        rows: mode === "more" && previous?.key === asked ? [...previous.rows, ...rows] : rows,
        complete,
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

  // A load is a request to the server, made when the section is open and
  // when something changed: the scope, a filter, a write. Deferred out of the
  // effect body, the same shape the members hook uses.
  useEffect(() => {
    if (!open || !key) return
    queueMicrotask(() => void load("fresh"))
  }, [open, key, reloadKey, load])

  // Redeeming one, or offboarding whoever minted it, arrives as a membership
  // change. A change heard while a page is on its way is owed until it lands.
  const owed = useRef(false)
  useCollabAccessSignal(
    (signals) => {
      if (!signals.some((signal) => signal.reason === "gap" || CHANGES_LIST.has(signal.entity)))
        return
      if (inflight.current) owed.current = true
      else void load("fresh")
    },
    open && key !== null
  )
  useEffect(() => {
    if (loading || !owed.current) return
    owed.current = false
    queueMicrotask(() => void load("fresh"))
  }, [loading, load])

  // Without a live feed nobody says, so an open list asks again when the
  // window comes back and on an interval while it is visible. Re-reading every
  // page shown is what it costs, so it stands down while the feed is live.
  useEffect(() => {
    if (!open || !key) return
    const visible = () => typeof document === "undefined" || document.visibilityState !== "hidden"
    const onVisible = () => {
      // Background polling must not cancel the page the reader asked for.
      if (visible() && !inflight.current && !isCollabFeedLive(getActiveAccountId()))
        void load("fresh")
    }
    const timer = setInterval(onVisible, refreshIntervalMs)
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("focus", onVisible)
    return () => {
      clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("focus", onVisible)
    }
  }, [open, key, load, refreshIntervalMs])

  // Leaving cancels whatever is still on its way.
  useEffect(() => () => inflight.current?.abort(), [])

  const revoke = async (invitation: CollabInvitation) => {
    try {
      await admin.revokeInvitation(invitation.id, t("reason.invitationRevoked"))
      toast.success(t("toast.invitationRevoked"))
      await load("fresh")
    } catch (cause) {
      toast.error(t("toast.failed"), { description: explain(cause) })
    }
  }

  if (
    admin.status !== "ready" ||
    !(admin.workspaceId ? admin.canManageWorkspace : admin.canManageOrg)
  )
    return null

  // Only what answers the current scope and filters is ever drawn.
  const rows = page && page.key === key ? page.rows : null
  const error = failure && failure.key === key ? failure.error : null
  const target = (invitation: CollabInvitation): string => {
    if (!invitation.workspaceId) return t("invitations.targetOrg")
    if (invitation.workspaceId === admin.workspaceId) return t("invitations.targetThisWorkspace")
    return t("invitations.targetWorkspace", { id: invitation.workspaceId })
  }

  return (
    <section className="flex flex-col gap-1.5" data-testid="workspace-invitations">
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant="ghost"
          className="-ml-2 h-7 text-xs"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          data-testid="workspace-invitations-toggle"
        >
          <MailIcon aria-hidden className="size-3.5" />
          {t(open ? "invitations.hide" : "invitations.show")}
        </Button>
        {open ? (
          <Button
            size="icon-sm"
            variant="ghost"
            className="size-6"
            disabled={loading}
            title={t("invitations.reload")}
            aria-label={t("invitations.reload")}
            onClick={() => void load("fresh")}
            data-testid="workspace-invitations-reload"
          >
            <RefreshCwIcon aria-hidden className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
          </Button>
        ) : null}
      </div>

      {open ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <NativeSelect
            size="sm"
            className="w-36"
            aria-label={t("invitations.filterStateAria")}
            value={filters.state}
            onChange={(event) =>
              setFilters((value) => ({ ...value, state: event.target.value as StateFilter }))
            }
            data-testid="workspace-invitations-state"
          >
            <NativeSelectOption value="pending">
              {t("invitations.status.pending")}
            </NativeSelectOption>
            <NativeSelectOption value="all">{t("invitations.filterAll")}</NativeSelectOption>
            <NativeSelectOption value="redeemed">
              {t("invitations.status.redeemed")}
            </NativeSelectOption>
            <NativeSelectOption value="revoked">
              {t("invitations.status.revoked")}
            </NativeSelectOption>
            <NativeSelectOption value="expired">
              {t("invitations.status.expired")}
            </NativeSelectOption>
          </NativeSelect>
          {admin.canManageOrg ? (
            <>
              {admin.workspaceId ? (
                <NativeSelect
                  size="sm"
                  className="w-40"
                  aria-label={t("invitations.filterScopeAria")}
                  value={filters.scope}
                  onChange={(event) =>
                    setFilters((value) => ({ ...value, scope: event.target.value as ScopeFilter }))
                  }
                  data-testid="workspace-invitations-scope"
                >
                  <NativeSelectOption value="workspace">
                    {t("invitations.filterThisWorkspace")}
                  </NativeSelectOption>
                  <NativeSelectOption value="org">
                    {t("invitations.filterWholeOrg")}
                  </NativeSelectOption>
                </NativeSelect>
              ) : null}
              <div className="flex items-center gap-1.5">
                <Checkbox
                  id="workspace-invitations-mine"
                  checked={filters.mine}
                  onCheckedChange={(checked) =>
                    setFilters((value) => ({ ...value, mine: checked === true }))
                  }
                  data-testid="workspace-invitations-mine"
                />
                <Label htmlFor="workspace-invitations-mine" className="text-xs font-normal">
                  {t("invitations.filterMine")}
                </Label>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      {open ? (
        error ? (
          <p
            role="alert"
            className="text-xs text-destructive"
            data-testid="workspace-invitations-error"
          >
            {t(membershipFailureMessage(error).key, membershipFailureMessage(error).values)}
          </p>
        ) : rows === null ? (
          <p className="text-xs text-muted-foreground">{t("invitations.loading")}</p>
        ) : rows.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="workspace-invitations-empty">
            {t("invitations.empty")}
          </p>
        ) : (
          <>
            <ul className="flex flex-col gap-1">
              {rows.map((invitation) => {
                const status = invitationStatus(invitation, clock())
                const scopeLabel = invitation.orgRole
                  ? t("invitations.scopeOrg", { role: t(`orgRole.${invitation.orgRole}`) })
                  : t("invitations.scopeWorkspace", {
                      role: t(`role.${invitation.workspaceRole ?? "viewer"}`),
                    })
                return (
                  <li
                    key={invitation.id}
                    className="flex items-center gap-2 text-xs"
                    data-testid={`workspace-invitation-${invitation.id}`}
                    data-status={status}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {scopeLabel}
                      <span className="text-muted-foreground">
                        {" "}
                        {target(invitation)}{" "}
                        {t("invitations.createdBy", { who: invitation.createdBy })}
                        {invitation.recipientEmail ? (
                          <span data-testid={`workspace-invitation-recipient-${invitation.id}`}>
                            {" "}
                            {t("invitations.recipient", { email: invitation.recipientEmail })}
                          </span>
                        ) : null}
                      </span>
                    </span>
                    {/* Never wraps: a date broken over two lines inside a one-line row
                        reads as two facts. The scope beside it truncates instead. */}
                    <span className="shrink-0 whitespace-nowrap text-muted-foreground">
                      {t("invitations.expires", {
                        date: format.dateTime(new Date(invitation.expiresAt), {
                          dateStyle: "medium",
                        }),
                      })}
                    </span>
                    {/* The seat's end is a different date from the
                        link's, so it is said separately. */}
                    {invitation.seatExpiresAt ? (
                      <span
                        className="shrink-0 whitespace-nowrap text-muted-foreground"
                        data-testid={`workspace-invitation-seat-end-${invitation.id}`}
                      >
                        {t("invitations.seatEnds", {
                          date: format.dateTime(new Date(invitation.seatExpiresAt), {
                            dateStyle: "medium",
                          }),
                        })}
                      </span>
                    ) : null}
                    <Badge variant={status === "pending" ? "secondary" : "outline"}>
                      {t(`invitations.status.${status}`)}
                    </Badge>
                    {status === "pending" ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        className="size-6"
                        disabled={admin.busy}
                        title={t("invitations.revoke")}
                        aria-label={t("invitations.revoke")}
                        onClick={() => void revoke(invitation)}
                        data-testid={`workspace-invitation-revoke-${invitation.id}`}
                      >
                        <XIcon aria-hidden className="size-3.5" />
                      </Button>
                    ) : null}
                  </li>
                )
              })}
            </ul>
            {page && page.key === key && !page.complete ? (
              <Button
                size="sm"
                variant="ghost"
                className="h-7 self-start text-xs"
                disabled={loading}
                onClick={() => void load("more", page)}
                data-testid="workspace-invitations-more"
              >
                {t("invitations.loadMore")}
              </Button>
            ) : null}
          </>
        )
      ) : null}
    </section>
  )
}

export default WorkspaceInvitations
