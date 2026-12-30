"use client"

/**
 * The task cockpit — one place to answer "what is running, what is stuck, what
 * failed" across every execution kind.
 *
 * It used to list four kinds (goal / team / plan / scheduled-task) fanned in
 * from four private stores. Chat turns, workflows, delegations and background
 * jobs — most of what actually runs — could not appear, because the view model
 * it mapped through had no member for them.
 *
 * Now it reads the run journal directly (`useExecutionCockpit`), so a kind
 * shows up here the moment it has a bridge, and controls come from the
 * projection's own `allowedActions` rather than from a per-kind switch.
 *
 * The `?run=` / `?kind=` deep-link contract is unchanged — `run-reducer.ts`
 * stamps `detailsUrl: /agent-runs?run=<id>` into every IM card, and
 * `tests/e2e/agent-runs/goal-control.spec.ts` guards it.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { ActivityIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { AttentionRows } from "@/components/attention/attention-panel"
import { FeaturePageHeader } from "@/components/feature-shell/feature-page-header"
import { FeaturePageShell } from "@/components/feature-shell/feature-page-shell"
import { useAttentionItems } from "@/hooks/attention/use-attention"
import { liveAttentionCount } from "@/lib/attention/project"
import { useExecutionCockpit } from "@/hooks/agent-runs/use-agent-runs"
import { useRunControlActions } from "@/hooks/agent-runs/use-agent-run-actions"
import {
  filterKindLabelKey,
  nestRunRows,
  type CockpitStatusGroup,
} from "@/lib/execution/cockpit-model"
import { EXECUTION_FILTER_KINDS, type ExecutionFilterKind } from "@/lib/execution/monitor-model"
import type { ExecutionRunOrigin } from "@cognia/plugin-contract/types/execution/run"
import { ResponsiveDetailSheet } from "@/components/shared/responsive-detail-sheet"
import { useBreakpoint } from "@/hooks/ui/use-breakpoint"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import { RunDetailPane } from "./run-detail-pane"
import { RunListPane, type WaitingRun } from "./run-list-pane"

export interface AgentRunsPanelProps {
  /** `UnifiedExecutionRow.runId` or `nativeId` — whichever the deep link carried. */
  selectedId?: string
  onSelect: (runId: string | null) => void
  statusGroup?: CockpitStatusGroup | "all"
  onStatusGroup?: (group: CockpitStatusGroup | "all") => void
  filterKind?: ExecutionFilterKind | "all"
  onFilterKind?: (kind: ExecutionFilterKind | "all") => void
  /**
   * Which entry point asked for the run (ADR-0188). Surfaces itself only
   * once a run arrived from somewhere other than this device — with Router +
   * Fusion's Run API off, every run is local and a control with one option is
   * noise, so the header keeps the shape it had before the feature existed.
   */
  origin?: ExecutionRunOrigin | "all"
  onOrigin?: (origin: ExecutionRunOrigin | "all") => void
  /**
   * Only this Squad's runs (ADR-0169). The `/squads` Runs tab is this panel
   * with the Squad pinned, not a second history implementation.
   */
  teamId?: string
  /**
   * Only this Bot installation's runs. The `/bots` Runs section is this panel
   * with the installation pinned, for the same reason the Squad tab is: a Bot
   * run is an `ExecutionRun` like any other, and a second history here would
   * be a second answer to a question this panel already answers.
   */
  botInstallationId?: string
  /**
   * Hosted inside another page. Drops the page header (the host has one) and
   * keeps the list with its filters beside the detail.
   */
  embedded?: boolean
  /** The external agent session a link was about, marked among what waits. */
  highlightedFleetSessionId?: string
  /** What the host adds above the list: a paired device's approvals. */
  notice?: React.ReactNode
  /**
   * Overrides the viewport-derived compact layout.
   *
   * An embedded host sizes this panel by its own container, not the window:
   * the `/bots` Runs card can be ~600px wide on a 1400px monitor, where a
   * viewport answer would seat a fixed 384px list beside a detail it starves.
   * Pass a container measurement; omit to keep the viewport behaviour.
   */
  compact?: boolean
}

