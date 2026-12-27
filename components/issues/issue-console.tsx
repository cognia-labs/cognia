"use client"

/**
 * The `/issues` surface — the total board.
 *
 * Reads through the `IssueSourceRegistry`, not straight from Dexie, so the
 * GitHub mirror and agent-task sources light up by registering an adapter with
 * no change here. Reactivity comes from a Dexie live query on the local table:
 * any local write re-emits, which re-runs the registry fan-out. Federated
 * sources refresh on their own cadence and are picked up by the same fan-out.
 *
 * LAYOUT — three bands, and each one exists because the previous single-slot
 * version broke:
 *
 *   - The RAIL (`leftPane`) owns views, delivery containers and labels. All of
 *     that used to sit in `FeaturePageHeader`'s `controls` slot, which renders
 *     inside `overflow-x-auto` with the scrollbar hidden — so on a narrow
 *     window the view tabs and the create button scrolled off the right edge
 *     with nothing on screen to say they were there.
 *   - The HEADER is back to one row: identity, counts, and the primary action.
 *   - The FILTER BAR sits above the board and, crucially, renders a chip per
 *     engaged filter. A count badge on a closed menu is not evidence.
 *
 * Display preferences live in `stores/issues/issue-view-store.ts`, per view.
 * They used to be `useState`, so leaving the route and coming back reset the
 * board every time.
 */

import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import {
  getIssueSyncProvidersRevision,
  subscribeIssueSyncProviders,
} from "@/lib/issues/sync/registry"
import { useTranslations } from "next-intl"
import { CircleDotIcon, PanelLeftIcon, PlusIcon, RefreshCwIcon, UploadIcon } from "lucide-react"
import { toast } from "sonner"

import {
  FeaturePageHeader,
  type FeatureHeaderStatus,
} from "@/components/feature-shell/feature-page-header"
import { FeaturePageShell } from "@/components/feature-shell/feature-page-shell"
import { Button } from "@/components/ui/button"
import { useClientLiveQuery } from "@/hooks/data"
import { useBreakpoint } from "@/hooks/ui"
import { useIssueSyncAvailability } from "./kept-copy-source-state"
import { useAssigneeOptions } from "@/hooks/issues/use-assignee-options"
import { useCollabAssigneeMembers } from "@/hooks/issues/use-collab-assignee-members"
import { collabSelfUserIdOf, useCollabSelf } from "@/hooks/issues/use-collab-self"
import { useGithubSelfLogins } from "@/hooks/issues/use-github-self-logins"
import { useIssueSelection } from "@/hooks/issues/use-issue-selection"
import { useIssueShortcuts } from "@/hooks/issues/use-issue-shortcuts"
import { useUnifiedIssues } from "@/hooks/issues/use-unified-issues"
import { moveIssueRecord, reorderIssueRecords } from "@/lib/issues/service"
import { isAcceptancePending } from "@/lib/issues/state-machine"
import { followQueuedCreate } from "@/lib/issues/shared-create"
import { listIssueProjects } from "@/lib/db/issue-projects"
import { listIssueCycles } from "@/lib/db/issue-cycles"
import { buildPlanningHints } from "@/lib/issues/planning-hints"
import { listLabels } from "@/lib/db/labels"
import {
  actorKey,
  applyIssueFilter,
  buildIssueColumns,
  buildIssueGroups,
  issueRunHint,
  placeInIssueColumn,
  reorderIssueColumn,
  type IssueBoardFilter,
  type IssueDropAction,
} from "@/lib/issues/board-model"
import {
  applyIssueBulkAction,
  canApplyBulkAction,
  type BulkActionContext,
  type IssueBulkAction,
  type IssueBulkReport,
} from "@/lib/issues/bulk-actions"
import { buildIssueLabelCatalogue } from "@/lib/issues/github-label-display"
import { computeCycleProgress, computeProgressFromIssues } from "@/lib/issues/project-progress"
import {
  listRunningIssueIds,
  listSquadRunsByIssue,
  loadIssueViewerContext,
  SELF_ACTOR_KEY,
  type SquadRunRef,
} from "@/lib/issues/run/running"
import { summarizeWakeupCues, type IssueWakeupCue } from "@/lib/issues/wakeups/model"
import { listWorkspaceIssueWakeups } from "@/lib/issues/wakeups/service"
import { getGithubEventIssueRefresher } from "@/lib/issues/github-event-refresh"
import { isSyncedResource } from "@/lib/issues/sync/bindings"
import { summarizeSync, syncSummaryMessage } from "@/lib/issues/sync/describe"
import { runWorkspaceIssueSync } from "@/lib/issues/sync/runner"
import { setSoleFilterValue, toggleFilterValue } from "@/lib/issues/filter-chips"
import {
  applyIssueSort,
  applyViewScope,
  BUILTIN_ISSUE_VIEWS,
  countIssuesPerView,
  findIssueView,
  issueGroupOrderFor,
  resolveIssueViewPreferences,
  type IssueViewerContext,
} from "@/lib/issues/views"
import { useIssueViewStore } from "@/stores/issues/issue-view-store"
import { useProjectStore } from "@/stores/project/project-store"
import type {
  IssueCycle,
  IssueActor,
  IssueStatus,
} from "@cognia/plugin-contract/types/issues/index"
import type {
  IssueSourceKind,
  IssueSourceMutateOptions,
  UnifiedIssueItem,
} from "@/types/issues/unified"
import { makeUnifiedIssueId } from "@/types/issues/unified"
import { DeleteIssueDialog } from "./delete-issue-dialog"
import { CompleteHeldIssueDialog } from "./complete-held-issue-dialog"
import { IssueContextMenu } from "./issue-context-menu"
import { IssueBoard } from "./board/issue-board"
import { IssueFilterBar } from "./filter-bar/issue-filter-bar"
import { IssueBulkToolbar } from "./list/issue-bulk-toolbar"
import { IssueList } from "./list/issue-list"
import { ManageLabelsDialog } from "./rail/manage-labels-dialog"
import { ManageCyclesDialog } from "./rail/manage-cycles-dialog"
import { useTrackerHeaderTabs } from "./tracker-tabs"
import { IssueRail } from "./rail/issue-rail"
import { IssueDetailPanel } from "./issue-detail-panel"
import { CreateIssuePage } from "./create-issue-page"
import { CollabConflictsPanel } from "./collab-conflicts-panel"
import { SyncConflictsPanel } from "./sync-conflicts-panel"
import { ImportIssuesDialog } from "./import/import-issues-dialog"
import { useCollabRefreshStale } from "./collab-refresh-stale-badge"

