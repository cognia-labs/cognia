/**
 * @jest-environment jsdom
 */
import React from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { TooltipProvider } from "@/components/ui/tooltip"
import { __resetLiveVoiceFocusForTests, isLiveVoiceFocusActive } from "@/lib/runtime/audio-focus"
import type { LiveVoiceState } from "@/lib/voice/live/reducer"

const startMock = jest.fn()
const stopMock = jest.fn()
const muteMock = jest.fn()
const setDeviceMock = jest.fn()
const setOutputDeviceMock = jest.fn()
const retryMock = jest.fn()
const setTurnModeMock = jest.fn()
const beginPushToTalkMock = jest.fn()
const endPushToTalkMock = jest.fn()
const cancelPushToTalkMock = jest.fn()
const setInterruptionModeMock = jest.fn()
const resumeInterruptedReplyMock = jest.fn()
const dismissInterruptedReplyMock = jest.fn()
const sendTextMessageMock = jest.fn()
const resumeFromLifecycleMock = jest.fn()
const setTurnControlPrefsMock = jest.fn()
const cancelSessionStreamMock = jest.fn()
const waitUntilReadyMock = jest.fn()
const waitUntilFirstAudioFrameMock = jest.fn()
const resolveSessionMock = jest.fn()
const preflightMicrophoneMock = jest.fn()
const toastErrorMock = jest.fn()
const toastSuccessMock = jest.fn()
const submitVoiceDelegationMock = jest.fn()
const cancelVoiceDelegationMock = jest.fn()
const listSessionVoiceDelegationsMock = jest.fn()
const loadQuotableSessionMessagesMock = jest.fn()
const prepareLiveVoiceImageAttachmentMock = jest.fn()
const screenLiveVoiceTextMock = jest.fn((text: string) =>
  text.includes("@") ? "Email me at [EMAIL_1]" : text
)

const IDLE: LiveVoiceState = { phase: "idle", turns: [], assistantDraft: "", muted: false }

const buildBindingsMock = jest.fn()
const persistTurnsMock = jest.fn()
const persistAppendMock = jest.fn()
const persistFlushMock = jest.fn()
const persistDisposeMock = jest.fn()
const archiveBlankChatMock = jest.fn()
const persisterOptionsMock = jest.fn()
/** Replaces the real candidate selection when a test needs specific capabilities. */
let candidatesOverride: unknown[] | undefined
const saveSettingsMock = jest.fn()
const ensureProviderKeysMock = jest.fn()
const stopTTSMock = jest.fn()
const upsertSessionMessagesMock = jest.fn()
const setActiveSessionMock = jest.fn()
/** The chat session the composer is mounted in; `undefined` = scratch pane. */
let currentSessionId: string | undefined = "chat-1"
let currentChatStatus: "idle" | "streaming" | "awaiting_approval" | "error" = "idle"
let currentSessions: Record<
  string,
  { status: "idle" | "streaming" | "awaiting_approval" | "error" }
> = {}
let currentLiveVoiceEnabled = true
let currentDeployments = [{ id: "d1", provider: "openai", region: "global", enabled: true }]
let currentProviderKeys: Record<string, string> = { openai: "sk-user", xai: "xai-user" }
let currentSelectedMicId: string | undefined = "mic-1"
let currentToolRecords: unknown[] = []

/** Drives the controller's external store the way the real one does. */
let currentState: LiveVoiceState = IDLE
let notify: (() => void) | undefined

function publish(next: Partial<LiveVoiceState>) {
  currentState = { ...currentState, ...next }
  notify?.()
}

// `createInitialLiveVoiceState` too: `lib/voice/live/reducer` re-exports it from
// here, so mocking only the screen function leaves the hook's idle snapshot
// undefined and the suite fails at import time.
jest.mock("@/lib/voice/live/reducer", () => {
  const actual = jest.requireActual("@/lib/voice/live/reducer")
  return {
    ...actual,
    screenLiveVoiceText: (text: string) => screenLiveVoiceTextMock(text),
  }
})

jest.mock("@/lib/voice/live/capture", () => ({
  preflightMicrophone: (...args: unknown[]) => preflightMicrophoneMock(...args),
}))

jest.mock("@/lib/voice/live/controller", () => ({
  createLiveVoiceController: jest.fn(() => ({
    subscribe: (listener: () => void) => {
      notify = listener
      return () => {
        notify = undefined
      }
    },
    getSnapshot: () => currentState,
    subscribeInputLevel: () => () => {},
    getInputLevelSnapshot: () => 0.4,
    getToolRecords: () => currentToolRecords,
    start: startMock,
    waitUntilReady: waitUntilReadyMock,
    waitUntilFirstAudioFrame: waitUntilFirstAudioFrameMock,
    stop: stopMock,
    setMuted: muteMock,
    setDevice: setDeviceMock,
    setOutputDevice: setOutputDeviceMock,
    retry: retryMock,
    setTurnMode: setTurnModeMock,
    beginPushToTalk: beginPushToTalkMock,
    endPushToTalk: endPushToTalkMock,
    cancelPushToTalk: cancelPushToTalkMock,
    setInterruptionMode: setInterruptionModeMock,
    resumeInterruptedReply: resumeInterruptedReplyMock,
    dismissInterruptedReply: dismissInterruptedReplyMock,
    sendTextMessage: sendTextMessageMock,
    resumeFromLifecycle: resumeFromLifecycleMock,
  })),
}))

jest.mock("@/lib/voice/live/delegation", () => ({
  submitVoiceDelegation: (...args: unknown[]) => submitVoiceDelegationMock(...args),
  cancelVoiceDelegation: (...args: unknown[]) => cancelVoiceDelegationMock(...args),
  listSessionVoiceDelegations: (...args: unknown[]) => listSessionVoiceDelegationsMock(...args),
}))

let mixedInputRefused = false
jest.mock("@/lib/voice/live/mixed-input", () => {
  const actual = jest.requireActual("@/lib/voice/live/mixed-input")
  return {
    ...actual,
    composeLiveVoiceMixedPrompt: (options: unknown) =>
      mixedInputRefused ? { kind: "refused" } : actual.composeLiveVoiceMixedPrompt(options),
    loadQuotableSessionMessages: (...args: unknown[]) => loadQuotableSessionMessagesMock(...args),
    prepareLiveVoiceImageAttachment: (...args: unknown[]) =>
      prepareLiveVoiceImageAttachmentMock(...args),
  }
})

// `LiveVoiceUnavailableError` must be the real class — the dialog branches on
// `instanceof`, and a stub would silently take the generic error path.
jest.mock("@/lib/voice/live/session", () => {
  const actual = jest.requireActual("@/lib/voice/live/session")
  return {
    ...actual,
    resolveLiveVoiceSession: (...args: unknown[]) => resolveSessionMock(...args),
    selectLiveVoiceCandidates: (...args: unknown[]) =>
      candidatesOverride ?? actual.selectLiveVoiceCandidates(...args),
  }
})

jest.mock("@/lib/platform/detect", () => ({ isTauri: () => true }))

