/**
 * @jest-environment jsdom
 */
import { act, render, waitFor } from "@testing-library/react"

import { SelectionToolbarInitializer } from "./selection-toolbar-initializer"

let owner = { unlockedAccountId: "account-1", accountRevision: 1, locked: false }
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: Object.assign((selector: (state: typeof owner) => unknown) => selector(owner), {
    getState: () => owner,
    subscribe: () => jest.fn(),
  }),
}))

const handlers = new Map<string, (event: { payload: unknown }) => void>()
const takePendingStageMock = jest.fn()
const stagePayloadMock = jest.fn()
const selectionActionResultMock = jest.fn().mockResolvedValue(null)
const showMainWindowMock = jest.fn(async () => true)
const finishMock = jest.fn(async (_candidateId: string) => undefined)
jest.mock("@/lib/tauri/overlay-windows", () => ({ showMainWindow: () => showMainWindowMock() }))
const getCurrentCandidateMock = jest.fn()
const emitToMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@tauri-apps/api/event", () => ({
  listen: jest.fn(async (event: string, handler: (event: { payload: unknown }) => void) => {
    handlers.set(event, handler)
    return jest.fn()
  }),
  emitTo: (...args: unknown[]) => emitToMock(...args),
}))

jest.mock("@/lib/tauri/selection-toolbar", () => ({
  ...jest.requireActual("@/lib/tauri/selection-toolbar"),
  sendSelectionControl: (event: string, payload: unknown) =>
    emitToMock("selection-toolbar", event, payload),
  setSelectionMainHandoff: (candidateId: string, active: boolean) =>
    emitToMock("selection-toolbar", "selection://handoff", { candidateId, active }),
  listenSelectionControl: (event: string, handler: (event: { payload: unknown }) => void) =>
    jest.requireMock("@tauri-apps/api/event").listen(event, handler),
  selectionActionResult: (...args: unknown[]) => selectionActionResultMock(...args),
  finishSelectionToolbar: (candidateId: string) => finishMock(candidateId),
  SELECTION_STAGE_EVENT: "selection://stage",
  SELECTION_RESULT_EVENT: "selection://result",
  SELECTION_SPEECH_EVENT: "selection://speech",
  SELECTION_SPEECH_STOP_EVENT: "selection://speech-stop",
  SELECTION_CANDIDATE_EVENT: "selection://candidate",
  SELECTION_ACTION_CATALOG_EVENT: "selection://action-catalog",
  SELECTION_ACTION_REQUEST_EVENT: "selection://action-request",
  SELECTION_ACTION_RESULT_EVENT: "selection://action-result",
  SELECTION_OPEN_RESULT_EVENT: "selection://open-result",
  SELECTION_DIRECT_REPLACE_ALLOWLIST_PREF: "selectionToolbar.directReplaceAllowlist.v1",
  SELECTION_TOOLBAR_LABEL: "selection-toolbar",
  takePendingSelectionStage: () => takePendingStageMock(),
  getCurrentSelectionCandidate: () => getCurrentCandidateMock(),
}))

const enhancePromptMock = jest.fn()
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: () => ({}),
}))
jest.mock("@/lib/chat/completion/enhance", () => ({
  ...jest.requireActual("@/lib/chat/completion/enhance"),
  enhancePrompt: (...args: unknown[]) => enhancePromptMock(...args),
}))

const listQuickActionsMock = jest.fn()
const getQuickActionMock = jest.fn()
const unsubscribeQuickActionsMock = jest.fn()
jest.mock("@/lib/plugin/registries/quick-action-registry", () => ({
  listQuickActions: (...args: unknown[]) => listQuickActionsMock(...args),
  getQuickAction: (...args: unknown[]) => getQuickActionMock(...args),
  subscribeQuickActions: () => unsubscribeQuickActionsMock,
}))

jest.mock("@/lib/selection/plugin-actions", () => ({
  executePluginSelectionQuickAction: jest.fn(),
  SelectionQuickActionError: class extends Error {
    constructor(
      public code: string,
      message: string
    ) {
      super(message)
    }
  },
}))
import { executePluginSelectionQuickAction } from "@/lib/selection/plugin-actions"
const executePluginSelectionQuickActionMock = executePluginSelectionQuickAction as jest.Mock

