/**
 * Everything the recorder *does*, as opposed to everything it *is*.
 *
 * The store is a reducer plus a snapshot; this module owns the native
 * subscription, the Dexie checkpointing, the asset cache, and the async
 * orchestration. Keeping them apart is what makes the tests honest: a test
 * drives the controller and `await`s it, instead of racing a floating promise
 * started inside a React effect. That is the direct cause of the `act(...)`
 * warnings this repo has elsewhere.
 *
 * A module, not a hook, because most of its callers are not components: the
 * slash-command handler, the command palette, the app shortcut, the plugin's
 * own command, and startup recovery.
 *
 * Nothing here decides whether an answer still matters. It is dispatched with
 * the recording it is about, and the state machine takes it or leaves it.
 */

import type { LlmClient } from "@/lib/ai/llm-client-contract"
import { prepareOwnerDerivedHistory } from "@/lib/execution/personal-visibility"
import { loggers } from "@cognia/logging"

import {
  checkpointRecording,
  createRecording,
  deleteRecording,
  getRecording,
  listRecordings,
  type SkillRecordingRow,
} from "@/lib/db/skill-recordings"
import { useRecorderStore, type RecorderStoreState } from "@/stores/skills/recorder-store"

import { buildResourceDrafts, injectImageLinks, planPromotion } from "./asset-promotion"
import { buildGenerationEnvelope, type GenerationEnvelope } from "./generation-envelope"
import { CATEGORY_IDS, generateSkillFromEnvelope } from "./generate-skill"
import { saveRecordedSkill } from "./persist-recorded-skill"
import {
  onRecordEvent,
  recordListRecoverable,
  recordLoadBundle,
  recordPause,
  recordPreflight,
  recordReadAsset,
  recordResume,
  recordStart,
  recordStatus,
  recordStop,
  recordUndoLast,
} from "./recorder-client"
import { unfinishedRecordings, type UnfinishedRecording } from "./recovery"
import {
  INITIAL_SNAPSHOT,
  sheetDismissKeepsSession,
  withTimeline,
  type GeneratedDraft,
  type RecorderError,
  type RecorderSnapshot,
} from "./state-machine"
import { includedSteps, selectedScreenshotIds } from "./step-model"
import { collectRegisteredToolNames } from "./tool-catalog"
import type {
  CaptureScope,
  InterruptReason,
  RecordStatus,
  RecordingBundle,
  RecordingId,
} from "./types"

const log = loggers.skills.child("recorder")

/**
 * How many frames to keep decoded in memory.
 *
 * Frames are fetched on demand rather than held: a 400-step recording is
 * hundreds of megabytes of base64, and the review UI shows a handful at a time.
 * The cache exists so scrolling back over the same few steps is instant, not so
 * the whole recording is resident.
 */
const ASSET_CACHE_LIMIT = 64
/** Coalesce Dexie writes while steps stream in at human speed. */
const CHECKPOINT_DEBOUNCE_MS = 750

let unsubscribe: (() => void) | null = null
const assetCache = new Map<string, string>()

function cacheAsset(assetId: string, bytes: string): void {
  assetCache.delete(assetId)
  assetCache.set(assetId, bytes)
  while (assetCache.size > ASSET_CACHE_LIMIT) {
    const oldest = assetCache.keys().next().value
    if (oldest === undefined) break
    assetCache.delete(oldest)
  }
}

function store() {
  return useRecorderStore.getState()
}

function failure(code: string, error: unknown): RecorderError {
  return { code, detail: error instanceof Error ? error.message : String(error) }
}

// ─────────────────────────────────────────────────────────────────────────────
// Keeping the review
// ─────────────────────────────────────────────────────────────────────────────

/** What a recording's row holds, apart from how it ended. */
const KEPT = ["capturedSteps", "edits", "draft", "generation"] as const

/** The recording as it was after a change that is not written yet. */
let unsaved: RecorderStoreState | null = null
let saveTimer: ReturnType<typeof setTimeout> | null = null

function stopSaveTimer(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
}

function forgetUnsaved(): void {
  stopSaveTimer()
  unsaved = null
}

function saveLater(): void {
  stopSaveTimer()
  saveTimer = setTimeout(() => {
    // Still in `unsaved`, so the next change or closing the panel tries again.
    saveReview().catch((error: unknown) => log.warn("could not save the review", { error }))
  }, CHECKPOINT_DEBOUNCE_MS)
}

