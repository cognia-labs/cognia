import { decideVariable } from "./input-variables"
import {
  currentStage,
  draftIsStale,
  INITIAL_SNAPSHOT,
  reduceRecorder,
  sheetDismissKeepsSession,
  stageForPhase,
  STAGES,
  toolsNeedConfirmation,
  viewableStages,
  type GenerationProvenance,
  type RecorderEvent,
  type RecorderPhase,
  type RecorderSnapshot,
} from "./state-machine"
import { EMPTY_STEP_EDITS, excludeStep, insertManualStep, setStepEdit } from "./step-model"
import {
  draftOf,
  LIMITS,
  OTHER_RECORDING,
  preflightReport,
  RECORDING,
  SCOPE,
  step,
  typed,
} from "./test-support"
import type { RecordedStep } from "./types"

const capture = (steps: RecordedStep[] = [step(1), step(2)]) => ({
  steps,
  monitors: [],
  ignoredCount: 0,
  bundleBytes: 4096,
})

/** Every event must be accepted; the one that is not is named. */
function run(events: RecorderEvent[], from: RecorderSnapshot = INITIAL_SNAPSHOT) {
  return events.reduce((state, event) => {
    const next = reduceRecorder(state, event)
    if (!next) throw new Error(`${event.type} was refused in "${state.phase}"`)
    return next
  }, from)
}

const OPENED: RecorderEvent[] = [{ type: "OPEN", source: "toolbar" }]
const STARTING: RecorderEvent[] = [
  ...OPENED,
  { type: "PREFLIGHT_START", startAs: RECORDING },
  { type: "PREFLIGHT_OK", recordingId: RECORDING, report: preflightReport() },
]
const LIVE: RecorderEvent[] = [
  ...STARTING,
  {
    type: "NATIVE_STARTED",
    recordingId: RECORDING,
    startedAt: 1000,
    scope: SCOPE,
    limits: LIMITS,
  },
]

const live = () => run(LIVE)
const review = (steps?: RecordedStep[]) =>
  run([...LIVE, { type: "STOPPED", recordingId: RECORDING, capture: capture(steps) }])

function provenance(state: RecorderSnapshot, patch: Partial<GenerationProvenance> = {}) {
  return {
    provider: "p",
    model: "m",
    locale: "en",
    redacted: false,
    generatedAt: 1,
    promptHash: "h",
    revision: state.revision,
    stepSeqs: state.steps.map((view) => view.seq),
    unknownTools: [],
    ...patch,
  }
}
const generating = (state = review()) =>
  run([{ type: "GENERATE_REQUESTED", recordingId: RECORDING, revision: state.revision }], state)
function generated(state = generating(), draft = draftOf()) {
  return run(
    [{ type: "GENERATED", recordingId: RECORDING, draft, provenance: provenance(state) }],
    state
  )
}

describe("the way through", () => {
  it("goes from setup to a saved skill", () => {
    let state = generated()
    expect(state.phase).toBe("draft")
    state = run([{ type: "SAVE_REQUESTED" }], state)
    expect(state.phase).toBe("saving")
    const linked = draftOf({ content: "## Steps\n1. First\n\n   ![1](assets/a.png)" })
    state = run(
      [{ type: "SAVED", recordingId: RECORDING, skillId: "skill-1", draft: linked }],
      state
    )
    expect(state).toMatchObject({ phase: "saved", savedSkillId: "skill-1", draft: linked })
    state = run(
      [
        { type: "TRIAL_STARTED", recordingId: RECORDING, sessionId: "session-1" },
        { type: "TRIAL_CONFIRMED", recordingId: RECORDING },
      ],
      state
    )
    expect(state).toMatchObject({ trialSessionId: "session-1", trialConfirmed: true })
  })

  it("does not have an action its phase does not have", () => {
    const refused: [RecorderSnapshot, RecorderEvent][] = [
      [INITIAL_SNAPSHOT, { type: "PREFLIGHT_START" }],
      [run(OPENED), { type: "STOP_REQUESTED" }],
      [review(), { type: "SAVE_REQUESTED" }],
      [live(), { type: "EDIT_STEPS", edits: { bySeq: {}, manual: [] } }],
      [generating(), { type: "DRAFT_EDITED", patch: { name: "x" } }],
      [generated(), { type: "MERGE_CANDIDATE", draft: draftOf() }],
    ]
    for (const [state, event] of refused) expect(reduceRecorder(state, event)).toBeNull()
  })

  it("treats OPEN as a return to whatever is in flight, never a second recording", () => {
    const state = live()
    expect(reduceRecorder(state, { type: "OPEN", source: "palette" })).toBe(state)
    expect(run(OPENED).phase).toBe("setup")
  })
})

