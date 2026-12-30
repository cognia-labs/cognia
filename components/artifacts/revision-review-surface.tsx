"use client"

/**
 * RevisionReviewSurface — shared Codex-style per-hunk review UI used by both
 * `ArtifactReviewView` and `CanvasReviewView`.
 *
 * Desktop renders a Monaco DiffEditor; mobile falls back to a lightweight
 * inline `LineDiffView`. Both share the stale-baseline banner, per-hunk
 * accept/reject list, and apply/reject footer.
 */

import { useCallback, useMemo, useRef, type ReactNode } from "react"
import dynamic from "next/dynamic"
import type { editor as MonacoEditor } from "monaco-editor"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { AlertTriangle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useMonacoActiveTheme } from "@/hooks/git/use-monaco-active-theme"
import { Badge } from "@/components/ui/badge"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollArea } from "@/components/ui/scroll-area"
import type { ReviewRediffOutcome } from "@/stores/artifact/artifact-store"
import { computeDiff, computeDiffStats, newLineForOldLine } from "@/lib/artifacts/diff"
import { getMonacoLanguage } from "@/lib/artifacts/constants"
import { guardDiffEditorModelDisposal } from "@/lib/canvas/monaco-diff-disposal"
import { cn } from "@/lib/utils"
import { LineDiffView, type LineDiffViewHandle } from "@/components/diff/line-diff-view"
import { ReviewHunkItem } from "./review-hunk-item"
import type {
  CanvasPendingReview,
  CanvasReviewItem,
} from "@cognia/plugin-contract/types/artifact/artifact"

const DiffEditor = dynamic(
  () => import("@/lib/canvas/monaco-loader").then((m) => m.loadMonacoDiffEditor()),
  {
    ssr: false,
    loading: () => (
      <div className="h-full w-full space-y-2 p-4">
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    ),
  }
)

export interface RevisionReviewSurfaceProps {
  review: CanvasPendingReview | null
  language?: string
  mobile: boolean
  renderSideBySide?: boolean
  className?: string
  testId: string
  staleBannerTestId: string
  inlineDiffTestId: string
  emptyFallback?: ReactNode
  applyButtonVariant?: "default" | "outline"
  footerExtra?: ReactNode
  onSetItemStatus: (itemId: string, status: "accepted" | "rejected") => void
  onApply: (title: string) => void
  onReject: () => void
  onRediff: () => ReviewRediffOutcome
}

