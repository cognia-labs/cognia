import type { CollaborationTask } from "@cognia/agent-orchestration/collaboration-events"

import type {
  RunAttempt,
  RunCollaborationEvent,
  RunCollaborationSource,
} from "@/lib/execution/run-collaboration-source"
import {
  atlasFrame,
  buildAtlas,
  dependencyDepths,
  filterTasks,
  happeningsAbout,
  latestHappenings,
  materialsOf,
  recentLinks,
  relatedTasks,
  settledBranches,
  type AtlasApproval,
} from "./model"

const MEMBERS = [
  { id: "lead", name: "Lead", role: "lead" },
  { id: "fe", name: "Front end", role: "teammate" },
  { id: "rd", name: "Renderer", role: "teammate" },
]

const task = (id: string, patch: Partial<CollaborationTask> = {}): CollaborationTask => ({
  id,
  title: `Task ${id}`,
  dependencies: [],
  status: "pending",
  order: Number(id.replace(/\D/g, "")) || 0,
  ...patch,
})

const attempt = (id: string, patch: Partial<RunAttempt> = {}): RunAttempt => ({
  id,
  taskId: "t1",
  memberId: "fe",
  status: "running",
  attempt: 1,
  tokens: 0,
  createdAt: 0,
  ...patch,
})

type Draft = RunCollaborationEvent extends infer E
  ? E extends RunCollaborationEvent
    ? Omit<E, "sequence">
    : never
  : never

function source(
  events: Draft[],
  patch: Partial<Omit<RunCollaborationSource, "events">> = {}
): RunCollaborationSource {
  return {
    run: {
      id: "run",
      teamId: "team",
      objective: "Fix the export",
      status: "running",
      tokens: 0,
      createdAt: 0,
      startedAt: 1,
      updatedAt: 0,
      ...patch.run,
    },
    events: events.map(
      (event, index) => ({ ...event, sequence: index + 1 }) as RunCollaborationEvent
    ),
    cursor: events.length,
    complete: true,
    attempts: patch.attempts ?? [],
    instructions: [],
    materials: patch.materials ?? [],
    omittedMaterials: 0,
    docks: [],
    ...(patch.board ? { board: patch.board } : {}),
    ...(patch.calls ? { calls: patch.calls } : {}),
  }
}

const plan = (tasks: CollaborationTask[], at = 1): Draft => ({
  kind: "plan_recorded",
  at,
  payload: { reason: "started", tasks, members: MEMBERS },
})
const changed = (
  at: number,
  next: CollaborationTask,
  change: "added" | "updated" | "removed" = "updated"
): Draft => ({ kind: "task_changed", at, payload: { change, task: next, fields: [] } })
const moved = (
  at: number,
  attemptId: string,
  phase: "queued" | "started" | "completed" | "failed" | "paused",
  tokens?: number
): Draft => ({
  kind: "attempt",
  at,
  attemptId,
  phase,
  ...(tokens === undefined ? {} : { tokens }),
})

const state = (frame: ReturnType<typeof atlasFrame>, id: string) =>
  frame.tasks.find((item) => item.id === id)?.state

describe("stages", () => {
  it("are the Lead's names, in order of first use, and a task without one joins its neighbour", () => {
    const atlas = buildAtlas({
      source: source([
        plan([
          task("t1", { stage: "Reproduce" }),
          task("t2", { stage: "Fix", dependencies: ["t1"] }),
          task("t3", { dependencies: ["t2"] }),
        ]),
        changed(5, task("t4", { dependencies: [], order: 4 }), "added"),
      ]),
    })
    expect(atlas.stages.map(({ name, number, taskIds }) => [name, number, taskIds])).toEqual([
      ["Reproduce", 1, ["t1"]],
      ["Fix", 2, ["t2", "t3"]],
      [undefined, 3, ["t4"]],
    ])
  })

  it("fall back to the dependency order when nobody named one", () => {
    const atlas = buildAtlas({
      source: source([
        plan([
          task("t1", { dependencies: ["t2"] }),
          task("t2"),
          task("t3", { dependencies: ["t1"] }),
        ]),
      ]),
    })
    expect(atlas.stages.map(({ id, name, taskIds }) => [id, name, taskIds])).toEqual([
      ["step:0", undefined, ["t2"]],
      ["step:1", undefined, ["t1"]],
      ["step:2", undefined, ["t3"]],
    ])
  })

  it("survive a dependency cycle", () => {
    const depths = dependencyDepths([
      { id: "a", dependencies: ["b"] },
      { id: "b", dependencies: ["a", "gone"] },
    ])
    expect([...depths.keys()].sort()).toEqual(["a", "b"])
  })

  it("keep their place while a task that comes later is still unknown", () => {
    const atlas = buildAtlas({
      source: source([
        plan([task("t1", { stage: "Fix" })]),
        changed(9, task("t2", { stage: "Verify" }), "added"),
      ]),
    })
    const early = atlasFrame(atlas, 2)
    expect(early.stages.map(({ name, total }) => [name, total])).toEqual([
      ["Fix", 1],
      ["Verify", 0],
    ])
  })
})

