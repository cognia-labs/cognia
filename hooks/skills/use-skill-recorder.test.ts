/**
 * @jest-environment jsdom
 */

import { act, renderHook } from "@testing-library/react"

import {
  __resetRecorderAvailabilityForTesting,
  setRecorderAvailability,
} from "@/lib/skills/recording/recorder-availability"
import {
  draftOf,
  provenance,
  reachDraft,
  reachRecording,
  reachReview,
  RECORDING,
  step,
  typed,
} from "@/lib/skills/recording/test-support"
import { decideVariable } from "@/lib/skills/recording/input-variables"
import { useRecorderStore } from "@/stores/skills/recorder-store"

import {
  useRecorderAvailable,
  useRecorderBlockers,
  useRecorderCandidate,
  useRecorderDraft,
  useRecorderError,
  useRecorderIncludedCount,
  useRecorderInterrupt,
  useRecorderOptions,
  useRecorderPhase,
  useRecorderSelectedStep,
  useRecorderSheetOpen,
  useRecorderStage,
  useRecorderSteps,
  useRecorderUsage,
  useRecorderVariables,
} from "./use-skill-recorder"

function store() {
  return useRecorderStore.getState()
}

beforeEach(() => {
  __resetRecorderAvailabilityForTesting()
  useRecorderStore.getState().reset()
})

describe("useRecorderAvailable", () => {
  it("is false until the owning plugin publishes", () => {
    const { result } = renderHook(() => useRecorderAvailable())
    expect(result.current).toBe(false)
  })

  it("re-renders when the plugin publishes and when it is disabled again", () => {
    const { result } = renderHook(() => useRecorderAvailable())
    act(() => setRecorderAvailability({ available: true, pluginId: "cognia-skill-recorder" }))
    expect(result.current).toBe(true)
    act(() => setRecorderAvailability({ available: false, pluginId: null }))
    expect(result.current).toBe(false)
  })
})

describe("phase and stage", () => {
  it("maps the phase to its stage", () => {
    const { result } = renderHook(() => ({
      phase: useRecorderPhase(),
      stage: useRecorderStage(),
    }))
    expect(result.current).toEqual({ phase: "idle", stage: "setup" })
    act(() => reachRecording())
    expect(result.current).toEqual({ phase: "recording", stage: "recording" })
  })

  it("follows the user to a stage without moving the work", () => {
    const { result } = renderHook(() => useRecorderStage())
    act(() => reachDraft())
    act(() => void store().dispatch({ type: "SHOW_STAGE", stage: "review" }))
    expect(result.current).toBe("review")
    expect(store().phase).toBe("draft")
  })
})

describe("useRecorderSheetOpen", () => {
  it("tracks the Sheet independently of the phase", () => {
    const { result } = renderHook(() => useRecorderSheetOpen())
    expect(result.current).toBe(false)
    act(() => {
      store().dispatch({ type: "OPEN", source: "palette" })
    })
    expect(result.current).toBe(true)
    act(() => store().setUi({ sheetOpen: false }))
    expect(result.current).toBe(false)
  })
})

describe("step selectors", () => {
  it("exposes the derived views and counts only the included ones", () => {
    const { result } = renderHook(() => ({
      steps: useRecorderSteps(),
      included: useRecorderIncludedCount(),
    }))
    act(() => reachReview([step(1), step(2), step(3)]))
    expect(result.current.steps).toHaveLength(3)
    expect(result.current.included).toBe(3)

    act(() => {
      store().dispatch({
        type: "EDIT_STEPS",
        edits: { bySeq: { 2: { excluded: true } }, manual: [] },
      })
    })
    expect(result.current.included).toBe(2)
  })

  it("does not re-render for an unrelated store write", () => {
    // Without `useShallow` the array identity changes on every write and React
    // 19 + zustand v5 spin — the loop `skill-panel-toolbar.tsx` documents.
    let renders = 0
    renderHook(() => {
      renders += 1
      return useRecorderSteps()
    })
    const before = renders
    act(() => store().setOptions({ captureScreenshots: false }))
    expect(renders).toBe(before)
  })

  it("resolves the selected step, and null when the selection is stale", () => {
    const { result } = renderHook(() => useRecorderSelectedStep())
    act(() => reachRecording())
    expect(result.current).toBeNull()
    act(() => {
      store().dispatch({ type: "STEP", recordingId: RECORDING, step: step(2) })
      store().setUi({ selectedStepSeq: 2 })
    })
    expect(result.current?.seq).toBe(2)

    act(() => {
      store().dispatch({ type: "UNDONE", recordingId: RECORDING, seq: 2 })
    })
    expect(result.current).toBeNull()
  })
})

describe("review and draft selectors", () => {
  it("exposes variables, usage and options", () => {
    const { result } = renderHook(() => ({
      variables: useRecorderVariables(),
      usage: useRecorderUsage(),
      options: useRecorderOptions(),
    }))
    act(() => {
      reachReview([typed(1, "ORD-42", "Order")])
      store().setOptions({ captureScreenshots: false })
    })
    expect(result.current.variables).toMatchObject([{ name: "order" }])
    expect(result.current.options.captureScreenshots).toBe(false)
    expect(result.current.usage).toEqual([])
  })

  it("keeps a regeneration candidate separate from the draft", () => {
    const { result } = renderHook(() => ({
      draft: useRecorderDraft(),
      candidate: useRecorderCandidate(),
    }))
    act(() => reachDraft(undefined, draftOf({ name: "First" })))
    expect(result.current).toMatchObject({ draft: { name: "First" }, candidate: null })
    act(() => {
      store().dispatch({
        type: "GENERATE_REQUESTED",
        recordingId: RECORDING,
        revision: store().revision,
      })
      store().dispatch({
        type: "GENERATED",
        recordingId: RECORDING,
        draft: draftOf({ name: "Second" }),
        provenance: provenance(),
      })
    })
    expect(result.current).toMatchObject({
      draft: { name: "First" },
      candidate: { name: "Second" },
    })
  })

  it("exposes the error and the interrupt", () => {
    const { result } = renderHook(() => ({
      error: useRecorderError(),
      interrupt: useRecorderInterrupt(),
    }))
    act(() => {
      store().dispatch({ type: "OPEN", source: "toolbar" })
      store().dispatch({ type: "PREFLIGHT_START" })
      store().dispatch({
        type: "PREFLIGHT_FAIL",
        recordingId: null,
        error: { code: "pluginDisabled" },
      })
    })
    expect(result.current).toEqual({ error: { code: "pluginDisabled" }, interrupt: null })

    act(() => {
      store().dispatch({ type: "CLOSE" })
      reachRecording()
      store().dispatch({ type: "INTERRUPT", recordingId: RECORDING, reason: "killSwitch" })
    })
    expect(result.current.interrupt).toBe("killSwitch")
  })
})

describe("useRecorderBlockers", () => {
  it("lists what is open and empties as it is settled", () => {
    const { result } = renderHook(() => useRecorderBlockers())
    act(() => reachReview([typed(1, "ORD-42", "Order"), step(2, { element: undefined })]))
    expect(result.current).toEqual([
      { code: "unconfirmedVariable", position: 1, name: "order" },
      { code: "stepNeedsIntent", position: 2 },
    ])

    act(() => {
      const decided = decideVariable(store().edits, store().inputVariables[0])
      store().dispatch({
        type: "EDIT_STEPS",
        edits: { ...decided, bySeq: { ...decided.bySeq, 2: { intent: "Save" } } },
      })
    })
    expect(result.current).toEqual([])
  })
})
