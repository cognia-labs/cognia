import type {
  Issue,
  IssueActivityEventData,
  IssueEvent,
  IssueRun,
} from "@cognia/plugin-contract/types/issues/index"
import { emitIssueEvent } from "@/lib/issues/event-bus"
import {
  buildActivityData,
  installIssueWakeupBridge,
  relayChildDepartures,
  relayIssueEvent,
  relayParentDepartures,
  type IssueWakeupBridgeDeps,
} from "./bridge"

function issue(over: Partial<Issue> = {}): Issue {
  return {
    id: "c1",
    identifier: "MERC-2",
    number: 2,
    projectId: "w1",
    issueProjectId: "p1",
    title: "child",
    status: "done",
    statusCategory: "completed",
    priority: "none",
    createdBy: { kind: "human" },
    labelIds: [],
    order: 0,
    createdAt: 0,
    updatedAt: 0,
    ...over,
  }
}

function run(over: Partial<IssueRun> = {}): IssueRun {
  return {
    id: "r1",
    issueId: "c1",
    projectId: "w1",
    adapterId: "agent-task",
    kind: "agent-task",
    targetId: "task-1",
    status: "running",
    by: { kind: "human" },
    startedAt: 1,
    updatedAt: 1,
    artifacts: [],
    wakeup: { taskId: "wk1", chain: ["wk0", "wk1"], statusBefore: "todo", periodic: false },
    ...over,
  }
}

const statusEvent = (over: Partial<IssueEvent> = {}): IssueEvent => ({
  id: "e1",
  issueId: "c1",
  kind: "status_changed",
  ts: 10,
  payload: {
    kind: "status_changed",
    from: "in_review",
    to: "done",
    by: { kind: "agent", id: "task-1" },
  },
  ...over,
})

function deps(over: Partial<IssueWakeupBridgeDeps> = {}) {
  const published: Array<{ data: IssueActivityEventData; source: string }> = []
  const paused: string[] = []
  const ensured: string[] = []
  const released: string[] = []
  const relayed: string[] = []
  const all: IssueWakeupBridgeDeps = {
    listenedSources: async () => new Set(["issue:c1", "issue:parent"]),
    publish: async (data, source) => void published.push({ data, source }),
    getIssue: async () => issue({ parentId: "parent" }),
    listRuns: async () => [run()],
    pauseWakeupsForIssue: async (id) => void paused.push(id),
    ensureChildrenDoneWakeup: async (id) => void ensured.push(id),
    releaseHeld: async (id) => void released.push(id),
    releaseAllHeld: async () => {},
    listUnrelayed: async () => [],
    markRelayed: async (ids) => void relayed.push(...ids),
    onError: () => {},
    ...over,
  }
  return { deps: all, published, paused, ensured, released, relayed }
}

describe("buildActivityData", () => {
  it("forwards the lineage of the run that caused the entry", () => {
    const data = buildActivityData(statusEvent(), run())
    expect(data).toMatchObject({
      issueId: "c1",
      subjectId: "c1",
      kind: "status_changed",
      from: "in_review",
      to: "done",
      runId: "r1",
      originTaskId: "wk1",
      chain: ["wk0", "wk1"],
      summary: "status in_review → done",
    })
  })

  it("resets the chain when a person acted", () => {
    const human = statusEvent({
      payload: { kind: "status_changed", from: "todo", to: "done", by: { kind: "human" } },
    })
    expect(buildActivityData(human, run()).chain).toEqual([])
  })
})

