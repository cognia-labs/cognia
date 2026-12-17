"use client"

/**
 * Availability history cells, the range selector and the legend.
 *
 * Each cell is one bucket of the selected range (an hour for 24 h, a UTC day
 * otherwise). A cell is a button in a roving-tabindex group: one tab stop for
 * the whole strip, arrow keys move between periods, and the focused or
 * hovered period's counts are written out below the strip, so the detail is
 * reachable by keyboard and on touch screens, not only through a hover title.
 * No-data cells are outlined, not filled, and incomplete periods are marked.
 */

import { useId, useRef, useState, type KeyboardEvent } from "react"
import { ChevronLeft, ChevronRight, X } from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { Button } from "@/components/ui/button"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import type { HistoryBucket, HistoryRange } from "@/lib/status/public-status"
import { cn } from "@/lib/utils"

import { LEGEND_ORDER, STATUS_STYLES, usePercentLabel } from "./status-labels"
import { formatBucketPeriod } from "./status-format"

export function useBucketDescription(range: HistoryRange) {
  const t = useTranslations("publicStatus")
  const locale = useLocale()
  const percent = usePercentLabel()
  return (bucket: HistoryBucket): string => {
    const counts = bucket.availability
    const parts = [
      t("history.cell", {
        period: formatBucketPeriod(bucket, range, locale),
        status: t(`statuses.${bucket.status}`),
        pass: counts.passCount,
        fail: counts.failCount,
        unknown: counts.unknownCount,
        expected: counts.expectedSlots,
        availability: percent(counts.observedAvailability),
        coverage: percent(counts.coverage),
      }),
    ]
    if (counts.excludedSlots > 0) {
      parts.push(t("history.cellExcluded", { count: counts.excludedSlots }))
    }
    if (bucket.partial) parts.push(t("history.cellPartial"))
    return parts.join(" ")
  }
}

export interface HistoryStripProps {
  buckets: readonly HistoryBucket[]
  range: HistoryRange
  /** Component (or "All components") name for the group label. */
  name: string
  compact?: boolean
  testId?: string
}

export function HistoryStrip(props: HistoryStripProps) {
  const describe = useBucketDescription(props.range)
  if (!props.buckets.length) return null
  // Translate on snapshot or locale changes, outside the pointer-driven renders.
  return <HistoryTimeline key={props.range} {...props} labels={props.buckets.map(describe)} />
}

