"use client"

/**
 * Issue list for the mobile (Capacitor) shell.
 *
 * Read-mostly, following `components/mobile/agent-teams/team-board-mobile.tsx`:
 * no touch drag, no inline editing on the rows. The tables are
 * companion-synced, so the board has contents to show. The phone's writes are
 * the few that matter away from a desk (spec 2026-09-06 D8): a new issue from
 * the header's plus button, and status, assignee and a comment from the detail
 * sheet. Each is a queued job for the host, never a local write.
 *
 * Deep links arrive with the same parameters the desktop board reads
 * (`app/(app)/issues/page.tsx`): `?project=`, `?cycle=` and `?assignee=` narrow the
 * list, shown as removable chips, and `?id=` opens the issue. The phone holds
 * only the local issue tables, so a link to a GitHub, shared or agent row
 * (`?source=`) says this device cannot open it instead of opening nothing.
 */

import { PlusIcon } from "lucide-react"
import { useMemo, useState } from "react"
import { useTranslations } from "next-intl"

import { LabelChip } from "@/components/labels/label-chip"
import { IssuePriorityIcon, IssueStatusIcon } from "@/components/issues/issue-glyphs"
import { Badge } from "@/components/ui/badge"
import { useDexieFirstQuery } from "@/hooks/data/use-dexie-first-query"
import { ListSkeleton } from "@/components/mobile/discover/list-skeleton"
import { listIssues } from "@/lib/db/issues"
import { listIssueProjects } from "@/lib/db/issue-projects"
import { listIssueCycles } from "@/lib/db/issue-cycles"
import { buildPlanningHints } from "@/lib/issues/planning-hints"
import { PlanningBadges } from "@/components/issues/planning/planning-badges"
import { TrackerTabs } from "@/components/issues/tracker-tabs"
import { MobileBackButton } from "@/components/mobile/shell/mobile-back-button"
import { Button } from "@/components/ui/button"
import { listLabels } from "@/lib/db/labels"
import { ActiveFilterChips } from "@/components/issues/filter-bar/active-filter-chips"
import {
  actorKey,
  applyIssueFilter,
  buildIssueGroups,
  EMPTY_ISSUE_FILTER,
  isIssueFilterActive,
  type IssueBoardFilter,
} from "@/lib/issues/board-model"
import {
  collectActiveFilterChips,
  removeFilterChip,
  setSoleFilterValue,
} from "@/lib/issues/filter-chips"
import { listActiveIssueRunIssueIds } from "@/lib/db/issue-runs"
import { toUnifiedIssue } from "@/lib/issues/sources/local-source"
import { useProjectStore } from "@/stores/project/project-store"
import { IssueCreateSheet } from "./issue-create-sheet"
import { IssueDetailSheet } from "./issue-detail-sheet"
import type { IssueCycle, IssueStatus } from "@cognia/plugin-contract/types/issues/index"
import type { IssueSourceKind } from "@/types/issues/unified"
import type { LabelRow } from "@/types/labels"
import { cn } from "@/lib/utils"

export interface IssuesMobileBodyProps {
  /** Deep-linked issue id from `/issues?id=…`. */
  initialSelectedId?: string
  /** `?source=`: which source the deep-linked id belongs to. Absent means local. */
  initialSelectedSource?: IssueSourceKind
  /** `?project=`: narrow to one delivery container. */
  initialProjectId?: string
  /** `?cycle=`: narrow to one cycle. */
  initialCycleId?: string
  /** `?assignee=`: narrow to one assignee, an `actorKey`. */
  initialAssignee?: string
}

/** The filter a deep link asks for, applied once when the page opens. */
function deepLinkFilter({
  initialProjectId,
  initialCycleId,
  initialAssignee,
}: IssuesMobileBodyProps): IssueBoardFilter {
  let filter = EMPTY_ISSUE_FILTER
  if (initialProjectId) filter = setSoleFilterValue(filter, "issueProjectIds", initialProjectId)
  if (initialCycleId) filter = setSoleFilterValue(filter, "cycleIds", initialCycleId)
  if (initialAssignee) filter = setSoleFilterValue(filter, "assignees", initialAssignee)
  return filter
}

