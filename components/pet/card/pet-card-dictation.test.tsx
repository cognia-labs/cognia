import { act, fireEvent, render, screen } from "@testing-library/react"
import { acquireLiveVoiceFocus, tryAcquireDictationFocus } from "@/lib/runtime/audio-focus"

const toast = { info: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  get toast() {
    return toast
  },
}))
let mode = "speech-recognition"
jest.mock("@/components/ai-elements/speech-input", () => ({
  detectSpeechInputMode: () => mode,
  SpeechInput: (props: Record<string, never>) => {
    const { onListeningChange, onError } = props as unknown as {
      onListeningChange: (next: boolean) => void
      onError: (code: string) => void
    }
    return (
      <>
        <button
          type="button"
          data-voice-trigger=""
          data-lang={props["lang"]}
          disabled={props["disabled"]}
          onClick={() => onListeningChange(true)}
        >
          mic
        </button>
        <button type="button" onClick={() => onListeningChange(false)}>
          end
        </button>
        <button type="button" onClick={() => onError("no-speech")}>
          silence
        </button>
      </>
    )
  },
}))
jest.mock("@/components/chat/composer/dictation-capture", () => ({
  DictationCapture: ({ source, start }: { source: string; start: () => void }) => (
    <button type="button" data-voice-trigger="" onClick={start}>
      {source}
    </button>
  ),
}))

import { PetCardDictation } from "./pet-card-dictation"

const setup = (prefs: Partial<React.ComponentProps<typeof PetCardDictation>["prefs"]> = {}) => {
  const props = {
    start: jest.fn(),
    onListeningChange: jest.fn(),
    onInterim: jest.fn(),
    onTranscription: jest.fn(),
    onEnd: jest.fn(),
  }
  const view = render(
    <PetCardDictation
      prefs={{ source: "browser", language: "zh-CN", ready: true, autoFormat: false, ...prefs }}
      {...props}
    />
  )
  return { ...props, ...view }
}

beforeEach(() => {
  mode = "speech-recognition"
  toast.info.mockClear()
  toast.error.mockClear()
})

describe("PetCardDictation", () => {
  it("holds the microphone for as long as it listens", () => {
    const { onListeningChange } = setup()
    expect(screen.getByText("mic")).toHaveAttribute("data-lang", "zh-CN")
    fireEvent.click(screen.getByText("mic"))
    expect(onListeningChange).toHaveBeenLastCalledWith(true)
    expect(tryAcquireDictationFocus(Symbol("other"))).toBeNull()
    fireEvent.click(screen.getByText("end"))
    const other = tryAcquireDictationFocus(Symbol("other"))
    expect(other).not.toBeNull()
    act(() => other!())
  })

  it("waits its turn: another dictation or a voice call has the microphone", () => {
    setup()
    let release!: () => void
    act(() => {
      release = tryAcquireDictationFocus(Symbol("other"))!
    })
    expect(screen.getByText("mic")).toBeDisabled()
    act(() => release())
    expect(screen.getByText("mic")).toBeEnabled()
    let hangUp!: () => void
    act(() => {
      hangUp = acquireLiveVoiceFocus("call")
    })
    expect(screen.getByText("mic")).toBeDisabled()
    act(() => hangUp())
  })

  it("records for the main window with any other engine, once it is set up", () => {
    const ready = setup({ source: "local" })
    fireEvent.click(screen.getByText("local"))
    expect(ready.start).toHaveBeenCalled()
    ready.unmount()
    const missing = setup({ source: "provider", ready: false })
    fireEvent.click(screen.getByText("provider"))
    expect(missing.start).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
  })

  it("says what went wrong, and cannot be pressed without a recogniser", () => {
    const { unmount } = setup()
    fireEvent.click(screen.getByText("silence"))
    expect(toast.info).toHaveBeenCalledWith(expect.stringContaining("No speech"))
    unmount()
    mode = "none"
    setup()
    expect(screen.getByText("mic")).toBeDisabled()
  })
})
