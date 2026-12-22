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
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Skeleton } from "@/components/ui/skeleton"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
  type MembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"
import { COLLAB_ACTIONS } from "@/lib/collab/capabilities"
import type { CollabAccessExplanation, CollabWorkspace } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

export interface AccessExplanationDialogProps {
  context: CurrentCollabContext
  person: { userId: string; name: string }
  onClose: () => void
}

type Loaded<T> = { value: T } | { failure: MembershipAdminFailure } | null

export function AccessExplanationDialog({
  context,
  person,
  onClose,
}: AccessExplanationDialogProps) {
  const t = useTranslations("organization.access")
  const tMembers = useTranslations("workspace.members")
  const workspaceLabel = useId()
  const [workspaces, setWorkspaces] = useState<Loaded<CollabWorkspace[]>>(null)
  const [workspaceId, setWorkspaceId] = useState("")
  const [answer, setAnswer] = useState<{
    workspaceId: string
    result: NonNullable<Loaded<CollabAccessExplanation>>
  } | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void context.client.listWorkspaces(context.orgId, { signal: controller.signal }).then(
      (value) => {
        if (!controller.signal.aborted) setWorkspaces({ value })
      },
      (cause) => {
        if (!controller.signal.aborted) setWorkspaces({ failure: toMembershipAdminFailure(cause) })
      }
    )
    return () => controller.abort()
  }, [context])

  useEffect(() => {
    if (!workspaceId) return
    const controller = new AbortController()
    const { signal } = controller
    void context.client
      .explainAccess(context.orgId, { userId: person.userId, workspaceId, signal })
      .then(
        (value) => {
          if (!signal.aborted) setAnswer({ workspaceId, result: { value } })
        },
        (cause) => {
          if (!signal.aborted)
            setAnswer({ workspaceId, result: { failure: toMembershipAdminFailure(cause) } })
        }
      )
    return () => controller.abort()
  }, [context, person.userId, workspaceId])

  const failure = (value: MembershipAdminFailure) => {
    const { key, values } = membershipFailureMessage(value)
    return (
      <p role="alert" className="text-sm text-destructive">
        {tMembers(key, values)}
      </p>
    )
  }
  const result = answer?.workspaceId === workspaceId ? answer.result : null

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto" data-testid="access-explanation">
        <DialogHeader>
          <DialogTitle>{t("title", { name: person.name })}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>
        {!workspaces ? (
          <Skeleton className="h-9 w-full" />
        ) : "failure" in workspaces ? (
          failure(workspaces.failure)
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
        {!workspaceId ? null : !result ? (
          <Skeleton className="h-32 w-full" />
        ) : "failure" in result ? (
          failure(result.failure)
        ) : (
          <Explanation explanation={result.value} />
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