export function AgentRunsPanel({
  selectedId,
  onSelect,
  statusGroup = "all",
  onStatusGroup,
  filterKind = "all",
  onFilterKind,
  origin = "all",
  onOrigin,
  teamId,
  botInstallationId,
  embedded = false,
  highlightedFleetSessionId,
  notice,
  compact: compactOverride,
}: AgentRunsPanelProps) {
  const t = useTranslations("agentRuns")
  const {
    rows,
    allRows,
    selectedRow,
    statusTotal,
    statusCounts,
    kindTotal,
    kindCounts,
    isLoading,
    hasMore,
    loadMore,
  } = useExecutionCockpit({
    ...(statusGroup !== "all" ? { statusGroup } : {}),
    ...(filterKind !== "all" ? { kind: filterKind } : {}),
    ...(origin !== "all" ? { origin } : {}),
    ...(teamId ? { teamId } : {}),
    ...(botInstallationId ? { botInstallationId } : {}),
    ...(selectedId ? { selectedId } : {}),
  })
  const actions = useRunControlActions()
  const viewportCompact = useCompactLayout()
  // The page's rail needs the width every console's rail needs; below it the
  // list is the page. A host's card is measured by the host.
  const railFits = useBreakpoint() === "desktop"
  const compact = compactOverride ?? (embedded ? viewportCompact : !railFits)

  /**
   * Deep links carry the RUN id; the row's own key is source-prefixed. Match on
   * either so a `?run=` from an IM card resolves whether the run is currently
   * projected from the journal or from a live broker leg.
   */
  // What waits for a person comes first. A run of this list is shown as that
  // run, with its question; anything else (a chat's tool call, a Squad's gate,
  // an external agent) keeps its own row, and only on the page that counts it.
  const attention = useAttentionItems()
  const { waiting, elsewhere } = useMemo(() => {
    const asked = new Map(
      attention.flatMap((item) =>
        item.source === "run" && !item.stale && item.runId ? [[item.runId, item] as const] : []
      )
    )
    const waiting = rows.flatMap((row): WaitingRun[] => {
      const item = row.runId ? asked.get(row.runId) : undefined
      return item ? [{ row, interrupt: item.interrupt }] : []
    })
    const shown = new Set(waiting.map(({ row }) => row.runId))
    return {
      waiting,
      elsewhere: embedded
        ? []
        : attention.filter((item) => item.source !== "run" || !shown.has(item.runId)),
    }
  }, [attention, rows, embedded])
  // Each run under the run that started it: a delegation's runs under the
  // delegation, a Squad's teammates under its run.
  const nestedRows = useMemo(() => {
    const first = new Set(waiting.map(({ row }) => row.rowId))
    return nestRunRows(rows.filter((row) => !first.has(row.rowId)))
  }, [rows, waiting])
  const selected = useMemo(
    () =>
      selectedId
        ? (rows.find((row) => row.runId === selectedId || row.nativeId === selectedId) ??
          allRows.find((row) => row.runId === selectedId || row.nativeId === selectedId) ??
          selectedRow ??
          null)
        : null,
    [rows, allRows, selectedRow, selectedId]
  )

  /**
   * Whether "No runs match these filters" is true. It is only true when the
   * reader can actually widen the view — a narrowed axis they own a control
   * for. A host that PINS an axis (the `/squads` Runs tab, `kind: "team"`)
   * renders no control for it, so blaming a filter for an empty Squad's list
   * would send the reader looking for a knob that is not on the page.
   */
  const canWiden =
    (onStatusGroup !== undefined && statusGroup !== "all") ||
    (onFilterKind !== undefined && filterKind !== "all") ||
    (onOrigin !== undefined && origin !== "all")

  // Rows carry no origin until something outside this device creates a run, so
  // an always-visible origin control would be a filter with a single answer.
  const showOrigin =
    onOrigin !== undefined &&
    (origin !== "all" || allRows.some((row) => (row.origin ?? "local") !== "local"))

  const selects =
    onFilterKind || showOrigin ? (
      <>
        {/* Rendered only where it is a CONTROL. The `/squads` Runs tab pins the
            kind to `team` and passes no setter, and a dropdown that shows a
            value it will not let you change is a third kind of lie next to the
            chips this component just stopped telling. The pinned scope is
            already named by the page around it. */}
        {onFilterKind ? (
          <Select
            value={filterKind}
            onValueChange={(value) => onFilterKind(value as ExecutionFilterKind | "all")}
          >
            <SelectTrigger
              size="sm"
              aria-label={t("filters.kindLabel")}
              className="min-w-0 flex-1 text-xs"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">
                {kindTotal
                  ? t("filters.kindOption", { label: t("filters.allKinds"), count: kindTotal })
                  : t("filters.allKinds")}
              </SelectItem>
              {EXECUTION_FILTER_KINDS.map((kind) => {
                const label = t(`kind.${filterKindLabelKey(kind)}`)
                return (
                  <SelectItem key={kind} value={kind}>
                    {kindCounts[kind]
                      ? t("filters.kindOption", { label, count: kindCounts[kind] })
                      : label}
                  </SelectItem>
                )
              })}
            </SelectContent>
          </Select>
        ) : null}
        {showOrigin ? (
          <Select
            value={origin}
            onValueChange={(value) => onOrigin?.(value as ExecutionRunOrigin | "all")}
          >
            <SelectTrigger
              size="sm"
              aria-label={t("filters.originLabel")}
              className="min-w-0 flex-1 text-xs"
              data-testid="agent-runs-origin-filter"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("filters.allOrigins")}</SelectItem>
              <SelectItem value="local">{t("filters.originLocal")}</SelectItem>
              <SelectItem value="gateway-api">{t("filters.originGatewayApi")}</SelectItem>
            </SelectContent>
          </Select>
        ) : null}
      </>
    ) : null

  const none = !isLoading && rows.length === 0
  // On a phone there is no detail beside the list to say what fills it, so the
  // list says it: "No runs yet." alone left the reader guessing what a run is.
  const emptyText = none
    ? compact
      ? t(canWiden ? "detail.filteredPrompt" : "detail.emptyPrompt")
      : t(canWiden ? "emptyFiltered" : "empty")
    : undefined

  const list = (
    <RunListPane
      rows={nestedRows}
      waiting={waiting}
      waitingElsewhere={
        elsewhere.length > 0
          ? {
              content: (
                <AttentionRows
                  items={elsewhere}
                  highlightedFleetSessionId={highlightedFleetSessionId}
                />
              ),
              count: liveAttentionCount(elsewhere),
            }
          : undefined
      }
      selectedRowId={selected?.rowId}
      onSelect={onSelect}
      status={{
        value: statusGroup,
        // `statusTotal`, never `allRows.length`: "all" is "release the status
        // axis", not "every run in the journal". Under a host that pins the
        // kind or the Squad those are two different numbers, and the second
        // describes a list this panel cannot render.
        total: statusTotal,
        counts: statusCounts,
        ...(onStatusGroup ? { onChange: onStatusGroup } : {}),
      }}
      selects={selects}
      // Every run waits for someone: the group above already is the list.
      empty={waiting.length > 0 ? undefined : emptyText}
      hasMore={hasMore}
      onLoadMore={loadMore}
      {...(embedded ? { filtersTestId: "agent-runs-embedded-controls" } : {})}
    />
  )

  const detail = (
    <div className="h-full min-w-0 overflow-y-auto px-4" data-testid="agent-runs-detail">
      {selected ? (
        <RunDetailPane key={selected.runId ?? selected.rowId} row={selected} actions={actions} />
      ) : (
        <Empty className="h-full border-none" data-testid="agent-runs-detail-prompt">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <ActivityIcon aria-hidden="true" />
            </EmptyMedia>
            {/* "Select a run" beside an empty list asks for something the
                reader cannot do. Say what fills the list, or which knob hides
                it, instead. */}
            <EmptyTitle className="text-sm">
              {t(none ? (canWiden ? "emptyFiltered" : "empty") : "detail.selectTitle")}
            </EmptyTitle>
            <EmptyDescription className="text-xs">
              {t(
                none
                  ? canWiden
                    ? "detail.filteredPrompt"
                    : "detail.emptyPrompt"
                  : "detail.selectPrompt"
              )}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
    </div>
  )

  const drawer = (
    <ResponsiveDetailSheet
      open={Boolean(selected)}
      onOpenChange={(next) => {
        if (!next) onSelect(null)
      }}
      title={selected?.label ?? t("title")}
      // The run's own masthead names it.
      headerVisuallyHidden
      contentClassName="data-[side=right]:sm:max-w-2xl"
    >
      <div className="min-h-0 flex-1 overflow-y-auto px-4">
        {selected ? (
          <RunDetailPane key={selected.runId ?? selected.rowId} row={selected} actions={actions} />
        ) : null}
      </div>
    </ResponsiveDetailSheet>
  )

  const live = statusCounts.running
  const header = embedded ? null : (
    <FeaturePageHeader
      variant="management"
      icon={<ActivityIcon className="size-5" />}
      title={t("title")}
      description={t("description")}
      summary={statusTotal > 0 ? t("summary", { total: statusTotal, live }) : undefined}
      testId="agent-runs-header"
    />
  )

  if (embedded || compact)
    return (
      <div
        className="flex h-full min-h-0 w-full flex-1 flex-col"
        data-testid="agent-runs-panel"
        {...(embedded ? {} : { "data-bg-target": "chat" })}
      >
        {header}
        {notice}
        <div className="flex min-h-0 flex-1">
          <div className={cn("min-w-0", compact ? "w-full" : "w-76 shrink-0 bg-muted/40")}>
            {list}
          </div>
          {compact ? drawer : <div className="min-w-0 flex-1">{detail}</div>}
        </div>
      </div>
    )

  return (
    <div className="flex h-full min-h-0 w-full flex-1 flex-col" data-testid="agent-runs-panel">
      <FeaturePageShell
        storageId="agent-runs"
        header={header}
        leftPane={{
          label: t("title"),
          content: (
            <>
              {notice}
              {list}
            </>
          ),
          // A fixed rail, as on `/squads` and `/bots`: a row reads no better
          // when the window widens, and the detail needs the width.
          defaultSize: "19rem",
          minSize: "15rem",
          maxSize: "26rem",
        }}
        centerClassName="min-h-0"
      >
        {detail}
      </FeaturePageShell>
    </div>
  )
}
