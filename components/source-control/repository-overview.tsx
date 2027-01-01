"use client"

/**
 * The repositories of a workspace in one list: branch, what is to push and to
 * pull, and how many files changed in each. The open one shows its changes and
 * its commit box in place, and everything else on the page is about it.
 *
 * Only there with two repositories or more; one alone needs no heading.
 */

import { Fragment, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  FolderGitIcon,
  LayersIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import type { RepositoryOverview, RepositoryRow } from "@/hooks/git/use-repository-overview"
import { cn } from "@/lib/utils"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"

export function changeCount(status: GitStatus | null): number {
  return status ? status.merge.length + status.staged.length + status.changes.length : 0
}

interface RepositoryOverviewListProps {
  overview: RepositoryOverview
  density?: "compact" | "touch"
  /** Opens the dialog that commits several of them. */
  onCommitSeveral?: () => void
  /** The open repository's changes. */
  children: ReactNode
}

export function RepositoryOverviewList({
  overview: { rows, select },
  density = "compact",
  onCommitSeveral,
  children,
}: RepositoryOverviewListProps) {
  const t = useTranslations("sourceControl")
  const [folded, setFolded] = useState(false)
  const touch = density === "touch"
  const dirty = rows.filter((row) => changeCount(row.status) > 0).length

  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto" data-testid="repository-overview">
      {rows.map((row, index) => (
        <Fragment key={row.root}>
          {row.kind !== "remote" &&
          row.kind !== "unlisted" &&
          rows[index - 1]?.kind !== row.kind &&
          rows.some((other) => other.kind === "taskCopies") ? (
            <p className="shrink-0 px-3 pt-2 pb-0.5 text-[11px] text-muted-foreground">
              {t(`roots.${row.kind}`)}
            </p>
          ) : null}
          <RepositoryHeading
            row={row}
            open={row.active && !folded}
            touch={touch}
            onToggle={() => {
              if (row.active) setFolded((now) => !now)
              else {
                setFolded(false)
                select(row.root)
              }
            }}
          />
          {row.active && !folded ? (
            // Keeps room for a commit box and a few files however many
            // repositories there are; the list of them scrolls.
            <div className="min-h-80 flex-1 border-b" data-testid="repository-overview-open">
              {children}
            </div>
          ) : null}
        </Fragment>
      ))}
      {onCommitSeveral && dirty > 1 ? (
        <div className="shrink-0 p-2">
          <Button
            variant="ghost"
            size="sm"
            className={cn("h-7 w-full gap-1.5 text-xs text-muted-foreground", touch && "h-11")}
            onClick={onCommitSeveral}
            data-testid="commit-several"
          >
            <LayersIcon className="size-3.5" />
            {t("overview.commitSeveral", { count: dirty })}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function RepositoryHeading({
  row,
  open,
  touch,
  onToggle,
}: {
  row: RepositoryRow
  open: boolean
  touch: boolean
  onToggle: () => void
}) {
  const t = useTranslations("sourceControl")
  const { status } = row
  const count = changeCount(status)
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon
  return (
    <Button
      type="button"
      variant="ghost"
      aria-expanded={open}
      aria-current={row.active || undefined}
      title={row.title}
      onClick={onToggle}
      className={cn(
        "h-8 w-full shrink-0 justify-start gap-1.5 rounded-none px-2 text-[13px] font-normal has-[>svg]:px-2",
        touch && "h-11",
        row.active && "font-medium"
      )}
      data-testid={`repository-row-${row.root}`}
    >
      <Chevron className="size-3.5 shrink-0 text-muted-foreground" />
      <FolderGitIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 truncate">{row.label}</span>
      {status ? (
        <span className="min-w-0 shrink-[100] truncate text-[11px] font-normal text-muted-foreground">
          {status.branch ?? t("branches.detached")}
        </span>
      ) : null}
      <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px] font-normal tabular-nums text-muted-foreground">
        {row.error ? (
          <CircleAlertIcon
            className="size-3.5 text-warning-ink"
            aria-label={t("overview.unread", { message: row.error })}
            data-testid={`repository-error-${row.root}`}
          />
        ) : null}
        {status && status.ahead > 0 ? (
          <span
            className="flex items-center"
            aria-label={t("overview.ahead", { count: status.ahead })}
          >
            <ArrowUpIcon aria-hidden className="size-3" />
            {status.ahead}
          </span>
        ) : null}
        {status && status.behind > 0 ? (
          <span
            className="flex items-center"
            aria-label={t("overview.behind", { count: status.behind })}
          >
            <ArrowDownIcon aria-hidden className="size-3" />
            {status.behind}
          </span>
        ) : null}
        {status && count > 0 ? (
          <span
            className={cn(
              "min-w-5 rounded-full bg-(--control-fill) px-1.5 text-center leading-4.5 text-foreground",
              status.merge.length > 0 && "text-destructive"
            )}
            aria-label={
              status.merge.length > 0
                ? t("overview.conflicts", { count, conflicts: status.merge.length })
                : t("overview.changes", { count })
            }
          >
            {count}
          </span>
        ) : null}
      </span>
    </Button>
  )
}