function HistoryTimeline({
  buckets,
  labels,
  range,
  name,
  compact = false,
  testId,
}: HistoryStripProps & { labels: readonly string[] }) {
  const t = useTranslations("publicStatus")
  const locale = useLocale()
  const previousButton = useRef<HTMLButtonElement>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [hovered, setHovered] = useState<string | null>(null)
  const drag = useRef<{ pointerId: number; left: number; width: number; x: number } | null>(null)
  const cells = useRef<Array<HTMLButtonElement | null>>([])
  const hintId = useId()

  const last = buckets.length - 1
  // Identify a period by time, not its offset in a rolling window.
  const selection = buckets.findIndex((bucket) => bucket.start === selected)
  const hover = buckets.findIndex((bucket) => bucket.start === hovered)
  const activeIndex = hover >= 0 ? hover : selection
  const tabStop = selection >= 0 ? selection : last
  const select = (index: number) => {
    setHovered(null)
    setSelected(buckets[index]!.start)
  }
  const clear = () => {
    setSelected(null)
    setHovered(null)
  }

  // Measure once on contact. Leave vertical pans to the browser.
  const scrub = (x: number) => {
    const track = drag.current!
    const index = Math.floor(((x - track.left) / track.width) * buckets.length)
    select(Math.max(0, Math.min(last, index)))
  }

  const move = (next: number) => {
    const clamped = Math.max(0, Math.min(last, next))
    select(clamped)
    cells.current[clamped]?.focus()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = tabStop
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        event.preventDefault()
        move(current - 1)
        break
      case "ArrowRight":
      case "ArrowUp":
        event.preventDefault()
        move(current + 1)
        break
      case "Home":
        event.preventDefault()
        move(0)
        break
      case "End":
        event.preventDefault()
        move(last)
        break
      default:
        break
    }
  }

  const detail = labels[activeIndex]
  const step = (delta: number) => {
    const index = tabStop + delta
    if (index >= 0 && index <= last) select(index)
  }

  return (
    <div
      data-testid={testId}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) clear()
      }}
    >
      <span id={hintId} className="sr-only">
        {t("history.selectHint")}
      </span>
      <div
        role="group"
        aria-label={t("history.groupLabel", { name, range: t(`ranges.${range}`) })}
        aria-describedby={hintId}
        className="grid touch-pan-y touch-pinch-zoom select-none items-center gap-px py-1 sm:gap-[2px]"
        style={{ gridTemplateColumns: `repeat(${buckets.length}, minmax(0, 1fr))` }}
        onKeyDown={onKeyDown}
        onPointerDown={(event) => {
          if (event.pointerType === "mouse" || !event.isPrimary) return
          const { left, width } = event.currentTarget.getBoundingClientRect()
          drag.current = { pointerId: event.pointerId, left, width, x: event.clientX }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={(event) => {
          const track = drag.current
          if (track?.pointerId === event.pointerId && Math.abs(event.clientX - track.x) > 4)
            scrub(event.clientX)
        }}
        onPointerUp={(event) => {
          if (drag.current?.pointerId === event.pointerId) {
            scrub(event.clientX)
            drag.current = null
          }
        }}
        onLostPointerCapture={(event) => {
          if (drag.current?.pointerId === event.pointerId) drag.current = null
        }}
        onPointerLeave={() => setHovered(null)}
      >
        {buckets.map((bucket, index) => {
          const label = labels[index]
          return (
            <button
              key={bucket.start}
              ref={(element) => {
                cells.current[index] = element
              }}
              type="button"
              tabIndex={index === tabStop ? 0 : -1}
              aria-label={label}
              title={label}
              data-testid="history-cell"
              data-status={bucket.status}
              data-partial={bucket.partial || undefined}
              aria-current={index === activeIndex ? "true" : undefined}
              onFocus={() => select(index)}
              onPointerEnter={(event) => {
                if (event.pointerType === "mouse") setHovered(bucket.start)
              }}
              onClick={() => select(index)}
              className={cn(
                "min-w-0 rounded-xs transition-[opacity,scale] ease-out outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                compact ? "h-6" : "h-8",
                STATUS_STYLES[bucket.status].dot,
                bucket.partial && "opacity-60 ring-1 ring-foreground/30 ring-inset",
                index === activeIndex &&
                  "relative z-10 ring-2 ring-foreground/60 motion-safe:scale-y-125"
              )}
            />
          )
        })}
      </div>
      <div data-testid="history-detail" className="mt-1 text-xs leading-5 text-muted-foreground">
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-10 shrink-0 aria-disabled:opacity-40"
            ref={previousButton}
            aria-label={t("history.previousPeriod")}
            aria-disabled={tabStop === 0}
            onClick={() => step(-1)}
          >
            <ChevronLeft aria-hidden />
          </Button>
          {selection < 0 ? (
            <span className="flex flex-1 items-center justify-between gap-2">
              <span>{t(`history.rangeStart.${range}`)}</span>
              <span>{t("history.now")}</span>
            </span>
          ) : (
            <button
              type="button"
              className="inline-flex min-h-10 min-w-0 items-center justify-center gap-1 rounded-md px-1 font-medium text-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
              aria-label={t("history.clearSelection")}
              onClick={() => {
                clear()
                previousButton.current?.focus()
              }}
            >
              {formatBucketPeriod(buckets[selection]!, range, locale)}
              <X aria-hidden className="size-3.5 shrink-0" />
            </button>
          )}
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="size-10 shrink-0 aria-disabled:opacity-40"
            aria-label={t("history.nextPeriod")}
            aria-disabled={tabStop === last}
            onClick={() => step(1)}
          >
            <ChevronRight aria-hidden />
          </Button>
        </div>
        <div aria-live={hover < 0 ? "polite" : "off"} aria-atomic="true">
          {detail && <p className="mt-1 rounded-lg bg-muted/60 px-3 py-2 tabular-nums">{detail}</p>}
        </div>
      </div>
    </div>
  )
}

export function HistoryRangeSelector({
  value,
  ranges,
  onChange,
  pending,
}: {
  value: HistoryRange
  ranges: readonly HistoryRange[]
  onChange: (range: HistoryRange) => void
  pending: boolean
}) {
  const t = useTranslations("publicStatus")
  return (
    <ToggleGroup
      type="single"
      variant="outline"
      size="sm"
      value={value}
      onValueChange={(next) => {
        if (next) onChange(next as HistoryRange)
      }}
      aria-label={t("history.rangeSelector")}
      aria-busy={pending || undefined}
      data-testid="history-range-selector"
    >
      {ranges.map((range) => (
        <ToggleGroupItem key={range} value={range} aria-label={t(`ranges.${range}`)}>
          {t(`rangesShort.${range}`)}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  )
}

export function HistoryLegend() {
  const t = useTranslations("publicStatus")
  return (
    <ul
      aria-label={t("history.legend")}
      className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-muted-foreground"
    >
      {LEGEND_ORDER.map((status) => (
        <li key={status} className="inline-flex items-center gap-2">
          <span className={cn("size-2.5 rounded-xs", STATUS_STYLES[status].dot)} aria-hidden />
          {t(`statuses.${status}`)}
        </li>
      ))}
      <li className="inline-flex items-center gap-2">
        <span
          className="size-2.5 rounded-xs bg-emerald-500 opacity-60 ring-1 ring-foreground/30 ring-inset"
          aria-hidden
        />
        {t("history.partial")}
      </li>
    </ul>
  )
}
