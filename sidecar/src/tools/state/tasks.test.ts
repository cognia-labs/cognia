import { test } from "node:test"
import assert from "node:assert/strict"

import { createSessionTaskStore, restoreSessionTasks } from "./tasks.ts"
import type { DeletedTask, SessionTask } from "./tasks.ts"

/** Narrow an update result to a live task. */
function expectTask(result: SessionTask | DeletedTask): SessionTask {
  assert.ok(!("deleted" in result), "expected a task, got a deletion")
  return result
}

test("session task store creates, reads, and lists stable task ids", () => {
  let now = 100
  const store = createSessionTaskStore({ now: () => now++ })
  const first = store.create({ subject: "First", description: "One" })
  const second = store.create({ subject: "Second", description: "Two" })

  assert.equal(first.id, "1")
  assert.equal(second.id, "2")
  assert.equal(store.get("1")?.subject, "First")
  assert.deepEqual(
    store.list().map((task) => task.id),
    ["1", "2"]
  )
  assert.equal(first.createdAt, 100)
  assert.equal(first.updatedAt, 100)
})

test("dependency updates are reciprocal and block premature completion", () => {
  const store = createSessionTaskStore()
  const prerequisite = store.create({ subject: "Research", description: "Find the gaps" })
  const implementation = store.create({ subject: "Implement", description: "Fill the gaps" })

  const linked = expectTask(
    store.update({ taskId: implementation.id, addBlockedBy: [prerequisite.id] })
  )
  assert.deepEqual(linked.blockedBy, [prerequisite.id])
  assert.deepEqual(store.get(prerequisite.id)?.blocks, [implementation.id])

  assert.throws(
    () => store.update({ taskId: implementation.id, status: "completed" }),
    /still blocked by task 1/
  )
  store.update({ taskId: prerequisite.id, status: "completed" })
  assert.equal(
    expectTask(store.update({ taskId: implementation.id, status: "completed" })).status,
    "completed"
  )
})

test("dependency validation rejects missing tasks, self-links, and cycles", () => {
  const store = createSessionTaskStore()
  const a = store.create({ subject: "A", description: "A" })
  const b = store.create({ subject: "B", description: "B" })

  assert.throws(() => store.update({ taskId: a.id, addBlockedBy: ["404"] }), /task 404 not found/)
  assert.throws(
    () => store.update({ taskId: a.id, addBlockedBy: [a.id] }),
    /cannot depend on itself/
  )
  store.update({ taskId: b.id, addBlockedBy: [a.id] })
  assert.throws(() => store.update({ taskId: a.id, addBlockedBy: [b.id] }), /dependency cycle/)
})

test("one TaskUpdate cannot introduce a cycle through multiple new edges", () => {
  const store = createSessionTaskStore()
  const a = store.create({ subject: "A", description: "A" })
  const b = store.create({ subject: "B", description: "B" })
  assert.throws(
    () => store.update({ taskId: a.id, addBlocks: [b.id], addBlockedBy: [b.id] }),
    /dependency cycle/
  )
  assert.deepEqual(store.get(a.id)?.blocks, [])
  assert.deepEqual(store.get(a.id)?.blockedBy, [])
})

test("updates patch task details and deleting a task removes dependency edges", () => {
  const store = createSessionTaskStore()
  const a = store.create({ subject: "A", description: "A", metadata: { phase: "old" } })
  const b = store.create({ subject: "B", description: "B" })
  store.update({ taskId: b.id, addBlockedBy: [a.id] })

  const updated = expectTask(
    store.update({
      taskId: a.id,
      subject: "A2",
      activeForm: "Working A2",
      owner: "worker-1",
      metadata: { phase: "new", priority: 1 },
    })
  )
  assert.equal(updated.subject, "A2")
  assert.equal(updated.owner, "worker-1")
  assert.deepEqual(updated.metadata, { phase: "new", priority: 1 })

  const deleted = store.update({ taskId: a.id, status: "deleted" })
  assert.deepEqual(deleted, { id: a.id, deleted: true })
  assert.equal(store.get(a.id), undefined)
  assert.deepEqual(store.get(b.id)?.blockedBy, [])
})

test("clearing activeForm and owner with null removes them; other edges can be dropped", () => {
  const store = createSessionTaskStore()
  const a = store.create({ subject: "A", description: "A", activeForm: "Doing A" })
  const b = store.create({ subject: "B", description: "B" })
  store.update({ taskId: a.id, owner: "worker-1", addBlocks: [b.id] })
  const cleared = expectTask(
    store.update({ taskId: a.id, activeForm: null, owner: null, removeBlocks: [b.id] })
  )
  assert.equal("activeForm" in cleared, false)
  assert.equal("owner" in cleared, false)
  assert.deepEqual(cleared.blocks, [])
  assert.deepEqual(store.get(b.id)?.blockedBy, [])
})

test("returned tasks are copies; mutating one does not change the store", () => {
  const store = createSessionTaskStore()
  const a = store.create({ subject: "A", description: "A", metadata: { k: 1 } })
  a.blocks.push("x")
  a.metadata!.k = 2
  assert.deepEqual(store.get(a.id)?.blocks, [])
  assert.deepEqual(store.get(a.id)?.metadata, { k: 1 })
  assert.throws(() => store.update({ taskId: "404" }), /task 404 not found/)
})