/**
 * Write what the user has done to the recording's row.
 *
 * Note what is *not* written: the captured steps. Those live in the native
 * bundle and are replayed from it — this row only holds the user's edits over
 * them, which is what keeps a saved source version immutable.
 */
async function saveReview(): Promise<void> {
  stopSaveTimer()
  const state = unsaved
  if (!state?.recordingId) return
  await checkpointRecording(state.recordingId, {
    edits: state.edits,
    revision: state.revision,
    selectedAssetIds: selectedScreenshotIds(state.steps),
    stepCount: state.steps.length,
    includedCount: includedSteps(state.steps).length,
    draft: state.draft ?? undefined,
    generation: state.generation ?? undefined,
  })
  if (unsaved === state) unsaved = null
}

/**
 * Write every change to the open recording, whoever makes it, until the
 * returned function is called.
 */
export function keepReviewSaved(): () => void {
  return useRecorderStore.subscribe((state, prev) => {
    if (state.recordingId !== prev.recordingId) {
      // Another recording took the panel. This is the last chance for this one.
      saveReview().catch((error: unknown) => log.warn("could not save the review", { error }))
      return
    }
    if (state.phase === "saved") {
      forgetUnsaved()
      return
    }
    const changed = KEPT.some((key) => state[key] !== prev[key])
    if (changed) unsaved = state
    // Saving the skill writes the same row, all of it, in one transaction.
    if (state.phase === "saving") stopSaveTimer()
    else if (unsaved && (changed || prev.phase === "saving")) saveLater()
  })
}

/**
 * Put the panel away. A session, a generation or a save in progress goes on
 * behind it; anything else is closed.
 *
 * `false` means the last changes could not be written and the panel is still
 * open. `losingChanges` closes it all the same.
 */
export async function closeRecorder(options: { losingChanges?: boolean } = {}): Promise<boolean> {
  if (sheetDismissKeepsSession(store().phase)) {
    store().setUi({ sheetOpen: false })
    return true
  }
  if (options.losingChanges) forgetUnsaved()
  if (unsaved) {
    try {
      await saveReview()
    } catch (error) {
      log.warn("could not save the review", { error })
      return false
    }
  }
  store().dispatch({ type: "CLOSE" })
  return true
}

// ─────────────────────────────────────────────────────────────────────────────
// Native events
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Attach to the native event channel.
 *
 * Idempotent, and attached **before** `record_start` is called — a subscription
 * opened afterwards can miss the steps the user performs in the first few
 * hundred milliseconds, which is exactly when they are checking that recording
 * works.
 */
export function attachNativeEvents(): void {
  if (unsubscribe) return
  unsubscribe = onRecordEvent((event) => {
    const { recordingId } = event
    const { dispatch } = store()
    switch (event.type) {
      case "started":
        dispatch({
          type: "NATIVE_STARTED",
          recordingId,
          startedAt: event.startedAt,
          scope: event.scope,
          limits: event.limits,
        })
        break
      case "step":
        dispatch({ type: "STEP", recordingId, step: event.step })
        break
      case "paused":
        dispatch({ type: "PAUSE", recordingId })
        break
      case "resumed":
        dispatch({ type: "RESUME", recordingId })
        break
      case "undone":
        dispatch({ type: "UNDONE", recordingId, seq: event.seq })
        // Undoing gives storage back, and no warning event says so.
        void recordStatus()
          .then((status) => store().dispatch({ type: "USAGE", recordingId, usage: status.usage }))
          .catch(() => undefined)
        break
      case "limitWarning":
        dispatch({ type: "USAGE", recordingId, usage: [event.usage] })
        break
      case "stopped":
        void settle(recordingId)
        break
      case "interrupted":
        void settle(recordingId, { reason: event.reason })
        break
      case "error":
        // Only a failed start emits this, and `recordStart` rejects with it.
        break
    }
  })
}

/**
 * Bring the Sheet back when a capture ended while it was hidden.
 *
 * Dismissing the Sheet mid-capture is a supported path — the floating strip
 * is the surface while a recording runs. But the strip is destroyed when the
 * session ends, so a `stopped` or `interrupted` event with the Sheet closed
 * would otherwise leave the user with nothing: no review, no banner, and no
 * sign the capture even stopped.
 */
function resurfaceSheet(): void {
  if (!store().sheetOpen) store().dispatch({ type: "OPEN", source: "recovery" })
}

