/** @jest-environment jsdom */

/**
 * The controller is driven directly and awaited, never through a React effect —
 * which is the whole point of splitting it out of the store. Only what is
 * outside the app is faked: the native side, the model and the clock.
 */

import "fake-indexeddb/auto"

const nativeHandlers: ((event: Record<string, unknown>) => void)[] = []

const client = {
  onRecordEvent: jest.fn((handler: (event: Record<string, unknown>) => void) => {
    nativeHandlers.push(handler)
    return jest.fn(() => {
      const index = nativeHandlers.indexOf(handler)
      if (index >= 0) nativeHandlers.splice(index, 1)
    })
  }),
  recordPreflight: jest.fn(),
  recordStart: jest.fn(),
  recordPause: jest.fn(),
  recordResume: jest.fn(),
  recordUndoLast: jest.fn(),
  recordStop: jest.fn(),
  recordStatus: jest.fn(),
  recordListRecoverable: jest.fn(),
  recordLoadBundle: jest.fn(),
  recordReadAsset: jest.fn(),
  recordDeleteBundle: jest.fn(),
}

const saveRecordedSkill = jest.fn(async (_input: unknown) => ({ skillId: "skill-1" }))
const collectRegisteredToolNames = jest.fn(async () => ["Read", "Bash"])
const createSession = jest.fn(async (_input: unknown) => ({ id: "session-1" }))
const setSkillStatus = jest.fn(async () => undefined)

jest.mock("@/lib/execution/personal-visibility", () => ({
  prepareOwnerDerivedHistory: async (
    messages: readonly { id: string }[],
    source: { sessionId?: string }
  ) => {
    const { withholdForReaders } =
      await import("@cognia/plugin-contract/types/execution/personal-visibility")
    return withholdForReaders(
      messages.map((m) => ({
        ...m,
        metadata: {
          personalMarks: [
            {
              person:
                source.sessionId === "owner-session"
                  ? { kind: "local-person" }
                  : {
                      kind: "platform",
                      platform: "lark",
                      adapterId: "foreign-adapter",
                      remoteUserId: "foreign-person",
                    },
              source: "old-recording",
              markedAt: 0,
            },
          ],
        },
      })),
      [{ kind: "local-person" }]
    )
  },
}))

// The factories are hoisted above the consts above, so every reference has to
// be made lazily — inside a function body, never in the returned literal.
jest.mock("./recorder-client", () => ({
  RECORD_EVENT_CHANNEL: "record:event",
  onRecordEvent: (...a: unknown[]) => client.onRecordEvent(...(a as [never])),
  recordPreflight: (...a: unknown[]) => client.recordPreflight(...(a as [])),
  recordStart: (...a: unknown[]) => client.recordStart(...(a as [])),
  recordPause: (...a: unknown[]) => client.recordPause(...(a as [])),
  recordResume: (...a: unknown[]) => client.recordResume(...(a as [])),
  recordUndoLast: (...a: unknown[]) => client.recordUndoLast(...(a as [])),
  recordStop: (...a: unknown[]) => client.recordStop(...(a as [])),
  recordStatus: (...a: unknown[]) => client.recordStatus(...(a as [])),
  recordListRecoverable: (...a: unknown[]) => client.recordListRecoverable(...(a as [])),
  recordLoadBundle: (...a: unknown[]) => client.recordLoadBundle(...(a as [])),
  recordReadAsset: (...a: unknown[]) => client.recordReadAsset(...(a as [])),
  recordDeleteBundle: (...a: unknown[]) => client.recordDeleteBundle(...(a as [])),
}))
jest.mock("./persist-recorded-skill", () => ({
  saveRecordedSkill: (...args: unknown[]) => saveRecordedSkill(...(args as [unknown])),
}))
jest.mock("./tool-catalog", () => ({
  ...jest.requireActual("./tool-catalog"),
  collectRegisteredToolNames: () => collectRegisteredToolNames(),
}))
jest.mock("@/lib/db/sessions", () => ({
  createSession: (...a: unknown[]) => createSession(...(a as [unknown])),
}))
jest.mock("@/lib/db/skills", () => ({
  setSkillStatus: (...a: unknown[]) => setSkillStatus(...(a as [])),
}))

import { getDb } from "@/lib/db/schema"
import {
  createRecording,
  duplicateRecording,
  getRecording,
  type SkillRecordingRow,
} from "@/lib/db/skill-recordings"
import { useRecorderStore } from "@/stores/skills/recorder-store"

import {
  __resetControllerForTesting,
  adoptManualDraft,
  attachNativeEvents,
  closeRecorder,
  confirmTrialAndEnable,
  discardRecording,
  generate,
  hashPrompt,
  keepReviewSaved,
  listUnfinishedRecordings,
  loadAssetBytes,
  openRecording,
  pauseRecording,
  prepareGeneration,
  recoverOnStartup,
  resumeRecording,
  runPreflight,
  saveSkill,
  startControlledTrial,
  startRecording,
  stopRecording,
  undoLastStep,
} from "./controller"
import { decideVariable } from "./input-variables"
import { draftIsStale } from "./state-machine"
import { excludeStep, setStepEdit } from "./step-model"
import {
  bundle,
  draftOf,
  LIMITS,
  OTHER_RECORDING,
  preflightReport,
  reachDraft,
  reachRecording,
  reachReview,
  RECORDING,
  SCOPE,
  step,
  typed,
} from "./test-support"
import type { CaptureScope, RecordStatus } from "./types"

function store() {
  return useRecorderStore.getState()
}

function open() {
  store().dispatch({ type: "OPEN", source: "toolbar" })
}

function emit(event: Record<string, unknown>) {
  for (const handler of [...nativeHandlers]) handler(event)
}

const idle: RecordStatus = { recording: false, stepCount: 0, usage: [] }
const running = (patch: Partial<RecordStatus> = {}): RecordStatus => ({
  recording: true,
  recordingId: RECORDING,
  phase: "recording",
  stepCount: 0,
  startedAt: 1000,
  scope: SCOPE,
  limits: LIMITS,
  usage: [],
  ...patch,
})

