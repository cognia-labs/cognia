// A voice call held in the pet card, on the card's side (ADR-0273 §11): the
// speech module's link to the main window, over the pet card bridge.

import { isLiveVoiceCallFailure, LiveVoiceCallError } from "@/lib/runtime/live-voice-call"
import type {
  LiveVoiceCallTaskCount,
  LiveVoiceCallTranscript,
  LiveVoiceCallUpdate,
} from "@/lib/voice/live/call"
import type { LiveVoiceCallLink } from "@/lib/voice/live/call-client"

import { PetCardBridgeError, type CardBridge } from "./bridge"

const MINUTE = 60_000
/** Reading the conversation and the tool list, before anything is dialled. */
const PREPARE_TIMEOUT_MS = 30_000
/** A provider's token endpoint, which the host bounds itself. */
const SESSION_TIMEOUT_MS = MINUTE
/** The person has ten minutes to answer (`DEFAULT_APPROVAL_TTL_MS`). */
const DECIDE_TIMEOUT_MS = 11 * MINUTE
const TOOL_TIMEOUT_MS = 15 * MINUTE
/** The model that is asked has 15 seconds. */
const HAND_OVER_TIMEOUT_MS = 20_000
const SAVE_TIMEOUT_MS = 30_000

export interface PetCardCallLinkDeps {
  request: CardBridge["request"]
  subscribe(listener: (callId: string, update: LiveVoiceCallUpdate) => void): () => void
  conversationId: string
  callId: string
}

export interface PetCardCallLink extends LiveVoiceCallLink {
  save(transcript: LiveVoiceCallTranscript): Promise<void>
  /** Hang up in the main window, which saves the call. Repeat it to retry. */
  end(transcript: LiveVoiceCallTranscript): Promise<void>
  /** The main window ended the call by itself. */
  onEnded(listener: (error: LiveVoiceCallError) => void): () => void
  onTasks(listener: (tasks: LiveVoiceCallTaskCount) => void): () => void
  /** Desktop tasks are possible, in this window once one was chosen. */
  onDesktop(listener: (window: string | null) => void): () => void
}

function callFailure(error: unknown): unknown {
  if (!(error instanceof PetCardBridgeError)) return error
  if (error.code === "call" && isLiveVoiceCallFailure(error.detail)) {
    return new LiveVoiceCallError(error.detail)
  }
  if (error.code === "conversation-changed" || error.code === "no-pet") {
    return new LiveVoiceCallError("conversation-changed")
  }
  return new LiveVoiceCallError(error.code === "timeout" ? "connection-timeout" : "provider-error")
}

export function createPetCardCallLink(deps: PetCardCallLinkDeps): PetCardCallLink {
  const { conversationId, callId } = deps
  const ask: CardBridge["request"] = async (kind, body, options) => {
    try {
      return await deps.request(kind, body, options)
    } catch (error) {
      throw callFailure(error)
    }
  }
  const onUpdate = (listener: (update: LiveVoiceCallUpdate) => void) =>
    deps.subscribe((id, update) => {
      if (id === callId) listener(update)
    })
  return {
    prepare: () =>
      ask("callPrepare", { conversationId, callId }, { timeoutMs: PREPARE_TIMEOUT_MS }),
    openSession: (session) =>
      ask("callSession", { callId, session }, { timeoutMs: SESSION_TIMEOUT_MS }),
    decideTool: (tool) => ask("callDecide", { callId, tool }, { timeoutMs: DECIDE_TIMEOUT_MS }),
    async runTool(toolCallId) {
      try {
        return await ask("callTool", { callId, toolCallId }, { timeoutMs: TOOL_TIMEOUT_MS })
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    },
    cancelTool: (toolCallId) =>
      void ask("callCancelTool", { callId, toolCallId }).catch(() => {
        // The call is over there: its tool calls went with it.
      }),
    decideHandOver: (request) =>
      ask("callHandOver", { callId, request }, { timeoutMs: HAND_OVER_TIMEOUT_MS }),
    report: (report) =>
      void ask("callReport", { callId, report }).catch(() => {
        // The main window is gone, or its call is: nobody there wants to know.
      }),
    async save(transcript) {
      await ask("callSave", { callId, transcript }, { timeoutMs: SAVE_TIMEOUT_MS })
    },
    async end(transcript) {
      await ask("callEnd", { callId, transcript }, { timeoutMs: SAVE_TIMEOUT_MS })
    },
    onPrompt: (listener) =>
      onUpdate((update) => {
        if (update.kind === "prompt") listener(update.toolCallId)
      }),
    onOrder: (listener) =>
      onUpdate((update) => {
        switch (update.kind) {
          case "say":
          case "withdraw":
          case "skip-reply":
          case "silence":
            listener(update)
        }
      }),
    onEnded: (listener) =>
      onUpdate((update) => {
        if (update.kind === "ended") listener(new LiveVoiceCallError(update.code))
      }),
    onTasks: (listener) =>
      onUpdate((update) => {
        if (update.kind === "tasks") listener(update.tasks)
      }),
    onDesktop: (listener) =>
      onUpdate((update) => {
        if (update.kind === "desktop") listener(update.window)
      }),
  }
}