export function IssuesMobileBody(props: IssuesMobileBodyProps) {
  const { initialSelectedId, initialSelectedSource } = props
  /** A deep link to a row this device has no copy of: GitHub, shared, agent boards. */
  const linkedElsewhere =
    initialSelectedId && initialSelectedSource && initialSelectedSource !== "local"
      ? initialSelectedSource
      : undefined
  const t = useTranslations("issues")
  const projectId = useProjectStore((s) => s.activeProjectId)

  // Dexie-first: each read kicks a targeted pull for its own table, so a phone
  // that has never synced the tracker fills in rather than rendering an empty
  // board it has no way to correct.
  const issuesQuery = useDexieFirstQuery({
    query: () => (projectId ? listIssues({ projectId }) : Promise.resolve([])),
    deps: [projectId],
    initial: [] as Awaited<ReturnType<typeof listIssues>>,
    table: "issues",
  })
  const rows = issuesQuery.data
  const projects = useDexieFirstQuery({
    query: () => (projectId ? listIssueProjects({ projectId }) : Promise.resolve([])),
    deps: [projectId],
    initial: [] as Awaited<ReturnType<typeof listIssueProjects>>,
    table: "issueProjects",
  }).data
  const labels = useDexieFirstQuery({
    query: () => listLabels("issue"),
    deps: [],
    initial: [] as LabelRow[],
    table: "labels",
  }).data
  /** Issues an agent run holds, from this phone's synced copy of the runs. */
  const runningIds = useDexieFirstQuery({
    query: () =>
      projectId ? listActiveIssueRunIssueIds(projectId) : Promise.resolve(new Set<string>()),
    deps: [projectId],
    initial: new Set<string>(),
    table: "issueRuns",
  }).data
  const cycles = useDexieFirstQuery({
    query: () => (projectId ? listIssueCycles({ projectId }) : Promise.resolve([])),
    deps: [projectId],
    initial: [] as IssueCycle[],
    table: "issueCycles",
  }).data

  const labelsById = useMemo(
    () => new Map((labels ?? []).map((label) => [label.id, label])),
    [labels]
  )
  const projectNamesById = useMemo(
    () => new Map((projects ?? []).map((project) => [project.id, project.name])),
    [projects]
  )

  const cycleNamesById = useMemo(
    () => new Map((cycles ?? []).map((cycle) => [cycle.id, cycle.name])),
    [cycles]
  )
  const cyclesById = useMemo(
    () => new Map((cycles ?? []).map((cycle) => [cycle.id, cycle])),
    [cycles]
  )
  const unified = useMemo(() => (rows ?? []).map(toUnifiedIssue), [rows])
  const planningHints = useMemo(
    () => buildPlanningHints(unified, cyclesById),
    [unified, cyclesById]
  )
  // Follow deep-link filter changes while the compact body stays mounted (A → B).
  const filterLinkKey = JSON.stringify([
    props.initialProjectId ?? "",
    props.initialCycleId ?? "",
    props.initialAssignee ?? "",
  ])
  const [lastFilterLinkKey, setLastFilterLinkKey] = useState(filterLinkKey)
  const [filter, setFilter] = useState<IssueBoardFilter>(() => deepLinkFilter(props))
  if (filterLinkKey !== lastFilterLinkKey) {
    setLastFilterLinkKey(filterLinkKey)
    setFilter(deepLinkFilter(props))
  }
  const filtered = useMemo(() => applyIssueFilter(unified, filter), [unified, filter])
  const chips = useMemo(() => collectActiveFilterChips(filter), [filter])
  /** `actorKey` to display name, from the rows on this phone, for the assignee chip. */
  const assigneeLabels = useMemo(() => {
    const labels = new Map<string, string>()
    for (const item of unified) {
      const key = actorKey(item.assignee)
      if (key && item.assignee && !labels.has(key)) {
        labels.set(key, item.assignee.label ?? t(`actor.${item.assignee.kind}`))
      }
    }
    return labels
  }, [unified, t])
  const groups = useMemo(() => buildIssueGroups(filtered, "status"), [filtered])
  const total = groups.reduce((sum, group) => sum + group.items.length, 0)
  const selectionLinkKey = JSON.stringify([initialSelectedId ?? "", linkedElsewhere ?? ""])
  const [lastSelectionLinkKey, setLastSelectionLinkKey] = useState(selectionLinkKey)
  const [showLinkedElsewhere, setShowLinkedElsewhere] = useState(Boolean(linkedElsewhere))

  /**
   * The deep link used to set a highlight and stop there — `?id=` tinted a row
   * that nothing could open. It now seeds the detail sheet, so a link from a
   * notification actually arrives somewhere.
   */
  const [openId, setOpenId] = useState<string | undefined>(
    linkedElsewhere ? undefined : initialSelectedId
  )
  if (selectionLinkKey !== lastSelectionLinkKey) {
    setLastSelectionLinkKey(selectionLinkKey)
    setShowLinkedElsewhere(Boolean(linkedElsewhere))
    setOpenId(linkedElsewhere ? undefined : initialSelectedId)
  }
  const [createOpen, setCreateOpen] = useState(false)
  const openItem =
    unified.find((candidate) => candidate.sourceId === openId) ?? null

  return (
    <div className="flex h-full min-h-0 w-full flex-col" data-testid="issues-mobile-body">
      <header className="safe-area-pt flex flex-col gap-2 border-b px-4 py-3">
        <div className="flex items-center gap-2">
          <MobileBackButton />
          <h1 className="text-base font-semibold">{t("title")}</h1>
          {/* "No issues" beside the empty board said the same thing twice. */}
          {total > 0 ? (
            <Badge variant="secondary" className="font-normal">
              {t("summary", { count: total })}
            </Badge>
          ) : null}
          <span className="flex-1" />
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={t("create.trigger")}
            disabled={!projectId}
            onClick={() => setCreateOpen(true)}
            data-testid="issues-mobile-create-trigger"
          >
            <PlusIcon className="size-4" />
          </Button>
        </div>
        <TrackerTabs active="issues" compact />
        {chips.length > 0 ? (
          <ActiveFilterChips
            chips={chips}
            projectNamesById={projectNamesById}
            cycleNamesById={cycleNamesById}
            assigneeLabels={assigneeLabels}
            labelsById={labelsById}
            onRemove={(chip) => setFilter((current) => removeFilterChip(current, chip))}
            onClearAll={() => setFilter(EMPTY_ISSUE_FILTER)}
          />
        ) : null}
      </header>

      {showLinkedElsewhere && linkedElsewhere ? (
        <div
          className="flex flex-col items-center gap-3 px-6 py-16 text-center"
          data-testid="issues-mobile-unavailable"
        >
          <p className="text-sm font-medium">
            {t("mobile.unavailableSource", { source: t(`source.${linkedElsewhere}`) })}
          </p>
          <p className="text-sm text-muted-foreground">{t("mobile.unavailableSourceHint")}</p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setShowLinkedElsewhere(false)}
            data-testid="issues-mobile-unavailable-dismiss"
          >
            {t("mobile.showIssues")}
          </Button>
        </div>
      ) : total === 0 && issuesQuery.isSyncing ? (
        // "No issues" and "this phone has not pulled the board yet" are
        // different answers, and until these tables synced the second was
        // always rendered as the first.
        <ListSkeleton rows={3} testId="issues-mobile-skeleton" className="p-4" />
      ) : total === 0 && isIssueFilterActive(filter) && unified.length > 0 ? (
        <div
          className="flex flex-col items-center gap-3 px-6 py-16 text-center"
          data-testid="issues-mobile-filtered-empty"
        >
          <p className="text-sm text-muted-foreground">{t("mobile.filteredEmpty")}</p>
          <Button size="sm" variant="outline" onClick={() => setFilter(EMPTY_ISSUE_FILTER)}>
            {t("toolbar.clearFilters")}
          </Button>
        </div>
      ) : total === 0 ? (
        <div
          className="flex flex-col items-center gap-3 px-6 py-16 text-center"
          data-testid="issues-mobile-empty"
        >
          <p className="text-sm text-muted-foreground">{t("board.empty")}</p>
          {/* The header's plus is a 32px glyph in a corner; an empty board is
              the moment the reader is looking for the way to start one. */}
          {projectId ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() => setCreateOpen(true)}
              data-testid="issues-mobile-empty-create"
            >
              <PlusIcon className="size-4" aria-hidden />
              {t("create.trigger")}
            </Button>
          ) : null}
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {groups.map((group) => (
            <section key={group.key} data-testid={`issues-mobile-group-${group.key}`}>
              <header className="sticky top-0 z-10 flex items-center gap-2 border-b bg-background/95 px-4 py-1.5 backdrop-blur">
                <IssueStatusIcon status={group.key as IssueStatus} />
                <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t(`status.${group.key as IssueStatus}`)}
                </h2>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {group.items.length}
                </span>
              </header>
              <ul>
                {group.items.map((item) => (
                  <li key={item.unifiedId}>
                    <button
                      type="button"
                      onClick={() => setOpenId(item.sourceId)}
                      data-testid={`issues-mobile-row-${item.sourceId}`}
                      className={cn(
                        "flex w-full flex-col gap-1.5 border-b px-4 py-3 text-left",
                        "focus-visible:ring-ring/50 focus-visible:outline-none focus-visible:ring-[3px]",
                        openId === item.sourceId && "bg-accent"
                      )}
                    >
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {item.identifier}
                      </span>
                      {item.priority !== "none" ? (
                        <IssuePriorityIcon priority={item.priority} />
                      ) : null}
                      <span className="flex-1" />
                      <span
                        className={cn(
                          "truncate text-[11px] text-muted-foreground",
                          !item.assignee && "italic opacity-70"
                        )}
                      >
                        {item.assignee
                          ? (item.assignee.label ?? t(`actor.${item.assignee.kind}`))
                          : t("actor.unassigned")}
                      </span>
                    </div>
                    <p className="text-sm font-medium leading-snug">{item.title}</p>
                    <div className="flex flex-wrap items-center gap-1">
                      {item.triage === "pending" ? (
                        <Badge
                          variant="secondary"
                          className="h-5 px-1.5 text-[10px] font-normal"
                          data-testid={`issues-mobile-row-triage-${item.sourceId}`}
                        >
                          {t("triage.badge")}
                        </Badge>
                      ) : null}
                      <PlanningBadges item={item} hint={planningHints.get(item.unifiedId)} />
                      {item.issueProjectId && projectNamesById.get(item.issueProjectId) ? (
                        <Badge variant="outline" className="h-5 px-1.5 text-[10px] font-normal">
                          {projectNamesById.get(item.issueProjectId)}
                        </Badge>
                      ) : null}
                      {item.labelIds
                        .map((id) => labelsById.get(id))
                        .filter((label): label is LabelRow => Boolean(label))
                        .map((label) => (
                          <LabelChip key={label.id} label={label} className="h-5 text-[10px]" />
                        ))}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}

      <IssueCreateSheet
        open={createOpen}
        onOpenChange={setCreateOpen}
        projectId={projectId}
        projects={projects ?? []}
      />

      <IssueDetailSheet
        item={openItem}
        onOpenChange={(open) => {
          if (!open) setOpenId(undefined)
        }}
        labelsById={labelsById}
        projectNamesById={projectNamesById}
        cycleNamesById={cycleNamesById}
        items={unified}
        hint={openItem ? planningHints.get(openItem.unifiedId) : undefined}
        runActive={openItem ? (runningIds?.has(openItem.sourceId) ?? false) : false}
      />
    </div>
  )
}
