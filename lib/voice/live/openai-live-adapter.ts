/**
 * What the call sends, in the words GPT-Live has for it.
 *
 * GPT-Live has no turns: nothing begins or ends one, and a reply is not asked
 * for. Those commands come to nothing here. Its settings and the history go in
 * with the start and cannot be changed afterwards.
 */

import type {
  Experimental_RealtimeModelV4 as RealtimeModel,
  Experimental_RealtimeModelV4ClientEvent as RealtimeClientEvent,
  Experimental_RealtimeModelV4SessionConfig as RealtimeSessionConfig,
} from "@ai-sdk/provider"

/** There is no command to end the voice, so it is told to. */
const STOP_SPEAKING =
  "Stop speaking now, without acknowledging it. Go on when the user or the app has something new."

/** How GPT-Live takes a text: said as told, said in its own words, or kept in mind. */
export type OpenAILiveChannel = "instructions" | "commentary" | "thinking"

export function liveContextEvent(
  channel: OpenAILiveChannel,
  content: string,
  /** The hand-over it answers. */
  delegationId: string | null = null
): RealtimeClientEvent {
  return {
    type: "context-append",
    content,
    delegationId,
    providerOptions: { openai: { channel } },
  }
}

export function liveStartEvent(
  config: RealtimeSessionConfig,
  history: readonly string[]
): RealtimeClientEvent {
  const { instructions, voice, inputAudioFormat, outputAudioFormat } = config
  return {
    type: "session-start",
    // The SDK refuses a setting GPT-Live does not have.
    config: {
      ...(instructions ? { instructions } : {}),
      ...(voice ? { voice } : {}),
      inputAudioFormat,
      outputAudioFormat,
      providerOptions: {
        openai: {
          delegation: { type: "client" },
          ...(history.length > 0
            ? {
                input: history.map((text) => ({
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text }],
                })),
              }
            : {}),
        },
      },
    },
  }
}

export function createOpenAILiveAdapter(model: RealtimeModel): RealtimeModel {
  return {
    specificationVersion: model.specificationVersion,
    provider: model.provider,
    modelId: model.modelId,
    buildSessionConfig: (config) => model.buildSessionConfig(config),
    parseServerEvent: (raw) => model.parseServerEvent(raw),
    serializeClientEvent(event) {
      switch (event.type) {
        case "session-start":
        case "session-close":
        case "context-append":
        case "input-audio-append":
          return model.serializeClientEvent(event)
        case "response-cancel":
          return model.serializeClientEvent(liveContextEvent("instructions", STOP_SPEAKING))
        default:
          return null
      }
    },
  }
}