jest.mock("@/lib/i18n/plugin-i18n-registry", () => ({
  lookupPluginMessage: () => undefined,
}))

jest.mock("@/lib/tauri/store", () => ({
  getPref: jest.fn(async () => []),
}))

const storeExternalMemoryMock = jest.fn()
jest.mock("@/lib/memory/api/store-memory", () => ({
  storeExternalMemory: (...args: unknown[]) => storeExternalMemoryMock(...args),
}))

const speakSelectionMock = jest.fn()
const stopSelectionSpeechMock = jest.fn()
let speechSubscriber:
  ((update: { playing: boolean; progress?: number; error?: string }) => void) | null = null
const unwatchMock = jest.fn()
// The `speech` port: `null` where no module provides it.
let speechProvided = true
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) =>
    id === "speech" && speechProvided
      ? {
          readAloud: {
            speakSelection: (...args: unknown[]) => speakSelectionMock(...args),
            stopSelection: (...args: unknown[]) => stopSelectionSpeechMock(...args),
            watchSelection: (
              _candidateId: string,
              onChange: (update: { playing: boolean; progress?: number; error?: string }) => void
            ) => {
              speechSubscriber = onChange
              return unwatchMock
            },
          },
        }
      : null,
}))

const pushMock = jest.fn()
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock }),
}))

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, string>) =>
    vars?.language ? `${key}:${vars.language}` : key,
}))

const markBootCapabilityReadyMock = jest.fn()
const markBootCapabilityFailedMock = jest.fn()
jest.mock("@/lib/boot/capabilities", () => ({
  markBootCapabilityReady: (...args: unknown[]) => markBootCapabilityReadyMock(...args),
  markBootCapabilityFailed: (...args: unknown[]) => markBootCapabilityFailedMock(...args),
}))

const resolveComposerDestinationMock = jest.fn()
const composerDestinationSessionMock = jest.fn()
jest.mock("@/lib/chat/composer-destinations", () => ({
  resolveComposerDestination: () => resolveComposerDestinationMock(),
  composerDestinationSession: (...args: unknown[]) => composerDestinationSessionMock(...args),
}))

const startNewSessionMock = jest.fn()
jest.mock("@/lib/chat/start-session", () => ({
  startNewSession: () => startNewSessionMock(),
}))

import { useChatStore } from "@/stores/chat"
import { useComposerIntentStore } from "@/stores/chat/composer-intent-store"
import { useSessionStore } from "@/stores/chat/session-store"
import { useUIStore } from "@/stores/ui"

const candidate = {
  id: "candidate-1",
  text: "selected text",
  sourceApp: "TextEdit",
  sourceTitle: "Draft",
  origin: "accessibility",
  capturedAt: 1,
  truncated: false,
  editable: true,
  replaceCapability: "paste",
}

const stage = () => handlers.get("selection://stage")
function deliverStage(requestId?: string) {
  const payload = stagePayloadMock()
  getCurrentCandidateMock.mockResolvedValue(payload.candidate)
  stage()?.({
    payload: {
      candidateId: payload.candidate.id,
      action: payload.action,
      ...(requestId ? { requestId } : {}),
    },
  })
}

beforeEach(() => {
  handlers.clear()
  owner = { unlockedAccountId: "account-1", accountRevision: 1, locked: false }
  speechSubscriber = null
  jest.clearAllMocks()
  takePendingStageMock.mockResolvedValue(null)
  getCurrentCandidateMock.mockResolvedValue(null)
  resolveComposerDestinationMock.mockReturnValue(undefined)
  composerDestinationSessionMock.mockReturnValue(null)
  listQuickActionsMock.mockReturnValue([])
  getQuickActionMock.mockReturnValue(undefined)
  executePluginSelectionQuickActionMock.mockResolvedValue(undefined)
  storeExternalMemoryMock.mockResolvedValue({
    ok: true,
    stored: true,
    consolidated: false,
    applied: ["ADD"],
  })
  speakSelectionMock.mockResolvedValue(undefined)
  speechProvided = true
  useChatStore.getState().clear()
  useComposerIntentStore.setState({ pendingBySession: {}, queuedBySession: {} })
  useSessionStore.setState({ sessions: [] })
  useUIStore.setState({ selectedGuild: { kind: "dm" } })
})

