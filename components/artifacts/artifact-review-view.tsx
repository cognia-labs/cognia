"use client"

/**
 * ArtifactReviewView - Codex-style review surface for an AI-revision proposal.
 *
 * Thin wrapper around `RevisionReviewSurface` binding artifact-scoped store
 * mutators, the permanent empty-state explanation, and the optional Artifact
 * App "Apply and publish" action (ADR-0261 §2).
 */

import { useSyncExternalStore } from "react"
import { useTranslations } from "next-intl"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { usePort } from "@/hooks/modules/use-port"
import { useArtifactStore } from "@/stores/artifact/artifact-store"
import { RevisionReviewSurface } from "./revision-review-surface"
import type { Artifact } from "@cognia/plugin-contract/types/artifact/artifact"

const subscribeNothing = () => () => undefined

interface ArtifactReviewViewProps {
  artifact: Artifact
  /** "mobile" swaps the Monaco DiffEditor for a lightweight inline diff. */
  panelMode: "desktop" | "tablet" | "mobile" | "fullscreen"
}

export function ArtifactReviewView({ artifact, panelMode }: ArtifactReviewViewProps) {
  const t = useTranslations("artifacts.review")

  const review = useArtifactStore((state) => state.pendingReviews[artifact.id] ?? null)
  const setReviewItemStatus = useArtifactStore((state) => state.setReviewItemStatus)
  const applyArtifactReview = useArtifactStore((state) => state.applyArtifactReview)
  const rejectArtifactReview = useArtifactStore((state) => state.rejectArtifactReview)
  const rediffArtifactReview = useArtifactStore((state) => state.rediffArtifactReview)
  // An installed Artifact App runs a publication, not the source (ADR-0261
  // §2): applying changes nothing it runs. "Apply and publish" does both.
  const installs = usePort("artifact-installs")
  const canPublish = useSyncExternalStore(
    installs ? installs.subscribe : subscribeNothing,
    () => installs?.canPublish(artifact.id) ?? false,
    () => false
  )
  const applyAndPublish = () => {
    const fromVersion = artifact.version
    applyArtifactReview(artifact.id, t("title"))
    const toVersion = useArtifactStore.getState().artifacts[artifact.id]?.version
    if (!installs || toVersion === undefined || toVersion === fromVersion) return
    void installs.publishReviewed(artifact.id, fromVersion, toVersion).then((outcome) => {
      if (outcome === "published") toast.success(t("publishedToApp"))
    })
  }

  const acceptedCount = review
    ? review.items.filter((item) => item.status === "accepted").length
    : 0
  const isStale = review?.isStale === true

  return (
    <RevisionReviewSurface
      review={review}
      language={artifact.language}
      mobile={panelMode === "mobile"}
      renderSideBySide={panelMode !== "tablet"}
      testId="artifact-review-view"
      staleBannerTestId="review-stale-banner"
      inlineDiffTestId="artifact-review-inline-diff"
      applyButtonVariant={canPublish ? "outline" : "default"}
      emptyFallback={
        // No proposal pending. This panel is permanently registered on the
        // artifact surface, so the Review activity can be reached at any time
        // — returning null handed the user a blank panel with no explanation.
        // Deliberately not `ContextCapabilityUnavailable`: nothing is
        // unavailable here, there is simply nothing to review yet.
        <div
          data-testid="artifact-review-empty"
          className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center"
        >
          <p className="text-sm font-medium">{t("empty")}</p>
          <p className="text-xs text-muted-foreground">{t("emptyDescription")}</p>
        </div>
      }
      footerExtra={
        canPublish ? (
          <Button
            size="sm"
            className="h-8 text-xs"
            disabled={isStale || acceptedCount === 0}
            onClick={applyAndPublish}
            data-testid="artifact-review-apply-and-publish"
          >
            {t("applyAndPublish")}
          </Button>
        ) : null
      }
      onSetItemStatus={(itemId, status) => setReviewItemStatus(artifact.id, itemId, status)}
      onApply={(title) => applyArtifactReview(artifact.id, title)}
      onReject={() => rejectArtifactReview(artifact.id)}
      onRediff={() => rediffArtifactReview(artifact.id)}
    />
  )
}
