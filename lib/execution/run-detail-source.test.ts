/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { completeBotRunStep } from "@/lib/db/bot-run-steps"
import { recordBotInvocationCost } from "@/lib/bot/runtime/run-cost"
import { createAgentTeamRun, putAgentTeamEvidenceContent } from "@/lib/db/agent-team-runtime"
import { readExecutionRunDetailForDevice, readExecutionRunDetailSources } from "./run-detail-source"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)
it("reads exact Bot approval and result from their existing run-scoped records", async () => {
  await getDb().executionRuns.put({
    id: "bot",
    kind: "bot",
    sourceId: "install",
    title: "Bot",
    status: "waiting",
    currentRevision: 2,
    startedAt: 1,
    updatedAt: 1,
  })
  await getDb().executionRunEvents.bulkPut([
    {
      id: "private",
      runId: "bot",
      seq: 1,
      ts: 1,
      type: "resource.changed",
      visibility: "private",
      payload: { path: "/private" },
    },
    {
      id: "visible",
      runId: "bot",
      seq: 2,
      ts: 2,
      type: "step.completed",
      visibility: "summary",
      payload: {},
    },
  ])
  const detail = {
    snapshot: { id: "digest", diff: "exact approved diff" },
    approvedActions: [{ actionId: "openPr", input: { title: "Fix" } }],
  }
  await getDb().executionRunInterrupts.bulkPut([
    {
      id: "approval",
      runId: "bot",
      type: "bot_approval",
      status: "pending",
      title: "Publish",
      approvalDetail: detail,
      createdAt: 1,
      expiresAt: 100,
    },
    {
      id: "foreign",
      runId: "other",
      type: "bot_approval",
      status: "pending",
      title: "Other",
      createdAt: 1,
      expiresAt: 100,
    },
  ])
  await completeBotRunStep("bot", "__host:result", {
    status: "completed",
    output: { review: "result" },
  })
  const result = await readExecutionRunDetailSources("bot")
  expect(result.events.map((event) => event.id)).toEqual(["visible"])
  expect(result.interrupts).toEqual([
    expect.objectContaining({ id: "approval", approvalDetail: detail }),
  ])
  expect(result.botResult).toEqual({ status: "completed", output: { review: "result" } })
  expect((await readExecutionRunDetailSources("bot", true)).events).toHaveLength(2)
})
it("returns no unrelated records for a missing run and rejects malformed IDs", async () => {
  await expect(readExecutionRunDetailSources("missing")).resolves.toEqual({
    events: [],
    interrupts: [],
  })
  await expect(readExecutionRunDetailSources("")).rejects.toThrow("runId")
})
it("summarizes a Bot run's model spend from its cost ledger, and omits it when nothing was called", async () => {
  await getDb().executionRuns.put({
    id: "bot",
    kind: "bot",
    sourceId: "install",
    title: "Bot",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
  })
  expect((await readExecutionRunDetailSources("bot")).botCost).toBeUndefined()
  await recordBotInvocationCost("bot", "answer", {
    costUsd: 0.25,
    source: "pricing",
    inputTokens: 1000,
    outputTokens: 200,
  })
  await recordBotInvocationCost("bot", "review", {
    costUsd: null,
    source: "unknown",
    inputTokens: 10,
    outputTokens: 2,
  })
  expect((await readExecutionRunDetailSources("bot")).botCost).toEqual({
    spentUsd: 0.25,
    unpricedInvocations: 1,
    invocations: 2,
    tokens: 1212,
  })
})

describe("a paired device's read", () => {
  beforeEach(async () => {
    await createAgentTeamRun({
      id: "run",
      teamId: "team",
      objective: "Fix",
      status: "running",
      priority: 0,
      decisionVersion: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    await getDb().executionRuns.put({
      id: "execution:team:run",
      kind: "team",
      sourceId: "run",
      title: "Fix",
      status: "running",
      currentRevision: 0,
      startedAt: 1,
      updatedAt: 1,
    })
  })

  it("is the run detail unless it asks for the collaboration", async () => {
    await expect(readExecutionRunDetailForDevice({ runId: "execution:team:run" })).resolves.toEqual(
      expect.objectContaining({ run: expect.objectContaining({ id: "execution:team:run" }) })
    )
    const answer = await readExecutionRunDetailForDevice({
      runId: "execution:team:run",
      collaborationAfter: 0,
    })
    expect(answer).toEqual({
      events: [],
      interrupts: [],
      collaboration: expect.objectContaining({ cursor: 0, complete: true }),
    })
  })

  it("opens a material, and answers an unknown one or run with nothing", async () => {
    await putAgentTeamEvidenceContent(
      { id: "e1", runId: "run", taskId: "t1", kind: "outcome", title: "Done", createdAt: 1 },
      "Fixed"
    )
    const open = (runId: string, materialId: string) =>
      readExecutionRunDetailForDevice({ runId, materialId })
    await expect(open("execution:team:run", "e1")).resolves.toMatchObject({
      material: { text: "Fixed", truncated: false },
    })
    await expect(open("execution:team:run", "e2")).resolves.toEqual({ events: [], interrupts: [] })
    await expect(open("missing", "e1")).resolves.toEqual({ events: [], interrupts: [] })
    await expect(open("", "e1")).rejects.toThrow("runId")
  })
})

it("includes descendant agent-turn tool_approval interrupts for a Bot run with their real runId", async () => {
  await getDb().executionRuns.bulkPut([
    {
      id: "run_bot_1",
      kind: "bot",
      sourceId: "install_1",
      title: "Bot",
      status: "running",
      currentRevision: 1,
      startedAt: 1,
      updatedAt: 1,
    },
    {
      id: "execution:tool:child-1",
      parentRunId: "run_bot_1",
      kind: "agent-turn",
      sourceId: "execution:tool:child-1",
      sessionId: "s-1",
      title: "Bot: Demo",
      status: "waiting",
      currentRevision: 2,
      startedAt: 2,
      updatedAt: 2,
    },
    {
      id: "execution:tool:unrelated",
      kind: "agent-turn",
      sourceId: "execution:tool:unrelated",
      sessionId: "s-other",
      title: "Other turn",
      status: "waiting",
      currentRevision: 1,
      startedAt: 3,
      updatedAt: 3,
    },
  ])
  await getDb().executionRunInterrupts.bulkPut([
    {
      id: "tool-interrupt:execution:tool:child-1:req-1",
      runId: "execution:tool:child-1",
      type: "tool_approval",
      status: "pending",
      title: "Approve Bash",
      toolName: "Bash",
      requestDigest: "req-1",
      createdAt: 10,
      expiresAt: 1000,
    },
    {
      id: "tool-interrupt:execution:tool:unrelated:req-2",
      runId: "execution:tool:unrelated",
      type: "tool_approval",
      status: "pending",
      title: "Approve Write",
      toolName: "Write",
      requestDigest: "req-2",
      createdAt: 11,
      expiresAt: 1000,
    },
  ])
  const result = await readExecutionRunDetailSources("run_bot_1")
  expect(result.interrupts).toEqual([
    expect.objectContaining({
      id: "tool-interrupt:execution:tool:child-1:req-1",
      runId: "execution:tool:child-1",
      type: "tool_approval",
    }),
  ])
})
