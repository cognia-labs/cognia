"use client"

/**
 * The collaboration atlas of one Squad run (ADR-0278): the same record as a
 * map, a dependency graph, a timeline and a list. What is selected, filtered
 * and replayed is shared, so changing the view never loses the place.
 *
 * It acts on one thing: who does a task nobody started. Pausing, stopping and
 * approving stay with the controls of the run around it; `onAttend` leads there.
 */

import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react"
import dynamic from "next/dynamic"
import { useFormatter, useTranslations } from "next-intl"
import {
  CoinsIcon,
  HandIcon,
  ListIcon,
  MapIcon,
  MaximizeIcon,
  MinimizeIcon,
  NetworkIcon,
  SearchIcon,
  Rows3Icon,
} from "lucide-react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { Toggle } from "@/components/ui/toggle"
import { useElementWidth } from "@/hooks/use-element-width"
import {
  atlasFrame,
  buildAtlas,
  filterTasks,
  latestHappenings,
  type AtlasApproval,
  type AtlasFilter,
} from "@/lib/execution/atlas/model"
import type { RunCollaborationSource } from "@/lib/execution/run-collaboration-source"
import { formatTokens } from "@/lib/observability/format-utils"
import { cn } from "@/lib/utils"
import { AtlasInspector } from "./atlas-inspector"
import AtlasList from "./atlas-list"
import { AtlasReplay } from "./atlas-replay"
import AtlasTimeline from "./atlas-timeline"
import { TaskStateLabel } from "./atlas-tones"
import type { AtlasSelection, AtlasViewProps, GiveTask } from "./atlas-view"
import { countStates, useAtlasText } from "./use-atlas-text"

const loading = () => <Skeleton className="size-full rounded-none" />
// React Flow is only needed by the two drawn views.
const AtlasMap = dynamic(() => import("./atlas-map"), { ssr: false, loading })
const AtlasGraph = dynamic(() => import("./atlas-graph"), { ssr: false, loading })

export const ATLAS_VIEWS = ["map", "graph", "timeline", "list"] as const
export type AtlasView = (typeof ATLAS_VIEWS)[number]

const VIEW_ICONS = { map: MapIcon, graph: NetworkIcon, timeline: Rows3Icon, list: ListIcon }
const ONLY = ["active", "blocked", "handoffs"] as const
/** Below this the views share a column, and rows become cards. */
const NARROW = 560
/** From here the figures fit beside the views. */
const ROOMY = 800
/** Below this the views are named without their icons. */
const TIGHT = 360
const EVERYONE = "everyone"
/** The outline fill and the pressed fill are one shade apart, so a pressed filter is inked. */
const PRESSED = "data-[state=on]:bg-primary data-[state=on]:text-primary-foreground"

export interface RunAtlasProps {
  /** The execution run, for opening its materials. */
  runId: string
  source: RunCollaborationSource
  approvals?: readonly AtlasApproval[]
  /** The Host stopped answering; this is what it last said. */
  stale?: boolean
  /** A phone opens on the list. */
  initialView?: AtlasView
  /** Take the user to what waits for them. */
  onAttend?: () => void
  onGive?: GiveTask
}

const drawnApproval = (approval: AtlasApproval): AtlasApproval => ({
  id: approval.id,
  type: approval.type,
  title: approval.title,
  status: approval.status,
  childRunId: approval.childRunId,
  createdAt: approval.createdAt,
  resolvedAt: approval.resolvedAt,
})

interface AtlasState {
  view: AtlasView
  /** The replayed moment; absent in the present. */
  moment?: number
  selection?: AtlasSelection
  filter: AtlasFilter
  showTokens: boolean
}

