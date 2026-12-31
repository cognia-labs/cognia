"use client"

import { useEffect, useMemo } from "react"

import { ensureSpeechProviderKeys, useSpeechProviderKeys } from "@/lib/speech/provider-keys"
import { useSpeechSettingsView } from "@/lib/speech/settings"
import { hasLiveVoiceCredential } from "@/lib/voice/live/availability"
import {
  explainLiveVoiceUnavailability,
  selectLiveVoiceCandidates,
  type LiveVoiceCandidate,
  type LiveVoiceUnavailableReason,
} from "@/lib/voice/live/session"
import type { LiveVoiceTransparencyInfo } from "@/lib/voice/live/usage"

export interface LiveVoiceCandidates {
  enabled: boolean
  /** The providers a call may be made with now, best first. */
  candidates: LiveVoiceCandidate[]
  /** What is missing while there is none. */
  unavailable: LiveVoiceUnavailableReason | null
  /** What the first of them is and can do, told before the call. */
  planned: LiveVoiceTransparencyInfo | null
}

/** Who a live voice call can be made with, from the settings and keys of this window. */
export function useLiveVoiceCandidates(): LiveVoiceCandidates {
  const settings = useSpeechSettingsView((view) => view?.liveVoice)
  const keys = useSpeechProviderKeys((current) => current)
  useEffect(() => {
    void ensureSpeechProviderKeys()
  }, [])
  return useMemo(() => {
    const deps = { hasCredential: hasLiveVoiceCredential(keys ?? {}) }
    const candidates = selectLiveVoiceCandidates(settings, deps)
    const enabled = Boolean(settings?.enabled)
    const [first] = candidates
    return {
      enabled,
      candidates,
      unavailable: enabled && !first ? explainLiveVoiceUnavailability(settings, deps) : null,
      planned: first
        ? {
            provider: first.deployment.provider,
            modelOrResource: first.modelOrResource,
            region: first.deployment.region,
            transport: first.capabilities.transport,
            supportsTools: first.capabilities.supportsTools,
            supportsContextSeed: first.capabilities.supportsContextSeed !== false,
            supportsTextInput: first.capabilities.supportsTextInput !== false,
            supportsPushToTalk: first.capabilities.supportsPushToTalk !== false,
            supportsNonInterruptingVad: first.capabilities.supportsNonInterruptingVad === true,
            preCall: true,
            toolCount: 0,
          }
        : null,
    }
  }, [keys, settings])
}
