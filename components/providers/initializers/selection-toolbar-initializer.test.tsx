/**
 * @jest-environment jsdom
 */
import { act, render, waitFor } from "@testing-library/react"

import {
  SELECTION_REQUEST_TIMEOUT_MS,
  SELECTION_SPEECH_HEARTBEAT_MS,
} from "@/lib/tauri/selection-toolbar"
import { SelectionToolbarInitializer } from "./selection-toolbar-initializer"

let owner = { unlockedAccountId: "account-1", accountRevision: 1, locked: false }
let onAccount: ((account: typeof owner) => void) | null = null
jest.mock("@/stores/account/account-store", () => ({
  useAccountStore: Object.assign((selector: (state: typeof owner) => unknown) => selector(owner), {
    getState: () => owner,
    subscribe: (listener: (account: typeof owner) => void) => {
      onAccount = listener
      return jest.fn()
    },
  }),
}))

const handlers = new Map<string, (event: { payload: unknown }) => void>()
const listenMock = jest.fn()
jest.mock("@tauri-apps/api/event", () => ({ listen: (...args: unknown[]) => listenMock(...args) }))

const sendMock = jest.fn()
const handoffMock = jest.fn()
const resultMock = jest.fn()
const finishMock = jest.fn()
const candidateMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  ...jest.requireActual("@/lib/tauri/selection-toolbar"),
  sendSelectionControl: (...args: unknown[]) => sendMock(...args),
  setSelectionMainHandoff: (...args: unknown[]) => handoffMock(...args),
  listenSelectionControl: (...args: unknown[]) => listenMock(...args),
  selectionActionResult: (...args: unknown[]) => resultMock(...args),
  finishSelectionToolbar: (...args: unknown[]) => finishMock(...args),
  getCurrentSelectionCandidate: () => candidateMock(),
}))
const showMainWindowMock = jest.fn()
jest.mock("@/lib/tauri/overlay-windows", () => ({
  showMainWindow: (...args: unknown[]) => showMainWindowMock(...args),
}))
const permissionMock = jest.fn()
const notifyMock = jest.fn()
jest.mock("@/lib/tauri/notification", () => ({
  checkNotificationPermission: () => permissionMock(),
  notify: (...args: unknown[]) => notifyMock(...args),
}))
jest.mock("@/lib/tauri/store", () => ({ getPref: jest.fn(async () => []) }))

const toastMock = Object.assign(jest.fn(), { error: jest.fn() })
jest.mock("sonner", () => ({
  toast: Object.assign((...args: unknown[]) => toastMock(...args), {
    error: (...args: unknown[]) => toastMock.error(...args),
  }),
}))

const rewriteMock = jest.fn()
let utilityClient: { model?: string } | null = {}
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: () => utilityClient,
}))
jest.mock("@/lib/ai/headless-turn-llm-client", () => ({ buildHeadlessTurnLlmClient: () => null }))
jest.mock("@/lib/chat/completion/enhance", () => ({
  ...jest.requireActual("@/lib/chat/completion/enhance"),
  rewriteDocumentText: (...args: unknown[]) => rewriteMock(...args),
}))

const chooseMock = jest.fn()
const deliverMock = jest.fn()
const openDraftMock = jest.fn()
jest.mock("@/lib/selection/deliver-to-chat", () => ({
  chooseChatDraft: () => chooseMock(),
  deliverToChatDraft: (...args: unknown[]) => deliverMock(...args),
  openChatDraft: (...args: unknown[]) => openDraftMock(...args),
}))

const entry = {
  fullId: "plug-a:summarize",
  pluginId: "plug-a",
  id: "summarize",
  title: "Summarize",
  surfaces: ["selection"],
  commandId: "_qa:plug-a:summarize",
  selection: { input: "text", output: "preview" },
}
let eligible: Array<typeof entry> = []
let registered: typeof entry | undefined
jest.mock("@/hooks/plugins/use-plugin-quick-actions", () => ({
  usePluginQuickActions: () => eligible,
}))
jest.mock("@/lib/plugin/registries/quick-action-registry", () => ({
  getQuickAction: () => registered,
}))
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: { getState: () => ({ plugins: { "plug-a": { manifest: { name: "Plug A" } } } }) },
}))
jest.mock("@/lib/i18n/plugin-i18n-registry", () => ({ lookupPluginMessage: () => undefined }))
const consentRespondMock = jest.fn()
jest.mock("@/lib/plugin/security/consent-broker", () => ({
  getPluginConsentBroker: () => ({
    respond: (...args: unknown[]) => consentRespondMock(...args),
  }),
}))
const executePluginMock = jest.fn()
jest.mock("@/lib/selection/plugin-actions", () => ({
  executePluginSelectionQuickAction: (...args: unknown[]) => executePluginMock(...args),
  SelectionQuickActionError: class extends Error {
    constructor(
      public code: string,
      message: string
    ) {
      super(message)
    }
  },
}))