it("publishes eligible plugin descriptors and executes them only in the main window", async () => {
  const entry = {
    fullId: "plug-a:summarize",
    pluginId: "plug-a",
    id: "summarize",
    title: "Summarize",
    surfaces: ["selection"],
    commandId: "_qa:plug-a:summarize",
    selection: { input: "text", output: "preview" },
  }
  listQuickActionsMock.mockReturnValue([entry])
  getQuickActionMock.mockReturnValue(entry)
  getCurrentCandidateMock.mockResolvedValue(candidate)
  executePluginSelectionQuickActionMock.mockResolvedValue({ kind: "text", text: "Summary" })
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(handlers.get("selection://action-request")).toBeDefined())

  await act(async () => {
    handlers.get("selection://candidate")?.({ payload: candidate })
  })
  expect(emitToMock).toHaveBeenCalledWith(
    "selection-toolbar",
    "selection://action-catalog",
    expect.objectContaining({
      candidateId: "candidate-1",
      actions: expect.arrayContaining([
        expect.objectContaining({ id: "plug-a:summarize", source: "plugin" }),
        expect.objectContaining({ id: "cognia:rewrite", source: "cognia" }),
      ]),
    })
  )

  await act(async () => {
    handlers.get("selection://action-request")?.({
      payload: {
        requestId: "request-1",
        candidateId: "candidate-1",
        actionId: "plug-a:summarize",
      },
    })
  })
  await waitFor(() =>
    expect(emitToMock).toHaveBeenCalledWith(
      "selection-toolbar",
      "selection://action-result",
      expect.objectContaining({
        requestId: "request-1",
        ok: true,
        stored: true,
      })
    )
  )
  await act(async () => {
    handlers.get("selection://action-request")?.({
      payload: {
        requestId: "request-1",
        candidateId: "candidate-1",
        actionId: "plug-a:summarize",
      },
    })
  })
  expect(executePluginSelectionQuickActionMock).toHaveBeenCalledTimes(1)
  expect(selectionActionResultMock).toHaveBeenCalledWith(
    "candidate-1",
    "request-1",
    expect.objectContaining({ result: { kind: "text", text: "Summary" } })
  )
})

it("settles an unknown rewrite mode instead of leaving the overlay spinning", async () => {
  // `cognia:rewrite:` prefixed, so the stale guard lets it through, but the
  // suffix is not an enhance mode, so the rewrite branch skips it. Returning
  // silently here left the capsule spinning with no terminal event, and
  // `handledRequests` had already suppressed the retry.
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(handlers.get("selection://action-request")).toBeDefined())
  emitToMock.mockClear()

  await act(async () => {
    handlers.get("selection://action-request")?.({
      payload: {
        requestId: "request-unknown-mode",
        candidateId: "candidate-1",
        actionId: "cognia:rewrite:not-a-mode",
      },
    })
  })

  await waitFor(() =>
    expect(emitToMock).toHaveBeenCalledWith(
      "selection-toolbar",
      "selection://action-result",
      expect.objectContaining({ requestId: "request-unknown-mode", ok: false, error: "stale" })
    )
  )
})

it("stages an external context and explain intent in the active session", async () => {
  useChatStore.getState().setActiveSession("session-1")
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({
    candidate,
    action: { kind: "explain" },
  })
  await act(async () => {
    deliverStage()
  })

  expect(useChatStore.getState().contextSelections).toEqual([
    expect.objectContaining({
      kind: "external",
      candidateId: "candidate-1",
      sourceApp: "TextEdit",
      sourceTitle: "Draft",
      snapshot: "selected text",
    }),
  ])
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]).toEqual({
    candidateId: "candidate-1",
    prompt: "prompts.explain",
    mode: "append",
  })
  expect(pushMock).toHaveBeenCalledWith("/")
  expect(showMainWindowMock).toHaveBeenCalled()
  expect(finishMock).toHaveBeenCalledWith("candidate-1")
})

