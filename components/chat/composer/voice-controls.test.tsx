/**
 * @jest-environment jsdom
 */
import React from "react"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

jest.mock("sonner", () => ({
  toast: { error: jest.fn(), info: jest.fn() },
}))

jest.mock("@/components/ai-elements/speech-input", () => ({
  detectSpeechInputMode: () =>
    ((globalThis as Record<string, unknown>).__mockSpeechMode as string | undefined) ??
    "speech-recognition",
  SpeechInput: (props: Record<string, unknown>) => {
    const onListeningChange = props.onListeningChange as ((listening: boolean) => void) | undefined
    const onError = props.onError as ((error: string) => void) | undefined
    return (
      <>
        <button
          data-testid="speech-input"
          data-lang={props.lang as string | undefined}
          data-voice-trigger={props["data-voice-trigger"] as string | undefined}
          aria-label={String(props["aria-label"] ?? "")}
          disabled={Boolean(props.disabled)}
          onClick={() => {
            // A WebView recognizer that never fires `start` (the on-device bug).
            if ((globalThis as Record<string, unknown>).__mockSpeechDeadStart) return
            onListeningChange?.(true)
          }}
        >
          mic
        </button>
        <button data-testid="speech-error-not-allowed" onClick={() => onError?.("not-allowed")} />
        <button data-testid="speech-error-no-speech" onClick={() => onError?.("no-speech")} />
        <button
          data-testid="speech-error-audio-capture"
          onClick={() => onError?.("audio-capture")}
        />
        <button data-testid="speech-error-generic" onClick={() => onError?.("network")} />
      </>
    )
  },
}))

type MicPermission = {
  state: "granted" | "denied" | "prompt" | "unknown"
  loading: boolean
  request: jest.Mock
}

const micPermission: MicPermission = { loading: false, request: jest.fn(), state: "prompt" }
const micDevices: MediaDeviceInfo[] = []

jest.mock("@/components/ai-elements/mic-selector", () => ({
  useMicSelectorDevices: () => micDevices,
  MicSelector: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="mic-selector">{children}</div>
  ),
  MicSelectorContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  MicSelectorEmpty: ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="mic-empty">{children}</div>
  ),
  MicSelectorInput: () => <input data-testid="mic-search" />,
  MicSelectorItem: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  MicSelectorLabel: () => <span>label</span>,
  MicSelectorList: ({
    children,
  }: {
    children: (devices: MediaDeviceInfo[], permission: MicPermission) => React.ReactNode
  }) => <>{children(micDevices, micPermission)}</>,
  MicSelectorRequestAccess: ({ children }: { children: React.ReactNode }) => (
    <button data-testid="mic-request-access">{children}</button>
  ),
  MicSelectorTrigger: ({ children }: { children: React.ReactNode }) => (
    <button data-testid="mic-trigger">{children}</button>
  ),
}))

// `mockSettings` is read lazily inside the selector, so each test can flip it.
let mockSettings: Record<string, unknown> | undefined = undefined
jest.mock("@/lib/speech/settings", () => ({
  speechSettingsView: { get: () => mockSettings, update: jest.fn(async () => {}) },
  normalizeDictationHotwords: (v: unknown) => v ?? [],
  useSpeechSettingsView: (select: (s: unknown) => unknown) => select(mockSettings),
}))

// Live voice is its own surface with its own suite; capture forwarded props so
// LV1 pane-session wiring can be verified here without crossing module edges.
const liveVoiceDialogPropsMock = jest.fn()
jest.mock("./live-voice-dialog", () => ({
  LiveVoiceDialog: (props: unknown) => {
    liveVoiceDialogPropsMock(props)
    return null
  },
}))

jest.mock("@cognia/tts/speech", () => ({
  resolveSttLanguage: jest.requireActual("@cognia/tts/speech").resolveSttLanguage,
  DEFAULT_SPEECH_LANGUAGE: "en-US",
  SPEECH_LANGUAGES: [
    { code: "en-US", name: "English", flag: "🇺🇸" },
    { code: "zh-CN", name: "Chinese", flag: "🇨🇳" },
  ],
}))

const platformRef = { current: "web" }
jest.mock("@/hooks/use-platform", () => ({ usePlatform: () => platformRef.current }))

