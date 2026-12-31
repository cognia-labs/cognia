import {
  createScheduledTaskInput,
  normalizeWorkflowTaskPayload,
  taskImportRow,
  taskVersion,
  taskActionTargetWire,
  taskOccurrenceTargetWire,
  taskRunTargetWire,
  taskCancelTargetWire,
  manualRunTargetWire,
  taskPayloadIssues,
  updateScheduledTaskInput,
  scheduledTaskType,
} from "./task-wire"
import { TASK_EVENT_OUTCOMES, type ScheduledTaskType } from "@/types/scheduler"
import { z } from "zod"

it("serializes every scheduler kind with typed dates for import and creation", () => {
  const kinds: Record<ScheduledTaskType, ScheduledTaskType> = scheduledTaskType.enum
  const now = new Date("2030-03-01T00:00:00.000Z")
  for (const type of Object.values(kinds)) {
    const input = { name: "name", type, trigger: { type: "once", runAt: now } }
    expect(createScheduledTaskInput.parse(input).trigger).toEqual({
      type: "once",
      runAt: now.toISOString(),
    })
    expect(
      taskImportRow.safeParse({ ...input, id: "id", createdAt: now, updatedAt: now }).success
    ).toBe(true)
  }
})
it("exports a JSON shape for partial edits and rejects invalid wall dates", () => {
  expect(z.toJSONSchema(updateScheduledTaskInput)).toHaveProperty("properties.trigger.properties")
  expect(updateScheduledTaskInput.parse({ trigger: { dependsOn: ["a"] } })).toEqual({
    trigger: { dependsOn: ["a"] },
  })
  expect(updateScheduledTaskInput.safeParse({ endAt: "2027-02-29T00:00:00Z" }).success).toBe(false)
  const outcomes = [...TASK_EVENT_OUTCOMES]
  expect(updateScheduledTaskInput.parse({ trigger: { outcomes } })).toEqual({
    trigger: { outcomes },
  })
  for (const outcomes of [[], ["done"]])
    expect(updateScheduledTaskInput.safeParse({ trigger: { outcomes } }).success).toBe(false)
})

it("checks delivery targets and monitor conditions without stripping executor inputs", () => {
  const payload = {
    adapterId: "a",
    conversationKey: "chat",
    segments: [{ type: "text", text: "message" }],
  }
  expect(taskPayloadIssues("connection:outbound:send", payload)).toEqual([])
  expect(payload.segments[0].text).toBe("message")
  expect(taskPayloadIssues("connection:outbound:send", { ...payload, segments: [{}] })).toEqual([
    "segments",
  ])
  expect(taskPayloadIssues("connection:scheduled:digest", payload)).toEqual([
    "characterId",
    "prompt",
  ])
  expect(taskPayloadIssues("monitor", { condition: { kind: "jobOutput", jobId: "j" } })).toEqual([
    "condition",
  ])
  expect(taskPayloadIssues("monitor", { condition: { kind: "jobExit", jobId: "j" } })).toEqual([])
})

it("T130 requires a full action target, preserving a legacy null revision", () => {
  const valid = {
    taskId: "task-1",
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedDefinitionRevision: null,
  }
  expect(taskActionTargetWire.safeParse({ ...valid, taskId: "" }).success).toBe(false)
  expect(taskActionTargetWire.parse(valid)).toEqual(valid)
  expect(taskOccurrenceTargetWire.safeParse(valid).success).toBe(false)
  for (const expectedNextRunAt of [null, "2030-03-02T00:00:00.000Z"]) {
    const slot = { ...valid, expectedNextRunAt }
    expect(taskOccurrenceTargetWire.parse(slot)).toEqual(slot)
    expect(taskActionTargetWire.safeParse(slot).success).toBe(false)
  }
  expect(
    taskActionTargetWire.safeParse({ ...valid, expectedDefinitionRevision: undefined }).success
  ).toBe(false)
  expect(
    taskActionTargetWire.safeParse({ ...valid, expectedCreatedAt: "not a date" }).success
  ).toBe(false)
  expect(taskActionTargetWire.safeParse({ ...valid, confirmStop: true }).success).toBe(false)
})

it("T108 rejects a missing or loose run revision at the wire boundary", () => {
  const target = { taskId: "t", runId: "r", expectedRunRevision: "v1" }
  expect(taskRunTargetWire.parse(target)).toEqual(target)
  for (const key of Object.keys(target)) {
    for (const value of [undefined, "", null, 1]) {
      expect(taskRunTargetWire.safeParse({ ...target, [key]: value }).success).toBe(false)
    }
  }
  expect(taskRunTargetWire.safeParse({ ...target, extra: true }).success).toBe(false)
})

it("T001 validates the creation time on reviewed imports and reads previous previews", () => {
  const review = { id: "one", updatedAt: "2026-03-05T00:00:00.000Z" }
  const current = { ...review, createdAt: "2026-03-01T00:00:00.000Z" }
  expect(taskVersion.parse(review)).toEqual(review)
  expect(taskVersion.parse(current)).toEqual(current)
  expect(taskVersion.safeParse({ ...review, createdAt: "not-a-date" }).success).toBe(false)
})