/** Until everything the last call started has run. */
async function until(condition: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 200; i += 1) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error("that never happened")
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function row(id = RECORDING): Promise<SkillRecordingRow | undefined> {
  return getRecording(id)
}

async function enableSkills(ids: string[]) {
  await getDb().skills.bulkPut(ids.map((id) => ({ id, name: id, status: "enabled" })) as never)
}

const model = (reply: object) => ({
  complete: jest.fn(async (_prompt: string, _options?: unknown) => JSON.stringify(reply)),
  provider: "anthropic",
  model: "claude",
})
const REPLY = { name: "Export", content: "## Steps\n1. Go" }

let warn: jest.SpyInstance
beforeEach(async () => {
  jest.clearAllMocks()
  nativeHandlers.length = 0
  __resetControllerForTesting()
  store().reset()
  warn = jest.spyOn(console, "warn").mockImplementation(() => {})
  await getDb().skillRecordings.clear()
  await getDb().skills.clear()
  // `clearAllMocks` clears calls but keeps implementations, so every default
  // has to be restated or one test's answers leak into the next one.
  client.recordPreflight.mockResolvedValue(preflightReport())
  client.recordStart.mockResolvedValue(idle)
  client.recordStop.mockResolvedValue(bundle())
  client.recordLoadBundle.mockResolvedValue(bundle())
  client.recordStatus.mockResolvedValue(idle)
  client.recordListRecoverable.mockResolvedValue([])
  client.recordDeleteBundle.mockResolvedValue(undefined)
  for (const command of [client.recordPause, client.recordResume, client.recordUndoLast]) {
    command.mockResolvedValue(idle)
  }
  collectRegisteredToolNames.mockResolvedValue(["Read", "Bash"])
  saveRecordedSkill.mockResolvedValue({ skillId: "skill-1" })
  createSession.mockResolvedValue({ id: "session-1" })
  setSkillStatus.mockResolvedValue(undefined)
})

afterEach(() => {
  __resetControllerForTesting()
  warn.mockRestore()
})

describe("runPreflight", () => {
  it("keeps the report and leaves Start working", async () => {
    open()
    await expect(runPreflight()).resolves.toBe(true)
    expect(store()).toMatchObject({ phase: "setup", preflight: { ready: true } })
    expect(client.recordStart).not.toHaveBeenCalled()
    await expect(startRecording(SCOPE)).resolves.toBe(true)
    expect(client.recordStart).toHaveBeenCalledTimes(1)
  })

  it("reports the first blocker as the error code", async () => {
    // The order `preflight.rs` emits is the security contract; the first entry
    // is the one that actually stopped the recording.
    client.recordPreflight.mockResolvedValue(
      preflightReport({ ready: false, blockers: ["killSwitchEngaged", "grantMissing:x"] })
    )
    open()
    await expect(runPreflight()).resolves.toBe(false)
    expect(store()).toMatchObject({
      phase: "setup",
      error: { code: "killSwitchEngaged" },
      preflight: { ready: false },
    })
  })

  it("survives a native failure and clears the stale report", async () => {
    open()
    await runPreflight()
    client.recordPreflight.mockRejectedValue(new Error("ipc down"))
    await expect(runPreflight()).resolves.toBe(false)
    expect(store().preflight).toBeNull()
    expect(store().error).toEqual({ code: "preflightFailed", detail: "ipc down" })
  })

  it("refuses to run from a phase that has no preflight", async () => {
    await expect(runPreflight()).resolves.toBe(false)
    expect(client.recordPreflight).not.toHaveBeenCalled()
  })
})

describe("startRecording", () => {
  it("keeps native recording stopped when creating the recovery row fails", async () => {
    open()
    const put = jest
      .spyOn(getDb().skillRecordings, "put")
      .mockRejectedValueOnce(new Error("storage unavailable"))
    await expect(startRecording(SCOPE)).resolves.toBe(false)
    expect(client.recordStart).not.toHaveBeenCalled()
    expect(client.onRecordEvent).not.toHaveBeenCalled()
    expect(store().error).toEqual({ code: "startFailed", detail: "storage unavailable" })
    put.mockRestore()
    await expect(startRecording(SCOPE)).resolves.toBe(true)
    expect(client.recordStart).toHaveBeenCalledTimes(1)
  })

  it("mints the id, subscribes before starting, and passes the id to native", async () => {
    open()
    client.recordStart.mockImplementation(async () => {
      // Subscribing after `record_start` would miss the first few hundred ms —
      // exactly when the user is checking that recording works.
      expect(nativeHandlers).toHaveLength(1)
      return idle
    })
    await expect(startRecording(SCOPE)).resolves.toBe(true)
    const [args] = client.recordStart.mock.calls[0] as [
      { recordingId: string; scope: CaptureScope; captureScreenshots: boolean },
    ]
    expect(args).toMatchObject({ scope: SCOPE, captureScreenshots: true })
    // One identity shared by the Dexie row and the bundle directory.
    expect(await row(args.recordingId)).toMatchObject({ status: "recording" })
    expect(store().recordingId).toBe(args.recordingId)
  })

  it("passes the user's screenshot choice through", async () => {
    open()
    store().setOptions({ captureScreenshots: false })
    await startRecording(SCOPE)
    expect(client.recordStart.mock.calls[0][0]).toMatchObject({ captureScreenshots: false })
  })

  it("shows the recording even if the `started` event never arrived", async () => {
    client.recordStart.mockImplementation(async (args: { recordingId: string }) =>
      running({ recordingId: args.recordingId })
    )
    open()
    await startRecording(SCOPE)
    expect(store()).toMatchObject({ phase: "recording", startedAt: 1000, scope: SCOPE })
  })

  it("does not call native at all when preflight fails", async () => {
    client.recordPreflight.mockResolvedValue(
      preflightReport({ ready: false, blockers: ["pluginDisabled"] })
    )
    open()
    await expect(startRecording(SCOPE)).resolves.toBe(false)
    expect(client.recordStart).not.toHaveBeenCalled()
    expect(await getDb().skillRecordings.count()).toBe(0)
  })

  it("leaves nothing behind when the native start is rejected, and says so", async () => {
    // The gate rejecting is the expected path, not an anomaly — a row left
    // behind would be listed as work the user never did.
    const start = deferred<RecordStatus>()
    client.recordStart.mockReturnValue(start.promise)
    open()
    const started = startRecording(SCOPE)
    await until(() => client.recordStart.mock.calls.length === 1)
    await closeRecorder()
    expect(store()).toMatchObject({ phase: "starting", sheetOpen: false })

    start.reject(new Error("consent was refused"))
    await expect(started).resolves.toBe(false)
    expect(await getDb().skillRecordings.count()).toBe(0)
    expect(store()).toMatchObject({
      phase: "setup",
      sheetOpen: true,
      error: { code: "startFailed", detail: "consent was refused" },
    })
  })

  it("starts nothing when the panel was closed during the check", async () => {
    const check = deferred<ReturnType<typeof preflightReport>>()
    client.recordPreflight.mockReturnValue(check.promise)
    open()
    const started = startRecording(SCOPE)
    await closeRecorder()
    expect(store().phase).toBe("idle")
    check.resolve(preflightReport())
    await expect(started).resolves.toBe(false)
    expect(client.recordStart).not.toHaveBeenCalled()
    expect(await getDb().skillRecordings.count()).toBe(0)
  })

  it("only hides the panel once the start was asked for", async () => {
    const start = deferred<RecordStatus>()
    client.recordStart.mockReturnValue(start.promise)
    open()
    const started = startRecording(SCOPE)
    await until(() => client.recordStart.mock.calls.length === 1)
    await closeRecorder()
    const { recordingId } = store()
    start.resolve(running({ recordingId: recordingId! }))
    await started
    // The strip is on screen now; the panel stays where the user put it.
    expect(store()).toMatchObject({ phase: "recording", recordingId, sheetOpen: false })
  })
})

