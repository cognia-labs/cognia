/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

jest.mock("motion/react", () => jest.requireActual("../../__mocks__/motion-react.js"))

const listeners = new Map<string, (event: { payload: unknown }) => void>()
const emitToMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(event, handler)
    return jest.fn()
  },
  emitTo: (...args: unknown[]) => emitToMock(...args),
}))

jest.mock("@/lib/tauri", () => ({ isTauri: () => true }))
jest.mock("@/lib/tauri/os", () => ({ isMacPlatform: () => true }))

const executeMock = jest.fn().mockResolvedValue(undefined)
const currentMock = jest.fn()
const revealMock = jest.fn().mockResolvedValue(undefined)
const interactiveMock = jest.fn().mockResolvedValue(undefined)
const keepAliveMock = jest.fn().mockResolvedValue(undefined)
const finishMock = jest.fn().mockResolvedValue(undefined)
const chordsMock = jest.fn()
const replaceMock = jest.fn()
const undoMock = jest.fn()
const actionResultMock = jest.fn()
const copyResultMock = jest.fn().mockResolvedValue(undefined)
const regionCapabilitiesMock = jest.fn()
const regionStartMock = jest.fn()
jest.mock("@/lib/tauri/selection-toolbar", () => ({
  ...jest.requireActual("@/lib/tauri/selection-toolbar"),
  sendSelectionControl: (event: string, payload: unknown) => emitToMock("main", event, payload),
  listenSelectionControl: (event: string, handler: (event: { payload: unknown }) => void) =>
    jest.requireMock("@tauri-apps/api/event").listen(event, handler),
  SELECTION_CANDIDATE_EVENT: "selection://candidate",
  SELECTION_DISMISS_EVENT: "selection://dismiss",
  SELECTION_ESCAPE_EVENT: "selection://escape",
  SELECTION_SHORTCUT_EVENT: "selection://shortcut",
  SELECTION_RESULT_EVENT: "selection://result",
  SELECTION_SPEECH_EVENT: "selection://speech",
  SELECTION_SPEECH_STOP_EVENT: "selection://speech-stop",
  SELECTION_ACTION_CATALOG_EVENT: "selection://action-catalog",
  SELECTION_ACTION_REQUEST_EVENT: "selection://action-request",
  SELECTION_ACTION_RESULT_EVENT: "selection://action-result",
  SELECTION_ACTION_LAYOUT_PREF: "selectionToolbar.actionLayout.v1",
  SELECTION_OPEN_RESULT_EVENT: "selection://open-result",
  SELECTION_SHADOW_PAD: 20,
  executeSelectionToolbarAction: (...args: unknown[]) => executeMock(...args),
  getCurrentSelectionCandidate: () => currentMock(),
  revealSelectionToolbar: (...args: unknown[]) => revealMock(...args),
  setSelectionToolbarInteractive: (...args: unknown[]) => interactiveMock(...args),
  setSelectionToolbarKeepAlive: (...args: unknown[]) => keepAliveMock(...args),
  finishSelectionToolbar: (...args: unknown[]) => finishMock(...args),
  selectionActionResult: (...args: unknown[]) => actionResultMock(...args),
  listShortcutChords: () => chordsMock(),
  replaceCurrentSelection: (...args: unknown[]) => replaceMock(...args),
  undoSelectionReplacement: (...args: unknown[]) => undoMock(...args),
  copySelectionActionResult: (...args: unknown[]) => copyResultMock(...args),
  getRegionPickerCapabilitiesFromToolbar: () => regionCapabilitiesMock(),
  startRegionPickerFromToolbar: () => regionStartMock(),
}))

const getPrefMock = jest.fn()
const setPrefMock = jest.fn().mockResolvedValue(undefined)
jest.mock("@/lib/tauri/store", () => ({
  getPref: (...args: unknown[]) => getPrefMock(...args),
  setPref: (...args: unknown[]) => setPrefMock(...args),
}))

jest.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({
    number: (value: number, opts?: Intl.NumberFormatOptions) =>
      new Intl.NumberFormat("en-US", opts).format(value),
  }),
}))

// Geometry is exercised in its own suite; here it only has to report "measured"
// so the reveal path runs.
let placement: "above" | "below" = "above"
let measured = true
jest.mock("./use-selection-toolbar-geometry", () => ({
  useSelectionToolbarGeometry: () => ({
    shellRef: { current: null },
    capsuleRef: { current: null },
    panelRef: { current: null },
    ghostRef: { current: null },
    placement,
    measured,
    remeasure: jest.fn(),
  }),
}))

