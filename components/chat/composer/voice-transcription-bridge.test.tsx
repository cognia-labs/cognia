import { render } from "@testing-library/react"

import type { TextInputContext } from "@/components/ai-elements/prompt-input"

import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"

import { VoiceTranscriptionBridge, WelcomeVoiceTranscription } from "./voice-transcription-bridge"

let transcribe: ((text: string) => void) | null = null
const voiceProps = jest.fn()
// The welcome's row reads the box's text handle from the prompt input.
let mockContextText: TextInputContext
jest.mock("@/components/ai-elements/prompt-input", () => ({
  usePromptInputController: () => ({ textInput: mockContextText }),
}))

jest.mock("./voice-controls", () => ({
  VoiceControls: (props: {
    disabled?: boolean
    onTranscription: (text: string) => void
    onListeningChange?: (listening: boolean) => void
  }) => {
    voiceProps(props)
    transcribe = props.onTranscription
    return null
  },
}))

function textInputWith(initial: string) {
  let value = initial
  return {
    get value() {
      return value
    },
    setInput: jest.fn((next: string) => {
      value = next
    }),
  } as unknown as TextInputContext
}

beforeEach(() => {
  transcribe = null
  voiceProps.mockClear()
})

it("appends dictated text to the draft with one separating space", () => {
  const textInput = textInputWith("draft")
  render(<VoiceTranscriptionBridge disabled textInput={textInput} destinationKey="s1" />)
  expect(voiceProps).toHaveBeenLastCalledWith(expect.objectContaining({ disabled: true }))

  transcribe?.("hello")
  expect(textInput.value).toBe("draft hello")

  transcribe?.("   ")
  expect(textInput.setInput).toHaveBeenCalledTimes(1)
})

it("adds no space after one the draft already ends with", () => {
  const textInput = textInputWith("draft ")
  render(<VoiceTranscriptionBridge textInput={textInput} destinationKey="s1" />)

  transcribe?.("again")
  expect(textInput.value).toBe("draft again")
})

// F22: the composer is reused across conversations. A transcript that lands
// after a switch belongs to the conversation it was recorded in.
it("routes a late transcript back to the conversation it was recorded in", () => {
  useComposerIntentStore.setState({ pendingBySession: {} })
  const textInput = textInputWith("draft in B")
  const view = render(<VoiceTranscriptionBridge textInput={textInput} destinationKey="A" />)
  const recordedInA = transcribe!
  view.rerender(<VoiceTranscriptionBridge textInput={textInput} destinationKey="B" />)

  recordedInA("said while in A")

  expect(textInput.value).toBe("draft in B")
  expect(useComposerIntentStore.getState().pendingBySession.A).toMatchObject({
    prompt: "said while in A",
    mode: "append",
  })
})

it("gives the welcome's More row a dictation into the box it sits under", () => {
  mockContextText = textInputWith("draft")
  const onListeningChange = jest.fn()
  render(<WelcomeVoiceTranscription disabled onListeningChange={onListeningChange} />)
  expect(voiceProps).toHaveBeenLastCalledWith(
    expect.objectContaining({ disabled: true, onListeningChange })
  )
  transcribe?.("hello")
  expect(mockContextText.value).toBe("draft hello")
})