it("uses the code-specific prompt and preserves source provenance", async () => {
  useChatStore.getState().setActiveSession("session-1")
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({
    candidate: {
      ...candidate,
      text: "const answer = value => value + 1;",
      sourceUrl: "https://example.com/docs/page",
      capturedAt: 1_725_000_000_000,
    },
    action: { kind: "explain" },
  })
  await act(async () => {
    deliverStage()
  })

  expect(useChatStore.getState().contextSelections).toEqual([
    expect.objectContaining({
      kind: "external",
      sourceUrl: "https://example.com/docs/page",
      capturedAt: 1_725_000_000_000,
    }),
  ])
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]?.prompt).toBe(
    "prompts.explainCode"
  )
})

it("creates a session when needed and localizes a translation intent", async () => {
  startNewSessionMock.mockResolvedValue({ id: "session-new" })
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({
    candidate,
    action: { kind: "translate", targetLocale: "zh-CN" },
  })
  await act(async () => {
    deliverStage()
    await Promise.resolve()
  })

  expect(startNewSessionMock).toHaveBeenCalled()
  expect(useComposerIntentStore.getState().pendingBySession["session-new"]?.prompt).toBe(
    "prompts.translate:languages.zh-CN"
  )
})

it("sharpens detected-language and measurement prompts", async () => {
  useChatStore.getState().setActiveSession("session-1")
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({
    candidate: { ...candidate, id: "foreign", text: "こんにちは世界" },
    action: { kind: "translate", targetLocale: "en" },
  })
  await act(async () => {
    deliverStage()
  })
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]?.prompt).toBe(
    "prompts.translateDetected:languages.en"
  )
  useComposerIntentStore.getState().consume("session-1", "foreign")

  stagePayloadMock.mockReturnValueOnce({
    candidate: { ...candidate, id: "measurement", text: "12.5 km" },
    action: { kind: "convertUnit" },
  })
  await act(async () => {
    deliverStage()
  })
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]?.prompt).toBe(
    "prompts.convertMeasurement"
  )
})

it("deduplicates a candidate and leaves ask without a stock prompt", async () => {
  useChatStore.getState().setActiveSession("session-1")
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock
    .mockReturnValueOnce({ candidate, action: { kind: "ask" } })
    .mockReturnValueOnce({ candidate, action: { kind: "ask" } })
  await act(async () => {
    deliverStage()
    await Promise.resolve()
    deliverStage()
  })

  expect(useChatStore.getState().contextSelections).toHaveLength(1)
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]?.prompt).toBeNull()
})

describe("remember", () => {
  it("writes the memory with database scope and deterministic operationId, and reports outcome", async () => {
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "remember" } })
    await act(async () => {
      deliverStage("req-rem-1")
    })

    expect(storeExternalMemoryMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "selected text",
        tags: ["selection", "TextEdit"],
        operationId: "selection-remember:candidate-1",
      }),
      { channel: "selection" },
      undefined,
      expect.objectContaining({
        databaseScope: expect.objectContaining({ assertActive: expect.any(Function) }),
      })
    )
    expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://result", {
      candidateId: "candidate-1",
      requestId: "req-rem-1",
      action: "remember",
      ok: true,
      outcome: "added",
      consolidated: false,
      reason: undefined,
    })
    // Remembering must never yank the app forward or touch the composer.
    expect(pushMock).not.toHaveBeenCalled()
    expect(useChatStore.getState().contextSelections).toHaveLength(0)
  })

  it("reports updated, unchanged, and conflict consolidation outcomes distinctly (#06, #16)", async () => {
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    for (const [storeOutcome, expected] of [
      [{ ok: true, stored: true, consolidated: true, applied: ["UPDATE"] }, "updated"],
      [{ ok: true, stored: false, consolidated: true, applied: ["NOOP"] }, "unchanged"],
      [{ ok: true, stored: true, consolidated: true, applied: ["CONFLICT"] }, "conflict"],
    ] as const) {
      emitToMock.mockClear()
      storeExternalMemoryMock.mockResolvedValueOnce(storeOutcome)
      stagePayloadMock.mockReturnValueOnce({
        candidate: { ...candidate, id: `candidate-${expected}` },
        action: { kind: "remember" },
      })
      await act(async () => {
        deliverStage(`req-${expected}`)
      })
      expect(emitToMock).toHaveBeenCalledWith(
        "selection-toolbar",
        "selection://result",
        expect.objectContaining({
          candidateId: `candidate-${expected}`,
          requestId: `req-${expected}`,
          action: "remember",
          ok: true,
          outcome: expected,
          consolidated: true,
        })
      )
    }
  })

  it("forwards a PII refusal, which the gate returns rather than throws", async () => {
    storeExternalMemoryMock.mockResolvedValueOnce({ ok: false, reason: "pii_blocked" })
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "remember" } })
    await act(async () => {
      deliverStage("req-pii")
    })

    expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://result", {
      candidateId: "candidate-1",
      requestId: "req-pii",
      action: "remember",
      ok: false,
      reason: "pii_blocked",
    })
  })

  it("still reports back when the write throws, so the toolbar is never stranded", async () => {
    storeExternalMemoryMock.mockRejectedValueOnce(new Error("dexie is closed"))
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "remember" } })
    await act(async () => {
      deliverStage("req-err")
    })

    expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://result", {
      candidateId: "candidate-1",
      requestId: "req-err",
      action: "remember",
      ok: false,
      reason: undefined,
    })
  })
})

