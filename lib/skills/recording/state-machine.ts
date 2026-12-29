/**
 * The recorder's one authoritative state machine.
 *
 * Pure: no React, no Dexie, no native calls. That is what lets every legal and
 * illegal transition be asserted directly instead of inferred from UI behaviour.
 *
 * Three design choices worth keeping:
 *
 * - **The single-live-session invariant lives here.** `OPEN` from a non-idle
 *   phase only raises the Sheet; it never starts a second recording. That *is*
 *   "reattach instead of duplicate", and enforcing it in the reducer means the
 *   entry points cannot each get it subtly wrong.
 * - **This is the one place that accepts or refuses a late answer.** Everything
 *   that comes back from native code, a model or the database names the
 *   recording it is about. If the user has moved on, it changes nothing.
 * - **An illegal transition returns `null`.** The caller decides whether that is
 *   a no-op or a bug; the reducer never silently invents a state.
 */

import type {
  CaptureScope,
  InterruptReason,
  RecordLimits,
  RecordPreflight,
  RecordedStep,
  RecordingId,
  LimitUsage,
} from "./types"
import type { MonitorInfo } from "@/lib/automation/types"
import { deriveInputVariables, type InputVariable } from "./input-variables"
import {
  applyStepEdits,
  EMPTY_STEP_EDITS,
  reviewBlockers,
  sameTranscript,
  type RecordedStepView,
  type StepEdits,
} from "./step-model"
import type { RecorderEntrySource } from "@cognia/plugin-contract/lib/skills/recording/state-machine"
export type { RecorderEntrySource } from "@cognia/plugin-contract/lib/skills/recording/state-machine"

export type RecorderPhase =
  | "idle"
  | "setup"
  | "preflight"
  /** The native start has been asked for. From here on only it can say no. */
  | "starting"
  | "recording"
  | "paused"
  | "stopping"
  | "review"
  | "generating"
  | "draft"
  | "saving"
  | "saved"
  | "interrupted"

/** The five stages the Sheet chrome shows. Several phases map to one stage. */
export type RecorderStage = "setup" | "recording" | "review" | "generate" | "save"

export const STAGES: readonly RecorderStage[] = [
  "setup",
  "recording",
  "review",
  "generate",
  "save",
] as const

export function stageForPhase(phase: RecorderPhase): RecorderStage {
  switch (phase) {
    case "idle":
    case "setup":
    case "preflight":
    case "starting":
      return "setup"
    case "recording":
    case "paused":
    case "stopping":
    case "interrupted":
      return "recording"
    case "review":
      return "review"
    case "generating":
    case "draft":
      return "generate"
    case "saving":
    case "saved":
      return "save"
  }
}

export interface RecorderError {
  /** Stable code; the renderer maps it to localized copy. */
  code: string
  detail?: string
}

export interface GeneratedDraft {
  name: string
  description: string
  content: string
  tags: string[]
  category: string
  allowedTools: string[]
}

export interface GenerationProvenance {
  provider: string
  model: string
  locale: string
  redacted: boolean
  generatedAt: number
  /** Stable hash of the exact outbound payload, so a draft can be tied to it. */
  promptHash: string
  /** The timeline revision this was written from. */
  revision: number
  /** The steps it was written from, in the order it numbers them. */
  stepSeqs: number[]
  /** Tools the model asked for that do not exist here. */
  unknownTools: string[]
}

/** What a finished native bundle says was recorded. */
export interface SealedCapture {
  steps: RecordedStep[]
  monitors: MonitorInfo[]
  ignoredCount: number
  bundleBytes: number
}

export interface RecorderSnapshot {
  phase: RecorderPhase
  /** A stage the user went to look at. `null` follows the phase. */
  viewStage: RecorderStage | null
  recordingId: RecordingId | null
  bundleId: RecordingId | null
  /** Size of the sealed bundle, known only once the recording is over. */
  bundleBytes: number | null
  startedAt: number | null
  scope: CaptureScope | null
  limits: RecordLimits | null
  usage: LimitUsage[]
  preflight: RecordPreflight | null
  /** Raw capture, as it arrives. */
  capturedSteps: RecordedStep[]
  /** What the user changed about it. */
  edits: StepEdits
  /** `capturedSteps` with `edits` applied: what the user sees. */
  steps: RecordedStepView[]
  inputVariables: InputVariable[]
  /** Goes up whenever `steps` would read differently to whoever writes the skill. */
  revision: number
  /** The displays there were, for naming the one a step was on. */
  monitors: MonitorInfo[]
  ignoredCount: number
  draft: GeneratedDraft | null
  generation: GenerationProvenance | null
  /** A second result awaiting merge. Never overwrites `draft`. */
  candidateDraft: GeneratedDraft | null
  candidateGeneration: GenerationProvenance | null
  /** The user has seen the tools the draft asks for. */
  toolsConfirmed: boolean
  savedSkillId: string | null
  trialSessionId: string | null
  trialConfirmed: boolean
  error: RecorderError | null
  /** Why the recording ended, when the user did not end it. */
  interrupt: InterruptReason | null
}