const storeMock = jest.fn()
jest.mock("@/lib/memory/api/store-memory", () => ({
  storeExternalMemory: (...args: unknown[]) => storeMock(...args),
}))

const speakMock = jest.fn()
const stopSpeechMock = jest.fn()
const unwatchMock = jest.fn()
type SpeechUpdate = { playing: boolean; progress?: number; error?: string }
let onSpeech: ((update: SpeechUpdate) => void) | null = null
let speechProvided = true
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async () =>
    speechProvided
      ? {
          readAloud: {
            speakSelection: (...args: unknown[]) => speakMock(...args),
            stopSelection: (...args: unknown[]) => stopSpeechMock(...args),
            watchSelection: (_id: string, onChange: (update: SpeechUpdate) => void) => {
              onSpeech = onChange
              return unwatchMock
            },
          },
        }
      : null,
}))

const pushMock = jest.fn()
const routerMock = { push: (...args: unknown[]) => pushMock(...args) }
jest.mock("next/navigation", () => ({ useRouter: () => routerMock }))
jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, vars?: Record<string, string>) =>
    vars ? `${key}:${Object.values(vars).join(",")}` : key,
}))
const readyMock = jest.fn()
const failedMock = jest.fn()
jest.mock("@/lib/boot/capabilities", () => ({
  markBootCapabilityReady: (...args: unknown[]) => readyMock(...args),
  markBootCapabilityFailed: (...args: unknown[]) => failedMock(...args),
}))

const candidate = {
  id: "candidate-1",
  text: "selected text",
  sourceApp: "TextEdit",
  sourceTitle: "Draft",
  sourceUrl: "https://example.com/docs/page",
  origin: "accessibility",
  capturedAt: 1,
  truncated: false,
  editable: true,
  replaceCapability: "paste",
}
const draft = { session: { id: "session-1" }, chosenFrom: "session-1" }

const mount = async () => {
  const view = render(<SelectionToolbarInitializer />)
  await waitFor(() => expect(readyMock).toHaveBeenCalledWith("selection-toolbar-host"))
  return view
}
const deliver = (event: string, payload: object) =>
  act(async () => {
    handlers.get(event)?.({ payload })
  })
const stage = (action: object, requestId = "r1", candidateId = candidate.id) =>
  deliver("selection://stage", { candidateId, action, requestId })
const execute = (actionId: string, requestId = "r1") =>
  deliver("selection://action-request", { candidateId: candidate.id, actionId, requestId })
const cancel = (requestId = "r1") => deliver("selection://action-cancel", { requestId })
/** The replies sent for one event, without the ids every reply carries. */
const sent = (event: string, requestId = "r1") =>
  sendMock.mock.calls
    .filter(([name, payload]) => name === event && payload.requestId === requestId)
    .map(([, { candidateId: _c, requestId: _r, actionId: _a, ...rest }]) => rest)
const phases = (requestId = "r1") =>
  sent("selection://accepted", requestId).map(({ phase }) => phase)

beforeEach(() => {
  jest.clearAllMocks()
  handlers.clear()
  owner = { unlockedAccountId: "account-1", accountRevision: 1, locked: false }
  listenMock.mockImplementation(
    async (event: string, handler: (event: { payload: unknown }) => void) => {
      handlers.set(event, handler)
      return jest.fn()
    }
  )
  for (const mock of [sendMock, handoffMock, finishMock, notifyMock]) {
    mock.mockResolvedValue(undefined)
  }
  resultMock.mockResolvedValue(null)
  candidateMock.mockResolvedValue(candidate)
  showMainWindowMock.mockResolvedValue(true)
  permissionMock.mockResolvedValue("granted")
  chooseMock.mockResolvedValue(draft)
  deliverMock.mockReturnValue({ opened: true })
  utilityClient = {}
  rewriteMock.mockResolvedValue({ kind: "rewrite", text: "Better text" })
  eligible = []
  registered = undefined
  executePluginMock.mockResolvedValue(undefined)
  storeMock.mockResolvedValue({ ok: true, stored: true, consolidated: false, applied: ["ADD"] })
  speakMock.mockResolvedValue(undefined)
  speechProvided = true
  onSpeech = null
})

