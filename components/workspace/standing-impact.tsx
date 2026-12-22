"use client"

/**
 * What pausing, restoring or removing a member does beyond their role and
 * seats, shown before it is confirmed. Restoring brings none of it back.
 */

import { useFormatter, useTranslations } from "next-intl"

import {
  membershipFailureMessage,
  toMembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"
import type { ServerAnswer } from "@/hooks/collab/use-server-answer"
import { CollabError, type CollabMemberResources } from "@/lib/collab/client"

/** Still asking: not yet the moment to confirm. */
export const impactPending = (answer: ServerAnswer<CollabMemberResources>): boolean =>
  !answer.value && !answer.error

export function StandingImpact({
  answer,
  restoring = false,
}: {
  answer: ServerAnswer<CollabMemberResources>
  restoring?: boolean
}) {
  const t = useTranslations("workspace.members")
  const format = useFormatter()
  const { value, error } = answer
  if (!value) {
    // A server from before this has nothing to say about it.
    if (error instanceof CollabError && error.status === 404) return null
    if (!error) {
      return <p className="text-xs text-muted-foreground">{t("impact.loading")}</p>
    }
    const { key, values } = membershipFailureMessage(toMembershipAdminFailure(error))
    return (
      <p role="alert" className="text-xs text-destructive" data-testid="standing-impact-error">
        {t("impact.failed", { message: t(key, values) })}
      </p>
    )
  }
  const services = value.services.filter((service) => restoring || service.state === "active")
  const names = services.map((service) => service.serviceId).join(", ")
  const lines = restoring
    ? [
        ...value.sealedStorage.map((storage) =>
          t("impact.stillSealed", {
            date: format.dateTime(new Date(storage.keptUntil), { dateStyle: "medium" }),
          })
        ),
        services.length ? t("impact.stillPaused", { count: services.length, names }) : null,
        t("impact.grantAgain"),
      ]
    : [
        value.activeRuns ? t("impact.runs", { count: value.activeRuns }) : null,
        value.storageActive ? t("impact.storage") : null,
        value.runGrants ? t("impact.grants", { count: value.runGrants }) : null,
        services.length ? t("impact.services", { count: services.length, names }) : null,
      ]
  const shown = lines.filter((line) => line !== null)
  return shown.length ? (
    <ul
      className="flex list-disc flex-col gap-1 pl-5 text-sm text-muted-foreground"
      data-testid="standing-impact"
    >
      {shown.map((line, index) => (
        <li key={index} className="break-words">
          {line}
        </li>
      ))}
    </ul>
  ) : (
    <p className="text-sm text-muted-foreground" data-testid="standing-impact">
      {t("impact.none")}
    </p>
  )
}
