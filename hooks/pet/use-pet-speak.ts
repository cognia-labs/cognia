// The pet's LLM speak wiring — the counterpart of `usePetBubbles` for the
// `talked` interaction. Mounted ONLY in the main window (alongside the
// controller); overlay talk arrives here via the cross-window bridge replay.
//
// Ownership: this hook owns EVERY `talked` bubble. When LLM speak is enabled
// (PetSettings.llmSpeak, opt-in) and the user typed text, it runs the
// PII-gated `speakAsPet` side channel through `buildUtilityLlmClient`
// (rate-limited, in-flight-guarded); on any degradation — disabled, no text,
// rate-limited, no client, PII trip, model error — it falls back to a template
// acknowledgement so talk never feels dead. `usePetBubbles` stays silent for
// `talked` (the kind is absent from its VARIANTS table), so no double bubble.
//
// Prompt layers: live nurture state, rolling history (when pet memory is on),
// read-only recall from lib/memory, the inline [tag] emotion protocol, and the
// user's UI language. Replies are tag-parsed — the emotion plays as a one-shot
// and the clean text persists to `petConversation` (talk path ONLY; proactive
// speech is skip-memory by design).

"use client"

import { useEffect, useRef } from "react"
import { useLocale, useTranslations } from "next-intl"

import { getPetEventBus } from "@/lib/pet/events/pet-event-bus"
import { pickTalkedBubbleKey } from "@/lib/pet/bubbles/templates"
import { speakAsPet } from "@/lib/pet/bubbles/speak"
import { getSpeakLimiter } from "@/lib/pet/bubbles/speak-limiter"
import { EMOTION_TO_ONESHOT, parseEmotion } from "@/lib/pet/llm/emotion-tags"
import {
  formatHistoryLines,
  loadHistoryForPrompt,
  recordTurn,
  type PetHistoryDeps,
} from "@/lib/pet/llm/history"
import { recallAboutUser } from "@/lib/pet/llm/recall"
import { hasNoLeakingPii } from "@cognia/redact"
import { appendPetTurn, listRecentPetTurns } from "@/lib/db/pet-conversation"
import {
  capturePetScope,
  isPetConversationScopeCurrent,
  isPetScopeCurrent,
  onActiveDatabaseChange,
  onPetReset,
} from "@/lib/pet/runtime/pet-scope"
import { resolveMemoryConfig } from "@cognia/plugin-contract/types/memory/memory"
import { buildUtilityLlmClient } from "@/lib/ai/generation/utility-client"
import { loadPort } from "@/lib/modules/ports"
import { resolveCharacterById } from "@/lib/db/characters"
import type { CharacterVoiceSource } from "@/lib/plugin/character-pack/character-voice"
import { usePetStore, type PetBubble } from "@/stores/pet/pet-store"
import { usePetSettingsView } from "@/lib/pet/settings"
import type { PetProfile } from "@cognia/plugin-contract/types/pet/index"
import type { PetView } from "@/lib/pet/runtime/pet-view"
import type { ApplyMemoryContextDeps } from "@/lib/memory/runtime/apply-memory-context"

/** Template acknowledgements clear like normal bubbles; LLM replies linger. */
const TEMPLATE_BUBBLE_MS = 4000
const LLM_BUBBLE_MS = 7000

const HISTORY_DEPS: PetHistoryDeps = {
  append: appendPetTurn,
  listRecent: listRecentPetTurns,
}

/**
 * Speak a pet reply aloud in the bound character's voice. The character's
 * voiceProfile is loaded (and cached per id) from the same characters table the
 * persona uses. A no-op when TTS is disabled; fire-and-forget so a synthesis
 * failure never touches the bubble.
 */
async function speakPetReply(
  text: string,
  characterId: string | null,
  voiceCache: Map<string, CharacterVoiceSource | null>,
  isStillLive: () => boolean,
  canCacheVoice: () => boolean
): Promise<void> {
  if (!isStillLive()) return
  let voice = characterId ? voiceCache.get(characterId) : null
  if (characterId && voice === undefined) {
    voice =
      ((await resolveCharacterById(characterId).catch(
        () => null
      )) as CharacterVoiceSource | null) ?? null
    if (canCacheVoice()) voiceCache.set(characterId, voice)
    if (!isStillLive()) return
  }
  // Through the `speech` port (ADR-0250 §14): where no module provides it,
  // the pet stays silent. Re-check lifecycle/scope after the async port lookup
  // so unmounting or muting while awaiting never dispatches stale speech.
  const speech = await loadPort("speech")
  if (!isStillLive()) return
  await speech?.readAloud.speakPet(text, voice ?? undefined)
}