export function RunAtlas({ initialView = "map", onAttend, ...record }: RunAtlasProps) {
  const t = useTranslations("runAtlas")
  const [state, setState] = useState<AtlasState>({
    view: initialView,
    filter: {},
    showTokens: false,
  })
  const [full, setFull] = useState(false)
  // Where the focus goes once the dialog is gone. Until then it holds the focus.
  const next = useRef<() => void>(undefined)
  const fullButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (full) return
    next.current?.()
    next.current = undefined
  }, [full])
  const onFull = (open: boolean) => {
    if (!open) next.current ??= () => fullButton.current?.focus()
    setFull(open)
  }
  // The panel is mounted anew where it is shown, so its place is kept here.
  const panel = (
    <AtlasPanel
      {...record}
      state={state}
      onState={setState}
      full={full}
      onFull={onFull}
      fullButton={fullButton}
      {...(onAttend
        ? {
            onAttend: () => {
              if (!full) return onAttend()
              next.current = onAttend
              onFull(false)
            },
          }
        : {})}
    />
  )
  if (!full) return panel
  return (
    <Dialog open onOpenChange={onFull}>
      <DialogContent
        showCloseButton={false}
        onCloseAutoFocus={(event) => event.preventDefault()}
        className="flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 rounded-none p-0 pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] sm:max-w-none"
      >
        <DialogTitle className="truncate border-b px-3 py-2 text-sm">
          {record.source.run.objective || t("title")}
        </DialogTitle>
        <DialogDescription className="sr-only">{t("fullDescription")}</DialogDescription>
        <div className="min-h-0 flex-1">{panel}</div>
      </DialogContent>
    </Dialog>
  )
}