/** Stable empty reference, so the no-workspace path cannot churn memos. */
const EMPTY_ITEMS: UnifiedIssueItem[] = []

/**
 * The local human has no id — see `IssueActor`. `agentKeys` is filled in from
 * the Character table and the AgentTeam store at runtime
 * (`loadIssueViewerContext`); this is only the pre-load value.
 */
const INITIAL_VIEWER: IssueViewerContext = { selfKey: SELF_ACTOR_KEY, agentKeys: [] }

export interface IssueConsoleProps {
  /** Deep-linked issue (`/issues?id=…`), since a static export has no `[id]`. */
  initialSelectedId?: string
  /**
   * Which source the deep-linked id belongs to (`/issues?…&source=…`). Absent
   * means a local issue; a collaboration notification (ADR-0207) names
   * `collab`, whose ids look the same as local ones.
   */
  initialSelectedSource?: IssueSourceKind
  /**
   * Deep-linked container filter (`/issues?project=…`), which is what the
   * projects console's "view these issues" produces.
   */
  initialProjectId?: string
  /** Deep-linked cycle (`/issues?cycle=…`), from the Cycles tab. */
  initialCycleId?: string
  /**
   * Deep-linked assignee (`/issues?assignee=agent:…`), an `actorKey`; what an
   * agent's profile produces for "view in Issues".
   */
  initialAssignee?: string
}

/** A local issue a move to done would complete over an open hold (ADR-0264 §2). */
function isHeldForAcceptance(item: UnifiedIssueItem): boolean {
  return item.kind === "local" && item.status !== "done" && isAcceptancePending(item.completionHold)
}

const SLOW_SOURCE_MS = 1_000

/** The sources still loading after a second; a quick read is not worth a chip. */
function useSlowSources(loading: readonly IssueSourceKind[]): readonly IssueSourceKind[] {
  const [slow, setSlow] = useState(false)
  const waiting = loading.length > 0
  useEffect(() => {
    if (!waiting) return
    const timer = setTimeout(() => setSlow(true), SLOW_SOURCE_MS)
    return () => {
      clearTimeout(timer)
      setSlow(false)
    }
  }, [waiting])
  return slow ? loading : []
}

