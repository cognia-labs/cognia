"use client"

/**
 * The repositories of a workspace in one list: branch, what is to push and to
 * pull, and how many files changed in each. The open one shows its changes and
 * its commit box in place, and everything else on the page is about it.
 *
 * Only there with two repositories or more, those of plugins included; one
 * alone needs no heading.
 */

import { Fragment, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import { LayersIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { RepositoryOverview } from "@/hooks/git/use-repository-overview"
import { cn } from "@/lib/utils"
import type { GitStatus } from "@cognia/plugin-contract/types/git/index"
import { RepositoryHeading } from "./repository-heading"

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
  /** What is listed after them: the repositories plugins bring along. */
  more?: ReactNode
}

export function RepositoryOverviewList({
  overview: { rows, select },
  density = "compact",
  onCommitSeveral,
  children,
  more,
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
            id={row.root}
            label={row.label}
            title={row.title}
            detail={row.status ? (row.status.branch ?? t("branches.detached")) : undefined}
            error={row.error}
            ahead={row.status?.ahead}
            behind={row.status?.behind}
            count={changeCount(row.status)}
            conflicts={row.status?.merge.length}
            current={row.active}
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
      {more}
    </div>
  )
}
