"use client"

import { SourceControlMobileBody } from "@/components/mobile/source-control/source-control-mobile-body"
import { SourceControlPanel } from "@/components/source-control/source-control-panel"
import { useCompactLayout } from "@/hooks/ui/use-compact-layout"
import type { SourceControlTool } from "@/lib/git/capabilities"

export interface RouteBodyProps {
  initialDiffOpen: boolean
  /** Open Agent changes on this changeset. */
  initialChangesetId?: string | null
  /** Open this tool, for the file the link names where it is about one. */
  initialTool?: SourceControlTool | null
  /** The branch the link was made on. */
  expectedBranch?: string | null
}
export default function RouteBody({
  initialDiffOpen,
  initialChangesetId = null,
  initialTool = null,
  expectedBranch = null,
}: RouteBodyProps) {
  const compact = useCompactLayout()
  return compact ? (
    <SourceControlMobileBody
      initialDiffOpen={initialDiffOpen}
      initialChangesetId={initialChangesetId}
      expectedBranch={expectedBranch}
    />
  ) : (
    <SourceControlPanel
      initialChangesetId={initialChangesetId}
      initialTool={initialTool}
      expectedBranch={expectedBranch}
    />
  )
}
