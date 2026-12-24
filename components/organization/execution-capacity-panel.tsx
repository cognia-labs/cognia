"use client"

/**
 * What the organization's self-hosted runs reserve right now, across every
 * Host, against what the operator allows. Reserved is what a run asked for,
 * not what it uses; traffic and provider cost are measured nowhere, and the
 * panel says so rather than showing a number.
 */

import { useId } from "react"
import { useFormatter, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { MorePages } from "@/components/workspace/server-list-notes"
import { useExecutionCapacity } from "@/hooks/collab/use-member-resources"
import {
  membershipFailureMessage,
  toMembershipAdminFailure,
} from "@/hooks/workspace/use-membership-admin"
import { CollabError, type CollabExecutionHeld } from "@/lib/collab/client"
import type { CurrentCollabContext } from "@/lib/collab/runtime-client"

const DIMENSIONS = ["runs", "cpuMillis", "memoryMib", "pids", "storageMib", "inodes"] as const
type Dimension = (typeof DIMENSIONS)[number]

export function ExecutionCapacityPanel({ context }: { context: CurrentCollabContext }) {
  const t = useTranslations("organization.people.capacity")
  const tMembers = useTranslations("workspace.members")
  const format = useFormatter()
  const headingId = useId()
  const list = useExecutionCapacity(context)
  const { pages, readAt, error, reload } = list
  // Limits and the total are the organization's on every page: the last read is the newest.
  const value = pages?.at(-1) ?? null
  const members = pages?.flatMap((page) => page.members) ?? []
  if (error instanceof CollabError && error.status === 404) return null
  const failure = error ? membershipFailureMessage(toMembershipAdminFailure(error)) : null
  // Without limits the organization runs nothing here, and has nothing to show.
  if (!failure && (!value || (!value.limits && value.held.runs === 0))) return null

  const amount = (dimension: Dimension, held: number) =>
    t(`amount.${dimension}`, {
      value: format.number(dimension === "cpuMillis" ? held / 1000 : held, {
        maximumFractionDigits: 2,
      }),
    })
  const limitOf = (dimension: Dimension) =>
    dimension === "runs" ? value?.limits?.maxRuns : value?.limits?.org[dimension]
  const summary = (held: CollabExecutionHeld) =>
    (["runs", "cpuMillis", "memoryMib", "storageMib"] as const)
      .map((dimension) => amount(dimension, held[dimension]))
      .join(" · ")

  return (
    <section
      aria-labelledby={headingId}
      className="flex flex-col gap-3 rounded-md border p-3 text-xs"
      data-testid="execution-capacity"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-medium">
          {t("title")}
        </h3>
        <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={reload}>
          {t("refresh")}
        </Button>
      </div>
      {failure ? (
        <p role="alert" className="text-destructive" data-testid="execution-capacity-error">
          {t("failed", { message: tMembers(failure.key, failure.values) })}
        </p>
      ) : null}
      {value && readAt !== null ? (
        <>
          <p className="text-muted-foreground">
            {t("scope", {
              time: format.dateTime(new Date(readAt), { dateStyle: "medium", timeStyle: "short" }),
            })}
          </p>
          <ul className="grid gap-3 sm:grid-cols-2">
            {DIMENSIONS.map((dimension) => {
              const held = value.held[dimension]
              const limit = limitOf(dimension)
              return (
                <li key={dimension} className="flex flex-col gap-1">
                  <div className="flex justify-between gap-2">
                    <span>{t(`dimension.${dimension}`)}</span>
                    <span className="text-muted-foreground tabular-nums">
                      {limit === undefined
                        ? amount(dimension, held)
                        : t("of", {
                            held: amount(dimension, held),
                            limit: amount(dimension, limit),
                          })}
                    </span>
                  </div>
                  {limit ? (
                    <Progress
                      value={Math.min(100, Math.round((held / limit) * 100))}
                      aria-label={t(`dimension.${dimension}`)}
                    />
                  ) : null}
                </li>
              )
            })}
          </ul>
          {members.length ? (
            <ul className="flex flex-col divide-y" aria-label={t("byMember")}>
              {members.map((member) => (
                <li
                  key={member.userId}
                  className="flex flex-wrap justify-between gap-2 py-1.5"
                  data-testid={`execution-capacity-${member.userId}`}
                >
                  <span className="font-medium" title={member.userId}>
                    {member.displayName || member.userId}
                  </span>
                  <span className="text-muted-foreground tabular-nums">{summary(member.held)}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <MorePages list={list} hint={t("membersMore")} />
          <p className="text-muted-foreground">{t("unmeasured")}</p>
        </>
      ) : null}
    </section>
  )
}