jest.mock("@/lib/capacitor/microphone", () => ({ ensureMicrophonePermission: jest.fn() }))
jest.mock("@/lib/capacitor/app-settings", () => ({ openAppSettings: jest.fn() }))
const mockStart = jest.fn()
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async () => ({ dictation: { start: mockStart } }),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (k: string) => k,
}))

import { act } from "@testing-library/react"
import { toast } from "sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { openAppSettings } from "@/lib/capacitor/app-settings"
import { ensureMicrophonePermission } from "@/lib/capacitor/microphone"
import { acquireLiveVoiceFocus, getDictationFocusOwner } from "@/lib/runtime/audio-focus"
import { VOICE_START_TIMEOUT_MS, VoiceControls } from "./voice-controls"

const ensureMicMock = ensureMicrophonePermission as jest.Mock

const toastError = toast.error as jest.Mock
const toastInfo = toast.info as jest.Mock

const renderWithTooltipProvider = (ui: React.ReactElement) =>
  render(<TooltipProvider>{ui}</TooltipProvider>)

describe("VoiceControls", () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockSettings = undefined
    micPermission.state = "prompt"
    micDevices.length = 0
    delete (globalThis as Record<string, unknown>).__mockSpeechMode
    delete (globalThis as Record<string, unknown>).__mockSpeechDeadStart
    platformRef.current = "web"
  })

  describe("cross-window dictation", () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "locks")
    type Grant = (lock: object | null) => Promise<void> | void
    function installLock(request: (name: string, options: unknown, grant: Grant) => Promise<void>) {
      Object.defineProperty(navigator, "locks", { configurable: true, value: { request } })
    }
    afterEach(() => {
      if (original) Object.defineProperty(navigator, "locks", original)
      else Reflect.deleteProperty(navigator, "locks")
    })

    it("never prompts or starts while a second window owns dictation, and retries only on another tap", async () => {
      platformRef.current = "mobile"
      ensureMicMock.mockResolvedValue({ kind: "ok", value: "granted" })
      let busy = true
      const released = jest.fn()
      const request = jest.fn(async (_name, _options, grant: Grant) => {
        if (busy) return grant(null)
        await grant({})
        released()
      })
      installLock(request)
      const user = userEvent.setup()
      const view = renderWithTooltipProvider(<VoiceControls onTranscription={jest.fn()} />)
      const button = screen.getByRole("button", { name: "startListening" })
      await user.click(button)
      expect(ensureMicMock).not.toHaveBeenCalled()
      expect(toastError).toHaveBeenCalledWith("errors.busy")
      expect(getDictationFocusOwner()).toBeNull()
      busy = false
      await user.click(button)
      expect(screen.getByRole("status")).toHaveTextContent("listening")
      expect(request).toHaveBeenCalledTimes(2)
      expect(ensureMicMock).toHaveBeenCalledTimes(1)
      expect(released).not.toHaveBeenCalled()
      view.unmount()
      await Promise.resolve()
      expect(released).toHaveBeenCalledTimes(1)
    })

    it.each(["cancel", "live", "unmount"])(
      "drops a delayed lock grant after %s",
      async (reason) => {
        const pending = Promise.withResolvers<void>()
        installLock(async (_name, _options, grant) => {
          await pending.promise
          await grant({})
        })
        const user = userEvent.setup()
        const onStart = jest.fn()
        const view = renderWithTooltipProvider(
          <VoiceControls onTranscription={jest.fn()} onDictationStart={onStart} />
        )
        const button = screen.getByRole("button", { name: "startListening" })
        await user.click(button)
        expect(onStart).not.toHaveBeenCalled()
        if (reason === "cancel") await user.click(button)
        else if (reason === "unmount") view.unmount()
        else {
          let release!: () => void
          act(() => {
            release = acquireLiveVoiceFocus("call")
          })
          act(() => release())
        }
        await act(async () => pending.resolve())
        expect(onStart).not.toHaveBeenCalled()
        expect(getDictationFocusOwner()).toBeNull()
        expect(toastError).not.toHaveBeenCalled()
      }
    )

    it("fails closed if supported locks fail and releases a granted lock on a permission error", async () => {
      platformRef.current = "mobile"
      const user = userEvent.setup()
      const released = jest.fn()
      installLock(async () => {
        throw new Error("not allowed")
      })
      renderWithTooltipProvider(<VoiceControls onTranscription={jest.fn()} />)
      const button = screen.getByRole("button", { name: "startListening" })
      await user.click(button)
      expect(ensureMicMock).not.toHaveBeenCalled()
      expect(getDictationFocusOwner()).toBeNull()
      expect(toastError).toHaveBeenCalledWith("errors.generic")
      toastError.mockClear()
      installLock(async (_name, _options, grant) => {
        await grant({})
        released()
      })
      ensureMicMock.mockRejectedValueOnce(new Error("plugin unavailable"))
      await user.click(button)
      expect(toastError).toHaveBeenCalledWith("errors.generic")
      expect(getDictationFocusOwner()).toBeNull()
      expect(released).toHaveBeenCalledTimes(1)
    })
  })

  describe("on the native mobile shell", () => {
    beforeEach(() => {
      platformRef.current = "mobile"
    })

    it("holds focus during permission and ignores a stale grant after Live Voice intervenes", async () => {
      const permission = Promise.withResolvers<unknown>()
      ensureMicMock.mockReturnValueOnce(permission.promise)
      const user = userEvent.setup()
      renderWithTooltipProvider(
        <>
          <VoiceControls onTranscription={jest.fn()} />
          <VoiceControls dictationOnly onTranscription={jest.fn()} />
        </>
      )
      const [pane, panel] = screen.getAllByRole("button", { name: "startListening" })
      await user.click(pane)
      expect(panel).toBeDisabled()
      await user.click(panel)
      expect(ensureMicMock).toHaveBeenCalledTimes(1)
      let release!: () => void
      act(() => {
        release = acquireLiveVoiceFocus("temporary")
      })
      expect(pane).toBeDisabled()
      act(() => release())
      expect(panel).toBeEnabled()
      await act(async () => permission.resolve({ kind: "ok", value: "granted" }))
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      ensureMicMock.mockResolvedValueOnce({ kind: "ok", value: "denied" })
      await user.click(panel)
      expect(pane).toBeEnabled()
    })

    it("asks for the microphone first, then starts dictation", async () => {
      ensureMicMock.mockResolvedValue({ kind: "ok", value: "granted" })
      const user = userEvent.setup()
      renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)

      await user.click(screen.getByTestId("speech-input"))

      expect(ensureMicMock).toHaveBeenCalledTimes(1)
      expect(await screen.findByRole("status")).toHaveTextContent("listening")

      // Granted once: the next start goes straight to recognition.
      await user.click(screen.getByTestId("speech-input"))
      expect(ensureMicMock).toHaveBeenCalledTimes(1)
    })

    it("says the microphone was denied and offers the app settings", async () => {
      ensureMicMock.mockResolvedValue({ kind: "ok", value: "denied" })
      const user = userEvent.setup()
      renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)

      await user.click(screen.getByTestId("speech-input"))

      expect(toastError).toHaveBeenCalledWith(
        "errors.permissionDenied",
        expect.objectContaining({ action: expect.objectContaining({ label: "openSettings" }) })
      )
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      const { action } = toastError.mock.calls[0][1] as { action: { onClick: () => void } }
      action.onClick()
      expect(openAppSettings).toHaveBeenCalled()
    })

    it("reports a start that never reaches the listening state", async () => {
      jest.useFakeTimers()
      try {
        ;(globalThis as Record<string, unknown>).__mockSpeechDeadStart = true
        ensureMicMock.mockResolvedValue({ kind: "ok", value: "granted" })
        const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime })
        renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)

        await user.click(screen.getByTestId("speech-input"))
        expect(toastError).not.toHaveBeenCalled()
        act(() => {
          jest.advanceTimersByTime(VOICE_START_TIMEOUT_MS)
        })
        expect(toastError).toHaveBeenCalledWith("errors.notStarted")
      } finally {
        jest.useRealTimers()
      }
    })

    it("does not ask for the microphone off the native shell", async () => {
      platformRef.current = "web"
      const user = userEvent.setup()
      renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
      await user.click(screen.getByTestId("speech-input"))
      expect(ensureMicMock).not.toHaveBeenCalled()
      expect(screen.getByRole("status")).toBeInTheDocument()
    })
  })

  it("keeps the active pane usable and releases a competing panel on unmount", async () => {
    const user = userEvent.setup()
    const first = renderWithTooltipProvider(<VoiceControls onTranscription={jest.fn()} />)
    renderWithTooltipProvider(<VoiceControls dictationOnly onTranscription={jest.fn()} />)
    const [pane, panel] = screen.getAllByRole("button", { name: "startListening" })
    await user.click(pane)
    expect(pane).toBeEnabled()
    expect(panel).toBeDisabled()
    first.unmount()
    expect(panel).toBeEnabled()
    await user.click(panel)
    expect(panel).toHaveAccessibleName("stopListening")
  })

  it("guards a local model load and aborts it before handing focus to Live Voice", async () => {
    mockSettings = { dictation: { source: "local" } }
    const loading = Promise.withResolvers<unknown>()
    mockStart.mockReturnValueOnce(loading.promise)
    const user = userEvent.setup()
    renderWithTooltipProvider(
      <>
        <VoiceControls onTranscription={jest.fn()} />
        <VoiceControls dictationOnly onTranscription={jest.fn()} />
      </>
    )
    const [pane, panel] = screen.getAllByRole("button", { name: "startListening" })
    await user.click(pane)
    expect(pane).toHaveAccessibleName("cancelRecognition")
    expect(panel).toBeDisabled()
    expect(mockStart).toHaveBeenCalledTimes(1)
    let release!: () => void
    act(() => {
      release = acquireLiveVoiceFocus("call")
    })
    expect(mockStart.mock.calls[0][0].signal.aborted).toBe(true)
    const abort = jest.fn()
    await act(async () => loading.resolve({ abort }))
    expect(abort).toHaveBeenCalled()
    act(() => release())
    expect(panel).toBeEnabled()
    mockStart.mockRejectedValueOnce(new Error("unavailable"))
    await user.click(panel)
    expect(pane).toBeEnabled()
  })

  it("dictates in the app language until the user picks one", () => {
    // A zh-CN UI listened in en-US and transcribed Chinese speech as English.
    mockSettings = { language: "zh-CN" }
    const { unmount } = renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    expect(screen.getByTestId("speech-input")).toHaveAttribute("data-lang", "zh-CN")
    unmount()

    mockSettings = { language: "zh-CN", sttLanguage: "en-US" }
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    expect(screen.getByTestId("speech-input")).toHaveAttribute("data-lang", "en-US")
  })

  it("renders both the SpeechInput button and the settings popover trigger", () => {
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    expect(screen.getByTestId("speech-input")).toBeInTheDocument()
    expect(screen.getByLabelText("voiceSettings")).toBeInTheDocument()
  })

  it("forwards the disabled flag to the speech input", () => {
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} disabled />)
    expect(screen.getByLabelText("voiceSettings")).toBeDisabled()
  })

  it("shows a live listening indicator and swaps the aria label while recording", async () => {
    const user = userEvent.setup()
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)

    expect(screen.queryByRole("status")).not.toBeInTheDocument()
    expect(screen.getByTestId("speech-input")).toHaveAttribute("aria-label", "startListening")

    await user.click(screen.getByTestId("speech-input"))

    const status = screen.getByRole("status")
    expect(status).toHaveTextContent("listening")
    expect(screen.getByTestId("speech-input")).toHaveAttribute("aria-label", "stopListening")
  })

  // The welcome's More menu holds itself open while a dictation runs.
  it("tells its holder when dictation starts, and that it stopped when unmounted", async () => {
    const user = userEvent.setup()
    const onListeningChange = jest.fn()
    const { unmount } = renderWithTooltipProvider(
      <VoiceControls onTranscription={() => {}} onListeningChange={onListeningChange} />
    )
    expect(onListeningChange).toHaveBeenLastCalledWith(false)
    await user.click(screen.getByTestId("speech-input"))
    expect(onListeningChange).toHaveBeenLastCalledWith(true)
    unmount()
    expect(onListeningChange).toHaveBeenLastCalledWith(false)
  })

  it("explains missing audio consent without starting a provider or requesting mobile permission", async () => {
    platformRef.current = "mobile"
    mockSettings = {
      dictation: { source: "provider", providerId: "groq", modelId: "whisper-large-v3" },
    }
    renderWithTooltipProvider(<VoiceControls onTranscription={jest.fn()} />)
    await userEvent.click(screen.getByRole("button", { name: "startListening" }))
    expect(ensureMicMock).not.toHaveBeenCalled()
    expect(toastError).toHaveBeenCalledWith("configureProvider")
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })
  it("does not start the mic after a double hotkey press before the panel mounted", async () => {
    mockSettings = { language: "en" }
    jest.useFakeTimers()
    try {
      const view = renderWithTooltipProvider(
        <VoiceControls toggleSignal={2} onTranscription={jest.fn()} />
      )
      act(() => jest.advanceTimersByTime(40))
      expect(screen.queryByRole("status")).not.toBeInTheDocument()
      view.rerender(
        <TooltipProvider>
          <VoiceControls toggleSignal={3} onTranscription={jest.fn()} />
        </TooltipProvider>
      )
      act(() => jest.advanceTimersByTime(40))
      expect(screen.getByRole("status")).toBeInTheDocument()
    } finally {
      jest.useRealTimers()
    }
  })
  it("labels the mic as unsupported when Speech Recognition is unavailable", () => {
    ;(globalThis as Record<string, unknown>).__mockSpeechMode = "none"
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    const input = screen.getByTestId("speech-input")
    expect(input).toHaveAttribute("aria-label", "errors.unsupported")
    // The disabled button is wrapped so the tooltip explaining why can fire.
    expect(input.parentElement?.tagName).toBe("SPAN")
  })

  describe("compact", () => {
    it("is one button, and says what it is doing in the floating preview", async () => {
      const user = userEvent.setup()
      renderWithTooltipProvider(<VoiceControls compact onTranscription={() => {}} />)
      expect(screen.getByTestId("speech-input")).toBeEnabled()
      expect(screen.queryByLabelText("voiceSettings")).not.toBeInTheDocument()

      await user.click(screen.getByTestId("speech-input"))

      // Announced, but it takes no room beside the button.
      expect(screen.getByRole("status")).toHaveClass("sr-only")
      expect(screen.getByRole("dialog")).toHaveTextContent("listening")
    })

    it("answers a tap with the reason where the browser cannot listen", async () => {
      const user = userEvent.setup()
      ;(globalThis as Record<string, unknown>).__mockSpeechMode = "none"
      renderWithTooltipProvider(<VoiceControls compact onTranscription={() => {}} />)
      expect(screen.queryByTestId("speech-input")).not.toBeInTheDocument()

      await user.click(screen.getByRole("button", { name: "errors.unsupported" }))

      expect(toastInfo).toHaveBeenCalledWith("errors.unsupported")
    })

    it("cancels formatting with an icon-only button", async () => {
      const user = userEvent.setup()
      const onCancelFormat = jest.fn()
      renderWithTooltipProvider(
        <VoiceControls
          compact
          formatting
          onCancelFormat={onCancelFormat}
          onTranscription={() => {}}
        />
      )
      const cancel = screen.getByRole("button", { name: "cancelFormat" })
      expect(cancel).toHaveTextContent("")
      await user.click(cancel)
      expect(onCancelFormat).toHaveBeenCalledTimes(1)
    })
  })

  it("maps speech errors to localized toasts", async () => {
    const user = userEvent.setup()
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)

    await user.click(screen.getByTestId("speech-error-not-allowed"))
    expect(toastError).toHaveBeenCalledWith("errors.permissionDenied")

    await user.click(screen.getByTestId("speech-error-no-speech"))
    expect(toastInfo).toHaveBeenCalledWith("errors.noSpeech")

    await user.click(screen.getByTestId("speech-error-audio-capture"))
    expect(toastError).toHaveBeenCalledWith("errors.noMicrophone")

    await user.click(screen.getByTestId("speech-error-generic"))
    expect(toastError).toHaveBeenCalledWith("errors.generic")
  })

  const openSettingsPopover = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByLabelText("voiceSettings"))
  }

  // Dictation is Web Speech, which always records from the system default
  // input; only live voice honours a picked device.
  it("leaves the microphone picker out while live voice is off", async () => {
    const user = userEvent.setup()
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    await openSettingsPopover(user)
    expect(screen.queryByTestId("voice-settings-microphone")).not.toBeInTheDocument()
    expect(screen.queryByTestId("mic-trigger")).not.toBeInTheDocument()
    expect(screen.getByText("languageLabel")).toBeInTheDocument()
  })

  it("offers the microphone picker, and says what it drives, with live voice on", async () => {
    const user = userEvent.setup()
    mockSettings = { liveVoice: { enabled: true } }
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    await openSettingsPopover(user)
    expect(screen.getByTestId("voice-settings-microphone")).toHaveTextContent("microphoneLiveOnly")
    expect(screen.getByTestId("mic-trigger")).toBeInTheDocument()
  })

  it("offers an explicit grant-access button when permission has not been granted", async () => {
    const user = userEvent.setup()
    mockSettings = { liveVoice: { enabled: true } }
    micPermission.state = "prompt"
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    await openSettingsPopover(user)
    expect(screen.getByTestId("mic-request-access")).toHaveTextContent("grantMicAccess")
  })

  it("shows a denied hint instead of the grant button when permission is denied", async () => {
    const user = userEvent.setup()
    mockSettings = { liveVoice: { enabled: true } }
    micPermission.state = "denied"
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    await openSettingsPopover(user)
    expect(screen.queryByTestId("mic-request-access")).not.toBeInTheDocument()
    expect(screen.getByText("micPermissionDenied")).toBeInTheDocument()
  })

  it("hides the grant button once devices are labelled (permission granted)", async () => {
    const user = userEvent.setup()
    mockSettings = { liveVoice: { enabled: true } }
    micPermission.state = "granted"
    micDevices.push({
      deviceId: "abc",
      groupId: "g",
      kind: "audioinput",
      label: "Built-in Microphone",
      toJSON: () => ({}),
    } as MediaDeviceInfo)
    renderWithTooltipProvider(<VoiceControls onTranscription={() => {}} />)
    await openSettingsPopover(user)
    expect(screen.queryByTestId("mic-request-access")).not.toBeInTheDocument()
  })
})