describe("native events", () => {
  beforeEach(() => createRecording({ id: RECORDING }))

  it("subscribes once however many times it is attached", () => {
    attachNativeEvents()
    attachNativeEvents()
    expect(client.onRecordEvent).toHaveBeenCalledTimes(1)
  })

  it("follows the session", () => {
    reachRecording()
    attachNativeEvents()
    const recordingId = RECORDING
    emit({ type: "step", recordingId, step: step(1) })
    emit({ type: "step", recordingId, step: step(2) })
    emit({ type: "paused", recordingId, at: 1, stepCount: 2 })
    expect(store()).toMatchObject({ phase: "paused" })
    emit({ type: "undone", recordingId, seq: 2, stepCount: 1 })
    emit({ type: "resumed", recordingId, at: 2 })
    expect(store().phase).toBe("recording")
    expect(store().capturedSteps.map((s) => s.seq)).toEqual([1])
  })

  it("takes a limit back when an undo made room", async () => {
    reachRecording()
    attachNativeEvents()
    const usage = { kind: "bundleBytes" as const, used: 90, limit: 100 }
    emit({ type: "limitWarning", recordingId: RECORDING, usage })
    expect(store().usage).toEqual([usage])
    client.recordStatus.mockResolvedValue(running({ usage: [{ ...usage, used: 40 }] }))
    emit({ type: "undone", recordingId: RECORDING, seq: 1, stepCount: 0 })
    await until(() => store().usage[0]?.used === 40)
  })

  it("reads the bundle rather than trusting the accumulated list on `stopped`", async () => {
    // The renderer's list can be short by whatever the last flush had buffered.
    reachRecording()
    attachNativeEvents()
    client.recordLoadBundle.mockResolvedValue(bundle(undefined, { ignoredCount: 3 }))
    emit({ type: "step", recordingId: RECORDING, step: step(1) })
    store().setUi({ sheetOpen: false })
    emit({ type: "stopped", recordingId: RECORDING, stepCount: 2, endedAt: 2, totalBytes: 1 })
    await until(async () => (await row())?.status === "captured")
    expect(client.recordLoadBundle).toHaveBeenCalledWith(RECORDING)
    // The strip is gone, so the panel comes back.
    expect(store()).toMatchObject({ phase: "review", ignoredCount: 3, sheetOpen: true })
    expect(store().steps).toHaveLength(2)
    expect(await row()).toMatchObject({ bundleBytes: 4096, stepCount: 2 })
  })

  it("does not put the end of one recording into another", async () => {
    await createRecording({ id: OTHER_RECORDING })
    reachRecording()
    attachNativeEvents()
    emit({ type: "step", recordingId: RECORDING, step: step(7) })
    client.recordLoadBundle.mockResolvedValue(bundle([step(1), step(2), step(3)]))

    emit({ type: "stopped", recordingId: OTHER_RECORDING })
    await until(async () => (await row(OTHER_RECORDING))?.status === "captured")

    expect(store()).toMatchObject({ phase: "recording", recordingId: RECORDING })
    expect(store().steps.map((view) => view.seq)).toEqual([7])
    // It did end, though, and its own row says so.
    expect(await row(OTHER_RECORDING)).toMatchObject({ stepCount: 3 })
    expect(await row()).toMatchObject({ status: "recording" })
  })

  it("records an interrupt against the row, and shows what was captured", async () => {
    reachRecording()
    attachNativeEvents()
    client.recordLoadBundle.mockResolvedValue(
      bundle([typed(1, "March", "Month")], {
        outcome: "interrupted",
        interruptReason: "killSwitch",
      })
    )
    emit({ type: "interrupted", recordingId: RECORDING, reason: "killSwitch" })
    await until(async () => (await row())?.status === "interrupted")
    expect(store()).toMatchObject({ phase: "interrupted", interrupt: "killSwitch" })
    expect(await row()).toMatchObject({ interrupt: { reason: "killSwitch" }, bundleBytes: 4096 })

    store().dispatch({ type: "REVIEW_INTERRUPTED" })
    expect(store()).toMatchObject({ phase: "review", inputVariables: [{ name: "month" }] })
  })

  it("does not raise the panel on the way out of the app", async () => {
    reachRecording()
    attachNativeEvents()
    store().setUi({ sheetOpen: false })
    emit({ type: "interrupted", recordingId: RECORDING, reason: "appShutdown" })
    await until(async () => (await row())?.status === "interrupted")
    expect(store().sheetOpen).toBe(false)
  })

  it("calls a recording that cannot be read back a failure", async () => {
    reachRecording()
    attachNativeEvents()
    client.recordLoadBundle.mockRejectedValue(new Error("gone"))
    emit({ type: "stopped", recordingId: RECORDING })
    await until(() => store().phase === "interrupted")
    expect(store().interrupt).toBe("nativeFailure")
  })
})

