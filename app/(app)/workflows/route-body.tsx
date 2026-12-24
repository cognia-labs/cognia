"use client"

/**
 * /workflows — visual workflow library landing page.
 *
 * Mirrors the Settings → Workflows → Library tab but as a top-level route so
 * users can land directly here from the sidebar without going through Settings.
 * On mobile, swaps to a compact mobile-tuned list with Pinned grouping +
 * recent runs feed.
 */

import { Suspense } from "react"
import { useSearchParams } from "next/navigation"
import { WorkflowLibrary } from "@/components/workflow/library/workflow-library"
import { PendingHumanInputCard } from "@/components/mobile/workflow/pending-human-input-card"
import { WorkflowListRoute } from "@/components/mobile/workflow/workflow-list-route"
import { useIsMobile } from "@/hooks/ui/use-mobile"
import { WORKFLOW_REQUEST_PARAMS } from "@/lib/workflow/runs/workflow-push-tap"

/** The form a link named, on a window too wide for the phone's list, which shows them all. */
function LinkedForm() {
  const formId = useSearchParams().get(WORKFLOW_REQUEST_PARAMS.form)
  return formId ? (
    <PendingHumanInputCard className="m-4 mb-0 max-h-1/2 overflow-auto" linkedId={formId} />
  ) : null
}

export default function WorkflowsLibraryPage() {
  // `useIsMobile()` (Capacitor pin OR < 768px viewport) so a phone-width
  // browser gets the compact list instead of the desktop library grid.
  const isMobile = useIsMobile()
  if (isMobile) {
    return <WorkflowListRoute />
  }
  return (
    <div className="flex h-full w-full flex-col" data-bg-target="canvas">
      <Suspense fallback={null}>
        <LinkedForm />
      </Suspense>
      <div className="min-h-0 flex-1">
        <WorkflowLibrary />
      </div>
    </div>
  )
}
