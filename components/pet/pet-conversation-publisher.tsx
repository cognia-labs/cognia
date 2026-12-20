"use client"

// Publishes the `pet.conversation` topic (`types/pet/topics.ts`, ADR-0250 §14,
// ADR-0273 §2): which conversation is the pet's. The conversation lists pin it
// first with the pet's badge and offer only *Clear conversation* for it, and
// the list write gate refuses to delete, archive, unpin or move it. They read
// the topic instead of importing the pet.
//
// Mounted by `ModuleEffectsHost` in every window, it publishes only in the
// main desktop window, the one that holds the account database and the pet.
// The id is published while the pet is on and its Character is there; with
// the pet off its conversation is an ordinary one (null). Elsewhere the topic
// stays unset.
//
// It also notices the pet's Character being deleted (in Agents, or by a sync)
// and releases the pet, so its conversation becomes ordinary and the next open
// asks for a new pet (plan §5). A plugin pack's Character is never taken for
// deleted: it resolves only once its plugin has loaded.

import { useEffect, useMemo } from "react"
import { useLiveQuery } from "dexie-react-hooks"
import { DEFAULT_PET_SETTINGS } from "@cognia/plugin-contract/types/pet/index"
import { isOverlayCharacterId } from "@cognia/plugin-contract/types/plugin/plugin-character-pack"
import { usePlatform } from "@/hooks/use-platform"
import { resolveCharacterById } from "@/lib/db/characters"
import { getPetState } from "@/lib/db/pet"
import { isPetAvailable } from "@/lib/pet/access/availability"
import { releasePetCharacter } from "@/lib/pet/conversation"
import { usePetSettingsView } from "@/lib/pet/settings"
import { getWindowRole } from "@/lib/platform/window-role"
import { clearTopic, publishTopic } from "@/lib/runtime/topics"

export function PetConversationPublisher(): null {
  const settings = usePetSettingsView((s) => s)
  const role = useMemo(() => getWindowRole(), [])
  const platform = usePlatform()
  // The window the pet lives in, whether or not it is switched on.
  const ownsPet = isPetAvailable({ enabled: true, role, platform })
  const state = useLiveQuery(async () => (ownsPet ? await getPetState() : null), [ownsPet])
  const characterId = state?.characterId ?? null
  const characterGone = useLiveQuery(
    async () => {
      if (!ownsPet || !characterId || isOverlayCharacterId(characterId)) return false
      return !(await resolveCharacterById(characterId))
    },
    [ownsPet, characterId],
    false
  )

  useEffect(() => {
    if (!characterGone || !characterId) return
    void releasePetCharacter(characterId).catch((error) =>
      console.warn("the deleted pet could not be released", error)
    )
  }, [characterGone, characterId])

  const enabled = (settings?.petSettings ?? DEFAULT_PET_SETTINGS).enabled
  const conversationId =
    enabled && characterId && !characterGone ? (state?.conversationId ?? null) : null
  const ready = ownsPet && settings !== null && settings !== undefined && state !== undefined

  useEffect(() => {
    if (ready) publishTopic("pet.conversation", { conversationId })
  }, [ready, conversationId])

  useEffect(() => () => clearTopic("pet.conversation"), [])

  return null
}

export default PetConversationPublisher