describe("pause, resume and undo", () => {
  it("say whether the native side took them", async () => {
    await expect(pauseRecording()).resolves.toBe(true)
    client.recordPause.mockRejectedValue(new Error("still saving"))
    client.recordResume.mockRejectedValue(new Error("still saving"))
    client.recordUndoLast.mockRejectedValue(new Error("still saving"))
    await expect(pauseRecording()).resolves.toBe(false)
    await expect(resumeRecording()).resolves.toBe(false)
    await expect(undoLastStep()).resolves.toBe(false)
  })
})

describe("stopRecording", () => {
  beforeEach(async () => {
    await createRecording({ id: RECORDING })
    reachRecording()
    attachNativeEvents()
  })

  it("goes to review once, although it is both answered and announced", async () => {
    client.recordStop.mockImplementation(async () => {
      emit({ type: "stopped", recordingId: RECORDING })
      return bundle([typed(1, "ORD-42", "Order")])
    })
    client.recordLoadBundle.mockResolvedValue(bundle([typed(1, "ORD-42", "Order")]))
    await stopRecording()
    await until(async () => (await row())?.status === "captured")
    // Nothing becomes a placeholder without the user saying so — a silently
    // confirmed suggestion would put recorded text into the skill body.
    expect(store()).toMatchObject({
      phase: "review",
      bundleId: RECORDING,
      inputVariables: [{ seq: 1, kind: "variable", confirmed: false }],
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it("waits for the end when the last steps are still being saved", async () => {
    client.recordStop.mockRejectedValue(new Error("still saving the last actions"))
    client.recordStatus.mockResolvedValue(running())
    await stopRecording()
    expect(store().phase).toBe("stopping")

    emit({ type: "step", recordingId: RECORDING, step: step(1) })
    emit({ type: "stopped", recordingId: RECORDING })
    await until(() => store().phase === "review")
  })

  it("says why, when the recording had ended before the stop got there", async () => {
    client.recordStop.mockRejectedValue(new Error("no recording in progress"))
    client.recordLoadBundle.mockResolvedValue(
      bundle(undefined, { outcome: "interrupted", interruptReason: "limitReached" })
    )
    await stopRecording()
    expect(store()).toMatchObject({ phase: "interrupted", interrupt: "limitReached" })
    expect(store().steps).toHaveLength(2)
  })

  it("does nothing when no capture is live", async () => {
    store().reset()
    await stopRecording()
    expect(client.recordStop).not.toHaveBeenCalled()
  })
})

describe("keeping the review", () => {
  let stop: () => void
  beforeEach(async () => {
    await createRecording({ id: RECORDING, status: "captured" })
    stop = keepReviewSaved()
  })
  afterEach(() => stop())

  it("has everything back after the panel was closed and opened again", async () => {
    const steps = [typed(1, "March", "Month"), step(2)]
    client.recordLoadBundle.mockResolvedValue(bundle(steps))
    reachReview(steps)
    const decided = decideVariable(store().edits, store().inputVariables[0], { name: "period" })
    store().dispatch({
      type: "EDIT_STEPS",
      edits: setStepEdit(decided, 2, { intent: "Save it", verify: "It is saved" }),
    })
    adoptManualDraft(draftOf({ name: "Mine" }), "en")
    store().dispatch({ type: "DRAFT_EDITED", patch: { name: "Mine, edited" } })
    // After the draft, so it is stale, and must still be when it comes back.
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 2) })
    const before = store()
    expect(draftIsStale(before)).toBe(true)

    await expect(closeRecorder()).resolves.toBe(true)
    expect(store()).toMatchObject({ phase: "idle", steps: [] })
    await expect(openRecording(RECORDING)).resolves.toBe(true)

    for (const key of ["edits", "inputVariables", "steps", "draft", "generation"] as const) {
      expect(store()[key]).toEqual(before[key])
    }
    expect(store().phase).toBe("draft")
    expect(draftIsStale(store())).toBe(true)
  })

  it("writes by itself while the panel stays open", async () => {
    reachReview()
    store().dispatch({
      type: "EDIT_STEPS",
      edits: setStepEdit(store().edits, 1, { intent: "Open billing" }),
    })
    await new Promise((resolve) => setTimeout(resolve, 800))
    await until(async () => (await row())?.edits.bySeq[1]?.intent === "Open billing")
    expect(await row()).toMatchObject({ stepCount: 2, includedCount: 2 })
  })

  it("writes for the recording it was done to when another one takes the panel", async () => {
    await createRecording({ id: OTHER_RECORDING, status: "captured" })
    reachReview()
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 1) })
    store().reset()
    await openRecording(OTHER_RECORDING)
    await until(async () => (await row())?.includedCount === 1)
    expect((await row(OTHER_RECORDING))?.edits.bySeq).toEqual({})
  })

  it("does not close on changes it could not write, unless told to", async () => {
    reachReview()
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 1) })
    const update = jest
      .spyOn(getDb().skillRecordings, "update")
      .mockRejectedValue(new Error("quota exceeded"))
    await expect(closeRecorder()).resolves.toBe(false)
    expect(store()).toMatchObject({ phase: "review", sheetOpen: true })
    expect(store().steps[0].excluded).toBe(true)

    await expect(closeRecorder({ losingChanges: true })).resolves.toBe(true)
    expect(store().phase).toBe("idle")
    update.mockRestore()
  })

  it("closes on the second try once there is room again", async () => {
    reachReview()
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 1) })
    const update = jest
      .spyOn(getDb().skillRecordings, "update")
      .mockRejectedValueOnce(new Error("quota exceeded"))
    await expect(closeRecorder()).resolves.toBe(false)
    update.mockRestore()
    await expect(closeRecorder()).resolves.toBe(true)
    expect(await row()).toMatchObject({ includedCount: 1 })
  })

  it("does not write over a saved recording", async () => {
    const { saveRecordedSkill: save } = jest.requireActual("./persist-recorded-skill")
    saveRecordedSkill.mockImplementationOnce(save)
    const steps = [step(1, { assetId: "one" }), step(2)]
    client.recordReadAsset.mockResolvedValue({ assetId: "one", bytes: "AAAA" })
    reachReview(steps)
    const content = "## Steps\n1. First <!-- from 1 -->"
    adoptManualDraft(draftOf({ content }), "en")
    await saveSkill(() => "alt")
    await new Promise((resolve) => setTimeout(resolve, 800))
    await closeRecorder()
    const saved = await row()
    expect(saved?.status).toBe("saved")
    // The next version starts from this, so it still says which step is which.
    expect(saved?.draft?.content).toBe(content)
    expect((await getDb().skills.get(saved!.skillId!))?.content).toBe(
      "## Steps\n1. First\n\n   ![alt](assets/recording-step-001.png)\n"
    )
  })

  it("still writes them after a save that failed", async () => {
    saveRecordedSkill.mockRejectedValueOnce(new Error("quota exceeded"))
    reachReview()
    adoptManualDraft(draftOf({ name: "Mine" }), "en")
    await saveSkill(() => "alt")
    await closeRecorder()
    expect(await row()).toMatchObject({ draft: { name: "Mine" } })
  })

  it("leaves a model at work behind a hidden panel, and keeps its answer", async () => {
    reachReview()
    const answer = deferred<string>()
    const done = generate(await prepareGeneration("en"), {
      client: { complete: () => answer.promise },
      fallbackName: "fb",
    })
    await closeRecorder()
    expect(store()).toMatchObject({ phase: "generating", sheetOpen: false })
    answer.resolve(JSON.stringify(REPLY))
    await expect(done).resolves.toBe(true)
    await closeRecorder()
    expect(await row()).toMatchObject({ draft: { name: "Export" } })
  })
})