/**
 * The real `SpeechInput` (the module above is mocked for `VoiceControls`):
 * its recognizer lifecycle decides whether the composer can be stranded in a
 * "listening" state it cannot leave.
 */
describe("SpeechInput recognizer lifecycle", () => {
  const { SpeechInput: RealSpeechInput } = jest.requireActual<
    typeof import("@/components/ai-elements/speech-input")
  >("@/components/ai-elements/speech-input")

  class FakeRecognition extends EventTarget {
    static instances: FakeRecognition[] = []
    continuous = false
    interimResults = false
    lang = ""
    active = false
    starts = 0
    stops = 0
    aborts = 0
    onstart = null
    onend = null
    onresult = null
    onerror = null
    constructor() {
      super()
      FakeRecognition.instances.push(this)
    }
    start() {
      this.starts++
      this.active = true
      this.dispatchEvent(new Event("start"))
    }
    stop() {
      this.stops++
      this.finish()
    }
    abort() {
      this.aborts++
      this.finish()
    }
    /** Real engines report `end` asynchronously after stop/abort. */
    private finish() {
      if (!this.active) return
      this.active = false
      queueMicrotask(() => this.dispatchEvent(new Event("end")))
    }
    emitFinal(transcript: string) {
      const event = new Event("result")
      const result = Object.assign([{ transcript, confidence: 1 }], { isFinal: true })
      Object.assign(event, { resultIndex: 0, results: [result] })
      this.dispatchEvent(event)
    }
  }

  const win = window as unknown as Record<string, unknown>

  beforeEach(() => {
    FakeRecognition.instances = []
    win.SpeechRecognition = FakeRecognition
  })

  afterEach(() => {
    delete win.SpeechRecognition
    delete win.MediaRecorder
  })

  function renderInput(props: Partial<React.ComponentProps<typeof RealSpeechInput>> = {}) {
    const onListeningChange = jest.fn()
    const onTranscriptionChange = jest.fn()
    const view = render(
      <RealSpeechInput
        lang="en-US"
        onListeningChange={onListeningChange}
        onTranscriptionChange={onTranscriptionChange}
        {...props}
      />
    )
    const rerender = (next: Partial<React.ComponentProps<typeof RealSpeechInput>>) =>
      view.rerender(
        <RealSpeechInput
          lang="en-US"
          onListeningChange={onListeningChange}
          onTranscriptionChange={onTranscriptionChange}
          {...props}
          {...next}
        />
      )
    return { onListeningChange, onTranscriptionChange, rerender, unmount: view.unmount }
  }

  it("replaces interim hypotheses, commits each final once and ends only on success", async () => {
    const onInterimChange = jest.fn()
    const onDictationEnd = jest.fn()
    const { onTranscriptionChange, rerender } = renderInput({ onInterimChange, onDictationEnd })
    const user = userEvent.setup()
    await user.click(screen.getByRole("button"))
    const [recognition] = FakeRecognition.instances
    const emit = (...segments: [string, boolean][]) =>
      act(() => {
        const results = segments.map(([transcript, isFinal]) =>
          Object.assign([{ transcript }], { isFinal })
        )
        recognition.dispatchEvent(Object.assign(new Event("result"), { resultIndex: 0, results }))
      })
    emit(["hello", false])
    expect(onInterimChange).toHaveBeenLastCalledWith("hello")
    expect(onTranscriptionChange).not.toHaveBeenCalled()
    emit(["hi", true], ["a", false])
    emit(["hi", true], ["again", false])
    expect(onInterimChange).toHaveBeenLastCalledWith("again")
    expect(onTranscriptionChange).toHaveBeenCalledTimes(1)
    emit(["hi", true], ["again", true])
    expect(onInterimChange).toHaveBeenLastCalledWith("")
    expect(onTranscriptionChange).toHaveBeenLastCalledWith("again")
    await user.click(screen.getByRole("button"))
    expect(onDictationEnd).toHaveBeenCalledTimes(1)
    await user.click(screen.getByRole("button"))
    act(() => recognition.emitFinal("new session"))
    expect(onTranscriptionChange).toHaveBeenLastCalledWith("new session")
    await act(async () => rerender({ disabled: true }))
    expect(onDictationEnd).toHaveBeenCalledTimes(1)
  })

  it("cancels a pending browser start when the shortcut is pressed again", async () => {
    const { onListeningChange } = renderInput()
    const [rec] = FakeRecognition.instances
    rec.start = () => {
      rec.starts++
      rec.active = true
    }
    const user = userEvent.setup()
    await user.click(screen.getByRole("button"))
    await user.click(screen.getByRole("button"))
    expect(rec.aborts).toBe(1)
    expect(onListeningChange).toHaveBeenCalledWith(false)
    act(() => rec.dispatchEvent(new Event("start")))
    expect(onListeningChange).not.toHaveBeenCalledWith(true)
    expect(onListeningChange).toHaveBeenCalledTimes(1)
  })

  it("resets listening when the language changes mid-dictation, so the next click starts", async () => {
    const user = userEvent.setup()
    const { onListeningChange, rerender } = renderInput()
    await user.click(screen.getByRole("button"))
    expect(screen.getByRole("button")).toHaveAttribute("data-listening", "true")

    await act(async () => rerender({ lang: "zh-CN" }))
    const [previous, current] = FakeRecognition.instances
    expect(previous.aborts).toBe(1)
    expect(current.lang).toBe("zh-CN")
    expect(screen.getByRole("button")).not.toHaveAttribute("data-listening")
    expect(onListeningChange).toHaveBeenLastCalledWith(false)

    await user.click(screen.getByRole("button"))
    expect(current.starts).toBe(1)
    expect(current.stops).toBe(0)
  })

  it("stops recognition when disabled mid-dictation and drops its late results", async () => {
    const user = userEvent.setup()
    const { onListeningChange, onTranscriptionChange, rerender } = renderInput()
    await user.click(screen.getByRole("button"))
    const [recognition] = FakeRecognition.instances

    await act(async () => rerender({ disabled: true }))
    expect(recognition.aborts).toBe(1)
    expect(screen.getByRole("button")).not.toHaveAttribute("data-listening")
    expect(onListeningChange).toHaveBeenLastCalledWith(false)

    act(() => recognition.emitFinal("late words"))
    expect(onTranscriptionChange).not.toHaveBeenCalled()

    await act(async () => rerender({ disabled: false }))
    await user.click(screen.getByRole("button"))
    expect(recognition.starts).toBe(2)
    act(() => recognition.emitFinal("fresh words"))
    expect(onTranscriptionChange).toHaveBeenCalledWith("fresh words")
  })

  it.each(["disable", "unmount"])("discards a recording stopped by %s", async (reason) => {
    delete win.SpeechRecognition
    const track = { stop: jest.fn() }
    const stream = { getTracks: () => [track] }
    const getUserMedia = jest.fn(async () => stream)
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: { getUserMedia },
    })
    class FakeRecorder extends EventTarget {
      static last: FakeRecorder | null = null
      state = "inactive"
      constructor() {
        super()
        FakeRecorder.last = this
      }
      start() {
        this.state = "recording"
      }
      stop() {
        this.state = "inactive"
        const data = new Event("dataavailable")
        Object.assign(data, { data: new Blob(["pcm"]) })
        this.dispatchEvent(data)
        this.dispatchEvent(new Event("stop"))
      }
    }
    win.MediaRecorder = FakeRecorder
    const onAudioRecorded = jest.fn(async () => "transcript")
    const user = userEvent.setup()
    const { onListeningChange, onTranscriptionChange, rerender, unmount } = renderInput({
      onAudioRecorded,
    })
    await user.click(screen.getByRole("button"))
    expect(FakeRecorder.last?.state).toBe("recording")

    if (reason === "unmount") unmount()
    else await act(async () => rerender({ disabled: true }))
    expect(FakeRecorder.last?.state).toBe("inactive")
    expect(track.stop).toHaveBeenCalled()
    expect(onAudioRecorded).not.toHaveBeenCalled()
    expect(onTranscriptionChange).not.toHaveBeenCalled()
    if (reason === "disable") expect(onListeningChange).toHaveBeenLastCalledWith(false)
    else expect(onListeningChange).toHaveBeenCalledTimes(1)
    delete (navigator as unknown as Record<string, unknown>).mediaDevices
  })

  it("aborts a late SpeechRecognition start event if the control was disabled while starting (AV25)", async () => {
    // Recognizer whose start() does NOT synchronously fire `start` (browser async start).
    class DelayedStartRecognition extends EventTarget {
      static last: DelayedStartRecognition | null = null
      continuous = false
      interimResults = false
      lang = ""
      starts = 0
      aborts = 0
      constructor() {
        super()
        DelayedStartRecognition.last = this
      }
      start() {
        this.starts += 1
      }
      stop() {}
      abort() {
        this.aborts += 1
      }
    }
    win.SpeechRecognition = DelayedStartRecognition
    const user = userEvent.setup()
    const { onListeningChange, rerender } = renderInput()

    // Click to start dictation, then disable BEFORE the browser fires `start`.
    await user.click(screen.getByRole("button"))
    const rec = DelayedStartRecognition.last!
    expect(rec.starts).toBe(1)

    await act(async () => rerender({ disabled: true }))
    expect(rec.aborts).toBe(1)
    expect(onListeningChange).toHaveBeenCalledWith(false)

    // Now the late `start` event arrives from the browser — must abort again and never enter listening.
    act(() => {
      rec.dispatchEvent(new Event("start"))
    })
    expect(rec.aborts).toBe(2)
    expect(screen.getByRole("button")).not.toHaveAttribute("data-listening")
    expect(onListeningChange).not.toHaveBeenCalledWith(true)
  })
})

