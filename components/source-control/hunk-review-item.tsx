"use client"

/**
 * One hunk in the source-control review list, on one line: where it is and how
 * much it changes, the same direct actions (Stage / Discard) the diff toolbar
 * offers for the change the reader is on — one list of actions, two
 * places to reach it, never two meanings — then Comment, Accept and Reject. A
 * note or an AI finding opens below the line. Decisions are advisory UI state
 * (persisted in the diff-review store) until the user stages the accepted
 * ones; a direct action applies now.
 *
 * The hunk's lines are not drawn here. They are in the diff right above, and
 * pressing the line takes the reader there; the item the reader is on in the
 * diff is marked and scrolled into view, so list and diff stay one place.
 * UX adapted from `components/artifacts/review-hunk-item.tsx`, driven by the
 * Rust-parsed {@link GitHunk}.
 */

import { memo, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Check, MessageSquare, SparklesIcon, X } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { cn } from "@/lib/utils"
import type {
  GitHunk,
  HunkAiFinding,
  HunkFindingSeverity,
} from "@cognia/plugin-contract/types/git/index"
import { hunkStats } from "@/lib/git/diff-presentation"
import type { HunkDecision } from "@/lib/git/hunk-review"
import { HUNK_ACTION_ICON, type HunkAction } from "./hunk-actions"

interface Props {
  hunk: GitHunk
  index: number
  decision: HunkDecision
  comment?: string
  ai?: HunkAiFinding
  onDecision: (index: number, decision: HunkDecision) => void
  onComment: (index: number, comment: string) => void
  /** Stage / Unstage / Discard — the same actions as the diff's navigator. */
  actions?: HunkAction[]
  /** Bring this hunk into view in the diff. */
  onReveal?: (index: number) => void
  /** The diff's reader is on this hunk. */
  current?: boolean
  disabled?: boolean
  /** The diff was cut inside this hunk, so there is no whole change to decide on. */
  cut?: boolean
  density?: "compact" | "touch"
}

/** Severity → border/text accent for the AI finding banner. */
const SEVERITY_CLASS: Record<HunkFindingSeverity, string> = {
  info: "border-sky-500/40 bg-sky-500/10 text-sky-700 dark:text-sky-300",
  warning: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
  critical: "border-red-500/40 bg-red-500/10 text-red-700 dark:text-red-300",
}

/** How much a change adds and takes away. */
function HunkCounts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="shrink-0 font-mono text-[11px] tabular-nums">
      <span className="text-success-ink">+{added}</span>{" "}
      <span className="text-destructive">−{removed}</span>
    </span>
  )
}