describe("speak", () => {
  it("plays here and streams playback state with requestId to the toolbar", async () => {
    speakSelectionMock.mockImplementationOnce(async () => {
      speechSubscriber?.({ playing: true })
    })
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "speak" } })
    await act(async () => {
      deliverStage("req-speak-1")
    })

    expect(speakSelectionMock).toHaveBeenCalledWith({
      candidateId: "candidate-1",
      text: "selected text",
      beforeStart: expect.any(Function),
    })
    expect(pushMock).not.toHaveBeenCalled()

    await act(async () => {
      speechSubscriber?.({ playing: true, progress: 0.5 })
    })
    expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://speech", {
      candidateId: "candidate-1",
      requestId: "req-speak-1",
      playing: true,
      progress: 0.5,
    })
  })

  it("drops the subscription once playback ends", async () => {
    speakSelectionMock.mockImplementationOnce(async () => {
      speechSubscriber?.({ playing: true })
    })
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "speak" } })
    await act(async () => {
      deliverStage("req-speak-end")
    })
    await act(async () => {
      speechSubscriber?.({ playing: false })
    })
    expect(unwatchMock).toHaveBeenCalled()
  })

  it("reports a speech error code when synthesis fails instead of normal completion (#18)", async () => {
    speakSelectionMock.mockRejectedValueOnce(new Error("no provider key"))
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "speak" } })
    await act(async () => {
      deliverStage("req-speak-fail")
    })

    await waitFor(() =>
      expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://speech", {
        candidateId: "candidate-1",
        requestId: "req-speak-fail",
        playing: false,
        errorCode: "noKey",
      })
    )
  })

  it("propagates playback watcher synthesis errors with an errorCode (#18)", async () => {
    speakSelectionMock.mockImplementationOnce(async () => {
      speechSubscriber?.({ playing: true })
      speechSubscriber?.({ playing: false, error: "Blocked sensitive PII content" })
    })
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "speak" } })
    await act(async () => {
      deliverStage("req-speak-pii")
    })

    await waitFor(() =>
      expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://speech", {
        candidateId: "candidate-1",
        requestId: "req-speak-pii",
        playing: false,
        errorCode: "piiBlocked",
      })
    )
  })

  it("reports disabled speech when no module provides the speech port (#18)", async () => {
    speechProvided = false
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(stage()).toBeDefined())

    stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "speak" } })
    await act(async () => {
      deliverStage("req-speak-none")
    })

    await waitFor(() =>
      expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://speech", {
        candidateId: "candidate-1",
        requestId: "req-speak-none",
        playing: false,
        errorCode: "disabled",
      })
    )
    expect(speakSelectionMock).not.toHaveBeenCalled()
  })

  it("stops only the candidate the toolbar asked about", async () => {
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(handlers.get("selection://speech-stop")).toBeDefined())

    await act(async () => {
      handlers.get("selection://speech-stop")?.({ payload: { candidateId: "candidate-1" } })
    })
    expect(stopSelectionSpeechMock).toHaveBeenCalledWith("candidate-1")
  })
})