describe("handing text to a chat", () => {
  it("adds the reference and the instruction to the draft in one step", async () => {
    await mount()
    await stage({ kind: "explain" })

    expect(deliverMock).toHaveBeenCalledWith(draft, {
      candidateId: "candidate-1",
      prompt: "prompts.explain",
      mode: "append",
      contextSelections: [
        {
          kind: "external",
          candidateId: "candidate-1",
          title: "Draft",
          snapshot: "selected text",
          comment: "",
          sourceApp: "TextEdit",
          sourceTitle: "Draft",
          sourceUrl: "https://example.com/docs/page",
          capturedAt: 1,
          origin: "accessibility",
          truncated: false,
        },
      ],
    })
    expect(pushMock).toHaveBeenCalledWith("/")
    expect(finishMock).toHaveBeenCalledWith("candidate-1")
    expect(phases()).toEqual(["received", "committed"])
    expect(sent("selection://result")).toEqual([{ ok: true }])
  })

  it.each([
    ["const answer = value => value + 1;", { kind: "explain" }, "prompts.explainCode"],
    ["Hello world", { kind: "translate", targetLocale: "ja" }, "prompts.translate:languages.ja"],
    [
      "こんにちは世界",
      { kind: "translate", targetLocale: "en" },
      "prompts.translateDetected:Japanese,languages.en",
    ],
    ["12.5 km", { kind: "convertUnit" }, "prompts.convertMeasurement"],
    ["selected text", { kind: "ask" }, null],
  ])("starts %j with the matching instruction", async (text, action, prompt) => {
    candidateMock.mockResolvedValue({ ...candidate, text })
    await mount()
    await stage(action)
    const given = deliverMock.mock.calls[0][1].prompt
    if (typeof prompt === "string" && prompt.startsWith("prompts.translateDetected")) {
      expect(given).toMatch(/^prompts\.translateDetected:.+,languages\.en$/)
    } else expect(given).toBe(prompt)
  })

  it("does not pull the user out of a conversation they moved to meanwhile", async () => {
    deliverMock.mockReturnValue({ opened: false })
    await mount()
    await stage({ kind: "ask" })

    expect(pushMock).not.toHaveBeenCalled()
    const [message, options] = toastMock.mock.calls[0]
    expect(message).toBe("draftWaiting")
    options.action.onClick()
    expect(openDraftMock).toHaveBeenCalledWith(draft)
    expect(pushMock).toHaveBeenCalledWith("/")
  })

  it.each([
    ["windowUnavailable", () => showMainWindowMock.mockResolvedValue(false)],
    ["destinationUnavailable", () => chooseMock.mockRejectedValue(new Error("db"))],
    [
      "stale",
      () =>
        showMainWindowMock.mockImplementation(async () => {
          candidateMock.mockResolvedValue(null)
          return true
        }),
    ],
  ])("adds nothing and says why when it is %s", async (reason, arrange) => {
    arrange()
    await mount()
    await stage({ kind: "explain" })
    expect(deliverMock).not.toHaveBeenCalled()
    expect(finishMock).not.toHaveBeenCalled()
    expect(sent("selection://result")).toEqual([{ ok: false, reason }])
  })

  it("adds nothing after the user cancelled while the window was opening", async () => {
    let show!: (shown: boolean) => void
    showMainWindowMock.mockReturnValue(new Promise((resolve) => (show = resolve)))
    await mount()
    await stage({ kind: "explain" })
    await cancel()
    await act(async () => show(true))
    expect(deliverMock).not.toHaveBeenCalled()
    expect(sent("selection://result")).toEqual([])
    expect(handoffMock).toHaveBeenLastCalledWith("candidate-1", false)
  })

  it("delivers a repeated request once", async () => {
    await mount()
    await stage({ kind: "ask" })
    await stage({ kind: "ask" })
    expect(deliverMock).toHaveBeenCalledTimes(1)
  })

  it("opens the shown variant as generated text that keeps its source", async () => {
    resultMock.mockResolvedValue({
      attribution: "Cognia · small",
      result: { kind: "variants", variants: ["First", "Second"] },
    })
    candidateMock.mockResolvedValue({ ...candidate, origin: "ocr", truncated: true })
    await mount()
    await deliver("selection://open-result", {
      requestId: "open-1",
      candidateId: "candidate-1",
      resultRequestId: "generate-1",
      variantIndex: 1,
    })
    expect(deliverMock.mock.calls[0][1]).toMatchObject({
      prompt: null,
      contextSelections: [
        {
          candidateId: "candidate-1:result:open-1",
          title: "Draft",
          snapshot: "Second",
          sourceApp: "TextEdit",
          origin: "ocr",
          truncated: true,
          generated: { by: "Cognia · small" },
        },
      ],
    })
    expect(sent("selection://open-result-ack", "open-1")).toEqual([{ ok: true }])
  })

  it("acknowledges a result it could not open, with the reason", async () => {
    await mount()
    await deliver("selection://open-result", {
      requestId: "open-1",
      candidateId: "candidate-1",
      resultRequestId: "gone",
      variantIndex: 0,
    })
    expect(sent("selection://open-result-ack", "open-1")).toEqual([{ ok: false, reason: "stale" }])
  })
})

