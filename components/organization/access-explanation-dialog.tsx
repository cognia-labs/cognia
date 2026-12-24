"use client"

/**
 * Why somebody may or may not act in a shared workspace, for the
 * organization's owners and admins.
 *
 * The server answers from the same rules it enforces: which standing opens the
 * workspace, what each action is refused for, and what would remain if the seat
 * went. Read only, and nothing of the person's own content is involved.
 */

import { useEffect, useId, useState } from "react"
import { useFormatter, useTranslations } from "next-intl"
import { CheckIcon, XIcon } from "lucide-react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import { StaleAnswer } from "@/components/workspace/server-list-notes"
import { useServerAnswer } from "@/hooks/collab/use-server-answer"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"
import { COLLAB_ACTIONS } from "@/lib/collab/capabilities"
import type { CollabAccessExplanation } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

export interface AccessExplanationDialogProps {
  context: CurrentCollabContext
  person: { userId: string; name: string }
  onClose: () => void
}

/** Past the end by this much, so a clock slightly ahead of the server's asks only once more. */
const PAST_END_MS = 5_000
const MAX_TIMEOUT_MS = 2_147_483_647

export function AccessExplanationDialog({
  context,
  person,
  onClose,
}: AccessExplanationDialogProps) {
  const t = useTranslations("organization.access")
  const tMembers = useTranslations("workspace.members")
  const workspaceLabel = useId()
  const format = useFormatter()
  const [workspaceId, setWorkspaceId] = useState("")
  const workspaces = useServerAnswer(
    context,
    "workspaces",
    ["workspace", "membership"],
    (current, signal) => current.client.listWorkspaces(current.orgId, { signal })
  )
  const answer = useServerAnswer(
    workspaceId ? context : null,
    JSON.stringify(["access", person.userId, workspaceId]),
    ["membership", "workspace"],
    (current, signal) =>
      current.client.explainAccess(current.orgId, { userId: person.userId, workspaceId, signal })
  )

  // Nothing announces a seat running out, and what it opened goes with it.
  const { value: explanation, reload } = answer
  useEffect(() => {
    const seat = explanation?.seat
    if (!seat?.active || seat.expiresAt === null) return
    const wait = Math.max(seat.expiresAt - Date.now(), 0) + PAST_END_MS
    const timer = setTimeout(reload, Math.min(wait, MAX_TIMEOUT_MS))
    return () => clearTimeout(timer)
  }, [explanation, reload])

  const failure = (cause: unknown) => {
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(cause))
    return (
      <p role="alert" className="text-sm text-destructive">
        {tMembers(key, values)}
      </p>
    )
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto" data-testid="access-explanation">
        <DialogHeader>
          <DialogTitle>{t("title", { name: person.name })}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        {!workspaces.value ? (
          workspaces.error ? (
            failure(workspaces.error)
          ) : (
            <Skeleton className="h-9 w-full" />
          )
        ) : (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor={workspaceLabel}>{t("workspace")}</Label>
            <NativeSelect
              id={workspaceLabel}
              value={workspaceId}
              onChange={(event) => setWorkspaceId(event.target.value)}
            >
              <NativeSelectOption value="" disabled>
                {t("chooseWorkspace")}
              </NativeSelectOption>
              {workspaces.value.map((row) => (
                <NativeSelectOption key={row.id} value={row.id}>
                  {row.name || row.id}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {!workspaceId ? null : !explanation ? (
          answer.error ? (
            failure(answer.error)
          ) : (
            <Skeleton className="h-32 w-full" />
          )
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span data-testid="access-explanation-read-at">
                {t("readAt", {
                  time: format.dateTime(new Date(answer.readAt ?? 0), {
                    dateStyle: "medium",
                    timeStyle: "medium",
                  }),
                })}
              </span>
              <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={reload}>
                {t("refresh")}
              </Button>
            </div>
            <StaleAnswer answer={answer} />
            <Explanation explanation={explanation} />
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Explanation({ explanation }: { explanation: CollabAccessExplanation }) {
  const t = useTranslations("organization.access")
  const tMembers = useTranslations("workspace.members")
  const tCaps = useTranslations("collabCapabilities")
  const format = useFormatter()
  const date = (at: number) => format.dateTime(new Date(at), { dateStyle: "medium" })
  const { seat, sources, actions, withoutSeat } = explanation
  // An action this build has no name for is shown as the server spells it.
  const known: readonly string[] = COLLAB_ACTIONS
  const actionLabel = (action: string) =>
    known.includes(action) ? tCaps(`action.${action}`) : action
  const facts = [
    explanation.orgRole
      ? t("orgRole", { role: tMembers(`orgRole.${explanation.orgRole}`) })
      : t("noOrgRole"),
    seat
      ? [
          t("seat", { role: tMembers(`role.${seat.role}`) }),
          seat.expiresAt === null
            ? t("seatLasts")
            : t(seat.active ? "seatEnds" : "seatEnded", { date: date(seat.expiresAt) }),
        ].join(" · ")
      : t("noSeat"),
    ...(explanation.pausedAt === null ? [] : [t("paused", { date: date(explanation.pausedAt) })]),
    ...(explanation.workspaceState === "active"
      ? []
      : [t(`workspaceState.${explanation.workspaceState}`)]),
  ]
  return (
    <div className="flex flex-col gap-4 text-sm">
      <section>
        <h3 className="font-medium">{t("standing")}</h3>
        <ul className="text-muted-foreground">
          {facts.map((fact) => (
            <li key={fact}>{fact}</li>
          ))}
        </ul>
        <p>
          {sources.length
            ? t("opensBy", {
                sources: sources
                  .map((source) =>
                    t(`source.${source.via}`, { role: tMembers(`role.${source.role}`) })
                  )
                  .join(" · "),
              })
            : t("opensNot")}
        </p>
      </section>
      <section>
        <h3 className="font-medium">{t("actions")}</h3>
        <ul className="flex flex-col gap-1">
          {actions.map(({ action, allowed, reason }) => (
            <li
              key={action}
              className="flex items-start gap-1.5"
              data-testid={`access-explanation-${action}`}
              data-allowed={allowed}
            >
              {allowed ? (
                <CheckIcon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              ) : (
                <XIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span>
                {actionLabel(action)}
                <span className="text-muted-foreground">
                  {" · "}
                  {allowed ? t("allowed") : t(`reason.${reason ?? "role_insufficient"}`)}
                </span>
              </span>
            </li>
          ))}
        </ul>
      </section>
      {seat ? (
        <section data-testid="access-explanation-without-seat">
          <h3 className="font-medium">{t("withoutSeat")}</h3>
          <p className="text-muted-foreground">
            {withoutSeat.actions.length
              ? withoutSeat.actions.map(actionLabel).join(" · ")
              : t("withoutSeatNothing")}
          </p>
        </section>
      ) : null}
    </div>
  )
}
