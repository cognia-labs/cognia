"use client"

/**
 * Every spot of a conflicted file, one under the other: the two sides next to
 * each other, what both started from, and which to keep, decided on the side
 * itself. Everything else in the file is already merged, so only a few lines
 * around each spot are shown.
 */

import { useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ArrowDownIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  CircleCheckIcon,
} from "lucide-react"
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
  const sections = useRef<Array<HTMLElement | null>>([])
  const show = (index: number) => {
    setCurrent(index)
    sections.current[index]?.scrollIntoView?.({ block: "start" })
  }
  // Opened part-way through a file: begin where the work left off.
  const start = useRef(current)
  useEffect(() => {
    if (start.current > 0) sections.current[start.current]?.scrollIntoView?.({ block: "start" })
  }, [])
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
  const iconButton = cn("text-muted-foreground", touch ? "size-11" : "size-6")

  return (
    <div className="@container/conflict flex h-full min-h-0 flex-col" data-testid="conflict-blocks">
      <div
        className={cn(
          "flex shrink-0 flex-wrap items-center gap-1 border-b pr-2 pl-3",
          touch ? "min-h-12" : "min-h-9"
        )}
        role="group"
        aria-label={t("spotNav")}
      >
        <span
          className="text-xs text-muted-foreground tabular-nums"
          aria-live="polite"
          data-testid="conflict-position"
        >
          {t("position", { current: current + 1, total: spots.length, line: spot.line })}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn("ml-1", iconButton)}
          disabled={current === 0}
          onClick={() => show(current - 1)}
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
          onClick={() => show(current + 1)}
          aria-label={t("nextSpot")}
          title={t("nextSpot")}
          data-testid="conflict-next"
        >
          <ChevronDownIcon className="size-4" />
        </Button>
        {nextOpen !== undefined ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className={cn(
              "ml-auto text-warning-ink hover:text-warning-ink",
              touch && "min-h-11 px-3"
            )}
            onClick={() => show(nextOpen)}
            title={t("nextOpen")}
            data-testid="conflict-next-open"
          >
            <span data-testid="conflict-open-count">{t("openCount", { count: openCount })}</span>
            <span className="sr-only">{t("nextOpen")}</span>
            <ArrowDownIcon aria-hidden />
          </Button>
        ) : (
          <span
            className={cn(
              "ml-auto flex items-center gap-1 px-2 text-xs font-medium",
              openCount > 0 ? "text-warning-ink" : "text-success-ink"
            )}
            data-testid="conflict-open-count"
          >
            {openCount === 0 ? <CircleCheckIcon className="size-3.5" aria-hidden /> : null}
            {openCount > 0 ? t("openCount", { count: openCount }) : t("allDecided")}
          </span>
        )}
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <ol className="divide-y" aria-label={t("spotNav")}>
          {spots.map((entry, index) => (
            <li
              key={index}
              ref={(node) => {
                sections.current[index] = node
              }}
              aria-current={index === current ? "true" : undefined}
              className="space-y-2 px-3 py-4"
              data-testid={`conflict-spot-${index}`}
            >
              <ConflictSpot
                entry={entry}
                choice={choices[index]}
                disabled={disabled}
                touch={touch}
                onChoose={(choice) => {
                  setCurrent(index)
                  onChoose(index, choice)
                }}
              />
            </li>
          ))}
        </ol>
      </ScrollArea>
    </div>
  )
}