describe("remember", () => {
  it("writes without raising the window and reports the outcome", async () => {
    await mount()
    await stage({ kind: "remember" })
    expect(storeMock).toHaveBeenCalledWith(
      {
        text: "selected text",
        tags: ["selection", "TextEdit"],
        source: {},
        operationId: "selection-remember:candidate-1",
      },
      { channel: "selection" },
      undefined,
      { databaseScope: expect.objectContaining({ assertActive: expect.any(Function) }) }
    )
    expect(phases()).toEqual(["received", "committed"])
    expect(sent("selection://result")).toEqual([{ ok: true, outcome: "added" }])
    expect(showMainWindowMock).not.toHaveBeenCalled()
  })

  it("tags text that was recognised, cut short or read from the clipboard", async () => {
    await mount()
    candidateMock.mockResolvedValue({ ...candidate, id: "a", origin: "ocr", truncated: true })
    await stage({ kind: "remember" }, "r1", "a")
    candidateMock.mockResolvedValue({
      ...candidate,
      id: "b",
      origin: "clipboard",
      sourceApp: "Clipboard",
    })
    await stage({ kind: "remember" }, "r2", "b")
    expect(storeMock.mock.calls.map(([input]) => input.tags)).toEqual([
      ["selection", "TextEdit", "ocr", "truncated"],
      ["selection", "clipboard"],
    ])
  })

  it.each([
    [["UPDATE"], true, "updated"],
    [["DELETE", "ADD"], true, "replaced"],
    [["NOOP"], false, "unchanged"],
    [["CONFLICT"], true, "conflict"],
  ])("reports %j as its own outcome", async (applied, stored, outcome) => {
    storeMock.mockResolvedValue({ ok: true, stored, consolidated: true, applied })
    await mount()
    await stage({ kind: "remember" })
    expect(sent("selection://result")).toEqual([{ ok: true, outcome }])
  })

  it("answers a repeat from the first write, and writes again after a failure", async () => {
    await mount()
    await stage({ kind: "remember" }, "r1")
    await stage({ kind: "remember" }, "r2")
    expect(storeMock).toHaveBeenCalledTimes(1)
    expect(sent("selection://result", "r2")).toEqual([{ ok: true, outcome: "added" }])

    storeMock.mockResolvedValue({ ok: false, reason: "pii_blocked" })
    candidateMock.mockResolvedValue({ ...candidate, id: "other" })
    await stage({ kind: "remember" }, "r3", "other")
    await stage({ kind: "remember" }, "r4", "other")
    expect(storeMock).toHaveBeenCalledTimes(3)
    expect(sent("selection://result", "r4")).toEqual([{ ok: false, reason: "pii_blocked" }])
  })

  it("keeps a write that started, whatever the user cancels afterwards", async () => {
    let write!: (result: object) => void
    storeMock.mockReturnValue(new Promise((resolve) => (write = resolve)))
    await mount()
    await stage({ kind: "remember" })
    await cancel()
    await act(async () => write({ ok: true, stored: true, applied: ["ADD"] }))
    expect(sent("selection://result")).toEqual([{ ok: true, outcome: "added" }])
  })

  it("tells the user elsewhere when a write fails after the toolbar is gone", async () => {
    let fail!: (error: Error) => void
    storeMock.mockReturnValue(new Promise((_, reject) => (fail = reject)))
    await mount()
    await stage({ kind: "remember" })
    candidateMock.mockResolvedValue(null)
    await act(async () => fail(new Error("dexie is closed")))
    expect(notifyMock).toHaveBeenCalledWith({ title: "title", body: "errors.rememberFailed" })
    expect(sent("selection://result")).toEqual([])
  })

  it("opens the memory it wrote", async () => {
    storeMock.mockResolvedValue({ ok: true, stored: true, applied: ["CONFLICT"], memoryId: "m 1" })
    await mount()
    await stage({ kind: "remember" })
    await execute("cognia:open-memory", "r2")
    expect(showMainWindowMock).toHaveBeenCalledWith({ checked: true })
    expect(pushMock).toHaveBeenCalledWith("/memory?id=m%201")
    expect(finishMock).toHaveBeenCalledWith("candidate-1")
  })
})

