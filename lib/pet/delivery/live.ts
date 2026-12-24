// Deliveries over the real app (ADR-0273 §10). Everything that may deliver
// calls this one function: `ctx.pet.deliver`, the `pet_deliver` tool and the
// `action.pet.deliver` workflow node.

import type { UIMessage } from "ai"
import { commitMessageDelta, stampSessionLastMessage } from "@/lib/db/messages"
import { updatePetState } from "@/lib/db/pet"
import { bumpUnread } from "@/lib/db/session-state"
import { petSettingsView } from "@/lib/pet/settings"
import { readTopic } from "@/lib/runtime/topics"
import { useChatStore } from "@/stores/chat/chat-store"
import { DEFAULT_PET_PUSH, type PetDeliverySource } from "@cognia/plugin-contract/types/pet/index"

import {
  deliverToPet,
  withSourceRestored,
  withSourceStopped,
  type PetDeliveryDeps,
  type PetDeliveryRequest,
  type PetDeliveryResult,
} from "./deliver"

function isBusy(conversationId: string): boolean {
  const status = useChatStore.getState().sessions[conversationId]?.status
  return status === "streaming" || status === "awaiting_approval"
}

/** The person has the conversation in front of them in this window. */
function isWatched(conversationId: string): boolean {
  return (
    useChatStore.getState().activeSessionId === conversationId &&
    typeof document !== "undefined" &&
    document.visibilityState === "visible" &&
    document.hasFocus()
  )
}

export const petDeliveryDeps: PetDeliveryDeps = {
  now: () => Date.now(),
  timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  // The pet publishes its conversation only in the main window, and only while
  // it is on.
  conversationId: () => readTopic("pet.conversation")?.conversationId ?? null,
  quietHours: () => (petSettingsView.get()?.petSettings?.push ?? DEFAULT_PET_PUSH).quietHours,
  updateState: updatePetState,
  isBusy,
  whenIdle(conversationId) {
    if (!isBusy(conversationId)) return Promise.resolve()
    return new Promise((resolve) => {
      const stop = useChatStore.subscribe(() => {
        if (isBusy(conversationId)) return
        stop()
        resolve()
      })
    })
  },
  async write(conversationId, message, preview) {
    // An open conversation saves the list it holds: the row has to be in it
    // before the next turn does.
    const open = () => useChatStore.getState().sessions[conversationId]
    if (open()) useChatStore.getState().appendSessionMessage(conversationId, message)
    try {
      await commitMessageDelta(conversationId, { upserts: [message] })
    } catch (error) {
      // Not left after all: it must not stay on screen as if it were, nor ride
      // along in what the next turn saves.
      const slice = open()
      if (slice) {
        useChatStore.getState().replaceSessionMessages(
          conversationId,
          slice.messages.filter((row) => row.id !== message.id)
        )
      }
      throw error
    }
    // The message is there. A preview or badge that lags behind loses nothing.
    try {
      const createdAt = (message.metadata as { createdAt: number }).createdAt
      const parts = [{ type: "text", text: preview }] as UIMessage["parts"]
      await stampSessionLastMessage(conversationId, { parts, createdAt })
      if (!isWatched(conversationId)) await bumpUnread(conversationId)
    } catch (error) {
      console.warn("a pet delivery was left without its preview", error)
    }
  },
}

export function deliver(request: PetDeliveryRequest): Promise<PetDeliveryResult> {
  return deliverToPet(request, petDeliveryDeps)
}

export async function stopDeliverySource(source: PetDeliverySource): Promise<void> {
  await updatePetState((state) => withSourceStopped(state, source))
}

export async function restoreDeliverySource(key: string): Promise<void> {
  await updatePetState((state) => withSourceRestored(state, key))
}
