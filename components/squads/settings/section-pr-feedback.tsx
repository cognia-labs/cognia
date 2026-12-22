"use client"

/**
 * Workspace settings → PR feedback: whether failing checks, review comments
 * and merge conflicts on the Squad's stacked pull requests go back to the
 * teammate who did the work (`lib/squads/pr-feedback/stack-watch.ts`).
 *
 * Stacked delivery is what opens those pull requests, so without it the switch
 * is unavailable and the card says what is missing. A choice made before
 * stacked delivery was turned off is kept.
 */

import { useTranslations } from "next-intl"

import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { stackedDeliveryOn } from "@/lib/stack/team-policy"
import { markSettingsSaved } from "./settings-save-indicator"

export interface PrFeedbackSectionProps {
  team: AgentTeam
}

export function PrFeedbackSection({ team }: PrFeedbackSectionProps) {
  const t = useTranslations("agentTeamsWorkspace.settings.prFeedback")
  const updateTeamConfig = useAgentTeamStore((s) => s.updateTeamConfig)
  const stacked = stackedDeliveryOn(team.config.githubDeliveryPolicy)

  return (
    <Card className="space-y-4 p-4">
      <p className="text-sm font-medium">{t("title")}</p>
      <p className="text-xs text-muted-foreground">{t("description")}</p>

      <div className="flex items-center justify-between gap-4">
        <Label htmlFor={`pr-feedback-${team.id}`} className="text-xs">
          {t("enabled")}
        </Label>
        <Switch
          id={`pr-feedback-${team.id}`}
          checked={stacked && team.config.prFeedback?.enabled === true}
          onCheckedChange={(enabled) => {
            updateTeamConfig(team.id, { ...team.config, prFeedback: { enabled } })
            markSettingsSaved()
          }}
          disabled={!stacked}
        />
      </div>

      <p className="text-[11px] text-muted-foreground">{t(stacked ? "caveat" : "needsStack")}</p>
    </Card>
  )
}
