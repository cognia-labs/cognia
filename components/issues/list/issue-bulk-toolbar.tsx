"use client"

/**
 * The "N selected" band above the list.
 *
 * Placement and shape follow `components/memory/memory-bulk-toolbar.tsx`: it
 * lives INSIDE the centre pane above the rows, gated on a non-empty selection,
 * so it pushes the list rather than floating over the row you are aiming at.
 *
 * Every action reports what it actually did. A mixed selection of local and
 * GitHub rows cannot all be edited, and "12 updated" when four were skipped is
 * a lie the user has no way to catch — `applyIssueBulkAction` counts, and this
 * surfaces the count.
 */

import { TagIcon, TrashIcon, UserIcon, XIcon } from "lucide-react"
import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  countApplicableItems,
  type BulkActionContext,
  type IssueBulkAction,
} from "@/lib/issues/bulk-actions"
import { assigneeOptionsForItems } from "@/lib/issues/menu-model"
import { ISSUE_PRIORITIES, ISSUE_STATUSES } from "@cognia/plugin-contract/types/issues/index"
import type { IssueCycle, IssueProject } from "@cognia/plugin-contract/types/issues/index"
import type { UnifiedIssueItem } from "@/types/issues/unified"
import { defaultLabelColor, type LabelRow } from "@/types/labels"
import type { AssigneeOption } from "../assignee-picker"
import { IssuePriorityIcon, IssueStatusIcon } from "../issue-glyphs"

export interface IssueBulkToolbarProps {
  items: readonly UnifiedIssueItem[]
  runningIds: ReadonlySet<string>
  labels: readonly LabelRow[]
  projects: readonly IssueProject[]
  assigneeOptions: readonly AssigneeOption[]
  /** The shared workspace's members; offered only when every ticked row is shared. */
  memberOptions?: readonly AssigneeOption[]
  /** The assignee menu opened; a shared board refreshes its member roster here. */
  onAssigneeMenuOpen?: () => void
  cycles?: readonly IssueCycle[]
  /** What the gate knows beyond each row: who "Me" is on a shared board. */
  bulkContext?: BulkActionContext
  onAction: (action: IssueBulkAction) => void
  onRequestDelete: () => void
  /** Ticks every row currently on screen; a second call clears. */
  onToggleAll?: () => void
  /** How many rows are on screen, for the select-all label. */
  visibleCount?: number
  onClear: () => void
}

/** How many of the selected rows an option would reach. */
function ReachCount({ count }: { count: number }) {
  return <span className="text-xs tabular-nums text-muted-foreground">{count}</span>
}

