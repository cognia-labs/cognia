// The pet card's transcript source: the timeline pages and turn details the
// chat's transcript controller reads, asked of the main window over the card
// bridge instead of a paired transport. The main window answers them with the
// same projection it serves paired devices (`readTranscriptTimeline`), so the
// card draws the conversation through the shared `TranscriptTimelineSurface`.
//
// A refused read crosses as `transcript` with the protocol's code, and is
// rethrown here as the coded error the controller recovers from
// (`TRANSCRIPT_STALE` refreshes, `TURN_NOT_FOUND` drops a turn's detail).

import type { TranscriptSource } from "@/lib/chat/transcript/source"
import { transcriptCapabilitiesV1 } from "@/lib/chat/transcript/source"

import { PetCardBridgeError, type CardBridge } from "./bridge"

export interface PetCardTranscriptSourceDeps {
  request: CardBridge["request"]
  /** Revision bumps of a conversation, from the main window's `state` events. */
  subscribeRevision(listener: (conversationId: string, revision: number) => void): () => void
}

function rethrow(error: unknown): never {
  if (error instanceof PetCardBridgeError && error.code === "transcript" && error.detail) {
    throw Object.assign(new Error(error.detail), { code: error.detail })
  }
  throw error
}

export function createPetCardTranscriptSource(deps: PetCardTranscriptSourceDeps): TranscriptSource {
  return {
    capabilities: async () => transcriptCapabilitiesV1(),
    async timeline({ sessionId, cursor, limit }) {
      try {
        return await deps.request("timeline", {
          conversationId: sessionId,
          ...(cursor !== undefined ? { cursor } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
      } catch (error) {
        return rethrow(error)
      }
    },
    async locateMessage({ sessionId, messageId }) {
      try {
        return await deps.request("locateMessage", { conversationId: sessionId, messageId })
      } catch (error) {
        return rethrow(error)
      }
    },
    async turnMessages({ sessionId, ...request }) {
      try {
        return await deps.request("turnMessages", { conversationId: sessionId, request })
      } catch (error) {
        return rethrow(error)
      }
    },
    subscribeRevision(sessionId, listener) {
      let last: number | null = null
      return deps.subscribeRevision((conversationId, revision) => {
        if (conversationId !== sessionId || revision === last) return
        last = revision
        listener(revision)
      })
    },
  }
}
