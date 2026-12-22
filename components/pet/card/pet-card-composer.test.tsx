import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

type DictationProps = React.ComponentProps<typeof import("./pet-card-dictation").PetCardDictation>
let dictated: DictationProps
jest.mock("./pet-card-dictation", () => ({
  PetCardDictation: (props: DictationProps) => {
    dictated = props
    return null
  },
}))
const toast = { success: jest.fn(), error: jest.fn() }
jest.mock("sonner", () => ({
  get toast() {
    return toast
  },
}))

import type { PetCardAttachment } from "@/hooks/pet/use-pet-card-attachments"
import { PetCardComposer } from "./pet-card-composer"

const files = {
  attachments: [] as PetCardAttachment[],
  onAddFiles: jest.fn(),
  onRemoveAttachment: jest.fn(),
  onRetryAttachment: jest.fn(),
  onScreenshot: jest.fn(async () => {}),
  dictation: { source: "browser", language: "en-US", ready: true, autoFormat: false } as const,
  startDictation: jest.fn(),
  onFormatDictation: jest.fn(async (): Promise<string | null> => null),
}

const setup = (overrides: Partial<Parameters<typeof PetCardComposer>[0]> = {}) => {
  const onSend = jest.fn(async () => true)
  const onStop = jest.fn()
  render(
    <PetCardComposer
      onSend={onSend}
      onStop={onStop}
      running={false}
      petName="Pebble"
      {...files}
      {...overrides}
    />
  )
  return {
    onSend,
    onStop,
    input: screen.getByTestId("pet-card-composer-input") as HTMLTextAreaElement,
  }
}