export interface UsePetSpeakArgs {
  profile: PetProfile | undefined
  view: PetView | undefined
  /** Same gate as `usePetBubbles` — pet enabled and bubbles not muted. */
  enabled: boolean
  /**
   * Whether a reply may be read aloud (default true). Off while the pet is
   * focusing (ADR-0058): the reply to what the person said still shows,
   * silently. Read at the moment of speaking, so a reply already in flight
   * when focus starts stays silent too.
   */
  voiced?: boolean
  /** The active session's bound character id — colours the pet's voice with the
   *  character (and its twin) persona. `null`/`undefined` → no persona layer. */
  activeCharacterId?: string | null
}

export function usePetSpeak({
  profile,
  view,
  enabled,
  voiced = true,
  activeCharacterId,
}: UsePetSpeakArgs): void {
  const t = useTranslations("pet")
  const locale = useLocale()
  const setBubble = usePetStore((s) => s.setBubble)
  const enqueueOneShot = usePetStore((s) => s.enqueueOneShot)
  const appSettings = usePetSettingsView((s) => s)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ownedBubble = useRef<{ version: number; bubble: PetBubble } | null>(null)
  const inFlight = useRef(false)
  /** Lazily-built memory retriever deps, keyed by resolved memory config. */
  const memoryDeps = useRef<{ key: string; deps: ApplyMemoryContextDeps } | null>(null)
  /** Resolved persona prose per character id — avoids re-hitting Dexie every talk.
   *  Stores the RAW composed string (or null); the PII gate is re-applied at use
   *  time, so a cache hit never skips the privacy check. */
  const personaCache = useRef<Map<string, string | null>>(new Map())
  /** Resolved character voiceProfile per id — avoids re-hitting Dexie every talk. */
  const voiceCache = useRef<Map<string, CharacterVoiceSource | null>>(new Map())

  // Drop account/pet-scoped caches whenever the active database changes or the pet resets.
  useEffect(() => {
    const clearCaches = () => {
      personaCache.current.clear()
      voiceCache.current.clear()
      memoryDeps.current = null
    }
    const offDb = onActiveDatabaseChange(clearCaches)
    const offReset = onPetReset(clearCaches)
    return () => {
      offDb()
      offReset()
    }
  }, [])

  // The bus subscription is long-lived; read the freshest props through a ref
  // so a profile/settings change doesn't churn the subscription.
  const latest = useRef({ profile, view, appSettings, locale, activeCharacterId, voiced })
  useEffect(() => {
    latest.current = { profile, view, appSettings, locale, activeCharacterId, voiced }
  })

  useEffect(() => {
    if (!enabled) return
    let disposed = false
    const off = getPetEventBus().subscribe((event) => {
      if (event.source !== "user" || event.kind !== "talked") return
      const current = latest.current

      const show = (text: string, origin: PetBubble["origin"], visibleMs: number) => {
        if (disposed) return
        const bubble: PetBubble = { text, origin }
        setBubble(bubble)
        const version = usePetStore.getState().bubbleVersion
        ownedBubble.current = { version, bubble }
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(() => {
          timer.current = null
          if (ownedBubble.current?.version === version) ownedBubble.current = null
          usePetStore.getState().clearBubbleIfOwner(version, bubble)
        }, visibleMs)
      }
      const fallback = () => show(t(pickTalkedBubbleKey(event.at)), "template", TEMPLATE_BUBBLE_MS)

      const userText = typeof event.meta?.userText === "string" ? event.meta.userText.trim() : ""
      const llmSpeak = current.appSettings?.petSettings?.llmSpeak

      // Degradations that never reach the model: opt-out, bare talk (no text),
      // missing/unhatched pet state, an in-flight call, PII trip, missing client,
      // or the limiter saying no. Gate PII + client BEFORE spending the limiter.
      const soul = current.profile?.soul
      if (!userText || !llmSpeak?.enabled || !soul || !current.view) {
        fallback()
        return
      }
      if (inFlight.current) {
        fallback()
        return
      }

      // Privacy gate: the user-typed text feeds BOTH the recall embedding (sent
      // to the configured embedder, possibly cloud) and the model prompt. The
      // embed runs before `speakAsPet`'s own prompt-level gate, so leaking text
      // would reach the embedder uncaught — gate here, mirroring the proactive
      // path's topicSeed check, and degrade to a template when PII would leak.
      if (!hasNoLeakingPii(userText)) {
        fallback()
        return
      }

      const client = buildUtilityLlmClient({
        session: null,
        appSettings: current.appSettings,
        override: llmSpeak,
        featureId: "pet-speak",
      })
      if (!client) {
        fallback()
        return
      }
      if (!getSpeakLimiter().tryAcquire(Date.now())) {
        fallback()
        return
      }

      const originScope = capturePetScope()
      const isStillLive = () => !disposed && isPetConversationScopeCurrent(originScope)
      const memoryOn = current.appSettings?.petSettings?.petMemory?.enabled !== false
      const view = current.view
      const profileRow = current.profile

      inFlight.current = true
      void (async () => {
        // Assemble the optional prompt layers; each degrades independently.
        const historyText = memoryOn
          ? formatHistoryLines(await loadHistoryForPrompt(HISTORY_DEPS))
          : ""
        if (!isStillLive()) return null
        const memoryConfig = resolveMemoryConfig(current.appSettings?.memory)
        const memoryKey = JSON.stringify(memoryConfig)
        if (!memoryDeps.current || memoryDeps.current.key !== memoryKey) {
          // Dynamic import keeps the twin/vector stack out of the widget's
          // module graph (same pattern as lib/claude/build-options.ts).
          const built =
            (await import("@/lib/memory/runtime/build-deps")
              .then((m) => m.tryBuildMemoryDeps(memoryConfig))
              .catch(() => null)) ?? null
          if (built) memoryDeps.current = { key: memoryKey, deps: built }
        }
        if (!isStillLive()) return null
        const recallText = await recallAboutUser(memoryDeps.current?.deps ?? undefined, {
          queryText: userText,
          recencyHalfLifeDays: memoryConfig.decayHalfLifeDays,
        })
        if (!isStillLive()) return null

        // Persona layer: colour the voice with the bound character (+ its twin).
        // Resolved lazily and cached per character id; dynamic import keeps the
        // character/twin loaders out of the widget's module graph (same pattern
        // as the memory deps above). PII-gate the composed string before use —
        // it's additive, so a trip omits the persona rather than the whole turn.
        const charId = current.activeCharacterId ?? null
        let persona: string | undefined
        if (charId) {
          let resolved = personaCache.current.get(charId)
          if (resolved === undefined) {
            resolved =
              (await import("@/lib/pet/llm/character-persona")
                .then((m) => m.resolveCharacterPersona(charId))
                .catch(() => null)) ?? null
            personaCache.current.set(charId, resolved)
          }
          if (!isStillLive()) return null
          if (resolved && hasNoLeakingPii(resolved)) persona = resolved
        }

        return speakAsPet(client, {
          soul,
          bones: view.effectiveBones,
          userText,
          persona,
          state: {
            mood: view.mood,
            energy: Math.round(view.needs.energy),
            bond: Math.round(view.needs.bond),
            level: profileRow?.level ?? 1,
          },
          historyText: historyText || undefined,
          recallText: recallText || undefined,
          emotionInstruction: true,
          locale: current.locale,
        })
      })()
        .then(async (raw) => {
          // Hook unmounted, speech disabled/muted, history cleared, pet reset,
          // or account switched/locked while in flight: suppress bubble, TTS,
          // one-shot, and history write completely.
          if (!isStillLive()) return
          const parsed = raw ? parseEmotion(raw) : null
          if (!parsed || !parsed.cleanText) {
            fallback()
            return
          }
          show(parsed.cleanText, "llm", LLM_BUBBLE_MS)
          if (parsed.emotion) enqueueOneShot(EMOTION_TO_ONESHOT[parsed.emotion])
          // Give the reply a voice (no-op if TTS is off) in the bound
          // character's voice. Fire-and-forget — never break the bubble.
          void speakPetReply(
            parsed.cleanText,
            current.activeCharacterId ?? null,
            voiceCache.current,
            () => isStillLive() && latest.current.voiced,
            () => isPetScopeCurrent(originScope)
          ).catch(() => {})
          if (memoryOn && isStillLive()) {
            await recordTurn(HISTORY_DEPS, {
              userText,
              reply: parsed.cleanText,
              at: event.at,
            })
          }
        })
        .catch(() => {
          if (isStillLive()) fallback()
        })
        .finally(() => {
          inFlight.current = false
        })
    })
    return () => {
      disposed = true
      off()
      if (timer.current) {
        clearTimeout(timer.current)
        timer.current = null
      }
      const owned = ownedBubble.current
      ownedBubble.current = null
      if (owned) {
        usePetStore.getState().clearBubbleIfOwner(owned.version, owned.bubble)
      }
    }
  }, [enabled, t, setBubble, enqueueOneShot])
}