/**
 * A recording is over: show what it caught, and write down how it ended.
 *
 * The bundle is authoritative. It has what the last flush wrote, which the
 * steps seen so far may not, and it knows whether the recording was finished.
 */
async function settle(
  recordingId: RecordingId,
  known: { bundle?: RecordingBundle; reason?: InterruptReason } = {}
): Promise<void> {
  const bundle = known.bundle ?? (await recordLoadBundle(recordingId).catch(() => null))
  const capture = bundle
    ? {
        steps: bundle.steps,
        monitors: bundle.manifest.monitors,
        ignoredCount: bundle.ignoredCount,
        bundleBytes: bundle.totalBytes,
      }
    : undefined
  const reason =
    known.reason ??
    (bundle?.outcome === "completed" ? undefined : (bundle?.interruptReason ?? "nativeFailure"))

  const { dispatch } = store()
  const accepted =
    capture && !reason
      ? dispatch({ type: "STOPPED", recordingId, capture })
      : dispatch({
          type: "INTERRUPT",
          recordingId,
          reason: reason ?? "nativeFailure",
          capture,
        })
  // Told twice: a stop is answered and announced.
  if (!accepted && store().recordingId === recordingId) return

  await checkpointRecording(recordingId, {
    status: reason ? "interrupted" : "captured",
    ...(reason ? { interrupt: { reason, at: Date.now() } } : {}),
    ...(capture
      ? {
          bundleBytes: capture.bundleBytes,
          stepCount: capture.steps.filter((step) => step.kind !== "outOfScope").length,
        }
      : {}),
  }).catch((error: unknown) => log.warn("could not record how it ended", { error }))
  // On the way out of the app the next launch is the one to tell the user.
  if (accepted && reason !== "appShutdown") resurfaceSheet()
}

// ─────────────────────────────────────────────────────────────────────────────
// Flow
// ─────────────────────────────────────────────────────────────────────────────

async function preflight(recordingId: RecordingId | null): Promise<boolean> {
  try {
    const report = await recordPreflight()
    if (report.ready) return store().dispatch({ type: "PREFLIGHT_OK", recordingId, report })
    store().dispatch({
      type: "PREFLIGHT_FAIL",
      recordingId,
      report,
      error: { code: report.blockers[0] ?? "unknown" },
    })
  } catch (error) {
    store().dispatch({
      type: "PREFLIGHT_FAIL",
      recordingId,
      error: failure("preflightFailed", error),
    })
  }
  return false
}

/** Check whether this machine can record. Starts nothing. */
export async function runPreflight(): Promise<boolean> {
  return store().dispatch({ type: "PREFLIGHT_START" }) && preflight(null)
}

/**
 * Begin a recording.
 *
 * The id is minted here and passed *into* the native call so the Dexie row and
 * the bundle directory share one identity — which is what lets a crash be
 * recovered without a lookup table.
 */
export async function startRecording(scope: CaptureScope): Promise<boolean> {
  const recordingId = crypto.randomUUID()
  if (!store().dispatch({ type: "PREFLIGHT_START", startAs: recordingId })) return false
  // Refused if the panel was closed meanwhile, and then nothing is started.
  if (!(await preflight(recordingId))) return false

  let created = false
  try {
    await createRecording({ id: recordingId })
    created = true
    attachNativeEvents()
    const status = await recordStart({
      recordingId,
      scope,
      captureScreenshots: store().options.captureScreenshots,
    })
    // The `started` event never reaches a listener that was still registering.
    // `record_start` returns the same facts; if the event did arrive, this is
    // refused.
    if (status.startedAt !== undefined && status.scope && status.limits) {
      store().dispatch({
        type: "NATIVE_STARTED",
        recordingId,
        startedAt: status.startedAt,
        scope: status.scope,
        limits: status.limits,
      })
    }
    return true
  } catch (error) {
    if (created) await deleteRecording(recordingId).catch(() => undefined)
    if (
      store().dispatch({
        type: "PREFLIGHT_FAIL",
        recordingId,
        error: failure("startFailed", error),
      })
    ) {
      resurfaceSheet()
    }
    return false
  }
}

/**
 * Whether the native side took the command. What it did about it arrives as an
 * event, so the panel and the floating strip show the same thing.
 */
async function command(run: () => Promise<unknown>): Promise<boolean> {
  return run().then(
    () => true,
    () => false
  )
}

export function pauseRecording(): Promise<boolean> {
  return command(recordPause)
}

export function resumeRecording(): Promise<boolean> {
  return command(recordResume)
}

