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

/** How many services are named; the rest are counted. */
const NAMED_SERVICES = 5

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
  // The names are a few of them; the counts are of all.
  const count = restoring ? value.pausedServicesTotal : value.activeServicesTotal
  const few = value.services
    .filter((service) => (service.state === "active") !== restoring)
    .slice(0, NAMED_SERVICES)
    .map((service) => service.serviceId)
    .join(", ")
  const rest = count - Math.min(count, NAMED_SERVICES)
  const names = rest ? t("impact.names", { names: few, rest }) : few
  const lines = restoring
    ? [
        ...value.sealedStorage.map((storage) =>
          t("impact.stillSealed", {
            date: format.dateTime(new Date(storage.keptUntil), { dateStyle: "medium" }),
          })
        ),
        count ? t("impact.stillPaused", { count, names }) : null,
        t("impact.grantAgain"),
      ]
    : [
        value.activeRuns ? t("impact.runs", { count: value.activeRuns }) : null,
        value.storageActive ? t("impact.storage") : null,
        value.runGrants ? t("impact.grants", { count: value.runGrants }) : null,
        count ? t("impact.services", { count, names }) : null,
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