it("T007 T108 admits optional occurrence binding for a manual run only", () => {
  const target = {
    taskId: "same",
    expectedUpdatedAt: "2026-01-02T00:00:00.000Z",
    expectedCreatedAt: "2026-01-01T00:00:00.000Z",
    expectedDefinitionRevision: "v1",
  }
  expect(manualRunTargetWire.parse(target)).toEqual(target)
  const bound = { ...target, expectedNextRunAt: null }
  expect(manualRunTargetWire.parse(bound)).toEqual(bound)
  for (const expectedManualException of [null, { limit: true, deadline: 1, once: false }]) {
    const approved = { ...bound, expectedManualException }
    expect(manualRunTargetWire.parse(approved)).toEqual(approved)
    expect(taskOccurrenceTargetWire.safeParse(approved).success).toBe(false)
  }
  expect(
    manualRunTargetWire.safeParse({ ...bound, expectedManualException: { once: true } }).success
  ).toBe(false)
  expect(taskActionTargetWire.safeParse(bound).success).toBe(false)
  const legacy = { taskId: "same", runId: "r", expectedRunRevision: null }
  expect(taskCancelTargetWire.parse(legacy)).toEqual(legacy)
  expect(taskRunTargetWire.safeParse(legacy).success).toBe(false)
})

it("uses the executor's normalized deployment and trigger during import", () => {
  expect(
    normalizeWorkflowTaskPayload({
      workflowId: " live ",
      environment: " staging ",
      triggerId: " clock ",
      idempotencyKey: " shared ",
      inputs: { prompt: " data " },
    })
  ).toEqual({
    ok: true,
    payload: {
      workflowId: "live",
      environment: "staging",
      triggerId: "clock",
      idempotencyKey: "shared",
      inputs: { prompt: " data " },
    },
  })
  expect(normalizeWorkflowTaskPayload({ workflowId: "  " })).toMatchObject({ ok: false })
})

it.each<[ScheduledTaskType, Record<string, unknown>, string[]]>([
  ["chat", { prompt: "hello", sessionId: 42, teamId: [] }, ["sessionId", "teamId"]],
  [
    "agent",
    { characterId: "agent", executionContext: { projectId: [] } },
    ["executionContext.projectId"],
  ],
  ["skill", { prompt: "hello", skillId: "ok", sessionId: "  " }, ["sessionId"]],
  ["goal", { objective: "x", characterId: false }, ["characterId"]],
  ["twin", { twinId: "t", kind: "ingest", sourceIds: ["ok", ""] }, ["sourceIds"]],
  ["twin", { twinId: "t", kind: "unknown" }, ["kind"]],
  ["workflow", { workflowId: "live", environment: 5, triggerId: {} }, ["environment", "triggerId"]],
  ["workflow", { workflowId: "live", idempotencyKey: false }, ["idempotencyKey"]],
])("T001 refuses malformed optional %s references before import", (type, payload, invalid) => {
  expect(taskPayloadIssues(type, payload)).toEqual(invalid)
})

it("T001/T041 reports each malformed inline script field once", () => {
  expect(
    taskPayloadIssues("script", {
      language: "go",
      code: " ",
      working_dir: 1,
      args: [1, "bad\0arg"],
      env: { "bad-key": "value", NUMBER: 10 },
      use_sandbox: "no",
      timeout_secs: "30",
      memory_mb: 128,
    }).sort()
  ).toEqual([
    "args",
    "code",
    "env",
    "language",
    "memory_mb",
    "timeout_secs",
    "use_sandbox",
    "working_dir",
  ])
})

it("T066 round-trips extended occurrence instants but rejects impossible calendar dates", () => {
  const original = new Date(5_000_000_000_000_000)
  const input = {
    name: "last",
    type: "workflow",
    trigger: {
      type: "interval",
      intervalMs: 5_000_000_000_000_000,
      nextRunOverride: { runAt: new Date("2030-03-01T00:00:00Z"), replacesSlot: original },
    },
  }
  expect(createScheduledTaskInput.parse(input).trigger).toMatchObject({
    nextRunOverride: { replacesSlot: original.toISOString() },
  })
  const target = {
    taskId: "last",
    expectedCreatedAt: "2030-01-01T00:00:00.000Z",
    expectedUpdatedAt: "2030-01-01T00:00:00.000Z",
    expectedDefinitionRevision: null,
    expectedNextRunAt: original,
  }
  expect(taskOccurrenceTargetWire.parse(target).expectedNextRunAt).toBe(original.toISOString())
  for (const bad of ["+160001-02-29T00:00:00.000Z", "+999999-01-01T00:00:00.000Z", "not-a-date"]) {
    expect(taskOccurrenceTargetWire.safeParse({ ...target, expectedNextRunAt: bad }).success).toBe(
      false
    )
  }
})

it("carries run conditions, with the filter their view had, and refuses other shapes", () => {
  const conditions = [
    { kind: "new-commits" },
    {
      kind: "matching-issues",
      viewId: "assigned",
      filter: { priorities: ["urgent"], issueProjectIds: ["p"] },
    },
  ]
  expect(updateScheduledTaskInput.parse({ config: { conditions } })).toEqual({
    config: { conditions },
  })
  for (const bad of [
    { kind: "matching-issues" },
    { kind: "weather" },
    { kind: "matching-issues", viewId: "all", filter: { priorities: ["whenever"] } },
  ])
    expect(updateScheduledTaskInput.safeParse({ config: { conditions: [bad] } }).success).toBe(
      false
    )
})
