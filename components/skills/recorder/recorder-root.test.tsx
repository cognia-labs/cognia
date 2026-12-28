/**
 * @jest-environment jsdom
 */

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, vars?: Record<string, unknown>) =>
    vars && Object.keys(vars).length > 0 ? `${key}:${JSON.stringify(vars)}` : key,
  useLocale: () => "en",
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString() }),
}))

// jsdom has no layout, so the real virtualizer renders zero rows.
jest.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: index * 56,
        size: 56,
        end: (index + 1) * 56,
        lane: 0,
      })),
    getTotalSize: () => count * 56,
    measureElement: jest.fn(),
  }),
}))

const isTauri = jest.fn(() => true)
jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauri() }))

const stopSaving = jest.fn()
const controller = {
  recoverOnStartup: jest.fn(async () => 0),
  keepReviewSaved: jest.fn(() => stopSaving),
  closeRecorder: jest.fn(async (_options?: { losingChanges?: boolean }) => true),
  runPreflight: jest.fn(async () => true),
  startRecording: jest.fn(async () => true),
  stopRecording: jest.fn(async () => undefined),
  pauseRecording: jest.fn(async () => true),
  resumeRecording: jest.fn(async () => true),
  undoLastStep: jest.fn(async () => true),
  prepareGeneration: jest.fn(),
  generate: jest.fn(async () => true),
  adoptManualDraft: jest.fn(),
  saveSkill: jest.fn(async () => ({ skillId: "skill-1", skippedScreenshots: 0 })),
  startControlledTrial: jest.fn(async () => "session-1"),
  confirmTrialAndEnable: jest.fn(async () => undefined),
  listUnfinishedRecordings: jest.fn(async () => []),
  openRecording: jest.fn(async () => true),
  discardRecording: jest.fn(async (_id: string) => undefined),
  loadAssetBytes: jest.fn(async () => null),
}
jest.mock("@/lib/skills/recording/controller", () => {
  const forward =
    (name: keyof typeof controller) =>
    (...args: unknown[]) =>
      (controller[name] as (...args: unknown[]) => unknown)(...args)
  return {
    recoverOnStartup: forward("recoverOnStartup"),
    keepReviewSaved: forward("keepReviewSaved"),
    closeRecorder: forward("closeRecorder"),
    runPreflight: forward("runPreflight"),
    startRecording: forward("startRecording"),
    stopRecording: forward("stopRecording"),
    pauseRecording: forward("pauseRecording"),
    resumeRecording: forward("resumeRecording"),
    undoLastStep: forward("undoLastStep"),
    prepareGeneration: forward("prepareGeneration"),
    generate: forward("generate"),
    adoptManualDraft: forward("adoptManualDraft"),
    saveSkill: forward("saveSkill"),
    startControlledTrial: forward("startControlledTrial"),
    confirmTrialAndEnable: forward("confirmTrialAndEnable"),
    listUnfinishedRecordings: forward("listUnfinishedRecordings"),
    openRecording: forward("openRecording"),
    discardRecording: forward("discardRecording"),
    loadAssetBytes: forward("loadAssetBytes"),
  }
})

const listCaptureTargets = jest.fn(async () => [
  {
    windowId: 7,
    processId: 8,
    appName: "Safari",
    title: "Invoices",
    focused: true,
    minimized: false,
  },
])
jest.mock("@/lib/skills/recording/recorder-client", () => ({
  recordListCaptureTargets: () => listCaptureTargets(),
}))

const registeredShortcuts: { id: string; enabled: boolean; handler: (e: KeyboardEvent) => void }[] =
  []
jest.mock("@/hooks/shortcuts/use-app-shortcut", () => ({
  useAppShortcut: (
    id: string,
    handler: (e: KeyboardEvent) => void,
    options?: { enabled?: boolean }
  ) => {
    registeredShortcuts.push({ id, handler, enabled: options?.enabled !== false })
  },
}))

const utilityClient = { complete: jest.fn(), provider: "openai", model: "gpt-5.4-mini" }
jest.mock("@/lib/ai/generation/utility-client", () => ({
  buildUtilityLlmClient: () => utilityClient,
}))

