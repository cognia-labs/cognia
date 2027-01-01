"use client"

/**
 * Review list beside the diff viewer: accept / reject / comment per hunk, with
 * decisions persisted (content-addressed, so they survive a re-diff) and a
 * "Stage accepted" action that stages the accepted hunks through the existing
 * git stage path. Working-tree (unstaged) files only.
 *
 * Bound to the viewer rather than beside it: each item carries the viewer's
 * own hunk actions (`hunkActions`, the same list its navigator acts with),
 * follows the change the reader is on (`currentIndex`), and reveals its hunk
 * in the viewer (`onReveal`) instead of drawing the lines a second time.
 */

import { useCallback, useMemo, useState } from "react"
import { useTranslations } from "next-intl"
import { ChevronDownIcon, ChevronUpIcon, SparklesIcon, XIcon } from "lucide-react"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { diffReviewFileKey, useDiffReviewStore } from "@/stores/git/diff-review-store"
import {
  hunkContentHash,
  isWholeHunk,
  normalizeReviewKey,
  replayDecisions,
  selectAcceptedPatches,
  unplacedDecisions,
  type HunkDecision,
} from "@/lib/git/hunk-review"
import { useAiDiffReview } from "@/hooks/git/use-ai-diff-review"
import type { GitActionResult } from "@/hooks/git/use-git-actions"
import { useSettingsStore } from "@/stores/settings/settings-store"
import { cn } from "@/lib/utils"
import type { GitDiff, GitFileChange } from "@cognia/plugin-contract/types/git/index"
import type { HunkAction } from "./hunk-actions"
import { HunkReviewItem } from "./hunk-review-item"

interface Props {
  rootDir: string
  change: GitFileChange
  diff: GitDiff
  /** Stage one hunk patch (existing git stage path). */
  onStagePatch: (patch: string) => Promise<GitActionResult | void>
  canStage?: boolean
  /** Invalidate the cached diff so it re-fetches after applying. */
  onInvalidate: () => void
  /** Collapsed shows only the header bar so the diff above keeps the space. */
  collapsed?: boolean
  /** Toggle the collapsed/expanded state (owned by the parent DiffPane). */
  onToggleCollapse?: () => void
  density?: "compact" | "touch"
  /** The viewer's hunk actions, offered on each item too. */
  hunkActions?: HunkAction[]
  /** The hunk the viewer's reader is on, `-1` for none. */
  currentIndex?: number
  /** Bring a hunk into view in the viewer. */
  onReveal?: (index: number) => void
}