describe("relayIssueEvent", () => {
  it("publishes on the issue's source and a child kind on the parent's", async () => {
    const harness = deps()
    await relayIssueEvent(statusEvent(), harness.deps)
    expect(harness.published.map((entry) => entry.source)).toEqual(["issue:c1", "issue:parent"])
    expect(harness.published[1]!.data).toMatchObject({
      issueId: "parent",
      subjectId: "c1",
      kind: "child_status_changed",
      to: "done",
      originTaskId: "wk1",
    })
  })

  it("re-publishes a child's stage move on the parent with the stage transition", async () => {
    const harness = deps({ getIssue: async () => issue({ parentId: "parent", status: "todo" }) })
    await relayIssueEvent(
      {
        id: "e5",
        issueId: "c1",
        kind: "stage_changed",
        ts: 3,
        payload: { kind: "stage_changed", to: 2, by: { kind: "human" } },
      },
      harness.deps
    )
    expect(harness.published.map((entry) => entry.data)).toEqual([
      expect.objectContaining({
        issueId: "c1",
        kind: "stage_changed",
        fromStage: null,
        toStage: 2,
      }),
      expect.objectContaining({
        issueId: "parent",
        subjectId: "c1",
        kind: "child_stage_changed",
        fromStage: null,
        toStage: 2,
      }),
    ])
    expect(harness.paused).toEqual([])
  })

  it("carries the triage transition", () => {
    const accepted = buildActivityData(
      {
        id: "e7",
        issueId: "c1",
        kind: "triage_changed",
        ts: 1,
        payload: { kind: "triage_changed", from: "pending", by: { kind: "human" } },
      },
      undefined
    )
    expect(accepted).toMatchObject({ kind: "triage_changed", triageTo: null })
    const merged = buildActivityData(
      {
        id: "e8",
        issueId: "c1",
        kind: "pr_state_changed",
        ts: 1,
        payload: {
          kind: "pr_state_changed",
          ref: { provider: "github-pr", externalId: "a/b#1" },
          from: "open",
          to: "merged",
          by: { kind: "agent", id: "sync:github" },
        },
      },
      undefined
    )
    expect(merged).toMatchObject({ prTo: "merged", summary: "pull request a/b#1 is merged" })
    const checked = buildActivityData(
      {
        id: "e9",
        issueId: "c1",
        kind: "pr_checks_changed",
        ts: 1,
        payload: {
          kind: "pr_checks_changed",
          ref: { provider: "github-pr", externalId: "a/b#1" },
          from: "pending",
          to: "failing",
          by: { kind: "agent", id: "sync:github" },
        },
      },
      undefined
    )
    expect(checked).toMatchObject({
      ciTo: "failing",
      summary: "pull request a/b#1 checks are failing",
    })
  })

  it("does not re-publish other child entries on the parent", async () => {
    const harness = deps()
    await relayIssueEvent(
      {
        id: "e6",
        issueId: "c1",
        kind: "commented",
        ts: 3,
        payload: { kind: "commented", commentId: "k", body: "hi", by: { kind: "human" } },
      },
      harness.deps
    )
    expect(harness.published.map((entry) => entry.source)).toEqual(["issue:c1"])
  })

  it("pauses the issue's own rules when it finishes", async () => {
    const harness = deps()
    await relayIssueEvent(statusEvent(), harness.deps)
    expect(harness.paused).toEqual(["c1"])
  })

  it("does nothing more when no rule listens on the issue or its parent", async () => {
    const harness = deps({ listenedSources: async () => new Set(["issue:elsewhere"]) })
    const listRuns = jest.fn(async () => [])
    await relayIssueEvent(statusEvent(), { ...harness.deps, listRuns })
    expect(harness.published).toEqual([])
    expect(listRuns).not.toHaveBeenCalled()
  })

  it("gives the parent its children-done rule when an issue gains one", async () => {
    const harness = deps({ getIssue: async () => issue({ parentId: undefined, status: "todo" }) })
    await relayIssueEvent(
      {
        id: "e2",
        issueId: "c1",
        kind: "parent_changed",
        ts: 1,
        payload: { kind: "parent_changed", to: "parent", by: { kind: "human" } },
      },
      harness.deps
    )
    expect(harness.ensured).toEqual(["parent"])
  })

  it("tells the parent a child left it, with the child's status as it left (audit A12)", async () => {
    const harness = deps({
      listenedSources: async () => new Set(["issue:old"]),
      getIssue: async () => issue({ parentId: "parent", status: "todo", stage: 2 }),
    })
    await relayIssueEvent(
      {
        id: "e5",
        issueId: "c1",
        kind: "parent_changed",
        ts: 1,
        payload: { kind: "parent_changed", from: "old", to: "parent", by: { kind: "human" } },
      },
      harness.deps
    )
    expect(harness.published).toEqual([
      {
        source: "issue:old",
        data: expect.objectContaining({
          issueId: "old",
          subjectId: "c1",
          kind: "child_removed",
          from: "todo",
          fromStage: 2,
        }),
      },
    ])
  })

  it("covers a child filed with its parent already set", async () => {
    const harness = deps()
    await relayIssueEvent(
      {
        id: "e3",
        issueId: "c1",
        kind: "created",
        ts: 1,
        payload: { kind: "created", by: { kind: "human" } },
      },
      harness.deps
    )
    expect(harness.ensured).toEqual(["parent"])
  })

  it("never publishes a delivery record", async () => {
    const harness = deps()
    await relayIssueEvent(
      {
        id: "e4",
        issueId: "c1",
        kind: "wakeup_fired",
        ts: 1,
        payload: {
          kind: "wakeup_fired",
          taskId: "wk1",
          delivery: "trail",
          instruction: "x",
          inputs: 1,
        },
      },
      harness.deps
    )
    expect(harness.published).toEqual([])
  })
})