function AtlasPanel({
  runId,
  source,
  approvals,
  stale,
  state,
  onState,
  full,
  onFull,
  fullButton,
  onAttend,
  onGive,
}: Omit<RunAtlasProps, "initialView"> & {
  state: AtlasState
  onState: React.Dispatch<React.SetStateAction<AtlasState>>
  full: boolean
  onFull: (full: boolean) => void
  fullButton: Ref<HTMLButtonElement>
}) {
  const t = useTranslations("runAtlas")
  const format = useFormatter()
  const root = useRef<HTMLDivElement>(null)
  const width = useElementWidth(root)
  const { view, moment, selection, filter, showTokens } = state
  const patch = useCallback(
    (change: Partial<AtlasState>) => onState((current) => ({ ...current, ...change })),
    [onState]
  )
  const onSelect = useCallback((next: AtlasSelection) => patch({ selection: next }), [patch])
  const onMoment = useCallback((next: number | undefined) => patch({ moment: next }), [patch])
  const setFilter = (next: AtlasFilter) => patch({ filter: next })

  // The questions arrive as a new array with every poll. Only a change in what
  // is drawn from them builds the atlas again.
  const asked = JSON.stringify(approvals?.map(drawnApproval) ?? [])
  const atlas = useMemo(
    () => buildAtlas({ source, approvals: JSON.parse(asked) as AtlasApproval[] }),
    [source, asked]
  )
  const shownMoment = useDeferredValue(moment)
  const frame = useMemo(() => atlasFrame(atlas, shownMoment), [atlas, shownMoment])
  const text = useAtlasText(atlas, frame)
  const kept = useMemo(() => filterTasks(frame, filter), [frame, filter])

  const running = source.run.completedAt === undefined
  const narrow = width > 0 && width < NARROW
  // The panel's own size, not what an open inspector leaves: opening it moves nothing.
  const room = { width, height: full ? width * 0.5 : narrow ? 600 : 520 }
  const tight = width > 0 && width < TIGHT
  // On a narrow screen the details follow the view, which can be longer than the screen.
  const below = narrow && !full
  const details = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (below && selection) details.current?.scrollIntoView?.({ block: "nearest" })
  }, [below, selection])
  const waiting = frame.approvals.filter((approval) => approval.status === "pending").length
  const latest = latestHappenings(atlas, frame)
  const viewProps: AtlasViewProps = {
    atlas,
    frame,
    text,
    selection,
    onSelect,
    kept,
    showTokens,
  }

  // Beside the views where there is room, else under the filters.
  const roomy = width >= ROOMY
  const spent = source.run.maxTokens
    ? t("tokensOfBudget", {
        used: text.tokens(frame),
        budget: formatTokens(source.run.maxTokens),
      })
    : t("tokensUsed", { used: text.tokens(frame) })
  const usage = (
    <span
      className={cn("text-xs text-muted-foreground tabular-nums", roomy && "ml-auto text-right")}
    >
      {source.calls ? (
        <button
          type="button"
          aria-expanded={selection?.kind === "usage"}
          title={t("usage.open")}
          onClick={() =>
            patch({
              selection:
                selection?.kind === "usage" ? undefined : { kind: "usage", id: source.run.id },
            })
          }
          className="rounded-sm underline decoration-dotted underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          {spent}
        </button>
      ) : (
        spent
      )}
      {source.chain && (
        <span className="block" title={t("chainHint", { count: source.chain.runs })}>
          {t(source.chain.partial ? "chainAtLeast" : "chain", {
            tokens: formatTokens(source.chain.tokens),
            cost: format.number(source.chain.costUsd, {
              style: "currency",
              currency: "USD",
              maximumFractionDigits: 4,
            }),
          })}
        </span>
      )}
    </span>
  )

  return (
    <div
      ref={root}
      className={cn(
        "flex min-w-0 flex-col overflow-hidden rounded-lg border bg-card",
        full && "h-full rounded-none border-0"
      )}
      data-testid="run-atlas"
    >
      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={view}
          onValueChange={(next) => next && patch({ view: next as AtlasView })}
          aria-label={t("viewsLabel")}
        >
          {ATLAS_VIEWS.map((item) => {
            const Icon = VIEW_ICONS[item]
            return (
              <ToggleGroupItem
                key={item}
                value={item}
                className="gap-1.5 px-2.5 text-xs text-muted-foreground max-sm:px-2 data-[state=on]:bg-background data-[state=on]:text-foreground data-[state=on]:shadow-sm"
              >
                {!tight && <Icon className="size-3.5" aria-hidden="true" />}
                {t(`views.${item}`)}
              </ToggleGroupItem>
            )
          })}
        </ToggleGroup>
        <Toggle
          size="sm"
          variant="outline"
          pressed={showTokens}
          onPressedChange={(pressed) => patch({ showTokens: pressed })}
          className={cn("gap-1.5 px-2.5 text-xs", PRESSED)}
          {...(tight ? { "aria-label": t("showTokens"), title: t("showTokens") } : {})}
        >
          <CoinsIcon className="size-3.5" aria-hidden="true" />
          {!tight && t("showTokens")}
        </Toggle>
        {roomy && usage}
        <Button
          ref={fullButton}
          size="icon-sm"
          variant="ghost"
          className={cn(!roomy && "ml-auto")}
          aria-label={t(full ? "exitFull" : "openFull")}
          title={t(full ? "exitFull" : "openFull")}
          onClick={() => onFull(!full)}
        >
          {full ? <MinimizeIcon aria-hidden="true" /> : <MaximizeIcon aria-hidden="true" />}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
        <div className="relative min-w-36 flex-1 sm:max-w-56">
          <SearchIcon
            className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            type="search"
            value={filter.text ?? ""}
            onChange={(event) => setFilter({ ...filter, text: event.currentTarget.value })}
            placeholder={t("search")}
            aria-label={t("search")}
            className="h-8 pl-7 text-xs"
          />
        </div>
        <Select
          value={filter.memberId ?? EVERYONE}
          onValueChange={(memberId) =>
            setFilter({ ...filter, memberId: memberId === EVERYONE ? undefined : memberId })
          }
        >
          <SelectTrigger size="sm" className="text-xs" aria-label={t("memberFilter")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={EVERYONE}>{t("everyone")}</SelectItem>
            {atlas.members.map((member) => (
              <SelectItem key={member.id} value={member.id}>
                {member.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {ONLY.map((only) => (
          <Toggle
            key={only}
            size="sm"
            variant="outline"
            pressed={filter.only === only}
            onPressedChange={(pressed) =>
              setFilter({ ...filter, only: pressed ? only : undefined })
            }
            className={cn("px-2.5 text-xs", PRESSED)}
          >
            {t(`only.${only}`)}
          </Toggle>
        ))}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs sm:ml-auto">
          {/* The question itself is asked at the top of the run; this leads there. */}
          {waiting > 0 && onAttend && (
            <button
              type="button"
              onClick={onAttend}
              className="flex items-center gap-1 rounded-sm font-medium text-warning-ink underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <HandIcon className="size-3.5 shrink-0" aria-hidden="true" />
              {t("waitingForYou", { count: waiting })}
            </button>
          )}
          {countStates(frame).map(({ state, count }) =>
            // The link already counts the questions.
            state === "needs_person" && waiting > 0 && onAttend ? null : (
              <TaskStateLabel
                key={state}
                state={state}
                label={t("stateCount", { state: text.taskState(state), count })}
              />
            )
          )}
        </div>
        {!roomy && usage}
      </div>

      {(atlas.partial || stale) && (
        <p role="status" className="border-b bg-warning/10 px-3 py-1.5 text-xs text-warning-ink">
          {t(stale ? "stale" : "partial")}
        </p>
      )}

      <div
        className={cn(
          "grid min-h-0",
          full
            ? "flex-1"
            : narrow
              ? // Rows are read by scrolling the page, not a box in it.
                view === "list"
                ? "h-auto"
                : "h-[600px]"
              : "h-[520px]",
          selection && !narrow && "grid-cols-[minmax(0,1fr)_260px]",
          selection &&
            narrow &&
            !full &&
            (view === "list" ? "grid-rows-[auto_auto]" : "h-auto grid-rows-[340px_auto]"),
          selection && narrow && full && "grid-rows-[minmax(0,1fr)_minmax(0,45%)]"
        )}
      >
        <div className={cn("min-h-0 min-w-0", view === "list" && "overflow-auto")}>
          {frame.tasks.length === 0 && view !== "list" ? (
            <p className="grid size-full place-items-center p-6 text-center text-sm text-muted-foreground">
              {t("noTasks")}
            </p>
          ) : view === "map" ? (
            // The layout depends on the width, so it waits for the first measure.
            width > 0 && <AtlasMap {...viewProps} {...room} wheelZooms={full} />
          ) : view === "graph" ? (
            <AtlasGraph {...viewProps} {...room} wheelZooms={full} />
          ) : view === "timeline" ? (
            <AtlasTimeline {...viewProps} />
          ) : (
            <AtlasList {...viewProps} narrow={narrow} />
          )}
        </div>
        {selection && (
          <div
            ref={details}
            className={cn(
              "flex min-h-0 flex-col border-l",
              narrow && "border-t border-l-0",
              // Clear of what stays put above and below: the tabs and the question's dock.
              below && "scroll-mt-14 scroll-mb-20"
            )}
          >
            <AtlasInspector
              {...viewProps}
              selection={selection}
              runId={runId}
              {...(running && !stale && onGive ? { onGive } : {})}
              onClose={() => patch({ selection: undefined })}
            />
          </div>
        )}
      </div>

      <AtlasReplay
        atlas={atlas}
        moment={moment}
        onMoment={onMoment}
        clock={text.clock}
        running={running}
      />
      <p
        aria-live="polite"
        className="min-h-8 border-t px-3 py-1.5 text-xs text-muted-foreground"
        data-testid="atlas-latest"
      >
        {latest.length > 0 ? (
          <>
            <time dateTime={new Date(latest[0].at).toISOString()} className="tabular-nums">
              {text.clock(latest[0].at)}
            </time>{" "}
            {latest.map(text.happening).join(" ")}
          </>
        ) : (
          t("nothingYet")
        )}
      </p>
    </div>
  )
}
