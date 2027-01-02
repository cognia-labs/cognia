import type { Experimental_RealtimeModelV4ClientEvent as RealtimeClientEvent } from "@ai-sdk/provider"

import { createLiveAdapter } from "./adapter-registry"
import { liveContextEvent, liveStartEvent } from "./openai-live-adapter"

const PCM = { type: "audio/pcm", rate: 24_000 } as const

/** The adapter a call gets, on the real SDK. */
const live = () => createLiveAdapter({ provider: "openai", modelId: "gpt-live-1.2" })
const wire = async (event: RealtimeClientEvent) => (await live()).serializeClientEvent(event)

describe("the start of a GPT-Live session", () => {
  it("leaves out what GPT-Live has no setting for, and says that the app takes what is handed over", async () => {
    const event = liveStartEvent(
      {
        instructions: "Be brief.",
        voice: "marin",
        outputModalities: ["audio"],
        inputAudioFormat: PCM,
        outputAudioFormat: PCM,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        turnDetection: { type: "semantic-vad" },
      },
      []
    )

    expect(await wire(event)).toEqual({
      type: "session.start",
      session: {
        model: "gpt-live-1.2",
        instructions: "Be brief.",
        audio: { format: PCM, output: { voice: "marin" } },
        delegation: { type: "client" },
      },
    })
  })

  it("brings the history, because nothing can be added to it later", async () => {
    const event = liveStartEvent({ inputAudioFormat: PCM, outputAudioFormat: PCM }, ["one", "two"])

    expect(await wire(event)).toMatchObject({
      session: {
        input: [
          { type: "message", role: "user", content: [{ type: "input_text", text: "one" }] },
          { type: "message", role: "user", content: [{ type: "input_text", text: "two" }] },
        ],
      },
    })
  })
})

describe("what a call sends", () => {
  it("says a text the way it is meant, for the hand-over it answers", async () => {
    expect(await wire(liveContextEvent("commentary", "Task 1 has started.", "item_1"))).toEqual({
      type: "session.commentary.append",
      content: "Task 1 has started.",
      delegation_id: "item_1",
    })
    expect(await wire(liveContextEvent("instructions", "Say hello."))).toEqual({
      type: "session.instructions.append",
      content: "Say hello.",
      delegation_id: null,
    })
  })

  it("tells the voice to stop, since there is no command for it", async () => {
    expect(await wire({ type: "response-cancel" })).toMatchObject({
      type: "session.instructions.append",
      content: expect.stringMatching(/^Stop speaking now/),
    })
  })

  it("passes sound and the end on", async () => {
    expect(await wire({ type: "input-audio-append", audio: "AAAA" })).toEqual({
      type: "session.input_audio.append",
      audio: "AAAA",
    })
    expect(await wire({ type: "session-close" })).toEqual({ type: "session.close" })
  })

  it.each<RealtimeClientEvent>([
    { type: "session-update", config: {} },
    { type: "response-create" },
    { type: "input-audio-commit" },
    { type: "input-audio-clear" },
    { type: "conversation-item-truncate", itemId: "i", contentIndex: 0, audioEndMs: 1 },
  ])("sends nothing for the turn command $type", async (event) => {
    expect(await wire(event)).toBeNull()
  })
})

it("reads what the provider sends", async () => {
  expect(
    (await live()).parseServerEvent({ type: "session.output_audio.delta", delta: "AA" })
  ).toEqual([expect.objectContaining({ type: "audio-chunk", delta: "AA" })])
})
