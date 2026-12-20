import { buildProviderSnapshotFromSettings } from "@cognia/provider-core/providers/provider-persistence"
import type { AppSettings } from "@cognia/agent-config-types"
import { liveTranscriptionModels } from "@cognia/provider-types/transcription-models"
import { credentialAffinityOf } from "@/lib/ai/operations/credential-affinity"
import {
  createProviderSettingsSnapshot,
  resolveFeatureProvider,
  supportsLiveTranscriptionRoute,
} from "@/lib/ai/provider-resolution"

type UploadSettings = Readonly<
  Pick<AppSettings, "dictation" | "providerSettings" | "customProviders" | "defaultProvider">
>

/** Use the operation executor's explicit route. Never store a URL containing credentials. */
export function dictationDestination(settings: UploadSettings | null) {
  const prefs = settings?.dictation
  if (!settings || prefs?.source !== "provider" || !prefs.providerId || !prefs.modelId) return
  const { providerId, modelId } = prefs
  const route = resolveFeatureProvider(
    {
      featureId: "transcription.create",
      routeProfile: "capability-bound",
      selectionMode: "explicit-provider",
      providerId,
      fallbackMode: "none",
    },
    createProviderSettingsSnapshot(buildProviderSnapshotFromSettings(settings))
  )
  if (route.kind !== "resolved" || !route.baseURL) return
  let url: URL
  try {
    url = new URL(route.baseURL)
  } catch {
    return
  }
  if (!["http:", "https:"].includes(url.protocol)) return
  const live = liveTranscriptionModels(providerId).includes(modelId)
  if (live && !supportsLiveTranscriptionRoute(route)) return
  const binding = credentialAffinityOf(
    JSON.stringify([
      providerId,
      modelId,
      live,
      route.protocol,
      route.apiFlavor,
      route.isCustomProvider,
      url.href,
    ])
  )
  return { binding, origin: url.origin, live }
}

export function hasDictationConsent(
  settings: UploadSettings | null,
  destination = dictationDestination(settings)
) {
  const prefs = settings?.dictation
  return (
    prefs?.allowUpload === true &&
    !!prefs.uploadBinding &&
    prefs.uploadBinding === destination?.binding
  )
}