test("completion uses the projected graph and failed mutations preserve every task", () => {
  const store = createSessionTaskStore()
  const first = store.create({ subject: "first", description: "" })
  const second = store.create({ subject: "second", description: "" })
  const before = store.list()
  assert.throws(
    () => store.update({ taskId: second.id, addBlockedBy: [first.id], status: "completed" }),
    /still blocked/
  )
  assert.deepEqual(store.list(), before)
  store.update({ taskId: second.id, addBlockedBy: [first.id] })
  const done = expectTask(
    store.update({ taskId: second.id, removeBlockedBy: [first.id], status: "completed" })
  )
  assert.equal(done.status, "completed")
  assert.deepEqual(done.blockedBy, [])
  assert.deepEqual(store.get(first.id)?.blocks, [])
})

test("a completed task cannot be left with an unfinished prerequisite", () => {
  const store = createSessionTaskStore()
  const build = store.create({ subject: "build", description: "" })
  const ship = store.create({ subject: "ship", description: "" })
  store.update({ taskId: ship.id, status: "completed" })
  const before = store.list()

  assert.throws(
    () => store.update({ taskId: ship.id, addBlockedBy: [build.id] }),
    /task 2 is completed and cannot start waiting for unfinished task 1/
  )
  assert.throws(
    () => store.update({ taskId: build.id, addBlocks: [ship.id] }),
    /task 2 was completed on the condition that task 1 is/
  )
  assert.deepEqual(store.list(), before)

  // Reopening it in the same update is a clear answer.
  store.update({ taskId: ship.id, addBlockedBy: [build.id], status: "pending" })
  store.update({ taskId: build.id, status: "completed" })
  store.update({ taskId: ship.id, status: "completed" })
  assert.throws(
    () => store.update({ taskId: build.id, status: "in_progress" }),
    /set task 2 back to pending or in_progress first/
  )
  assert.equal(store.get(build.id)?.status, "completed")
  // So is dropping the dependency.
  store.update({ taskId: build.id, status: "in_progress", removeBlocks: [ship.id] })
  assert.equal(store.get(ship.id)?.status, "completed")
})

const call = (toolCallId: string, toolName: string, input: object) => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId, toolName, input }],
})
const result = (toolCallId: string, toolName: string, output: unknown) => ({
  role: "tool",
  content: [{ type: "tool-result", toolCallId, toolName, output }],
})

test("a rebuilt session keeps the tasks and ids its conversation shows", () => {
  const live = createSessionTaskStore()
  const messages: { role: string; content: unknown }[] = [{ role: "user", content: "go" }]
  const run = (toolName: string, input: object, value: unknown) => {
    const id = `call-${messages.length}`
    messages.push(call(id, toolName, input))
    messages.push(result(id, toolName, { type: "text", value: JSON.stringify(value) }))
  }
  const create = (subject: string) => {
    const input = { subject, description: `${subject} it`, activeForm: `${subject}ing` }
    const task = live.create(input)
    run("TaskCreate", input, { task: { id: task.id, subject } })
  }
  const update = (input: Parameters<typeof live.update>[0]) =>
    run("TaskUpdate", input, { task: live.update(input) })
  create("Build")
  create("Ship")
  create("Drop")
  update({ taskId: "2", addBlockedBy: ["1"], owner: "ana" })
  update({ taskId: "1", status: "completed" })
  update({ taskId: "3", status: "deleted" })

  const store = createSessionTaskStore({ restored: restoreSessionTasks(messages) })
  const shape = (task: SessionTask) => ({ ...task, createdAt: 0, updatedAt: 0 })
  assert.deepEqual(store.list().map(shape), live.list().map(shape))
  // The deleted task's id is not handed out again.
  assert.equal(store.create({ subject: "Next", description: "" }).id, "4")
})

test("restoring reads content and prose results, and skips failed calls", () => {
  const restored = restoreSessionTasks([
    call("a", "mcp__cognia-tools__TaskCreate", { subject: "Build", description: "b" }),
    result("a", "mcp__cognia-tools__TaskCreate", {
      type: "content",
      value: [{ type: "text", text: '{"task":{"id":"1","subject":"Build"}}' }],
    }),
    call("b", "TaskCreate", { subject: "Ship", description: "s" }),
    result("b", "TaskCreate", { type: "text", value: "Task #2 created successfully: Ship" }),
    call("c", "TaskUpdate", { taskId: "2", status: "in_progress", addBlockedBy: ["1"] }),
    result("c", "TaskUpdate", { type: "text", value: "Updated task #2 status, blockedBy" }),
    call("d", "TaskUpdate", { taskId: "1", status: "completed" }),
    result("d", "TaskUpdate", { type: "error-text", value: "TaskUpdate failed" }),
    call("e", "TaskUpdate", { taskId: "1", status: "completed" }),
    result("e", "TaskUpdate", { type: "execution-denied", reason: "no" }),
    call("f", "TaskUpdate", { taskId: "1", status: "completed" }),
    result("f", "TaskUpdate", { type: "text", value: "Task not found" }),
  ])
  assert.equal(restored?.nextId, 3)
  assert.deepEqual(
    restored?.tasks.map(({ id, status, blocks, blockedBy }) => ({ id, status, blocks, blockedBy })),
    [
      { id: "1", status: "pending", blocks: ["2"], blockedBy: [] },
      { id: "2", status: "in_progress", blocks: [], blockedBy: ["1"] },
    ]
  )
})

test("an edge to a task the conversation no longer shows is dropped, its id is not reused", () => {
  const restored = restoreSessionTasks([
    result("z", "TaskUpdate", {
      type: "text",
      value: JSON.stringify({
        task: { id: "7", subject: "Ship", description: "", status: "pending", blockedBy: ["5"] },
      }),
    }),
  ])
  assert.equal(restored?.nextId, 8)
  assert.deepEqual(restored?.tasks[0]?.blockedBy, [])
  assert.equal(restoreSessionTasks([{ role: "user", content: "hi" }]), undefined)
  assert.equal(restoreSessionTasks(undefined), undefined)
})
