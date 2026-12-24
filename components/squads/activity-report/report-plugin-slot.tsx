/**
 * Extension point for plugin-supplied run analytics. Plugins that register a
 * component for the `agent.team.report` UI slot mount their sections here,
 * beneath the run's collaboration. Without one there is nothing to show, and
 * nothing is shown.
 *
 * Context bag (ids + aggregates only, PII red-line): `teamId`, `reportId`
 * (the run's id), `status`, `completedTasks`, `totalTokens`.
 */

import { PluginExtensionSlot } from "@/components/plugins/plugin-extension-slot"
import type { AgentTeamRunStatus } from "@cognia/agent-orchestration/records"

export interface ReportPluginSlotProps {
  teamId: string
  runId: string
  status: AgentTeamRunStatus
  completedTasks: number
  totalTokens: number
}

export function ReportPluginSlot({ runId, ...run }: ReportPluginSlotProps) {
  return (
    <PluginExtensionSlot
      point="agent.team.report"
      className="space-y-4"
      context={{ ...run, reportId: runId }}
    />
  )
}
