/**
 * A recording to test with: what the native side would send, and the store
 * taken to a phase through the same events the app uses.
 */

import { useRecorderStore } from "@/stores/skills/recorder-store"

import type { GeneratedDraft, GenerationProvenance } from "./state-machine"
import { EMPTY_STEP_EDITS, type StepEdits } from "./step-model"
import type {
  CaptureScope,
  RecordedStep,
  RecordingBundle,
  RecordLimits,
  RecordPreflight,
} from "./types"

export const RECORDING = "0191b0e2-1c3a-7a11-9c1a-4d2f6b8c9e01"
export const OTHER_RECORDING = "0191b0e2-1c3a-7a11-9c1a-4d2f6b8c9e02"
export const SCOPE: CaptureScope = { kind: "desktop" }
export const LIMITS: RecordLimits = {
  maxDurationMs: 3_600_000,
  maxSteps: 500,
  maxBundleBytes: 262_144_000,
  maxGlobalBytes: 2_147_483_648,
}

function store() {
  return useRecorderStore.getState()
}

export function step(seq: number, patch: Partial<RecordedStep> = {}): RecordedStep {
  return { seq, tsMs: seq * 100, kind: "click", element: { name: `Button ${seq}` }, ...patch }
}

export function typed(seq: number, value: string, field = `Field ${seq}`): RecordedStep {
  return step(seq, { kind: "type", element: { name: field }, text: { kind: "text", value } })
}

export function preflightReport(patch: Partial<RecordPreflight> = {}): RecordPreflight {
  return {
    ready: true,
    blockers: [],
    platform: "macos",
    platformSupported: true,
    pluginInstalled: true,
    pluginEnabled: true,
    granted: ["native:input", "native:screen", "media:image:write"],
    missingGrants: [],
    automationEnabled: true,
    killSwitchEngaged: false,
    alreadyRecording: false,
    accessibility: "ok",
    inputMonitoring: "ok",
    screenRecording: "ok",
    uiAutomation: "notApplicable",
    ocrBackends: ["apple-vision"],
    ocrAvailable: true,
    storage: { usedBytes: 0, globalLimitBytes: 1, bundleLimitBytes: 1 },
    openBundles: 0,
    ...patch,
  }
}

export function bundle(
  steps: RecordedStep[] = [step(1), step(2)],
  patch: Partial<RecordingBundle> = {}
): RecordingBundle {
  return {
    manifest: {
      schemaVersion: 1,
      recordingId: RECORDING,
      startedAt: 1000,
      scope: SCOPE,
      captureScreenshots: true,
      limits: LIMITS,
      monitors: [],
      appVersion: "0.1.0",
      platform: "macos",
    },
    steps,
    outcome: "completed",
    ignoredCount: 0,
    totalBytes: 4096,
    ...patch,
  }
}

export function draftOf(patch: Partial<GeneratedDraft> = {}): GeneratedDraft {
  return {
    name: "Export invoices",
    description: "Exports the month",
    content: "## Steps\n\n1. First\n2. Second",
    tags: [],
    category: "custom",
    allowedTools: [],
    ...patch,
  }
}

export function provenance(patch: Partial<GenerationProvenance> = {}): GenerationProvenance {
  return {
    provider: "anthropic",
    model: "claude",
    locale: "en",
    redacted: false,
    generatedAt: 1,
    promptHash: "abc",
    revision: store().revision,
    stepSeqs: store().steps.map((view) => view.seq),
    unknownTools: [],
    ...patch,
  }
}

/** Setup is open and the native start has been asked for. */
export function reachStarting(recordingId = RECORDING): void {
  store().dispatch({ type: "OPEN", source: "toolbar" })
  store().dispatch({ type: "PREFLIGHT_START", startAs: recordingId })
  store().dispatch({ type: "PREFLIGHT_OK", recordingId, report: preflightReport() })
}

export function reachRecording(recordingId = RECORDING): void {
  reachStarting(recordingId)
  store().dispatch({
    type: "NATIVE_STARTED",
    recordingId,
    startedAt: 1000,
    scope: SCOPE,
    limits: LIMITS,
  })
}

export function reachReview(
  steps: RecordedStep[] = [step(1), step(2)],
  edits: StepEdits = EMPTY_STEP_EDITS
): void {
  reachRecording()
  store().dispatch({
    type: "STOPPED",
    recordingId: RECORDING,
    capture: { steps, monitors: [], ignoredCount: 0, bundleBytes: 4096 },
  })
  if (edits !== EMPTY_STEP_EDITS) store().dispatch({ type: "EDIT_STEPS", edits })
}

export function reachDraft(steps?: RecordedStep[], draft = draftOf()): void {
  reachReview(steps)
  store().dispatch({
    type: "GENERATE_REQUESTED",
    recordingId: RECORDING,
    revision: store().revision,
  })
  store().dispatch({
    type: "GENERATED",
    recordingId: RECORDING,
    draft,
    provenance: provenance(),
  })
}