const openSkillInEditor = jest.fn()
jest.mock("@/stores/skills", () => ({
  useSkillsStore: { getState: () => ({ openSkillInEditor }) },
}))

const appSettings: { current: Record<string, unknown> } = {
  current: { defaultProvider: "anthropic", defaultModel: "claude" },
}
jest.mock("@/stores/settings/settings-store", () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({ settings: appSettings.current }),
}))

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), warning: jest.fn(), info: jest.fn() },
}))
import { toast } from "sonner"

import { act, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

import {
  __resetRecorderAvailabilityForTesting,
  setRecorderAvailability,
} from "@/lib/skills/recording/recorder-availability"
import { decideVariable } from "@/lib/skills/recording/input-variables"
import { useRecorderStore } from "@/stores/skills/recorder-store"
import {
  draftOf,
  preflightReport,
  reachDraft,
  reachRecording,
  reachReview,
  RECORDING,
  step,
} from "@/lib/skills/recording/test-support"
import type { InterruptReason, RecordedStep } from "@/lib/skills/recording/types"

import { SkillRecorderRoot } from "./recorder-root"

const DRAFT = draftOf({ name: "Monthly export" })

function store() {
  return useRecorderStore.getState()
}

/** Look at a stage the way the header does. */
function show(stage: "review" | "generate" | "save") {
  expect(store().dispatch({ type: "SHOW_STAGE", stage })).toBe(true)
}

function reachGenerate(steps: RecordedStep[] = [step(1)]) {
  reachReview(steps)
  show("generate")
}

function reachSave() {
  reachDraft([step(1)], DRAFT)
  show("save")
}

function interrupted(reason: InterruptReason, steps: RecordedStep[] = [step(1)]) {
  reachRecording()
  store().dispatch({
    type: "INTERRUPT",
    recordingId: RECORDING,
    reason,
    capture: { steps, monitors: [], ignoredCount: 0, bundleBytes: 0 },
  })
}

/** What a toast's button would do. */
function toastAction(from: unknown): { label: string; onClick: () => void } {
  const [, options] = (from as jest.Mock).mock.calls[0]
  return options.action
}

/** The last ResizeObserver the Sheet installed, so its callback can be fired. */
let resizeCallback: ((entries: { contentRect: { width: number } }[]) => void) | null = null

class CapturingResizeObserver {
  constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
    resizeCallback = callback
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  jest.clearAllMocks()
  resizeCallback = null
  ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = CapturingResizeObserver
  registeredShortcuts.length = 0
  isTauri.mockReturnValue(true)
  __resetRecorderAvailabilityForTesting()
  useRecorderStore.getState().reset()
  controller.prepareGeneration.mockImplementation(async () => ({
    recordingId: store().recordingId,
    revision: store().revision,
    stepSeqs: [1],
    locale: "en",
    toolCatalog: [],
    envelope: {
      systemPrompt: "SYSTEM",
      userPrompt: "USER",
      redacted: false,
      truncatedSteps: 0,
      describedSteps: 1,
    },
  }))
})

describe("mounting", () => {
  it("costs one selector on every route it is not needed", () => {
    const { container } = render(<SkillRecorderRoot />)
    expect(container).toBeEmptyDOMElement()
  })

  it("reconciles with a native session that outlived the reload", () => {
    render(<SkillRecorderRoot />)
    expect(controller.recoverOnStartup).toHaveBeenCalledTimes(1)
  })

  it("does not ask the native side anything in the web shell", () => {
    isTauri.mockReturnValue(false)
    render(<SkillRecorderRoot />)
    expect(controller.recoverOnStartup).not.toHaveBeenCalled()
  })

  it("says that a recording was cut off, and leaves the rest to the user", async () => {
    controller.recoverOnStartup.mockResolvedValueOnce(2)
    render(<SkillRecorderRoot />)
    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith('recovery.cutOff:{"count":2}', expect.anything())
    )
    expect(store()).toMatchObject({ sheetOpen: false, phase: "idle" })

    act(() => toastAction(toast.info).onClick())
    expect(store()).toMatchObject({ sheetOpen: true, phase: "setup" })
  })

  it("says nothing when nothing was cut off", async () => {
    render(<SkillRecorderRoot />)
    await act(async () => {})
    expect(toast.info).not.toHaveBeenCalled()
  })

  it("keeps the review saved for as long as it is there", () => {
    const { unmount } = render(<SkillRecorderRoot />)
    expect(controller.keepReviewSaved).toHaveBeenCalledTimes(1)
    expect(stopSaving).not.toHaveBeenCalled()
    unmount()
    expect(stopSaving).toHaveBeenCalledTimes(1)
  })

  it("stays mounted for a session opened while the plugin is unavailable", () => {
    // Recovery can adopt a session the plugin has not published for yet;
    // unmounting would strand it with no surface.
    act(() => {
      store().dispatch({ type: "OPEN", source: "recovery" })
    })
    render(<SkillRecorderRoot />)
    expect(screen.getByText("title")).toBeInTheDocument()
  })
})

