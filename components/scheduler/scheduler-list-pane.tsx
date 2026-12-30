"use client"

/**
 * The scheduler list pane (ADR-0179 §4): search, the filter bar, a bulk
 * strip while anything is checked, then one flat run of rows.
 *
 * Two exports, same as the inbox: `SchedulerListPane` is the bare content
 * for the desktop resizable panel; `SchedulerListSidebar` wraps it in the
 * collapsible `<Sidebar>` chrome the tablet tier uses.
 *
 * Nothing here decides order or which rows are visible. The page hands over
 * `items` already filtered and ordered, and `signalByItem` from
 * `deriveAttention`, so this pane cannot disagree with the overview about
 * what needs the user.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import {
  useVirtualizer,
  defaultRangeExtractor,
  observeElementRect,
  measureElement,
} from "@tanstack/react-virtual"
import { useTranslations } from "next-intl"
import { AnimatePresence, motion, useReducedMotion } from "motion/react"
import { AlertTriangleIcon, SearchIcon, XIcon } from "lucide-react"

import { Checkbox } from "@/components/ui/checkbox"
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group"
import { Sidebar, SidebarContent, SidebarFooter, SidebarHeader } from "@/components/ui/sidebar"
import { Surface } from "@/components/surface/surface"
import { cn } from "@/lib/utils"
import type { AttentionSignal } from "@/lib/scheduler/attention"
import { duplicateNames } from "@/lib/scheduler/duplicate-names"
import type { SchedulerListFilterState } from "@/hooks/scheduler/use-scheduler-list-filter"
import type { ScheduledItemKind, UnifiedScheduledItem } from "@/types/scheduler/unified"

import { TaskListEmptyState } from "./empty-states"
import { SchedulerFilterBar } from "./scheduler-filter-bar"
import { SchedulerListRow } from "./scheduler-list-row"
import { LAYOUT_ANIMATION_ROW_LIMIT, listItemVariants, staticIf } from "./scheduler-motion"

export interface SchedulerListPaneProps {
  /** Filtered and ordered; what the rows render. */
  items: readonly UnifiedScheduledItem[]
  /** Every item before filtering, for the footer's "N of M". */
  totalCount: number
  filter: SchedulerListFilterState
  signalByItem: ReadonlyMap<string, AttentionSignal | null>
  sourceErrors: Partial<Record<ScheduledItemKind, unknown>>
  selectedId: string | null
  highlightedId?: string | null
  checkedIds: readonly string[]
  onSelect: (item: UnifiedScheduledItem) => void
  onToggleCheck: (item: UnifiedScheduledItem) => void
  /** Check every visible row. */
  onCheckAll: () => void
  onClearChecks: () => void
  onCreate: () => void
  /** The bulk toolbar, mounted by the page so it can own the confirm dialog. */
  bulkToolbar?: React.ReactNode
  /**
   * An item that was just added (by the user, a template, a clone or an
   * agent). Its row is scrolled into view and ringed until the page clears it.
   */
  justCreatedId?: string | null
}

type SchedulerRowsProps = Pick<
  SchedulerListPaneProps,
  "items" | "signalByItem" | "selectedId" | "highlightedId" | "onSelect" | "justCreatedId"
> & {
  checked?: ReadonlySet<string>
  onToggleCheck?: SchedulerListPaneProps["onToggleCheck"]
  mobile?: boolean
}

const noCheck = () => {}
const ROW_HEIGHT = 56

function rowClasses(fresh: boolean) {
  return cn(
    "rounded-md ring-inset transition-[box-shadow] duration-700",
    fresh && "ring-2 ring-primary/50"
  )
}