describe("a frame", () => {
  const attempts = [attempt("a1"), attempt("a2", { taskId: "t2", memberId: "rd" })]
  const run = source(
    [
      plan([task("t1", { assignedTo: "fe" }), task("t2", { dependencies: ["t1"] })]),
      moved(2, "a1", "queued"),
      moved(3, "a1", "started"),
      changed(3, task("t1", { assignedTo: "fe", status: "in_progress" })),
      moved(5, "a1", "failed"),
      moved(6, "a1", "started"),
      moved(8, "a1", "completed", 120),
      changed(8, task("t1", { assignedTo: "fe", status: "completed" })),
      changed(9, task("t2", { dependencies: ["t1"], assignedTo: "fe", status: "claimed" })),
      changed(10, task("t2", { dependencies: ["t1"], assignedTo: "rd", status: "claimed" })),
      moved(11, "a2", "started"),
    ],
    { attempts }
  )
  const atlas = buildAtlas({ source: run })

  it("says how every task stood then, not how it stands now", () => {
    const at = (moment: number) => {
      const frame = atlasFrame(atlas, moment)
      return [state(frame, "t1"), state(frame, "t2")]
    }
    expect(at(1)).toEqual(["ready", "blocked"])
    expect(at(2)).toEqual(["queued", "blocked"])
    expect(at(3)).toEqual(["running", "blocked"])
    expect(at(8)).toEqual(["done", "ready"])
    expect(at(9)).toEqual(["done", "claimed"])
    expect(at(11)).toEqual(["done", "running"])
    expect(atlasFrame(atlas, 3).tasks[1].waitingFor).toEqual(["t1"])
  })

  it("counts tokens as they were reported, and an attempt that reported none as unmeasured", () => {
    expect(atlasFrame(atlas, 3)).toMatchObject({ tokens: 0, unmeasured: 0, open: 1 })
    expect(atlasFrame(atlas, 5)).toMatchObject({ tokens: 0, unmeasured: 1, open: 0 })
    const live = atlasFrame(atlas)
    expect(live).toMatchObject({ tokens: 120, unmeasured: 1, live: true })
    expect(live.tasks[0]).toMatchObject({ tokens: 120, unmeasured: 1, attempts: 2 })
    expect(live.members.find((member) => member.id === "fe")).toMatchObject({ tokens: 120 })
  })

  it("keeps each retry as its own span", () => {
    expect(
      atlasFrame(atlas).spans.map(({ id, startedAt, endedAt, outcome }) => [
        id,
        startedAt,
        endedAt,
        outcome,
      ])
    ).toEqual([
      ["a1:1", 3, 5, "failed"],
      ["a1:2", 6, 8, "completed"],
      ["a2:1", 11, undefined, undefined],
    ])
  })

  it("records a change of owner as a handoff and moves the member to the work", () => {
    expect(atlasFrame(atlas, 9).handoffs).toEqual([])
    const live = atlasFrame(atlas)
    expect(live.handoffs).toMatchObject([{ taskId: "t2", fromId: "fe", toId: "rd", at: 10 }])
    expect(live.members.find((member) => member.id === "rd")).toMatchObject({
      state: "working",
      taskId: "t2",
      stageId: "step:1",
    })
    expect(live.members.find((member) => member.id === "fe")).toMatchObject({
      state: "idle",
      stageId: "step:0",
    })
    expect(atlas.happenings.filter((item) => item.kind === "handoff")).toHaveLength(1)
  })

  it("tells who was asked to take a task, once, while nobody answered", () => {
    const held = { assignedTo: "fe", status: "claimed" }
    const offered = buildAtlas({
      source: source([
        plan([task("t1", held)]),
        changed(2, task("t1", { ...held, offeredTo: "rd" })),
        changed(3, task("t1", { ...held, offeredTo: "rd", title: "Renamed" })),
        changed(4, task("t1", { assignedTo: "rd", status: "claimed" })),
      ]),
    })
    expect(offered.happenings.filter((item) => item.kind === "task_offered")).toMatchObject([
      { at: 2, taskId: "t1", memberId: "fe", toId: "rd" },
    ])
    expect(atlasFrame(offered, 3).tasks[0]).toMatchObject({ ownerId: "fe", offeredTo: "rd" })
    expect(atlasFrame(offered).tasks[0].offeredTo).toBeUndefined()
    expect(atlasFrame(offered).handoffs).toMatchObject([{ fromId: "fe", toId: "rd" }])
  })

  it("tells the last moment in as few words as it takes", () => {
    const told = (at: number) =>
      latestHappenings(atlas, atlasFrame(atlas, at)).map((item) => item.kind)
    // Starting and finishing change the task's state too; one of the two is enough.
    expect(told(3)).toEqual(["attempt"])
    expect(told(8)).toEqual(["attempt"])
    expect(told(9)).toEqual(["task_assigned", "task_status"])
    expect(told(10)).toEqual(["handoff"])
    expect(told(0)).toEqual([])
  })

  it("lists each distinct moment once for the replay", () => {
    expect(atlas.moments).toEqual([1, 3, 5, 6, 8, 9, 10, 11])
    expect(atlasFrame(atlas, 8).happened).toBe(
      atlas.happenings.filter((item) => item.at <= 8).length
    )
  })

  it("marks what never finished once the run ended, and only then", () => {
    const stopped = buildAtlas({
      source: {
        ...run,
        run: { ...run.run, status: "cancelled", completedAt: 20 },
      },
    })
    expect(state(atlasFrame(stopped), "t2")).toBe("stopped")
    expect(state(atlasFrame(stopped, 11), "t2")).toBe("running")
    expect(stopped.endedAt).toBe(20)
  })

  it("drops tasks a resumed run no longer has", () => {
    const resumed = buildAtlas({
      source: source([plan([task("t1"), task("t2")]), plan([task("t2")], 4)]),
    })
    expect(atlasFrame(resumed, 2).tasks.map(({ id }) => id)).toEqual(["t1", "t2"])
    expect(atlasFrame(resumed).tasks.map(({ id }) => id)).toEqual(["t2"])
  })
})

