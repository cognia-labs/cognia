"use client"

/**
 * LineStageDialog — stage, unstage or bring back from a stash chosen lines of
 * one hunk, for a hunk that mixes two pieces of work. The lines left out stay
 * where they are.
 *
 * It works on the hunk as it was when it opened. If the file or the index moved
 * on since, Git refuses the patch and the dialog stays open with the choice.
 */

import { memo, useCallback, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Spinner } from "@/components/ui/spinner"
import { isWholeHunk } from "@/lib/git/hunk-review"
import { partialHunkPatch, type PartialPatchDirection } from "@/lib/git/partial-patch"
import { cn } from "@/lib/utils"
import type { GitHunk } from "@cognia/plugin-contract/types/git/index"

/** Past this many changed lines nobody picks by hand, and the list gets slow. */
export const MAX_PICKABLE_LINES = 3_000

/** A hunk with a choice to make: whole, and more than one changed line. */
export function canPickLines(hunk: GitHunk): boolean {
  if (!isWholeHunk(hunk)) return false
  const changes = hunk.lines.reduce((count, line) => count + (line.kind === "context" ? 0 : 1), 0)
  return changes > 1 && changes <= MAX_PICKABLE_LINES
}

/** `restore` takes lines of another version into the working tree. */
export type LinePickDirection = PartialPatchDirection | "restore"

interface LineStageDialogProps {
  path: string
  /** The hunk to pick from; `null` keeps the dialog closed. */
  hunk: GitHunk | null
  direction: LinePickDirection
  density?: "compact" | "touch"
  /** Hand the cut patch to Git. Resolves truthy when that failed. */
  onApply: (patch: string) => Promise<unknown>
  onClose: () => void
}

export function LineStageDialog({ hunk, onClose, ...rest }: LineStageDialogProps) {
  const [busy, setBusy] = useState(false)
  return (
    <Dialog open={hunk !== null} onOpenChange={(open) => !open && !busy && onClose()}>
      {hunk ? (
        <LinePicker hunk={hunk} busy={busy} setBusy={setBusy} onClose={onClose} {...rest} />
      ) : null}
    </Dialog>
  )
}

interface NumberedLine {
  kind: string
  content: string
  /** Line number on the side the line belongs to. */
  number: number
}

function numberLines(hunk: GitHunk): NumberedLine[] {
  let oldLine = hunk.oldStart
  let newLine = hunk.newStart
  return hunk.lines.map((line) => {
    const number = line.kind === "del" ? oldLine : newLine
    if (line.kind !== "add") oldLine += 1
    if (line.kind !== "del") newLine += 1
    return { kind: line.kind, content: line.content.replace(/\r?\n$/, ""), number }
  })
}

