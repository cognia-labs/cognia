import {
  builtInTranscriptionModels,
  liveTranscriptionModels,
} from "@cognia/provider-types/transcription-models"
import { transcriptionSupport } from "@cognia/provider-core/operations/capability-matrix"
import type { ModelProviderGroup } from "./model-select-rows"

/**
 * A provider's group as a transcription picker offers it. A provider with a
 * listed model set offers those models (a configured entry of the same id
 * keeps its name and metadata), because the chat catalog lists none of them;
 * a deployment that names its own models offers every configured one; a
 * provider that cannot transcribe offers nothing. `withChat` keeps the chat
 * models too, for a video, whose picker also describes frames.
 */
function transcriptionGroup(
  group: ModelProviderGroup,
  withChat: boolean,
  live = false
): ModelProviderGroup | null {
  if (transcriptionSupport(group.providerId) === "unsupported") {
    return withChat ? group : null
  }
  const files = builtInTranscriptionModels(group.providerId)
  if (!files) return group
  const listed = live ? [...liveTranscriptionModels(group.providerId), ...files] : files
  const configured = new Map(group.models.map((model) => [model.id, model]))
  const transcription = listed.map((id) => configured.get(id) ?? { id, name: id })
  if (!withChat) return { ...group, models: transcription }
  const chat = group.models.filter((model) => !listed.includes(model.id))
  return { ...group, models: [...chat, ...transcription] }
}

/** Module-level so the picker's adapters keep one identity across renders. */
export const transcriptionOnlyGroup = (group: ModelProviderGroup) =>
  transcriptionGroup(group, false)
export const withTranscriptionGroup = (group: ModelProviderGroup) => transcriptionGroup(group, true)

export const dictationGroup = (group: ModelProviderGroup, live: boolean) =>
  transcriptionGroup(group, false, live)
