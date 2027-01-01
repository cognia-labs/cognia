"use client"

import { SourceControlMobileBody } from "@/components/mobile/source-control/source-control-mobile-body"
import { SourceControlPanel } from "@/components/source-control/source-control-panel"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"

export interface RouteBodyProps {
  initialDiffOpen: boolean
  /** Open Agent changes on this changeset. */
  initialChangesetId?: string | null
}
export default function RouteBody({ initialDiffOpen, initialChangesetId = null }: RouteBodyProps) {
  const compact = useCompactLayout()
  return compact ? (
    <SourceControlMobileBody
      initialDiffOpen={initialDiffOpen}
      initialChangesetId={initialChangesetId}
    />
  ) : (
    <SourceControlPanel initialChangesetId={initialChangesetId} />
  )
}
