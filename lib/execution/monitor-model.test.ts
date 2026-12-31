import {
  buildExecutionMonitorModel,
  countRunningRows,
  countExecutionRowsByKind,
  elapsedPartsFrom,
  executionRowFilterKind,
  EXECUTION_FILTER_KINDS,
  brokerLegRow,
  brokerLegStandIns,
  journalRunRow,
  mapRunStatus,
  mapExecStatus,
  supersededTeamRunIds,
} from "./monitor-model"
import type { UnifiedExecutionRow } from "./monitor-model"
import type { ExecutionLegSnapshot } from "./types"
import type { WorkflowRunRow } from "@cognia/plugin-contract/types/workflow/visual"
import type { TaskExecution } from "@/types/scheduler"
import type { ExecutionRun, RunControlAction } from "@cognia/plugin-contract/types/execution/run"

const leg = (o: Partial<ExecutionLegSnapshot> = {}): ExecutionLegSnapshot => ({
  id: "leg1",
  kind: "connector",
  resource: "ai-turn",
  label: "WeCom reply",
  weight: 1,
  exempt: false,
  state: "running",
  startedAt: 1000,
  cancelled: false,
  ...o,
})

const run = (o: Partial<WorkflowRunRow> = {}): WorkflowRunRow =>
  ({
    id: "run1",
    workflowId: "wf1",
    status: "running",
    triggerKind: "trigger.manual",
    triggerPayload: {},
    startedAt: 2000,
    workflowSnapshot: { name: "Nightly digest" },
    ...o,
  }) as WorkflowRunRow

const exec = (o: Partial<TaskExecution> = {}): TaskExecution =>
  ({
    id: "ex1",
    taskId: "task1",
    taskName: "Backup",
    taskType: "backup",
    status: "running",
    retryAttempt: 0,
    startedAt: new Date(3000),
    logs: [],
    ...o,
  }) as TaskExecution