import { SelectionToolbarView } from "./selection-toolbar-view"

const candidate = {
  id: "candidate-1",
  // Prose on purpose. A short phrase classifies as a search `term`, which
  // mints a contextual button that takes the last slot from `speak` — correct
  // behaviour, covered in `selection-toolbar-actions.test.ts`, but it would
  // couple every test here to the classifier. These tests are about the
  // toolbar's wiring, so they use text that earns exactly the stable six.
  text: "The selected sentence the toolbar is acting on, long enough not to read as a query.",
  sourceApp: "TextEdit",
  sourceTitle: "Draft",
  origin: "accessibility" as const,
  capturedAt: 1,
  truncated: false,
  editable: true,
  replaceCapability: "paste" as const,
}

function emit(event: string, payload: unknown) {
  if (event === "selection://candidate") currentMock.mockResolvedValue(payload)
  if (event === "selection://dismiss") currentMock.mockResolvedValue(null)
  return act(async () => {
    listeners.get(event)?.({ payload })
  })
}

function capsule() {
  return screen.getByTestId("selection-toolbar-capsule")
}

beforeEach(() => {
  listeners.clear()
  jest.clearAllMocks()
  placement = "above"
  measured = true
  currentMock.mockResolvedValue(candidate)
  chordsMock.mockResolvedValue({ "selection.copy": "alt+shift+1" })
  getPrefMock.mockResolvedValue(null)
  replaceMock.mockResolvedValue({ replaced: true, undoExpiresAt: Date.now() + 8_000 })
  undoMock.mockResolvedValue(true)
  regionCapabilitiesMock.mockResolvedValue({
    supported: false,
    platform: "linux",
    platformSupported: false,
    screenRecording: "notRequired",
    accessibility: "notRequired",
    elementSnap: false,
    rollout: {
      enabled: false,
      elementSnap: false,
      defaults: { enabled: false, elementSnap: false },
      preferences: {},
    },
  })
  regionStartMock.mockResolvedValue("session-1")
})

const SUPPORTED_REGION_PICKER = {
  supported: true,
  platform: "macos",
  platformSupported: true,
  screenRecording: "granted",
  accessibility: "granted",
  elementSnap: true,
  rollout: {
    enabled: true,
    elementSnap: true,
    defaults: { enabled: false, elementSnap: false },
    preferences: { enabled: true, elementSnap: true },
  },
}

