import {
  dictationGroup,
  transcriptionOnlyGroup,
  withTranscriptionGroup,
} from "./transcription-models"
const group = {
  providerId: "groq",
  providerName: "Groq",
  models: [
    { id: "chat", name: "Chat" },
    { id: "whisper-large-v3", name: "Whisper" },
  ],
}
it("shares the same filtered transcription model list across file and dictation pickers", () => {
  expect(transcriptionOnlyGroup(group)?.models).toContainEqual(group.models[1])
  expect(transcriptionOnlyGroup(group)?.models).not.toContainEqual(group.models[0])
  expect(withTranscriptionGroup(group)?.models).toContainEqual(group.models[0])
  expect(transcriptionOnlyGroup({ ...group, providerId: "anthropic" })).toBeNull()
})

it.each([
  ["openai", "gpt-live-transcribe"],
  ["mistral", "voxtral-mini-transcribe-realtime-3"],
])("only offers %s live models for desktop dictation", (providerId, id) => {
  const provider = { ...group, providerId }
  expect(dictationGroup(provider, true)?.models).toContainEqual({ id, name: id })
  expect(dictationGroup(provider, false)?.models).toEqual(transcriptionOnlyGroup(provider)?.models)
  expect(transcriptionOnlyGroup(provider)?.models.map((m) => m.id)).not.toContain(id)
})