describe("buildExecutionMonitorModel", () => {
  it("merges all three sources, newest first", () => {
    const rows = buildExecutionMonitorModel({
      brokerLegs: [leg()],
      workflowRuns: [run()],
      schedulerExecutions: [exec()],
    })
    expect(rows.map((r) => r.source)).toEqual(["scheduled", "workflow", "broker"])
    expect(rows.map((r) => r.rowId)).toEqual(["scheduled:ex1", "workflow:run1", "broker:leg1"])
  })

  it("shows a schedule's own turn once, as the run", () => {
    const executionRun: ExecutionRun = {
      id: "execution:attempt-1",
      kind: "agent-turn",
      sourceId: "ex1",
      title: "Board task",
      status: "running",
      currentRevision: 1,
      startedAt: 1,
      updatedAt: 1,
    }
    const rows = buildExecutionMonitorModel({
      brokerLegs: [],
      workflowRuns: [],
      schedulerExecutions: [exec(), exec({ id: "ex2" })],
      executionRuns: [executionRun],
    })
    expect(rows.map((row) => row.runId ?? row.rowId).sort()).toEqual([
      "execution:attempt-1",
      "scheduled:ex2",
    ])
  })

  it("uses canonical journal rows and suppresses matching legacy workflow rows", () => {
    const executionRun: ExecutionRun = {
      id: "execution:workflow:run1",
      kind: "workflow",
      sourceId: "run1",
      title: "Canonical workflow",
      status: "running",
      currentRevision: 1,
      startedAt: 2500,
      updatedAt: 2500,
    }
    const rows = buildExecutionMonitorModel({
      brokerLegs: [],
      executionRuns: [executionRun],
      workflowRuns: [run()],
    })
    expect(rows).toEqual([
      expect.objectContaining({
        rowId: "journal:execution:workflow:run1",
        source: "journal",
        label: "Canonical workflow",
      }),
    ])
  })

  it("collapses a legacy team row onto the canonical one", () => {
    // Two writers created a row for the same team run under two conventions:
    // `execution:team:<runId>` with `sourceId: <runId>`, and the bare
    // `<runId>` with `sourceId: <teamId>`. Journal rows are only deduped
    // against workflow / scheduler rows, never against each other, so the
    // cockpit listed the run twice. The second copy carried no `sessionId`,
    // so its coordination tab read "unavailable".
    const canonical: ExecutionRun = {
      id: "execution:team:run_team_1",
      kind: "team",
      sourceId: "run_team_1",
      sessionId: "session-1",
      title: "Ship the thing",
      status: "running",
      currentRevision: 0,
      startedAt: 3000,
      updatedAt: 3000,
    }
    const legacy: ExecutionRun = {
      id: "run_team_1",
      kind: "team",
      sourceId: "team-9",
      title: "Agent team run",
      status: "queued",
      currentRevision: 0,
      startedAt: 2900,
      updatedAt: 2900,
    }
    const rows = buildExecutionMonitorModel({
      brokerLegs: [],
      executionRuns: [canonical, legacy],
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      rowId: "journal:execution:team:run_team_1",
      sessionId: "session-1",
    })
  })

  it("leaves two genuinely different team runs alone", () => {
    const runs: ExecutionRun[] = ["a", "b"].map((n) => ({
      id: `execution:team:run_team_${n}`,
      kind: "team",
      sourceId: `run_team_${n}`,
      title: `Run ${n}`,
      status: "running",
      currentRevision: 0,
      startedAt: 3000,
      updatedAt: 3000,
    }))
    expect(supersededTeamRunIds(runs).size).toBe(0)
    expect(buildExecutionMonitorModel({ brokerLegs: [], executionRuns: runs })).toHaveLength(2)
  })

  it("keeps a team run that names itself as its own source", () => {
    // No row is its own legacy copy. Collapsing on a bare `sourceIds.has(id)`
    // did exactly that to a row with `sourceId === id`, and the run vanished
    // from the cockpit rather than being deduped against anything.
    const selfReferencing: ExecutionRun = {
      id: "run_team_self",
      kind: "team",
      sourceId: "run_team_self",
      title: "Self-sourced team run",
      status: "running",
      currentRevision: 0,
      startedAt: 3000,
      updatedAt: 3000,
    }
    expect(supersededTeamRunIds([selfReferencing]).size).toBe(0)
    const rows = buildExecutionMonitorModel({ brokerLegs: [], executionRuns: [selfReferencing] })
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ rowId: "journal:run_team_self", kind: "team" })
  })

  it("still collapses a legacy/canonical pair once a self-sourced run is in the list", () => {
    const canonical: ExecutionRun = {
      id: "execution:team:run_team_1",
      kind: "team",
      sourceId: "run_team_1",
      sessionId: "session-1",
      title: "Ship the thing",
      status: "running",
      currentRevision: 0,
      startedAt: 3000,
      updatedAt: 3000,
    }
    const legacy: ExecutionRun = {
      id: "run_team_1",
      kind: "team",
      sourceId: "team-9",
      title: "Agent team run",
      status: "queued",
      currentRevision: 0,
      startedAt: 2900,
      updatedAt: 2900,
    }
    const selfReferencing: ExecutionRun = {
      id: "run_team_self",
      kind: "team",
      sourceId: "run_team_self",
      title: "Self-sourced team run",
      status: "running",
      currentRevision: 0,
      startedAt: 2800,
      updatedAt: 2800,
    }
    expect(supersededTeamRunIds([canonical, legacy, selfReferencing])).toEqual(
      new Set(["run_team_1"])
    )
    const rows = buildExecutionMonitorModel({
      brokerLegs: [],
      executionRuns: [canonical, legacy, selfReferencing],
    })
    expect(rows.map((row) => row.rowId).sort()).toEqual([
      "journal:execution:team:run_team_1",
      "journal:run_team_self",
    ])
  })

  it("keeps the cancellable broker projection when it matches a canonical live run", () => {
    const executionRun: ExecutionRun = {
      id: "execution:agent:session-1:turn-1",
      kind: "agent-turn",
      sourceId: "turn-1",
      sessionId: "session-1",
      title: "Canonical chat",
      status: "running",
      currentRevision: 1,
      startedAt: 1000,
      updatedAt: 1000,
    }

    const rows = buildExecutionMonitorModel({
      brokerLegs: [leg({ id: "leg-chat", kind: "chat", sessionId: "session-1" })],
      executionRuns: [executionRun],
    })

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      rowId: "broker:leg-chat",
      source: "broker",
      cancellable: true,
    })
  })

  describe("a live row keeps the controls of the run it stands for (O10)", () => {
    const snapshot = (allowedActions: RunControlAction[], over: Record<string, unknown> = {}) =>
      ({ allowedActions, progress: { trustworthy: false }, ...over }) as never
    const turn = (o: Partial<ExecutionRun> = {}): ExecutionRun => ({
      id: "run:session-1:1",
      kind: "agent-turn",
      sourceId: "run:session-1:1",
      sessionId: "session-1",
      title: "Chat run",
      status: "running",
      currentRevision: 1,
      startedAt: 900,
      updatedAt: 1000,
      latestSnapshot: snapshot(["stop", "steer", "open_details"]),
      ...o,
    })
    const chat = leg({
      id: "leg-chat",
      kind: "chat",
      label: "Fix the build",
      sessionId: "session-1",
    })
    /** As the chat send asks for it: the lease names the turn's run. */
    const named = { ...chat, runId: "run:session-1:1" }
    const model = (brokerLegs: ExecutionLegSnapshot[], executionRuns: ExecutionRun[]) =>
      buildExecutionMonitorModel({ brokerLegs, executionRuns })

    it("running: shows the conversation's name and the run's id and verbs in one row", () => {
      const rows = model([named], [turn()])
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        rowId: "broker:leg-chat",
        source: "broker",
        label: "Fix the build",
        kind: "chat",
        legId: "leg-chat",
        cancellable: true,
        runId: "run:session-1:1",
        allowedActions: ["stop", "steer", "open_details"],
      })
    })

    it("read-only: offers no more than the run does", () => {
      const [row] = model([chat], [turn({ latestSnapshot: snapshot(["open_details"]) })])
      expect(row).toMatchObject({ runId: "run:session-1:1", allowedActions: ["open_details"] })
    })

    it("disconnected: the run's own row takes over with the same id and verbs", () => {
      const [live] = model([named], [turn()])
      const [after] = model([], [turn()])
      expect(after).toMatchObject({ source: "journal", cancellable: false })
      expect([after.runId, after.allowedActions]).toEqual([live.runId, live.allowedActions])
    })

    it("recovering: a parked turn keeps a row of its own beside the turn running now", () => {
      const parked = turn({
        id: "run:session-1:0",
        sourceId: "run:session-1:0",
        status: "recovery_required",
        startedAt: 100,
        latestSnapshot: snapshot(["resume", "stop"]),
      })
      const rows = model([chat], [parked, turn()])
      expect(rows.map((row) => [row.rowId, row.runId, row.allowedActions])).toEqual([
        ["broker:leg-chat", "run:session-1:1", ["stop", "steer", "open_details"]],
        ["journal:run:session-1:0", "run:session-1:0", ["resume", "stop"]],
      ])
    })

    it("has neither a run nor verbs when nothing recorded the turn", () => {
      const [row] = model([chat], [turn({ sessionId: "another" })]).filter(
        (candidate) => candidate.source === "broker"
      )
      expect(row).not.toHaveProperty("runId")
      expect(row).not.toHaveProperty("allowedActions")
    })

    it("does not hand a room's turn the controls of the Squad that runs beside it", () => {
      const squad = turn({
        id: "execution:team:r1",
        kind: "team",
        sourceId: "r1",
        title: "Ship it",
        latestSnapshot: snapshot(["pause", "stop"], { teamId: "squad-1" }),
      })
      const rows = model(
        [leg({ id: "leg-room", kind: "team", label: "Room", sessionId: "session-1" })],
        [squad]
      )
      const room = rows.find((row) => row.rowId === "broker:leg-room")
      expect(room).not.toHaveProperty("allowedActions")
      expect(rows.find((row) => row.runId === "execution:team:r1")).toMatchObject({
        source: "journal",
        teamId: "squad-1",
        allowedActions: ["pause", "stop"],
      })
    })

    it("addresses a run by its own id when the leg names it by the engine's", () => {
      const plan = turn({
        id: "execution:plan:p1",
        kind: "plan",
        sourceId: "p1",
        latestSnapshot: snapshot(["stop"]),
      })
      const legs = ["a", "b"].map((id) => leg({ id, kind: "workflow-step", runId: "p1" }))
      const rows = model(legs, [plan])
      expect(rows).toHaveLength(2)
      expect(rows.filter((row) => row.allowedActions).map((row) => row.runId)).toEqual([
        "execution:plan:p1",
      ])
    })

    it("does not lend a turn that has no run yet the controls of another turn", () => {
      const other = turn({ id: "run:elsewhere", sourceId: "run:elsewhere" })
      const parked = turn({ id: "run:parked", sourceId: "run:parked", status: "recovery_required" })
      const waiting = { ...named, state: "queued" as const }
      const rows = model([waiting], [other, parked])
      expect(rows.map((row) => [row.source, row.runId, Boolean(row.allowedActions)])).toEqual([
        ["broker", "run:session-1:1", false],
        ["journal", "run:elsewhere", true],
        ["journal", "run:parked", true],
      ])
    })

    it("keeps saying what asked for the turn", () => {
      const [row] = model([{ ...named, kind: "pet" }], [turn()])
      expect(row).toMatchObject({ kind: "pet", allowedActions: ["stop", "steer", "open_details"] })
    })
  })

  it("maps broker leg state + cancelled into a unified status", () => {
    const [running] = buildExecutionMonitorModel({ brokerLegs: [leg()] })
    expect(running.status).toBe("running")
    expect(running.cancellable).toBe(true)
    expect(running.legId).toBe("leg1")

    const [queued] = buildExecutionMonitorModel({ brokerLegs: [leg({ state: "queued" })] })
    expect(queued.status).toBe("queued")

    const [cancelled] = buildExecutionMonitorModel({ brokerLegs: [leg({ cancelled: true })] })
    expect(cancelled.status).toBe("cancelled")
    expect(cancelled.cancellable).toBe(false)
  })

  it("keeps only active workflow runs", () => {
    const rows = buildExecutionMonitorModel({
      brokerLegs: [],
      workflowRuns: [
        run({ id: "a", status: "running" }),
        run({ id: "b", status: "succeeded" }),
        run({ id: "c", status: "paused" }),
        run({ id: "d", status: "failed" }),
      ],
    })
    expect(rows.map((r) => r.nativeId).sort()).toEqual(["a", "c"])
    expect(rows.find((r) => r.nativeId === "c")?.status).toBe("waiting")
  })

  it("keeps only active scheduler executions and derives the label/kind", () => {
    const rows = buildExecutionMonitorModel({
      brokerLegs: [],
      schedulerExecutions: [
        exec({ id: "a", status: "running", taskName: "Sync", taskType: "sync" }),
        exec({ id: "b", status: "completed" }),
        exec({ id: "c", status: "pending" }),
      ],
    })
    expect(rows.map((r) => r.nativeId).sort()).toEqual(["a", "c"])
    const a = rows.find((r) => r.nativeId === "a")!
    expect(a.label).toBe("Sync")
    expect(a.kind).toBe("sync")
    expect(rows.find((r) => r.nativeId === "c")?.status).toBe("queued")
  })

  it("derives the workflow label from title → snapshot name → id", () => {
    const titled = buildExecutionMonitorModel({
      brokerLegs: [],
      workflowRuns: [run({ title: "T" })],
    })
    expect(titled[0].label).toBe("T")
    const named = buildExecutionMonitorModel({ brokerLegs: [], workflowRuns: [run()] })
    expect(named[0].label).toBe("Nightly digest")
    const bare = buildExecutionMonitorModel({
      brokerLegs: [],
      workflowRuns: [run({ title: undefined, workflowSnapshot: undefined as never })],
    })
    expect(bare[0].label).toBe("wf1")
  })

  it("filters by project (scoped rows must match; unscoped rows always shown)", () => {
    const rows = buildExecutionMonitorModel({
      brokerLegs: [
        leg({ id: "mine", projectId: "p1" }),
        leg({ id: "theirs", projectId: "p2" }),
        leg({ id: "global", projectId: undefined }),
      ],
      workflowRuns: [
        run({ id: "wfMine", projectId: "p1" }),
        run({ id: "wfOther", projectId: "p2" }),
      ],
      projectId: "p1",
    })
    const ids = rows.map((r) => r.nativeId).sort()
    expect(ids).toEqual(["global", "mine", "wfMine"])
  })

  it("handles a numeric startedAt on scheduler executions", () => {
    const rows = buildExecutionMonitorModel({
      brokerLegs: [],
      schedulerExecutions: [exec({ startedAt: 4242 as unknown as Date })],
    })
    expect(rows[0].startedAt).toBe(4242)
  })

  it("countRunningRows counts only running rows", () => {
    const rows = buildExecutionMonitorModel({
      brokerLegs: [leg({ id: "r", state: "running" }), leg({ id: "q", state: "queued" })],
    })
    expect(countRunningRows(rows)).toBe(1)
  })

  it("returns an empty list when no sources have rows", () => {
    expect(buildExecutionMonitorModel({ brokerLegs: [] })).toEqual([])
  })

  it("mapRunStatus covers every RunStatus", () => {
    expect(mapRunStatus("running")).toBe("running")
    expect(mapRunStatus("pending")).toBe("queued")
    expect(mapRunStatus("waiting")).toBe("waiting")
    expect(mapRunStatus("paused")).toBe("waiting")
    expect(mapRunStatus("succeeded")).toBe("done")
    expect(mapRunStatus("failed")).toBe("error")
    expect(mapRunStatus("cancelled")).toBe("cancelled")
  })

  it("mapExecStatus covers every TaskExecutionStatus", () => {
    expect(mapExecStatus("running")).toBe("running")
    expect(mapExecStatus("pending")).toBe("queued")
    expect(mapExecStatus("completed")).toBe("done")
    expect(mapExecStatus("skipped")).toBe("done")
    expect(mapExecStatus("failed")).toBe("error")
    expect(mapExecStatus("cancelled")).toBe("cancelled")
  })
})