describe("the global shortcut", () => {
  it("is registered here, not from the /skills-scoped hook", () => {
    // Three of the four entry points fire on any route; a panel-scoped
    // registration would leave the chord dead everywhere else.
    setRecorderAvailability({ available: true, pluginId: "p" })
    render(<SkillRecorderRoot />)
    expect(registeredShortcuts.map((s) => s.id)).toContain("skills.record")
  })

  it("opens the recorder", () => {
    setRecorderAvailability({ available: true, pluginId: "p" })
    render(<SkillRecorderRoot />)
    const entry = registeredShortcuts.find((s) => s.id === "skills.record")!
    const event = { preventDefault: jest.fn() } as unknown as KeyboardEvent
    act(() => entry.handler(event))
    expect(event.preventDefault).toHaveBeenCalled()
    expect(store().sheetOpen).toBe(true)
  })

  it("is suppressed while the plugin is disabled, so no orphan chord swallows the key", () => {
    render(<SkillRecorderRoot />)
    expect(registeredShortcuts.find((s) => s.id === "skills.record")?.enabled).toBe(false)
  })
})

describe("the Sheet", () => {
  beforeEach(() => {
    setRecorderAvailability({ available: true, pluginId: "p" })
  })

  it("shows the setup stage when opened", async () => {
    act(() => {
      store().dispatch({ type: "OPEN", source: "toolbar" })
    })
    render(<SkillRecorderRoot />)
    expect(await screen.findByText("setup.scope")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "setup.start" })).toBeInTheDocument()
  })

  it("starts a recording with the chosen scope", async () => {
    act(() => {
      store().dispatch({ type: "OPEN", source: "toolbar" })
    })
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByText("setup.scopeApplication"))
    // A scoped choice is not startable until a target resolves it.
    await screen.findByText("Safari")
    await userEvent.click(screen.getByRole("button", { name: "setup.start" }))
    expect(controller.startRecording).toHaveBeenCalledWith({
      kind: "application",
      locator: { kind: "displayName", displayName: "Safari" },
    })
  })

  it("starts a window recording with the identity fields the native side needs", async () => {
    act(() => {
      store().dispatch({ type: "OPEN", source: "toolbar" })
    })
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByText("setup.scopeWindow"))
    await userEvent.click(await screen.findByText("Safari"))
    await userEvent.click(screen.getByRole("button", { name: "setup.start" }))
    expect(controller.startRecording).toHaveBeenCalledWith({
      kind: "window",
      windowId: 7,
      processId: 8,
      appName: "Safari",
      title: "Invoices",
    })
  })

  it("refuses to start a scoped recording with no target, rather than widening to the desktop", async () => {
    listCaptureTargets.mockResolvedValueOnce([])
    act(() => {
      store().dispatch({ type: "OPEN", source: "toolbar" })
    })
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByText("setup.scopeWindow"))
    await screen.findByText("setup.targetEmpty")

    expect(screen.getByRole("button", { name: "setup.start" })).toBeDisabled()
    expect(screen.getByText("setup.targetRequired")).toBeInTheDocument()
    expect(controller.startRecording).not.toHaveBeenCalled()
  })

  it("puts the panel away without stopping anything", async () => {
    reachRecording()
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "close" }))
    expect(controller.closeRecorder).toHaveBeenCalledTimes(1)
    expect(controller.stopRecording).not.toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("does not drop changes it could not save, unless told to", async () => {
    reachReview()
    controller.closeRecorder.mockResolvedValueOnce(false)
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "close" }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("unsaved.title", expect.anything())
    )
    expect(controller.closeRecorder).toHaveBeenLastCalledWith(undefined)

    const { label, onClick } = toastAction(toast.error)
    expect(label).toBe("unsaved.closeAnyway")
    await act(async () => onClick())
    expect(controller.closeRecorder).toHaveBeenLastCalledWith({ losingChanges: true })
  })

  it("wires the recording controls to the controller", async () => {
    reachRecording()
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: /recording\.pause/ }))
    expect(controller.pauseRecording).toHaveBeenCalled()

    await userEvent.click(screen.getByRole("button", { name: /recording\.finish/ }))
    expect(controller.stopRecording).toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("wires resume, undo and hide while paused", async () => {
    reachRecording()
    store().dispatch({ type: "STEP", recordingId: RECORDING, step: step(1) })
    store().dispatch({ type: "PAUSE", recordingId: RECORDING })
    render(<SkillRecorderRoot />)

    await userEvent.click(await screen.findByRole("button", { name: /recording\.resume/ }))
    expect(controller.resumeRecording).toHaveBeenCalled()

    await userEvent.click(screen.getByRole("button", { name: /recording\.undo/ }))
    expect(controller.undoLastStep).toHaveBeenCalled()

    await userEvent.click(screen.getByRole("button", { name: "recording.hideSheet" }))
    expect(store().sheetOpen).toBe(false)
    expect(store().phase).toBe("paused")
  })

  it("says so when a control did nothing", async () => {
    controller.pauseRecording.mockResolvedValueOnce(false)
    reachRecording()
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: /recording\.pause/ }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("recording.controlFailed"))
  })

  it("retries a blocked preflight without leaving the setup stage", async () => {
    store().dispatch({ type: "OPEN", source: "toolbar" })
    store().dispatch({ type: "PREFLIGHT_START" })
    store().dispatch({
      type: "PREFLIGHT_FAIL",
      recordingId: null,
      report: preflightReport({ ready: false, blockers: ["screenRecordingMissing"] }),
      error: { code: "screenRecordingMissing" },
    })
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "preflight.retry" }))
    // Re-checks permissions only. It used to call `startRecording({kind:
    // "desktop"})`, which widened capture past whatever the user had selected
    // on a button whose label promised a permission re-check.
    expect(controller.runPreflight).toHaveBeenCalled()
    expect(controller.startRecording).not.toHaveBeenCalled()
  })

  it("still starts after a check that passed", async () => {
    store().dispatch({ type: "OPEN", source: "toolbar" })
    store().dispatch({ type: "PREFLIGHT_START" })
    store().dispatch({ type: "PREFLIGHT_OK", recordingId: null, report: preflightReport() })
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "setup.start" }))
    expect(controller.startRecording).toHaveBeenCalledWith({ kind: "desktop" })
  })

  it("moves on from review to generate without changing the phase", async () => {
    reachReview()
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "review.continue" }))

    await waitFor(() => expect(screen.getByText("generate.previewDescription")).toBeInTheDocument())
    // The stage the user is looking at is not the same thing as what the
    // session is doing.
    expect(store().phase).toBe("review")
  })

  it("says how much is in the way instead of a Continue that does nothing", async () => {
    reachReview([step(1, { element: undefined }), step(2, { element: undefined })])
    render(<SkillRecorderRoot />)
    expect(await screen.findByRole("button", { name: "review.continue" })).toBeDisabled()
    expect(screen.getByText('review.blocked:{"count":2}')).toBeInTheDocument()
  })

  it("measures its own container, so the review split follows the Sheet not the window", async () => {
    // `clamp(420px, 64vw, 960px)` means a wide window can still hold a narrow
    // Sheet; a viewport check would put the split where it does not fit.
    reachReview()
    render(<SkillRecorderRoot />)
    await screen.findByRole("listbox")

    expect(screen.queryByRole("separator")).not.toBeInTheDocument()
    expect(resizeCallback).not.toBeNull()
    act(() => resizeCallback!([{ contentRect: { width: 900 } }]))
    await waitFor(() =>
      expect(screen.getByRole("separator", { name: "review.splitAria" })).toBeInTheDocument()
    )
  })

  it("goes back to the review from the header, and forward again to the draft", async () => {
    reachDraft([step(1)], DRAFT)
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: /stages\.review/ }))
    expect(screen.getByRole("listbox")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: /stages\.generate/ }))
    expect(screen.getByLabelText("draft.name")).toHaveValue("Monthly export")
  })
})

