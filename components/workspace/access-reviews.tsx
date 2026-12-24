"use client"

/**
 * Access without an end that nobody has decided about for the organization's
 * review period, for whoever answers for it: a workspace's maintainers see its
 * guests, the organization's owners and admins the rest, and set the period.
 *
 * The server says what waits for this person, so nothing here works out who
 * may review whom. Each access is decided by itself, with a reason; leaving
 * the list alone changes nobody's access.
 */

import { useId, useState } from "react"
import Link from "next/link"
import { useFormatter, useTranslations } from "next-intl"
import { toast } from "sonner"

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
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { useAccessReviews } from "@/hooks/collab/use-access-reviews"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  type MembershipAdminState,
} from "@/hooks/workspace/use-membership-admin"
import {
  ACCESS_REVIEW_PERIODS,
  CollabError,
  type AccessReviewPeriod,
  type CollabReviewItem,
} from "@/lib/collab/client"
import {
  changeOrgRole,
  removeFromWorkspace,
  renewWorkspaceSeat,
} from "@/lib/collab/membership-admin"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"
import { reviewAccessHref } from "@/lib/collab/shared-workspaces"
import type { OrgRole } from "@/types/identity"

import { RenewSeatDialog } from "./renew-seat-dialog"
import { MorePages, StaleAnswer } from "./server-list-notes"

export interface AccessReviewsProps {
  admin: Pick<
    MembershipAdminState,
    "status" | "context" | "workspaceId" | "canManageWorkspace" | "canManageOrg"
  >
  onExplain?: (person: { userId: string; name: string }) => void
  /** A seat or a role changed. */
  onChanged?: () => void
}

type Decision = { item: CollabReviewItem; reason: string }

const itemKey = (item: CollabReviewItem) => JSON.stringify([item.workspaceId ?? null, item.userId])
/** One step down: an owner stays an admin, an admin a member. */
const demotedRole = (item: CollabReviewItem): OrgRole =>
  item.role === "owner" ? "admin" : "member"