describe("the check before a recording", () => {
  it("comes back to setup when it was only a check, so Start still works", () => {
    const checked = run([
      ...OPENED,
      { type: "PREFLIGHT_START" },
      { type: "PREFLIGHT_OK", recordingId: null, report: preflightReport() },
    ])
    expect(checked.phase).toBe("setup")
    expect(checked.preflight?.ready).toBe(true)
    expect(reduceRecorder(checked, { type: "PREFLIGHT_START", startAs: RECORDING })).not.toBeNull()
  })

  it("goes on to the start when it was one", () => {
    expect(run(STARTING)).toMatchObject({ phase: "starting", recordingId: RECORDING })
  })

  it("does not start what was closed while it ran", () => {
    const closed = run([
      ...OPENED,
      { type: "PREFLIGHT_START", startAs: RECORDING },
      { type: "CLOSE" },
      ...OPENED,
      { type: "PREFLIGHT_START", startAs: OTHER_RECORDING },
    ])
    const late: RecorderEvent = {
      type: "PREFLIGHT_OK",
      recordingId: RECORDING,
      report: preflightReport(),
    }
    expect(reduceRecorder(closed, late)).toBeNull()
  })

  it("keeps the report of a failed check, and shows the reason of a failed start alone", () => {
    const blocked = run([
      ...OPENED,
      { type: "PREFLIGHT_START" },
      {
        type: "PREFLIGHT_FAIL",
        recordingId: null,
        report: preflightReport({ ready: false, blockers: ["pluginDisabled"] }),
        error: { code: "pluginDisabled" },
      },
    ])
    expect(blocked).toMatchObject({ phase: "setup", preflight: { ready: false } })
    const rejected = run([
      ...STARTING,
      { type: "PREFLIGHT_FAIL", recordingId: RECORDING, error: { code: "startFailed" } },
    ])
    expect(rejected).toMatchObject({
      phase: "setup",
      recordingId: null,
      preflight: null,
      error: { code: "startFailed" },
    })
  })
})

describe("answers for another recording", () => {
  /** B is running; every answer is A's. */
  const running = live()
  const a = OTHER_RECORDING

  it.each<RecorderEvent>([
    { type: "STEP", recordingId: a, step: step(9) },
    { type: "UNDONE", recordingId: a, seq: 1 },
    { type: "PAUSE", recordingId: a },
    { type: "USAGE", recordingId: a, usage: [] },
    { type: "STOPPED", recordingId: a, capture: capture() },
    { type: "INTERRUPT", recordingId: a, reason: "killSwitch" },
  ])("a late $type changes nothing", (event) => {
    expect(reduceRecorder(running, event)).toBeNull()
  })

  it("a late draft, failure or save changes nothing either", () => {
    const inFlight = generating()
    expect(
      reduceRecorder(inFlight, {
        type: "GENERATED",
        recordingId: a,
        draft: draftOf(),
        provenance: provenance(inFlight),
      })
    ).toBeNull()
    expect(
      reduceRecorder(inFlight, { type: "GENERATE_FAILED", recordingId: a, error: { code: "x" } })
    ).toBeNull()
    const saving = run([{ type: "SAVE_REQUESTED" }], generated())
    expect(
      reduceRecorder(saving, { type: "SAVED", recordingId: a, skillId: "s", draft: draftOf() })
    ).toBeNull()
  })
})