describe("speak", () => {
  const playing = async (requestId = "r1") => {
    await stage({ kind: "speak" }, requestId)
    await act(async () => onSpeech?.({ playing: true, progress: 0.5 }))
  }

  it("streams playback under its request and keeps reporting while it plays", async () => {
    speakMock.mockReturnValue(new Promise(() => {}))
    await mount()
    jest.useFakeTimers()
    try {
      await playing()
      act(() => void jest.advanceTimersByTime(SELECTION_SPEECH_HEARTBEAT_MS))
      expect(sent("selection://speech")).toEqual([
        { playing: true, progress: 0.5 },
        { playing: true, progress: 0.5 },
      ])
      await act(async () => onSpeech?.({ playing: false }))
      act(() => void jest.advanceTimersByTime(SELECTION_SPEECH_HEARTBEAT_MS * 3))
      expect(sent("selection://speech")).toHaveLength(3)
      expect(sent("selection://speech")[2]).toEqual({ playing: false })
      expect(unwatchMock).toHaveBeenCalled()
    } finally {
      jest.useRealTimers()
    }
  })

  it("stops only the playback the toolbar means", async () => {
    speakMock.mockReturnValue(new Promise(() => {}))
    await mount()
    await playing("r2")
    await deliver("selection://speech-stop", { requestId: "r1" })
    expect(stopSpeechMock).not.toHaveBeenCalled()
    await deliver("selection://speech-stop", { requestId: "r2" })
    expect(stopSpeechMock).toHaveBeenCalledWith("candidate-1")
    expect(sent("selection://speech", "r2").at(-1)).toEqual({ playing: false })
  })

  it("never starts playback that was cancelled while it was loading", async () => {
    speakMock.mockImplementation(async ({ beforeStart }) => beforeStart())
    let read!: (value: typeof candidate) => void
    candidateMock.mockReturnValueOnce(new Promise((resolve) => (read = resolve)))
    await mount()
    await stage({ kind: "speak" })
    await cancel()
    await act(async () => read(candidate))
    expect(speakMock).not.toHaveBeenCalled()
  })

  it.each([
    ["noKey", () => speakMock.mockRejectedValue(new Error("no provider key"))],
    [
      "piiBlocked",
      () =>
        speakMock.mockImplementation(async () => {
          onSpeech?.({ playing: true })
          onSpeech?.({ playing: false, error: "Blocked sensitive content" })
        }),
    ],
    ["disabled", () => {}],
    ["disabled", () => (speechProvided = false)],
    ["failed", () => candidateMock.mockResolvedValue(null)],
  ])("ends with %s instead of looking finished", async (errorCode, arrange) => {
    arrange()
    await mount()
    await stage({ kind: "speak" })
    expect(sent("selection://speech").at(-1)).toEqual({ playing: false, errorCode })
  })
})

