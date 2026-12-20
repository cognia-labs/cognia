jest.mock("@/lib/audio/transcode", () => ({
  ...jest.requireActual("@/lib/audio/transcode"),
  transcodeAudio: jest.fn(),
}))
import { transcodeAudio } from "@/lib/audio/transcode"
// The `speech` port: `null` where no module provides it.
const mockSpeech = { synthesize: jest.fn() }
let mockSpeechProvided = true
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) => (id === "speech" && mockSpeechProvided ? mockSpeech : null),
}))
import { synthesizeConnectorVoice, connectorVoiceFormats } from "./voice"
import type { PlatformAdapter } from "@cognia/plugin-contract/types/connectors/adapter"
const adapter = {
  meta: { capabilities: ["send.voice"] },
  voiceFormats: () => ["audio/mpeg", "audio/wav"],
} as unknown as PlatformAdapter
const target = { platform: "qq-official", adapterId: "a", scene: "group" }
beforeEach(() => {
  mockSpeechProvided = true
  jest.mocked(mockSpeech.synthesize).mockReset()
  jest
    .mocked(transcodeAudio)
    .mockReset()
    .mockResolvedValue({
      bytes: new Uint8Array([2, 3]),
      mimeType: "audio/wav",
      sampleRate: 24000,
      channels: 1,
      durationSec: 1,
    })
})
it("uses configured TTS and character voice without local playback, retaining real bytes and format", async () => {
  jest.mocked(mockSpeech.synthesize).mockResolvedValue({
    success: true,
    audioData: new Uint8Array([1, 2, 3]).buffer,
    mimeType: "audio/mpeg",
    provider: "openai",
    billedCharacters: 5,
  })
  expect(
    await synthesizeConnectorVoice({
      adapter,
      target,
      text: "Hello",
      character: { voiceProfile: { provider: "openai", voiceId: "nova" } },
    })
  ).toMatchObject({
    type: "voice",
    url: "data:audio/mpeg;base64,AQID",
    mimeType: "audio/mpeg",
    transcript: "Hello",
  })
  expect(mockSpeech.synthesize).toHaveBeenCalledWith(
    expect.objectContaining({
      text: "Hello",
      character: { voiceProfile: { provider: "openai", voiceId: "nova" } },
      approveText: expect.any(Function),
    })
  )
})
it("fails plainly where no module provides the speech port", async () => {
  mockSpeechProvided = false
  await expect(synthesizeConnectorVoice({ adapter, target, text: "Hello" })).rejects.toThrow(
    "Speech synthesis is not available on this host"
  )
  expect(mockSpeech.synthesize).not.toHaveBeenCalled()
})
it("admits SILK-only destinations through generic conversion and still gates PII", async () => {
  expect(connectorVoiceFormats({ ...adapter, voiceFormats: () => ["audio/silk"] }, target)).toEqual(
    ["audio/silk"]
  )
  await expect(
    synthesizeConnectorVoice({ adapter, target, text: "private@example.com" })
  ).rejects.toThrow(/PII/)
  expect(mockSpeech.synthesize).not.toHaveBeenCalled()
})
it("does not mislabel unsupported provider audio as a supported codec", async () => {
  jest.mocked(mockSpeech.synthesize).mockResolvedValue({
    success: true,
    audioData: new ArrayBuffer(3),
    mimeType: "audio/webm",
    provider: "openai",
    billedCharacters: 5,
  })
  await expect(synthesizeConnectorVoice({ adapter, target, text: "Hello" })).rejects.toThrow(
    /format/
  )
})

