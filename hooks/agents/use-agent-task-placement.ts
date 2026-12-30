"use client"

/**
 * Where a board task would run if it started now: which computer, and on which
 * model, with the setting that decides the model. It asks the resolver a turn
 * starts from, so the line beside Start and the run name the same model.
 */

import { useMemo } from "react"
import { useTranslations } from "next-intl"
import { agentModelTarget } from "@cognia/agent-config-types/agent-models"
import { useModelLabel } from "@/hooks/ai/use-model-label"
import { useModelSelectionSettings } from "@/hooks/ai/use-model-settings"
import { useDerivedDefault } from "@/hooks/ai/use-provider-availability"
import { resolveEffectiveBuiltInModelSelection } from "@/lib/ai/app-default-model"
import { useOptionalCharacter } from "@/lib/data-hooks/context"

export interface AgentTaskPlacement {
  device: string
  model: string
  /** `host`: this device does not know the other computer's default. */
  modelSource: "agent" | "auto" | "app" | "unset" | "host"
}

export function useAgentTaskPlacement(
  agentId: string,
  /** The other computer's name, when the tasks run there. */
  remoteHostName?: string
): AgentTaskPlacement {
  const t = useTranslations("agentTaskBoard.placement")
  const character = useOptionalCharacter(agentId)
  const settings = useModelSelectionSettings()
  const derivedDefault = useDerivedDefault(false)
  const modelLabel = useModelLabel()

  return useMemo(() => {
    const device = remoteHostName ?? t("thisComputer")
    const own = agentModelTarget("execute", character)
    const named = Boolean(own.model || own.providerId)
    // The default model is a setting of the computer that runs the task, and
    // it is not sent to a paired device.
    if (remoteHostName && !named) return { device, model: t("hostDefault"), modelSource: "host" }
    const selection = resolveEffectiveBuiltInModelSelection({
      character,
      appSettings: settings,
      ...derivedDefault,
    })
    if (selection.autoRequested) return { device, model: t("autoModel"), modelSource: "auto" }
    if (selection.unconfigured) return { device, model: t("noModel"), modelSource: "unset" }
    const model =
      modelLabel({
        model: selection.alias ?? selection.model,
        ...(selection.alias ? {} : { providerId: selection.provider }),
      }) ?? t("noModel")
    return { device, model, modelSource: named ? "agent" : "app" }
  }, [character, derivedDefault, modelLabel, remoteHostName, settings, t])
}