describe("an interrupt", () => {
  beforeEach(() => {
    setRecorderAvailability({ available: true, pluginId: "p" })
  })

  // The banner reads from the `skills.recorder.interrupt` namespace, so its
  // keys arrive bare: `reason.limitReached`, `review`, `discard`.
  it("opens what was captured, whatever the reason was", async () => {
    interrupted("killSwitch")
    render(<SkillRecorderRoot />)
    expect(await screen.findByText("reason.killSwitch")).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: /recording\.finish/ })).not.toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "review" }))
    expect(store().phase).toBe("review")
    expect(screen.getByRole("listbox")).toBeInTheDocument()
    expect(screen.queryByText("reason.killSwitch")).not.toBeInTheDocument()
  })

  it("deletes the recording only once the user agreed", async () => {
    interrupted("permissionLost")
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "discard" }))
    const question = await screen.findByRole("alertdialog", { name: "recovery.confirmTitle" })
    expect(controller.discardRecording).not.toHaveBeenCalled()

    await userEvent.click(within(question).getByRole("button", { name: "recovery.discard" }))
    await waitFor(() => expect(controller.discardRecording).toHaveBeenCalledWith(RECORDING))
  })

  it("does not say it is gone when it is not", async () => {
    controller.discardRecording.mockRejectedValueOnce(new Error("busy"))
    interrupted("permissionLost")
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "discard" }))
    const question = await screen.findByRole("alertdialog")
    await userEvent.click(within(question).getByRole("button", { name: "recovery.discard" }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("recovery.deleteFailed"))
  })

  it("starts over from an empty one, without leaving it behind", async () => {
    controller.discardRecording.mockImplementationOnce(async () => {
      store().dispatch({ type: "CLOSE" })
    })
    interrupted("scopeLost", [])
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "startOver" }))
    await waitFor(() => expect(store()).toMatchObject({ phase: "setup", sheetOpen: true }))
    expect(controller.discardRecording).toHaveBeenCalledWith(RECORDING)
  })
})