export function IssueBulkToolbar({
  items,
  runningIds,
  labels,
  projects,
  assigneeOptions: baseAssigneeOptions,
  memberOptions,
  onAssigneeMenuOpen,
  cycles = [],
  bulkContext,
  onAction,
  onRequestDelete,
  onToggleAll,
  visibleCount,
  onClear,
}: IssueBulkToolbarProps) {
  const t = useTranslations("issues")

  if (items.length === 0) return null

  const assigneeOptions = assigneeOptionsForItems(items, baseAssigneeOptions, memberOptions)

  /**
   * How many of the selection an action would touch. Rendered next to each
   * option so a mixed selection says up front that it will only reach some of
   * the rows, instead of reporting it afterwards.
   */
  const applicable = (action: IssueBulkAction) =>
    countApplicableItems(items, action, runningIds, bulkContext)

  const deletable = applicable({ kind: "delete" })
  /** A cycle none of the selected rows can go into is not an option here. */
  const offeredCycles = cycles
    .map((cycle) => ({ cycle, count: applicable({ kind: "cycle", cycleId: cycle.id }) }))
    .filter(({ count }) => count > 0)

  return (
    <div
      className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-primary/5 px-3 py-2"
      data-testid="issue-bulk-toolbar"
      role="toolbar"
      aria-label={t("bulk.label")}
    >
      <span className="text-sm font-medium tabular-nums" data-testid="issue-bulk-count">
        {t("bulk.selected", { count: items.length })}
      </span>

      {/*
        Select-all lives here rather than in a list header: the toolbar is
        already on screen the moment one row is ticked, which is exactly when
        "and the rest" gets reached for.
      */}
      {onToggleAll && visibleCount !== undefined && visibleCount > items.length ? (
        <Button
          size="sm"
          variant="ghost"
          className="h-7 px-2 text-xs"
          onClick={onToggleAll}
          data-testid="issue-bulk-select-all"
        >
          {t("bulk.selectAll", { count: visibleCount })}
        </Button>
      ) : null}

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="outline" data-testid="issue-bulk-status">
            {t("detail.status")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-48">
          {ISSUE_STATUSES.map((status) => {
            const count = applicable({ kind: "status", to: status })
            return (
              <DropdownMenuItem
                key={status}
                disabled={count === 0}
                onSelect={() => onAction({ kind: "status", to: status })}
                data-testid={`issue-bulk-status-${status}`}
              >
                <IssueStatusIcon status={status} />
                <span className="flex-1">{t(`status.${status}`)}</span>
                <ReachCount count={count} />
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="outline" data-testid="issue-bulk-priority">
            {t("detail.priority")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-48">
          {ISSUE_PRIORITIES.map((priority) => {
            const count = applicable({ kind: "priority", to: priority })
            return (
              <DropdownMenuItem
                key={priority}
                disabled={count === 0}
                onSelect={() => onAction({ kind: "priority", to: priority })}
                data-testid={`issue-bulk-priority-${priority}`}
              >
                <IssuePriorityIcon priority={priority} />
                <span className="flex-1">{t(`priority.${priority}`)}</span>
                <ReachCount count={count} />
              </DropdownMenuItem>
            )
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu
        {...(onAssigneeMenuOpen
          ? {
              onOpenChange: (open: boolean) => {
                if (open) onAssigneeMenuOpen()
              },
            }
          : {})}
      >
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="outline" data-testid="issue-bulk-assignee">
            <UserIcon className="size-4" />
            {t("detail.assignee")}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-52">
          <DropdownMenuItem
            disabled={applicable({ kind: "assignee", to: null }) === 0}
            onSelect={() => onAction({ kind: "assignee", to: null })}
            data-testid="issue-bulk-assignee-none"
          >
            <span className="flex-1 italic">{t("actor.unassigned")}</span>
            <ReachCount count={applicable({ kind: "assignee", to: null })} />
          </DropdownMenuItem>
          {assigneeOptions.map((option) => (
            <DropdownMenuItem
              key={option.key}
              disabled={applicable({ kind: "assignee", to: option.actor }) === 0}
              onSelect={() => onAction({ kind: "assignee", to: option.actor })}
              data-testid={`issue-bulk-assignee-${option.key}`}
            >
              <span className="min-w-0 flex-1 truncate">
                {option.actor.label ?? t(`actor.${option.actor.kind}`)}
              </span>
              <ReachCount count={applicable({ kind: "assignee", to: option.actor })} />
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>

      {labels.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" data-testid="issue-bulk-labels">
              <TagIcon className="size-4" />
              {t("detail.labels")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-52">
            <DropdownMenuLabel>{t("bulk.addLabel")}</DropdownMenuLabel>
            {labels.map((label) => (
              <DropdownMenuItem
                key={`add-${label.id}`}
                disabled={applicable({ kind: "addLabel", labelId: label.id }) === 0}
                onSelect={() => onAction({ kind: "addLabel", labelId: label.id })}
                data-testid={`issue-bulk-add-label-${label.id}`}
              >
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-full"
                  style={{ backgroundColor: label.color ?? defaultLabelColor(label.name) }}
                />
                <span className="min-w-0 flex-1 truncate">{label.name}</span>
                <ReachCount count={applicable({ kind: "addLabel", labelId: label.id })} />
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("bulk.removeLabel")}</DropdownMenuLabel>
            {labels.map((label) => (
              <DropdownMenuItem
                key={`remove-${label.id}`}
                disabled={applicable({ kind: "removeLabel", labelId: label.id }) === 0}
                onSelect={() => onAction({ kind: "removeLabel", labelId: label.id })}
                data-testid={`issue-bulk-remove-label-${label.id}`}
              >
                <span className="min-w-0 flex-1 truncate">{label.name}</span>
                <ReachCount count={applicable({ kind: "removeLabel", labelId: label.id })} />
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {projects.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" data-testid="issue-bulk-project">
              {t("detail.project")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-52">
            {projects.map((project) => (
              <DropdownMenuItem
                key={project.id}
                disabled={applicable({ kind: "project", issueProjectId: project.id }) === 0}
                onSelect={() => onAction({ kind: "project", issueProjectId: project.id })}
                data-testid={`issue-bulk-project-${project.id}`}
              >
                <span aria-hidden>{project.icon ?? "📁"}</span>
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                <ReachCount count={applicable({ kind: "project", issueProjectId: project.id })} />
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      {cycles.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" data-testid="issue-bulk-cycle">
              {t("planning.cycle")}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-52">
            <DropdownMenuItem
              disabled={applicable({ kind: "cycle", cycleId: null }) === 0}
              onSelect={() => onAction({ kind: "cycle", cycleId: null })}
              data-testid="issue-bulk-cycle-none"
            >
              <span className="min-w-0 flex-1 truncate italic">{t("planning.noCycle")}</span>
              <ReachCount count={applicable({ kind: "cycle", cycleId: null })} />
            </DropdownMenuItem>
            {offeredCycles.map(({ cycle, count }) => (
              <DropdownMenuItem
                key={cycle.id}
                onSelect={() => onAction({ kind: "cycle", cycleId: cycle.id })}
                data-testid={`issue-bulk-cycle-${cycle.id}`}
              >
                <span className="min-w-0 flex-1 truncate">{cycle.name}</span>
                <ReachCount count={count} />
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <Button
        size="sm"
        variant="ghost"
        className="text-destructive hover:text-destructive"
        disabled={deletable === 0}
        onClick={onRequestDelete}
        data-testid="issue-bulk-delete"
      >
        <TrashIcon className="size-4" />
        {t("context.delete")}
      </Button>

      <span className="flex-1" />

      <Button size="sm" variant="ghost" onClick={onClear} data-testid="issue-bulk-clear">
        <XIcon className="size-4" />
        {t("bulk.clear")}
      </Button>
    </div>
  )
}