describe("SelectionToolbarView", () => {
  describe("Capture region", () => {
    it("is offered behind More where the picker exists and starts it as the toolbar", async () => {
      regionCapabilitiesMock.mockResolvedValue(SUPPORTED_REGION_PICKER)
      render(<SelectionToolbarView />)
      await screen.findByRole("button", { name: "copy" })
      fireEvent.click(await screen.findByRole("button", { name: "more" }))
      fireEvent.click(await screen.findByRole("menuitem", { name: /captureRegion/ }))
      await waitFor(() => expect(regionStartMock).toHaveBeenCalledTimes(1))
      // Nothing the selection's text actions use: the picker ignores the text.
      expect(executeMock).not.toHaveBeenCalled()
    })

    it("says where to look when the host refuses to start", async () => {
      regionCapabilitiesMock.mockResolvedValue(SUPPORTED_REGION_PICKER)
      regionStartMock.mockRejectedValue({
        code: "permissionRequired",
        permission: "screenRecording",
      })
      render(<SelectionToolbarView />)
      await screen.findByRole("button", { name: "copy" })
      fireEvent.click(await screen.findByRole("button", { name: "more" }))
      fireEvent.click(await screen.findByRole("menuitem", { name: /captureRegion/ }))
      expect(await screen.findByText("errors.captureRegionPermission")).toBeInTheDocument()
    })

    it("disappears when the picker is switched off in Settings while the toolbar is up", async () => {
      regionCapabilitiesMock.mockResolvedValue(SUPPORTED_REGION_PICKER)
      render(<SelectionToolbarView />)
      await screen.findByRole("button", { name: "copy" })
      expect(await screen.findByRole("button", { name: "more" })).toBeInTheDocument()
      await waitFor(() => expect(listeners.has("region-picker://capabilities")).toBe(true))
      await act(async () => {
        listeners.get("region-picker://capabilities")!({
          payload: {
            ...SUPPORTED_REGION_PICKER,
            supported: false,
            elementSnap: false,
            rollout: {
              ...SUPPORTED_REGION_PICKER.rollout,
              enabled: false,
              preferences: { enabled: false },
            },
          },
        })
      })
      await waitFor(() => expect(screen.queryByRole("button", { name: "more" })).toBeNull())
    })

    it("never appears where the picker is dormant", async () => {
      render(<SelectionToolbarView />)
      await screen.findByRole("button", { name: "copy" })
      await waitFor(() => expect(regionCapabilitiesMock).toHaveBeenCalled())
      expect(screen.queryByRole("button", { name: "more" })).toBeNull()
      expect(screen.queryByRole("button", { name: /captureRegion/ })).toBeNull()
    })

    it("is withheld from a password field with every other action", async () => {
      regionCapabilitiesMock.mockResolvedValue(SUPPORTED_REGION_PICKER)
      currentMock.mockResolvedValue({ ...candidate, sourceSubrole: "AXSecureTextField" })
      render(<SelectionToolbarView />)
      await waitFor(() => expect(regionCapabilitiesMock).toHaveBeenCalled())
      await act(async () => {})
      expect(screen.queryByRole("button", { name: "more" })).toBeNull()
      expect(screen.queryByRole("button", { name: /captureRegion/ })).toBeNull()
      expect(screen.queryByRole("button", { name: "copy" })).toBeNull()
    })
  })

  it("hydrates the live candidate and reveals the window once it has been measured", async () => {
    render(<SelectionToolbarView />)
    expect(await screen.findByRole("button", { name: "copy" })).toBeInTheDocument()
    await waitFor(() => expect(revealMock).toHaveBeenCalledWith("candidate-1"))
    expect(document.documentElement).toHaveAttribute("data-selection-toolbar")
  })

  it("renders host-owned More actions and previews a normalized plugin result", async () => {
    render(<SelectionToolbarView />)
    await screen.findByRole("button", { name: "copy" })
    await emit("selection://action-catalog", {
      candidateId: "candidate-1",
      actions: [
        {
          id: "cognia:rewrite",
          title: "Rewrite",
          source: "cognia",
          input: "text",
          output: "replace",
          children: [{ id: "cognia:rewrite:improve", title: "Improve" }],
        },
        {
          id: "plug-a:summarize",
          title: "Summarize",
          source: "plugin",
          pluginId: "plug-a",
          input: "text",
          output: "preview",
        },
      ],
    })

    fireEvent.click(screen.getByRole("button", { name: "more" }))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Summarize/ }))
    const requestCall = emitToMock.mock.calls.find(
      (call) => call[1] === "selection://action-request"
    )
    expect(requestCall).toBeDefined()
    const request = requestCall?.[2] as {
      requestId: string
      candidateId: string
      actionId: string
    }
    expect(request).toEqual(
      expect.objectContaining({ candidateId: "candidate-1", actionId: "plug-a:summarize" })
    )

    await emit("selection://consent", {
      candidateId: candidate.id,
      actionRequestId: request.requestId,
      promptId: "consent-1",
      pluginId: "plug-a",
      reason: "Allow selection access?",
    })
    expect(screen.getByText("Allow selection access?")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "actions.allowOnce" }))
    expect(emitToMock).toHaveBeenCalledWith(
      "main",
      "selection://consent-response",
      expect.objectContaining({ promptId: "consent-1", allow: true, persist: false })
    )

    actionResultMock.mockResolvedValueOnce({
      ...request,
      ok: true,
      result: { kind: "text", text: "A concise summary" },
      attribution: "plug-a",
      output: "preview",
    })
    await emit("selection://action-result", { ...request, ok: true, stored: true })
    expect(screen.getByText("A concise summary")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "replace" })).not.toBeInTheDocument()
  })

  it("does not reveal an unmeasured window, which on Windows would paint black", async () => {
    measured = false
    render(<SelectionToolbarView />)
    await screen.findByRole("button", { name: "copy" })
    expect(revealMock).not.toHaveBeenCalled()
  })

  it("shows a checkmark for copy and only then releases the toolbar", async () => {
    jest.useFakeTimers({ doNotFake: ["queueMicrotask"] })
    try {
      render(<SelectionToolbarView />)
      await act(async () => {})
      fireEvent.click(within(capsule()).getByRole("button", { name: "copy" }))
      await act(async () => {})

      expect(executeMock).toHaveBeenCalledWith("candidate-1", { kind: "copy" }, expect.any(String))
      expect(finishMock).not.toHaveBeenCalled()
      await act(async () => {
        jest.advanceTimersByTime(420)
      })
      expect(finishMock).toHaveBeenCalledWith("candidate-1")
    } finally {
      jest.useRealTimers()
    }
  })

  it("leaves handoff actions to Rust rather than holding the toolbar open", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "ask" }))
    await act(async () => {})
    expect(executeMock).toHaveBeenCalledWith("candidate-1", { kind: "ask" }, expect.any(String))
    expect(finishMock).not.toHaveBeenCalled()
  })

  it("waits for the main window before deciding a memory succeeded", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "remember" }))
    await act(async () => {})
    const requestId = executeMock.mock.calls.at(-1)?.[2] as string
    expect(finishMock).not.toHaveBeenCalled()

    await emit("selection://result", {
      candidateId: "candidate-1",
      requestId,
      action: "remember",
      ok: true,
      outcome: "added",
    })
    expect(finishMock).not.toHaveBeenCalled() // the ✓ still has to be seen
  })

  it("surfaces a PII block instead of vanishing silently", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "remember" }))
    await act(async () => {})
    const requestId = executeMock.mock.calls.at(-1)?.[2] as string
    await emit("selection://result", {
      candidateId: "candidate-1",
      requestId,
      action: "remember",
      ok: false,
      reason: "pii_blocked",
    })
    expect(screen.getByRole("alert")).toHaveTextContent("errors.piiBlocked")
  })

  it("ignores a result meant for a superseded candidate", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "remember" }))
    await act(async () => {})
    const requestId = executeMock.mock.calls.at(-1)?.[2] as string
    await emit("selection://result", {
      candidateId: "other",
      requestId,
      ok: false,
      reason: "pii_blocked",
    })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("drives the transport from main-window playback and releases when it ends", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "speak" }))
    await act(async () => {})
    const requestId = executeMock.mock.calls.at(-1)?.[2] as string

    await emit("selection://speech", {
      candidateId: "candidate-1",
      requestId,
      playing: true,
      progress: 0.3,
    })
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "30")

    await emit("selection://speech", {
      candidateId: "candidate-1",
      requestId,
      playing: false,
    })
    expect(finishMock).toHaveBeenCalledWith("candidate-1")
  })

  it("asks the main window to stop speech rather than stopping a player it does not own", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "speak" }))
    await act(async () => {})
    const requestId = executeMock.mock.calls.at(-1)?.[2] as string
    await emit("selection://speech", {
      candidateId: "candidate-1",
      requestId,
      playing: true,
    })

    fireEvent.click(within(capsule()).getByRole("button", { name: "stopSpeaking" }))
    expect(emitToMock).toHaveBeenCalledWith("main", "selection://speech-stop", {
      candidateId: "candidate-1",
    })
  })

  it("runs the same path for a chord as for a click", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    await emit("selection://shortcut", {
      shortcutId: "selection.remember",
      candidateId: "candidate-1",
    })
    expect(executeMock).toHaveBeenCalledWith(
      "candidate-1",
      { kind: "remember" },
      expect.any(String)
    )
  })

  it("ignores a chord aimed at a candidate that has already gone", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    await emit("selection://shortcut", { shortcutId: "selection.copy", candidateId: "stale" })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it("freezes the idle countdown while the pointer is on the capsule", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    keepAliveMock.mockClear()
    fireEvent.pointerEnter(within(capsule()).getByRole("button", { name: "copy" }).parentElement!)
    await waitFor(() => expect(keepAliveMock).toHaveBeenCalledWith("candidate-1", true))
  })

  it("persists the chosen translation target and translates with it", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "chooseLanguage" }))
    await act(async () => {})
    fireEvent.click(screen.getByRole("option", { name: /languages.ja/ }))
    await act(async () => {})

    expect(setPrefMock).toHaveBeenCalledWith("selectionToolbar.translateLocale", "ja")
    expect(executeMock).toHaveBeenCalledWith(
      "candidate-1",
      {
        kind: "translate",
        targetLocale: "ja",
      },
      expect.any(String)
    )
  })

  it("restores the persisted translation target", async () => {
    getPrefMock.mockResolvedValue("de")
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "translate" }))
    await act(async () => {})
    expect(executeMock).toHaveBeenCalledWith(
      "candidate-1",
      {
        kind: "translate",
        targetLocale: "de",
      },
      expect.any(String)
    )
  })

  it("swaps to a fresh candidate and resets any in-flight state", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "remember" }))
    await act(async () => {})
    const requestId = executeMock.mock.calls.at(-1)?.[2] as string
    await emit("selection://result", {
      candidateId: "candidate-1",
      requestId,
      action: "remember",
      ok: false,
      reason: "pii_blocked",
    })
    expect(screen.getByRole("alert")).toBeInTheDocument()

    await emit("selection://candidate", { ...candidate, id: "candidate-2", truncated: true })
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
    expect(within(capsule()).getByText("truncated")).toBeInTheDocument()
  })

  it("unmounts the capsule on dismiss so the exit animation can play", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    await emit("selection://dismiss", { reason: "idle" })
    expect(screen.queryByTestId("selection-toolbar-capsule")).not.toBeInTheDocument()
  })

  it("anchors to the edge Rust pinned, so the capsule stays put as the window grows", async () => {
    placement = "below"
    render(<SelectionToolbarView />)
    await act(async () => {})
    expect(screen.getByTestId("selection-toolbar")).toHaveClass("items-start")
  })

  it("shows an error rather than hanging when the action itself fails", async () => {
    executeMock.mockRejectedValueOnce(new Error("candidate is stale"))
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "copy" }))
    await act(async () => {})
    expect(screen.getByRole("alert")).toHaveTextContent("errors.generic")
  })

  it("ignores a second click while one action is already pending", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "remember" }))
    await act(async () => {})
    executeMock.mockClear()
    fireEvent.click(within(capsule()).getByRole("button", { name: "speak" }))
    await act(async () => {})
    expect(executeMock).not.toHaveBeenCalled()
  })

  it("names the source app alone when the window has no title", async () => {
    currentMock.mockResolvedValue({ ...candidate, sourceTitle: undefined })
    render(<SelectionToolbarView />)
    await act(async () => {})
    expect(screen.getByTestId("selection-toolbar")).toHaveAttribute("title", "TextEdit")
  })

  it("names the app and window together when both are known", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    expect(screen.getByTestId("selection-toolbar")).toHaveAttribute("title", "TextEdit · Draft")
  })

  it("renders nothing at all with no candidate", async () => {
    currentMock.mockResolvedValue(null)
    render(<SelectionToolbarView />)
    await act(async () => {})
    expect(screen.queryByTestId("selection-toolbar-capsule")).not.toBeInTheDocument()
    expect(revealMock).not.toHaveBeenCalled()
  })

  it("makes the window focusable only while the language list is open", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    interactiveMock.mockClear()
    fireEvent.click(within(capsule()).getByRole("button", { name: "chooseLanguage" }))
    await waitFor(() => expect(interactiveMock).toHaveBeenCalledWith("candidate-1", true))
  })

  it("ignores a chord that maps to no action", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    await emit("selection://shortcut", {
      shortcutId: "selection.captureClipboard",
      candidateId: "candidate-1",
    })
    expect(executeMock).not.toHaveBeenCalled()
  })

  it("ignores playback updates addressed to another candidate", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    await emit("selection://speech", { candidateId: "other", playing: true, progress: 0.9 })
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument()
  })

  it("does nothing on stop when the candidate has already gone", async () => {
    currentMock.mockResolvedValue(null)
    render(<SelectionToolbarView />)
    await act(async () => {})
    expect(emitToMock).not.toHaveBeenCalled()
  })

  it("closes only the language list on Escape, leaving the toolbar up", async () => {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "chooseLanguage" }))
    await act(async () => {})
    expect(screen.getByRole("listbox")).toBeInTheDocument()

    await emit("selection://escape", null)
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument()
    // Still on screen: a second Escape reaches Rust, which dismisses.
    expect(capsule()).toBeInTheDocument()
    await waitFor(() => expect(interactiveMock).toHaveBeenLastCalledWith("candidate-1", false))
  })

  it("disposes listeners that resolve after unmount, instead of leaking them", async () => {
    const disposers: jest.Mock[] = []
    const { listen } = jest.requireMock("@tauri-apps/api/event") as {
      listen: (event: string, handler: unknown) => Promise<unknown>
    }
    let releaseListen: (() => void) | null = null
    const gated = new Promise<void>((resolve) => {
      releaseListen = resolve
    })
    const original = listen
    ;(jest.requireMock("@tauri-apps/api/event") as Record<string, unknown>).listen = async (
      event: string,
      handler: unknown
    ) => {
      await original(event, handler)
      await gated
      const dispose = jest.fn()
      disposers.push(dispose)
      return dispose
    }

    const { unmount } = render(<SelectionToolbarView />)
    unmount()
    await act(async () => {
      releaseListen?.()
    })

    expect(disposers.length).toBeGreaterThan(0)
    for (const dispose of disposers) expect(dispose).toHaveBeenCalled()
    ;(jest.requireMock("@tauri-apps/api/event") as Record<string, unknown>).listen = original
  })

  it("disposes the per-candidate listeners too when unmounted mid-subscribe", async () => {
    const disposers: jest.Mock[] = []
    const events = jest.requireMock("@tauri-apps/api/event") as Record<string, unknown>
    const original = events.listen as (event: string, handler: unknown) => Promise<unknown>
    let gate: Promise<void> = Promise.resolve()

    events.listen = async (event: string, handler: unknown) => {
      await original(event, handler)
      await gate
      const dispose = jest.fn()
      disposers.push(dispose)
      return dispose
    }

    const { unmount } = render(<SelectionToolbarView />)
    // Let the candidate land so the per-candidate effect subscribes...
    await act(async () => {})
    let release: (() => void) | null = null
    gate = new Promise<void>((resolve) => {
      release = resolve
    })
    disposers.length = 0
    await emit("selection://candidate", { ...candidate, id: "candidate-9" })

    unmount()
    await act(async () => {
      release?.()
    })

    expect(disposers.length).toBeGreaterThan(0)
    for (const dispose of disposers) expect(dispose).toHaveBeenCalled()
    events.listen = original
  })
})