describe("while recording", () => {
  it("replaces a step that came again as a double click", () => {
    const state = run(
      [
        { type: "STEP", recordingId: RECORDING, step: step(1) },
        { type: "STEP", recordingId: RECORDING, step: step(2) },
        { type: "STEP", recordingId: RECORDING, step: step(1, { clickCount: 2 }) },
      ],
      live()
    )
    expect(state.steps.map((view) => [view.seq, view.captured?.clickCount])).toEqual([
      [1, 2],
      [2, undefined],
    ])
  })

  it("counts an action out of scope without making it a step", () => {
    const state = run(
      [{ type: "STEP", recordingId: RECORDING, step: step(1, { kind: "outOfScope" }) }],
      live()
    )
    expect(state).toMatchObject({ ignoredCount: 1, steps: [], capturedSteps: [] })
  })

  it("takes the steps that were on their way when it was paused or stopped", () => {
    for (const event of [
      { type: "PAUSE", recordingId: RECORDING },
      { type: "STOP_REQUESTED" },
    ] satisfies RecorderEvent[]) {
      const state = run([event, { type: "STEP", recordingId: RECORDING, step: step(1) }], live())
      expect(state.steps).toHaveLength(1)
    }
  })

  it("drops the undone step and resumes after a pause", () => {
    const state = run(
      [
        { type: "STEP", recordingId: RECORDING, step: step(1) },
        { type: "PAUSE", recordingId: RECORDING },
        { type: "UNDONE", recordingId: RECORDING, seq: 1 },
        { type: "RESUME", recordingId: RECORDING },
      ],
      live()
    )
    expect(state).toMatchObject({ phase: "recording", steps: [] })
  })

  it("keeps what it knows about one limit when it hears about another", () => {
    const steps = { kind: "steps" as const, used: 400, limit: 500 }
    const time = { kind: "duration" as const, used: 80, limit: 100 }
    const state = run(
      [
        { type: "USAGE", recordingId: RECORDING, usage: [steps] },
        { type: "USAGE", recordingId: RECORDING, usage: [time] },
        { type: "USAGE", recordingId: RECORDING, usage: [{ ...steps, used: 450 }] },
      ],
      live()
    )
    expect(state.usage).toEqual([time, { ...steps, used: 450 }])
  })

  it("believes the bundle, not the steps it happened to see", () => {
    const state = run(
      [
        { type: "STEP", recordingId: RECORDING, step: step(1) },
        { type: "STOP_REQUESTED" },
        {
          type: "STOPPED",
          recordingId: RECORDING,
          capture: { ...capture([step(1), typed(2, "March", "Month")]), ignoredCount: 3 },
        },
      ],
      live()
    )
    expect(state).toMatchObject({
      phase: "review",
      bundleId: RECORDING,
      bundleBytes: 4096,
      ignoredCount: 3,
      inputVariables: [{ name: "month", confirmed: false }],
    })
    expect(state.steps).toHaveLength(2)
  })
})

describe("a recording that ended by itself", () => {
  const interrupted = (steps?: RecordedStep[]) =>
    run(
      [
        {
          type: "INTERRUPT",
          recordingId: RECORDING,
          reason: "killSwitch",
          capture: capture(steps),
        },
      ],
      live()
    )

  it("can be reviewed whatever the reason was, with its inputs", () => {
    const state = interrupted([typed(1, "March", "Month")])
    expect(state).toMatchObject({ phase: "interrupted", interrupt: "killSwitch" })
    expect(run([{ type: "REVIEW_INTERRUPTED" }], state)).toMatchObject({
      phase: "review",
      interrupt: null,
      bundleBytes: 4096,
      inputVariables: [{ name: "month" }],
    })
  })

  it("has nothing to review when nothing was captured", () => {
    expect(reduceRecorder(interrupted([]), { type: "REVIEW_INTERRUPTED" })).toBeNull()
  })

  it("keeps the steps it saw when the bundle cannot be read", () => {
    const state = run(
      [
        { type: "STEP", recordingId: RECORDING, step: step(1) },
        { type: "INTERRUPT", recordingId: RECORDING, reason: "nativeFailure" },
      ],
      live()
    )
    expect(state.steps).toHaveLength(1)
  })

  it("says why only once, and never about work that is not a session", () => {
    const again: RecorderEvent = {
      type: "INTERRUPT",
      recordingId: RECORDING,
      reason: "nativeFailure",
    }
    for (const state of [interrupted(), review(), generated()]) {
      expect(reduceRecorder(state, again)).toBeNull()
    }
  })
})

describe("what stands in the way of generating", () => {
  const request = (state: RecorderSnapshot): RecorderEvent => ({
    type: "GENERATE_REQUESTED",
    recordingId: RECORDING,
    revision: state.revision,
  })

  it("is an input nobody decided", () => {
    const state = review([typed(1, "March")])
    expect(reduceRecorder(state, request(state))).toBeNull()
    const decided = run(
      [
        {
          type: "EDIT_STEPS",
          edits: decideVariable(state.edits, state.inputVariables[0]),
        },
      ],
      state
    )
    expect(reduceRecorder(decided, request(decided))?.phase).toBe("generating")
  })

  it("is a step nobody could describe", () => {
    const state = review([step(1), step(2, { element: undefined })])
    expect(reduceRecorder(state, request(state))).toBeNull()
    const described = run(
      [{ type: "EDIT_STEPS", edits: setStepEdit(state.edits, 2, { intent: "Save" }) }],
      state
    )
    expect(reduceRecorder(described, request(described))?.phase).toBe("generating")
  })

  it("is a timeline that is not the one that was shown", () => {
    const state = review()
    const shown = request(state)
    const edited = run(
      [{ type: "EDIT_STEPS", edits: setStepEdit(state.edits, 1, { intent: "x" }) }],
      state
    )
    expect(reduceRecorder(edited, shown)).toBeNull()
  })
})