const row = (o: Partial<UnifiedExecutionRow> = {}): UnifiedExecutionRow => ({
  rowId: "broker:leg1",
  source: "broker",
  nativeId: "leg1",
  kind: "connector",
  label: "WeCom reply",
  status: "running",
  startedAt: 1,
  cancellable: true,
  ...o,
})

describe("executionRowFilterKind", () => {
  it("normalizes workflow-run and scheduler rows off their source", () => {
    expect(executionRowFilterKind(row({ source: "workflow", kind: "workflow" }))).toBe("workflow")
    // A scheduler row's display kind is the raw taskType — still filters as "scheduled".
    expect(executionRowFilterKind(row({ source: "scheduled", kind: "backup" }))).toBe("scheduled")
  })

  it("uses the leg kind for broker rows", () => {
    expect(executionRowFilterKind(row({ source: "broker", kind: "team" }))).toBe("team")
    expect(executionRowFilterKind(row({ source: "broker", kind: "workflow-step" }))).toBe(
      "workflow-step"
    )
  })
})

describe("journalRunRow origin", () => {
  const run = (o: Partial<ExecutionRun> = {}): ExecutionRun => ({
    id: "run-1",
    kind: "fusion",
    sourceId: "run-1",
    title: "Summarise the release notes",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
    ...o,
  })

  it("carries who asked, so the cockpit can filter on it", () => {
    const projected = journalRunRow(
      run({ origin: "gateway-api", originActor: { keyId: "key-a", keyName: "CI robot" } })
    )
    expect(projected).toMatchObject({
      kind: "fusion",
      origin: "gateway-api",
      originActorName: "CI robot",
    })
    expect(executionRowFilterKind(projected)).toBe("fusion")
  })

  it("leaves both off a run written before the Run API existed", () => {
    const legacy = journalRunRow(run({ kind: "agent-turn" }))
    expect(legacy.origin).toBeUndefined()
    expect(legacy.originActorName).toBeUndefined()
  })
})