export function undoLastStep(): Promise<boolean> {
  return command(recordUndoLast)
}

export async function stopRecording(): Promise<void> {
  const { recordingId, dispatch } = store()
  if (!dispatch({ type: "STOP_REQUESTED" }) || !recordingId) return
  try {
    await settle(recordingId, { bundle: await recordStop() })
  } catch {
    // Either it is still saving what came before the stop, and will announce
    // its end, or it had already ended by itself.
    const status = await recordStatus().catch(() => null)
    if (status?.recordingId !== recordingId) await settle(recordingId)
  }
}

/** Read a frame, through the cache. */
export async function loadAssetBytes(
  assetId: string,
  bundleId = store().bundleId
): Promise<string | null> {
  if (!bundleId) return null
  const key = JSON.stringify([bundleId, assetId])
  const cached = assetCache.get(key)
  if (cached) return cached
  const payload = await recordReadAsset(bundleId, assetId).catch(() => null)
  if (!payload) return null
  cacheAsset(key, payload.bytes)
  return payload.bytes
}

// ─────────────────────────────────────────────────────────────────────────────
// Generation
// ─────────────────────────────────────────────────────────────────────────────

/** What would be sent, and which timeline it was made from. */
export interface PreparedGeneration {
  recordingId: RecordingId | null
  revision: number
  stepSeqs: number[]
  locale: string
  toolCatalog: string[]
  envelope: GenerationEnvelope
}

/**
 * Assemble the outbound payload for the timeline as it is now.
 *
 * The preview shows this object and `generate` sends it. The preview is not a
 * rendering of what will be sent, it *is* what will be sent.
 */
export async function prepareGeneration(appLocale: string): Promise<PreparedGeneration> {
  const { steps, inputVariables, recordingId, revision, options } = store()
  const locale = options.localeOverride ?? appLocale
  const toolCatalog = await collectRegisteredToolNames()
  const envelope = buildGenerationEnvelope(
    steps,
    { variables: inputVariables, locale, toolCatalog },
    CATEGORY_IDS
  )
  const prepared = {
    recordingId,
    revision,
    stepSeqs: includedSteps(steps)
      .slice(0, envelope.describedSteps)
      .map((view) => view.seq),
    locale,
    toolCatalog,
    envelope,
  }
  // Restored recordings may predate source filtering. Keep their original
  // provenance attached until the model boundary, including reviewed edits.
  const recording = recordingId ? await getRecording(recordingId) : undefined
  if (!recording?.source) return prepared
  const { source } = recording
  const visible = await prepareOwnerDerivedHistory(
    [{ id: recording.id, text: envelope.userPrompt }],
    { sessionId: source.sessionId, ...(source.kind === "run" ? { runIds: [source.runId] } : {}) }
  )
  return { ...prepared, envelope: { ...envelope, userPrompt: visible.messages[0].text } }
}

export interface GenerateOptions {
  /** `null` when no utility model resolves; the caller falls back to a template. */
  client: Pick<LlmClient, "complete" | "provider" | "model"> | null
  fallbackName: string
}

/** Send what was prepared. Refused once the timeline has moved on from it. */
export async function generate(
  prepared: PreparedGeneration,
  { client, fallbackName }: GenerateOptions
): Promise<boolean> {
  const { recordingId, revision, stepSeqs, envelope } = prepared
  if (!store().dispatch({ type: "GENERATE_REQUESTED", recordingId, revision })) return false
  if (!client) {
    store().dispatch({ type: "GENERATE_FAILED", recordingId, error: { code: "noModel" } })
    return false
  }
  try {
    const result = await generateSkillFromEnvelope(envelope, client, {
      toolCatalog: prepared.toolCatalog,
      fallbackName,
    })
    return store().dispatch({
      type: "GENERATED",
      recordingId,
      draft: result.draft,
      provenance: {
        // What the client ran on, which is not always the app default.
        provider: client.provider ?? "",
        model: client.model ?? "",
        locale: prepared.locale,
        redacted: result.redacted,
        generatedAt: Date.now(),
        promptHash: hashPrompt(envelope.userPrompt),
        revision,
        stepSeqs,
        unknownTools: result.tools.unknown,
      },
    })
  } catch (error) {
    store().dispatch({
      type: "GENERATE_FAILED",
      recordingId,
      error: failure("generationFailed", error),
    })
    return false
  }
}