jest.mock("@/stores/chat/chat-store", () => ({
  useChatStore: Object.assign(
    (selector: (state: Record<string, unknown>) => unknown) =>
      selector({
        activeSessionId: currentSessionId,
        status: currentChatStatus,
        sessions: currentSessions,
        upsertSessionMessages: upsertSessionMessagesMock,
        setActiveSession: setActiveSessionMock,
      }),
    {
      getState: () => ({
        activeSessionId: currentSessionId,
        sessions: currentSessions,
        upsertSessionMessages: upsertSessionMessagesMock,
        setActiveSession: setActiveSessionMock,
      }),
    }
  ),
}))

jest.mock("@/lib/tts/tts-orchestrator", () => ({
  ttsOrchestrator: { stop: (...args: unknown[]) => stopTTSMock(...args) },
}))

jest.mock("@/lib/voice/live/runtime-bindings", () => ({
  buildLiveVoiceRuntimeBindings: (...args: unknown[]) => buildBindingsMock(...args),
}))

jest.mock("@/lib/voice/live/persist-turns", () => ({
  archiveBlankChatLiveVoiceCall: (...args: unknown[]) => archiveBlankChatMock(...args),
  createLiveVoiceTurnPersister: (options: Record<string, unknown>) => {
    persisterOptionsMock(options)
    return {
      hasUnsavedChanges: false,
      isInvalidated: false,
      dispose: () => persistDisposeMock(options),
      append: async (turns: unknown, toolRecords: unknown) => {
        persistAppendMock(turns, toolRecords)
        return []
      },
      flush: async (turns: unknown, toolRecords: unknown) => {
        persistFlushMock(turns, toolRecords)
        if (
          Array.isArray(turns) &&
          turns.length === 0 &&
          Array.isArray(toolRecords) &&
          toolRecords.length === 0
        ) {
          return []
        }
        const written = await persistTurnsMock({ ...options, turns, toolRecords })
        ;(options.onPersisted as ((messages: unknown[]) => void) | undefined)?.(written)
        return written
      },
    }
  },
}))

jest.mock("@/lib/speech/settings", () => ({
  useSpeechSettingsView: (selector: (settings: Record<string, unknown>) => unknown) =>
    selector({
      selectedMicId: currentSelectedMicId,
      agentPermissions: { toolRules: { search_notes: "allow" } },
      alwaysAllowTools: ["web_search"],
      liveVoice: {
        enabled: currentLiveVoiceEnabled,
        region: "global",
        fallbackEnabled: true,
        maxCandidates: 3,
        connectTimeoutMs: 10_000,
        historyTurnLimit: 12,
        historyCharacterLimit: 16_000,
        instructions: "be brief",
        deployments: currentDeployments,
      },
    }),
  speechSettingsView: { update: (patch: unknown) => saveSettingsMock(patch) },
  getLiveVoiceTurnControlPrefs: () => ({
    turnMode: "vad" as const,
    interruptionMode: "immediate" as const,
  }),
  setLiveVoiceTurnControlPrefs: (patch: unknown) => setTurnControlPrefsMock(patch),
}))

jest.mock("@/lib/speech/provider-keys", () => ({
  useSpeechProviderKeys: (selector: (keys: Record<string, string>) => unknown) =>
    selector(currentProviderKeys),
  ensureSpeechProviderKeys: () => ensureProviderKeysMock(),
}))

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
  },
}))

jest.mock("@/components/ai-elements/persona", () => ({
  Persona: ({ state, onLoadError }: { state: string; onLoadError?: (error: unknown) => void }) => (
    <button
      data-testid="live-voice-persona"
      data-state={state}
      onClick={() => onLoadError?.(new Error("webgl unavailable"))}
      type="button"
    />
  ),
}))

import { LiveVoiceUnavailableError } from "@/lib/voice/live/session"

import { LiveVoiceDialog } from "./live-voice-dialog"

const RESOLVED = {
  session: {
    deploymentId: "d1",
    provider: "openai",
    region: "global",
    modelOrResource: "gpt-realtime-2.1",
    token: "ek",
    url: "wss://api.openai.com/v1/realtime",
    capabilities: { inputSampleRate: 24_000, outputSampleRate: 24_000 },
  },
  adapter: { specificationVersion: "v4" },
  sessionConfig: { instructions: "be brief", turnDetection: { type: "semantic-vad" } },
  voice: "marin",
}

function renderDialog(
  props: {
    onUserTranscript?: (text: string) => void
    onCancelSessionStream?: (sessionId: string) => void
  } = {}
) {
  return render(
    <TooltipProvider>
      <LiveVoiceDialog onCancelSessionStream={cancelSessionStreamMock} {...props} />
    </TooltipProvider>
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  window.localStorage.clear()
  __resetLiveVoiceFocusForTests()
  currentState = IDLE
  notify = undefined
  startMock.mockResolvedValue(undefined)
  stopMock.mockResolvedValue(undefined)
  setDeviceMock.mockResolvedValue(undefined)
  setOutputDeviceMock.mockResolvedValue(undefined)
  setTurnControlPrefsMock.mockResolvedValue({ turnMode: "vad", interruptionMode: "immediate" })
  cancelSessionStreamMock.mockResolvedValue(undefined)
  sendTextMessageMock.mockReturnValue(true)
  resumeInterruptedReplyMock.mockReturnValue(true)
  listSessionVoiceDelegationsMock.mockResolvedValue([])
  submitVoiceDelegationMock.mockResolvedValue({
    runId: "execution:delegation:voice:chat-1:c1:deadbeef",
    delegationId: "voice:chat-1:c1:deadbeef",
    sessionId: "chat-1",
    summary: "Run tests",
    status: "running",
    createdAt: 1000,
    created: true,
    dispatchedToChat: true,
  })
  cancelVoiceDelegationMock.mockResolvedValue(undefined)
  loadQuotableSessionMessagesMock.mockResolvedValue([])
  prepareLiveVoiceImageAttachmentMock.mockResolvedValue({
    file: new File(["img"], "chart.png", { type: "image/png" }),
    filename: "chart.png",
    mimeType: "image/png",
    extractedText: "Q4 revenue: $1.2M",
  })
  resolveSessionMock.mockResolvedValue(RESOLVED)
  waitUntilReadyMock.mockResolvedValue(undefined)
  waitUntilFirstAudioFrameMock.mockResolvedValue(undefined)
  preflightMicrophoneMock.mockResolvedValue({
    getTracks: () => [{ stop: jest.fn() }],
    getAudioTracks: () => [{ enabled: true, stop: jest.fn() }],
  })
  saveSettingsMock.mockResolvedValue(undefined)
  currentSessionId = "chat-1"
  currentChatStatus = "idle"
  currentSessions = {}
  currentLiveVoiceEnabled = true
  currentSelectedMicId = "mic-1"
  currentToolRecords = []
  currentDeployments = [{ id: "d1", provider: "openai", region: "global", enabled: true }]
  currentProviderKeys = { openai: "sk-user", xai: "xai-user" }
  buildBindingsMock.mockResolvedValue({
    droppedTools: [],
    historyUnavailable: false,
    toolsUnavailable: false,
  })
  persistTurnsMock.mockResolvedValue([])
  persistAppendMock.mockImplementation(() => undefined)
  archiveBlankChatMock.mockResolvedValue("blank-session-1")
  candidatesOverride = undefined
})