describe("countExecutionRowsByKind", () => {
  it("tallies rows by filterable kind with every kind present", () => {
    const counts = countExecutionRowsByKind([
      row({ rowId: "a", source: "broker", kind: "chat" }),
      row({ rowId: "b", source: "broker", kind: "chat" }),
      row({ rowId: "c", source: "workflow", kind: "workflow" }),
      row({ rowId: "d", source: "scheduled", kind: "backup" }),
    ])
    expect(counts.chat).toBe(2)
    expect(counts.workflow).toBe(1)
    expect(counts.scheduled).toBe(1)
    expect(counts.team).toBe(0)
    // Keyed by exactly the known filter kinds.
    expect(Object.keys(counts).sort()).toEqual([...EXECUTION_FILTER_KINDS].sort())
  })
})

describe("elapsedPartsFrom", () => {
  it("splits elapsed seconds into h/m/s", () => {
    expect(elapsedPartsFrom(0, 5_000)).toEqual({ hours: 0, minutes: 0, seconds: 5 })
    expect(elapsedPartsFrom(0, 90_000)).toEqual({ hours: 0, minutes: 1, seconds: 30 })
    expect(elapsedPartsFrom(0, 3_661_000)).toEqual({ hours: 1, minutes: 1, seconds: 1 })
  })

  it("clamps negative skew to zero", () => {
    expect(elapsedPartsFrom(10_000, 5_000)).toEqual({ hours: 0, minutes: 0, seconds: 0 })
  })
})

