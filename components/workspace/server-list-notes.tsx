"use client"

/** What a list read straight from the collaboration server says about itself. */

import { useFormatter, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import type { ServerAnswer } from "@/hooks/collab/use-server-answer"
import type { ServerPages } from "@/hooks/collab/use-server-pages"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"

/** The rows are from before a read that failed: when they were true, and another try. */
export function StaleAnswer({
  answer,
  "data-testid": testId = "server-list-stale",
}: {
  answer: Pick<ServerAnswer<unknown>, "readAt" | "error" | "reload">
  "data-testid"?: string
}) {
  const t = useTranslations("workspace.members")
  const format = useFormatter()
  if (!answer.error || answer.readAt === null) return null
  const { key, values } = membershipFailureMessage(toMembershipAdminFailure(answer.error))
  return (
    <p role="alert" className="text-xs text-destructive" data-testid={testId}>
      {t("serverList.stale", {
        time: format.dateTime(new Date(answer.readAt), { dateStyle: "medium", timeStyle: "short" }),
        message: t(key, values),
      })}{" "}
      <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={answer.reload}>
        {t("serverList.retry")}
      </Button>
    </p>
  )
}

/** The way to the rows after the ones shown. */
export function MorePages({
  list,
  hint,
}: {
  list: Pick<ServerPages<unknown>, "hasMore" | "loadingMore" | "loadMore" | "moreError">
  /** What is not shown yet. */
  hint?: string
}) {
  const t = useTranslations("workspace.members")
  if (!list.hasMore) return null
  const failure = list.moreError
    ? membershipFailureMessage(toMembershipAdminFailure(list.moreError))
    : null
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {hint ? <span>{hint}</span> : null}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="h-7 text-xs"
        disabled={list.loadingMore}
        onClick={list.loadMore}
      >
        {t("serverList.loadMore")}
      </Button>
      {failure ? (
        <span role="alert" className="text-destructive">
          {t("serverList.moreFailed", { message: t(failure.key, failure.values) })}
        </span>
      ) : null}
    </div>
  )
}