export const INITIAL_SNAPSHOT: RecorderSnapshot = {
  phase: "idle",
  viewStage: null,
  recordingId: null,
  bundleId: null,
  bundleBytes: null,
  startedAt: null,
  scope: null,
  limits: null,
  usage: [],
  preflight: null,
  capturedSteps: [],
  edits: EMPTY_STEP_EDITS,
  steps: [],
  inputVariables: [],
  revision: 0,
  monitors: [],
  ignoredCount: 0,
  draft: null,
  generation: null,
  candidateDraft: null,
  candidateGeneration: null,
  toolsConfirmed: false,
  savedSkillId: null,
  trialSessionId: null,
  trialConfirmed: false,
  error: null,
  interrupt: null,
}

/**
 * `recordingId` says whose answer an event carries. An event without one is
 * something the user did here and now.
 */
export type RecorderEvent =
  | { type: "OPEN"; source: RecorderEntrySource }
  /** `startAs` is the recording to start if the check passes; without it, just check. */
  | { type: "PREFLIGHT_START"; startAs?: RecordingId }
  | { type: "PREFLIGHT_OK"; recordingId: RecordingId | null; report: RecordPreflight }
  | {
      type: "PREFLIGHT_FAIL"
      recordingId: RecordingId | null
      error: RecorderError
      report?: RecordPreflight
    }
  | {
      type: "NATIVE_STARTED"
      recordingId: RecordingId
      startedAt: number
      scope: CaptureScope
      limits: RecordLimits
    }
  | { type: "STEP"; recordingId: RecordingId; step: RecordedStep }
  | { type: "USAGE"; recordingId: RecordingId; usage: LimitUsage[] }
  | { type: "PAUSE"; recordingId: RecordingId }
  | { type: "RESUME"; recordingId: RecordingId }
  | { type: "UNDONE"; recordingId: RecordingId; seq: number }
  | { type: "STOP_REQUESTED" }
  | { type: "STOPPED"; recordingId: RecordingId; capture: SealedCapture }
  /** `capture` is absent when the bundle could not be read. */
  | {
      type: "INTERRUPT"
      recordingId: RecordingId
      reason: InterruptReason
      capture?: SealedCapture
    }
  | { type: "REVIEW_INTERRUPTED" }
  | { type: "SHOW_STAGE"; stage: RecorderStage }
  | { type: "EDIT_STEPS"; edits: StepEdits }
  /** For the timeline that was prepared, which the user has seen. */
  | { type: "GENERATE_REQUESTED"; recordingId: RecordingId | null; revision: number }
  | {
      type: "GENERATED"
      recordingId: RecordingId | null
      draft: GeneratedDraft
      provenance: GenerationProvenance
    }
  | { type: "GENERATE_FAILED"; recordingId: RecordingId | null; error: RecorderError }
  | { type: "DRAFT_EDITED"; patch: Partial<GeneratedDraft> }
  | { type: "MERGE_CANDIDATE"; draft: GeneratedDraft }
  | { type: "DISCARD_CANDIDATE" }
  | { type: "TOOLS_CONFIRMED" }
  | { type: "SAVE_REQUESTED" }
  | { type: "SAVED"; recordingId: RecordingId; skillId: string; draft: GeneratedDraft }
  | { type: "SAVE_FAILED"; recordingId: RecordingId; error: RecorderError }
  | { type: "TRIAL_STARTED"; recordingId: RecordingId | null; sessionId: string }
  | { type: "TRIAL_CONFIRMED"; recordingId: RecordingId | null }
  | { type: "REATTACH"; snapshot: RecorderSnapshot }
  | { type: "CLOSE" }

const RUNNING: readonly RecorderPhase[] = ["recording", "paused", "stopping"]

