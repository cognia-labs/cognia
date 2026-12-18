"use client"

/**
 * Workspace settings → Execution section (ADR-0090).
 *
 * The TEAM-level writers for the execution defaults:
 *   - `defaultProvider` + `defaultModel` — one pair every ordinary member
 *     without its own (or its backing agent's) pair runs on. The lead keeps
 *     its own pair, else the app default, so planning and review never move
 *     when the member default does;
 *   - `defaultTemperature` — the members' sampling default, unset meaning
 *     each provider's own value;
 *   - `defaultExecution` — the team default every `inherit` member resolves
 *     to (reuses the same binding field as the per-member editor, so the
 *     delegation-mode preview stays consistent);
 *   - `maxTeamDelegationDepth` — the team→team delegation depth cap
 *     (default 2; depth 0/1/2 may delegate, deeper is refused).
 * Eager-saves the team config in place, matching the sibling sections.
 */

import { useCallback, useMemo } from "react"
import { useTranslations } from "next-intl"

import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import { Input } from "@/components/ui/input"
import { TeammateExecutionBindingField } from "@/components/agent/team/teammate-execution-binding-field"
import type { AgentTeam, TeammateExecutionBinding } from "@/types/agent/agent-team"
import { useAgentTeamStore } from "@/stores/squads/agent-team-store/store"
import { DEFAULT_MAX_TEAM_DELEGATION_DEPTH } from "@/lib/squads/delegation-orchestrator"
import {
  resolveTeammateModelSelection,
  teammateModelCatalog,
} from "@/lib/squads/teammate/teammate-model-selection"
import { resolveAppDefaultModel } from "@/lib/ai/app-default-model"
import { useSquadAppSettings } from "../use-squad-app-settings"
import {
  TeammateModelField,
  useProviderLabel,
  type TeammateModelPair,
} from "../teammate-model-field"
import { TeammateTemperatureField } from "../teammate-temperature-field"
import { markSettingsSaved } from "./settings-save-indicator"

export interface ExecutionSectionProps {
  team: AgentTeam
}

export function ExecutionSection({ team }: ExecutionSectionProps) {
  const t = useTranslations("agentTeamsWorkspace.settings.execution")
  const updateTeamConfig = useAgentTeamStore((s) => s.updateTeamConfig)

  const saveDefaultExecution = useCallback(
    (execution: TeammateExecutionBinding | undefined) => {
      updateTeamConfig(team.id, { ...team.config, defaultExecution: execution })
      markSettingsSaved()
    },
    [team.id, team.config, updateTeamConfig]
  )

  const saveMaxDepth = useCallback(
    (raw: string) => {
      const parsed = Number.parseInt(raw, 10)
      updateTeamConfig(team.id, {
        ...team.config,
        maxTeamDelegationDepth:
          Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_MAX_TEAM_DELEGATION_DEPTH,
      })
      markSettingsSaved()
    },
    [team.id, team.config, updateTeamConfig]
  )

  const settings = useSquadAppSettings()
  const catalog = useMemo(() => teammateModelCatalog(settings), [settings])
  const providerLabel = useProviderLabel()
  const appDefault = useMemo(() => resolveAppDefaultModel(settings), [settings])
  const appDefaultText =
    appDefault.provider && appDefault.model
      ? `${providerLabel(appDefault.provider)} · ${appDefault.model}`
      : (appDefault.model ??
        (appDefault.provider ? providerLabel(appDefault.provider) : t("modelUnset")))

  const saveDefaultModel = useCallback(
    (pair: TeammateModelPair) => {
      const provider = pair.provider?.trim() || undefined
      const model = pair.model?.trim() || undefined
      const { defaultProvider: _provider, defaultModel: _model, ...rest } = team.config
      updateTeamConfig(team.id, {
        ...rest,
        ...(provider
          ? { defaultProvider: provider as AgentTeam["config"]["defaultProvider"] }
          : {}),
        ...(model ? { defaultModel: model } : {}),
      })
      markSettingsSaved()
    },
    [team.id, team.config, updateTeamConfig]
  )

  const saveDefaultTemperature = useCallback(
    (temperature: number | undefined) => {
      const { defaultTemperature: _previous, ...rest } = team.config
      updateTeamConfig(team.id, {
        ...rest,
        ...(typeof temperature === "number" ? { defaultTemperature: temperature } : {}),
      })
      markSettingsSaved()
    },
    [team.id, team.config, updateTeamConfig]
  )

  const effective = resolveTeammateModelSelection({
    teammate: { role: "teammate", config: {} },
    team,
    catalog,
  })

  return (
    <Card className="space-y-4 p-4" data-testid="execution-section">
      <div>
        <h3 className="text-sm font-medium">{t("title")}</h3>
        <p className="text-xs text-muted-foreground">{t("description")}</p>
      </div>

      <div className="space-y-2" data-testid="squad-default-model">
        <TeammateModelField
          label={t("defaultModel")}
          {...(team.config.defaultProvider ? { provider: team.config.defaultProvider } : {})}
          {...(team.config.defaultModel ? { model: team.config.defaultModel } : {})}
          onChange={saveDefaultModel}
          inheritedLabel={t("defaultModelInherited", { pair: appDefaultText })}
          effective={effective}
          catalog={catalog}
          testIdPrefix="squad-default-model"
        />
        <p className="text-[10px] text-muted-foreground">{t("defaultModelScope")}</p>
        <p className="text-[10px] text-muted-foreground">{t("defaultModelBinding")}</p>
      </div>

      <TeammateTemperatureField
        value={team.config.defaultTemperature}
        onChange={saveDefaultTemperature}
        reach="squad"
        testIdPrefix="squad-default-temperature"
      />

      <TeammateExecutionBindingField
        value={team.config.defaultExecution}
        onChange={saveDefaultExecution}
        scope="team"
        selection={effective}
        catalog={catalog}
      />

      <div className="space-y-1">
        <Label className="text-xs" htmlFor="max-team-delegation-depth">
          {t("maxDelegationDepth")}
        </Label>
        <Input
          id="max-team-delegation-depth"
          type="number"
          min={0}
          max={10}
          className="h-8 w-24 text-xs"
          defaultValue={team.config.maxTeamDelegationDepth ?? DEFAULT_MAX_TEAM_DELEGATION_DEPTH}
          onBlur={(e) => saveMaxDepth(e.target.value)}
        />
        <p className="text-[10px] text-muted-foreground">{t("maxDelegationDepthHint")}</p>
      </div>
    </Card>
  )
}
