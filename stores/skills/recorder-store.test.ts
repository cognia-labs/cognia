import {
  OTHER_RECORDING,
  reachDraft,
  reachRecording,
  reachReview,
  RECORDING,
  step,
} from "@/lib/skills/recording/test-support"
import { INITIAL_SNAPSHOT } from "@/lib/skills/recording/state-machine"

import {
  DEFAULT_RECORDER_OPTIONS,
  openRecorder,
  recorderStatusSnapshot,
  useRecorderStore,
} from "./recorder-store"

function store() {
  return useRecorderStore.getState()
}

let warn: jest.SpyInstance
beforeEach(() => {
  store().reset()
  warn = jest.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => warn.mockRestore())

describe("dispatch", () => {
  it("applies a legal transition and reports success", () => {
    expect(store().dispatch({ type: "OPEN", source: "palette" })).toBe(true)
    expect(store().phase).toBe("setup")
  })

  it("points out a user action the phase does not have", () => {
    expect(store().dispatch({ type: "SAVE_REQUESTED" })).toBe(false)
    expect(store().phase).toBe("idle")
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("ignored SAVE_REQUESTED"))
  })

  it("lets a late answer pass without a word", () => {
    reachRecording()
    expect(
      store().dispatch({
        type: "STOPPED",
        recordingId: OTHER_RECORDING,
        capture: { steps: [step(1)], monitors: [], ignoredCount: 0, bundleBytes: 1 },
      })
    ).toBe(false)
    expect(store()).toMatchObject({ phase: "recording", recordingId: RECORDING, steps: [] })
    expect(warn).not.toHaveBeenCalled()
  })

  it("raises the Sheet on OPEN and lowers it on CLOSE", () => {
    store().dispatch({ type: "OPEN", source: "shortcut" })
    expect(store().sheetOpen).toBe(true)
    store().dispatch({ type: "CLOSE" })
    expect(store().sheetOpen).toBe(false)
  })

  it("reattaches instead of duplicating when OPEN arrives mid-recording", () => {
    // The single-live-session invariant: a second entry point raises the Sheet
    // on the running session, it never starts a second one. Dismissing the Sheet
    // mid-capture is `setUi`, not `CLOSE` — the recording keeps running behind
    // the floating controller.
    reachRecording()
    store().setUi({ sheetOpen: false })

    expect(store().dispatch({ type: "OPEN", source: "slash-command" })).toBe(true)
    expect(store()).toMatchObject({
      sheetOpen: true,
      phase: "recording",
      recordingId: RECORDING,
    })
  })

  it("leaves the Sheet alone for events that are not OPEN or CLOSE", () => {
    reachRecording()
    store().setUi({ sheetOpen: false })
    store().dispatch({ type: "PAUSE", recordingId: RECORDING })
    expect(store()).toMatchObject({ sheetOpen: false, phase: "paused" })
  })

  it("starts the next recording with nothing of this one", () => {
    reachDraft()
    store().dispatch({ type: "SHOW_STAGE", stage: "review" })
    store().setUi({ selectedStepSeq: 2, detailView: "detail", splitPercent: 60 })
    store().setOptions({ captureScreenshots: false })

    store().dispatch({ type: "CLOSE" })
    expect(store()).toMatchObject(INITIAL_SNAPSHOT)
    expect(store()).toMatchObject({ selectedStepSeq: null, detailView: "timeline" })
    // How the user likes the panel is not part of a recording.
    expect(store().splitPercent).toBe(60)
    expect(store().options.captureScreenshots).toBe(false)
  })
})

describe("ui and options", () => {
  it("patches ui state without clobbering the rest", () => {
    store().setUi({ splitPercent: 60 })
    store().setUi({ detailView: "detail" })
    expect(store()).toMatchObject({ splitPercent: 60, detailView: "detail" })
  })

  it("does not write a ui state that is already there", () => {
    const before = store()
    before.setUi({ detailView: before.detailView, splitPercent: before.splitPercent })
    expect(store()).toBe(before)
  })

  it("patches options without clobbering the rest", () => {
    store().setOptions({ captureScreenshots: false })
    store().setOptions({ localeOverride: "zh-CN" })
    expect(store().options).toEqual({
      ...DEFAULT_RECORDER_OPTIONS,
      captureScreenshots: false,
      localeOverride: "zh-CN",
    })
  })
})

describe("reset", () => {
  it("clears the recording, the options and the ui together", () => {
    reachDraft()
    store().setOptions({ captureScreenshots: false })
    store().setUi({ splitPercent: 60 })
    store().reset()
    expect(store()).toMatchObject({
      ...INITIAL_SNAPSHOT,
      options: DEFAULT_RECORDER_OPTIONS,
      sheetOpen: false,
      splitPercent: 42,
    })
  })
})

describe("openRecorder", () => {
  it("is the imperative entry point for non-React callers", () => {
    openRecorder("slash-command")
    expect(store()).toMatchObject({ phase: "setup", sheetOpen: true })
  })
})

describe("recorderStatusSnapshot", () => {
  it("reports nothing running when idle", () => {
    expect(recorderStatusSnapshot()).toEqual({ recording: false, phase: "idle", stepCount: 0 })
  })

  it("counts the steps of a recording, and not what was out of its scope", () => {
    reachRecording()
    for (const next of [step(1), step(2, { kind: "outOfScope" }), step(3)]) {
      store().dispatch({ type: "STEP", recordingId: RECORDING, step: next })
    }
    expect(recorderStatusSnapshot()).toEqual({ recording: true, phase: "recording", stepCount: 2 })
  })

  it("counts a paused recording as still running", () => {
    // Paused holds the input hook and the bundle open; reporting it as stopped
    // would let the agent tool tell the user they are free to start another.
    reachRecording()
    store().dispatch({ type: "PAUSE", recordingId: RECORDING })
    expect(recorderStatusSnapshot()).toMatchObject({ recording: true, phase: "paused" })
  })

  it("reports review as not recording", () => {
    reachReview()
    expect(recorderStatusSnapshot()).toMatchObject({ recording: false, phase: "review" })
  })
})