describe("LiveVoiceDialog — starting a session", () => {
  it("is hidden when the live voice master switch is off", () => {
    currentLiveVoiceEnabled = false
    renderDialog()
    expect(screen.queryByLabelText("startLive")).not.toBeInTheDocument()
  })

  it("shows a disabled trigger with a setup hint when no provider is configured", async () => {
    currentDeployments = []
    const user = userEvent.setup()
    renderDialog()

    const trigger = screen.getByLabelText("startLive")
    expect(trigger).toBeDisabled()
    await user.hover(trigger)
    expect(await screen.findByText("errors.noDeployments")).toBeInTheDocument()
  })

  it("loads credentials and disables an otherwise eligible provider without one", async () => {
    currentProviderKeys = {}
    const user = userEvent.setup()
    renderDialog()

    expect(ensureProviderKeysMock).toHaveBeenCalledTimes(1)
    const trigger = screen.getByLabelText("startLive")
    expect(trigger).toBeDisabled()
    await user.hover(trigger)
    expect(await screen.findByText("errors.missingCredential")).toBeInTheDocument()
  })

  it("skips keyless candidates before applying maxCandidates when fallback is enabled (LV3)", () => {
    currentDeployments = [
      { id: "d1", provider: "openai", region: "global", enabled: true },
      { id: "d2", provider: "xai", region: "global", enabled: true },
    ]
    currentProviderKeys = { xai: "xai-user" }
    renderDialog()

    expect(screen.getByLabelText("startLive")).not.toBeDisabled()
  })

  it.each(["streaming", "awaiting_approval"] as const)(
    "keeps live voice available concurrently while text chat is %s (PG1)",
    (status) => {
      currentChatStatus = status
      renderDialog()
      expect(screen.getByLabelText("startLive")).not.toBeDisabled()
    }
  )

  it("stops application TTS immediately before opening microphone capture", async () => {
    const order: string[] = []
    stopTTSMock.mockImplementationOnce(() => order.push("tts"))
    preflightMicrophoneMock.mockImplementationOnce(async () => {
      order.push("microphone")
      return { getTracks: () => [], getAudioTracks: () => [] }
    })
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(order.slice(0, 2)).toEqual(["tts", "microphone"])
  })

  it("does not initialize a controller or mint a token when microphone access fails", async () => {
    preflightMicrophoneMock.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(await screen.findByRole("alert")).toBeInTheDocument()
    expect(resolveSessionMock).not.toHaveBeenCalled()
    expect(
      jest.requireMock("@/lib/voice/live/controller").createLiveVoiceController
    ).not.toHaveBeenCalled()
  })

  it("settles microphone permission before minting a provider token", async () => {
    const order: string[] = []
    preflightMicrophoneMock.mockImplementationOnce(async () => {
      order.push("microphone")
      return { getTracks: () => [], getAudioTracks: () => [] }
    })
    resolveSessionMock.mockImplementationOnce(async () => {
      order.push("mint")
      return RESOLVED
    })
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(order).toEqual(["microphone", "mint"])
  })

  it("falls back after readiness failure while reusing the preflight microphone", async () => {
    currentProviderKeys.google = "google-user"
    currentDeployments = [
      { id: "d1", provider: "openai", region: "global", enabled: true },
      { id: "d2", provider: "google", region: "global", enabled: true },
    ]
    const googleResolved = {
      ...RESOLVED,
      session: { ...RESOLVED.session, deploymentId: "d2", provider: "google" },
      sessionConfig: { turnDetection: { type: "server-vad" } },
    }
    resolveSessionMock.mockResolvedValueOnce(RESOLVED).mockResolvedValueOnce(googleResolved)
    waitUntilReadyMock.mockRejectedValueOnce(new Error("readiness timeout"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(resolveSessionMock).toHaveBeenCalledTimes(2)
    expect(startMock).toHaveBeenCalledTimes(2)
    expect(preflightMicrophoneMock).toHaveBeenCalledTimes(1)
  })

  it("falls back after readiness when the provider drops before the first audio frame", async () => {
    currentProviderKeys.google = "google-user"
    currentDeployments = [
      { id: "d1", provider: "openai", region: "global", enabled: true },
      { id: "d2", provider: "google", region: "global", enabled: true },
    ]
    const googleResolved = {
      ...RESOLVED,
      session: { ...RESOLVED.session, deploymentId: "d2", provider: "google" },
      sessionConfig: { turnDetection: { type: "server-vad" } },
    }
    resolveSessionMock.mockResolvedValueOnce(RESOLVED).mockResolvedValueOnce(googleResolved)
    waitUntilFirstAudioFrameMock.mockRejectedValueOnce(new Error("connection lost"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(resolveSessionMock).toHaveBeenCalledTimes(2)
    expect(startMock).toHaveBeenCalledTimes(2)
    expect(preflightMicrophoneMock).toHaveBeenCalledTimes(2)
  })

  it("resolves a session from settings and opens the dialog", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(resolveSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        instructions: "be brief",
        settings: expect.objectContaining({ enabled: true, region: "global" }),
      })
    )
    expect(startMock).toHaveBeenCalled()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("passes only the BYOK keys of providers that can use one", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(resolveSessionMock.mock.calls[0][0].apiKeys).toEqual({
      openai: "sk-user",
      google: undefined,
      xai: "xai-user",
    })
  })

  it("hands the controller the exact minted config and minting adapter", async () => {
    const { createLiveVoiceController } = jest.requireMock("@/lib/voice/live/controller")
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(createLiveVoiceController).toHaveBeenCalledWith(
      expect.objectContaining({
        session: RESOLVED.session,
        adapter: RESOLVED.adapter,
        sessionConfig: RESOLVED.sessionConfig,
        deviceId: "mic-1",
        initialStream: expect.any(Object),
        connectTimeoutMs: 10_000,
      })
    )
  })

  it("ignores a re-entrant start while a session is live", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    // fireEvent rather than userEvent: the open modal puts `pointer-events:
    // none` on everything behind it, so a real second click cannot reach the
    // trigger at all. This asserts the controller-ref guard itself.
    await act(async () => {
      fireEvent.click(screen.getByLabelText("startLive"))
    })

    expect(resolveSessionMock).toHaveBeenCalledTimes(1)
  })

  it("does nothing at all when disabled", async () => {
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <LiveVoiceDialog disabled />
      </TooltipProvider>
    )

    await user.click(screen.getByLabelText("startLive"))

    expect(resolveSessionMock).not.toHaveBeenCalled()
  })

  it("cancels an in-flight start when the dialog closes", async () => {
    currentDeployments = [
      { id: "d1", provider: "openai", region: "global", enabled: true },
      { id: "d2", provider: "google", region: "global", enabled: true },
    ]
    let releaseReady: (() => void) | undefined
    waitUntilReadyMock.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseReady = resolve
      })
    )
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    await waitFor(() => expect(startMock).toHaveBeenCalledTimes(1))
    expect(screen.getByLabelText("selectMicrophone")).toBeDisabled()
    await user.click(screen.getByLabelText("end"))
    await act(async () => releaseReady?.())

    await waitFor(() => expect(stopMock).toHaveBeenCalled())
    expect(resolveSessionMock).toHaveBeenCalledTimes(1)
    expect(startMock).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
  })

  it("stops a preflight stream that resolves after the dialog closes", async () => {
    let releasePreflight: ((stream: unknown) => void) | undefined
    const stop = jest.fn()
    preflightMicrophoneMock.mockReturnValueOnce(
      new Promise((resolve) => {
        releasePreflight = resolve
      })
    )
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    await user.click(screen.getByLabelText("end"))
    await act(async () =>
      releasePreflight?.({
        getTracks: () => [{ stop }],
        getAudioTracks: () => [{ enabled: true, stop }],
      })
    )

    await waitFor(() => expect(stop).toHaveBeenCalled())
    expect(resolveSessionMock).not.toHaveBeenCalled()
    expect(startMock).not.toHaveBeenCalled()
  })
})

