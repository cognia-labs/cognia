"use client"

/**
 * One repository in a list of several: its name, what it is on, what is to
 * send and to take, and how many files changed. Opens and closes what is under
 * it.
 */

import type { ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleAlertIcon,
  FolderGitIcon,
  type LucideIcon,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

interface RepositoryHeadingProps {
  id: string
  label: string
  title?: string
  icon?: LucideIcon
  /** What it is on: a branch, a stream. */
  detail?: string
  /** Why the last look at it failed. */
  error?: string | null
  ahead?: number
  behind?: number
  count: number
  conflicts?: number
  /** The one the rest of the page is about. */
  current?: boolean
  open: boolean
  touch?: boolean
  onToggle: () => void
  /** Drawn at the end, outside the part that opens it. */
  menu?: ReactNode
}

export function RepositoryHeading({
  id,
  label,
  title,
  icon: Icon = FolderGitIcon,
  detail,
  error = null,
  ahead = 0,
  behind = 0,
  count,
  conflicts = 0,
  current = false,
  open,
  touch = false,
  onToggle,
  menu,
}: RepositoryHeadingProps) {
  const t = useTranslations("sourceControl")
  const Chevron = open ? ChevronDownIcon : ChevronRightIcon
  return (
    <div className="flex shrink-0 items-center">
      <Button
        type="button"
        variant="ghost"
        aria-expanded={open}
        aria-current={current || undefined}
        title={title}
        onClick={onToggle}
        className={cn(
          "h-8 min-w-0 flex-1 justify-start gap-1.5 rounded-none px-2 text-[13px] font-normal has-[>svg]:px-2",
          touch && "h-11",
          current && "font-medium"
        )}
        data-testid={`repository-row-${id}`}
      >
        <Chevron className="size-3.5 shrink-0 text-muted-foreground" />
        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">{label}</span>
        {detail ? (
          <span className="min-w-0 shrink-[100] truncate text-[11px] font-normal text-muted-foreground">
            {detail}
          </span>
        ) : null}
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-[11px] font-normal tabular-nums text-muted-foreground">
          {error ? (
            <CircleAlertIcon
              className="size-3.5 text-warning-ink"
              aria-label={t("overview.unread", { message: error })}
              data-testid={`repository-error-${id}`}
            />
          ) : null}
          {ahead > 0 ? (
            <span className="flex items-center" aria-label={t("overview.ahead", { count: ahead })}>
              <ArrowUpIcon aria-hidden className="size-3" />
              {ahead}
            </span>
          ) : null}
          {behind > 0 ? (
            <span
              className="flex items-center"
              aria-label={t("overview.behind", { count: behind })}
            >
              <ArrowDownIcon aria-hidden className="size-3" />
              {behind}
            </span>
          ) : null}
          {count > 0 ? (
            <span
              className={cn(
                "min-w-5 rounded-full bg-(--control-fill) px-1.5 text-center leading-4.5 text-foreground",
                conflicts > 0 && "text-destructive"
              )}
              aria-label={
                conflicts > 0
                  ? t("overview.conflicts", { count, conflicts })
                  : t("overview.changes", { count })
              }
            >
              {count}
            </span>
          ) : null}
        </span>
      </Button>
      {menu}
    </div>
  )
}