describe("a decision about an input", () => {
  it("goes with an excluded step and comes back with it", () => {
    const state = review([typed(1, "March", "Month"), step(2)])
    const decided = decideVariable(state.edits, state.inputVariables[0], { name: "period" })
    const excluded = run([{ type: "EDIT_STEPS", edits: excludeStep(decided, 1) }], state)
    expect(excluded.inputVariables).toEqual([])
    const restored = run([{ type: "EDIT_STEPS", edits: decided }], excluded)
    expect(restored.inputVariables).toMatchObject([{ name: "period", confirmed: true }])
  })
})

describe("a draft and its timeline", () => {
  const edit = (state: RecorderSnapshot): RecorderEvent => ({
    type: "EDIT_STEPS",
    edits: insertManualStep(state.edits, 1, "Wait"),
  })

  it("is stale once the timeline reads differently", () => {
    const state = generated()
    expect(draftIsStale(state)).toBe(false)
    expect(draftIsStale(run([edit(state)], state))).toBe(true)
  })

  it("is stale from the start when the timeline changed while it was written", () => {
    const inFlight = generating()
    const edited = run([edit(inFlight)], inFlight)
    const late = run(
      [
        {
          type: "GENERATED",
          recordingId: RECORDING,
          draft: draftOf(),
          provenance: provenance(inFlight),
        },
      ],
      edited
    )
    expect(draftIsStale(late)).toBe(true)
  })

  it("does not go stale because a screenshot was picked", () => {
    const state = generated()
    const picked = run(
      [
        {
          type: "EDIT_STEPS",
          edits: setStepEdit(state.edits, 1, { screenshotSelected: false }),
        },
      ],
      state
    )
    expect(draftIsStale(picked)).toBe(false)
  })

  it("is never overwritten by a second one", () => {
    const mine = run([{ type: "DRAFT_EDITED", patch: { name: "Mine" } }], generated())
    const again = generated(generating(mine), draftOf({ name: "Theirs" }))
    expect(again.draft?.name).toBe("Mine")
    expect(again.candidateDraft?.name).toBe("Theirs")
    expect(run([{ type: "DISCARD_CANDIDATE" }], again)).toMatchObject({
      draft: { name: "Mine" },
      candidateDraft: null,
      candidateGeneration: null,
    })
  })

  it("answers for the timeline of the version that was merged into it", () => {
    const state = generated()
    const edited = run([edit(state)], state)
    const candidate = generated(generating(edited), draftOf({ name: "New" }))
    expect(draftIsStale(candidate)).toBe(true)
    const merged = run([{ type: "MERGE_CANDIDATE", draft: draftOf({ name: "New" }) }], candidate)
    expect(draftIsStale(merged)).toBe(false)
    expect(merged.candidateDraft).toBeNull()
  })

  it("survives a regeneration that failed, and the reason stays in view", () => {
    const failed = run(
      [
        {
          type: "GENERATE_FAILED",
          recordingId: RECORDING,
          error: { code: "generationFailed" },
        },
      ],
      generating(generated())
    )
    expect(failed).toMatchObject({ phase: "draft", draft: { name: "Export invoices" } })
    const first = run(
      [
        {
          type: "GENERATE_FAILED",
          recordingId: RECORDING,
          error: { code: "generationFailed" },
        },
      ],
      generating()
    )
    expect(first.phase).toBe("review")
    expect([currentStage(failed), currentStage(first)]).toEqual(["generate", "generate"])
  })

  it("survives a save that failed, and stays where Save is", () => {
    const failed = run(
      [
        { type: "SAVE_REQUESTED" },
        { type: "SAVE_FAILED", recordingId: RECORDING, error: { code: "saveFailed" } },
      ],
      generated()
    )
    expect(failed).toMatchObject({ phase: "draft", error: { code: "saveFailed" } })
    expect(currentStage(failed)).toBe("save")
  })
})