describe("LiveVoiceDialog — start failures", () => {
  it.each([
    ["disabled", "errors.disabled"],
    ["no-deployments", "errors.noDeployments"],
    ["none-eligible", "errors.noneEligible"],
  ])("explains an unavailable reason (%s) instead of a generic failure", async (reason, key) => {
    resolveSessionMock.mockRejectedValue(new LiveVoiceUnavailableError(reason as "disabled"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(toastErrorMock).toHaveBeenCalledWith(key)
    expect(await screen.findByRole("alert")).toHaveTextContent(key)
  })

  it("reports a mint failure distinctly from a misconfiguration", async () => {
    resolveSessionMock.mockRejectedValue(new Error("every candidate refused"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(toastErrorMock).toHaveBeenCalledWith("errors.codes.provider")
  })

  it("lets the user close and retry after a failed start", async () => {
    // A half-built controller left in the ref would make the retry a silent
    // no-op with the dialog stuck showing the previous error.
    resolveSessionMock.mockRejectedValueOnce(new Error("transient"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    await user.click(screen.getByLabelText("end"))
    await user.click(screen.getByLabelText("startLive"))

    expect(resolveSessionMock).toHaveBeenCalledTimes(2)
    expect(startMock).toHaveBeenCalledTimes(1)
  })

  it("clears the previous error when a retry begins", async () => {
    resolveSessionMock.mockRejectedValueOnce(new LiveVoiceUnavailableError("no-deployments"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    expect(await screen.findByRole("alert")).toHaveTextContent("errors.noDeployments")

    await user.click(screen.getByLabelText("end"))
    await user.click(screen.getByLabelText("startLive"))

    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("tears down a controller whose start throws", async () => {
    startMock.mockRejectedValue(new Error("microphone denied"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(stopMock).toHaveBeenCalled()
    expect(toastErrorMock).toHaveBeenCalledWith("errors.codes.devicePermission")
  })

  it("offers an in-place retry after a retryable initial failure", async () => {
    resolveSessionMock.mockRejectedValueOnce(new Error("network down"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    await user.click(await screen.findByRole("button", { name: "retry" }))

    expect(resolveSessionMock).toHaveBeenCalledTimes(2)
    expect(startMock).toHaveBeenCalledTimes(1)
  })

  it("releases the retained preflight stream when every candidate fails", async () => {
    const stop = jest.fn()
    preflightMicrophoneMock.mockResolvedValueOnce({
      getTracks: () => [{ stop }],
      getAudioTracks: () => [{ enabled: true, stop }],
    })
    resolveSessionMock.mockRejectedValue(new Error("network down"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(stop).toHaveBeenCalled()
  })
})

describe("LiveVoiceDialog — live conversation", () => {
  it("announces reconnect progress and offers manual retry after exhaustion", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    act(() => {
      publish({ phase: "reconnecting", reconnect: { attempt: 2, maxAttempts: 3 } })
    })
    expect(screen.getByText("phases.reconnecting")).toBeInTheDocument()
    expect(screen.getByText("reconnectProgress")).toBeInTheDocument()

    act(() => {
      publish({
        phase: "error",
        reconnect: undefined,
        errorInfo: { code: "network", message: "offline", retryable: true },
      })
    })
    await user.click(screen.getByRole("button", { name: "retry" }))
    expect(retryMock).toHaveBeenCalled()
  })

  it("renders the independently throttled microphone level", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    expect(screen.getByRole("meter", { name: "inputLevel" })).toHaveAttribute("aria-valuenow", "40")
  })

  it("keeps the previous microphone when a hot switch fails", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: jest.fn().mockResolvedValue([
          { deviceId: "mic-1", groupId: "g", kind: "audioinput", label: "Built-in Mic" },
          { deviceId: "mic-2", groupId: "g", kind: "audioinput", label: "Studio Mic" },
        ]),
      },
    })
    setDeviceMock.mockRejectedValueOnce(new Error("device busy"))
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    await user.click(screen.getByLabelText("selectMicrophone"))
    await user.click(await screen.findByText("Studio Mic"))

    expect(setDeviceMock).toHaveBeenCalledWith("mic-2")
    expect(saveSettingsMock).not.toHaveBeenCalled()
    expect(toastErrorMock).toHaveBeenCalledWith("errors.deviceSwitchFailed")
  })

  it("switches and persists a newly selected microphone", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: jest.fn().mockResolvedValue([
          { deviceId: "mic-1", groupId: "g", kind: "audioinput", label: "Built-in Mic" },
          { deviceId: "mic-2", groupId: "g", kind: "audioinput", label: "Studio Mic" },
        ]),
      },
    })
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    await user.click(screen.getByLabelText("selectMicrophone"))
    await user.click(await screen.findByText("Studio Mic"))

    expect(setDeviceMock).toHaveBeenCalledWith("mic-2")
    expect(saveSettingsMock).toHaveBeenCalledWith({ selectedMicId: "mic-2" })
  })

  it("switches back to the previous microphone when saving the choice fails", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: jest.fn().mockResolvedValue([
          { deviceId: "mic-1", groupId: "g", kind: "audioinput", label: "Built-in Mic" },
          { deviceId: "mic-2", groupId: "g", kind: "audioinput", label: "Studio Mic" },
        ]),
      },
    })
    saveSettingsMock.mockRejectedValueOnce(new Error("settings unavailable"))
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    await user.click(screen.getByLabelText("selectMicrophone"))
    await user.click(await screen.findByText("Studio Mic"))

    await waitFor(() => expect(setDeviceMock.mock.calls).toEqual([["mic-2"], ["mic-1"]]))
    expect(toastErrorMock).toHaveBeenCalledWith("errors.deviceSwitchFailed")
  })

  it("keeps showing the live new microphone when rollback also fails", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: jest.fn().mockResolvedValue([
          { deviceId: "mic-1", groupId: "g", kind: "audioinput", label: "Built-in Mic" },
          { deviceId: "mic-2", groupId: "g", kind: "audioinput", label: "Studio Mic" },
        ]),
      },
    })
    setDeviceMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("old mic gone"))
    saveSettingsMock.mockRejectedValueOnce(new Error("settings unavailable"))
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    await user.click(screen.getByLabelText("selectMicrophone"))
    await user.click(await screen.findByText("Studio Mic"))

    await waitFor(() => expect(setDeviceMock).toHaveBeenCalledTimes(2))
    expect(screen.getByLabelText("selectMicrophone")).toHaveTextContent("Studio Mic")
    expect(toastErrorMock).toHaveBeenCalledWith("errors.deviceSwitchFailed")
  })

  it("syncs an externally changed microphone before applying another selection", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: jest.fn().mockResolvedValue([
          { deviceId: "mic-1", groupId: "g", kind: "audioinput", label: "Built-in Mic" },
          { deviceId: "mic-2", groupId: "g", kind: "audioinput", label: "Studio Mic" },
        ]),
      },
    })
    const user = userEvent.setup()
    const view = renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    currentSelectedMicId = "mic-2"
    view.rerender(
      <TooltipProvider>
        <LiveVoiceDialog />
      </TooltipProvider>
    )

    await user.click(screen.getByLabelText("selectMicrophone"))
    await user.click(await screen.findByText("Built-in Mic"))

    expect(setDeviceMock).toHaveBeenCalledWith("mic-1")
  })

  it("maps live phases to Persona states and falls back after a render failure", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    act(() => publish({ phase: "responding" }))
    const persona = screen.getByTestId("live-voice-persona")
    expect(persona).toHaveAttribute("data-state", "speaking")

    await user.click(persona)
    expect(screen.getByTestId("live-voice-persona-fallback")).toBeInTheDocument()
  })

  it("renders transcripts, preserves draft on hangup, and inserts selected text on explicit action (LV4)", async () => {
    const user = userEvent.setup()
    const onUserTranscript = jest.fn()
    renderDialog({ onUserTranscript })
    await user.click(screen.getByLabelText("startLive"))

    act(() => {
      publish({
        phase: "responding",
        assistantDraft: "Working…",
        turns: [{ id: "u1", role: "user", text: "Check the build" }],
      })
    })

    expect(await screen.findByText("Check the build")).toBeInTheDocument()
    expect(screen.getByText("Working…")).toBeInTheDocument()
    expect(onUserTranscript).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText("insertToDraft"))
    expect(onUserTranscript).toHaveBeenCalledWith("Check the build")

    onUserTranscript.mockClear()
    await user.click(screen.getByLabelText("end"))
    expect(onUserTranscript).not.toHaveBeenCalled()
  })

  it("inserts the final revision of a revised user turn when requested (LV4)", async () => {
    const user = userEvent.setup()
    const onUserTranscript = jest.fn()
    renderDialog({ onUserTranscript })
    await user.click(screen.getByLabelText("startLive"))

    act(() => {
      publish({ turns: [{ id: "1:u1", role: "user", text: "hello" }] })
    })
    act(() => {
      publish({
        turns: [
          { id: "1:u1", role: "user", text: "hello world" },
          { id: "1:a1", role: "assistant", text: "hi" },
          { id: "1:u2", role: "user", text: "and more" },
        ],
      })
    })
    expect(onUserTranscript).not.toHaveBeenCalled()

    const insertButtons = screen.getAllByLabelText("insertToDraft")
    await user.click(insertButtons[0])
    await user.click(insertButtons[2])

    expect(onUserTranscript.mock.calls).toEqual([["hello world"], ["and more"]])
  })

  it("screens a user transcript again before inserting it into the composer draft", async () => {
    // The transcript is model output, not the persona gated at mint time.
    const user = userEvent.setup()
    const onUserTranscript = jest.fn()
    renderDialog({ onUserTranscript })
    await user.click(screen.getByLabelText("startLive"))

    act(() => {
      publish({
        phase: "listening",
        turns: [{ id: "u-sensitive", role: "user", text: "Email me at alex@example.com" }],
      })
    })
    await user.click(screen.getByLabelText("insertToDraft"))

    expect(onUserTranscript).toHaveBeenCalledWith("Email me at [EMAIL_1]")
    expect(onUserTranscript).not.toHaveBeenCalledWith(expect.stringContaining("alex@example.com"))
  })

  it("surfaces a mid-session error", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    act(() => {
      publish({
        phase: "error",
        error: "socket closed",
        errorInfo: { code: "network", message: "socket closed", retryable: true },
      })
    })

    expect(await screen.findByRole("alert")).toHaveTextContent("errors.codes.network")
  })

  it("supports mute and ends the session when closed", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    await user.click(screen.getByLabelText("mute"))
    expect(muteMock).toHaveBeenCalledWith(true)

    act(() => {
      publish({ muted: true })
    })
    await user.click(screen.getByLabelText("unmute"))
    expect(muteMock).toHaveBeenLastCalledWith(false)

    await user.click(screen.getByLabelText("end"))
    expect(stopMock).toHaveBeenCalled()
  })

  it("disables mute while no controller exists", async () => {
    // The dialog stays open after a failed start; muting a session that never
    // opened would throw on a null ref.
    resolveSessionMock.mockRejectedValue(new Error("transient"))
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(screen.getByLabelText("mute")).toBeDisabled()
  })

  it("stops the session when the component unmounts mid-call", async () => {
    const user = userEvent.setup()
    const { unmount } = renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    unmount()

    expect(stopMock).toHaveBeenCalled()
  })
})