describe("a question for a person", () => {
  const asked: AtlasApproval = {
    id: "ask",
    type: "team_recovery",
    title: "recover",
    status: "approved",
    childRunId: "a1",
    createdAt: 4,
    resolvedAt: 6,
  }
  const atlas = buildAtlas({
    source: source([plan([task("t1")]), moved(2, "a1", "started")], { attempts: [attempt("a1")] }),
    approvals: [asked],
  })

  it("holds the task only while it was open", () => {
    expect(state(atlasFrame(atlas, 3), "t1")).toBe("running")
    expect(state(atlasFrame(atlas, 4), "t1")).toBe("needs_person")
    expect(atlasFrame(atlas, 4).members.find((member) => member.id === "fe")?.state).toBe(
      "needs_person"
    )
    expect(state(atlasFrame(atlas), "t1")).toBe("running")
    expect(atlasFrame(atlas).stages[0].state).toBe("running")
  })
})

describe("messages", () => {
  const withMessages = source([
    plan([task("t1")]),
    {
      kind: "peer_message",
      at: 100,
      payload: { messageId: "m1", fromId: "fe", toId: "rd", messageType: "direct", text: "Fonts" },
    },
    {
      kind: "peer_message_delivered",
      at: 101,
      payload: {
        messageId: "m1",
        outcome: "delivered",
        receipts: [{ id: "r1", toId: "rd", status: "delivered" }],
      },
    },
    {
      kind: "peer_message",
      at: 200_000,
      payload: { messageId: "m2", fromId: "lead", messageType: "broadcast", withheld: true },
    },
    { kind: "control", at: 200_001, action: "pause" },
  ])
  const atlas = buildAtlas({ source: withMessages })

  it("carry their receipt once it was recorded", () => {
    expect(atlasFrame(atlas, 100).messages[0]).toMatchObject({ id: "m1", receipts: [] })
    expect(atlasFrame(atlas, 101).messages[0]).toMatchObject({ outcome: "delivered" })
    expect(atlasFrame(atlas).messages[1]).toMatchObject({ withheld: true })
  })

  it("are drawn on the map while they are recent, a broadcast never as one line", () => {
    expect(recentLinks(atlasFrame(atlas, 101), atlas)).toMatchObject([
      { id: "m1", kind: "message", fromId: "fe", toId: "rd" },
    ])
    expect(recentLinks(atlasFrame(atlas), atlas)).toEqual([])
    expect(recentLinks(atlasFrame(atlas, 0), atlas)).toEqual([])
  })

  it("are part of what happened to both ends", () => {
    const live = atlasFrame(atlas)
    expect(happeningsAbout(atlas, live, { memberId: "rd" })).toMatchObject([{ kind: "message" }])
    expect(happeningsAbout(atlas, live, { memberId: "lead" })).toHaveLength(1)
  })
})

