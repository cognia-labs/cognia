import { providerAudioFactories } from "./provider-audio"

it("constructs speech and transcription models without opening a transport", () => {
  const transport = jest.fn()
  const factory = providerAudioFactories("qwen", { transport })
  expect(factory.speechModel("voice")).toMatchObject({ provider: "qwen", modelId: "voice" })
  expect(factory.transcriptionModel("asr")).toMatchObject({ provider: "qwen", modelId: "asr" })
  expect(transport).not.toHaveBeenCalled()
})