describe("loadAssetBytes", () => {
  it("does not reuse another recording's frame with the same local asset id", async () => {
    reachReview()
    client.recordReadAsset.mockResolvedValueOnce({
      assetId: "same",
      mimeType: "image/png",
      bytes: "AAAA",
    })
    client.recordReadAsset.mockResolvedValueOnce({
      assetId: "same",
      mimeType: "image/png",
      bytes: "BBBB",
    })
    expect(await loadAssetBytes("same")).toBe("AAAA")
    useRecorderStore.setState({ bundleId: "other" })
    expect(await loadAssetBytes("same")).toBe("BBBB")
    expect(client.recordReadAsset).toHaveBeenLastCalledWith("other", "same")
    store().reset()
    expect(await loadAssetBytes("same")).toBeNull()
  })
  it("fetches once and serves the rest from the cache", async () => {
    reachReview()
    client.recordReadAsset.mockResolvedValue({ assetId: "a", mimeType: "image/png", bytes: "AAAA" })
    await expect(loadAssetBytes("a")).resolves.toBe("AAAA")
    await expect(loadAssetBytes("a")).resolves.toBe("AAAA")
    expect(client.recordReadAsset).toHaveBeenCalledTimes(1)
  })

  it("returns null with no bundle to read from", async () => {
    await expect(loadAssetBytes("a")).resolves.toBeNull()
    expect(client.recordReadAsset).not.toHaveBeenCalled()
  })

  it("returns null rather than throwing when the frame is unreadable", async () => {
    reachReview()
    client.recordReadAsset.mockRejectedValue(new Error("missing"))
    await expect(loadAssetBytes("a")).resolves.toBeNull()
  })
})

describe("generate", () => {
  const options = (client: ReturnType<typeof model> | null) => ({ client, fallbackName: "fb" })

  it("rechecks a restored conversation-derived recording before its reviewed steps leave", async () => {
    await createRecording({
      id: RECORDING,
      source: { kind: "session", sessionId: "private" },
    })
    reachReview()
    const { envelope } = await prepareGeneration("en")
    expect(envelope.userPrompt).toContain("[Withheld: personal content of")
    expect(envelope.userPrompt).not.toContain("Button")
  })

  it("keeps the owner's restored recording prompt after the owner starts generation", async () => {
    await createRecording({
      id: RECORDING,
      source: { kind: "session", sessionId: "owner-session" },
    })
    reachReview()
    const { envelope } = await prepareGeneration("en")
    expect(envelope.userPrompt).toContain("Button")
    expect(envelope.userPrompt).not.toContain("[Withheld:")
  })

  it("sends the very strings that were previewed", async () => {
    reachReview()
    const prepared = await prepareGeneration("en")
    // Building it again now would list other tools than the ones on screen.
    collectRegisteredToolNames.mockResolvedValue(["Read", "Bash", "New"])
    const client = model({ ...REPLY, allowedTools: ["Read", "New"] })
    await expect(generate(prepared, options(client))).resolves.toBe(true)

    expect(client.complete).toHaveBeenCalledWith(
      prepared.envelope.userPrompt,
      expect.objectContaining({ system: prepared.envelope.systemPrompt })
    )
    expect(store().draft).toMatchObject({ name: "Export", allowedTools: ["Read"] })
    expect(store().generation).toMatchObject({
      provider: "anthropic",
      model: "claude",
      promptHash: hashPrompt(prepared.envelope.userPrompt),
      stepSeqs: [1, 2],
      unknownTools: ["New"],
    })
  })

  it("sends nothing that was prepared for an older timeline", async () => {
    reachReview()
    const prepared = await prepareGeneration("en")
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 2) })
    const client = model(REPLY)
    await expect(generate(prepared, options(client))).resolves.toBe(false)
    expect(client.complete).not.toHaveBeenCalled()
    expect(store().phase).toBe("review")
  })

  it("does not pass off a draft of the old timeline as one of the new", async () => {
    reachReview()
    const answer = deferred<string>()
    const done = generate(await prepareGeneration("en"), {
      client: { complete: () => answer.promise },
      fallbackName: "fb",
    })
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 2) })
    answer.resolve(JSON.stringify(REPLY))
    await done
    expect(store().draft?.name).toBe("Export")
    expect(draftIsStale(store())).toBe(true)
  })

  it("fails closed with `noModel` when nothing is configured", async () => {
    reachReview()
    await expect(generate(await prepareGeneration("en"), options(null))).resolves.toBe(false)
    expect(store()).toMatchObject({ phase: "review", error: { code: "noModel" } })
  })

  it("returns to review on a model failure so the manual path stays reachable", async () => {
    reachReview()
    const client = { ...model(REPLY), complete: jest.fn(async (_prompt: string) => "not json") }
    await expect(generate(await prepareGeneration("en"), options(client))).resolves.toBe(false)
    expect(store()).toMatchObject({ phase: "review", error: { code: "generationFailed" } })
  })

  it("honours the per-recording locale override", async () => {
    reachReview()
    store().setOptions({ localeOverride: "zh-CN" })
    await generate(await prepareGeneration("en"), options(model(REPLY)))
    expect(store().generation?.locale).toBe("zh-CN")
  })
})