describe("VoiceControls — Live Voice microphone mutual exclusion (BV05)", () => {
  it("forwards ComposerSessionProvider sessionId into LiveVoiceDialog (LV1)", async () => {
    liveVoiceDialogPropsMock.mockClear()
    const { VoiceControls } = await import("./voice-controls")
    const { ComposerSessionProvider } = await import("./composer-session-context")
    const { TooltipProvider } = await import("@/components/ui/tooltip")

    render(
      <TooltipProvider>
        <ComposerSessionProvider value="pane-session-2">
          <VoiceControls onTranscription={jest.fn()} />
        </ComposerSessionProvider>
      </TooltipProvider>
    )

    expect(liveVoiceDialogPropsMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "pane-session-2" })
    )
  })

  it("disables SpeechInput while Live Voice holds audio focus", async () => {
    const { __resetLiveVoiceFocusForTests, acquireLiveVoiceFocus } =
      await import("@/lib/runtime/audio-focus")
    __resetLiveVoiceFocusForTests()
    const { VoiceControls } = await import("./voice-controls")
    const { TooltipProvider } = await import("@/components/ui/tooltip")

    render(
      <TooltipProvider>
        <VoiceControls onTranscription={jest.fn()} />
      </TooltipProvider>
    )
    const btn = screen.getByTestId("speech-input")
    expect(btn).not.toBeDisabled()

    let release: (() => void) | undefined
    act(() => {
      release = acquireLiveVoiceFocus("live-voice:bv05")
    })
    expect(btn).toBeDisabled()

    act(() => {
      release?.()
    })
    expect(btn).not.toBeDisabled()
    __resetLiveVoiceFocusForTests()
  })
})