describe("running an action here", () => {
  it("rewrites the selection and stores the result for the toolbar", async () => {
    utilityClient = { model: "small" }
    await mount()
    await execute("cognia:rewrite:improve")
    expect(rewriteMock).toHaveBeenCalledWith("selected text", "improve", {
      client: utilityClient,
      signal: expect.any(AbortSignal),
    })
    expect(resultMock).toHaveBeenCalledWith(
      "candidate-1",
      "r1",
      expect.objectContaining({
        ok: true,
        result: { kind: "text", text: "Better text" },
        attribution: "cogniaAttribution · small",
        output: "replace",
      })
    )
    expect(sent("selection://action-result")).toEqual([{ ok: true, stored: true }])
  })

  it.each([
    ["pii", "piiBlocked"],
    ["tooLong", "tooLong"],
    ["no-output", "noOutput"],
  ])("reports a rewrite skipped for %s", async (reason, error) => {
    rewriteMock.mockResolvedValue({ kind: "skipped", reason })
    await mount()
    await execute("cognia:rewrite:concise")
    expect(sent("selection://action-result")).toEqual([{ ok: false, error }])
  })

  it("says when no model is set up", async () => {
    utilityClient = null
    await mount()
    await execute("cognia:rewrite:improve")
    expect(sent("selection://action-result")).toEqual([{ ok: false, error: "noModel" }])
  })

  it("drops a result that arrives after the user cancelled", async () => {
    let finish!: (result: object) => void
    rewriteMock.mockReturnValue(new Promise((resolve) => (finish = resolve)))
    await mount()
    await execute("cognia:rewrite:improve")
    await cancel()
    await act(async () => finish({ kind: "rewrite", text: "late" }))
    expect(rewriteMock.mock.calls[0][2].signal.aborted).toBe(true)
    expect(resultMock).not.toHaveBeenCalled()
    expect(sent("selection://action-result")).toEqual([])
  })

  it("reports running out of time as that, not as a cancellation", async () => {
    rewriteMock.mockReturnValue(new Promise(() => {}))
    await mount()
    jest.useFakeTimers()
    try {
      await execute("cognia:rewrite:improve")
      await act(async () => void jest.advanceTimersByTime(SELECTION_REQUEST_TIMEOUT_MS))
      expect(sent("selection://action-result")).toEqual([{ ok: false, error: "timeout" }])
    } finally {
      jest.useRealTimers()
    }
  })

  it("runs a plugin action and names the plugin, not its id", async () => {
    eligible = [entry]
    registered = entry
    executePluginMock.mockResolvedValue({ kind: "text", text: "Summary" })
    await mount()
    await execute("plug-a:summarize")
    expect(resultMock).toHaveBeenCalledWith(
      "candidate-1",
      "r1",
      expect.objectContaining({
        result: { kind: "text", text: "Summary" },
        attribution: "Plug A",
        output: "preview",
      })
    )
  })

  it.each([
    ["its condition no longer holds", [], entry],
    ["it was replaced", [entry], { ...entry }],
    ["it was removed", [], undefined],
  ])("does not run a plugin action when %s", async (_why, offered, current) => {
    eligible = offered
    registered = current
    await mount()
    await execute("plug-a:summarize")
    expect(executePluginMock).not.toHaveBeenCalled()
    expect(sent("selection://action-result")).toEqual([{ ok: false, error: "unavailable" }])
  })

  it("asks for consent in words the user knows, and passes the answer on once", async () => {
    eligible = [entry]
    registered = entry
    let allow!: (value: undefined) => void
    executePluginMock.mockImplementation(async (_entry, _candidate, _types, { emitConsent }) => {
      await emitConsent({ requestId: "prompt-1" })
      return new Promise((resolve) => (allow = resolve))
    })
    await mount()
    await execute("plug-a:summarize")
    expect(sendMock).toHaveBeenCalledWith("selection://consent", {
      candidateId: "candidate-1",
      actionRequestId: "r1",
      promptId: "prompt-1",
      pluginId: "plug-a",
      pluginName: "Plug A",
      actionTitle: "Summarize",
      output: "preview",
    })
    const respond = (promptId: string) =>
      deliver("selection://consent-response", {
        actionRequestId: "r1",
        promptId,
        allow: true,
        persist: "session",
      })
    await respond("prompt-0")
    expect(consentRespondMock).not.toHaveBeenCalled()
    await respond("prompt-1")
    expect(consentRespondMock).toHaveBeenCalledWith("prompt-1", { allow: true, persist: "session" })
    await act(async () => allow(undefined))
    await respond("prompt-1")
    expect(consentRespondMock).toHaveBeenCalledTimes(1)
  })

  it("never touches a password field", async () => {
    candidateMock.mockResolvedValue({ ...candidate, sourceSubrole: "AXSecureTextField" })
    await mount()
    await execute("cognia:rewrite:improve")
    expect(rewriteMock).not.toHaveBeenCalled()
    expect(sent("selection://action-result")).toEqual([{ ok: false, error: "stale" }])
  })
})