export function HunkReviewList({
  rootDir,
  change,
  diff,
  onStagePatch,
  canStage = true,
  onInvalidate,
  collapsed = false,
  onToggleCollapse,
  density = "compact",
  hunkActions,
  currentIndex = -1,
  onReveal,
}: Props) {
  const t = useTranslations("sourceControl.review")
  const [applying, setApplying] = useState(false)
  const setDecision = useDiffReviewStore((s) => s.setDecision)
  const setComment = useDiffReviewStore((s) => s.setComment)
  const dropDecisions = useDiffReviewStore((s) => s.dropDecisions)
  const clearAiFindings = useDiffReviewStore((s) => s.clearAiFindings)
  // Subscribe to this file's slice so decisions re-render on change.
  const reviewKey = normalizeReviewKey(change)
  const stored = useDiffReviewStore((s) => s.decisions[diffReviewFileKey(rootDir, reviewKey)])

  const aiEnabled = useSettingsStore((s) => s.settings?.gitSettings?.reviewAI?.enabled ?? false)
  const { reviewing, review } = useAiDiffReview(rootDir, change, diff)

  const remapped = useMemo(() => replayDecisions(stored ?? [], diff.hunks), [stored, diff.hunks])
  const hasAiFindings = useMemo(() => [...remapped.values()].some((d) => d.ai), [remapped])
  const unplaced = useMemo(() => unplacedDecisions(stored ?? [], diff.hunks), [stored, diff.hunks])
  const acceptedCount = useMemo(
    () => selectAcceptedPatches(diff.hunks, remapped).length,
    [diff.hunks, remapped]
  )

  const handleDecision = useCallback(
    (index: number, decision: HunkDecision) => {
      setDecision(rootDir, reviewKey, index, hunkContentHash(diff.hunks[index]), decision)
    },
    [setDecision, rootDir, reviewKey, diff.hunks]
  )

  const handleComment = useCallback(
    (index: number, comment: string) => {
      setComment(rootDir, reviewKey, index, hunkContentHash(diff.hunks[index]), comment)
    },
    [setComment, rootDir, reviewKey, diff.hunks]
  )

  const applyAccepted = useCallback(async () => {
    const patches = selectAcceptedPatches(diff.hunks, remapped)
    if (patches.length === 0) return
    setApplying(true)
    try {
      // Reverse `newStart` order (already sorted) so earlier stages don't shift
      // later offsets; re-fetch happens once afterwards via onInvalidate.
      let appliedAny = false
      for (const hunk of patches) {
        const failure = await onStagePatch(hunk.patch)
        if (failure) {
          if (appliedAny) onInvalidate()
          return
        }
        appliedAny = true
        // Only what was staged is done with. A rejection, a comment or an AI
        // finding on another hunk is still about a change that is still there.
        dropDecisions(rootDir, reviewKey, [hunkContentHash(hunk)])
      }
      onInvalidate()
    } finally {
      setApplying(false)
    }
  }, [diff.hunks, remapped, onStagePatch, dropDecisions, rootDir, reviewKey, onInvalidate])

  if (diff.hunks.length === 0) return null

  const header = (
    <div className="flex items-center justify-between gap-2 px-3 py-2">
      <div className="flex min-w-0 items-center gap-1.5">
        {onToggleCollapse && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={cn(
              "size-5 text-muted-foreground hover:text-foreground",
              density === "touch" && "size-11"
            )}
            aria-label={collapsed ? t("expand") : t("collapse")}
            aria-expanded={!collapsed}
            onClick={onToggleCollapse}
            data-testid="review-collapse-toggle"
          >
            {collapsed ? (
              <ChevronUpIcon className="size-3.5" />
            ) : (
              <ChevronDownIcon className="size-3.5" />
            )}
          </Button>
        )}
        <p className="truncate text-[10px] uppercase text-muted-foreground">{t("title")}</p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {aiEnabled && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn("h-6 gap-1 px-1.5 text-[11px]", density === "touch" && "h-11 px-3")}
              disabled={reviewing}
              onClick={() => void review()}
              data-testid="ai-review-run"
            >
              {reviewing ? <Spinner className="size-3" /> : <SparklesIcon className="size-3" />}
              {t("ai.run")}
            </Button>
            {hasAiFindings && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn(
                  "size-6 text-muted-foreground hover:text-foreground",
                  density === "touch" && "size-11"
                )}
                aria-label={t("ai.clear")}
                disabled={reviewing}
                onClick={() => clearAiFindings(rootDir, reviewKey)}
                data-testid="ai-review-clear"
              >
                <XIcon className="size-3.5" />
              </Button>
            )}
          </>
        )}
        <span className="text-[11px] text-muted-foreground" data-testid="accepted-count">
          {t("acceptedCount", { accepted: acceptedCount, total: diff.hunks.length })}
        </span>
      </div>
    </div>
  )

  // Collapsed: render the header bar only so the diff viewer above keeps its
  // full height (this container is shrink-0 in the parent flex column).
  if (collapsed) {
    return (
      <div className="shrink-0 border-t" data-testid="hunk-review-list" data-collapsed="true">
        {header}
      </div>
    )
  }

  // Expanded: fill the resizable panel; the hunk list scrolls internally so it
  // never grows past its allotted height and squeezes the diff above.
  return (
    <div
      className="flex h-full min-h-0 flex-col border-t"
      data-testid="hunk-review-list"
      data-collapsed="false"
    >
      <div className="shrink-0">{header}</div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 pb-2">
        {diff.hunks.map((hunk, index) => {
          const d = remapped.get(index)
          return (
            <HunkReviewItem
              key={`${index}-${hunkContentHash(hunk)}`}
              hunk={hunk}
              index={index}
              decision={d?.decision ?? "undecided"}
              comment={d?.comment}
              ai={d?.ai}
              onDecision={handleDecision}
              onComment={handleComment}
              actions={hunkActions}
              onReveal={onReveal}
              current={index === currentIndex}
              disabled={applying}
              cut={!isWholeHunk(hunk)}
              density={density}
            />
          )
        })}

        {unplaced.length > 0 && (
          <div
            className="space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300"
            data-testid="remap-notice"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="min-w-0">{t("remapNotice", { count: unplaced.length })}</p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn(
                  "h-5 shrink-0 px-1.5 text-[11px]",
                  density === "touch" && "h-11 px-3"
                )}
                onClick={() =>
                  dropDecisions(
                    rootDir,
                    reviewKey,
                    unplaced.map((decision) => decision.hash)
                  )
                }
                data-testid="remap-dismiss"
              >
                {t("remapDismiss")}
              </Button>
            </div>
            <ul className="space-y-0.5">
              {unplaced
                .filter((decision) => decision.comment || decision.ai)
                .map((decision) => (
                  <li key={decision.hash} className="break-words whitespace-pre-wrap">
                    {decision.comment || decision.ai?.note}
                  </li>
                ))}
            </ul>
          </div>
        )}
      </div>

      <div className="shrink-0 border-t p-3">
        <Button
          type="button"
          size="sm"
          className={cn("w-full", density === "touch" && "h-11")}
          disabled={!canStage || applying || acceptedCount === 0}
          onClick={() => void applyAccepted()}
          data-testid="apply-accepted"
        >
          {t("applyAccepted", { count: acceptedCount })}
        </Button>
      </div>
    </div>
  )
}
