"use client"

/**
 * A conflicted file one spot at a time: what each side has there, what both
 * started from, and which of them to keep. Everything else in the file is
 * already merged, so only a few lines around the spot are shown.
 */

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDownIcon, ChevronUpIcon, CircleCheckIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  chosenLines,
  type ConflictBlock,
  type ConflictChoice,
  type MergeBlocks,
} from "@/lib/git/conflict-merge"
import { cn } from "@/lib/utils"

/** Settled lines shown on either side of a spot. */
const CONTEXT_LINES = 3

const CHOICES: readonly ConflictChoice[] = ["ours", "theirs", "both", "bothReversed"]

interface Spot {
  block: ConflictBlock
  /** Line in the merged file this spot starts at, counting open spots as the current side. */
  line: number
  before: string[]
  after: string[]
}

function spotsOf(merge: MergeBlocks, choices: Readonly<Record<number, ConflictChoice>>): Spot[] {
  const spots: Spot[] = []
  let line = 1
  merge.blocks.forEach((block, position) => {
    if (block.kind === "settled") {
      line += block.lines.length
      return
    }
    const before = merge.blocks[position - 1]
    const after = merge.blocks[position + 1]
    const choice = choices[spots.length]
    spots.push({
      block,
      line,
      before: before?.kind === "settled" ? before.lines.slice(-CONTEXT_LINES) : [],
      after: after?.kind === "settled" ? after.lines.slice(0, CONTEXT_LINES) : [],
    })
    line += chosenLines(block, choice ?? "ours").length
  })
  return spots
}

export function ConflictBlocksView({
  merge,
  choices,
  onChoose,
  disabled = false,
  density = "compact",
}: {
  merge: MergeBlocks
  choices: Readonly<Record<number, ConflictChoice>>
  onChoose: (index: number, choice: ConflictChoice) => void
  disabled?: boolean
  density?: "compact" | "touch"
}) {
  const t = useTranslations("sourceControl.conflicts")
  const touch = density === "touch"
  const spots = spotsOf(merge, choices)
  const isOpen = (index: number) => !choices[index]
  const openCount = spots.filter((_, index) => isOpen(index)).length
  const [current, setCurrent] = useState(() =>
    Math.max(
      0,
      spots.findIndex((_, index) => isOpen(index))
    )
  )
  const spot = spots[current]

  if (!spot) {
    return (
      <div
        className="flex h-full items-center justify-center p-6 text-center text-sm text-muted-foreground"
        data-testid="conflict-nothing-open"
      >
        {t("nothingOpen")}
      </div>
    )
  }

  /** The next spot nobody decided, after this one or from the top. */
  const nextOpen = [...spots.keys()]
    .map((offset) => (current + 1 + offset) % spots.length)
    .find((index) => index !== current && isOpen(index))
  const choice = choices[current]
  const iconButton = cn("text-muted-foreground", touch ? "size-11" : "size-7")

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="conflict-blocks">
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-1 border-b bg-muted/20 px-2",
          touch ? "min-h-12" : "min-h-9"
        )}
        role="group"
        aria-label={t("spotNav")}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={iconButton}
          disabled={current === 0}
          onClick={() => setCurrent(current - 1)}
          aria-label={t("previousSpot")}
          title={t("previousSpot")}
          data-testid="conflict-prev"
        >
          <ChevronUpIcon className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={iconButton}
          disabled={current === spots.length - 1}
          onClick={() => setCurrent(current + 1)}
          aria-label={t("nextSpot")}
          title={t("nextSpot")}
          data-testid="conflict-next"
        >
          <ChevronDownIcon className="size-4" />
        </Button>
        <span className="text-xs" aria-live="polite" data-testid="conflict-position">
          {t("position", { current: current + 1, total: spots.length, line: spot.line })}
        </span>
        <span
          className={cn(
            "ml-auto flex items-center gap-1 text-xs",
            openCount > 0 ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"
          )}
          data-testid="conflict-open-count"
        >
          {openCount === 0 ? <CircleCheckIcon className="size-3.5" aria-hidden /> : null}
          {openCount > 0 ? t("openCount", { count: openCount }) : t("allDecided")}
        </span>
        {nextOpen !== undefined ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            className={cn(touch && "min-h-11 px-3")}
            onClick={() => setCurrent(nextOpen)}
            data-testid="conflict-next-open"
          >
            {t("nextOpen")}
          </Button>
        ) : null}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-2 p-3">
          <CodeLines lines={spot.before} className="text-muted-foreground" />
          <Side
            title={t("current")}
            lines={spot.block.ours}
            empty={t("removedHere")}
            kept={choice !== undefined && choice !== "theirs"}
            testId="conflict-ours"
          />
          {spot.block.base ? (
            <Side
              title={t("base")}
              lines={spot.block.base}
              empty={t("nothingHere")}
              muted
              testId="conflict-base"
            />
          ) : null}
          <Side
            title={t("incoming")}
            lines={spot.block.theirs}
            empty={t("removedHere")}
            kept={choice !== undefined && choice !== "ours"}
            testId="conflict-theirs"
          />
          <CodeLines lines={spot.after} className="text-muted-foreground" />
        </div>
      </ScrollArea>

      <div
        className="flex shrink-0 flex-wrap gap-1.5 border-t p-2"
        role="group"
        aria-label={t("keepHere")}
      >
        {CHOICES.map((option) => (
          <Button
            key={option}
            type="button"
            size="sm"
            variant={choice === option ? "default" : "outline"}
            aria-pressed={choice === option}
            className={cn("text-xs", touch ? "min-h-11 flex-1" : "h-7")}
            disabled={disabled}
            onClick={() => onChoose(current, option)}
            data-testid={`conflict-keep-${option}`}
          >
            {t(`keep.${option}`)}
          </Button>
        ))}
      </div>
    </div>
  )
}

function Side({
  title,
  lines,
  empty,
  kept = false,
  muted = false,
  testId,
}: {
  title: string
  lines: string[]
  empty: string
  kept?: boolean
  muted?: boolean
  testId: string
}) {
  return (
    <section
      className={cn(
        "overflow-hidden rounded-md border",
        muted && "border-dashed",
        kept && "border-primary ring-1 ring-primary/40"
      )}
      aria-label={title}
      data-kept={kept ? "true" : undefined}
      data-testid={testId}
    >
      <p className="border-b bg-muted/40 px-2 py-1 text-[11px] text-muted-foreground">{title}</p>
      {lines.length > 0 ? (
        <CodeLines lines={lines} className={cn("px-2 py-1", muted && "text-muted-foreground")} />
      ) : (
        <p className="px-2 py-1 text-xs text-muted-foreground italic">{empty}</p>
      )}
    </section>
  )
}

function CodeLines({ lines, className }: { lines: string[]; className?: string }) {
  if (lines.length === 0) return null
  return (
    <pre className={cn("font-mono text-xs break-words whitespace-pre-wrap", className)}>
      {lines.join("\n")}
    </pre>
  )
}