export function RevisionReviewSurface({
  review,
  language,
  mobile,
  renderSideBySide = true,
  className,
  testId,
  staleBannerTestId,
  inlineDiffTestId,
  emptyFallback = null,
  applyButtonVariant = "default",
  footerExtra,
  onSetItemStatus,
  onApply,
  onReject,
  onRediff,
}: RevisionReviewSurfaceProps) {
  // ADR-0148 — the app's own Monaco theme, not stock VS Code.
  const { themeId, registerMonaco } = useMonacoActiveTheme()
  const t = useTranslations("artifacts.review")

  /** Say what Re-diff did; a silent no-op read as a broken button. */
  const reportRediff = useCallback(
    (outcome: ReviewRediffOutcome) => {
      if (outcome.kind === "already-applied") toast.success(t("reDiffAlreadyApplied"))
      else if (outcome.kind === "conflicted") toast.warning(t("reDiffConflicted"))
      else if (outcome.kind === "rebased" && outcome.conflicts > 0) {
        toast.warning(t("reDiffPartial", { count: outcome.conflicts }))
      }
    },
    [t]
  )

  const diffPanelRef = useRef<HTMLDivElement>(null)
  const diffEditorRef = useRef<MonacoEditor.IStandaloneDiffEditor | null>(null)
  const lineDiffRef = useRef<LineDiffViewHandle | null>(null)

  // One diff per proposal, not per render: the stats and the phone's inline
  // view both read it, and a hunk toggle re-renders this whole surface.
  const originalContent = review?.originalContent
  const proposedContent = review?.proposedContent
  const diff = useMemo(
    () =>
      originalContent === undefined || proposedContent === undefined
        ? null
        : computeDiff(originalContent, proposedContent),
    [originalContent, proposedContent]
  )

  // Hunk ranges are on the original side; the modified side is the one both
  // the split and the inline Monaco layouts keep on screen.
  const revealItem = useCallback(
    (item: CanvasReviewItem) => {
      diffPanelRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" })
      if (mobile) {
        lineDiffRef.current?.revealLine({ side: "old", line: item.range.startLine })
        return
      }
      const modified = diffEditorRef.current?.getModifiedEditor()
      if (!modified || !diff) return
      const line = newLineForOldLine(diff, item.range.startLine)
      modified.revealLineInCenter(line)
      modified.setPosition({ lineNumber: line, column: 1 })
    },
    [diff, mobile]
  )

  const handleAcceptItem = useCallback(
    (itemId: string) => onSetItemStatus(itemId, "accepted"),
    [onSetItemStatus]
  )
  const handleRejectItem = useCallback(
    (itemId: string) => onSetItemStatus(itemId, "rejected"),
    [onSetItemStatus]
  )

  if (!review) {
    return <>{emptyFallback}</>
  }

  const stats = computeDiffStats(diff ?? [])
  const acceptedCount = review.items.filter((item) => item.status === "accepted").length
  const total = review.items.length
  const isStale = review.isStale === true

  return (
    <div
      data-testid={testId}
      className={cn("@container-size flex h-full min-h-0 flex-col overflow-y-auto", className)}
    >
      {isStale && (
        <div
          data-testid={staleBannerTestId}
          className="flex flex-wrap items-center gap-2 border-b bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1 basis-48">{t("staleBanner")}</span>
          <Button
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => reportRediff(onRediff())}
          >
            {t("reDiff")}
          </Button>
          <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={onReject}>
            {t("discard")}
          </Button>
        </div>
      )}

      {(review.proposedTitle || review.proposedMetadata) && (
        <div className="max-h-24 shrink-0 overflow-auto border-b px-3 py-2 text-xs text-muted-foreground wrap-anywhere">
          {review.proposedTitle && <p>{t("fullReviewTitle", { title: review.proposedTitle })}</p>}
          {review.proposedMetadata && <p>{t("fullReviewProperties")}</p>}
        </div>
      )}

      <div className="grid flex-1 grid-cols-1 grid-rows-[1fr_auto] [@container_(min-width:32rem)_and_(height<30rem)]:grid-cols-[minmax(0,1fr)_16rem]">
        {/* Diff surface */}
        <div ref={diffPanelRef} className="min-h-30 min-w-0 contain-size">
          {mobile ? (
            <LineDiffView
              ref={lineDiffRef}
              lines={diff ?? []}
              wrap
              aria-label={t("title")}
              data-testid={inlineDiffTestId}
            />
          ) : (
            <DiffEditor
              height="100%"
              language={getMonacoLanguage(language || "plaintext")}
              theme={themeId}
              onMount={(editor, monaco) => {
                diffEditorRef.current = editor
                guardDiffEditorModelDisposal(editor)
                registerMonaco(monaco)
              }}
              original={review.originalContent}
              modified={review.proposedContent}
              options={{
                readOnly: true,
                renderSideBySide,
                // A narrow dock still gets a readable diff: Monaco drops to the
                // inline layout below its breakpoint instead of two slivers.
                useInlineViewWhenSpaceIsLimited: true,
                // Long proposals fold their untouched stretches so the reviewer
                // reads the changes, not the file; each fold expands in place.
                hideUnchangedRegions: { enabled: true },
                automaticLayout: true,
                wordWrap: "on",
                scrollBeyondLastLine: false,
                minimap: { enabled: false },
                fontSize: 13,
              }}
            />
          )}
        </div>

        {/* Hunk list */}
        <div className="flex min-h-0 flex-col border-t [@container_(min-width:32rem)_and_(height<30rem)]:border-s [@container_(min-width:32rem)_and_(height<30rem)]:contain-size">
          <div className="flex items-center justify-between px-3 py-2">
            <span className="text-xs font-medium">{t("title")}</span>
            <span className="text-[11px] tabular-nums text-muted-foreground">
              <span className="text-green-600 dark:text-green-400">+{stats.added}</span>{" "}
              <span className="text-red-600 dark:text-red-400">-{stats.removed}</span>
            </span>
          </div>
          {total === 0 ? (
            <p className="px-3 pb-3 text-xs text-muted-foreground">{t("empty")}</p>
          ) : (
            <ScrollArea className="max-h-[clamp(10rem,35dvh,260px)] wrap-anywhere [@container_(min-width:32rem)_and_(height<30rem)]:max-h-none">
              <div className="space-y-2 px-3 pb-3">
                {review.items.map((item) => (
                  <ReviewHunkItem
                    key={item.id}
                    item={item}
                    disabled={isStale}
                    onAccept={handleAcceptItem}
                    onReject={handleRejectItem}
                    onReveal={revealItem}
                  />
                ))}
              </div>
            </ScrollArea>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="flex flex-wrap items-center gap-2 border-t px-3 py-2">
        <Badge variant="secondary" className="text-[10px] tabular-nums">
          {t("acceptedCount", { accepted: acceptedCount, total })}
        </Badge>
        <div className="flex-1" />
        <Button size="sm" variant="ghost" className="h-8 text-xs" onClick={onReject}>
          {t("rejectAll")}
        </Button>
        <Button
          size="sm"
          variant={applyButtonVariant}
          className="h-8 text-xs"
          disabled={isStale || acceptedCount === 0}
          onClick={() => onApply(t("title"))}
        >
          {t("applyAccepted")}
        </Button>
        {footerExtra}
      </div>
    </div>
  )
}