export function IssueConsole({
  initialSelectedId,
  initialSelectedSource,
  initialProjectId,
  initialCycleId,
  initialAssignee,
}: IssueConsoleProps) {
  const t = useTranslations("issues")
  useSyncExternalStore(
    subscribeIssueSyncProviders,
    getIssueSyncProvidersRevision,
    getIssueSyncProvidersRevision
  )
  const projectId = useProjectStore((s) => s.activeProjectId)

  const viewId = useIssueViewStore((s) => s.viewId)
  const overrides = useIssueViewStore((s) => s.overrides[s.viewId])
  const railCollapsed = useIssueViewStore((s) => s.railCollapsed)
  const setViewId = useIssueViewStore((s) => s.setViewId)
  const setRailCollapsed = useIssueViewStore((s) => s.setRailCollapsed)
  // Collapsing is a column's affordance. Below `lg` the shell turns the rail
  // into a drawer with its own trigger at the head of the header, so the
  // collapse toggle would be a second control for the same pane, and a
  // collapsed rail would take the drawer's trigger away with it.
  const railIsColumn = useBreakpoint() === "desktop"
  const railShown = !railIsColumn || !railCollapsed
  const entityFilter = useIssueViewStore((s) =>
    projectId ? s.entityFilters[s.viewId]?.[projectId] : undefined
  )
  const setFilter = useIssueViewStore((s) => s.setFilter)
  const setLayout = useIssueViewStore((s) => s.setLayout)
  const setGroupBy = useIssueViewStore((s) => s.setGroupBy)
  const setSort = useIssueViewStore((s) => s.setSort)
  const setDensity = useIssueViewStore((s) => s.setDensity)
  const toggleColumnCollapsed = useIssueViewStore((s) => s.toggleColumnCollapsed)
  const resetView = useIssueViewStore((s) => s.resetView)

  const view = findIssueView(viewId) ?? BUILTIN_ISSUE_VIEWS[0]
  const prefs = useMemo(
    () => resolveIssueViewPreferences(view, overrides, entityFilter),
    [view, overrides, entityFilter]
  )

  /**
   * The filter a deep link (`?project=`, `?cycle=`, `?assignee=`) opens the
   * board with. It narrows this visit only, over the view's saved filter: the
   * person's saved view is never rewritten by a link they followed, and a
   * second link while the board is open (A → B on the same route) replaces
   * the first instead of being ignored. Edits made while it is on stay with
   * it; switching or resetting the view drops it. Derived during render, so
   * a saved filter that hydrates late is still the base.
   */
  const linkKey =
    initialProjectId || initialCycleId || initialAssignee
      ? JSON.stringify([initialProjectId ?? "", initialCycleId ?? "", initialAssignee ?? ""])
      : null
  const [link, setLink] = useState<{
    key: string | null
    dismissed: boolean
    edited?: IssueBoardFilter
  }>({ key: linkKey, dismissed: false })
  if (link.key !== linkKey) setLink({ key: linkKey, dismissed: false })
  const linkActive = link.key !== null && !link.dismissed
  const filter = useMemo(() => {
    if (!linkActive) return prefs.filter
    if (link.edited) return link.edited
    let next = prefs.filter
    if (initialProjectId) next = setSoleFilterValue(next, "issueProjectIds", initialProjectId)
    if (initialCycleId) next = setSoleFilterValue(next, "cycleIds", initialCycleId)
    if (initialAssignee) next = setSoleFilterValue(next, "assignees", initialAssignee)
    return next
  }, [linkActive, link.edited, prefs.filter, initialProjectId, initialCycleId, initialAssignee])
  const selectView = useCallback(
    (id: Parameters<typeof setViewId>[0]) => {
      setLink((current) => ({ key: current.key, dismissed: true }))
      setViewId(id)
    },
    [setViewId]
  )

  const linkedSelectedId = initialSelectedId
    ? makeUnifiedIssueId(initialSelectedSource ?? "local", initialSelectedId)
    : undefined
  const [selectedId, setSelectedId] = useState<string | undefined>(linkedSelectedId)
  // A new `?id=` while the board is open selects that issue too.
  const [lastLinkedSelectedId, setLastLinkedSelectedId] = useState(linkedSelectedId)
  if (linkedSelectedId !== lastLinkedSelectedId) {
    setLastLinkedSelectedId(linkedSelectedId)
    if (linkedSelectedId) setSelectedId(linkedSelectedId)
  }

  /**
   * A shared-workspace create is queued before the server names the issue, so
   * it is followed to delivery and opened then — unless the person has moved
   * on to another issue meanwhile, which a late jump would yank them out of.
   * The ref mirrors the selection for the subscription; written in an effect,
   * not during render.
   */
  const selectedIdRef = useRef(selectedId)
  useEffect(() => {
    selectedIdRef.current = selectedId
  }, [selectedId])
  const sharedCreateFollows = useRef(new Set<() => void>())
  useEffect(() => {
    const follows = sharedCreateFollows.current
    return () => {
      for (const stop of follows) stop()
      follows.clear()
    }
  }, [])
  const followSharedCreate = useCallback(
    (operationId: string) => {
      toast.info(t("create.sharedQueued"))
      const selectedAtQueue = selectedIdRef.current
      const stop = followQueuedCreate(operationId, (outcome) => {
        sharedCreateFollows.current.delete(stop)
        if (outcome.kind !== "delivered") return
        if (selectedIdRef.current !== selectedAtQueue) return
        setSelectedId(makeUnifiedIssueId("collab", outcome.entityId))
      })
      sharedCreateFollows.current.add(stop)
    },
    [t]
  )
  const searchRef = useRef<HTMLInputElement>(null)

  const projects = useClientLiveQuery(
    () => (projectId ? listIssueProjects({ projectId }) : Promise.resolve([])),
    [projectId],
    []
  )
  const labels = useClientLiveQuery(() => listLabels("issue"), [], [])
  const cycles = useClientLiveQuery(
    () => (projectId ? listIssueCycles({ projectId }) : Promise.resolve([])),
    [projectId],
    [] as IssueCycle[]
  )

  /**
   * Every source's rows, live. One subscription feeds the board, the counts,
   * progress and the conflicts panel, so a federated change (an Agent Team
   * task moving, a collaboration pull, a mirror refresh) reaches all of them
   * without a local write to wake it.
   */
  const unified = useUnifiedIssues(projectId ?? undefined)
  const sourceErrors = unified.errors.length
  const slowSources = useSlowSources(unified.loading)
  /** Who counts as "my agents and squads" — every local Character and AgentTeam. */
  const [localViewer, setLocalViewer] = useState<IssueViewerContext>(INITIAL_VIEWER)
  // Who "Me" is on a shared board; shared rows refuse an assignee the
  // collaboration plane cannot name (ADR-0149 §10).
  const collabSelfUserId = collabSelfUserIdOf(useCollabSelf())
  const githubLogins = useGithubSelfLogins()
  /** "Me" has a different name in each source, so the views get all of them. */
  const viewer = useMemo<IssueViewerContext>(
    () => ({
      ...localViewer,
      ...(collabSelfUserId ? { collabUserId: collabSelfUserId } : {}),
      githubLogins,
    }),
    [localViewer, collabSelfUserId, githubLogins]
  )
  /** Local issue ids with an active run — the "N agents working" pill. */
  const runningIds = useClientLiveQuery(
    () => (projectId ? listRunningIssueIds(projectId) : Promise.resolve(new Set<string>())),
    [projectId],
    new Set<string>()
  )
  /** Local issue id to the Squad run that owns it, for the board's squad chip. */
  const squadRuns = useClientLiveQuery(
    () =>
      projectId ? listSquadRunsByIssue(projectId) : Promise.resolve(new Map<string, SquadRunRef>()),
    [projectId],
    new Map<string, SquadRunRef>()
  )
  /**
   * Local issue id to its wakeup cue. Wakeups are scheduler rows in the same
   * database, so this live query follows a rule pausing itself mid-session.
   */
  const wakeupCues = useClientLiveQuery(
    async () =>
      projectId
        ? summarizeWakeupCues(await listWorkspaceIssueWakeups(projectId))
        : new Map<string, IssueWakeupCue>(),
    [projectId],
    new Map<string, IssueWakeupCue>()
  )
  useEffect(() => {
    let cancelled = false
    void loadIssueViewerContext()
      .then((context) => {
        if (!cancelled) setLocalViewer(context)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [projectId])

  /** Federated rows are only meaningful inside a workspace. */
  const visibleFederated = projectId ? unified.items : EMPTY_ITEMS
  /** The local source's rows: progress, cycle tallies and identifiers count only these. */
  const localItems = useMemo(
    () => visibleFederated.filter((item) => item.kind === "local"),
    [visibleFederated]
  )

  /**
   * Local labels PLUS ephemeral rows for GitHub's namespaced ids. Without the
   * second half, `github:bug` resolved to nothing, every chip was filtered out
   * and the filter menu showed the user the literal id.
   */
  const labelsById = useMemo(
    () => buildIssueLabelCatalogue(labels ?? [], visibleFederated),
    [labels, visibleFederated]
  )
  /**
   * The rail's label list is the MERGED catalogue: filtering by a GitHub label
   * is legitimate, so its projections belong here.
   */
  const railLabels = useMemo(
    () => [...labelsById.values()].sort((a, b) => a.name.localeCompare(b.name)),
    [labelsById]
  )
  /**
   * Every WRITE menu gets local labels only. A GitHub projection is not a row
   * in the `labels` table, so offering to apply one would write a synthetic
   * `github:<name>` id into a local issue's `labelIds` — an id that resolves
   * only while that GitHub issue happens to be on the board.
   */
  const writableLabels = useMemo(
    () => [...(labels ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [labels]
  )
  const projectNamesById = useMemo(
    () => new Map((projects ?? []).map((project) => [project.id, project.name])),
    [projects]
  )
  const cyclesById = useMemo(
    () => new Map((cycles ?? []).map((cycle) => [cycle.id, cycle])),
    [cycles]
  )
  const cycleNamesById = useMemo(
    () => new Map((cycles ?? []).map((cycle) => [cycle.id, cycle.name])),
    [cycles]
  )

  const scoped = useMemo(
    () => applyViewScope(visibleFederated, view.scope, viewer),
    [visibleFederated, view.scope, viewer]
  )
  const filtered = useMemo(() => applyIssueFilter(scoped, filter), [scoped, filter])
  const sorted = useMemo(() => applyIssueSort(filtered, prefs.sort), [filtered, prefs.sort])

  const runHint = useMemo(
    () =>
      issueRunHint(
        sorted,
        // `issueRunHint` keys on `unifiedId`; the run index holds local issue ids.
        new Set([...(runningIds ?? [])].map((id) => makeUnifiedIssueId("local", id)))
      ),
    [sorted, runningIds]
  )

  const trackerTabs = useTrackerHeaderTabs("issues")
  const collabStale = useCollabRefreshStale()
  /**
   * The header draws one status chip, so the board's states are ranked: a
   * source that failed to load outranks a stale mirror, which outranks agents
   * at work. Whatever is left follows the description, so nothing goes unsaid.
   */
  const headerFacts: FeatureHeaderStatus[] = [
    ...(sourceErrors > 0
      ? [
          {
            label: t("source.degraded", {
              sources: unified.errors.map(({ kind }) => t(`source.${kind}`)).join(", "),
            }),
            tone: "danger" as const,
            testId: "issue-source-errors",
          },
        ]
      : []),
    ...(collabStale
      ? [{ label: t("freshness.stale"), tone: "warning" as const, testId: "collab-refresh-stale" }]
      : []),
    ...(runHint.running > 0
      ? [
          {
            label: t("board.agentsWorking", { count: runHint.running }),
            tone: "active" as const,
            testId: "issue-agents-working",
          },
        ]
      : []),
  ]
  if (slowSources.length > 0) {
    headerFacts.push({
      label: t("source.loading", {
        sources: slowSources.map((kind) => t(`source.${kind}`)).join(", "),
      }),
      testId: "issue-sources-loading",
    })
  }
  const [headerStatus, ...headerContextFacts] = headerFacts
  const headerContext =
    headerContextFacts.length > 0 ? (
      <span className="inline-flex items-center gap-1.5" data-testid="issue-header-context">
        {headerContextFacts.map((fact, index) => (
          <span key={fact.testId} className="inline-flex items-center gap-1.5">
            {index > 0 ? <span aria-hidden="true">·</span> : null}
            <span data-testid={fact.testId}>{fact.label}</span>
          </span>
        ))}
      </span>
    ) : undefined
  /** The board and the list both speak `unifiedId`; the run index does not. */
  const runningUnifiedIds = useMemo(
    () => new Set([...(runningIds ?? [])].map((id) => makeUnifiedIssueId("local", id))),
    [runningIds]
  )
  const squadRunsByUnifiedId = useMemo(
    () =>
      new Map(
        [...(squadRuns ?? [])].map(([id, ref]) => [makeUnifiedIssueId("local", id), ref] as const)
      ),
    [squadRuns]
  )
  const wakeupCuesByUnifiedId = useMemo(
    () =>
      new Map(
        [...(wakeupCues ?? [])].map(([id, cue]) => [makeUnifiedIssueId("local", id), cue] as const)
      ),
    [wakeupCues]
  )
  // Inside each group the chosen sort holds; only `manual` is the drag order.
  const groupOrder = issueGroupOrderFor(prefs.sort)
  const groups = useMemo(
    () => buildIssueGroups(sorted, prefs.groupBy, groupOrder),
    [sorted, prefs.groupBy, groupOrder]
  )

  /** Rail tallies come from the unfiltered scope — a filter must not hide its own count. */
  const viewCounts = useMemo(
    () => countIssuesPerView(visibleFederated, viewer),
    [visibleFederated, viewer]
  )
  /**
   * `actorKey` → cached display name, for the list's assignee group headings
   * and anywhere else a bare key would otherwise surface.
   */
  const assigneeLabels = useMemo(() => {
    const labels = new Map<string, string>()
    for (const item of scoped) {
      const key = actorKey(item.assignee)
      if (key && item.assignee && !labels.has(key)) {
        labels.set(key, item.assignee.label ?? t(`actor.${item.assignee.kind}`))
      }
    }
    return labels
  }, [scoped, t])
  const labelCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of scoped) {
      for (const labelId of item.labelIds) counts.set(labelId, (counts.get(labelId) ?? 0) + 1)
    }
    return counts
  }, [scoped])
  const projectProgress = useMemo(
    () =>
      computeProgressFromIssues(
        (projects ?? []).map((project) => project.id),
        localItems
      ),
    [projects, localItems]
  )
  /** Blocked, sub-issue progress and due state, once per board pass. */
  const planningHints = useMemo(
    () => buildPlanningHints(visibleFederated, cyclesById),
    [visibleFederated, cyclesById]
  )
  const cycleTallies = useMemo(
    () =>
      computeCycleProgress(
        (cycles ?? []).map((cycle) => cycle.id),
        localItems
      ),
    [cycles, localItems]
  )

  /**
   * The open issue is looked up among every row of the workspace, not only the
   * filtered ones: a deep link must open the issue it names even when the
   * saved filter hides its row, and narrowing the board must not close it.
   */
  const selected = useMemo(
    () => visibleFederated.find((item) => item.unifiedId === selectedId),
    [visibleFederated, selectedId]
  )
  /**
   * Repos bound to the selected issue's own container. Scoped rather than
   * workspace-wide because the GitHub loop runs against the container's repo,
   * so offering another container's would produce a ref the adapter refuses.
   */
  const selectedGithubRepos = useMemo(() => {
    if (!selected?.issueProjectId) return []
    const container = (projects ?? []).find((project) => project.id === selected.issueProjectId)
    return (container?.resources ?? [])
      .filter((resource) => resource.kind === "github-repo")
      .map((resource) => resource.repoFullName)
  }, [selected, projects])

  /**
   * The rows a bulk action would reach, in display order. Built from the same
   * `groups` the list renders so shift-range selects what the eye sees rather
   * than what an unrendered sort produced.
   */
  const orderedIds = useMemo(
    () => groups.flatMap((group) => group.items.map((item) => item.unifiedId)),
    [groups]
  )
  const selection = useIssueSelection(orderedIds)
  const assigneeOptions = useAssigneeOptions()
  // A shared workspace's members, for its shared rows (ADR-0149 §10). Empty
  // for a workspace that is not shared.
  const { options: memberOptions, reload: reloadMembers } = useCollabAssigneeMembers(projectId)
  const knownAssigneeLabels = useMemo(
    () =>
      new Map(
        [...assigneeOptions, ...memberOptions].map((option) => [
          option.key,
          option.actor.label ?? t(`actor.${option.actor.kind}`),
        ])
      ),
    [assigneeOptions, memberOptions, t]
  )
  const itemsById = useMemo(() => new Map(sorted.map((item) => [item.unifiedId, item])), [sorted])
  const checkedItems = useMemo(
    () =>
      [...selection.selectedIds]
        .map((id) => itemsById.get(id))
        .filter((item): item is UnifiedIssueItem => Boolean(item)),
    [selection.selectedIds, itemsById]
  )
  const [deleteTargets, setDeleteTargets] = useState<readonly UnifiedIssueItem[]>([])
  /** Selected rows the delete cannot reach; named in the dialog and left selected. */
  const [deleteKept, setDeleteKept] = useState(0)
  // Held issues a person is completing, waiting for the override reason.
  const [heldCompletion, setHeldCompletion] = useState<{
    items: readonly UnifiedIssueItem[]
    complete: (reason: string | undefined) => Promise<void>
  } | null>(null)
  const [manageLabelsOpen, setManageLabelsOpen] = useState(false)
  const [manageCyclesOpen, setManageCyclesOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const syncAvailability = useIssueSyncAvailability(projects)
  /** Any container bound to something the sync engine or the mirror refreshes. */
  const hasSyncedBinding = (projects ?? []).some((project) =>
    project.resources.some(isSyncedResource)
  )
  /** Local issue id to its printed identifier, for the conflicts panel. */
  const identifiersById = useMemo(
    () => new Map(localItems.map((item) => [item.sourceId, item.identifier])),
    [localItems]
  )

  /**
   * One button for every binding: the GitHub mirror, imported repositories,
   * Lark tasklists and Bitables. Bypasses the watermark, because the reason a
   * user reaches for it is almost always a suspicion that the incremental
   * path missed something.
   */
  async function syncNow() {
    if (!projectId || syncAvailability.reason) return
    setSyncing(true)
    try {
      const result = await runWorkspaceIssueSync({
        projectId,
        full: true,
        credentialContext: { localAuthorization: LOCAL_PERSON_RUN },
      })
      const { level, message } = syncSummaryMessage(summarizeSync(result), t)
      toast[level](message)
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSyncing(false)
    }
  }

  const [createOpen, setCreateOpen] = useState(false)
  const [createStatus, setCreateStatus] = useState<IssueStatus>("backlog")
  /** Set when "Add sub-issue" opened the dialog; cleared when it closes. */
  const [createParent, setCreateParent] = useState<
    { id: string; identifier: string; issueProjectId: string } | undefined
  >(undefined)
  // The sheet, its column and its parent belong to the workspace they were
  // opened in.
  const [createWorkspace, setCreateWorkspace] = useState(projectId)
  if (createWorkspace !== projectId) {
    setCreateWorkspace(projectId)
    setCreateOpen(false)
    setCreateParent(undefined)
  }
  const openCreate = useCallback((status: IssueStatus = "backlog") => {
    setCreateParent(undefined)
    setCreateStatus(status)
    setCreateOpen(true)
  }, [])
  const openCreateSubIssue = useCallback((parent: UnifiedIssueItem) => {
    if (parent.kind !== "local" || !parent.issueProjectId) return
    setCreateParent({
      id: parent.sourceId,
      identifier: parent.identifier,
      issueProjectId: parent.issueProjectId,
    })
    setCreateStatus("backlog")
    setCreateOpen(true)
  }, [])

  useIssueShortcuts({
    create: () => {
      if (projectId) openCreate()
    },
    focusSearch: () => searchRef.current?.focus(),
    next: () => selection.moveCursor(1),
    previous: () => selection.moveCursor(-1),
    open: () => {
      if (selection.cursorId) setSelectedId(selection.cursorId)
    },
    toggleSelect: () => {
      if (selection.cursorId) selection.toggle(selection.cursorId)
    },
    clearSelection: () => {
      if (selection.selectedIds.size > 0) selection.clear()
      else setSelectedId(undefined)
    },
  })

  const updateFilter = useCallback(
    (next: IssueBoardFilter) => {
      if (linkActive) setLink((current) => ({ ...current, edited: next }))
      else if (projectId) setFilter(viewId, projectId, next)
    },
    [linkActive, setFilter, viewId, projectId]
  )

  /**
   * Run one action over a set of issues and say what actually happened.
   *
   * The outcome is reported rather than assumed: a selection mixing local and
   * GitHub rows cannot all be written, and "12 updated" when four were skipped
   * is a claim the user has no way to check.
   */
  const bulkContext = useMemo<BulkActionContext>(
    () => ({
      ...(collabSelfUserId === undefined ? {} : { collabSelfUserId }),
      cycleProjects: new Map((cycles ?? []).map((cycle) => [cycle.id, cycle.issueProjectId])),
    }),
    [collabSelfUserId, cycles]
  )

  const applyBulk = useCallback(
    async (
      targets: readonly UnifiedIssueItem[],
      action: IssueBulkAction,
      options?: IssueSourceMutateOptions
    ) => {
      const by: IssueActor = { kind: "human" }
      // A shared-actor refusal is a skip without a state-machine reason, so
      // name it here when it is why nothing landed.
      const collabRefusal = targets
        .map((item) =>
          canApplyBulkAction(item, action, runningUnifiedIds.has(item.unifiedId), bulkContext)
        )
        .find((verdict) => !verdict.ok && verdict.reason === "collab-actor")
      const outcome = await applyIssueBulkAction(
        targets,
        action,
        by,
        runningUnifiedIds,
        options ? { ...bulkContext, ...options } : bulkContext
      )
      const landed = outcome.applied + outcome.queued
      const summary = [
        outcome.applied > 0 && t("bulk.applied", { count: outcome.applied }),
        outcome.queued > 0 && t("bulk.queued", { count: outcome.queued }),
        outcome.skipped > 0 && t("bulk.skipped", { count: outcome.skipped }),
        outcome.failed > 0 && t("bulk.failed", { count: outcome.failed }),
      ]
        .filter(Boolean)
        .join(" · ")
      if (outcome.failed > 0) {
        toast.error(summary)
      } else if (landed === 0) {
        // Nothing landed: explain with the guard's own reason when there is one.
        toast.error(
          outcome.reason
            ? t(`board.denied.${outcome.reason}`, {
                source: t(
                  `source.${targets.find((item) => item.kind !== "local")?.kind ?? "local"}`
                ),
              })
            : collabRefusal && !collabRefusal.ok && collabRefusal.reason === "collab-actor"
              ? t(`assignee.sharedRefusal.${collabRefusal.refusal}`)
              : t("bulk.nothing")
        )
      } else if (outcome.skipped > 0) {
        toast.warning(summary)
      } else {
        toast.success(summary)
      }
      return outcome
    },
    [runningUnifiedIds, bulkContext, t]
  )

  /**
   * Ask to delete `items`. Only the rows a delete can reach go to the dialog,
   * so its count is what will actually be deleted; the rest (a GitHub mirror,
   * an issue a run holds) stay selected and the dialog says how many.
   */
  const requestDelete = useCallback(
    (items: readonly UnifiedIssueItem[]) => {
      const deletable = items.filter(
        (item) =>
          canApplyBulkAction(
            item,
            { kind: "delete" },
            runningUnifiedIds.has(item.unifiedId),
            bulkContext
          ).ok
      )
      setDeleteKept(items.length - deletable.length)
      setDeleteTargets(deletable)
    },
    [runningUnifiedIds, bulkContext]
  )

  /**
   * Every board action goes through here. Completing issues that are held for
   * acceptance first asks the person why (ADR-0264 §2): a person is never
   * refused, but the move is recorded as an override and the reason goes with
   * it. The whole selection still applies once they confirm.
   */
  const runBulk = useCallback(
    async (
      targets: readonly UnifiedIssueItem[],
      action: IssueBulkAction,
      options?: IssueSourceMutateOptions
    ): Promise<IssueBulkReport | undefined> => {
      const held =
        action.kind === "status" && action.to === "done" && action.overrideReason === undefined
          ? targets.filter(isHeldForAcceptance)
          : []
      if (action.kind !== "status" || held.length === 0) {
        return applyBulk(targets, action, options)
      }
      setHeldCompletion({
        items: held,
        complete: async (reason) => {
          await applyBulk(targets, reason ? { ...action, overrideReason: reason } : action)
        },
      })
      return undefined
    },
    [applyBulk]
  )

  /**
   * The shared right-click menu, wrapped around every row and every card. One
   * menu, one action vocabulary (`IssueBulkAction`) and one capability gate,
   * whether it fires on a single issue or on a selection.
   */
  const renderItemMenu = useCallback(
    (item: UnifiedIssueItem, children: ReactNode) => (
      <IssueContextMenu
        key={item.unifiedId}
        item={item}
        running={runningUnifiedIds.has(item.unifiedId)}
        labels={writableLabels}
        projects={projects ?? []}
        assigneeOptions={assigneeOptions}
        memberOptions={memberOptions}
        cycles={cycles ?? []}
        collabSelfUserId={collabSelfUserId}
        onAction={(action) => void runBulk([item], action)}
        onOpen={() => setSelectedId(item.unifiedId)}
        {...(item.kind === "collab" ? { onMenuOpen: reloadMembers } : {})}
        onRequestDelete={() => requestDelete([item])}
      >
        {children}
      </IssueContextMenu>
    ),
    [
      runningUnifiedIds,
      writableLabels,
      projects,
      assigneeOptions,
      memberOptions,
      reloadMembers,
      cycles,
      collabSelfUserId,
      runBulk,
      requestDelete,
    ]
  )

  /**
   * Pull the change we just made back down from GitHub; the mirror write it
   * makes reaches the board through the GitHub source's subscription.
   * Round-tripping rather than patching the row locally is
   * deliberate: GitHub is the source of truth for these rows, and a local
   * optimistic edit would be a second one. Only the written repository is
   * read, from its checkpoint, not the whole workspace.
   */
  async function handleWritebackCompleted(repoFullName: string) {
    // The write itself already landed; a refresh that fails only leaves the
    // mirror stale until the next sync, which the person should know.
    await getGithubEventIssueRefresher()
      .refreshAfterWrite(repoFullName, { localAuthorization: LOCAL_PERSON_RUN })
      .catch((cause: unknown) =>
        toast.warning(
          t("writeback.refreshFailed", {
            error: cause instanceof Error ? cause.message : String(cause),
          })
        )
      )
  }

  /**
   * Apply a board drop. Denials come back from the pure reducer already
   * classified, so this only has to localize them — the legality decision was
   * made in `lib/issues/board-model.ts`, and `moveIssue` re-checks it at the
   * write boundary so an IM callback or a stale drag can't slip past.
   */
  async function moveLocalIssue(
    item: UnifiedIssueItem,
    to: IssueStatus,
    beforeUnifiedId?: string,
    overrideReason?: string
  ) {
    try {
      const placement = dropPlacement(item, to, beforeUnifiedId)
      const denial = await moveIssueRecord({
        id: item.sourceId,
        to,
        by: { kind: "human" },
        ...(placement?.length ? { placement } : {}),
        ...(overrideReason ? { overrideReason } : {}),
      })
      if (denial && denial !== "issue-not-found") {
        toast.error(t(`board.denied.${denial}`, { source: t("source.local") }))
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  /**
   * The order writes that put a card where it was dropped in another column.
   * Placed among the whole column, rows the filter or the view hides included:
   * below the last card means below the last one on screen. Under a chosen sort
   * the drop picks a column, not a place.
   */
  function dropPlacement(item: UnifiedIssueItem, to: IssueStatus, beforeUnifiedId?: string) {
    if (groupOrder !== "manual") return undefined
    const columnOf = (items: readonly UnifiedIssueItem[]) =>
      buildIssueColumns(items).find((column) => column.status === to)?.items ?? []
    const last = columnOf(sorted).at(-1)?.unifiedId
    return placeInIssueColumn(
      columnOf(visibleFederated),
      item,
      beforeUnifiedId ? { before: beforeUnifiedId } : last ? { after: last } : undefined
    )
  }

  async function handleDrop(action: IssueDropAction) {
    if (action.type === "denied") {
      const item = sorted.find((candidate) => candidate.unifiedId === action.unifiedId)
      toast.error(
        t(`board.denied.${action.reason}`, {
          source: item ? t(`source.${item.kind}`) : t("source.local"),
        })
      )
      return
    }

    const item = sorted.find((candidate) => candidate.unifiedId === action.unifiedId)
    if (!item) return

    if (action.type === "move") {
      if (item.kind !== "local") {
        // The row belongs to its source, and so does its order: only the status
        // is sent, through the same gate and report as its menu.
        await runBulk([item], { kind: "status", to: action.to })
        return
      }
      if (action.to === "done" && isHeldForAcceptance(item)) {
        setHeldCompletion({
          items: [item],
          complete: (reason) => moveLocalIssue(item, action.to, action.beforeUnifiedId, reason),
        })
        return
      }
      await moveLocalIssue(item, action.to, action.beforeUnifiedId)
      return
    }
    if (item.kind !== "local") return

    // A drag within a column sets the manual order, which only the manual sort
    // shows; under any other sort the drop would be written and never seen.
    if (groupOrder !== "manual") {
      toast.info(t("board.reorderNeedsManual"))
      return
    }
    // The whole column, not what the drop happened in: a swimlane or a filter
    // shows a slice of it, and the order written must place the card among all
    // of it.
    const column = buildIssueColumns(visibleFederated).find(
      (candidate) => candidate.status === item.status
    )
    if (!column) return
    const targetIndex = column.items.findIndex(
      (candidate) => candidate.unifiedId === action.overUnifiedId
    )
    if (targetIndex === -1) return
    try {
      await reorderIssueRecords(reorderIssueColumn(column.items, action.unifiedId, targetIndex))
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause))
    }
  }

  /** Shared props for the `CreateIssuePage` surface. */
  const createSurfaceProps = {
    open: createOpen,
    onOpenChange: (open: boolean) => {
      setCreateOpen(open)
      if (!open) setCreateParent(undefined)
    },
    projectId: projectId ?? "",
    projects: projects ?? [],
    status: createStatus,
    parent: createParent,
    onCreated: (issueId: string) => setSelectedId(makeUnifiedIssueId("local", issueId)),
    onSharedQueued: followSharedCreate,
  }

  return (
    <FeaturePageShell
      storageId="issues"
      header={
        <FeaturePageHeader
          variant="management"
          icon={<CircleDotIcon />}
          title={t("title")}
          description={t("pageDescription")}
          context={headerContext}
          summary={t("summary", { count: sorted.length })}
          tabs={trackerTabs}
          status={headerStatus}
          // A leading pane toggle, where Devices and Scheduler draw theirs.
          breadcrumb={
            railIsColumn ? (
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={railCollapsed ? t("rail.show") : t("rail.hide")}
                title={railCollapsed ? t("rail.show") : t("rail.hide")}
                aria-pressed={!railCollapsed}
                onClick={() => setRailCollapsed(!railCollapsed)}
                data-testid="issue-rail-toggle"
              >
                <PanelLeftIcon className="size-4" />
              </Button>
            ) : undefined
          }
          primaryAction={{
            id: "create",
            label: t("create.trigger"),
            icon: PlusIcon,
            onSelect: () => openCreate(),
            disabled: !projectId,
            testId: "issue-create-trigger",
          }}
          secondaryActions={[
            {
              id: "import",
              label: t("import.trigger"),
              icon: UploadIcon,
              onSelect: () => setImportOpen(true),
              disabled: !projectId || (projects ?? []).length === 0,
              testId: "issue-import-trigger",
            },
            {
              id: "sync",
              label: syncAvailability.reason
                ? t(syncAvailability.reason)
                : syncing
                  ? t("sync.running")
                  : t("sync.now"),
              icon: RefreshCwIcon,
              onSelect: () => void syncNow(),
              disabled: !projectId || syncing || !hasSyncedBinding || !syncAvailability.canSync,
              testId: "issue-sync-now",
            },
          ]}
        />
      }
      leftPane={
        !railShown
          ? undefined
          : {
              label: t("rail.label"),
              content: (
                <IssueRail
                  viewId={viewId}
                  viewCounts={viewCounts}
                  onSelectView={selectView}
                  projects={projects ?? []}
                  projectProgress={projectProgress}
                  activeProjectIds={filter.issueProjectIds}
                  onToggleProject={(id) =>
                    updateFilter(toggleFilterValue(filter, "issueProjectIds", id))
                  }
                  labels={railLabels}
                  labelCounts={labelCounts}
                  activeLabelIds={filter.labelIds}
                  onToggleLabel={(id) => updateFilter(toggleFilterValue(filter, "labelIds", id))}
                  onManageLabels={() => setManageLabelsOpen(true)}
                  cycles={cycles ?? []}
                  cycleProgress={cycleTallies}
                  activeCycleIds={filter.cycleIds ?? []}
                  onToggleCycle={(id) => updateFilter(toggleFilterValue(filter, "cycleIds", id))}
                  onManageCycles={() => setManageCyclesOpen(true)}
                />
              ),
            }
      }
      rightPane={
        selected
          ? {
              label: t("detail.properties"),
              // Below `lg` this pane is a Sheet, and an uncontrolled Sheet only
              // opens from its own trigger, so selecting a card in a narrow
              // window used to tick the row and show nothing. The pane exists
              // only while something is selected, so "selected" IS "open", and
              // dismissing the overlay is how that window says "done with this
              // one".
              open: true,
              onOpenChange: (open: boolean) => {
                if (!open) setSelectedId(undefined)
              },
              content: (
                <IssueDetailPanel
                  item={selected}
                  collabSelfUserId={collabSelfUserId}
                  labelsById={labelsById}
                  projectNamesById={projectNamesById}
                  labels={writableLabels}
                  projects={projects ?? []}
                  assigneeOptions={assigneeOptions}
                  cycles={cycles ?? []}
                  items={visibleFederated}
                  onOpenIssue={setSelectedId}
                  onCreateSubIssue={() => openCreateSubIssue(selected)}
                  running={runningUnifiedIds.has(selected.unifiedId)}
                  githubRepos={selectedGithubRepos}
                  onAction={(action, options) => runBulk([selected], action, options)}
                  onRequestDelete={() => requestDelete([selected])}
                  onClose={() => setSelectedId(undefined)}
                  onWritebackCompleted={handleWritebackCompleted}
                />
              ),
            }
          : undefined
      }
      centerClassName="min-h-0"
    >
      <IssueFilterBar
        items={scoped}
        filter={filter}
        onFilterChange={updateFilter}
        layout={prefs.layout}
        onLayoutChange={(layout) => setLayout(viewId, layout)}
        groupBy={prefs.groupBy}
        onGroupByChange={(groupBy) => setGroupBy(viewId, groupBy)}
        sort={prefs.sort}
        onSortChange={(sort) => setSort(viewId, sort)}
        density={prefs.density}
        onDensityChange={(density) => setDensity(viewId, density)}
        onResetView={() => {
          setLink((current) => ({ key: current.key, dismissed: true }))
          resetView(viewId)
        }}
        labelsById={labelsById}
        projectNamesById={projectNamesById}
        cycleNamesById={cycleNamesById}
        knownAssigneeLabels={knownAssigneeLabels}
        searchRef={searchRef}
      />

      <IssueBulkToolbar
        items={checkedItems}
        runningIds={runningUnifiedIds}
        labels={writableLabels}
        projects={projects ?? []}
        assigneeOptions={assigneeOptions}
        memberOptions={memberOptions}
        {...(checkedItems.length > 0 && checkedItems.every((item) => item.kind === "collab")
          ? { onAssigneeMenuOpen: reloadMembers }
          : {})}
        cycles={cycles ?? []}
        bulkContext={bulkContext}
        onAction={(action) => void runBulk(checkedItems, action)}
        onRequestDelete={() => requestDelete(checkedItems)}
        onToggleAll={selection.toggleAll}
        visibleCount={orderedIds.length}
        onClear={selection.clear}
      />

      {prefs.layout === "board" ? (
        <IssueBoard
          loading={unified.loading.length > 0}
          items={sorted}
          groupBy={prefs.groupBy}
          order={groupOrder}
          density={prefs.density}
          assigneeLabels={assigneeLabels}
          labelsById={labelsById}
          projectNamesById={projectNamesById}
          runningIds={runningUnifiedIds}
          squadRuns={squadRunsByUnifiedId}
          wakeupCues={wakeupCuesByUnifiedId}
          planningHints={planningHints}
          columnCollapse={prefs.columnCollapse}
          onToggleColumnCollapsed={(status) => toggleColumnCollapsed(viewId, status)}
          selectedId={selectedId}
          onSelect={setSelectedId}
          onDrop={handleDrop}
          onAddIssue={openCreate}
          renderItemMenu={renderItemMenu}
        />
      ) : (
        <IssueList
          loading={unified.loading.length > 0}
          groups={groups}
          groupBy={prefs.groupBy}
          density={prefs.density}
          labelsById={labelsById}
          projectNamesById={projectNamesById}
          runningIds={runningUnifiedIds}
          planningHints={planningHints}
          assigneeLabels={assigneeLabels}
          selectedId={selectedId}
          onSelect={(id) => {
            // Clicking a row also moves the keyboard cursor, so `j`/`k`
            // continue from where the eye already is rather than from the top.
            selection.setCursorId(id)
            setSelectedId(id)
          }}
          checkedIds={selection.selectedIds}
          onToggleCheck={(id, modifiers) =>
            modifiers.shiftKey ? selection.extendTo(id) : selection.toggle(id)
          }
          cursorId={selection.cursorId}
          renderItemMenu={renderItemMenu}
        />
      )}

      <ManageLabelsDialog
        open={manageLabelsOpen}
        onOpenChange={setManageLabelsOpen}
        labels={writableLabels}
      />

      {projectId ? (
        <ManageCyclesDialog
          open={manageCyclesOpen}
          onOpenChange={setManageCyclesOpen}
          projectId={projectId}
          cycles={cycles ?? []}
          projects={projects ?? []}
          progress={cycleTallies}
        />
      ) : null}

      <CollabConflictsPanel />
      <SyncConflictsPanel
        projectId={projectId}
        identifiersById={identifiersById}
        onOpenIssue={(id) => setSelectedId(makeUnifiedIssueId("local", id))}
      />

      <CompleteHeldIssueDialog
        open={heldCompletion !== null}
        onOpenChange={(open) => {
          if (!open) setHeldCompletion(null)
        }}
        items={heldCompletion?.items ?? []}
        onConfirm={async (reason) => {
          await heldCompletion?.complete(reason)
        }}
      />

      <DeleteIssueDialog
        open={deleteTargets.length > 0}
        onOpenChange={(open) => {
          if (!open) setDeleteTargets([])
        }}
        items={deleteTargets}
        kept={deleteKept}
        onConfirm={async () => {
          await runBulk(deleteTargets, { kind: "delete" })
          // A deleted row leaves the inspector and the selection by itself:
          // both only hold rows that still exist. A row whose delete failed
          // stays selected, so the person can see it and try again.
        }}
      />

      {projectId ? (
        <ImportIssuesDialog
          open={importOpen}
          onOpenChange={setImportOpen}
          projectId={projectId}
          projects={projects ?? []}
          cycles={cycles ?? []}
          initialProjectId={filter.issueProjectIds[0]}
        />
      ) : null}

      {projectId ? (
        <CreateIssuePage
          {...createSurfaceProps}
          labels={writableLabels}
          cycles={cycles ?? []}
          issues={localItems}
        />
      ) : null}
    </FeaturePageShell>
  )
}