describe("LiveVoiceDialog — tools and context", () => {
  it("resolves tools and history for the active chat session", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(buildBindingsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chat-1",
        supportsTools: true,
        limits: { turnLimit: 12, characterLimit: 16_000 },
      })
    )
  })

  it("hands tools to a fallback provider that supports them after a tool-less one fails", async () => {
    // Doubao has no tool support; resolving the manifest from the FIRST
    // candidate's capabilities left Qwen without tools after the fallback.
    const base = {
      supportsServerVad: true,
      supportsBargeIn: true,
      supportsInputTranscript: true,
      supportsOutputTranscript: true,
      inputSampleRate: 16_000,
      outputSampleRate: 24_000,
      regions: ["cn"],
      transport: "relay",
    }
    candidatesOverride = [
      {
        deployment: { id: "doubao-1", provider: "doubao", region: "cn", enabled: true },
        capabilities: { ...base, supportsTools: false },
      },
      {
        deployment: { id: "qwen-1", provider: "qwen", region: "cn", enabled: true },
        capabilities: { ...base, supportsTools: true },
      },
    ]
    currentProviderKeys = { doubao: "host-key", qwen: "host-key" }
    const tools = [{ type: "function", name: "search_notes", parameters: {} }]
    const toolExecution = { sessionId: "chat-1", policy: {}, execute: jest.fn() }
    buildBindingsMock.mockResolvedValue({
      tools,
      toolExecution,
      droppedTools: [],
      historyUnavailable: false,
      toolsUnavailable: false,
    })
    resolveSessionMock
      .mockRejectedValueOnce(new Error("doubao refused"))
      .mockResolvedValueOnce(RESOLVED)
    const { createLiveVoiceController } = jest.requireMock("@/lib/voice/live/controller")
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(buildBindingsMock.mock.calls[0][0].supportsTools).toBe(true)
    expect(resolveSessionMock.mock.calls[0][0].tools).toBeUndefined()
    expect(resolveSessionMock.mock.calls[1][0].tools).toBe(tools)
    expect(createLiveVoiceController).toHaveBeenLastCalledWith(
      expect.objectContaining({ tools, toolExecution })
    )
  })

  it("tells the user what the call started without", async () => {
    buildBindingsMock.mockResolvedValue({
      droppedTools: [{ name: "bad name", pluginId: "p", reason: "invalid-name" }],
      historyUnavailable: true,
      toolsUnavailable: true,
    })
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(await screen.findByText("degraded.history")).toBeInTheDocument()
    expect(screen.getByText("degraded.tools")).toBeInTheDocument()
    expect(screen.getByText("degraded.droppedTools")).toBeInTheDocument()
  })

  it("shows no degradation notice for a fully provisioned call", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(screen.queryByText("degraded.history")).not.toBeInTheDocument()
    expect(screen.queryByText("degraded.tools")).not.toBeInTheDocument()
  })

  it("passes the user's tool permissions to the runtime", async () => {
    // Voice resolves permissions itself; handing it the wrong policy is how
    // "always allow" silently stops working.
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(buildBindingsMock.mock.calls[0][0].policy).toEqual({
      toolRules: { search_notes: "allow" },
      alwaysAllowTools: ["web_search"],
    })
  })

  it("hands the controller the tools, executor and conversation seed", async () => {
    const { createLiveVoiceController } = jest.requireMock("@/lib/voice/live/controller")
    const toolExecution = { sessionId: "chat-1", policy: {}, execute: jest.fn() }
    const tools = [{ type: "function", name: "search_notes", parameters: {} }]
    buildBindingsMock.mockResolvedValue({
      tools,
      toolExecution,
      contextTranscript: "User: who won",
      droppedTools: [],
    })
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(createLiveVoiceController).toHaveBeenCalledWith(
      expect.objectContaining({ tools, toolExecution, contextTranscript: "User: who won" })
    )
  })

  it("increments persistence when a tool record finishes without a new turn", async () => {
    const { createLiveVoiceController } = jest.requireMock("@/lib/voice/live/controller")
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    const record = {
      callId: "call-1",
      name: "search_notes",
      status: "completed",
      durationMs: 25,
    }
    const existingTurn = { id: "u1", role: "user" as const, text: "find it" }
    currentState = { ...currentState, turns: [existingTurn] }
    currentToolRecords = [record]

    await act(async () => {
      createLiveVoiceController.mock.calls[0][0].onToolRecord(record)
    })

    expect(persistAppendMock).toHaveBeenCalledWith([existingTurn], [record])
  })
})