function ConflictSpot({
  entry,
  choice,
  disabled,
  touch,
  onChoose,
}: {
  entry: Spot
  choice: ConflictChoice | undefined
  disabled: boolean
  touch: boolean
  onChoose: (choice: ConflictChoice) => void
}) {
  const t = useTranslations("sourceControl.conflicts")
  const pick = (option: ConflictChoice) => ({
    pressed: choice === option,
    disabled,
    touch,
    label: t(`keep.${option}`),
    onClick: () => onChoose(option),
    testId: `conflict-keep-${option}`,
  })
  return (
    <>
      <CodeLines lines={entry.before} faded />
      <div className="grid gap-2 @2xl/conflict:grid-cols-2">
        <Side
          title={t("current")}
          tone="current"
          lines={entry.block.ours}
          empty={t("removedHere")}
          kept={choice !== undefined && choice !== "theirs"}
          action={<Keep {...pick("ours")} />}
          testId="conflict-ours"
        />
        <Side
          title={t("incoming")}
          tone="incoming"
          lines={entry.block.theirs}
          empty={t("removedHere")}
          kept={choice !== undefined && choice !== "ours"}
          action={<Keep {...pick("theirs")} />}
          testId="conflict-theirs"
        />
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {entry.block.base ? (
          <details className="group/base min-w-0 flex-1 text-xs" data-testid="conflict-base">
            <summary
              className={cn(
                "flex w-fit cursor-pointer list-none items-center gap-1 rounded-md py-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden",
                touch && "min-h-11"
              )}
            >
              <ChevronRightIcon
                aria-hidden
                className="size-3.5 transition-transform group-open/base:rotate-90"
              />
              {t("base")}
            </summary>
            {entry.block.base.length > 0 ? (
              <CodeLines lines={entry.block.base} faded />
            ) : (
              <p className="text-muted-foreground italic">{t("nothingHere")}</p>
            )}
          </details>
        ) : null}
        <div className="ml-auto flex flex-wrap gap-1" role="group" aria-label={t("keepHere")}>
          <Keep {...pick("both")} />
          <Keep {...pick("bothReversed")} />
        </div>
      </div>
      <CodeLines lines={entry.after} faded />
    </>
  )
}

/** One way to settle a spot; pressed while it is the one chosen. */
function Keep({
  pressed,
  disabled,
  touch,
  label,
  onClick,
  testId,
}: {
  pressed: boolean
  disabled: boolean
  touch: boolean
  label: string
  onClick: () => void
  testId: string
}) {
  return (
    <Button
      type="button"
      size="xs"
      variant={pressed ? "default" : "outline"}
      aria-pressed={pressed}
      className={cn(touch && "min-h-11 px-4")}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {pressed ? <CheckIcon /> : null}
      {label}
    </Button>
  )
}

const SIDE_TONE = {
  current: { head: "bg-success/12", dot: "bg-success" },
  incoming: { head: "bg-info/12", dot: "bg-info" },
} as const

function Side({
  title,
  tone,
  lines,
  empty,
  kept = false,
  action,
  testId,
}: {
  title: string
  tone: keyof typeof SIDE_TONE
  lines: string[]
  empty: string
  kept?: boolean
  action: ReactNode
  testId: string
}) {
  return (
    <section
      className={cn(
        "min-w-0 overflow-hidden rounded-lg border bg-card transition-shadow",
        kept && "border-primary/50 ring-1 ring-primary/30"
      )}
      aria-label={title}
      data-kept={kept ? "true" : undefined}
      data-testid={testId}
    >
      <div
        className={cn(
          "flex items-center justify-between gap-2 py-1 pr-1 pl-2.5",
          SIDE_TONE[tone].head
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5 text-xs font-medium">
          <span aria-hidden className={cn("size-1.5 rounded-full", SIDE_TONE[tone].dot)} />
          <span className="truncate">{title}</span>
        </span>
        {action}
      </div>
      {lines.length > 0 ? (
        <CodeLines lines={lines} className="px-2.5 py-2" />
      ) : (
        <p className="px-2.5 py-2 text-xs text-muted-foreground italic">{empty}</p>
      )}
    </section>
  )
}

function CodeLines({
  lines,
  faded = false,
  className,
}: {
  lines: string[]
  faded?: boolean
  className?: string
}) {
  if (lines.length === 0) return null
  return (
    <pre
      className={cn(
        "font-mono text-xs leading-5 break-words whitespace-pre-wrap",
        faded && "px-2.5 text-muted-foreground",
        className
      )}
    >
      {lines.join("\n")}
    </pre>
  )
}