describe("adoptManualDraft", () => {
  it("adopts a template draft with honest provenance", () => {
    reachReview()
    expect(adoptManualDraft(draftOf(), "en")).toBe(true)
    // `provider: "none"` is what tells the versions tab no model was involved.
    expect(store()).toMatchObject({
      phase: "draft",
      generation: { provider: "none", model: "manual-template", redacted: false, promptHash: "" },
    })
  })

  it("does not replace a draft the user may have edited", () => {
    reachDraft(undefined, draftOf({ name: "Mine" }))
    adoptManualDraft(draftOf({ name: "Template" }), "en")
    expect(store()).toMatchObject({
      draft: { name: "Mine" },
      candidateDraft: { name: "Template" },
    })
  })
})

describe("hashPrompt", () => {
  it("is stable and distinguishes different payloads", () => {
    expect(hashPrompt("abc")).toBe(hashPrompt("abc"))
    expect(hashPrompt("abc")).not.toBe(hashPrompt("abd"))
  })

  it("handles an empty payload", () => {
    expect(hashPrompt("")).toBe("0")
  })
})

describe("saveSkill", () => {
  it("saves through the atomic persist module and records the skill id", async () => {
    reachReview()
    adoptManualDraft(draftOf({ name: "Manual", content: "## Steps\n1. Go" }), "en")
    await expect(saveSkill(() => "alt")).resolves.toEqual({
      skillId: "skill-1",
      skippedScreenshots: 0,
    })
    expect(store().phase).toBe("saved")
    expect(store().savedSkillId).toBe("skill-1")
    expect(saveRecordedSkill).toHaveBeenCalledWith(
      expect.objectContaining({ recordingId: RECORDING, bundleId: RECORDING })
    )
  })

  it("refuses without a draft", async () => {
    reachReview()
    await expect(saveSkill(() => "alt")).resolves.toBeNull()
    expect(saveRecordedSkill).not.toHaveBeenCalled()
  })

  it("skips a frame it could not read rather than writing it empty", async () => {
    // An `<img>` pointing at a zero-byte resource is worse than no image.
    reachReview([step(1, { assetId: "asset-1" }), step(2, { assetId: "asset-2" })])
    adoptManualDraft(
      draftOf({ content: "## Steps\n1. Go <!-- from 1 -->\n2. Go <!-- from 2 -->" }),
      "en"
    )
    client.recordReadAsset.mockImplementation(async (_id: string, assetId: string) =>
      assetId === "asset-1" ? { assetId, mimeType: "image/png", bytes: "AAAA" } : null
    )

    await saveSkill(() => "alt")
    const [input] = saveRecordedSkill.mock.calls[0] as [{ resources: { path: string }[] }]
    expect(input.resources.map((r) => r.path)).toEqual(["assets/recording-step-001.png"])
  })

  it("saves and announces only readable frames and keeps the second image with the second step", async () => {
    reachReview([step(1, { assetId: "one" }), step(2, { assetId: "two" })])
    adoptManualDraft(
      draftOf({ content: "## Steps\n1. First <!-- from 1 -->\n2. Second <!-- from 2 -->" }),
      "en"
    )
    client.recordReadAsset.mockImplementation(async (_id: string, id: string) =>
      id === "two" ? { assetId: id, mimeType: "image/png", bytes: "BBBB" } : null
    )
    const result = await saveSkill((index) => "Step " + (index + 1))
    const [request] = saveRecordedSkill.mock.calls[0] as [
      { content: string; resources: { path: string }[]; selectedAssetIds: string[] },
    ]
    expect(request.content).not.toContain("recording-step-001")
    expect(request.content).toContain("2. Second\n\n   ![Step 2](assets/recording-step-002.png)")
    expect(request.resources.map((resource) => resource.path)).toEqual([
      "assets/recording-step-002.png",
    ])
    expect(request.selectedAssetIds).toEqual(["two"])
    expect(store().draft?.content).toEqual(request.content)
    expect(result).toEqual({ skillId: "skill-1", skippedScreenshots: 1 })
  })

  it("leaves out a screenshot that no step of the draft names", async () => {
    reachReview([step(1, { assetId: "one" })])
    adoptManualDraft(
      draftOf({
        name: "Manual",
        content:
          "## Procedure\r\n1. Open\r\n\r\n   ![Step 1](assets/recording-step-001.png)\r\n\r\n![Mine](assets/hand.png)",
      }),
      "en"
    )
    client.recordReadAsset.mockResolvedValue({
      assetId: "one",
      mimeType: "image/png",
      bytes: "BBBB",
    })
    const result = await saveSkill(() => "Step 1")
    expect(saveRecordedSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "## Procedure\r\n1. Open\r\n![Mine](assets/hand.png)",
        selectedAssetIds: [],
        resources: [],
      })
    )
    expect(result).toEqual({ skillId: "skill-1", skippedScreenshots: 1 })
  })

  it("returns to draft on failure — the transaction rolled back, nothing is lost", async () => {
    reachReview()
    adoptManualDraft(draftOf({ name: "Manual", content: "## Steps\n1. Go" }), "en")
    saveRecordedSkill.mockRejectedValueOnce(new Error("quota exceeded"))
    await expect(saveSkill(() => "alt")).resolves.toBeNull()
    expect(store().phase).toBe("draft")
    expect(store().error).toMatchObject({ code: "saveFailed", detail: "quota exceeded" })
    expect(store().draft?.name).toBe("Manual")
  })

  it("keeps a picture with the step it was numbered for when the timeline changed since", async () => {
    reachReview([step(1, { assetId: "one" }), step(2, { assetId: "two" })])
    adoptManualDraft(
      draftOf({ content: "## Steps\n1. First <!-- from 1 -->\n2. Second <!-- from 2 -->" }),
      "en"
    )
    store().dispatch({ type: "EDIT_STEPS", edits: excludeStep(store().edits, 1) })
    client.recordReadAsset.mockImplementation(async (_id: string, assetId: string) => ({
      assetId,
      mimeType: "image/png",
      bytes: "AAAA",
    }))

    await saveSkill(() => "alt")
    const [input] = saveRecordedSkill.mock.calls[0] as [{ content: string }]
    expect(input.content).toBe(
      "## Steps\n1. First\n2. Second\n\n   ![alt](assets/recording-step-002.png)\n"
    )
  })
})