function LinePicker({
  path,
  hunk,
  direction,
  density = "compact",
  busy,
  setBusy,
  onApply,
  onClose,
}: Omit<LineStageDialogProps, "hunk"> & {
  hunk: GitHunk
  busy: boolean
  setBusy: (busy: boolean) => void
}) {
  const t = useTranslations("sourceControl.lines")
  const lines = useMemo(() => numberLines(hunk), [hunk])
  const changes = useMemo(
    () => lines.flatMap((line, index) => (line.kind === "context" ? [] : [index])),
    [lines]
  )
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set())
  // Where a Shift-click extends from, and whether the click under way holds it.
  const anchor = useRef<number | null>(null)
  const extend = useRef(false)

  const toggle = useCallback(
    (index: number, on: boolean) => {
      const from = extend.current ? anchor.current : null
      anchor.current = index
      const [low, high] =
        from === null ? [index, index] : [Math.min(from, index), Math.max(from, index)]
      setPicked((current) => {
        const next = new Set(current)
        for (const change of changes) {
          if (change < low || change > high) continue
          if (on) next.add(change)
          else next.delete(change)
        }
        return next
      })
    },
    [changes]
  )
  const onHoldShift = useCallback((held: boolean) => {
    extend.current = held
  }, [])

  const apply = async () => {
    // Bringing lines back applies the patch forwards, as staging does.
    const patch = partialHunkPatch(
      hunk.patch,
      picked,
      direction === "unstage" ? "unstage" : "stage"
    )
    if (!patch) return
    setBusy(true)
    try {
      if (!(await onApply(patch))) onClose()
    } finally {
      setBusy(false)
    }
  }

  const touch = density === "touch"
  return (
    <DialogContent
      className="flex max-h-[85dvh] flex-col sm:max-w-3xl"
      data-testid="line-stage-dialog"
    >
      <DialogHeader>
        <DialogTitle>{t(`${direction}.title`)}</DialogTitle>
        <DialogDescription className="truncate">{t("description", { path })}</DialogDescription>
      </DialogHeader>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="flex-1" aria-live="polite" data-testid="line-stage-count">
          {t("selected", { count: picked.size, total: changes.length })}
        </span>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className={cn(touch && "min-h-11 px-3")}
          disabled={busy || picked.size === changes.length}
          onClick={() => setPicked(new Set(changes))}
        >
          {t("all")}
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className={cn(touch && "min-h-11 px-3")}
          disabled={busy || picked.size === 0}
          onClick={() => setPicked(new Set())}
        >
          {t("none")}
        </Button>
      </div>
      <div
        role="group"
        aria-label={t("linesLabel", { path })}
        className="min-h-0 flex-1 overflow-auto rounded-md border bg-muted/30 font-mono text-xs"
      >
        {/* Wide lines scroll the list; every row is as wide as the widest. */}
        <div className="w-max min-w-full py-1">
          {lines.map((line, index) => (
            <LineRow
              key={index}
              line={line}
              index={index}
              picked={picked.has(index)}
              disabled={busy}
              touch={touch}
              onToggle={toggle}
              onHoldShift={onHoldShift}
            />
          ))}
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" disabled={busy} onClick={onClose}>
          {t("cancel")}
        </Button>
        <Button
          disabled={busy || picked.size === 0}
          onClick={() => void apply()}
          data-testid="line-stage-confirm"
        >
          {busy ? <Spinner className="size-4" /> : null}
          {t(`${direction}.confirm`, { count: picked.size })}
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

const MARK: Record<string, string> = { add: "+", del: "-" }

const LineRow = memo(function LineRow({
  line,
  index,
  picked,
  disabled,
  touch,
  onToggle,
  onHoldShift,
}: {
  line: NumberedLine
  index: number
  picked: boolean
  disabled: boolean
  touch: boolean
  onToggle: (index: number, on: boolean) => void
  onHoldShift: (held: boolean) => void
}) {
  const t = useTranslations("sourceControl.lines")
  const change = line.kind !== "context"
  const Row = change ? "label" : "div"
  return (
    <Row
      className={cn(
        "flex items-center gap-2 px-2 [contain-intrinsic-size:auto_1.25rem] [content-visibility:auto]",
        change && touch ? "min-h-11" : "min-h-5",
        change && "cursor-pointer hover:bg-accent/50",
        line.kind === "add" && "bg-green-500/10",
        line.kind === "del" && "bg-red-500/10"
      )}
    >
      <span className="flex w-4 shrink-0 items-center">
        {change ? (
          <Checkbox
            className="size-3.5"
            checked={picked}
            disabled={disabled}
            aria-label={t(line.kind === "add" ? "added" : "removed", {
              line: line.number,
              text: line.content,
            })}
            onClick={(event) => onHoldShift(event.shiftKey)}
            onCheckedChange={(checked) => onToggle(index, checked === true)}
            data-testid={`line-stage-${index}`}
          />
        ) : null}
      </span>
      <span className="w-10 shrink-0 select-none text-right tabular-nums text-muted-foreground">
        {line.number}
      </span>
      <span
        className={cn(
          "whitespace-pre",
          line.kind === "add" && "text-green-700 dark:text-green-300",
          line.kind === "del" && "text-red-700 dark:text-red-300",
          !change && "text-muted-foreground"
        )}
      >
        {`${MARK[line.kind] ?? " "}${line.content}`}
      </span>
    </Row>
  )
})
