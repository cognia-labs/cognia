// Ephemeral speech bubbles. Subscribes to the pet event bus and, for kinds that
// have a template, shows a localized bubble for a few seconds. Separate from the
// controller because it needs the React i18n context and only affects transient
// UI. Honors the muted preference via `enabled`; while the pet is focusing
// (ADR-0058 D18) `essentialOnly` keeps only what a run is waiting on.

"use client"

import { useEffect, useRef } from "react"
import { useTranslations } from "next-intl"
import { getAttentionSnapshot } from "@/lib/attention/attention-store"
import { decodePetBubbleAction, type PetBubbleAction } from "@/lib/pet/bubbles/action"
import { getPetEventBus } from "@/lib/pet/events/pet-event-bus"
import { pickBubbleKey, pickCustomBubble } from "@/lib/pet/bubbles/templates"
import { isClaimed } from "@/lib/pet/llm/proactive/claim-registry"
import { usePetStore, type PetBubble } from "@/stores/pet/pet-store"
import { usePetSettingsView } from "@/lib/pet/settings"

const BUBBLE_VISIBLE_MS = 4000

/**
 * The one kind of bubble focus lets through: a run waiting on the person (an
 * approval or an input), which would otherwise block work.
 */
export function isEssentialPetBubbleEvent(event: { source: string; kind: string }): boolean {
  return event.source === "attention" && event.kind === "waiting"
}

export function usePetBubbles(enabled: boolean, snark = 0, essentialOnly = false): void {
  const t = useTranslations("pet")
  const setBubble = usePetStore((s) => s.setBubble)
  const customBubbles = usePetSettingsView((s) => s?.petSettings?.customBubbles)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const ownedBubble = useRef<{ version: number; bubble: PetBubble } | null>(null)
  // Read through a ref so a slowly-growing snark stat never re-binds the bus
  // subscription.
  const snarkRef = useRef(snark)
  useEffect(() => {
    snarkRef.current = snark
  }, [snark])
  // Also a ref: a focus session starting or ending must not drop the bubble
  // already on screen by re-binding the subscription.
  const essentialOnlyRef = useRef(essentialOnly)
  useEffect(() => {
    essentialOnlyRef.current = essentialOnly
  }, [essentialOnly])

  useEffect(() => {
    if (!enabled) return
    const off = getPetEventBus().subscribe((event) => {
      // While proactive speak is enabled it claims its milestone kinds — the
      // LLM hook owns those bubbles (with template fallback on failure).
      if (isClaimed(event.kind)) return
      if (essentialOnlyRef.current && !isEssentialPetBubbleEvent(event)) return
      const key = pickBubbleKey(event.kind, event.at, { snark: snarkRef.current })
      if (!key) return
      // A user catchphrase sprinkles in over the template ~1/3 of the time.
      const custom = pickCustomBubble(customBubbles, event.at)
      // Numeric meta rides into the template ({days} in streakDay pools);
      // next-intl ignores values a template doesn't reference.
      const days = typeof event.meta?.days === "number" ? event.meta.days : 0
      let action: PetBubbleAction | undefined
      if (event.source === "attention" && event.kind === "waiting") {
        const metaTarget =
          event.meta?.attentionTarget && typeof event.meta.attentionTarget === "object"
            ? decodePetBubbleAction({
                kind: "open-attention",
                ...(event.meta.attentionTarget as Record<string, unknown>),
              })
            : null
        if (metaTarget) {
          action = metaTarget
        } else {
          const primary = getAttentionSnapshot().find((item) => !item.stale)
          if (primary) {
            const sessionId = primary.sessionId ?? primary.fleetSession?.sessionId
            const fleetAgent = primary.fleetSession?.agent
            action = {
              kind: "open-attention",
              source: primary.source,
              attentionId: primary.id,
              ...(sessionId ? { sessionId } : {}),
              ...(primary.teamId ? { teamId: primary.teamId } : {}),
              ...(primary.runId ? { runId: primary.runId } : {}),
              ...(fleetAgent ? { fleetAgent } : {}),
            }
          }
        }
      }
      const bubble: PetBubble = {
        text: custom ?? t(key, { days }),
        origin: "template",
        ...(action ? { action } : {}),
      }
      setBubble(bubble)
      const version = usePetStore.getState().bubbleVersion
      ownedBubble.current = { version, bubble }
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(() => {
        timer.current = null
        if (ownedBubble.current?.version === version) ownedBubble.current = null
        usePetStore.getState().clearBubbleIfOwner(version, bubble)
      }, BUBBLE_VISIBLE_MS)
    })
    return () => {
      off()
      if (timer.current) {
        clearTimeout(timer.current)
        timer.current = null
      }
      // Muting / disabling cancels the timer above; also clear our owned bubble
      // without disturbing a newer owner's bubble (F48).
      const owned = ownedBubble.current
      ownedBubble.current = null
      if (owned) {
        usePetStore.getState().clearBubbleIfOwner(owned.version, owned.bubble)
      }
    }
  }, [enabled, t, setBubble, customBubbles])
}