/** Cheap, stable, non-cryptographic — it ties a draft to its payload, nothing more. */
export function hashPrompt(text: string): string {
  let hash = 0
  for (let i = 0; i < text.length; i += 1) {
    hash = (hash << 5) - hash + text.charCodeAt(i)
    hash |= 0
  }
  return (hash >>> 0).toString(16)
}

/** Adopt a fully-formed draft the caller built from the timeline without a model. */
export function adoptManualDraft(draft: GeneratedDraft, locale: string): boolean {
  const { recordingId, revision, steps, dispatch } = store()
  if (!dispatch({ type: "GENERATE_REQUESTED", recordingId, revision })) return false
  return dispatch({
    type: "GENERATED",
    recordingId,
    draft,
    provenance: {
      provider: "none",
      model: "manual-template",
      locale,
      redacted: false,
      generatedAt: Date.now(),
      promptHash: "",
      revision,
      stepSeqs: includedSteps(steps).map((view) => view.seq),
      unknownTools: [],
    },
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Save
// ─────────────────────────────────────────────────────────────────────────────

export async function saveSkill(
  altFor: (index: number) => string
): Promise<{ skillId: string; skippedScreenshots: number } | null> {
  const state = store()
  const { draft, recordingId, bundleId, generation } = state
  if (!draft || !recordingId || !bundleId) return null
  if (!state.dispatch({ type: "SAVE_REQUESTED" })) return null

  try {
    const { assets, skipped } = planPromotion(state.steps, undefined, generation?.stepSeqs)
    const bytesById = new Map<string, string>()
    for (const asset of assets) {
      const bytes = await loadAssetBytes(asset.assetId, bundleId)
      if (bytes) bytesById.set(asset.assetId, bytes)
    }
    const readable = buildResourceDrafts(assets, bytesById)
    const resources: typeof readable = []
    const content = injectImageLinks(draft.content, readable, altFor, (asset) => {
      resources.push(asset)
    })
    const linked = { ...draft, content }

    const { skillId } = await saveRecordedSkill({
      recordingId,
      bundleId,
      draft: linked,
      resources,
      edits: state.edits,
      revision: state.revision,
      selectedAssetIds: resources.map((resource) => resource.assetId),
      generation,
      stepCount: state.steps.length,
      includedCount: includedSteps(state.steps).length,
      bundleBytes: state.bundleBytes ?? 0,
    })
    store().dispatch({ type: "SAVED", recordingId, skillId, draft: linked })
    return { skillId, skippedScreenshots: skipped + assets.length - resources.length }
  } catch (error) {
    // The transaction rolled back, so nothing the user wrote is gone.
    store().dispatch({ type: "SAVE_FAILED", recordingId, error: failure("saveFailed", error) })
    return null
  }
}

/**
 * Open a chat containing only the recorded skill.
 *
 * Two fields, because one alone does not produce a trial:
 *
 * - `trialSkillId` is what actually loads the skill. The recording was saved
 *   `disabled` on purpose — enabling it is the user's separate act once the
 *   trial convinces them — so the ordinary resolution path, which honours that
 *   flag, would inject nothing. `resolveSendOptions` reads this field, loads
 *   the skill by id, and makes it the whole set.
 * - `disabledSkillIds` is every *other* enabled skill, so the composer chips and
 *   the per-session badge agree with the send path about what is inert. Without
 *   it the UI would advertise a skill mix the send does not use.
 */
export async function startControlledTrial(skillId: string): Promise<string | null> {
  const { recordingId } = store()
  const { createSession } = await import("@/lib/db/sessions")
  const { getDb } = await import("@/lib/db/schema")

  const enabled = await getDb().skills.where("status").equals("enabled").primaryKeys()
  const disabledSkillIds = (enabled as string[]).filter((id) => id !== skillId)

  const session = await createSession({
    title: "Skill trial",
    programmaticCreator: "skill-trial",
    kind: "direct",
    disabledSkillIds,
    trialSkillId: skillId,
  } as never).catch(() => null)
  if (!session) return null
  store().dispatch({ type: "TRIAL_STARTED", recordingId, sessionId: session.id })
  return session.id
}

/** Enable the skill. Reachable only after the user confirms the trial worked. */
export async function confirmTrialAndEnable(skillId: string): Promise<void> {
  const { recordingId } = store()
  const { setSkillStatus } = await import("@/lib/db/skills")
  await setSkillStatus(skillId, "enabled")
  store().dispatch({ type: "TRIAL_CONFIRMED", recordingId })
}

// ─────────────────────────────────────────────────────────────────────────────
// Recordings from before
// ─────────────────────────────────────────────────────────────────────────────

/** A recording's row and bundle, as the panel would have them open. */
function openedFrom(row: SkillRecordingRow, bundle: RecordingBundle | null): RecorderSnapshot {
  return {
    ...withTimeline(INITIAL_SNAPSHOT, bundle?.steps ?? [], row.edits),
    revision: row.revision ?? 0,
    phase: row.draft ? "draft" : "review",
    recordingId: row.id,
    bundleId: row.bundleId,
    bundleBytes: bundle?.totalBytes ?? null,
    startedAt: bundle?.manifest.startedAt ?? row.createdAt,
    scope: bundle?.manifest.scope ?? null,
    monitors: bundle?.manifest.monitors ?? [],
    ignoredCount: bundle?.ignoredCount ?? 0,
    draft: row.draft ?? null,
    generation: row.generation ?? null,
  }
}

/** Rejoin a recording that kept running while this renderer was not there. */
async function rejoin(recordingId: RecordingId, native: RecordStatus): Promise<void> {
  attachNativeEvents()
  const row = (await getRecording(recordingId)) ?? (await createRecording({ id: recordingId }))
  const bundle = await recordLoadBundle(recordingId).catch(() => null)
  store().dispatch({
    type: "REATTACH",
    snapshot: {
      ...openedFrom(row, bundle),
      phase: native.phase === "paused" ? "paused" : "recording",
      startedAt: native.startedAt ?? null,
      scope: native.scope ?? null,
      limits: native.limits ?? null,
      usage: native.usage,
    },
  })
}

/**
 * Find out, once per launch, what became of the last recording.
 *
 * One that is still running is rejoined. One the database believes is running
 * and is not, ended with the app: that is written down, and the number of those
 * is returned so the user can be told. The panel is never opened, and no
 * recording is put into it, before the user asks.
 */
export async function recoverOnStartup(): Promise<number> {
  const native = await recordStatus().catch(() => null)
  if (!native) return 0
  if (native.recordingId) await rejoin(native.recordingId, native)

  const cutOff = (await listRecordings()).filter(
    (row) => row.status === "recording" && row.id !== native.recordingId
  )
  for (const row of cutOff) {
    await checkpointRecording(row.id, {
      status: "interrupted",
      interrupt: { reason: "appShutdown", at: row.updatedAt },
    })
  }
  return cutOff.length
}

/** Every recording the user can still pick up or throw away, newest first. */
export async function listUnfinishedRecordings(): Promise<UnfinishedRecording[]> {
  const [rows, bundles, native] = await Promise.all([
    listRecordings(),
    // Off the desktop there are no bundles, only what came from conversations.
    recordListRecoverable().catch(() => []),
    recordStatus().catch(() => null),
  ])
  return unfinishedRecordings(rows, bundles, native?.recordingId)
}

/**
 * Open a recording for review: one that was cut off, one put away half done, or
 * a new version of a saved one. `false` if it could not be read, or if another
 * recording has the panel.
 */
export async function openRecording(id: RecordingId): Promise<boolean> {
  const { phase } = store()
  if (phase !== "idle" && phase !== "setup") return false

  const row = await getRecording(id)
  const bundle = row?.source ? null : await recordLoadBundle(row?.bundleId ?? id).catch(() => null)
  if (!bundle && !row?.source) return false

  // A crash can outrun the row. It gets one now.
  const recording =
    row ??
    (await createRecording({
      id,
      status: bundle?.outcome === "completed" ? "captured" : "interrupted",
    }))
  const { dispatch } = store()
  return (
    dispatch({ type: "REATTACH", snapshot: openedFrom(recording, bundle) }) &&
    dispatch({ type: "OPEN", source: "recovery" })
  )
}

/**
 * Delete a recording: its row, its steps and its frames. The one place a bundle
 * is destroyed on request. Rejects if something is left behind; the recording
 * is then still in `listUnfinishedRecordings`.
 */
export async function discardRecording(id: RecordingId): Promise<void> {
  if (unsaved?.recordingId === id) forgetUnsaved()
  try {
    await deleteRecording(id, { deleteBundle: true })
  } finally {
    if (store().recordingId === id) store().dispatch({ type: "CLOSE" })
  }
}

/** Test seam. */
export function __resetControllerForTesting(): void {
  unsubscribe?.()
  unsubscribe = null
  forgetUnsaved()
  assetCache.clear()
}