describe("a run from before plans were recorded", () => {
  const old = source([moved(2, "a1", "started"), moved(4, "a1", "completed", 10)], {
    attempts: [
      attempt("a1", { status: "completed" }),
      attempt("a2", {
        taskId: "t2",
        memberId: "rd",
        status: "failed",
        createdAt: 5,
        startedAt: 6,
        completedAt: 7,
        error: "boom",
      }),
    ],
    board: {
      tasks: [task("t1", { status: "completed" }), task("t2", { dependencies: ["t1"] })],
      members: MEMBERS,
    },
  })
  const atlas = buildAtlas({ source: old })

  it("is marked partial and reads its past from the attempts, never from today's board", () => {
    expect(atlas.partial).toBe(true)
    expect(state(atlasFrame(atlas, 1), "t1")).toBe("ready")
    expect(state(atlasFrame(atlas, 2), "t1")).toBe("running")
    expect(state(atlasFrame(atlas), "t1")).toBe("done")
    expect(state(atlasFrame(atlas), "t2")).toBe("failed")
  })

  it("uses the attempt's own row where no event names it", () => {
    expect(atlasFrame(atlas).spans.find((span) => span.attemptId === "a2")).toMatchObject({
      startedAt: 6,
      endedAt: 7,
      outcome: "failed",
      error: "boom",
    })
    expect(atlasFrame(atlas, 4).spans.some((span) => span.attemptId === "a2")).toBe(false)
  })
})

describe("finding things", () => {
  const atlas = buildAtlas({
    source: source(
      [
        plan([
          task("t1", { assignedTo: "fe", status: "completed" }),
          task("t2", { assignedTo: "rd", title: "Load fonts", dependencies: ["t1", "t3"] }),
          task("t3", { assignedTo: "rd" }),
        ]),
      ],
      {
        materials: [
          {
            id: "e1",
            taskId: "t1",
            kind: "outcome",
            title: "First",
            hasContent: true,
            createdAt: 2,
          },
          { id: "e2", taskId: "t1", kind: "diff", title: "Second", hasContent: true, createdAt: 5 },
          { id: "e3", taskId: "t2", kind: "diff", title: "Other", hasContent: true, createdAt: 2 },
        ],
      }
    ),
  })
  const frame = atlasFrame(atlas)
  const kept = (filter: Parameters<typeof filterTasks>[1]) => {
    const ids = filterTasks(frame, filter)
    return ids && [...ids]
  }

  it("filters by text, member and state, and says when it filters nothing", () => {
    expect(kept({})).toBeUndefined()
    expect(kept({ text: "  " })).toBeUndefined()
    expect(kept({ text: "FONT" })).toEqual(["t2"])
    expect(kept({ text: "front" })).toEqual(["t1"])
    expect(kept({ memberId: "rd" })).toEqual(["t2", "t3"])
    expect(kept({ only: "blocked" })).toEqual(["t2"])
    expect(kept({ only: "active" })).toEqual([])
    expect(kept({ only: "handoffs" })).toEqual([])
  })

  it("lists a task's materials up to the moment, newest first", () => {
    expect(materialsOf(atlas.source, "t1", Infinity).map(({ id }) => id)).toEqual(["e2", "e1"])
    expect(materialsOf(atlas.source, "t1", 3).map(({ id }) => id)).toEqual(["e1"])
  })
})