it("disposes listeners that resolve after unmount, and drains no stage", async () => {
  const { listen } = jest.requireMock("@tauri-apps/api/event") as {
    listen: jest.Mock
  }
  const disposers: jest.Mock[] = []
  let release: (() => void) | null = null
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  listen.mockImplementation(async (event: string, handler: (e: { payload: unknown }) => void) => {
    handlers.set(event, handler)
    await gate
    const dispose = jest.fn()
    disposers.push(dispose)
    return dispose
  })

  const { unmount } = render(<SelectionToolbarInitializer />)
  unmount()
  await act(async () => {
    release?.()
  })

  expect(disposers).toHaveLength(8)
  for (const dispose of disposers) expect(dispose).toHaveBeenCalled()
  // The boot drain must not run for a window that is already gone.
  expect(takePendingStageMock).not.toHaveBeenCalled()
})

it("settles Speak with disabled errorCode when disabled synthesis returns without playback (#18)", async () => {
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())
  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "speak" } })
  await act(async () => deliverStage("req-disabled"))
  expect(emitToMock).toHaveBeenCalledWith("selection-toolbar", "selection://speech", {
    candidateId: candidate.id,
    requestId: "req-disabled",
    playing: false,
    errorCode: "disabled",
  })
})

it("never replays a native mailbox or writes during a lock transition", async () => {
  takePendingStageMock.mockResolvedValueOnce({ candidate, action: { kind: "remember" } })
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())
  expect(takePendingStageMock).not.toHaveBeenCalled()
  owner = { ...owner, locked: true, accountRevision: owner.accountRevision + 1 }
  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "remember" } })
  await act(async () => deliverStage())
  expect(storeExternalMemoryMock).not.toHaveBeenCalled()
})

it("opens stored result variants only after a successful native reveal", async () => {
  useChatStore.getState().setActiveSession("session-1")
  getCurrentCandidateMock.mockResolvedValue(candidate)
  selectionActionResultMock
    .mockResolvedValueOnce({ result: { kind: "variants", variants: ["First", "Second"] } })
    .mockResolvedValueOnce({ result: { kind: "variants", variants: ["First", "Second"] } })
    .mockResolvedValueOnce({ result: { kind: "variants", variants: ["First", "Second"] } })
  showMainWindowMock.mockResolvedValueOnce(false)
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(handlers.has("selection://open-result")).toBe(true))
  const open = (requestId: string, variantIndex: number) =>
    act(async () => {
      handlers.get("selection://open-result")?.({
        payload: {
          requestId,
          candidateId: candidate.id,
          resultRequestId: "generate-1",
          variantIndex,
        },
      })
    })
  await open("failed", 0)
  expect(useChatStore.getState().contextSelections).toEqual([])
  await open("first", 0)
  await open("second", 1)
  expect(useChatStore.getState().contextSelections).toEqual([
    expect.objectContaining({ candidateId: "candidate-1:result:first", snapshot: "First" }),
    expect.objectContaining({ candidateId: "candidate-1:result:second", snapshot: "Second" }),
  ])
})

it("aborts a running Rewrite and drops its late completion", async () => {
  getCurrentCandidateMock.mockResolvedValue(candidate)
  let resolveModel: ((result: { kind: "text"; text: string }) => void) | undefined
  enhancePromptMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveModel = resolve
      })
  )
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(handlers.has("selection://action-request")).toBe(true))
  await act(async () => {
    handlers.get("selection://action-request")?.({
      payload: {
        requestId: "rewrite-1",
        candidateId: candidate.id,
        actionId: "cognia:rewrite:improve",
      },
    })
  })
  const options = enhancePromptMock.mock.calls[0][2] as { signal: AbortSignal }
  expect(options.signal.aborted).toBe(false)
  await act(async () => {
    handlers.get("selection://action-cancel")?.({ payload: { requestId: "rewrite-1" } })
    resolveModel?.({ kind: "text", text: "late result" })
  })
  expect(options.signal.aborted).toBe(true)
  expect(selectionActionResultMock).not.toHaveBeenCalled()
})

