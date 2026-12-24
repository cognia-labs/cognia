import type {
  AgentTeamMessage,
  AgentTeammate,
  AgentTeamTask,
} from "@cognia/plugin-contract/types/agent/agent-team"

import {
  RECORDED_MESSAGE_CHARS,
  startCollaborationRecorder,
  type RecordedTeamState,
} from "./collaboration-recorder"

const task = (id: string, over: Partial<AgentTeamTask> = {}): AgentTeamTask => ({
  id,
  teamId: "team",
  title: `Task ${id}`,
  description: "",
  status: "pending",
  priority: "normal",
  dependencies: [],
  tags: [],
  createdAt: new Date(0),
  order: 0,
  ...over,
})
const member = (id: string, teamId = "team") =>
  ({ id, teamId, name: `Member ${id}`, role: "teammate" }) as AgentTeammate
const message = (id: string, over: Partial<AgentTeamMessage> = {}) =>
  ({
    id,
    teamId: "team",
    type: "direct",
    senderId: "a",
    recipientId: "b",
    content: "Please check the totals",
    ...over,
  }) as AgentTeamMessage

const byId = <T extends { id: string }>(rows: T[]): Record<string, T> =>
  Object.fromEntries(rows.map((row) => [row.id, row]))

function harness(initial: Partial<RecordedTeamState> = {}) {
  let state: RecordedTeamState = { tasks: {}, teammates: {}, messages: {}, ...initial }
  const listeners = new Set<(next: RecordedTeamState) => void>()
  const events: { kind: string; payload: never; correlationId: string }[] = []
  const append = jest.fn(async (event: unknown) => {
    events.push(event as (typeof events)[number])
  })
  return {
    events,
    append,
    listeners,
    source: {
      getState: () => state,
      subscribe: (listener: (next: RecordedTeamState) => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    set(patch: Partial<RecordedTeamState>) {
      state = { ...state, ...patch }
      for (const listener of listeners) listener(state)
    },
    kinds: () => events.map((event) => event.kind),
  }
}

const input = { runId: "run-1", teamId: "team" }

describe("startCollaborationRecorder", () => {
  it("records the plan it starts from, in board order and for this Squad only", async () => {
    const h = harness({
      tasks: byId([
        task("late", { order: 1, dependencies: ["early"], stage: "Delivery" }),
        task("early", { assignedTo: "a" }),
        task("other", { teamId: "elsewhere" }),
      ]),
      teammates: byId([member("a"), member("z", "elsewhere")]),
    })
    await startCollaborationRecorder(input, h).stop()
    expect(h.events).toHaveLength(1)
    expect(h.events[0]).toMatchObject({
      runId: "run-1",
      kind: "plan_recorded",
      payload: {
        reason: "started",
        tasks: [
          { id: "early", assignedTo: "a" },
          { id: "late", stage: "Delivery", dependencies: ["early"] },
        ],
        members: [{ id: "a", name: "Member a", role: "teammate" }],
      },
    })
  })

  it("keeps a scoped run to its own tasks", async () => {
    const h = harness({
      tasks: byId([
        task("mine"),
        task("board"),
        task("grown", { metadata: { addedByRunId: "run-1" } }),
      ]),
    })
    await startCollaborationRecorder({ ...input, taskScope: ["mine"], resumed: true }, h).stop()
    expect(h.events[0]).toMatchObject({
      payload: { reason: "resumed", tasks: [{ id: "mine" }, { id: "grown" }] },
    })
  })

  it("records what changed on a task, and nothing for a change it does not keep", async () => {
    const h = harness({ tasks: byId([task("t1")]) })
    const recorder = startCollaborationRecorder(input, h)
    h.set({ tasks: byId([task("t1", { status: "in_progress", assignedTo: "b" })]) })
    h.set({
      tasks: byId([task("t1", { status: "in_progress", assignedTo: "b", result: "draft" })]),
    })
    h.set({ tasks: byId([task("t2")]) })
    await recorder.stop()
    expect(h.events.slice(1)).toMatchObject([
      {
        kind: "task_changed",
        payload: { change: "updated", task: { id: "t1" }, fields: ["assignedTo", "status"] },
      },
      { kind: "task_changed", payload: { change: "added", task: { id: "t2" }, fields: [] } },
      { kind: "task_changed", payload: { change: "removed", task: { id: "t1" }, fields: [] } },
    ])
  })

  it("records whom a holder asked to take a task, and when that ended", async () => {
    const held = { status: "claimed", claimedBy: "a", assignedTo: "a" } as const
    const h = harness({ tasks: byId([task("t1", held)]) })
    const recorder = startCollaborationRecorder(input, h)
    h.set({ tasks: byId([task("t1", { ...held, offer: { fromId: "a", toId: "b" } })]) })
    h.set({ tasks: byId([task("t1", held)]) })
    await recorder.stop()
    expect(h.events.slice(1).map(({ payload }) => payload)).toMatchObject([
      { task: { id: "t1", offeredTo: "b" }, fields: ["offeredTo"] },
      { task: { id: "t1" }, fields: ["offeredTo"] },
    ])
  })

  it("names a member that holds a task, never the scheduler's own reservation", async () => {
    const h = harness({ tasks: byId([task("t1")]) })
    const recorder = startCollaborationRecorder(input, h)
    h.set({ tasks: byId([task("t1", { claimedBy: "scheduler:run-1:t1" })]) })
    h.set({ tasks: byId([task("t1", { claimedBy: "a" })]) })
    await recorder.stop()
    expect(h.events.slice(1)).toMatchObject([
      { payload: { task: { claimedBy: "a" }, fields: ["claimedBy"] } },
    ])
  })

  it("records a message once and its delivery once", async () => {
    const h = harness({ messages: byId([message("before")]) })
    const recorder = startCollaborationRecorder(input, h)
    h.set({ messages: byId([message("before"), message("m1", { taskId: "t1" })]) })
    const delivered = message("m1", {
      metadata: {
        delivery: {
          runId: "run-1",
          status: "delivered",
          receipts: [{ id: "r1", recipientId: "b", status: "delivered" }],
        },
      },
    })
    h.set({ messages: byId([message("before"), delivered]) })
    h.set({ messages: byId([message("before"), { ...delivered, read: true }]) })
    await recorder.stop()
    expect(h.events.slice(1)).toMatchObject([
      {
        kind: "peer_message",
        payload: {
          messageId: "m1",
          fromId: "a",
          toId: "b",
          taskId: "t1",
          text: "Please check the totals",
        },
      },
      {
        kind: "peer_message_delivered",
        payload: {
          messageId: "m1",
          outcome: "delivered",
          receipts: [{ id: "r1", toId: "b", status: "delivered" }],
        },
      },
    ])
  })

  it("stores message text redacted and shortened", async () => {
    const h = harness()
    const recorder = startCollaborationRecorder(input, h)
    h.set({
      messages: byId([
        message("m1", { content: "Write to jane.doe@example.com" }),
        message("m2", { content: "a ".repeat(RECORDED_MESSAGE_CHARS) }),
      ]),
    })
    await recorder.stop()
    const texts = h.events.slice(1).map((event) => (event.payload as { text: string }).text)
    expect(texts[0]).not.toContain("jane.doe@example.com")
    expect(texts[1]).toHaveLength(RECORDED_MESSAGE_CHARS)
  })

  it("keeps an event it could not store and writes it, in order, before the next", async () => {
    const h = harness({ tasks: byId([task("t1")]) })
    const store = h.append.getMockImplementation()!
    h.append.mockRejectedValueOnce(new Error("busy"))
    h.append.mockImplementation(store)
    const recorder = startCollaborationRecorder(input, h)
    await Promise.resolve()
    h.set({ tasks: byId([task("t1", { status: "completed" })]) })
    await recorder.stop()
    expect(h.kinds()).toEqual(["plan_recorded", "task_changed"])
    expect(new Set(h.events.map((event) => event.correlationId)).size).toBe(2)
  })

  it("never fails the run when nothing can be stored, and stops watching", async () => {
    const h = harness()
    h.append.mockRejectedValue(new Error("full"))
    const recorder = startCollaborationRecorder(input, h)
    await expect(recorder.stop()).resolves.toBeUndefined()
    expect(h.listeners.size).toBe(0)
  })
})