describe("the dependency graph", () => {
  const atlas = buildAtlas({
    source: source([
      plan([
        task("t1", { status: "completed" }),
        task("t2", { status: "completed", dependencies: ["t1"] }),
        task("t3", { status: "completed" }),
        task("t4", { dependencies: ["t3"] }),
        task("t5", { dependencies: ["t4"] }),
        task("t6"),
      ]),
    ]),
  })
  const frame = atlasFrame(atlas)

  it("folds away finished work nothing waits for any more", () => {
    expect([...settledBranches(frame)]).toEqual(["t1", "t2"])
  })

  it("follows a task both ways, and not sideways", () => {
    expect([...relatedTasks(frame, "t4")].sort()).toEqual(["t3", "t4", "t5"])
    expect([...relatedTasks(frame, "t6")]).toEqual(["t6"])
  })
})

it("folds a very large run quickly enough to follow a replay", () => {
  const tasks = Array.from({ length: 200 }, (_, index) =>
    task(`t${index}`, { dependencies: index > 4 ? [`t${index - 5}`] : [] })
  )
  const events: Draft[] = [plan(tasks)]
  for (let index = 0; index < 10_000; index += 1)
    events.push(
      changed(index + 2, {
        ...tasks[index % 200],
        status: Math.floor(index / 200) % 2 ? "in_progress" : "claimed",
      })
    )
  const input = source(events)
  const started = performance.now()
  const atlas = buildAtlas({ source: input })
  const built = performance.now()
  for (let step = 1; step <= 10; step += 1) atlasFrame(atlas, step * 1_000)
  const folded = (performance.now() - built) / 10
  expect(atlas.moments.length).toBe(10_001)
  // Far above what it takes, so only a change of complexity fails it.
  expect(built - started).toBeLessThan(1_500)
  expect(folded).toBeLessThan(250)
})

describe("usage counted call by call", () => {
  const totals = { calls: 1, unmeasured: 0, cacheRead: 0, cacheWritten: 0 }
  const events: Draft[] = [
    plan([task("t1"), task("t2")]),
    { kind: "attempt", at: 2, attemptId: "a1", phase: "started" },
    { kind: "attempt", at: 3, attemptId: "a1", phase: "completed", tokens: 100 },
    { kind: "attempt", at: 4, attemptId: "a2", phase: "started" },
  ]
  const atlas = buildAtlas({
    source: source(events, {
      attempts: [
        attempt("a1", { status: "completed", tokens: 100 }),
        attempt("a2", { taskId: "t2", memberId: "rd" }),
      ],
      calls: {
        ...totals,
        tokens: 220,
        wholeTurns: 0,
        phases: [],
        models: [],
        // The first task was also reviewed; the second is still being done.
        tasks: [
          { ...totals, taskId: "t1", tokens: 130 },
          { ...totals, taskId: "t2", tokens: 40 },
        ],
        members: [
          { ...totals, memberId: "fe", tokens: 100 },
          { ...totals, memberId: "lead", tokens: 80 },
          { ...totals, memberId: "rd", tokens: 40 },
        ],
      },
    }),
  })

  it("knows in the present what working members and the lead have used", () => {
    const frame = atlasFrame(atlas)
    expect(frame.tokens).toBe(220)
    expect(frame.tasks.map((item) => item.tokens)).toEqual([130, 40])
    expect(frame.members.map((item) => item.tokens)).toEqual([80, 100, 40])
    expect(frame.stages.reduce((sum, stage) => sum + stage.tokens, 0)).toBe(170)
  })

  it("keeps a replay to what was reported by then", () => {
    const frame = atlasFrame(atlas, 3)
    expect(frame.tokens).toBe(100)
    expect(frame.members.map((item) => item.tokens)).toEqual([0, 100, 0])
  })
})