describe("LiveVoiceDialog — archiving the conversation", () => {
  const TURNS = [
    { id: "item_1", role: "user" as const, text: "who won" },
    { id: "item_2", role: "assistant" as const, text: "the badgers" },
  ]

  it("writes the finished turns into the chat history", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ turns: TURNS }))

    await user.click(screen.getByLabelText("end"))

    expect(persistTurnsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chat-1",
        turns: TURNS,
        provenance: {
          provider: "openai",
          modelOrResource: "gpt-realtime-2.1",
          region: "global",
        },
      })
    )
  })

  it("upserts the exact persisted records into the matching in-memory session", async () => {
    const projected = [
      { id: "voice:chat-1:item_1", role: "user", parts: [{ type: "text", text: "who won" }] },
    ]
    persistTurnsMock.mockResolvedValueOnce(projected)
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ turns: [TURNS[0]] }))

    await user.click(screen.getByLabelText("end"))

    await waitFor(() => expect(upsertSessionMessagesMock).toHaveBeenCalledWith("chat-1", projected))
  })

  it("queues each finalized turn before the session ends", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    act(() => publish({ turns: [TURNS[0]] }))

    await waitFor(() => expect(persistAppendMock).toHaveBeenCalledWith([TURNS[0]], []))
  })

  it("reads the transcript before stopping, since stop resets the state", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ turns: TURNS }))

    await user.click(screen.getByLabelText("end"))

    expect(persistTurnsMock.mock.calls[0][0].turns).toHaveLength(2)
  })

  it("writes nothing for a session where nobody spoke", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    await user.click(screen.getByLabelText("end"))

    expect(persistTurnsMock).not.toHaveBeenCalled()
  })

  it("archives both user and assistant turns into a newly created session when starting from a blank chat (LV4)", async () => {
    currentSessionId = undefined
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ turns: TURNS }))

    await user.click(screen.getByLabelText("end"))

    expect(persistTurnsMock).not.toHaveBeenCalled()
    expect(archiveBlankChatMock).toHaveBeenCalledWith(
      expect.objectContaining({
        turns: TURNS,
        provenance: {
          provider: "openai",
          modelOrResource: "gpt-realtime-2.1",
          region: "global",
        },
      })
    )
    await waitFor(() => expect(setActiveSessionMock).toHaveBeenCalledWith("blank-session-1"))
  })

  it("still closes the dialog when archiving fails, and offers to save again", async () => {
    // The conversation happened; failing to file it must not strand the user
    // in a dead call UI — nor silently lose it.
    persistTurnsMock.mockRejectedValueOnce(new Error("dexie is closed"))
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ turns: TURNS }))

    await user.click(screen.getByLabelText("end"))

    expect(stopMock).toHaveBeenCalled()
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith(
        "errors.saveFailed",
        expect.objectContaining({ action: expect.objectContaining({ label: "retrySave" }) })
      )
    )

    const action = toastErrorMock.mock.calls.at(-1)?.[1] as { action: { onClick: () => void } }
    await act(async () => {
      action.action.onClick()
    })

    expect(persistFlushMock).toHaveBeenCalledTimes(2)
    expect(persistFlushMock.mock.calls[1][0]).toEqual(TURNS)
    expect(toastErrorMock).toHaveBeenCalledTimes(1)
  })

  it("shows an unsaved notice during the call and saves again on request", async () => {
    // Only a write that carries turns can fail; an empty append is a no-op.
    persistAppendMock.mockImplementation((turns: unknown[]) => {
      if (turns.length > 0) throw new Error("dexie is closed")
    })
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    currentState = { ...currentState, turns: [TURNS[0]] }
    act(() => publish({ turns: [TURNS[0]] }))

    expect(await screen.findByText("errors.saveFailed")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "retrySave" }))

    expect(persistFlushMock).toHaveBeenCalledWith([TURNS[0]], [])
    await waitFor(() => expect(screen.queryByText("errors.saveFailed")).not.toBeInTheDocument())
  })

  it("keys the archive by a per-call id that differs between calls", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    await user.click(screen.getByLabelText("end"))
    await user.click(screen.getByLabelText("startLive"))

    const [first, second] = persisterOptionsMock.mock.calls.map(
      ([options]) => (options as { callId: string }).callId
    )
    expect(first).toEqual(expect.any(String))
    expect(second).toEqual(expect.any(String))
    expect(first).not.toBe(second)
  })
})

