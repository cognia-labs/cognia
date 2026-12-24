import { isCollaborationKind, readCollaborationRecord } from "./collaboration-events"
import type { AgentTeamTrajectoryEvent } from "./records"

const event = (kind: string, payload: unknown): AgentTeamTrajectoryEvent =>
  ({
    id: "e1",
    runId: "run-1",
    sequence: 7,
    kind,
    correlationId: "c1",
    payload,
    createdAt: 42,
  }) as unknown as AgentTeamTrajectoryEvent

const task = { id: "t1", title: "Read", dependencies: [], status: "pending", order: 0 }

describe("readCollaborationRecord", () => {
  it("reads each kind with its position in the run", () => {
    const plan = { reason: "started", tasks: [task], members: [] }
    expect(readCollaborationRecord(event("plan_recorded", plan))).toEqual({
      kind: "plan_recorded",
      sequence: 7,
      at: 42,
      payload: plan,
    })
    const change = { change: "updated", task: { ...task, offeredTo: "b" }, fields: ["status"] }
    expect(readCollaborationRecord(event("task_changed", change))?.payload).toEqual(change)
    const message = { messageId: "m1", fromId: "a", messageType: "direct", withheld: true }
    expect(readCollaborationRecord(event("peer_message", message))?.payload).toEqual(message)
    const delivery = {
      messageId: "m1",
      outcome: "delivered",
      receipts: [{ id: "r1", toId: "b", status: "delivered" }],
    }
    expect(readCollaborationRecord(event("peer_message_delivered", delivery))?.payload).toEqual(
      delivery
    )
  })

  it("passes over other kinds and payloads it cannot read", () => {
    expect(readCollaborationRecord(event("tool_call", { name: "Read" }))).toBeUndefined()
    expect(readCollaborationRecord(event("plan_recorded", undefined))).toBeUndefined()
    expect(
      readCollaborationRecord(event("plan_recorded", { tasks: [{ id: "t1" }], members: [] }))
    ).toBeUndefined()
    expect(
      readCollaborationRecord(
        event("task_changed", { task: { ...task, dependencies: [1] }, fields: [] })
      )
    ).toBeUndefined()
    expect(
      readCollaborationRecord(
        event("task_changed", { change: "updated", task: { ...task, offeredTo: 1 }, fields: [] })
      )
    ).toBeUndefined()
    expect(readCollaborationRecord(event("peer_message", { messageId: "m1" }))).toBeUndefined()
    expect(
      readCollaborationRecord(
        event("peer_message_delivered", { messageId: "m1", outcome: "delivered", receipts: [{}] })
      )
    ).toBeUndefined()
  })
})

it("tells the record for people from the events of a member's own work", () => {
  expect(["plan_recorded", "task_changed", "peer_message"].every(isCollaborationKind)).toBe(true)
  expect(["tool_result", "decision_accepted", "toString"].some(isCollaborationKind)).toBe(false)
})