export function AccessReviews({ admin, onExplain, onChanged }: AccessReviewsProps) {
  const t = useTranslations("workspace.members")
  const tCommon = useTranslations("common")
  const headingId = useId()
  const [busy, setBusy] = useState(false)
  const [limiting, setLimiting] = useState<Decision | null>(null)
  const [ending, setEnding] = useState<Decision | null>(null)
  const { workspaceId } = admin
  const allowed =
    admin.status === "ready" && (workspaceId ? admin.canManageWorkspace : admin.canManageOrg)
  const context = allowed ? admin.context : null
  const list = useAccessReviews(context, workspaceId)
  const { pages, error, reload } = list

  const describe = (cause: unknown) => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return t(key, values)
  }
  const decide = async (
    write: (ready: CurrentCollabContext) => Promise<void>,
    done: string,
    changes = true
  ) => {
    if (!context) return
    setBusy(true)
    try {
      await write(context)
      toast.success(t(done))
      if (changes) onChanged?.()
    } catch (cause) {
      toast.error(t("toast.failed"), { description: describe(cause) })
    } finally {
      setBusy(false)
      setLimiting(null)
      setEnding(null)
      // A refusal can mean somebody else decided it first.
      reload()
    }
  }
  const keep = ({ item, reason }: Decision) =>
    decide(
      (ready) =>
        ready.client.confirmAccessReview(ready.orgId, {
          ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
          userId: item.userId,
          role: item.role,
          reason,
        }),
      "accessReviews.keptToast",
      false
    )
  const limit = ({ item, reason }: Decision, expiresAt: number) =>
    decide(
      (ready) =>
        renewWorkspaceSeat(ready, {
          workspaceId: item.workspaceId!,
          userId: item.userId,
          expiresAt,
          // Only a seat without an end is ever listed.
          expectedExpiresAt: null,
          reason,
        }),
      "accessReviews.limitedToast"
    )
  const end = ({ item, reason }: Decision) =>
    item.workspaceId
      ? decide(
          (ready) =>
            removeFromWorkspace(ready, {
              workspaceId: item.workspaceId!,
              userId: item.userId,
              reason,
            }),
          "accessReviews.removedToast"
        )
      : decide(
          (ready) => changeOrgRole(ready, { userId: item.userId, role: demotedRole(item), reason }),
          "accessReviews.demotedToast"
        )

  // A server from before reviews has nothing to say about them.
  if (!context || (error instanceof CollabError && error.status === 404)) return null
  const setsPeriod = !workspaceId && admin.canManageOrg
  const items = pages?.flatMap((page) => page.items) ?? []
  const last = pages?.at(-1)
  const quiet = !setsPeriod && !items.length && !last?.elsewhere.length
  if (!last || quiet) {
    return error ? (
      <p role="alert" className="text-xs text-destructive" data-testid="access-reviews-error">
        {t("accessReviews.failed", { message: describe(error) })}{" "}
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={reload}>
          {t("serverList.retry")}
        </Button>
      </p>
    ) : null
  }
  const nameOf = (item: CollabReviewItem) => item.displayName || item.userId

  return (
    <section
      id="access-reviews"
      aria-labelledby={headingId}
      className="flex flex-col gap-2 rounded-md border p-3"
      data-testid="access-reviews"
    >
      <h3 id={headingId} className="text-sm font-medium">
        {items.length
          ? t("accessReviews.title", { count: last.total })
          : t("accessReviews.settingTitle")}
      </h3>
      {setsPeriod ? (
        <ReviewPeriod
          value={last.periodDays}
          busy={busy}
          onChange={(periodDays) =>
            void decide(
              (ready) =>
                ready.client.setAccessReviewPolicy(ready.orgId, {
                  periodDays,
                  reason: t("accessReviews.periodReason"),
                }),
              "accessReviews.periodSaved",
              false
            )
          }
        />
      ) : null}
      <StaleAnswer answer={list} data-testid="access-reviews-stale" />
      {items.length ? (
        <>
          {last.periodDays ? (
            <p className="text-xs text-muted-foreground">
              {t("accessReviews.hint", { days: last.periodDays })}
            </p>
          ) : null}
          <ul className="flex flex-col divide-y">
            {items.map((item) => (
              <ReviewRow
                key={itemKey(item)}
                item={item}
                name={nameOf(item)}
                workspace={
                  item.workspaceId && !workspaceId
                    ? item.workspaceName || item.workspaceId
                    : undefined
                }
                busy={busy}
                onKeep={(reason) => void keep({ item, reason })}
                onLimit={(reason) => setLimiting({ item, reason })}
                onEnd={(reason) => setEnding({ item, reason })}
                onExplain={
                  onExplain && (() => onExplain({ userId: item.userId, name: nameOf(item) }))
                }
              />
            ))}
          </ul>
          <MorePages
            list={list}
            hint={t("accessReviews.more", { shown: items.length, total: last.total })}
          />
        </>
      ) : null}
      {last.elsewhere.length ? (
        <p className="text-xs text-muted-foreground" data-testid="access-reviews-elsewhere">
          {t("accessReviews.elsewhere")}{" "}
          {last.elsewhere.map((place, index) => (
            <span key={place.workspaceId}>
              {index ? " · " : null}
              <Link
                href={reviewAccessHref(context.orgId, place.workspaceId, "access-reviews")}
                className="text-foreground underline underline-offset-2 hover:text-primary"
              >
                {t("accessReviews.elsewhereLink", {
                  name: place.workspaceName || place.workspaceId,
                  count: place.count,
                })}
              </Link>
            </span>
          ))}
        </p>
      ) : null}
      <RenewSeatDialog
        mustEnd
        target={limiting && { userId: limiting.item.userId, name: nameOf(limiting.item) }}
        busy={busy}
        onCancel={() => setLimiting(null)}
        onConfirm={(expiresAt) => {
          if (limiting) void limit(limiting, expiresAt)
        }}
      />
      <AlertDialog open={ending !== null} onOpenChange={(open) => !open && setEnding(null)}>
        <AlertDialogContent data-testid="access-review-end">
          {ending ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t(ending.item.workspaceId ? "confirmRemoveTitle" : "accessReviews.demoteTitle", {
                    name: nameOf(ending.item),
                  })}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {ending.item.workspaceId
                    ? t("confirmRemoveBody")
                    : t("accessReviews.demoteBody", {
                        role: t(`orgRole.${demotedRole(ending.item)}`),
                      })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
                <AlertDialogAction
                  disabled={busy}
                  data-testid="access-review-end-confirm"
                  onClick={(event) => {
                    event.preventDefault()
                    void end(ending)
                  }}
                >
                  {t(endLabel(ending.item))}
                </AlertDialogAction>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogContent>
      </AlertDialog>
    </section>
  )
}