describe("PetCardComposer", () => {
  it("sends on Enter and clears the draft", async () => {
    const { onSend, input } = setup()
    expect(input).toHaveAttribute("placeholder", "Message Pebble")
    fireEvent.change(input, { target: { value: "hello" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("hello"))
    expect(input.value).toBe("")
  })

  it("breaks the line on Shift+Enter and never sends while composing", () => {
    const { onSend, input } = setup()
    fireEvent.change(input, { target: { value: "hello" } })
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true })
    fireEvent.keyDown(input, { key: "Enter", isComposing: true })
    expect(onSend).not.toHaveBeenCalled()
  })

  it("puts the words back when the main window refused them", async () => {
    const onSend = jest.fn(async () => false)
    const { input } = setup({ onSend })
    fireEvent.change(input, { target: { value: "hello" } })
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-card-send"))
    })
    await waitFor(() => expect(input.value).toBe("hello"))
  })

  it("offers Stop while a turn runs, and an empty draft cannot be sent", () => {
    const { onStop } = setup({ running: true })
    expect(screen.getByTestId("pet-card-send")).toBeDisabled()
    expect(screen.getByTestId("pet-card-send")).toHaveAttribute("aria-label", "Send as a follow-up")
    fireEvent.click(screen.getByTestId("pet-card-stop"))
    expect(onStop).toHaveBeenCalled()
  })

  it("offers no Stop when idle", () => {
    setup()
    expect(screen.queryByTestId("pet-card-stop")).toBeNull()
  })

  it("takes focus when it mounts and each time the card comes on screen", () => {
    const onSend = jest.fn(async () => true)
    const { rerender } = render(
      <PetCardComposer
        onSend={onSend}
        onStop={jest.fn()}
        running={false}
        petName="Pebble"
        {...files}
        focusRequest={0}
      />
    )
    const input = screen.getByTestId("pet-card-composer-input")
    expect(input).toHaveFocus()
    input.blur()
    expect(input).not.toHaveFocus()
    rerender(
      <PetCardComposer
        onSend={onSend}
        onStop={jest.fn()}
        running={false}
        petName="Pebble"
        {...files}
        focusRequest={1}
      />
    )
    expect(input).toHaveFocus()
  })

  it("sends files alone, and stages picked and pasted ones", async () => {
    const onAddFiles = jest.fn()
    const { onSend, input } = setup({
      onAddFiles,
      attachments: [
        { id: "u1", filename: "a.pdf", mediaType: "application/pdf", phase: { status: "ready" } },
      ],
    })
    expect(screen.getByTestId("pet-card-attachment")).toHaveTextContent("a.pdf")
    await act(async () => {
      fireEvent.click(screen.getByTestId("pet-card-send"))
    })
    expect(onSend).toHaveBeenCalledWith("")

    const file = new File(["x"], "b.txt", { type: "text/plain" })
    fireEvent.change(screen.getByTestId("pet-card-file-input"), { target: { files: [file] } })
    expect(onAddFiles).toHaveBeenLastCalledWith([file])

    const clipboard = (text: string) => ({
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => file }],
        getData: () => text,
      },
    })
    // fireEvent returns false when the default (inserting the text) is prevented.
    expect(fireEvent.paste(input, clipboard("b.txt"))).toBe(false)
    expect(fireEvent.paste(input, clipboard("my own words"))).toBe(true)
    expect(onAddFiles).toHaveBeenCalledTimes(3)
  })

  it("writes dictated words at the caret, and holds Send until the dictation ends", () => {
    const { input } = setup()
    fireEvent.change(input, { target: { value: "say to Ann" } })
    input.setSelectionRange(4, 4)
    act(() => dictated.onListeningChange(true))
    expect(screen.getByTestId("pet-card-send")).toBeDisabled()
    act(() => dictated.onInterim("good mor"))
    expect(screen.getByTestId("pet-card-interim")).toHaveTextContent("good mor")
    act(() => dictated.onTranscription("good morning"))
    act(() => dictated.onTranscription("again"))
    expect(input.value).toBe("say good morning again to Ann")
    act(() => {
      dictated.onEnd()
      dictated.onListeningChange(false)
    })
    expect(screen.getByTestId("pet-card-send")).toBeEnabled()
    expect(files.onFormatDictation).not.toHaveBeenCalled()
  })

  it("adds at the end when the draft was edited while speaking", () => {
    const { input } = setup()
    fireEvent.change(input, { target: { value: "one two" } })
    input.setSelectionRange(0, 0)
    act(() => dictated.onListeningChange(true))
    fireEvent.change(input, { target: { value: "one two three" } })
    act(() => dictated.onTranscription("four"))
    expect(input.value).toBe("one two three four")
  })

  it("tidies a finished transcript when asked to, and can take it back", async () => {
    const onFormatDictation = jest.fn(async () => "Hello, Ann.")
    const { input } = setup({
      onFormatDictation,
      dictation: { ...files.dictation, autoFormat: true },
    })
    act(() => dictated.onListeningChange(true))
    act(() => dictated.onTranscription("hello ann"))
    await act(async () => dictated.onEnd())
    expect(onFormatDictation).toHaveBeenCalledWith("hello ann")
    expect(input.value).toBe("Hello, Ann.")
    const [, options] = toast.success.mock.calls.at(-1)!
    act(() => options.action.onClick())
    expect(input.value).toBe("hello ann")
  })

  it("stages a screenshot once, however fast the button is pressed", async () => {
    let done!: () => void
    const onScreenshot = jest.fn(() => new Promise<void>((resolve) => (done = resolve)))
    setup({ onScreenshot })
    const button = screen.getByTestId("pet-card-screenshot")
    fireEvent.click(button)
    fireEvent.click(button)
    expect(onScreenshot).toHaveBeenCalledTimes(1)
    await act(async () => done())
    expect(button).toBeEnabled()
  })

  it("says beside staged images that their model would not see them", () => {
    const imageInput = {
      accepted: false,
      reason: "model-no-vision",
      modelName: "Blindfold",
      agentName: null,
    } as const
    const { unmount } = render(
      <PetCardComposer
        onSend={jest.fn()}
        onStop={jest.fn()}
        running={false}
        petName="Pebble"
        {...files}
        imageInput={imageInput}
      />
    )
    expect(screen.queryByTestId("attachment-visual-notice")).toBeNull()
    unmount()
    setup({
      imageInput,
      attachments: [
        { id: "i", filename: "a.png", mediaType: "image/png", phase: { status: "ready" } },
      ],
    })
    expect(screen.getByTestId("attachment-visual-notice")).toHaveTextContent("Blindfold")
  })
})