describe("startControlledTrial", () => {
  async function reachSaved() {
    reachReview()
    adoptManualDraft(draftOf({ name: "Manual", content: "## Steps\n1. Go" }), "en")
    await saveSkill(() => "alt")
  }

  it("opens a session with every other enabled skill switched off", async () => {
    // Anything less deliberate leaves the trial telling the user about a skill
    // mix rather than about the skill they just recorded.
    await enableSkills(["skill-1", "other-a", "other-b"])
    await reachSaved()

    await expect(startControlledTrial("skill-1")).resolves.toBe("session-1")
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "direct",
        disabledSkillIds: ["other-a", "other-b"],
        programmaticCreator: "skill-trial",
      })
    )
    expect(store().trialSessionId).toBe("session-1")
  })

  it("names the skill the trial exists to exercise, so it is actually loaded", async () => {
    // `disabledSkillIds` alone cannot do this: the recording is saved
    // `disabled` on purpose, so the ordinary resolution path — which honours
    // that flag — would inject nothing and the trial would verify nothing.
    await enableSkills(["other-a"])
    await reachSaved()
    await startControlledTrial("skill-1")
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ trialSkillId: "skill-1" }))
  })

  it("disables nothing when the recorded skill is the only enabled one", async () => {
    await enableSkills(["skill-1"])
    await reachSaved()
    await startControlledTrial("skill-1")
    expect(createSession.mock.calls[0][0]).toMatchObject({ disabledSkillIds: [] })
  })

  it("reports a session it could not open rather than pretending it started", async () => {
    await reachSaved()
    createSession.mockRejectedValueOnce(new Error("db closed"))
    await expect(startControlledTrial("skill-1")).resolves.toBeNull()
    expect(store().trialSessionId).toBeNull()
  })
})

describe("confirmTrialAndEnable", () => {
  it("is the only thing that turns the skill on", async () => {
    reachReview()
    adoptManualDraft(draftOf({ name: "Manual", content: "## Steps\n1. Go" }), "en")
    await saveSkill(() => "alt")
    await startControlledTrial("skill-1")
    expect(setSkillStatus).not.toHaveBeenCalled()

    await confirmTrialAndEnable("skill-1")
    expect(setSkillStatus).toHaveBeenCalledWith("skill-1", "enabled")
    expect(store().trialConfirmed).toBe(true)
  })
})

describe("recoverOnStartup", () => {
  it("does nothing when the native side cannot be reached", async () => {
    await createRecording({ id: RECORDING })
    client.recordStatus.mockRejectedValue(new Error("no backend"))
    await expect(recoverOnStartup()).resolves.toBe(0)
    expect(store().phase).toBe("idle")
    expect(await row()).toMatchObject({ status: "recording" })
  })

  it("puts nothing into the panel, however much there is to pick up", async () => {
    await createRecording({ id: RECORDING, status: "captured" })
    await createRecording({ id: OTHER_RECORDING, status: "drafting" })
    await expect(recoverOnStartup()).resolves.toBe(0)
    expect(store()).toMatchObject({ phase: "idle", recordingId: null, steps: [] })
    // Whole bundles are read when the user opens one, not at every launch.
    expect(client.recordLoadBundle).not.toHaveBeenCalled()
    expect(client.recordListRecoverable).not.toHaveBeenCalled()
  })

  it("counts the recordings the app took down with it, once", async () => {
    await createRecording({ id: RECORDING })
    await createRecording({ id: OTHER_RECORDING })
    await expect(recoverOnStartup()).resolves.toBe(2)
    expect(await row()).toMatchObject({
      status: "interrupted",
      interrupt: { reason: "appShutdown" },
    })
    await expect(recoverOnStartup()).resolves.toBe(0)
  })

  it("rejoins a session that is still live, with its steps and edits", async () => {
    client.recordStatus.mockResolvedValue(running({ phase: "paused" }))
    await createRecording({
      id: RECORDING,
      edits: { bySeq: { 1: { intent: "Open billing" } }, manual: [] },
    })
    await expect(recoverOnStartup()).resolves.toBe(0)
    expect(store()).toMatchObject({
      phase: "paused",
      recordingId: RECORDING,
      limits: LIMITS,
      steps: [{ intent: "Open billing" }, { seq: 2 }],
    })
    // Reattaching without resubscribing would leave the session unobservable.
    emit({ type: "resumed", recordingId: RECORDING, at: 1 })
    expect(store().phase).toBe("recording")
  })

  it("creates a row for a live session it has never seen", async () => {
    client.recordStatus.mockResolvedValue(running())
    await recoverOnStartup()
    expect(await row()).toMatchObject({ status: "recording" })
    expect(store().phase).toBe("recording")
  })
})