describe("deleted children", () => {
  const departure = { parentId: "parent", childId: "gone", status: "todo" as const }

  it("publishes the departure on the parent's source when a rule listens there", async () => {
    const harness = deps()
    await relayParentDepartures(
      { parentId: "parent", ts: 7, children: [{ id: "gone", status: "todo", stage: 1 }] },
      harness.deps
    )
    expect(harness.published).toEqual([
      {
        source: "issue:parent",
        data: expect.objectContaining({
          issueId: "parent",
          subjectId: "gone",
          kind: "child_removed",
          from: "todo",
          fromStage: 1,
          ts: 7,
          chain: [],
        }),
      },
    ])
  })

  it("stays quiet with no listener or no parent left", async () => {
    const departures = {
      parentId: "parent",
      ts: 7,
      children: [{ id: "gone", status: "todo" as const }],
    }
    const unheard = deps({ listenedSources: async () => new Set(["issue:other"]) })
    await relayParentDepartures(departures, unheard.deps)
    expect(unheard.published).toEqual([])
    const orphaned = deps({ getIssue: async () => undefined })
    await relayParentDepartures(departures, orphaned.deps)
    expect(orphaned.published).toEqual([])
  })

  it("tells a parent once about everything deleted from it together", async () => {
    const harness = deps({ listenedSources: async () => new Set(["*"]) })
    const dispose = installIssueWakeupBridge({ deps: harness.deps })
    relayChildDepartures([
      departure,
      { ...departure, childId: "gone-too", status: "in_progress", stage: 2 },
      { ...departure, parentId: "other", childId: "elsewhere" },
    ])
    await new Promise((resolve) => setTimeout(resolve, 0))
    dispose()
    expect(harness.published.map((entry) => entry.source)).toEqual(["issue:parent", "issue:other"])
    expect(harness.published[0].data).toMatchObject({
      kind: "child_removed",
      departed: [
        { id: "gone", status: "todo" },
        { id: "gone-too", status: "in_progress", stage: 2 },
      ],
      summary: "2 sub-issues deleted while todo, in_progress",
    })
  })

  it("goes through the installed bridge, and nowhere once it is disposed", async () => {
    const harness = deps()
    relayChildDepartures([departure])
    const dispose = installIssueWakeupBridge({ deps: harness.deps })
    relayChildDepartures([departure])
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
    expect(harness.published).toHaveLength(1)
    dispose()
    relayChildDepartures([departure])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(harness.published).toHaveLength(1)
  })
})