describe("the tools a draft asks for", () => {
  const withTools = () => generated(generating(), draftOf({ allowedTools: ["Read"] }))

  it("wait, as saving does, while the timeline still has open points", () => {
    const emptied = run(
      [{ type: "EDIT_STEPS", edits: excludeStep(EMPTY_STEP_EDITS, 1) }],
      generated(generating(review([step(1)])))
    )
    expect(reduceRecorder(emptied, { type: "SAVE_REQUESTED" })).toBeNull()
    const restored = run([{ type: "EDIT_STEPS", edits: EMPTY_STEP_EDITS }], emptied)
    expect(reduceRecorder(restored, { type: "SAVE_REQUESTED" })?.phase).toBe("saving")
  })

  it("have to be confirmed before it can be saved", () => {
    const state = withTools()
    expect(toolsNeedConfirmation(state)).toBe(true)
    expect(reduceRecorder(state, { type: "SAVE_REQUESTED" })).toBeNull()
    const confirmed = run([{ type: "TOOLS_CONFIRMED" }], state)
    expect(reduceRecorder(confirmed, { type: "SAVE_REQUESTED" })?.phase).toBe("saving")
  })

  it("have to be confirmed again when a merge changes them", () => {
    const confirmed = run([{ type: "TOOLS_CONFIRMED" }], withTools())
    const merge = (allowedTools: string[]) =>
      run(
        [{ type: "MERGE_CANDIDATE", draft: draftOf({ allowedTools }) }],
        generated(generating(confirmed), draftOf({ allowedTools }))
      )
    expect(toolsNeedConfirmation(merge(["Read"]))).toBe(false)
    expect(toolsNeedConfirmation(merge(["Read", "Bash"]))).toBe(true)
  })

  it("are not asked about when there are none", () => {
    expect(toolsNeedConfirmation(generated())).toBe(false)
  })
})

describe("stages", () => {
  const show = (stage: (typeof STAGES)[number]): RecorderEvent => ({ type: "SHOW_STAGE", stage })

  it("follow the phase", () => {
    const of = (phase: RecorderPhase) => stageForPhase(phase)
    expect((["idle", "setup", "preflight", "starting"] as const).map(of)).toEqual(
      Array(4).fill("setup")
    )
    expect((["recording", "paused", "stopping", "interrupted"] as const).map(of)).toEqual(
      Array(4).fill("recording")
    )
    expect((["review", "generating", "draft", "saving", "saved"] as const).map(of)).toEqual([
      "review",
      "generate",
      "generate",
      "save",
      "save",
    ])
  })

  it("can be gone back to while there is something to see on them", () => {
    expect(viewableStages(live())).toEqual(["recording"])
    expect(viewableStages(review([step(1, { element: undefined })]))).toEqual(["review"])
    expect(viewableStages(review())).toEqual(["review", "generate"])
    expect(viewableStages(generated())).toEqual(["review", "generate", "save"])
    const emptied = run(
      [{ type: "EDIT_STEPS", edits: excludeStep(EMPTY_STEP_EDITS, 1) }],
      generated(generating(review([step(1)])))
    )
    expect(viewableStages(emptied)).toEqual(["review", "generate"])
    expect(viewableStages(generated(generating(), draftOf({ allowedTools: ["Read"] })))).toEqual([
      "review",
      "generate",
    ])
    expect(reduceRecorder(review(), show("save"))).toBeNull()
  })

  it("stay where the user is until the work moves on", () => {
    const reviewing = run([show("review")], generating())
    const done = run(
      [
        {
          type: "GENERATED",
          recordingId: RECORDING,
          draft: draftOf(),
          provenance: provenance(reviewing),
        },
      ],
      reviewing
    )
    expect(currentStage(done)).toBe("review")
    const saving = run([show("save"), { type: "SAVE_REQUESTED" }], done)
    expect(saving.viewStage).toBeNull()
    expect(currentStage(saving)).toBe("save")
  })
})

describe("closing", () => {
  it("leaves nothing of the recording for the next one", () => {
    const state = run(
      [{ type: "TOOLS_CONFIRMED" }, { type: "SHOW_STAGE", stage: "save" }, { type: "CLOSE" }],
      generated()
    )
    expect(state).toEqual(INITIAL_SNAPSHOT)
  })

  it("is refused while something is still going on, which the Sheet only hides", () => {
    const busy = [
      run(STARTING),
      live(),
      generating(),
      run([{ type: "SAVE_REQUESTED" }], generated()),
    ]
    for (const state of busy) {
      expect(sheetDismissKeepsSession(state.phase)).toBe(true)
      expect(reduceRecorder(state, { type: "CLOSE" })).toBeNull()
    }
    for (const phase of ["setup", "preflight", "review", "draft", "saved"] as const) {
      expect(sheetDismissKeepsSession(phase)).toBe(false)
    }
  })

  it("is the only way another recording gets the panel", () => {
    const snapshot = review()
    expect(reduceRecorder(live(), { type: "REATTACH", snapshot })).toBeNull()
    expect(reduceRecorder(INITIAL_SNAPSHOT, { type: "REATTACH", snapshot })).toBe(snapshot)
  })
})