describe("broker legs that stand in for a journal run", () => {
  const journal = (o: Partial<ExecutionRun> = {}): ExecutionRun => ({
    id: "execution:job:candidate",
    kind: "job",
    sourceId: "candidate",
    title: "Attempt 1/2 · agent",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
    parentRunId: "execution:delegation:d1",
    ...o,
  })

  it("matches a leg to the run its lease names exactly, while that run is live", () => {
    const attempt = journal()
    const legs = [
      leg({ id: "exact", kind: "team", runId: attempt.id }),
      leg({ id: "by-source", kind: "team", runId: "candidate" }),
      leg({ id: "none", kind: "team" }),
    ]
    expect([...brokerLegStandIns([attempt], legs).keys()]).toEqual(["exact"])
    expect(brokerLegStandIns([journal({ status: "completed" })], legs).size).toBe(0)
  })

  it("takes that run's kind and parent, so a delegated attempt is not labelled a Squad", () => {
    const attempt = journal()
    const row = brokerLegRow(leg({ id: "exact", kind: "team", runId: attempt.id }), attempt)
    expect(row.kind).toBe(executionRowFilterKind(journalRunRow(attempt)))
    expect(row.parentRunId).toBe("execution:delegation:d1")
    expect(row).toMatchObject({ source: "broker", runId: attempt.id, sourceId: "candidate" })
    expect(brokerLegRow(leg({ kind: "team" })).kind).toBe("team")
  })

  it("files a delegation under its own filter kind, and journal rows keep their parent", () => {
    const group = journal({
      id: "execution:delegation:d1",
      kind: "delegation",
      sourceId: "d1",
      parentRunId: undefined,
    })
    expect(EXECUTION_FILTER_KINDS).toContain("delegation")
    expect(executionRowFilterKind(journalRunRow(group))).toBe("delegation")
    expect(journalRunRow(journal()).parentRunId).toBe("execution:delegation:d1")
    expect(journalRunRow(group)).not.toHaveProperty("parentRunId")
  })
})