describe("generation", () => {
  beforeEach(() => {
    setRecorderAvailability({ available: true, pluginId: "p" })
  })

  it("sends exactly what it showed", async () => {
    reachGenerate()
    render(<SkillRecorderRoot />)
    const run = await screen.findByRole("button", { name: /generate\.run$/ })
    await waitFor(() => expect(run).toBeEnabled())
    await userEvent.click(run)

    const shown = await controller.prepareGeneration.mock.results[0].value
    expect(controller.prepareGeneration).toHaveBeenCalledWith("en")
    expect(controller.generate).toHaveBeenCalledWith(shown, {
      client: utilityClient,
      fallbackName: "template.defaultName",
    })
  })

  it("does not go on to save before the tools were agreed to", async () => {
    reachDraft([step(1)], draftOf({ allowedTools: ["Read"] }))
    render(<SkillRecorderRoot />)
    expect(await screen.findByRole("button", { name: "generate.continue" })).toBeDisabled()
    expect(screen.getByText("generate.confirmToolsFirst")).toBeInTheDocument()

    await userEvent.click(screen.getByRole("button", { name: "generate.tools.confirm" }))
    await userEvent.click(screen.getByRole("button", { name: "generate.continue" }))
    expect(screen.getByRole("button", { name: /save\.run/ })).toBeInTheDocument()
  })

  it("builds a complete template from the timeline when the user asks for it", async () => {
    reachGenerate()
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "generate.manualFallback" }))

    const [draft, locale] = controller.adoptManualDraft.mock.calls[0] as [
      { content: string; allowedTools: string[] },
      string,
    ]
    expect(locale).toBe("en")
    // A complete document, not a stub — and it never claims a tool.
    expect(draft.content).toContain("template.steps")
    expect(draft.allowedTools).toEqual([])
  })

  it("describes every step kind the recorder can capture", async () => {
    reachReview([
      step(1),
      {
        seq: 2,
        tsMs: 2,
        kind: "type",
        element: { name: "Search" },
        text: { kind: "text", value: "invoices" },
      },
      {
        seq: 3,
        tsMs: 3,
        kind: "type",
        element: { name: "Password" },
        text: { kind: "sensitive" },
      },
      { seq: 4, tsMs: 4, kind: "type", text: { kind: "keys", chord: "cmd+c" } },
      { seq: 5, tsMs: 5, kind: "scroll", scrollDy: -120 },
      { seq: 6, tsMs: 6, kind: "scroll", scrollDy: 120 },
    ])
    for (const variable of store().inputVariables) {
      store().dispatch({
        type: "EDIT_STEPS",
        edits: decideVariable(store().edits, variable, {}),
      })
    }
    show("generate")
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "generate.manualFallback" }))

    const { content } = controller.adoptManualDraft.mock.calls[0][0] as { content: string }
    expect(content).toContain("template.click")
    expect(content).toContain("template.type")
    // A secret is named, never reconstructed.
    expect(content).toContain("template.secret")
    expect(content).toContain("template.keys")
    expect(content).toContain("template.scrollDown")
    expect(content).toContain("template.scrollUp")
  })

  it("writes a template for a desktop-wide recording with no window to name", async () => {
    // The scope summary is empty for `desktop`; the copy has to survive that
    // rather than interpolating "undefined" into the document.
    reachGenerate()
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "generate.manualFallback" }))

    const { content } = controller.adoptManualDraft.mock.calls[0][0] as { content: string }
    expect(content).toContain('"scope":"none"')
  })

  it("honours a per-recording locale override for the template", async () => {
    reachGenerate()
    store().setOptions({ localeOverride: "zh-CN" })
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: "generate.manualFallback" }))
    expect(controller.adoptManualDraft.mock.calls[0][1]).toBe("zh-CN")
  })
})