function VirtualSchedulerRows({
  items,
  targetId,
  justCreatedId,
  mobile,
  renderRow,
}: {
  items: SchedulerRowsProps["items"]
  targetId?: string | null
  justCreatedId?: string | null
  mobile?: boolean
  renderRow: (item: UnifiedScheduledItem) => ReactNode
}) {
  "use no memo"
  const viewport = useRef<HTMLDivElement>(null)
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [margin, setMargin] = useState(0)
  const parent = useCallback(
    () =>
      mobile
        ? (viewport.current?.closest<HTMLElement>(".overflow-y-auto") ?? null)
        : viewport.current,
    [mobile]
  )
  useLayoutEffect(() => {
    const scroll = parent()
    const list = viewport.current
    if (!mobile || !scroll || !list) return
    const measure = () =>
      setMargin(
        list.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop
      )
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(scroll)
    if (list.parentElement) observer.observe(list.parentElement)
    return () => observer.disconnect()
  }, [mobile, parent])
  const indexById = useMemo(
    () => new Map(items.map((row, index) => [row.unifiedId, index])),
    [items]
  )
  const targetIndex = targetId ? indexById.get(targetId) : undefined
  const focusedIndex = focusedId ? indexById.get(focusedId) : undefined
  const rangeExtractor = useCallback(
    (range: Parameters<typeof defaultRangeExtractor>[0]) => {
      const indices = new Set(defaultRangeExtractor(range))
      if (targetIndex !== undefined) indices.add(targetIndex)
      if (focusedIndex !== undefined) indices.add(focusedIndex)
      return [...indices].sort((a, b) => a - b)
    },
    [targetIndex, focusedIndex]
  )
  const getItemKey = useCallback((index: number) => items[index].unifiedId, [items])
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns a mutable virtualizer
  const virtualizer = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: items.length,
    getScrollElement: parent,
    getItemKey,
    initialRect: { width: 360, height: 640 },
    observeElementRect: (instance, notify) =>
      observeElementRect(instance, (rect) => {
        if (rect.height) notify(rect)
      }),
    measureElement: (node, entry, instance) => measureElement(node, entry, instance) || ROW_HEIGHT,
    estimateSize: () => ROW_HEIGHT,
    rangeExtractor,
    scrollMargin: margin,
    overscan: 5,
  })
  useEffect(() => {
    if (targetIndex !== undefined && parent()?.clientHeight)
      virtualizer.scrollToIndex(targetIndex, { align: "auto" })
  }, [targetIndex, virtualizer, parent, margin])
  return (
    <div
      ref={viewport}
      className={mobile ? "-mx-2" : "min-h-0 flex-1 overflow-y-auto px-1.5 py-1"}
      role="list"
      data-testid={mobile ? "mobile-scheduler-list" : "scheduler-list"}
      onBlurCapture={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocusedId(null)
      }}
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(({ index, start, key }) => {
          const item = items[index]
          return (
            <div
              key={key}
              role="listitem"
              aria-posinset={index + 1}
              aria-setsize={items.length}
              data-index={index}
              data-item-id={item.unifiedId}
              ref={virtualizer.measureElement}
              onFocusCapture={() => setFocusedId(item.unifiedId)}
              data-just-created={justCreatedId === item.unifiedId || undefined}
              className={cn(
                "absolute inset-x-0 top-0",
                rowClasses(justCreatedId === item.unifiedId)
              )}
              style={{ transform: `translateY(${start - margin}px)` }}
            >
              {renderRow(item)}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function SchedulerRows({
  items,
  signalByItem,
  selectedId,
  highlightedId,
  checked,
  onSelect,
  onToggleCheck,
  justCreatedId,
  mobile,
}: SchedulerRowsProps) {
  const sharedNames = useMemo(() => duplicateNames(items), [items])
  const virtual = items.length > LAYOUT_ANIMATION_ROW_LIMIT
  const reduceMotion = useReducedMotion()
  const rowVariants = staticIf(reduceMotion, listItemVariants)
  const animateLayout = !reduceMotion && !mobile
  const listRef = useRef<HTMLDivElement>(null)

  const targetId = highlightedId ?? justCreatedId ?? selectedId
  const targetIndex =
    !virtual && targetId ? items.findIndex((item) => item.unifiedId === targetId) : -1
  useEffect(() => {
    if (targetIndex < 0 || !listRef.current) return
    const row = listRef.current.querySelectorAll<HTMLElement>("[data-item-id]")[targetIndex]
    if (row?.dataset.itemId === targetId && typeof row.scrollIntoView === "function") {
      row.scrollIntoView(
        targetId === justCreatedId
          ? { block: "nearest", behavior: reduceMotion ? "auto" : "smooth" }
          : { block: "nearest" }
      )
    }
  }, [targetIndex, targetId, justCreatedId, reduceMotion])

  const renderRow = (item: UnifiedScheduledItem) => (
    <SchedulerListRow
      item={item}
      showIdentity={sharedNames.has(item.name)}
      signal={signalByItem.get(item.unifiedId) ?? null}
      selected={selectedId === item.unifiedId}
      highlighted={highlightedId === item.unifiedId}
      checked={checked?.has(item.unifiedId) ?? false}
      checkMode={Boolean(checked?.size)}
      checkable={!!onToggleCheck}
      onSelect={onSelect}
      onToggleCheck={onToggleCheck ?? noCheck}
    />
  )
  if (virtual)
    return (
      <VirtualSchedulerRows
        items={items}
        targetId={targetId}
        justCreatedId={justCreatedId}
        mobile={mobile}
        renderRow={renderRow}
      />
    )
  return (
    <div
      ref={listRef}
      className={mobile ? "-mx-2 flex flex-col" : "relative flex flex-col px-1.5 py-1"}
      role="list"
      data-testid={mobile ? "mobile-scheduler-list" : "scheduler-list"}
    >
      <AnimatePresence initial={false} mode="popLayout">
        {items.map((item) => (
          <motion.div
            key={item.unifiedId}
            role="listitem"
            layout={animateLayout ? "position" : false}
            variants={rowVariants}
            initial="hidden"
            animate="show"
            exit="exit"
            transition={{ layout: { duration: 0.22, ease: "easeOut" } }}
            data-item-id={item.unifiedId}
            data-just-created={justCreatedId === item.unifiedId || undefined}
            className={rowClasses(justCreatedId === item.unifiedId)}
          >
            {renderRow(item)}
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}

export function SchedulerListSidebar(props: SchedulerListPaneProps) {
  return (
    <Sidebar collapsible="offcanvas" className="border-r">
      <SchedulerListPane {...props} />
    </Sidebar>
  )
}

export function SchedulerListPane({
  items,
  totalCount,
  filter,
  signalByItem,
  sourceErrors,
  selectedId,
  highlightedId,
  checkedIds,
  onSelect,
  onToggleCheck,
  onCheckAll,
  onClearChecks,
  onCreate,
  bulkToolbar,
  justCreatedId = null,
}: SchedulerListPaneProps) {
  const t = useTranslations("scheduler")
  const tList = useTranslations("scheduler.list")
  const checked = useMemo(() => new Set(checkedIds), [checkedIds])
  const checkMode = checked.size > 0
  const allVisibleChecked = items.length > 0 && items.every((item) => checked.has(item.unifiedId))

  const failedKinds = useMemo(() => {
    const kinds = (Object.keys(sourceErrors) as ScheduledItemKind[]).filter(
      (kind) => sourceErrors[kind] !== undefined
    )
    return kinds.length > 0 ? kinds.map((kind) => t(`kindFilter.${kind}`)).join(", ") : null
  }, [sourceErrors, t])

  const handleCheckAll = useCallback(
    (next: boolean | "indeterminate") => {
      if (next === true) onCheckAll()
      else onClearChecks()
    },
    [onCheckAll, onClearChecks]
  )

  const hasNothingAtAll = totalCount === 0
  const isFilteredEmpty = totalCount > 0 && items.length === 0
  const isNarrowed = filter.isFiltering && items.length !== totalCount

  return (
    <>
      <SidebarHeader className="gap-2 px-3 pt-3 pb-1">
        <InputGroup className="h-8">
          <InputGroupAddon align="inline-start">
            <SearchIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            value={filter.filter.search}
            onChange={(event) => filter.setSearch(event.target.value)}
            placeholder={t("searchTasks")}
            aria-label={t("searchTasks")}
            className="text-xs"
            data-testid="scheduler-search"
          />
          {filter.filter.search ? (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                onClick={() => filter.setSearch("")}
                aria-label={t("clearSearch")}
                data-testid="scheduler-search-clear"
              >
                <XIcon className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          ) : null}
        </InputGroup>
        <SchedulerFilterBar
          className="px-0 pb-0"
          status={filter.filter.status}
          onStatusChange={filter.setStatus}
          statusCounts={filter.facets.statusCounts}
          selectedKinds={filter.kinds}
          onToggleKind={filter.toggleKind}
          countsByKind={filter.facets.countsByKind}
          loopOnly={filter.filter.loopOnly}
          onLoopOnlyChange={filter.setLoopOnly}
          loopCount={filter.facets.loopCount}
          onClearKindFilters={filter.clearKindFilters}
        />
      </SidebarHeader>

      <SidebarContent className="min-h-0 gap-0">
        {checkMode ? (
          <div
            className="sticky top-0 z-20 flex items-center gap-2 border-b bg-background/95 px-3 py-1.5 text-[11px] backdrop-blur"
            data-testid="scheduler-check-strip"
          >
            <Checkbox
              checked={allVisibleChecked ? true : checked.size > 0 ? "indeterminate" : false}
              onCheckedChange={handleCheckAll}
              aria-label={tList("checkAll")}
              className="size-3.5"
              data-testid="scheduler-check-all"
            />
            <span className="tabular-nums text-muted-foreground">
              {tList("checkedCount", { count: checked.size })}
            </span>
            <button
              type="button"
              onClick={onClearChecks}
              className="ml-auto text-primary underline-offset-2 hover:underline"
              data-testid="scheduler-check-clear"
            >
              {t("clearSelection")}
            </button>
          </div>
        ) : null}
        {bulkToolbar}

        {failedKinds ? (
          <Surface
            layer="raised"
            radius="control"
            role="status"
            data-testid="scheduler-source-errors"
            className="mx-3 my-2 flex items-start gap-2 border border-amber-500/30 px-2.5 py-2 text-[11px] text-amber-600 dark:text-amber-400"
          >
            <AlertTriangleIcon className="mt-px size-3.5 shrink-0" aria-hidden="true" />
            <span>{t("sourceLoadFailed", { kinds: failedKinds })}</span>
          </Surface>
        ) : null}

        {hasNothingAtAll ? <TaskListEmptyState onCreate={onCreate} /> : null}
        {isFilteredEmpty ? (
          <TaskListEmptyState variant="filtered" onClearFilters={filter.reset} />
        ) : null}

        {items.length > 0 && (
          <SchedulerRows
            items={items}
            signalByItem={signalByItem}
            selectedId={selectedId}
            highlightedId={highlightedId}
            justCreatedId={justCreatedId}
            onSelect={onSelect}
            checked={checked}
            onToggleCheck={onToggleCheck}
          />
        )}
      </SidebarContent>

      <SidebarFooter>
        <div
          className="flex items-center gap-x-3 px-3 py-2 text-[11px] text-muted-foreground"
          data-testid="scheduler-list-footer"
        >
          <span className="tabular-nums" data-testid="scheduler-list-count">
            {isNarrowed
              ? t("sidebarFooter.filtered", { shown: items.length, total: totalCount })
              : t("sidebarFooter.total", { total: totalCount })}
          </span>
          {isNarrowed ? (
            <button
              type="button"
              onClick={filter.reset}
              className={cn("ml-auto shrink-0 text-primary underline-offset-2 hover:underline")}
              data-testid="scheduler-list-reset-filters"
            >
              {t("filterBar.clear")}
            </button>
          ) : null}
        </div>
      </SidebarFooter>
    </>
  )
}