it.each(["audio/mpeg", "audio/aac", "audio/mp4", "audio/x-m4a"])(
  "converts C2C %s through the shared byte API and retains the spoken transcript",
  async (mimeType) => {
    const signal = new AbortController().signal
    jest.mocked(mockSpeech.synthesize).mockResolvedValue({
      success: true,
      audioData: new Uint8Array([1, 2, 3]).buffer,
      mimeType,
      provider: "openai",
      billedCharacters: 5,
      spokenText: "Dictionary text",
    })
    jest.mocked(transcodeAudio).mockResolvedValue({
      bytes: new Uint8Array([2, 35, 33]),
      mimeType: "audio/silk",
      channels: 1,
      sampleRate: 24000,
      durationSec: 1,
    })
    const result = await synthesizeConnectorVoice({
      adapter: { ...adapter, voiceFormats: () => ["audio/silk"] },
      target: { ...target, scene: "c2c" },
      text: "Hello",
      signal,
    })
    expect(result).toMatchObject({
      mimeType: "audio/silk",
      url: "data:audio/silk;base64,AiMh",
      transcript: "Dictionary text",
      durationSec: 1,
    })
    expect(transcodeAudio).toHaveBeenCalledWith({
      bytes: new Uint8Array([1, 2, 3]),
      source: { mimeType: mimeType === "audio/x-m4a" ? "audio/mp4" : mimeType },
      target: "silk",
      signal,
    })
    expect(mockSpeech.synthesize).toHaveBeenCalledTimes(1)
  }
)
it("validates nominal SILK and never exports corrupt provider bytes", async () => {
  jest.mocked(mockSpeech.synthesize).mockResolvedValue({
    success: true,
    audioData: new Uint8Array([1, 2, 3]).buffer,
    mimeType: "audio/silk",
    provider: "openai",
    billedCharacters: 5,
  })
  jest.mocked(transcodeAudio).mockRejectedValue(new Error("Invalid SILK"))
  await expect(
    synthesizeConnectorVoice({
      adapter: { ...adapter, voiceFormats: () => ["audio/silk"] },
      target,
      text: "Hello",
    })
  ).rejects.toThrow("Invalid SILK")
  expect(transcodeAudio).toHaveBeenCalledWith(expect.objectContaining({ target: "silk" }))
})
it("stops before synthesis when cancelled and rechecks cancellation after synthesis", async () => {
  const controller = new AbortController()
  controller.abort()
  await expect(
    synthesizeConnectorVoice({ adapter, target, text: "Hello", signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(mockSpeech.synthesize).not.toHaveBeenCalled()
  const active = new AbortController()
  jest.mocked(mockSpeech.synthesize).mockImplementation(async () => {
    active.abort()
    return {
      success: true,
      audioData: new ArrayBuffer(2),
      mimeType: "audio/wav",
      provider: "openai",
      billedCharacters: 5,
    }
  })
  await expect(
    synthesizeConnectorVoice({ adapter, target, text: "Hello", signal: active.signal })
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(transcodeAudio).not.toHaveBeenCalled()
})

it("uses shared encoded-format admission for a native M4A destination", async () => {
  const destination = { ...adapter, voiceFormats: () => ["audio/x-m4a"] }
  expect(connectorVoiceFormats(destination, target)).toEqual(["audio/x-m4a"])
  jest.mocked(mockSpeech.synthesize).mockResolvedValue({
    success: true,
    audioData: new Uint8Array([1, 2, 3]).buffer,
    mimeType: "audio/mp4",
    provider: "openai",
    billedCharacters: 5,
  })
  expect(
    await synthesizeConnectorVoice({ adapter: destination, target, text: "Hello" })
  ).toMatchObject({ mimeType: "audio/mp4", url: "data:audio/mp4;base64,AQID" })
  expect(transcodeAudio).toHaveBeenCalledWith(
    expect.objectContaining({ source: { mimeType: "audio/mp4" }, target: "wav" })
  )
})

it("serializes concurrent voice replies before synthesis so the single-slot transcoder never throws busy (BV20)", async () => {
  let activeTranscode = 0
  let releaseFirstTranscode: (() => void) | undefined
  const events: string[] = []

  jest.mocked(mockSpeech.synthesize).mockImplementation(async ({ text }: { text: string }) => {
    events.push(`synth:${text}`)
    return {
      success: true,
      audioData: new Uint8Array([1, 2, 3]).buffer,
      mimeType: "audio/mpeg",
      provider: "openai",
      billedCharacters: text.length,
    }
  })
  jest.mocked(transcodeAudio).mockImplementation(async () => {
    activeTranscode += 1
    if (activeTranscode > 1) {
      const busy = new Error("Audio transcoder is busy") as Error & { code?: string }
      busy.code = "busy"
      throw busy
    }
    events.push("transcode:start")
    if (!releaseFirstTranscode) {
      await new Promise<void>((resolve) => {
        releaseFirstTranscode = resolve
      })
    }
    activeTranscode -= 1
    events.push("transcode:end")
    return {
      bytes: new Uint8Array([2, 3]),
      mimeType: "audio/wav",
      sampleRate: 24000,
      channels: 1,
      durationSec: 1,
    }
  })

  const first = synthesizeConnectorVoice({ adapter, target, text: "First" })
  const second = synthesizeConnectorVoice({ adapter, target, text: "Second" })
  await new Promise((resolve) => setTimeout(resolve, 0))

  // Second request has not called paid synthesis while first is transcoding.
  expect(mockSpeech.synthesize).toHaveBeenCalledTimes(1)
  releaseFirstTranscode?.()

  const [r1, r2] = await Promise.all([first, second])
  expect(r1.transcript).toBe("First")
  expect(r2.transcript).toBe("Second")
  expect(events).toEqual([
    "synth:First",
    "transcode:start",
    "transcode:end",
    "synth:Second",
    "transcode:start",
    "transcode:end",
  ])
})

it("cancels a queued voice reply before synthesis so aborted waiters are never billed (BV20)", async () => {
  let releaseFirst: (() => void) | undefined
  jest.mocked(mockSpeech.synthesize).mockImplementation(async ({ text }: { text: string }) => {
    if (text === "Hold") {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
    }
    return {
      success: true,
      audioData: new Uint8Array([1, 2, 3]).buffer,
      mimeType: "audio/mpeg",
      provider: "openai",
      billedCharacters: text.length,
    }
  })

  const ac = new AbortController()
  const first = synthesizeConnectorVoice({ adapter, target, text: "Hold" })
  const queued = synthesizeConnectorVoice({
    adapter,
    target,
    text: "CancelMe",
    signal: ac.signal,
  })
  await new Promise((resolve) => setTimeout(resolve, 0))

  ac.abort()
  await expect(queued).rejects.toMatchObject({ name: "AbortError" })
  releaseFirst?.()
  await expect(first).resolves.toMatchObject({ transcript: "Hold" })
  expect(mockSpeech.synthesize).toHaveBeenCalledTimes(1)
})
