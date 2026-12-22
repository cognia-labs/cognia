/**
 * Whether a live voice call can be offered in another window (`./call`), from
 * this window's settings and keys. Apart from `./call-host` because it is read
 * long before a call, and the host brings the tool runtime with it.
 */

import type { LiveVoiceCallAvailability } from "@/lib/runtime/live-voice-call"
import { speechProviderKeys, type SpeechProviderKeys } from "@/lib/speech/provider-keys"
import { speechSettingsView } from "@/lib/speech/settings"
import type { AppSettings } from "@cognia/agent-config-types"

import { explainLiveVoiceUnavailability, selectLiveVoiceCandidates } from "./session"

type Settings = Readonly<AppSettings> | null

/** Whether this window holds a key for a provider. */
export function hasLiveVoiceCredential(keys: SpeechProviderKeys) {
  return (provider: string) => Boolean(keys[provider as keyof SpeechProviderKeys]?.trim())
}

/** Whether a call can be offered with these settings and keys. */
export function liveVoiceCallAvailability(
  settings: Settings = speechSettingsView.get(),
  keys: SpeechProviderKeys = speechProviderKeys()
): LiveVoiceCallAvailability {
  const live = settings?.liveVoice
  if (!live?.enabled) return "off"
  const deps = { hasCredential: hasLiveVoiceCredential(keys) }
  if (selectLiveVoiceCandidates(live, deps).length > 0) return "ready"
  const reason = explainLiveVoiceUnavailability(live, deps)
  return reason === "disabled" ? "off" : reason
}