it("reuses the capsule layout when an equal-sized selection replaces the candidate", async () => {
  render(<SelectionToolbarView />)
  const original = await screen.findByTestId("selection-toolbar-capsule")
  await emit("selection://candidate", { ...candidate, id: "candidate-2" })
  expect(screen.getByTestId("selection-toolbar-capsule")).toBe(original)
  await waitFor(() => expect(revealMock).toHaveBeenCalledWith("candidate-2"))
})

it("runs a cold shortcut after authoritative candidate hydration", async () => {
  currentMock.mockResolvedValueOnce({ ...candidate, activationShortcut: "selection.copy" })
  render(<SelectionToolbarView />)
  await waitFor(() =>
    expect(executeMock).toHaveBeenCalledWith(candidate.id, { kind: "copy" }, expect.any(String))
  )
  expect(executeMock).toHaveBeenCalledTimes(1)
})

it("blocks an OCR link even when directly targeted by a configured chord", async () => {
  currentMock.mockResolvedValue({ ...candidate, text: "https://example.com", origin: "ocr" })
  render(<SelectionToolbarView />)
  await waitFor(() => expect(revealMock).toHaveBeenCalled())
  await emit("selection://shortcut", {
    candidateId: candidate.id,
    shortcutId: "selection.action:openLink",
  })
  expect(executeMock).not.toHaveBeenCalled()
})

