import { isChatModelId, localModelCandidate } from "@cognia/provider-core/providers/model-discovery"
import type { LocalModelInfo } from "@cognia/provider-types/local-provider"
import type { UserProviderSettings } from "@cognia/provider-types/provider"

/**
 * What an engine's model list writes to its provider row. The default model
 * moves only when the engine no longer has it, and then to one that can chat.
 * An empty list moves nothing.
 */
export function localModelsPatch(
  row: UserProviderSettings | undefined,
  models: readonly LocalModelInfo[]
): Partial<UserProviderSettings> {
  const listed = (id: string | undefined) => models.some((model) => model.id === id)
  const nextDefault = listed(row?.defaultModel?.trim())
    ? undefined
    : (row?.enabledModels?.find((id) => listed(id) && isChatModelId(id)) ??
      models.find((model) => isChatModelId(model.id))?.id)
  return {
    discoveredModels: models.map(localModelCandidate),
    discoveredModelsLastFetched: Date.now(),
    ...(nextDefault ? { defaultModel: nextDefault } : {}),
  }
}