function endLabel(item: CollabReviewItem): string {
  if (item.workspaceId) return "accessReviews.remove"
  return item.role === "owner" ? "accessReviews.demoteOwner" : "accessReviews.demoteAdmin"
}

function ReviewPeriod({
  value,
  busy,
  onChange,
}: {
  value: AccessReviewPeriod | null
  busy: boolean
  onChange: (days: AccessReviewPeriod | null) => void
}) {
  const t = useTranslations("workspace.members.accessReviews")
  const id = useId()
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Label htmlFor={id} className="text-xs">
          {t("period")}
        </Label>
        <NativeSelect
          id={id}
          size="sm"
          aria-describedby={`${id}-hint`}
          value={value ?? "off"}
          disabled={busy}
          onChange={({ target }) =>
            onChange(target.value === "off" ? null : (Number(target.value) as AccessReviewPeriod))
          }
        >
          <NativeSelectOption value="off">{t("periodOff")}</NativeSelectOption>
          {ACCESS_REVIEW_PERIODS.map((days) => (
            <NativeSelectOption key={days} value={days}>
              {t("periodDays", { days })}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        {t("periodHint")}
      </p>
    </div>
  )
}

function ReviewRow({
  item,
  name,
  workspace,
  busy,
  onKeep,
  onLimit,
  onEnd,
  onExplain,
}: {
  item: CollabReviewItem
  name: string
  workspace?: string
  busy: boolean
  onKeep: (reason: string) => void
  onLimit: (reason: string) => void
  onEnd: (reason: string) => void
  onExplain?: () => void
}) {
  const t = useTranslations("workspace.members")
  const format = useFormatter()
  const [typed, setTyped] = useState("")
  const reason = typed.trim()
  const blocked = busy || !reason
  const date = (at: number) => format.dateTime(new Date(at), { dateStyle: "medium" })
  const closed = item.workspaceId !== undefined && item.workspaceState !== "active"
  const standing = item.workspaceId
    ? workspace
      ? t("accessReviews.seat", { role: t(`role.${item.role}`), workspace })
      : t("accessReviews.seatHere", { role: t(`role.${item.role}`) })
    : t(`orgRole.${item.role}`)
  const last = item.reviewedByUserId
    ? t("accessReviews.kept", {
        name: item.reviewedByName || t("accessReviews.keptUnknown"),
        date: date(item.decidedAt!),
      })
    : item.decidedAt
      ? t("accessReviews.decided", { date: date(item.decidedAt) })
      : null

  return (
    <li
      className="flex flex-col gap-1.5 py-2 text-xs first:pt-0 last:pb-0"
      data-testid={`access-review-${item.workspaceId ?? "org"}-${item.userId}`}
    >
      <p className="break-words">
        <span className="font-medium" title={item.userId}>
          {name}
        </span>{" "}
        {standing}
        {item.guest ? ` · ${t("accessReviews.guest")}` : null}
      </p>
      <p className="text-muted-foreground">
        {t("accessReviews.granted", { date: date(item.grantedAt) })}
        {last ? ` · ${last}` : null}
        {closed ? ` · ${t("accessReviews.limitClosed")}` : null}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="h-8 min-w-40 flex-1 text-xs"
          value={typed}
          disabled={busy}
          onChange={(event) => setTyped(event.target.value)}
          placeholder={t("accessReviews.reasonPlaceholder")}
          aria-label={t("accessReviews.reasonAria", { name })}
        />
        <Button size="sm" className="h-8 text-xs" disabled={blocked} onClick={() => onKeep(reason)}>
          {t("accessReviews.keep")}
        </Button>
        {item.workspaceId ? (
          <Button
            size="sm"
            variant="outline"
            className="h-8 text-xs"
            disabled={blocked || closed}
            onClick={() => onLimit(reason)}
          >
            {t("accessReviews.limit")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          className="h-8 text-xs text-destructive"
          disabled={blocked}
          onClick={() => onEnd(reason)}
        >
          {t(endLabel(item))}
        </Button>
        {onExplain ? (
          <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={onExplain}>
            {t("accessReviews.explain", { name })}
          </Button>
        ) : null}
      </div>
    </li>
  )
}
