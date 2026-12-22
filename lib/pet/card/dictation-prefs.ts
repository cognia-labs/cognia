// The person's speech settings as the pet card's dictation reads them: the
// engine the main window starts, and the little the card must know to draw its
// microphone button.

import type { AppSettings } from "@cognia/agent-config-types"
import { resolveSttLanguage } from "@cognia/tts/speech"

import type { PetCardDictationEngine } from "./dictation-host"
import type { PetCardDictationPrefs } from "./protocol"

type SpeechSettings = Readonly<
  Pick<AppSettings, "dictation" | "sttLanguage" | "language" | "selectedMicId">
> | null

const languageOf = (settings: SpeechSettings) =>
  resolveSttLanguage(settings?.sttLanguage, settings?.language)

export function petCardDictationPrefs(settings: SpeechSettings): PetCardDictationPrefs {
  const prefs = settings?.dictation
  const source = prefs?.source ?? "browser"
  return {
    source,
    language: languageOf(settings),
    ready:
      source !== "provider" ||
      Boolean(prefs?.providerId && prefs.modelId && prefs.allowUpload === true),
    autoFormat: prefs?.autoFormat === true,
  }
}

export function petCardDictationEngine(settings: SpeechSettings): PetCardDictationEngine {
  const prefs = settings?.dictation
  return {
    // Browser recognition never leaves the card; asked for anyway, the engine
    // refuses an unconfigured provider with its own code.
    source: prefs?.source === "local" ? "local" : "provider",
    language: languageOf(settings),
    ...(settings?.selectedMicId ? { deviceId: settings.selectedMicId } : {}),
    ...(prefs?.providerId ? { providerId: prefs.providerId } : {}),
    ...(prefs?.modelId ? { modelId: prefs.modelId } : {}),
  }
}