it("marks selection-toolbar-host ready only after listeners attach (#14)", async () => {
  const { listen } = jest.requireMock("@tauri-apps/api/event") as { listen: jest.Mock }
  const original = listen.getMockImplementation()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  listen.mockImplementation(async (event: string, handler: (e: { payload: unknown }) => void) => {
    handlers.set(event, handler)
    await gate
    return jest.fn()
  })
  try {
    render(<SelectionToolbarInitializer />)
    await Promise.resolve()
    expect(markBootCapabilityReadyMock).not.toHaveBeenCalled()
    await act(async () => {
      release()
      await Promise.resolve()
    })
    await waitFor(() =>
      expect(markBootCapabilityReadyMock).toHaveBeenCalledWith("selection-toolbar-host")
    )
  } finally {
    if (original) listen.mockImplementation(original)
    else {
      listen.mockImplementation(
        async (event: string, handler: (e: { payload: unknown }) => void) => {
          handlers.set(event, handler)
          return jest.fn()
        }
      )
    }
  }
})

it("prefers the focused composer destination, exits Canvas guild, and avoids read-only sessions (#09)", async () => {
  useChatStore.getState().setActiveSession("session-global")
  useUIStore.setState({ selectedGuild: { kind: "canvas" } })
  resolveComposerDestinationMock.mockReturnValue({ textarea: () => null })
  composerDestinationSessionMock.mockReturnValue("session-composer")

  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "explain" } })
  await act(async () => deliverStage("req-dest"))

  expect(useChatStore.getState().activeSessionId).toBe("session-composer")
  expect(useUIStore.getState().selectedGuild).toEqual({ kind: "dm" })
  expect(useComposerIntentStore.getState().pendingBySession["session-composer"]?.prompt).toBe(
    "prompts.explain"
  )
  expect(pushMock).toHaveBeenCalledWith("/")

  // A read-only subagent active session falls back to a fresh writable session.
  resolveComposerDestinationMock.mockReturnValue(undefined)
  useChatStore.getState().setActiveSession("subagent-1")
  useSessionStore.setState({
    sessions: [{ id: "subagent-1", kind: "subagent" } as never],
  })
  startNewSessionMock.mockResolvedValueOnce({ id: "fresh-writable" })
  stagePayloadMock.mockReturnValueOnce({
    candidate: { ...candidate, id: "candidate-ro" },
    action: { kind: "explain" },
  })
  await act(async () => deliverStage("req-ro"))

  expect(startNewSessionMock).toHaveBeenCalledTimes(1)
  expect(useComposerIntentStore.getState().pendingBySession["fresh-writable"]?.prompt).toBe(
    "prompts.explain"
  )
})

it("preserves both chips and both prompts for sequential selections before hydration (#10)", async () => {
  useChatStore.getState().setActiveSession("session-1")
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({
    candidate: { ...candidate, id: "c-explain", text: "first excerpt" },
    action: { kind: "explain" },
  })
  await act(async () => deliverStage("req-1"))

  stagePayloadMock.mockReturnValueOnce({
    candidate: { ...candidate, id: "c-translate", text: "second excerpt" },
    action: { kind: "translate", targetLocale: "ja" },
  })
  await act(async () => deliverStage("req-2"))

  expect(useChatStore.getState().contextSelections).toHaveLength(2)
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]?.prompt).toBe(
    "prompts.explain\n\nprompts.translate:languages.ja"
  )
})

