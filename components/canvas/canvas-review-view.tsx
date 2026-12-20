"use client"

/**
 * CanvasReviewView — Codex-style per-hunk review of an AI revision to a Canvas
 * document. Thin wrapper around `RevisionReviewSurface` binding canvas-scoped
 * store mutators (`applyCanvasReview` / `rediffCanvasReview` / `rejectCanvasReview`).
 */

import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { RevisionReviewSurface } from "@/components/artifacts/revision-review-surface"

export type CanvasReviewPanelMode = "desktop" | "mobile"

interface CanvasReviewViewProps {
  documentId: string
  /** "mobile" swaps the Monaco diff for a lightweight inline diff. */
  panelMode: CanvasReviewPanelMode
  className?: string
}

export function CanvasReviewView({ documentId, panelMode, className }: CanvasReviewViewProps) {
  const review = useArtifactStore((state) => state.pendingReviews[documentId] ?? null)
  const doc = useArtifactStore((state) => state.canvasDocuments[documentId])
  const setReviewItemStatus = useArtifactStore((state) => state.setReviewItemStatus)
  const applyCanvasReview = useArtifactStore((state) => state.applyCanvasReview)
  const rejectCanvasReview = useArtifactStore((state) => state.rejectCanvasReview)
  const rediffCanvasReview = useArtifactStore((state) => state.rediffCanvasReview)

  return (
    <RevisionReviewSurface
      review={review}
      language={doc?.language}
      mobile={panelMode === "mobile"}
      className={className}
      testId="canvas-review-view"
      staleBannerTestId="canvas-review-stale-banner"
      inlineDiffTestId="canvas-review-inline-diff"
      onSetItemStatus={(itemId, status) => setReviewItemStatus(documentId, itemId, status)}
      onApply={(title) => applyCanvasReview(documentId, title)}
      onReject={() => rejectCanvasReview(documentId)}
      onRediff={() => rediffCanvasReview(documentId)}
    />
  )
}
