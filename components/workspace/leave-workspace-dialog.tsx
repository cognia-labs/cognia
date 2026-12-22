"use client"

/**
 * Give up one's own seat in a shared workspace.
 *
 * # Why a successor, and who may be one
 *
 * The server refuses to let the last maintainer seat held by an org member go
 * empty: someone inside the org must still be able to manage the roster. So
 * when this person holds that seat the dialog asks who takes it, and the
 * server moves the role in the same write as the leave. A candidate is
 * somebody already seated here who belongs to the org: a guest could not
 * manage the roster (`workspace.members.manage` is not guest-allowed), and
 * leaving never seats anyone new. For the same reason a guest holding a
 * maintainer seat is never asked: they have no roster to hand over. The choice
 * offered here is an affordance; the server re-checks every part of it under
 * its locks.
 *
 * # What leaving costs
 *
 * Said before anything is sent: the shared conversations, board and files go
 * with the seat, and coming back takes a fresh invitation. Nothing local is
 * deleted.
 */

import { useState } from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"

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
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { isWorkspaceSeatActive } from "@/types/identity"
import type { WorkspaceRosterEntry } from "@/lib/db/identity"

export interface LeavePlan {
  hasSeat: boolean
  /** This person holds the last maintainer seat an org member holds. */
  needsSuccessor: boolean
  /** Seated org members other than this person, who could take that seat. */
  candidates: WorkspaceRosterEntry[]
}

/**
 * What a leave needs, read off the mirrored roster: the same rule the server
 * applies (`plan_workspace_leave`), so the dialog asks for a successor exactly
 * when the server would refuse without one.
 */
export function planLeave(
  roster: WorkspaceRosterEntry[],
  selfUserIds: string[],
  now = Date.now()
): LeavePlan {
  const isSelf = (entry: WorkspaceRosterEntry) => selfUserIds.includes(entry.membership.userId)
  const active = roster.filter(({ membership }) => isWorkspaceSeatActive(membership, now))
  const self = active.find(isSelf)
  const others = active.filter((entry) => !isSelf(entry))
  const otherManagingMaintainer = others.some(
    (entry) => entry.membership.role === "maintainer" && !entry.guest
  )
  return {
    hasSeat: !!self,
    needsSuccessor:
      self?.membership.role === "maintainer" && !self.guest && !otherManagingMaintainer,
    candidates: others.filter((entry) => !entry.guest),
  }
}

export interface LeaveWorkspaceDialogProps {
  open: boolean
  roster: WorkspaceRosterEntry[]
  selfUserIds: string[]
  retainsOrgAccess?: boolean
  busy: boolean
  onCancel: () => void
  onConfirm: (input: { successorUserId?: string }) => void
}

export function LeaveWorkspaceDialog({
  open,
  roster,
  selfUserIds,
  busy,
  retainsOrgAccess = false,
  onCancel,
  onConfirm,
}: LeaveWorkspaceDialogProps) {
  const format = useFormatter()
  const t = useTranslations("workspace.members.leave")
  const tCommon = useTranslations("common")
  const [successor, setSuccessor] = useState<string>("")
  const now = useNow({ updateInterval: 60_000 }).getTime()
  const plan = planLeave(roster, selfUserIds, now)
  // A pick that left the roster since it was made is no pick at all.
  const selected = plan.candidates.find((entry) => entry.membership.userId === successor)
  const picked = selected?.membership.userId ?? ""
  const describeTerm = (expiresAt: number) =>
    t("successorTermEnds", { date: format.dateTime(new Date(expiresAt), { dateStyle: "medium" }) })
  const blocked = !plan.hasSeat || (plan.needsSuccessor && !picked)

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setSuccessor("")
          onCancel()
        }
      }}
    >
      <AlertDialogContent data-testid="workspace-leave-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>{t("title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t(retainsOrgAccess ? "adminBody" : "body")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {plan.needsSuccessor ? (
          plan.candidates.length === 0 ? (
            <p
              className="text-xs text-muted-foreground"
              data-testid="workspace-leave-no-candidates"
            >
              {t("noCandidates")}
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="workspace-leave-successor">{t("successorLabel")}</Label>
              <p className="text-xs text-muted-foreground">{t("successorHint")}</p>
              <Select value={picked} onValueChange={setSuccessor}>
                <SelectTrigger
                  id="workspace-leave-successor"
                  className="w-56"
                  data-testid="workspace-leave-successor"
                >
                  <SelectValue placeholder={t("successorPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {plan.candidates.map((entry) => (
                    <SelectItem key={entry.membership.userId} value={entry.membership.userId}>
                      {entry.user?.displayName ?? entry.membership.userId}
                      {entry.membership.expiresAt
                        ? " · " + describeTerm(entry.membership.expiresAt)
                        : null}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {selected?.membership.expiresAt ? (
                <p role="status" className="text-xs font-medium">
                  {describeTerm(selected.membership.expiresAt)}
                </p>
              ) : null}
            </div>
          )
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel>{tCommon("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            className="bg-destructive text-white hover:bg-destructive/90"
            disabled={busy || blocked}
            data-testid="workspace-leave-confirm"
            onClick={(event) => {
              // Stays open until the write settles; the caller closes it.
              event.preventDefault()
              const latest = planLeave(roster, selfUserIds)
              if (!latest.hasSeat) return
              if (
                latest.needsSuccessor &&
                !latest.candidates.some((row) => row.membership.userId === picked)
              )
                return
              onConfirm(latest.needsSuccessor ? { successorUserId: picked } : {})
            }}
          >
            {t("confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