describe("installIssueWakeupBridge", () => {
  it("relays bus events in order and stops after dispose", async () => {
    const harness = deps({ listenedSources: async () => new Set(["issue:c1"]) })
    const dispose = installIssueWakeupBridge({ deps: harness.deps })
    expect(installIssueWakeupBridge({ deps: harness.deps })).toBe(dispose)
    emitIssueEvent(statusEvent({ id: "a" }))
    emitIssueEvent(statusEvent({ id: "b" }))
    // Handled as delivered (the bus only publishes after commit), without a
    // macrotask hop: microtasks alone drain the queue.
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
    expect(harness.published.map((entry) => entry.data.eventId)).toEqual(["a", "b"])
    dispose()
    emitIssueEvent(statusEvent({ id: "c" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(harness.published).toHaveLength(2)
  })

  it("reports a failing relay and keeps going", async () => {
    const errors: unknown[] = []
    let calls = 0
    const harness = deps({
      listenedSources: async () => {
        calls += 1
        if (calls === 1) throw new Error("boom")
        return new Set(["issue:c1"])
      },
      onError: (error) => errors.push(error),
    })
    const dispose = installIssueWakeupBridge({ deps: harness.deps })
    emitIssueEvent(statusEvent({ id: "a" }))
    emitIssueEvent(statusEvent({ id: "b" }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    dispose()
    expect(errors).toHaveLength(1)
    expect(harness.published.map((entry) => entry.data.eventId)).toEqual(["b"])
  })
})

describe("entries a bridge never got to (D12)", () => {
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  }

  it("replays what a torn-down bridge left, once, and marks it relayed", async () => {
    const pending = new Map<string, IssueEvent>()
    let unblock = () => {}
    const blocked = new Promise<void>((resolve) => {
      unblock = resolve
    })
    const published: string[] = []
    const over: Partial<IssueWakeupBridgeDeps> = {
      listenedSources: async () => new Set(["issue:c1"]),
      listUnrelayed: async () => [...pending.values()],
      markRelayed: async (ids) => ids.forEach((id) => pending.delete(id)),
    }
    const append = (id: string) => {
      const event = statusEvent({ id })
      pending.set(id, event)
      emitIssueEvent(event)
    }
    const first = installIssueWakeupBridge({
      deps: deps({
        ...over,
        publish: async (data) => {
          published.push(data.eventId!)
          await blocked
        },
      }).deps,
    })
    await flush()
    append("a")
    append("b")
    await flush()
    first()
    unblock()
    await flush()
    // "a" was handed over, "b" was still queued when the bridge went away.
    expect(published).toEqual(["a"])
    expect([...pending.keys()]).toEqual(["b"])

    const second = installIssueWakeupBridge({
      deps: deps({ ...over, publish: async (data) => void published.push(data.eventId!) }).deps,
    })
    append("c")
    await flush()
    second()
    expect([...published].sort()).toEqual(["a", "b", "c"])
    expect(pending.size).toBe(0)
  })

  it("replays again when installed again, without queueing an entry twice", async () => {
    let gate = () => {}
    const slow = new Promise<void>((resolve) => {
      gate = resolve
    })
    const harness = deps({
      listenedSources: async () => new Set(["issue:c1"]),
      listUnrelayed: async () => [statusEvent({ id: "a" })],
    })
    const publish = harness.deps.publish
    const releaseAllHeld = jest.fn(async () => {})
    const dispose = installIssueWakeupBridge({
      deps: {
        ...harness.deps,
        releaseAllHeld,
        publish: async (data, source) => {
          await publish(data, source)
          await slow
        },
      },
    })
    await flush()
    installIssueWakeupBridge()
    await flush()
    gate()
    await flush()
    dispose()
    expect(harness.published).toHaveLength(1)
    expect(harness.relayed).toEqual(["a"])
    expect(releaseAllHeld).toHaveBeenCalledTimes(2)
  })

  it("leaves an entry whose relay failed marked for the next install", async () => {
    const harness = deps({
      listenedSources: async () => new Set(["issue:c1"]),
      listUnrelayed: async () => [statusEvent({ id: "a" })],
      publish: async () => {
        throw new Error("closed")
      },
    })
    const dispose = installIssueWakeupBridge({ deps: harness.deps })
    await flush()
    dispose()
    expect(harness.relayed).toEqual([])
  })

  it("does not stop the rules of an issue reopened since the replayed entry", async () => {
    const harness = deps({ getIssue: async () => issue({ status: "todo" }) })
    await relayIssueEvent(statusEvent(), harness.deps, { replayed: true })
    expect(harness.paused).toEqual([])
    await relayIssueEvent(statusEvent(), harness.deps)
    expect(harness.paused).toEqual(["c1"])
  })
})

it("asks for the issue's other rules when it is free again, whoever listens (D13)", async () => {
  const harness = deps({ listenedSources: async () => new Set() })
  await relayIssueEvent(
    {
      id: "s1",
      issueId: "c1",
      kind: "run_succeeded",
      ts: 1,
      payload: { kind: "run_succeeded", runId: "r1", adapterId: "x" },
    },
    harness.deps
  )
  expect(harness.released).toEqual(["c1"])
  await relayIssueEvent(statusEvent(), harness.deps)
  expect(harness.released).toEqual(["c1"])
})
