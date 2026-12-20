import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import { DictationPanel } from "./dictation-panel"
const mockFormat = jest.fn()
jest.mock("@/lib/chat/completion/dictation", () => ({
  formatDictation: (args: unknown) => mockFormat(args),
}))
jest.mock("@/lib/speech/settings", () => ({
  normalizeDictationHotwords: () => [],
  speechSettingsView: { get: () => ({ dictation: { style: "auto" } }) },
}))
jest.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
jest.mock("./voice-controls", () => ({
  VoiceControls: ({
    onTranscription,
    onFormat,
    toggleSignal,
    onListeningChange,
  }: {
    onTranscription: (text: string) => void
    onFormat: () => void
    toggleSignal?: number
    onListeningChange?: (active: boolean) => void
  }) => (
    <>
      <button
        onClick={() => {
          onListeningChange?.(true)
          onTranscription("dictated")
        }}
      >
        {toggleSignal}
      </button>
      <button onClick={onFormat}>format</button>
    </>
  ),
}))
it("allows editing but blocks inserting during a recording", async () => {
  const insert = jest.fn()
  render(<DictationPanel onInsert={insert} toggleSignal={1} insertLabel="insert" />)
  const button = screen.getByRole("button", { name: "insert" })
  expect(button).toBeDisabled()
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "edited" } })
  fireEvent.click(button)
  await waitFor(() => expect(insert).toHaveBeenCalledWith("edited"))
  fireEvent.click(screen.getByRole("button", { name: "1" }))
  expect(button).toBeDisabled()
})

it("passes the desktop target category when formatting the panel draft", async () => {
  mockFormat.mockResolvedValue("Draft.")
  render(<DictationPanel onInsert={jest.fn()} targetKind="document" />)
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "draft" } })
  fireEvent.click(screen.getByRole("button", { name: "format" }))
  await waitFor(() =>
    expect(mockFormat).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "draft",
        targetKind: "document",
      })
    )
  )
  expect(screen.getByRole("textbox")).toHaveValue("Draft.")
})