describe("listUnfinishedRecordings", () => {
  it("lists rows and bundles, and not the one that is running", async () => {
    await createRecording({ id: RECORDING })
    const onDisk = (recordingId: string) => ({
      recordingId,
      startedAt: 1,
      stepCount: 1,
      totalBytes: 1,
      outcome: "open",
      scopeSummary: "",
      scopeKind: "desktop",
    })
    client.recordListRecoverable.mockResolvedValue([onDisk(RECORDING), onDisk(OTHER_RECORDING)])
    client.recordStatus.mockResolvedValue(running())
    expect((await listUnfinishedRecordings()).map((r) => r.id)).toEqual([OTHER_RECORDING])
  })

  it("still lists what came from a conversation where there is no native side", async () => {
    await createRecording({
      id: RECORDING,
      status: "drafting",
      source: { kind: "session", sessionId: "s" },
    })
    client.recordListRecoverable.mockRejectedValue(new Error("desktop only"))
    client.recordStatus.mockRejectedValue(new Error("desktop only"))
    expect(await listUnfinishedRecordings()).toHaveLength(1)
  })
})

describe("openRecording", () => {
  it("opens a new version over the bundle it shares", async () => {
    await createRecording({ id: RECORDING, status: "saved" })
    const fork = (await duplicateRecording(RECORDING))!
    await expect(openRecording(fork.id)).resolves.toBe(true)
    expect(client.recordLoadBundle).toHaveBeenCalledWith(RECORDING)
    expect(store()).toMatchObject({
      recordingId: fork.id,
      bundleId: RECORDING,
      bundleBytes: 4096,
      sheetOpen: true,
    })
    expect(store().steps).toHaveLength(2)
  })

  it("opens a conversation's steps without asking for a bundle", async () => {
    await createRecording({
      id: RECORDING,
      status: "drafting",
      source: { kind: "session", sessionId: "session-1" },
      edits: { bySeq: {}, manual: [{ seq: -1, afterSeq: 0, intent: "Reviewed step" }] },
    })
    await expect(openRecording(RECORDING)).resolves.toBe(true)
    expect(store().steps[0]?.intent).toBe("Reviewed step")
    expect(client.recordLoadBundle).not.toHaveBeenCalled()
  })

  it("gives a bundle without a row the row it is missing", async () => {
    client.recordLoadBundle.mockResolvedValue(bundle(undefined, { outcome: "open" }))
    await expect(openRecording(RECORDING)).resolves.toBe(true)
    expect(await row()).toMatchObject({ status: "interrupted" })
  })

  it("brings nothing along from the setup it was opened from", async () => {
    client.recordLoadBundle.mockResolvedValue(bundle([]))
    await createRecording({ id: RECORDING, status: "captured" })
    open()
    client.recordPreflight.mockResolvedValue(
      preflightReport({ ready: false, blockers: ["pluginDisabled"] })
    )
    await runPreflight()
    await openRecording(RECORDING)
    expect(store()).toMatchObject({ phase: "review", steps: [], error: null, preflight: null })
  })

  it("does not take the panel from a recording that has it", async () => {
    await createRecording({ id: OTHER_RECORDING, status: "captured" })
    reachRecording()
    await expect(openRecording(OTHER_RECORDING)).resolves.toBe(false)
    expect(store()).toMatchObject({ phase: "recording", recordingId: RECORDING })
  })

  it("says so when there is nothing left to open", async () => {
    await createRecording({ id: RECORDING, status: "captured" })
    client.recordLoadBundle.mockRejectedValue(new Error("deleted"))
    await expect(openRecording(RECORDING)).resolves.toBe(false)
    expect(store().phase).toBe("idle")
  })
})

describe("discardRecording", () => {
  it("deletes the row and the bundle, and closes the panel it was open in", async () => {
    await createRecording({ id: RECORDING })
    const stop = keepReviewSaved()
    reachRecording()
    attachNativeEvents()
    emit({ type: "interrupted", recordingId: RECORDING, reason: "scopeLost" })
    await until(async () => (await row())?.status === "interrupted")
    await discardRecording(RECORDING)
    expect(client.recordDeleteBundle).toHaveBeenCalledWith(RECORDING)
    expect(await row()).toBeUndefined()
    expect(store().phase).toBe("idle")
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(await row()).toBeUndefined()
    stop()
  })

  it("does not say it is gone when its files are still there", async () => {
    await createRecording({ id: RECORDING, status: "interrupted" })
    client.recordDeleteBundle.mockRejectedValue(new Error("in use"))
    await expect(discardRecording(RECORDING)).rejects.toThrow("in use")
    client.recordListRecoverable.mockResolvedValue([
      {
        recordingId: RECORDING,
        startedAt: 1,
        stepCount: 2,
        totalBytes: 1,
        outcome: "interrupted",
        scopeSummary: "",
        scopeKind: "desktop",
      },
    ])
    expect((await listUnfinishedRecordings()).map((r) => r.id)).toEqual([RECORDING])
  })
})

describe("the asset cache", () => {
  it("evicts the oldest frame once it is full", async () => {
    // A 400-step recording is hundreds of megabytes of base64; the cache exists
    // so scrolling back over a handful of steps is instant, not so the whole
    // recording is resident.
    reachReview()
    client.recordReadAsset.mockImplementation(async (_id: string, assetId: string) => ({
      assetId,
      mimeType: "image/png",
      bytes: `bytes-${assetId}`,
    }))

    for (let i = 0; i < 70; i += 1) await loadAssetBytes(`asset-${i}`)
    const readsAfterFill = client.recordReadAsset.mock.calls.length

    // The newest is still cached...
    await loadAssetBytes("asset-69")
    expect(client.recordReadAsset).toHaveBeenCalledTimes(readsAfterFill)

    // ...and the oldest was evicted, so it costs another read.
    await loadAssetBytes("asset-0")
    expect(client.recordReadAsset).toHaveBeenCalledTimes(readsAfterFill + 1)
  })
})