/** Legal source phases for each event. */
const LEGAL_FROM: Record<RecorderEvent["type"], readonly RecorderPhase[] | "any"> = {
  OPEN: "any",
  PREFLIGHT_START: ["setup"],
  PREFLIGHT_OK: ["preflight"],
  PREFLIGHT_FAIL: ["preflight", "starting"],
  NATIVE_STARTED: ["starting"],
  // Native code finishes what the user had already done before it answers a
  // pause or a stop, so steps still arrive after either was asked for.
  STEP: RUNNING,
  USAGE: RUNNING,
  PAUSE: ["recording"],
  RESUME: ["paused"],
  UNDONE: RUNNING,
  STOP_REQUESTED: ["recording", "paused"],
  STOPPED: RUNNING,
  INTERRUPT: ["starting", ...RUNNING],
  REVIEW_INTERRUPTED: ["interrupted"],
  SHOW_STAGE: "any",
  EDIT_STEPS: ["review", "generating", "draft"],
  GENERATE_REQUESTED: ["review", "draft"],
  GENERATED: ["generating"],
  GENERATE_FAILED: ["generating"],
  DRAFT_EDITED: ["draft"],
  MERGE_CANDIDATE: ["draft"],
  DISCARD_CANDIDATE: ["draft"],
  TOOLS_CONFIRMED: ["draft"],
  SAVE_REQUESTED: ["draft"],
  SAVED: ["saving"],
  SAVE_FAILED: ["saving"],
  TRIAL_STARTED: ["saved"],
  TRIAL_CONFIRMED: ["saved"],
  REATTACH: ["idle", "setup"],
  CLOSE: "any",
}

/**
 * Phases that finish by themselves: a native session, a model or a database is
 * at work. Dismissing the Sheet then only hides it.
 */
export function sheetDismissKeepsSession(phase: RecorderPhase): boolean {
  return (
    phase === "starting" || phase === "generating" || phase === "saving" || RUNNING.includes(phase)
  )
}

/** The draft was written from a timeline that has changed since. */
export function draftIsStale(state: RecorderSnapshot): boolean {
  return state.generation !== null && state.generation.revision !== state.revision
}

/** The draft asks for tools the user has not agreed to yet. */
export function toolsNeedConfirmation(state: RecorderSnapshot): boolean {
  return (state.draft?.allowedTools.length ?? 0) > 0 && !state.toolsConfirmed
}

function canSave(state: RecorderSnapshot): boolean {
  return (
    state.draft !== null &&
    !toolsNeedConfirmation(state) &&
    reviewBlockers(state.steps, state.inputVariables).length === 0
  )
}

/** The stages there is something to see on right now. */
export function viewableStages(state: RecorderSnapshot): RecorderStage[] {
  switch (state.phase) {
    case "review":
      return reviewBlockers(state.steps, state.inputVariables).length > 0
        ? ["review"]
        : ["review", "generate"]
    case "generating":
      return ["review", "generate"]
    case "draft":
      return canSave(state) ? ["review", "generate", "save"] : ["review", "generate"]
    default:
      return [stageForPhase(state.phase)]
  }
}

export function currentStage(state: RecorderSnapshot): RecorderStage {
  return state.viewStage ?? stageForPhase(state.phase)
}

/** Replace the capture, the edits, or both, and everything that follows from them. */
export function withTimeline(
  state: RecorderSnapshot,
  capturedSteps: RecordedStep[],
  edits: StepEdits
): RecorderSnapshot {
  const steps = applyStepEdits(capturedSteps, edits)
  return {
    ...state,
    capturedSteps,
    edits,
    steps,
    inputVariables: deriveInputVariables(steps),
    revision: sameTranscript(state.steps, steps) ? state.revision : state.revision + 1,
  }
}

/** Move to a phase. A stage the user is looking at stays while it still fits. */
function enter(
  state: RecorderSnapshot,
  phase: RecorderPhase,
  patch: Partial<RecorderSnapshot> = {}
): RecorderSnapshot {
  const moved = stageForPhase(phase) !== stageForPhase(state.phase)
  return { ...state, phase, viewStage: moved ? null : state.viewStage, ...patch }
}

function withCapture(state: RecorderSnapshot, capture: SealedCapture): RecorderSnapshot {
  return {
    ...withTimeline(state, capture.steps, state.edits),
    bundleId: state.recordingId,
    monitors: capture.monitors,
    ignoredCount: capture.ignoredCount,
    bundleBytes: capture.bundleBytes,
  }
}

function sameTools(a: GeneratedDraft, b: GeneratedDraft): boolean {
  return a.allowedTools.join("\n") === b.allowedTools.join("\n")
}

/**
 * Apply one event.
 *
 * Returns `null` when the event does not apply: it answers for another
 * recording, or the current phase does not have it.
 */