it("shows an error if the native action has no live receiver", async () => {
  jest.useFakeTimers()
  try {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(screen.getByRole("button", { name: "remember" }))
    expect(executeMock).toHaveBeenCalled()
    await act(async () => jest.advanceTimersByTime(60_000))
    expect(screen.getByRole("alert")).toHaveTextContent("errors.generic")
  } finally {
    jest.useRealTimers()
  }
})

it("reloads translation preferences before enabling a new candidate", async () => {
  getPrefMock.mockImplementation(async (key: string) =>
    key.includes("translateLocale") ? "de" : null
  )
  render(<SelectionToolbarView />)
  await waitFor(() => expect(revealMock).toHaveBeenCalledWith(candidate.id))
  getPrefMock.mockImplementation(async (key: string) =>
    key.includes("translateLocale") ? "ja" : null
  )
  const next = { ...candidate, id: "candidate-2" }
  await emit("selection://candidate", next)
  await waitFor(() => expect(revealMock).toHaveBeenCalledWith(next.id))
  await emit("selection://shortcut", { candidateId: next.id, shortcutId: "selection.translate" })
  expect(executeMock).toHaveBeenCalledWith(
    next.id,
    { kind: "translate", targetLocale: "ja" },
    expect.any(String)
  )
})

it("ignores a late Remember receipt after timeout so it cannot settle a newer Explain (#12)", async () => {
  jest.useFakeTimers({ doNotFake: ["queueMicrotask"] })
  try {
    render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "remember" }))
    await act(async () => {})
    const rememberReq = executeMock.mock.calls.at(-1)?.[2] as string

    // Remember times out, then error dwell finishes back to idle.
    await act(async () => {
      jest.advanceTimersByTime(60_000)
    })
    await act(async () => {
      jest.advanceTimersByTime(6_000)
    })

    // User triggers Explain on the same candidate.
    fireEvent.click(within(capsule()).getByRole("button", { name: "explain" }))
    await act(async () => {})

    // Late Remember result arrives for the same candidateId but old requestId.
    await emit("selection://result", {
      candidateId: "candidate-1",
      requestId: rememberReq,
      action: "remember",
      ok: true,
      outcome: "added",
    })
    await act(async () => {
      jest.advanceTimersByTime(1_000)
    })
    expect(finishMock).not.toHaveBeenCalled()
  } finally {
    jest.useRealTimers()
  }
})