export const HunkReviewItem = memo(function HunkReviewItem({
  hunk,
  index,
  decision,
  comment,
  ai,
  onDecision,
  onComment,
  actions = [],
  onReveal,
  current = false,
  disabled: busy,
  cut = false,
  density = "compact",
}: Props) {
  const t = useTranslations("sourceControl.review")
  const [commenting, setCommenting] = useState(Boolean(comment))
  const rootRef = useRef<HTMLDivElement | null>(null)
  // Follow the diff: the hunk the reader moved to scrolls into the list.
  useEffect(() => {
    if (current) rootRef.current?.scrollIntoView?.({ block: "nearest" })
  }, [current])
  const touch = density === "touch"
  const control = cn(
    "size-6 text-muted-foreground hover:text-foreground [&_svg]:size-3.5",
    touch && "h-11 min-w-11"
  )
  const stats = hunkStats([hunk])
  const disabled = busy || cut

  // Toggling an already-set decision clears it back to undecided.
  const toggle = (next: HunkDecision) => onDecision(index, decision === next ? "undecided" : next)

  return (
    <div
      ref={rootRef}
      data-testid="hunk-review-item"
      data-decision={decision}
      data-current={current ? "true" : undefined}
      aria-current={current ? "true" : undefined}
      className={cn(
        "space-y-1.5 rounded-md px-1.5 py-0.5 transition-colors hover:bg-accent",
        current && "bg-accent",
        decision === "accepted" && "bg-success/10 hover:bg-success/15",
        decision === "rejected" && "bg-destructive/8 hover:bg-destructive/12"
      )}
    >
      <div
        className={cn(
          "flex min-h-7 items-center justify-between gap-2",
          touch && "min-h-11 flex-wrap"
        )}
      >
        {onReveal ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              "h-6 min-w-0 flex-1 justify-start gap-2 px-1.5 text-xs font-normal hover:bg-transparent has-[>svg]:px-1.5 dark:hover:bg-transparent",
              touch && "min-h-11 px-2"
            )}
            title={`${t("showInDiff")} · ${hunk.header}`}
            onClick={() => onReveal(index)}
            data-testid="hunk-reveal"
          >
            <span className="truncate">{t("hunkLabel", { line: hunk.newStart })}</span>
            <HunkCounts added={stats.added} removed={stats.removed} />
          </Button>
        ) : (
          <span className="flex min-w-0 items-center gap-2 px-1.5 text-xs" title={hunk.header}>
            <span className="truncate">{t("hunkLabel", { line: hunk.newStart })}</span>
            <HunkCounts added={stats.added} removed={stats.removed} />
          </span>
        )}
        <div className="flex shrink-0 items-center gap-0.5">
          {(() => {
            const visibleActions = actions.filter((action) => !action.when || action.when(hunk))
            if (visibleActions.length === 0) return null
            return (
              <div className="mr-1 flex items-center gap-0.5 border-r pr-1.5">
                {visibleActions.map((action) => {
                  const Icon = HUNK_ACTION_ICON[action.icon]
                  return (
                    <Button
                      key={action.icon}
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={action.label}
                      title={action.label}
                      disabled={disabled}
                      className={control}
                      onClick={() => action.onClick(hunk)}
                      data-testid={`hunk-review-${action.icon}`}
                    >
                      <Icon />
                    </Button>
                  )
                })}
              </div>
            )
          })()}
          <Button
            type="button"
            size="icon"
            variant="ghost"
            aria-pressed={decision === "accepted"}
            aria-label={t("accept")}
            disabled={disabled}
            className={cn(
              control,
              decision === "accepted" &&
                "bg-success/20 text-success-ink hover:bg-success/25 hover:text-success-ink"
            )}
            onClick={() => toggle("accepted")}
            data-testid="hunk-accept"
          >
            <Check />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={decision === "rejected"}
            aria-label={t("reject")}
            disabled={disabled}
            className={cn(
              control,
              decision === "rejected" &&
                "bg-destructive/15 text-destructive hover:bg-destructive/20 hover:text-destructive"
            )}
            onClick={() => toggle("rejected")}
            data-testid="hunk-reject"
          >
            <X />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-label={t("addComment")}
            disabled={disabled}
            className={control}
            onClick={() => setCommenting((v) => !v)}
            data-testid="hunk-comment-toggle"
          >
            <MessageSquare />
          </Button>
        </div>
      </div>

      {cut && (
        <p className="text-[11px] text-muted-foreground" data-testid="hunk-cut">
          {t("cut")}
        </p>
      )}

      {ai && (
        <div
          className={cn(
            "flex items-start gap-1.5 rounded-md border px-2 py-1.5 text-[11px] leading-snug",
            SEVERITY_CLASS[ai.severity]
          )}
          data-testid="hunk-ai-finding"
          data-severity={ai.severity}
        >
          <SparklesIcon className="mt-0.5 size-3 shrink-0" />
          <div className="min-w-0">
            <span className="font-medium uppercase">{t(`ai.severity.${ai.severity}`)}</span>
            <span className="ml-1.5 break-words">{ai.note}</span>
          </div>
        </div>
      )}

      {commenting && (
        <Textarea
          value={comment ?? ""}
          placeholder={t("commentPlaceholder")}
          aria-label={t("comment")}
          disabled={disabled}
          onChange={(e) => onComment(index, e.target.value)}
          className="min-h-16 text-xs"
          data-testid="hunk-comment"
        />
      )}
    </div>
  )
})