export function reduceRecorder(
  state: RecorderSnapshot,
  event: RecorderEvent
): RecorderSnapshot | null {
  const from = LEGAL_FROM[event.type]
  if (from !== "any" && !from.includes(state.phase)) return null
  if ("recordingId" in event && event.recordingId !== state.recordingId) return null

  switch (event.type) {
    case "OPEN":
      // The single-live-session invariant. Opening from any non-idle phase is a
      // reattach: the Sheet comes back to whatever is already in flight.
      if (state.phase !== "idle") return state
      return { ...INITIAL_SNAPSHOT, phase: "setup" }

    case "PREFLIGHT_START":
      return enter(state, "preflight", { recordingId: event.startAs ?? null, error: null })

    case "PREFLIGHT_OK":
      return enter(state, state.recordingId ? "starting" : "setup", { preflight: event.report })

    case "PREFLIGHT_FAIL":
      return enter(state, "setup", {
        recordingId: null,
        error: event.error,
        preflight: event.report ?? null,
      })

    case "NATIVE_STARTED":
      return enter(state, "recording", {
        bundleId: event.recordingId,
        startedAt: event.startedAt,
        scope: event.scope,
        limits: event.limits,
      })

    case "STEP": {
      if (event.step.kind === "outOfScope") {
        return { ...state, ignoredCount: state.ignoredCount + 1 }
      }
      // A step that is already here comes again when it became a double click.
      const { capturedSteps } = state
      const known = capturedSteps.some((step) => step.seq === event.step.seq)
      return withTimeline(
        state,
        known
          ? capturedSteps.map((step) => (step.seq === event.step.seq ? event.step : step))
          : [...capturedSteps, event.step],
        state.edits
      )
    }

    case "USAGE": {
      const updated = new Set(event.usage.map((entry) => entry.kind))
      return {
        ...state,
        usage: [...state.usage.filter((entry) => !updated.has(entry.kind)), ...event.usage],
      }
    }

    case "PAUSE":
      return enter(state, "paused")

    case "RESUME":
      return enter(state, "recording")

    case "UNDONE":
      return withTimeline(
        state,
        state.capturedSteps.filter((step) => step.seq !== event.seq),
        state.edits
      )

    case "STOP_REQUESTED":
      return enter(state, "stopping")

    case "STOPPED":
      return enter(withCapture(state, event.capture), "review")

    case "INTERRUPT":
      return enter(event.capture ? withCapture(state, event.capture) : state, "interrupted", {
        interrupt: event.reason,
      })

    case "REVIEW_INTERRUPTED":
      return state.steps.length > 0 ? enter(state, "review", { interrupt: null }) : null

    case "SHOW_STAGE":
      return viewableStages(state).includes(event.stage)
        ? { ...state, viewStage: event.stage }
        : null

    case "EDIT_STEPS":
      return withTimeline(state, state.capturedSteps, event.edits)

    case "GENERATE_REQUESTED":
      if (event.revision !== state.revision) return null
      if (reviewBlockers(state.steps, state.inputVariables).length > 0) return null
      return enter(state, "generating", { error: null })

    case "GENERATED":
      // A first draft is adopted. A later one is only offered: the user may have
      // edited the first, and that must not be lost.
      return state.draft
        ? enter(state, "draft", {
            candidateDraft: event.draft,
            candidateGeneration: event.provenance,
          })
        : enter(state, "draft", {
            draft: event.draft,
            generation: event.provenance,
            toolsConfirmed: false,
          })

    case "GENERATE_FAILED":
      // Not an error dead end: the timeline is intact, a draft that was already
      // there still is, and the manual template can be written from here.
      return enter(state, state.draft ? "draft" : "review", {
        viewStage: "generate",
        error: event.error,
      })

    case "DRAFT_EDITED":
      return state.draft ? { ...state, draft: { ...state.draft, ...event.patch } } : null

    case "MERGE_CANDIDATE":
      return state.draft && state.candidateDraft
        ? {
            ...state,
            draft: event.draft,
            generation: state.candidateGeneration,
            candidateDraft: null,
            candidateGeneration: null,
            toolsConfirmed: state.toolsConfirmed && sameTools(state.draft, event.draft),
          }
        : null

    case "DISCARD_CANDIDATE":
      return { ...state, candidateDraft: null, candidateGeneration: null }

    case "TOOLS_CONFIRMED":
      return { ...state, toolsConfirmed: true }

    case "SAVE_REQUESTED":
      return canSave(state) ? enter(state, "saving", { error: null }) : null

    case "SAVED":
      return enter(state, "saved", { savedSkillId: event.skillId, draft: event.draft })

    case "SAVE_FAILED":
      // Everything intact: the save transaction rolled back, so nothing the
      // user wrote is gone and they can try again right here.
      return enter(state, "draft", { viewStage: "save", error: event.error })

    case "TRIAL_STARTED":
      return { ...state, trialSessionId: event.sessionId }

    case "TRIAL_CONFIRMED":
      return { ...state, trialConfirmed: true }

    case "REATTACH":
      return event.snapshot

    case "CLOSE":
      return sheetDismissKeepsSession(state.phase) ? null : INITIAL_SNAPSHOT
  }
}
