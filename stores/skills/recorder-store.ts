/**
 * The recorder's single live state.
 *
 * A store rather than a hook, for reasons that are all the same reason: there is
 * exactly one recording, and far more than one thing that needs to see it.
 * Four entry points on four routes, a native event channel that fires while no
 * component is mounted, startup recovery, the plugin's `record_skill_status`
 * agent tool, and a floating window in another process — none of which can share
 * React state. `getState()` reaches all of them with no prop plumbing.
 *
 * It also has to survive the Sheet unmounting: dismissing the Sheet mid-capture
 * leaves the recording running behind the floating controller, so per-mount
 * state would lose the session the moment the user clicked away.
 *
 * The store is a **reducer plus a snapshot**. Every phase change goes through
 * `reduceRecorder`; all the async work lives in `controller.ts`. That split is
 * what keeps tests free of `act(...)` warnings — they drive the controller and
 * `await` it, instead of racing a floating promise inside an effect.
 */

import { create } from "zustand"

import {
  INITIAL_SNAPSHOT,
  reduceRecorder,
  type RecorderEntrySource,
  type RecorderEvent,
  type RecorderSnapshot,
} from "@/lib/skills/recording/state-machine"

/** Choices made on the setup stage. They outlive one recording. */
export interface RecorderOptions {
  captureScreenshots: boolean
  /** `null` = use the configured Utility model. */
  modelOverride: { provider: string; model: string } | null
  /** `null` = use the current UI locale. */
  localeOverride: string | null
}

export const DEFAULT_RECORDER_OPTIONS: RecorderOptions = {
  captureScreenshots: true,
  modelOverride: null,
  localeOverride: null,
}

/** View state that is never persisted and never leaves this session. */
interface RecorderUiState {
  sheetOpen: boolean
  splitPercent: number
  /** Narrow layouts show one pane at a time. */
  detailView: "timeline" | "detail"
  selectedStepSeq: number | null
}

export interface RecorderStoreState extends RecorderSnapshot, RecorderUiState {
  options: RecorderOptions

  dispatch: (event: RecorderEvent) => boolean
  setUi: (patch: Partial<RecorderUiState>) => void
  setOptions: (patch: Partial<RecorderOptions>) => void
  reset: () => void
}

/** What the user was looking at in one recording means nothing in the next. */
const INITIAL_VIEW = { detailView: "timeline", selectedStepSeq: null } as const

const INITIAL_UI: RecorderUiState = {
  sheetOpen: false,
  // 42/58 — the timeline is a scannable index, the detail pane is where the
  // work happens.
  splitPercent: 42,
  ...INITIAL_VIEW,
}

export const useRecorderStore = create<RecorderStoreState>((set, get) => ({
  ...INITIAL_SNAPSHOT,
  ...INITIAL_UI,
  options: DEFAULT_RECORDER_OPTIONS,

  /**
   * Apply one event. Returns whether it was accepted.
   *
   * An answer that arrives for a recording the user has left is normal. A user
   * action the current phase does not have is a UI bug, so that warns in
   * development. Neither throws.
   */
  dispatch: (event) => {
    const state = get()
    const next = reduceRecorder(state, event)
    if (!next) {
      if (!("recordingId" in event) && process.env.NODE_ENV !== "production") {
        console.warn(
          `[recorder] ignored ${event.type} in phase "${state.phase}" — no such transition`
        )
      }
      return false
    }
    set({
      ...next,
      ...(next.recordingId !== state.recordingId ? INITIAL_VIEW : {}),
      // `OPEN` is also what raises the Sheet, including the reattach case where
      // the phase does not change.
      sheetOpen: event.type === "OPEN" || (event.type !== "CLOSE" && state.sheetOpen),
    })
    return true
  },

  setUi: (patch) =>
    set((state) => {
      for (const [key, value] of Object.entries(patch)) {
        if (state[key as keyof RecorderUiState] !== value) return patch
      }
      return state
    }),
  setOptions: (patch) => set((state) => ({ options: { ...state.options, ...patch } })),

  reset: () => set({ ...INITIAL_SNAPSHOT, ...INITIAL_UI, options: DEFAULT_RECORDER_OPTIONS }),
}))

/**
 * Imperative entry point for the callers that are not React components — the
 * slash-command handler, the command palette item, the app shortcut, and the
 * plugin's own command.
 */
export function openRecorder(source: RecorderEntrySource): void {
  useRecorderStore.getState().dispatch({ type: "OPEN", source })
}

/** What the plugin's `record_skill_status` agent tool reports. */
export function recorderStatusSnapshot(): {
  recording: boolean
  phase: string
  stepCount: number
} {
  const state = useRecorderStore.getState()
  return {
    recording: state.phase === "recording" || state.phase === "paused",
    phase: state.phase,
    stepCount: state.capturedSteps.length,
  }
}
