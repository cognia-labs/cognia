import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { DictationSettingsFields } from "./dictation-settings"

jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
const mockSave = jest.fn(async (_value: unknown) => {})
let mockPrefs: Record<string, unknown> = {}
jest.mock("@/lib/speech/settings", () => ({
  ...jest.requireActual("@/lib/speech/settings"),
  updateDictationSettings: (value: Record<string, unknown>) =>
    mockSave({ dictation: { ...mockPrefs, ...value } }),
  useSpeechSettingsView: (select: (value: unknown) => unknown) =>
    select({
      dictation: mockPrefs,
      providerSettings: {
        openai: { enabled: true, apiKey: "key", baseURL: "https://voice.example.org/v1" },
      },
    }),
}))
jest.mock("@/components/shared/model-select", () => ({
  ModelSelect: ({ onSelect }: { onSelect: (arg: unknown) => void }) => (
    <button onClick={() => onSelect({ providerId: "groq", modelId: "whisper-large-v3" })}>
      model
    </button>
  ),
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
beforeEach(() => {
  mockPrefs = {}
  mockSave.mockClear()
})
it("makes model formatting opt-in and keeps vocabulary across changes", async () => {
  mockPrefs = { hotwords: ["Cognia"] }
  render(<DictationSettingsFields />)
  const toggle = screen.getByRole("switch", { name: "autoFormat" })
  expect(toggle).not.toBeChecked()
  await userEvent.click(toggle)
  expect(mockSave).toHaveBeenCalledWith({ dictation: { hotwords: ["Cognia"], autoFormat: true } })
})
it("requires fresh consent when the provider or model changes", async () => {
  mockPrefs = { source: "provider", providerId: "other", modelId: "old", allowUpload: true }
  render(<DictationSettingsFields />)
  await userEvent.click(await screen.findByRole("button", { name: "model" }))
  expect(mockSave).toHaveBeenCalledWith({
    dictation: {
      source: "provider",
      providerId: "groq",
      modelId: "whisper-large-v3",
      allowUpload: false,
    },
  })
})

it("shows the live disclosure and saves only an endpoint-bound consent", async () => {
  mockPrefs = {
    source: "provider",
    providerId: "openai",
    modelId: "gpt-live-transcribe",
    allowUpload: true,
  }
  render(<DictationSettingsFields />)
  const toggle = await screen.findByRole("switch", { name: "allowUpload" })
  expect(toggle).not.toBeChecked()
  expect(screen.getByText("liveProviderHint")).toBeInTheDocument()
  await userEvent.click(toggle)
  expect(mockSave).toHaveBeenCalledWith({
    dictation: { ...mockPrefs, uploadBinding: expect.any(String) },
  })
})

it("does not describe an unavailable live route as a file-only upload", async () => {
  mockPrefs = {
    source: "provider",
    providerId: "mistral",
    modelId: "voxtral-mini-transcribe-realtime-3",
    allowUpload: true,
  }
  render(<DictationSettingsFields />)
  const toggle = await screen.findByRole("switch", { name: "allowUpload" })
  expect(toggle).toBeDisabled()
  expect(toggle).not.toBeChecked()
  expect(screen.getByText("providerUnavailable")).toBeInTheDocument()
  expect(screen.queryByText("providerHint")).not.toBeInTheDocument()
})