describe("LiveVoiceDialog — audit regressions (LV1, LV2, AV12, AV18, AV21, AV22, AV23, BV11)", () => {
  it("binds split-pane calls to the passed pane sessionId instead of global activeSessionId (LV1)", async () => {
    currentSessionId = "chat-left"
    currentChatStatus = "streaming"
    currentSessions = {
      "chat-left": { status: "streaming" },
      "chat-right": { status: "idle" },
    }
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <LiveVoiceDialog sessionId="chat-right" />
      </TooltipProvider>
    )

    // Left pane is busy, but right pane is idle -> trigger must stay enabled.
    const trigger = screen.getByLabelText("startLive")
    expect(trigger).not.toBeDisabled()

    await user.click(trigger)
    expect(buildBindingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat-right" })
    )
    expect(persisterOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "chat-right" })
    )
  })

  it("immediately releases preflight microphone tracks when ending while token mint is pending (LV2)", async () => {
    const stopTrack = jest.fn()
    preflightMicrophoneMock.mockResolvedValueOnce({
      getTracks: () => [{ stop: stopTrack }],
      getAudioTracks: () => [{ enabled: true, stop: stopTrack }],
    })
    let releaseToken: ((value: unknown) => void) | undefined
    resolveSessionMock.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseToken = resolve
      })
    )
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    await waitFor(() => expect(resolveSessionMock).toHaveBeenCalledTimes(1))

    // Hang up while token mint is still suspended -> track stops synchronously!
    await user.click(screen.getByLabelText("end"))
    expect(stopTrack).toHaveBeenCalledTimes(1)
    expect(isLiveVoiceFocusActive()).toBe(false)

    // Resolving the stale token afterwards must not start a controller.
    await act(async () => releaseToken?.(RESOLVED))
    expect(startMock).not.toHaveBeenCalled()
  })

  it("stops an active call when the Live Voice master switch is turned off (AV12)", async () => {
    const user = userEvent.setup()
    const view = renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    expect(isLiveVoiceFocusActive()).toBe(true)

    currentLiveVoiceEnabled = false
    view.rerender(
      <TooltipProvider>
        <LiveVoiceDialog />
      </TooltipProvider>
    )

    await waitFor(() => expect(stopMock).toHaveBeenCalled())
    expect(isLiveVoiceFocusActive()).toBe(false)
  })

  it("keeps archiving to session A and hides draft insertion when switching to session B mid-call (AV18)", async () => {
    const user = userEvent.setup()
    const onUserTranscript = jest.fn()
    const view = renderDialog({ onUserTranscript })
    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ turns: [{ id: "u1", role: "user", text: "from session A" }] }))
    expect(screen.getByLabelText("insertToDraft")).toBeInTheDocument()

    // Switch focused session to B while call is still active.
    currentSessionId = "chat-2"
    view.rerender(
      <TooltipProvider>
        <LiveVoiceDialog onUserTranscript={onUserTranscript} />
      </TooltipProvider>
    )
    expect(screen.queryByLabelText("insertToDraft")).not.toBeInTheDocument()

    const projected = [
      { id: "voice:chat-1:u1", role: "user", parts: [{ type: "text", text: "from session A" }] },
    ]
    persistTurnsMock.mockResolvedValueOnce(projected)
    await user.click(screen.getByLabelText("end"))

    await waitFor(() => expect(upsertSessionMessagesMock).toHaveBeenCalledWith("chat-1", projected))
    expect(onUserTranscript).not.toHaveBeenCalled()
  })

  it("prevents a late failed candidate teardown from clobbering a newly started call (AV21)", async () => {
    let releaseSlowStop: (() => void) | undefined
    waitUntilReadyMock
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(undefined)
    stopMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseSlowStop = resolve
          })
      )
      .mockResolvedValue(undefined)

    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    await waitFor(() => expect(stopMock).toHaveBeenCalledTimes(1))

    // User closes the stuck attempt and immediately dials a fresh call before the first stop() settles.
    await user.click(screen.getByLabelText("end"))
    await user.click(screen.getByLabelText("startLive"))
    await waitFor(() => expect(screen.getByLabelText("selectMicrophone")).not.toBeDisabled())

    // Now the stale stop() from call 1 finishes: call 2's mic selector and persister must stay intact.
    await act(async () => releaseSlowStop?.())
    expect(screen.getByLabelText("selectMicrophone")).not.toBeDisabled()
    act(() => publish({ turns: [{ id: "u2", role: "user", text: "call two" }] }))
    await waitFor(() => expect(persistAppendMock).toHaveBeenCalled())
  })

  it("clears the stopped controller and offers Retry after a retryable first-frame failure (AV22)", async () => {
    waitUntilFirstAudioFrameMock
      .mockRejectedValueOnce(new Error("connection lost before first frame"))
      .mockResolvedValueOnce(undefined)
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    const retryBtn = await screen.findByRole("button", { name: "retry" })
    await user.click(retryBtn)

    expect(startMock).toHaveBeenCalledTimes(2)
  })

  it("switches hardware device on external mic preference change and stays honest when switching fails (AV23)", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: jest.fn().mockResolvedValue([
          { deviceId: "mic-1", groupId: "g", kind: "audioinput", label: "Built-in Mic" },
          { deviceId: "mic-2", groupId: "g", kind: "audioinput", label: "Studio Mic" },
        ]),
      },
    })
    setDeviceMock.mockRejectedValueOnce(new Error("unplugged"))
    const user = userEvent.setup()
    const view = renderDialog()
    await user.click(screen.getByLabelText("startLive"))

    currentSelectedMicId = "mic-2"
    view.rerender(
      <TooltipProvider>
        <LiveVoiceDialog />
      </TooltipProvider>
    )

    await waitFor(() => expect(setDeviceMock).toHaveBeenCalledWith("mic-2"))
    // Switch failed -> selector must continue displaying the live hardware device ("Built-in Mic").
    expect(screen.getByLabelText("selectMicrophone")).toHaveTextContent("Built-in Mic")
  })

  it("falls back to the next provider on a provider 403 permission error instead of blaming microphone permissions (BV11)", async () => {
    currentProviderKeys.google = "google-user"
    currentDeployments = [
      { id: "d1", provider: "openai", region: "global", enabled: true },
      { id: "d2", provider: "google", region: "global", enabled: true },
    ]
    const googleResolved = {
      ...RESOLVED,
      session: { ...RESOLVED.session, deploymentId: "d2", provider: "google" },
      sessionConfig: { turnDetection: { type: "server-vad" } },
    }
    resolveSessionMock
      .mockRejectedValueOnce(new Error("HTTP 403: Permission denied for realtime model"))
      .mockResolvedValueOnce(googleResolved)
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))

    expect(resolveSessionMock).toHaveBeenCalledTimes(2)
    expect(startMock).toHaveBeenCalledTimes(1)
    expect(toastErrorMock).not.toHaveBeenCalledWith("errors.codes.devicePermission")
    expect(screen.getByTestId("live-voice-fallback-notice")).toBeInTheDocument()
  })

  it("renders transparency badges, usage/latency pills, and lifecycle resume banner (PG4, PG5)", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    await waitFor(() => expect(screen.getByTestId("live-voice-transparency")).toBeInTheDocument())

    act(() => {
      publish({
        phase: "listening",
        metrics: {
          connectDurationMs: 90,
          lastFirstAudioMs: 210,
          lastAudibleFirstAudioMs: 245,
          interruptionCount: 0,
          falseInterruptionCount: 0,
          reconnectCount: 0,
        },
        usage: {
          inputTokens: 120,
          outputTokens: 60,
          cachedInputTokens: 0,
          inputAudioTokens: 100,
          outputAudioTokens: 50,
          inputTextTokens: 20,
          outputTextTokens: 10,
          seconds: 0,
          hasData: true,
        },
        audioLifecycle: { phase: "backgrounded", reason: "background", updatedAt: 1000 },
      })
    })

    expect(screen.getByTestId("live-voice-transparency")).toHaveTextContent(
      "transparency.firstAudioMs"
    )
    expect(screen.getByTestId("live-voice-transparency")).toHaveTextContent(
      "transparency.audibleAudioMs"
    )
    expect(screen.getByTestId("live-voice-transparency")).toHaveTextContent(
      "transparency.usageTokens"
    )

    const banner = screen.getByTestId("live-voice-lifecycle-banner")
    expect(banner).toHaveTextContent("lifecycle.backgrounded")
    await user.click(screen.getByRole("button", { name: "lifecycle.resume" }))
    expect(resumeFromLifecycleMock).toHaveBeenCalledTimes(1)
  })

  it("supports mixed text + quoted message input, turn mode toggle, PTT, and interrupted reply recovery (PG1, PG3)", async () => {
    loadQuotableSessionMessagesMock.mockResolvedValue([
      {
        id: "m1",
        role: "user",
        preview: "Deploy checklist for v2",
        text: "Deploy checklist for v2",
      },
    ])
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ phase: "listening" }))

    // Quote a recent chat message and type a follow-up mid-call
    await user.click(screen.getByLabelText("mixedInput.quoteMessage"))
    await user.click(await screen.findByText("Deploy checklist for v2"))
    await user.type(screen.getByPlaceholderText("mixedInput.placeholder"), "Check step 3")
    await user.click(screen.getByLabelText("mixedInput.send"))

    expect(sendTextMessageMock).toHaveBeenCalledWith(
      expect.stringContaining("Deploy checklist for v2")
    )
    expect(sendTextMessageMock).toHaveBeenCalledWith(expect.stringContaining("Check step 3"))

    // Switch to push-to-talk and press/release hold button
    await user.click(screen.getByRole("button", { name: "turnControl.pushToTalk" }))
    expect(setTurnModeMock).toHaveBeenCalledWith("push-to-talk")
    expect(setTurnControlPrefsMock).toHaveBeenCalledWith({ turnMode: "push-to-talk" })
    const ptt = screen.getByTestId("live-voice-ptt-button")
    await user.pointer([{ target: ptt, keys: "[MouseLeft>]" }])
    expect(beginPushToTalkMock).toHaveBeenCalledTimes(1)
    await user.pointer([{ target: ptt, keys: "[/MouseLeft]" }])
    expect(endPushToTalkMock).toHaveBeenCalledTimes(1)

    // Interrupted reply recovery action
    act(() => publish({ interruptedAssistantDraft: "The deployment steps are" }))
    expect(screen.getByTestId("live-voice-interrupted-recovery")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "turnControl.resumeReply" }))
    expect(resumeInterruptedReplyMock).toHaveBeenCalledTimes(1)
  })

  it("delegates a task durably and keeps Cancel Task separate from End Live Voice (PG2)", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ phase: "listening" }))

    await user.type(screen.getByPlaceholderText("mixedInput.placeholder"), "Run release audit")
    await user.click(screen.getByLabelText("delegation.delegateAria"))

    await waitFor(() => expect(submitVoiceDelegationMock).toHaveBeenCalledTimes(1))
    expect(submitVoiceDelegationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "chat-1",
        task: "Run release audit",
      })
    )
    expect(await screen.findByTestId("live-voice-delegations")).toHaveTextContent("Run tests")

    // Cancel task independently without ending Live Voice
    await user.click(screen.getByRole("button", { name: "delegation.cancelTask" }))
    await waitFor(() =>
      expect(cancelVoiceDelegationMock).toHaveBeenCalledWith(
        "execution:delegation:voice:chat-1:c1:deadbeef",
        expect.objectContaining({
          sessionId: "chat-1",
          onAbortSessionStream: expect.any(Function),
        })
      )
    )
    const cancelOptions = cancelVoiceDelegationMock.mock.calls[0][1] as {
      onAbortSessionStream?: () => void
    }
    cancelOptions.onAbortSessionStream?.()
    expect(cancelSessionStreamMock).toHaveBeenCalledTimes(1)
    expect(stopMock).not.toHaveBeenCalled()
  })

  it("sends nothing in place of input that the privacy check refused", async () => {
    const user = userEvent.setup()
    renderDialog()
    await user.click(screen.getByLabelText("startLive"))
    act(() =>
      publish({
        phase: "listening",
        turns: [{ id: "u1", role: "user", text: "delete the old branch" }],
      })
    )
    await user.type(screen.getByPlaceholderText("mixedInput.placeholder"), "my card number")

    mixedInputRefused = true
    try {
      await user.click(screen.getByLabelText("mixedInput.send"))
      await user.click(screen.getByLabelText("delegation.delegateAria"))
    } finally {
      mixedInputRefused = false
    }

    expect(toastErrorMock).toHaveBeenCalledTimes(2)
    expect(toastErrorMock).toHaveBeenCalledWith("mixedInput.refused")
    expect(sendTextMessageMock).not.toHaveBeenCalled()
    expect(submitVoiceDelegationMock).not.toHaveBeenCalled()
    // What was written stays, so the person can change it.
    expect(screen.getByPlaceholderText("mixedInput.placeholder")).toHaveValue("my card number")

    // With nothing written, the last spoken sentence is still the task.
    await user.clear(screen.getByPlaceholderText("mixedInput.placeholder"))
    await user.click(screen.getByLabelText("delegation.delegateAria"))
    await waitFor(() =>
      expect(submitVoiceDelegationMock).toHaveBeenCalledWith(
        expect.objectContaining({ task: "delete the old branch" })
      )
    )
  })

  it("minimizes an active call to a non-blocking docked bar without ending the call (PG1, PG2)", async () => {
    const user = userEvent.setup()
    renderDialog()

    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ phase: "listening" }))

    await user.click(screen.getByLabelText("minimize"))
    expect(stopMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("live-voice-docked-bar")).toBeInTheDocument()

    await user.click(screen.getByLabelText("expand"))
    expect(screen.queryByTestId("live-voice-docked-bar")).not.toBeInTheDocument()
    expect(screen.getByRole("dialog")).toBeInTheDocument()
  })

  it("shows pre-call provider disclosure before connecting and passes updated turn prefs on reconnect (PG3, PG4)", async () => {
    const user = userEvent.setup()
    renderDialog()

    // Hover trigger before call starts -> pre-call transparency hint
    await user.hover(screen.getByLabelText("startLive"))
    expect(await screen.findByText("preCallHint")).toBeInTheDocument()

    await user.click(screen.getByLabelText("startLive"))
    act(() => publish({ phase: "listening" }))

    // Change turn control mid-call
    await user.click(screen.getByRole("button", { name: "turnControl.interruptionConfirm" }))
    await user.click(screen.getByRole("button", { name: "turnControl.pushToTalk" }))

    const { createLiveVoiceController } = jest.requireMock("@/lib/voice/live/controller") as {
      createLiveVoiceController: jest.Mock
    }
    const lastOptions = createLiveVoiceController.mock.calls.at(-1)?.[0] as {
      reconnectSession: (input: { resumptionHandle?: string }) => Promise<unknown>
    }
    resolveSessionMock.mockClear()
    await lastOptions.reconnectSession({ resumptionHandle: "h-1" })

    expect(resolveSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        resumptionHandle: "h-1",
        turnMode: "push-to-talk",
        interruptionMode: "confirm",
      })
    )
  })
})