describe("the action catalog", () => {
  const published = () =>
    sendMock.mock.calls
      .filter(([event]) => event === "selection://action-catalog")
      .map(([, payload]) => payload)
  const request = (revision: string | null) =>
    deliver("selection://action-catalog-request", { revision })

  it("is sent once per change and again only to a toolbar that lacks it", async () => {
    eligible = [entry]
    const { rerender } = await mount()
    expect(published()).toHaveLength(1)
    const [{ revision, actions }] = published()
    expect(actions).toEqual([
      expect.objectContaining({ id: "plug-a:summarize", attribution: "Plug A" }),
    ])

    eligible = [{ ...entry }]
    rerender(<SelectionToolbarInitializer />)
    await request(revision)
    expect(published()).toHaveLength(1)
    await request(null)
    expect(published()).toHaveLength(2)
    expect(published()[1]).toEqual({ revision, actions })

    eligible = []
    rerender(<SelectionToolbarInitializer />)
    expect(published()).toHaveLength(3)
    expect(published()[2]).toEqual({ revision: expect.not.stringMatching(revision), actions: [] })
  })

  it("does not decide whether the host is ready", async () => {
    sendMock.mockRejectedValue(new Error("the toolbar is off"))
    await mount()
    expect(failedMock).not.toHaveBeenCalled()
  })
})

describe("a shortcut that found nothing to read", () => {
  it.each([
    ["selection", "secure", "captureFailed.secure"],
    ["selection", "noText", "captureFailed.noText"],
    ["clipboard", "noText", "captureFailed.clipboardEmpty"],
  ])("explains %s %s through the system", async (source, reason, body) => {
    await mount()
    await deliver("selection://capture-failed", { source, reason })
    expect(notifyMock).toHaveBeenCalledWith({ title: "title", body })
    expect(toastMock.error).not.toHaveBeenCalled()
  })

  it("falls back to the window when the system may not notify", async () => {
    permissionMock.mockResolvedValue("denied")
    await mount()
    await deliver("selection://capture-failed", { source: "selection", reason: "permission" })
    expect(notifyMock).not.toHaveBeenCalled()
    expect(toastMock.error).toHaveBeenCalledWith("captureFailed.permission")
  })
})

describe("ownership", () => {
  it("ends everything silently and closes the toolbar when the account locks", async () => {
    rewriteMock.mockReturnValue(new Promise(() => {}))
    await mount()
    await execute("cognia:rewrite:improve")
    owner = { ...owner, locked: true }
    await act(async () => onAccount?.(owner))
    expect(rewriteMock.mock.calls[0][2].signal.aborted).toBe(true)
    expect(sent("selection://action-result")).toEqual([])
    expect(finishMock).toHaveBeenCalledWith("candidate-1")

    await stage({ kind: "remember" }, "r2")
    expect(storeMock).not.toHaveBeenCalled()
  })

  it("is ready only once every listener is attached", async () => {
    let attach!: () => void
    const gate = new Promise<void>((resolve) => (attach = resolve))
    listenMock.mockImplementation(async () => {
      await gate
      return jest.fn()
    })
    render(<SelectionToolbarInitializer />)
    await act(async () => {})
    expect(readyMock).not.toHaveBeenCalled()
    await act(async () => attach())
    expect(readyMock).toHaveBeenCalledWith("selection-toolbar-host")
  })

  it("reports a listener that could not attach", async () => {
    listenMock.mockRejectedValue(new Error("denied"))
    render(<SelectionToolbarInitializer />)
    await waitFor(() => expect(failedMock).toHaveBeenCalled())
    expect(readyMock).not.toHaveBeenCalled()
  })

  it("disposes listeners that attach after it is gone", async () => {
    let attach!: () => void
    const gate = new Promise<void>((resolve) => (attach = resolve))
    const disposers: jest.Mock[] = []
    listenMock.mockImplementation(async () => {
      await gate
      disposers.push(jest.fn())
      return disposers.at(-1)
    })
    const { unmount } = render(<SelectionToolbarInitializer />)
    unmount()
    await act(async () => attach())
    expect(disposers).toHaveLength(8)
    for (const dispose of disposers) expect(dispose).toHaveBeenCalled()
  })
})
