// The speech module's settings (ADR-0250 §14, settings-key ownership): the
// keys its manifest claims, read and written through one view, and the
// setters that clamp the read-aloud sliders before they are saved. Other
// modules read a speech preference through this file, not the settings store.

import {
  DEFAULT_LIVE_VOICE_SETTINGS,
  type AppSettings,
  type LiveVoiceSettings,
} from "@cognia/agent-config-types"
import {
  readLiveVoiceTurnControlPrefs,
  withLiveVoiceTurnControlPrefs,
  type LiveVoiceTurnControlPrefs,
} from "@/lib/voice/live/turn-control"
import { defineSettingsView } from "@/stores/settings/view"
import speechModule from "./module"

export const speechSettingsView = defineSettingsView(speechModule.settings.keys)

/** React hook: what `select` picks from the settings, as `SettingsView.use`. */
export function useSpeechSettingsView<T>(select: (settings: Readonly<AppSettings> | null) => T): T {
  return speechSettingsView.use(select)
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

export function setTtsEnabled(enabled: boolean): Promise<void> {
  return speechSettingsView.update({ ttsEnabled: enabled })
}

export function setTtsProvider(provider: NonNullable<AppSettings["ttsProvider"]>): Promise<void> {
  return speechSettingsView.update({ ttsProvider: provider })
}

export function setTtsAutoPlay(enabled: boolean): Promise<void> {
  return speechSettingsView.update({ ttsAutoPlay: enabled })
}

/** Playback rate, clamped to [0.1, 10]. */
export function setTtsRate(rate: number): Promise<void> {
  return speechSettingsView.update({ ttsRate: clamp(rate, 0.1, 10) })
}

/** Pitch, clamped to [0, 2]. */
export function setTtsPitch(pitch: number): Promise<void> {
  return speechSettingsView.update({ ttsPitch: clamp(pitch, 0, 2) })
}

/** Volume, clamped to [0, 1]. */
export function setTtsVolume(volume: number): Promise<void> {
  return speechSettingsView.update({ ttsVolume: clamp(volume, 0, 1) })
}

/** Read Live Voice turn-taking & interruption preferences from module-owned settings (PG3). */
export function getLiveVoiceTurnControlPrefs(
  settings: Readonly<AppSettings> | null = speechSettingsView.get()
): LiveVoiceTurnControlPrefs {
  return readLiveVoiceTurnControlPrefs(settings?.liveVoice)
}

/** Persist Live Voice turn-taking & interruption preferences through `speechSettingsView` (PG3). */
export function setLiveVoiceTurnControlPrefs(
  patch: Partial<LiveVoiceTurnControlPrefs>
): Promise<void> {
  const current: LiveVoiceSettings = {
    ...DEFAULT_LIVE_VOICE_SETTINGS,
    ...(speechSettingsView.get()?.liveVoice ?? {}),
  }
  const next = withLiveVoiceTurnControlPrefs(current, patch) as LiveVoiceSettings
  return speechSettingsView.update({ liveVoice: next })
}

export type DictationSettings = NonNullable<AppSettings["dictation"]>

/** Also used on imported settings before forwarding vocabulary to the formatting model. */
export function normalizeDictationHotwords(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const terms = new Set<string>()
  for (const item of value) {
    if (typeof item !== "string") continue
    const term = item.trim()
    if (term && term.length <= 64 && !/[\r\n]/u.test(term)) terms.add(term)
    if (terms.size >= 50) break
  }
  return [...terms]
}

// The store publishes only after persisting. Read after the previous write so
// a second quick edit cannot accidentally restore revoked audio consent.
let pendingDictationSave = Promise.resolve()
export function updateDictationSettings(patch: DictationSettings): Promise<void> {
  const save = pendingDictationSave.then(() => {
    const prefs = speechSettingsView.get()?.dictation
    const next = { ...prefs, ...patch }
    if (
      !next.allowUpload ||
      next.providerId !== prefs?.providerId ||
      next.modelId !== prefs?.modelId ||
      next.source !== prefs?.source
    ) {
      delete next.uploadBinding
      if (next.allowUpload) next.allowUpload = false
    }
    return speechSettingsView.update({ dictation: next })
  })
  pendingDictationSave = save.catch(() => {})
  return save
}