describe("saving and the trial", () => {
  function saved() {
    reachSave()
    store().dispatch({ type: "SAVE_REQUESTED" })
    store().dispatch({ type: "SAVED", recordingId: RECORDING, skillId: "skill-1", draft: DRAFT })
  }

  beforeEach(() => {
    setRecorderAvailability({ available: true, pluginId: "p" })
  })

  it("saves the draft", async () => {
    reachSave()
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: /save\.run/ }))
    await waitFor(() => expect(controller.saveSkill).toHaveBeenCalled())
    expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("Monthly export"))
  })

  it("warns about omitted screenshots without claiming a full save", async () => {
    reachSave()
    controller.saveSkill.mockResolvedValueOnce({ skillId: "skill-1", skippedScreenshots: 2 })
    render(<SkillRecorderRoot />)
    await userEvent.click(await screen.findByRole("button", { name: /save\.run/ }))
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining("save.savedWithSkipped"))
    )
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('"count":2'))
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("starts the trial and enables only on an explicit confirmation", async () => {
    saved()
    render(<SkillRecorderRoot />)

    await userEvent.click(await screen.findByRole("button", { name: /save\.trial\.start/ }))
    expect(controller.startControlledTrial).toHaveBeenCalledWith("skill-1")

    act(() => {
      store().dispatch({ type: "TRIAL_STARTED", recordingId: RECORDING, sessionId: "session-1" })
    })
    await userEvent.click(screen.getByRole("button", { name: "save.trial.succeeded" }))
    expect(controller.confirmTrialAndEnable).toHaveBeenCalledWith("skill-1")
  })

  it("opens the saved skill in the editor and closes the Sheet behind it", async () => {
    saved()
    render(<SkillRecorderRoot />)

    await userEvent.click(await screen.findByRole("button", { name: "draft.openEditor" }))
    expect(openSkillInEditor).toHaveBeenCalledWith("skill-1", expect.stringContaining("## Steps"))
    expect(controller.closeRecorder).toHaveBeenCalled()
  })
})