it("displays distinct Remember consolidation statuses for updated, unchanged, and conflict (#06, #16)", async () => {
  for (const [outcome, key] of [
    ["updated", "rememberStatus.updated"],
    ["unchanged", "rememberStatus.unchanged"],
    ["conflict", "rememberStatus.conflict"],
  ] as const) {
    const { unmount } = render(<SelectionToolbarView />)
    await act(async () => {})
    fireEvent.click(within(capsule()).getByRole("button", { name: "remember" }))
    await act(async () => {})
    const requestId = executeMock.mock.calls.at(-1)?.[2] as string
    await emit("selection://result", {
      candidateId: "candidate-1",
      requestId,
      action: "remember",
      ok: true,
      outcome,
      consolidated: true,
    })
    expect(screen.getByRole("status")).toHaveTextContent(key)
    unmount()
  }
})

it("surfaces specific Rewrite failure reasons instead of a generic error (#17)", async () => {
  for (const [code, expectedKey] of [
    ["noModel", "errors.noModel"],
    ["piiBlocked", "errors.rewritePiiBlocked"],
    ["noOutput", "errors.noOutput"],
  ] as const) {
    emitToMock.mockClear()
    const { unmount } = render(<SelectionToolbarView />)
    await screen.findByRole("button", { name: "copy" })
    await emit("selection://action-catalog", {
      candidateId: "candidate-1",
      actions: [
        {
          id: "cognia:rewrite",
          title: "Rewrite",
          source: "cognia",
          input: "text",
          output: "replace",
          children: [{ id: "cognia:rewrite:improve", title: "Improve" }],
        },
      ],
    })
    fireEvent.click(screen.getByRole("button", { name: "more" }))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Rewrite/ }))
    fireEvent.click(await screen.findByRole("menuitem", { name: /Improve/ }))
    const requestCall = emitToMock.mock.calls.find(
      (call) => call[1] === "selection://action-request"
    )
    const request = requestCall?.[2] as {
      requestId: string
      candidateId: string
      actionId: string
    }
    await emit("selection://action-result", { ...request, ok: false, error: code })
    expect(screen.getByRole("alert")).toHaveTextContent(expectedKey)
    unmount()
  }
})

it("shows an error alert instead of silently dismissing when Speak fails or is disabled (#18)", async () => {
  render(<SelectionToolbarView />)
  await act(async () => {})
  fireEvent.click(within(capsule()).getByRole("button", { name: "speak" }))
  await act(async () => {})
  const requestId = executeMock.mock.calls.at(-1)?.[2] as string

  await emit("selection://speech", {
    candidateId: "candidate-1",
    requestId,
    playing: false,
    errorCode: "disabled",
  })
  expect(screen.getByRole("alert")).toHaveTextContent("errors.speechDisabled")
  expect(finishMock).not.toHaveBeenCalled()
})
