"use client"

/**
 * What must hold before a due run starts (ADR-0288 §16): new commits in the
 * workspace, an open issue in a view, or both. Either is a switch with its
 * own explanation, because each reads something different.
 */

import { useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import {
  countActiveIssueFilters,
  EMPTY_ISSUE_FILTER,
  type IssueBoardFilter,
} from "@/lib/issues/board-model"
import {
  BUILTIN_ISSUE_VIEWS,
  DEFAULT_ISSUE_VIEW_ID,
  findIssueView,
  resolveIssueViewPreferences,
} from "@/lib/issues/views"
import { useIssueViewStore } from "@/stores/issues/issue-view-store"
import type { TaskIssueFilter, TaskRunCondition } from "@/types/scheduler"

type MatchingIssues = Extract<TaskRunCondition, { kind: "matching-issues" }>

/** The filter without its empty fields, which is how a condition stores it. */
function compactFilter(filter: IssueBoardFilter): TaskIssueFilter | undefined {
  const kept = Object.entries(filter).filter(([, value]) =>
    typeof value === "string" ? value.trim() : value.length > 0
  )
  return kept.length > 0 ? (Object.fromEntries(kept) as TaskIssueFilter) : undefined
}

/** A view with the filter it has now, in this workspace, on this device. */
function conditionForView(viewId: string, workspaceId: string | undefined): MatchingIssues {
  const { overrides, entityFilters } = useIssueViewStore.getState()
  const view = findIssueView(viewId) ?? BUILTIN_ISSUE_VIEWS[0]
  const { filter } = resolveIssueViewPreferences(
    view,
    overrides[view.id],
    workspaceId ? entityFilters[view.id]?.[workspaceId] : undefined
  )
  const compact = compactFilter(filter)
  return { kind: "matching-issues", viewId: view.id, ...(compact ? { filter: compact } : {}) }
}

/**
 * The same conditions for a task that now belongs to another workspace. A view's
 * filter can name people, labels and projects of the workspace it was copied
 * from, so it is copied again; without a workspace there is nothing to read.
 */
export function conditionsForWorkspace(
  conditions: readonly TaskRunCondition[],
  workspaceId: string | undefined
): TaskRunCondition[] {
  if (!workspaceId) return []
  return conditions.map((condition) =>
    condition.kind === "matching-issues"
      ? conditionForView(condition.viewId, workspaceId)
      : condition
  )
}

export function RunConditionsField({
  value,
  onChange,
  workspaceId,
}: {
  value: readonly TaskRunCondition[]
  onChange: (next: TaskRunCondition[]) => void
  /** The task's workspace. Without one there is nothing to read. */
  workspaceId?: string
}) {
  const t = useTranslations("scheduler.runConditions")
  const tViews = useTranslations("issues.views")
  const newCommits = value.some(({ kind }) => kind === "new-commits")
  const issues = value.find((entry): entry is MatchingIssues => entry.kind === "matching-issues")
  // Read again when the board's own filters change under the open form.
  useIssueViewStore((state) => state.overrides)
  useIssueViewStore((state) => state.entityFilters)
  const current = issues && conditionForView(issues.viewId, workspaceId)

  const set = (kind: TaskRunCondition["kind"], condition: TaskRunCondition | null) => {
    const others = value.filter((entry) => entry.kind !== kind)
    onChange(condition ? [...others, condition] : others)
  }

  const rows = [
    {
      kind: "new-commits" as const,
      checked: newCommits,
      label: t("newCommits"),
      hint: t("newCommitsHint"),
      on: { kind: "new-commits" } as const,
    },
    {
      kind: "matching-issues" as const,
      checked: issues !== undefined,
      label: t("matchingIssues"),
      hint: t("matchingIssuesHint"),
      on: conditionForView(DEFAULT_ISSUE_VIEW_ID, workspaceId),
    },
  ]

  return (
    <fieldset className="space-y-2" data-testid="scheduler-run-conditions">
      <legend className="text-xs font-medium text-muted-foreground">{t("title")}</legend>
      <p className="text-[11px] text-muted-foreground">{t("help")}</p>
      {rows.map((row) => (
        <div key={row.kind} className="space-y-2 rounded-lg border bg-background/50 px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <Label
              htmlFor={`scheduler-condition-${row.kind}`}
              className="cursor-pointer text-sm font-normal"
            >
              {row.label}
            </Label>
            <Switch
              id={`scheduler-condition-${row.kind}`}
              checked={row.checked}
              // One that is on can always be turned off.
              disabled={!workspaceId && !row.checked}
              aria-describedby={`scheduler-condition-${row.kind}-hint`}
              onCheckedChange={(on) => set(row.kind, on ? row.on : null)}
              data-testid={`scheduler-condition-${row.kind}`}
            />
          </div>
          <p
            id={`scheduler-condition-${row.kind}-hint`}
            className="text-[11px] text-muted-foreground"
          >
            {row.hint}
          </p>
          {row.kind === "matching-issues" && issues ? (
            <div className="flex flex-wrap items-center gap-2">
              <Select
                value={issues.viewId}
                onValueChange={(viewId) =>
                  set("matching-issues", conditionForView(viewId, workspaceId))
                }
              >
                <SelectTrigger
                  className="h-9 w-full text-sm sm:w-56"
                  aria-label={t("view")}
                  data-testid="scheduler-condition-view"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BUILTIN_ISSUE_VIEWS.map((view) => (
                    <SelectItem key={view.id} value={view.id}>
                      {tViews(view.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="text-[11px] text-muted-foreground">
                {t("filterCount", {
                  count: countActiveIssueFilters({
                    ...EMPTY_ISSUE_FILTER,
                    ...(issues.filter as Partial<IssueBoardFilter> | undefined),
                  }),
                })}
              </span>
              {current && JSON.stringify(current) !== JSON.stringify(issues) ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => set("matching-issues", current)}
                  data-testid="scheduler-condition-use-filter"
                >
                  {t("useCurrentFilter")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ))}
      {!workspaceId ? (
        <p className="text-[11px] text-muted-foreground" role="note">
          {t("noWorkspace")}
        </p>
      ) : null}
    </fieldset>
  )
}
