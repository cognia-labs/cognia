import { toast } from "sonner"
import { act, render, waitFor } from "@testing-library/react"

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

it("asks for the one-button form where the composer has no room for more", () => {
  render(<VoiceTranscriptionBridge compact textInput={textInputWith("")} destinationKey="s1" />)
  expect(voiceProps).toHaveBeenLastCalledWith(expect.objectContaining({ compact: true }))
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

const mockFormat = jest.fn()
const mockSubscribe = jest.fn((_listener: (s: unknown) => void) => () => {})
let mockDictation: Record<string, unknown> = {}
jest.mock("@/lib/chat/completion/dictation", () => ({
  formatDictation: (args: unknown) => mockFormat(args),
}))
jest.mock("@/lib/speech/settings", () => ({
  normalizeDictationHotwords: (terms: unknown) => terms ?? [],
  speechSettingsView: {
    subscribe: (listener: (s: unknown) => void) => mockSubscribe(listener),
    get: () => ({ dictation: mockDictation }),
  },
}))
jest.mock("sonner", () => ({ toast: { error: jest.fn(), info: jest.fn(), success: jest.fn() } }))
jest.mock("next-intl", () => ({ useTranslations: () => (k: string) => k }))

describe("dictated spans", () => {
  const controls = () => voiceProps.mock.calls.at(-1)![0]
  beforeEach(() => {
    mockFormat.mockReset()
    mockDictation = { autoFormat: true, style: "list", hotwords: ["Cognia"] }
  })
  it("forwards the coarse insertion target only to the formatter", async () => {
    const textInput = textInputWith("")
    mockDictation = { autoFormat: true, style: "auto" }
    mockFormat.mockResolvedValue("Hello.")
    render(
      <VoiceTranscriptionBridge textInput={textInput} destinationKey={null} targetKind="email" />
    )
    expect(controls()).not.toHaveProperty("targetKind")
    act(() => {
      controls().onDictationStart()
      transcribe?.("hello")
      controls().onDictationEnd()
    })
    await waitFor(() =>
      expect(mockFormat).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "hello",
          style: "auto",
          targetKind: "email",
        })
      )
    )
  })
  it("formats just this recording once after end, preserving the surrounding draft and supporting undo", async () => {
    const textInput = textInputWith("Before old after")
    const el = document.createElement("textarea")
    el.value = textInput.value
    el.setSelectionRange(7, 10)
    mockFormat.mockResolvedValue("第一，交付。\n第二，复盘。")
    render(
      <VoiceTranscriptionBridge
        textInput={textInput}
        destinationKey="s"
        textareaRef={{ current: el }}
      />
    )
    act(() => {
      controls().onDictationStart()
      transcribe?.("第一交付")
      transcribe?.("第二复盘")
    })
    expect(textInput.value).toBe("Before 第一交付第二复盘 after")
    expect(mockFormat).not.toHaveBeenCalled()
    act(() => controls().onDictationEnd())
    await waitFor(() => expect(textInput.value).toBe("Before 第一，交付。\n第二，复盘。 after"))
    expect(mockFormat).toHaveBeenCalledTimes(1)
    expect(mockFormat).toHaveBeenCalledWith(
      expect.objectContaining({ text: "第一交付第二复盘", style: "list", hotwords: ["Cognia"] })
    )
    act(() => controls().onUndo())
    expect(textInput.value).toBe("Before 第一交付第二复盘 after")
  })
  it("cancels a pending automatic request if consent is withdrawn", async () => {
    const textInput = textInputWith("")
    let resolve!: (text: string) => void
    mockFormat.mockImplementation(
      () =>
        new Promise<string>((done) => {
          resolve = done
        })
    )
    render(<VoiceTranscriptionBridge textInput={textInput} destinationKey="s" />)
    act(() => {
      controls().onDictationStart()
      transcribe?.("hello")
      controls().onDictationEnd()
    })
    await waitFor(() => expect(mockFormat).toHaveBeenCalled())
    await act(async () => {
      mockSubscribe.mock.calls.at(-1)![0]({ dictation: { autoFormat: false } })
      resolve("changed")
    })
    expect(mockFormat.mock.calls[0][0].signal.aborted).toBe(true)
    expect(textInput.value).toBe("hello")
  })
  it("formats only the core of a selected phrase, keeping spaces and line breaks outside the model", async () => {
    const textInput = textInputWith("one two \nthree")
    const el = document.createElement("textarea")
    el.value = textInput.value
    el.setSelectionRange(3, 9)
    mockFormat.mockResolvedValue("Two")
    render(
      <VoiceTranscriptionBridge
        textInput={textInput}
        destinationKey="s"
        textareaRef={{ current: el }}
      />
    )
    act(() => controls().onFormat())
    await waitFor(() => expect(mockFormat).toHaveBeenCalled())
    expect(mockFormat.mock.calls[0][0].text).toBe("two")
    expect(textInput.value).toBe("one Two \nthree")
  })
  it("allows the toast to restore an unchanged welcome draft after its menu closes", async () => {
    const textInput = textInputWith("")
    const el = document.createElement("textarea")
    document.body.append(el)
    const view = render(
      <VoiceTranscriptionBridge
        textInput={textInput}
        destinationKey={null}
        textareaRef={{ current: el }}
      />
    )
    mockFormat.mockResolvedValueOnce("Hello.")
    act(() => {
      controls().onDictationStart()
      transcribe?.("hello")
      controls().onDictationEnd()
    })
    await waitFor(() => expect(textInput.value).toBe("Hello."))
    el.value = textInput.value
    const undo = (toast.success as jest.Mock).mock.calls.at(-1)[1].action.onClick
    view.unmount()
    act(() => undo())
    expect(textInput.value).toBe("hello")
    el.remove()
  })
  it("leaves an edited draft untouched if the model finishes late", async () => {
    const textInput = textInputWith("start")
    let resolve!: (s: string) => void
    mockFormat.mockImplementation(
      () =>
        new Promise<string>((done) => {
          resolve = done
        })
    )
    render(<VoiceTranscriptionBridge textInput={textInput} destinationKey="s" />)
    act(() => {
      controls().onDictationStart()
      transcribe?.("first")
      controls().onDictationEnd()
    })
    await waitFor(() => expect(mockFormat).toHaveBeenCalled())
    textInput.setInput("user edit")
    await act(async () => resolve("formatted"))
    expect(textInput.value).toBe("user edit")
    expect(controls().onUndo).toBeUndefined()
  })
  it("never sends intervening edits or dictation with automatic formatting switched off", async () => {
    const textInput = textInputWith("")
    render(<VoiceTranscriptionBridge textInput={textInput} destinationKey="s" />)
    await act(async () => {
      controls().onDictationStart()
      transcribe?.("one")
      textInput.setInput("changed")
      transcribe?.("two")
      controls().onDictationEnd()
      mockDictation = { autoFormat: false }
      controls().onDictationStart()
      transcribe?.("three")
      controls().onDictationEnd()
    })
    expect(textInput.value).toBe("changed two three")
    expect(mockFormat).not.toHaveBeenCalled()
  })
})