it("aborts staging text and generated results if the candidate is dismissed during window reveal (#11)", async () => {
  useChatStore.getState().setActiveSession("session-1")
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  // Dismiss candidate during showMainWindow for text handoff.
  showMainWindowMock.mockImplementationOnce(async () => {
    getCurrentCandidateMock.mockResolvedValue(null)
    return true
  })
  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "explain" } })
  await act(async () => deliverStage("req-dismissed-text"))

  expect(useChatStore.getState().contextSelections).toHaveLength(0)
  expect(useComposerIntentStore.getState().pendingBySession["session-1"]).toBeUndefined()
  expect(finishMock).not.toHaveBeenCalled()

  // Same for Open in Cognia generated result handoff.
  getCurrentCandidateMock.mockResolvedValue(candidate)
  selectionActionResultMock.mockResolvedValueOnce({
    result: { kind: "text", text: "Rewritten output" },
  })
  showMainWindowMock.mockImplementationOnce(async () => {
    getCurrentCandidateMock.mockResolvedValue(null)
    return true
  })
  await act(async () => {
    handlers.get("selection://open-result")?.({
      payload: {
        requestId: "open-dismissed",
        candidateId: candidate.id,
        resultRequestId: "gen-1",
        variantIndex: 0,
      },
    })
  })
  expect(useChatStore.getState().contextSelections).toHaveLength(0)
  expect(emitToMock).toHaveBeenCalledWith(
    "selection-toolbar",
    "selection://open-result-ack",
    expect.objectContaining({ requestId: "open-dismissed", ok: false })
  )
})

it("does not create an orphaned session when window reveal fails and honors a mounted welcome composer (#09, #11)", async () => {
  resolveComposerDestinationMock.mockReturnValue({ textarea: () => null })
  composerDestinationSessionMock.mockReturnValue(null)
  useChatStore.getState().setActiveSession("stale-session")
  showMainWindowMock.mockResolvedValueOnce(false)

  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "explain" } })
  await act(async () => deliverStage("req-reveal-fail"))
  expect(startNewSessionMock).not.toHaveBeenCalled()

  // On a successful reveal from a mounted welcome composer (`session === null`),
  // create a fresh session rather than silently falling back to `stale-session`.
  startNewSessionMock.mockResolvedValueOnce({ id: "fresh-from-welcome", kind: "direct" })
  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "explain" } })
  await act(async () => deliverStage("req-welcome-ok"))
  expect(startNewSessionMock).toHaveBeenCalledTimes(1)
  expect(useComposerIntentStore.getState().pendingBySession["fresh-from-welcome"]?.prompt).toBe(
    "prompts.explain"
  )
  expect(useComposerIntentStore.getState().pendingBySession["stale-session"]).toBeUndefined()
  expect(emitToMock).toHaveBeenCalledWith(
    "selection-toolbar",
    "selection://handoff",
    expect.objectContaining({ candidateId: "candidate-1", active: true })
  )
  expect(emitToMock).toHaveBeenCalledWith(
    "selection-toolbar",
    "selection://handoff",
    expect.objectContaining({ candidateId: "candidate-1", active: false })
  )
})

it("replays a settled NOOP Remember outcome on retry without re-running consolidation (#13)", async () => {
  storeExternalMemoryMock.mockResolvedValueOnce({
    ok: true,
    stored: false,
    consolidated: true,
    applied: ["NOOP"],
  })
  render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(stage()).toBeDefined())

  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "remember" } })
  await act(async () => deliverStage("req-noop-1"))
  stagePayloadMock.mockReturnValueOnce({ candidate, action: { kind: "remember" } })
  await act(async () => deliverStage("req-noop-2"))

  expect(storeExternalMemoryMock).toHaveBeenCalledTimes(1)
  expect(emitToMock).toHaveBeenCalledWith(
    "selection-toolbar",
    "selection://result",
    expect.objectContaining({
      candidateId: "candidate-1",
      requestId: "req-noop-2",
      ok: true,
      outcome: "unchanged",
    })
  )
})

it("keeps selection-toolbar-host ready even if initial catalog publication fails (#14)", async () => {
  getCurrentCandidateMock.mockRejectedValueOnce(new Error("transient ipc error"))
  render(<SelectionToolbarInitializer />)
  await waitFor(() =>
    expect(markBootCapabilityReadyMock).toHaveBeenCalledWith("selection-toolbar-host")
  )
  await Promise.resolve()
  expect(markBootCapabilityFailedMock).not.toHaveBeenCalled()
})
