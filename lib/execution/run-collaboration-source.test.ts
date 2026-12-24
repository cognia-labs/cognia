/** @jest-environment jsdom */
import { waitFor } from "@testing-library/react"
import { liveQuery } from "dexie"

import type { AgentTeamChildRun, AgentTeamEvidence } from "@cognia/agent-orchestration/records"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"

import {
  appendAgentTeamTrajectory,
  createAgentTeamChildRun,
  createAgentTeamRun,
  createAgentTeamSteeringReceipt,
  putAgentTeamEvidenceContent,
} from "@/lib/db/agent-team-runtime"
import { recordBotInvocationCost } from "@/lib/bot/runtime/run-cost"
import type { PeerMessageRow } from "@/lib/db/peer-messages"
import { putRunModelCall } from "@/lib/db/run-model-calls"
import { getDb } from "@/lib/db/schema"
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import {
  COLLABORATION_PAGE,
  readRunCollaboration,
  readRunMaterial,
  type RunCollaborationSource,
} from "./run-collaboration-source"

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

const RUN = "execution:team:run-1"
const read = (after?: number) => readRunCollaboration(RUN, after)

function executionRun(id: string, patch: Partial<ExecutionRun> = {}): ExecutionRun {
  return {
    id,
    kind: "team",
    sourceId: id.replace("execution:team:", ""),
    title: id,
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
    ...patch,
  }
}

async function seedRun(id = "run-1", patch: Partial<ExecutionRun> = {}) {
  await createAgentTeamRun({
    id,
    teamId: "team",
    objective: "Fix the export",
    status: "running",
    priority: 0,
    decisionVersion: 0,
    createdAt: 1,
    updatedAt: 1,
  })
  await getDb().executionRuns.put(executionRun(`execution:team:${id}`, patch))
}

const child = (id: string, patch: Partial<AgentTeamChildRun> = {}): AgentTeamChildRun => ({
  id,
  runId: "run-1",
  teamId: "team",
  teammateId: "fe",
  taskId: "t1",
  repositoryId: "repo",
  status: "running",
  attempt: 1,
  resourceUsage: {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    wallTimeMs: 0,
    toolTimeMs: 0,
    attempts: 0,
    failures: 0,
  },
  createdAt: 2,
  updatedAt: 2,
  ...patch,
})

const append = (
  kind: Parameters<typeof appendAgentTeamTrajectory>[0]["kind"],
  createdAt: number,
  extra: { payload?: Record<string, unknown>; childRunId?: string; runId?: string } = {}
) =>
  appendAgentTeamTrajectory({
    runId: "run-1",
    kind,
    correlationId: `${kind}:${createdAt}`,
    createdAt,
    ...extra,
  })

const planPayload = { reason: "started", tasks: [], members: [] }

describe("the record of one run", () => {
  it("is absent for anything but a Squad run this device holds", async () => {
    await expect(read()).resolves.toBeUndefined()
    await getDb().executionRuns.put(executionRun("chat", { kind: "agent-turn" }))
    await expect(readRunCollaboration("chat")).resolves.toBeUndefined()
    await getDb().executionRuns.put(executionRun(RUN))
    await expect(read()).resolves.toBeUndefined()
  })

  it("keeps what the view needs and leaves tool calls out", async () => {
    await seedRun()
    await createAgentTeamChildRun(child("c1"))
    await append("plan_recorded", 1, { payload: planPayload })
    await append("child_created", 2, { childRunId: "c1", payload: { access: "write" } })
    await append("model_turn_started", 3, { childRunId: "c1" })
    await append("tool_intent", 4, { childRunId: "c1", payload: { input: { secret: "x" } } })
    await append("checkpoint", 5, { childRunId: "c1", payload: { replay: "safe" } })
    await append("checkpoint", 6, { childRunId: "c1", payload: { paused: true } })
    await append("run_controlled", 7, { payload: { action: "pause", childCount: 1 } })
    await append("model_turn_completed", 8, {
      childRunId: "c1",
      payload: { usage: { totalTokens: 12 } },
    })
    await append("child_failed", 9, { childRunId: "c1", payload: { error: "boom" } })
    const result = (await read())!
    expect(result.events).toEqual([
      expect.objectContaining({ kind: "plan_recorded", sequence: 1 }),
      { kind: "attempt", sequence: 2, at: 2, attemptId: "c1", phase: "queued" },
      { kind: "attempt", sequence: 3, at: 3, attemptId: "c1", phase: "started" },
      { kind: "attempt", sequence: 6, at: 6, attemptId: "c1", phase: "paused" },
      { kind: "control", sequence: 7, at: 7, action: "pause" },
      { kind: "attempt", sequence: 8, at: 8, attemptId: "c1", phase: "completed", tokens: 12 },
      { kind: "attempt", sequence: 9, at: 9, attemptId: "c1", phase: "failed", error: "boom" },
    ])
    expect(JSON.stringify(result)).not.toContain("secret")
    expect(result).toMatchObject({ cursor: 9, complete: true })
    expect(result.board).toBeUndefined()
  })

  it("never reads another run of the same Squad", async () => {
    await seedRun()
    await seedRun("run-2")
    await createAgentTeamChildRun(child("other", { runId: "run-2" }))
    await append("run_controlled", 3, { runId: "run-2", payload: { action: "stop" } })
    expect(await read()).toMatchObject({ events: [], attempts: [] })
  })

  it("continues from a cursor, and says when there is more", async () => {
    await seedRun()
    await getDb().agentTeamTrajectory.bulkAdd(
      Array.from({ length: COLLABORATION_PAGE + 1 }, (_, index) => ({
        id: `e${index}`,
        runId: "run-1",
        sequence: index + 1,
        kind: "run_controlled" as const,
        correlationId: `e${index}`,
        payload: { action: "steer" },
        createdAt: index,
      }))
    )
    const first = (await read())!
    expect(first).toMatchObject({ cursor: COLLABORATION_PAGE, complete: false })
    const rest = (await read(first.cursor))!
    expect(rest).toMatchObject({ cursor: COLLABORATION_PAGE + 1, complete: true })
    expect(rest.events).toHaveLength(1)
    expect(await read(rest.cursor)).toMatchObject({ events: [], cursor: rest.cursor })
  })

  it("lists attempts, instructions and results, not every step", async () => {
    await seedRun()
    await createAgentTeamChildRun(child("c1", { waitingReason: "scheduler_admission" }))
    await createAgentTeamSteeringReceipt({
      id: "s1",
      runId: "run-1",
      childRunId: "c1",
      message: "private words",
      status: "queued",
      createdAt: 3,
      updatedAt: 3,
    })
    const evidence = (id: string, kind: AgentTeamEvidence["kind"]): AgentTeamEvidence => ({
      id,
      runId: "run-1",
      childRunId: "c1",
      taskId: "t1",
      kind,
      title: kind,
      createdAt: 4,
    })
    await putAgentTeamEvidenceContent(evidence("e1", "outcome"), "Fixed the fonts")
    await putAgentTeamEvidenceContent(evidence("e2", "command"), "ls")
    await putAgentTeamEvidenceContent(evidence("e3", "pull_request"))
    const result = (await read())!
    expect(result.attempts).toMatchObject([
      { id: "c1", taskId: "t1", memberId: "fe", waitingReason: "scheduler_admission" },
    ])
    expect(result.instructions).toEqual([
      { id: "s1", attemptId: "c1", status: "queued", createdAt: 3, updatedAt: 3 },
    ])
    expect(result.materials.map(({ id, hasContent }) => [id, hasContent])).toEqual([
      ["e1", true],
      ["e3", false],
    ])
  })

  it("borrows names from the board for a run that recorded no plan, once", async () => {
    await seedRun()
    await createAgentTeamChildRun(child("c1"))
    const db = getDb()
    await db.agentTeamTasks.bulkPut([
      {
        id: "t1",
        teamId: "team",
        title: "Load fonts",
        dependencies: ["t9"],
        status: "completed",
        order: 1,
      },
      {
        id: "t9",
        teamId: "team",
        title: "Another run's",
        dependencies: [],
        status: "pending",
        order: 0,
      },
    ] as never)
    await db.agentTeammates.bulkPut([
      { id: "fe", teamId: "team", name: "Front end", role: "teammate" },
      { id: "idle", teamId: "team", name: "Idle", role: "teammate" },
    ] as never)
    const first = (await read())!
    expect(first.board).toEqual({
      tasks: [{ id: "t1", title: "Load fonts", dependencies: [], status: "completed", order: 1 }],
      members: [{ id: "fe", name: "Front end", role: "teammate" }],
    })
    await append("run_controlled", 3, { payload: { action: "pause" } })
    expect((await read(1))!.board).toBeUndefined()
  })
})

describe("a run's neighbours", () => {
  const message = (id: string, patch: Partial<PeerMessageRow>): PeerMessageRow => ({
    id,
    kind: "request",
    status: "running",
    revision: 1,
    fromKey: "squad:team",
    fromName: "Export Squad",
    toKey: "bot:other",
    toName: "Reviewer",
    workspaceId: "ws",
    digest: "d",
    chainId: id,
    chain: ["squad:team"],
    depth: 1,
    subject: "Check the patch",
    text: "secret text",
    materials: [],
    createdAt: 10,
    updatedAt: 10,
    ...patch,
  })
  const docksOf = (result: RunCollaborationSource) =>
    result.docks.map(({ side, link, name, kind, runId }) => [side, link, name, kind, runId])

  it("name the run that started it and the parties it asked", async () => {
    await getDb().executionRuns.put(
      executionRun("bot-run", { kind: "bot", sourceId: "triage", title: "Triage" })
    )
    await seedRun("run-1", {
      parentRunId: "bot-run",
      latestSnapshot: {
        usage: {
          promptTokens: 1,
          completionTokens: 1,
          totalTokens: 70,
          costUsd: 0.5,
          wallTimeMs: 1,
        },
      } as never,
    })
    await getDb().executionRuns.bulkPut([
      executionRun("ask", { kind: "delegation", sourceId: "peer:m1" }),
      executionRun("review-run", { kind: "bot", sourceId: "other", parentRunId: "ask" }),
    ])
    await getDb().peerMessages.bulkPut([
      message("m1", { sourceRunId: RUN, delegationRunId: "ask", targetRunId: "review-run" }),
      message("m2", { kind: "notice", status: "stored", sourceRunId: RUN, createdAt: 11 }),
    ])
    const price = { source: "pricing", inputTokens: 5, outputTokens: 0 } as const
    await recordBotInvocationCost("review-run", "a", { ...price, costUsd: 0.25, inputTokens: 25 })
    await recordBotInvocationCost("review-run", "b", { ...price, costUsd: null })
    await recordBotInvocationCost("bot-run", "a", { ...price, costUsd: 0 })
    const result = (await read())!
    expect(docksOf(result)).toEqual([
      ["upstream", "started", "Triage", "bot", "bot-run"],
      ["downstream", "request", "Reviewer", "bot", "review-run"],
      ["downstream", "notice", "Reviewer", "bot", undefined],
    ])
    expect(result.chain).toEqual({ runs: 3, tokens: 105, costUsd: 0.75, partial: true })
    expect(JSON.stringify(result.docks)).not.toContain("secret text")
  })

  it("reach across the request that started it, and name the asker once", async () => {
    await getDb().executionRuns.bulkPut([
      executionRun("asker", { kind: "bot", sourceId: "triage" }),
      executionRun("ask", { kind: "delegation", sourceId: "peer:m1" }),
    ])
    await seedRun("run-1", { parentRunId: "ask" })
    await getDb().peerMessages.put(
      message("m1", {
        fromKey: "bot:triage",
        fromName: "Triage",
        toKey: "squad:team",
        sourceRunId: "asker",
        delegationRunId: "ask",
        targetRunId: RUN,
      })
    )
    const result = (await read())!
    expect(docksOf(result)).toEqual([["upstream", "request", "Triage", "bot", "asker"]])
    expect(result.chain).toMatchObject({ runs: 2, partial: false })
  })

  it("list a Squad its members started, and have no total for a run on its own", async () => {
    await seedRun()
    expect((await read())!.chain).toBeUndefined()
    await getDb().executionRuns.bulkPut([
      executionRun("turn", { kind: "agent-turn", parentRunId: RUN }),
      executionRun("execution:team:run-2", { title: "Helpers", parentRunId: "turn" }),
      executionRun("execution:team:run-3", {
        title: "Deeper",
        parentRunId: "execution:team:run-2",
      }),
    ])
    const result = (await read())!
    expect(docksOf(result)).toEqual([
      ["downstream", "started", "Helpers", "squad", "execution:team:run-2"],
    ])
    expect(result.chain).toMatchObject({ runs: 3 })
  })
})

it("a live view follows the run, and the parties it asked", async () => {
  await seedRun()
  await getDb().peerMessages.put({
    id: "m1",
    kind: "request",
    status: "awaiting_approval",
    revision: 1,
    fromKey: "squad:team",
    fromName: "Export Squad",
    toKey: "bot:other",
    toName: "Reviewer",
    workspaceId: "ws",
    digest: "d",
    chainId: "m1",
    chain: ["squad:team"],
    depth: 1,
    sourceRunId: RUN,
    subject: "Check",
    text: "",
    materials: [],
    createdAt: 1,
    updatedAt: 1,
  })
  const seen: string[] = []
  const subscription = liveQuery(() => read()).subscribe((source) =>
    seen.push(`${source?.events.length} ${source?.docks[0]?.status}`)
  )
  try {
    await waitFor(() => expect(seen.at(-1)).toBe("0 awaiting_approval"))
    await append("plan_recorded", 1, { payload: planPayload })
    await waitFor(() => expect(seen.at(-1)).toBe("1 awaiting_approval"))
    await getDb().peerMessages.update("m1", { status: "declined" })
    await waitFor(() => expect(seen.at(-1)).toBe("1 declined"))
  } finally {
    subscription.unsubscribe()
  }
})

describe("opening a material", () => {
  const put = (id: string, runId: string, content: string | Uint8Array, mimeType?: string) =>
    putAgentTeamEvidenceContent(
      { id, runId, taskId: "t1", kind: "outcome", title: id, createdAt: 1 },
      content,
      mimeType
    )

  it("returns the text of this run's own material only", async () => {
    await seedRun()
    await put("mine", "run-1", "Fixed the fonts")
    await put("theirs", "run-2", "Not yours")
    await put("picture", "run-1", new Uint8Array([1, 2]), "image/png")
    await expect(readRunMaterial(RUN, "mine")).resolves.toEqual({
      text: "Fixed the fonts",
      truncated: false,
    })
    await expect(readRunMaterial(RUN, "theirs")).resolves.toBeUndefined()
    await expect(readRunMaterial(RUN, "picture")).resolves.toBeUndefined()
    await expect(readRunMaterial(RUN, "missing")).resolves.toBeUndefined()
  })

  it("says when it had to shorten a long one", async () => {
    await seedRun()
    await put("long", "run-1", "x".repeat(60_001))
    const material = await readRunMaterial(RUN, "long")
    expect(material).toMatchObject({ truncated: true })
    expect(material!.text).toHaveLength(60_000)
  })
})

describe("where the tokens went", () => {
  it("is absent for a run whose calls were not recorded", async () => {
    await seedRun()
    expect(await read()).not.toHaveProperty("calls")
  })

  it("splits the run's own calls, and follows them live", async () => {
    await seedRun()
    const call = {
      runId: RUN,
      phase: "work" as const,
      taskId: "t1",
      at: 1,
      durationMs: 1,
      outcome: "ok" as const,
      inputTokens: 10,
      outputTokens: 2,
      cacheReadTokens: 30,
      cacheCreationTokens: 0,
    }
    await putRunModelCall({ ...call, id: "a" })
    await putRunModelCall({ ...call, id: "elsewhere", runId: "execution:team:run-2" })
    expect((await read())?.calls).toMatchObject({
      calls: 1,
      tokens: 12,
      cacheRead: 30,
      tasks: [{ taskId: "t1", tokens: 12 }],
    })
    const seen: (number | undefined)[] = []
    const live = liveQuery(() => read()).subscribe((source) => seen.push(source?.calls?.tokens))
    await waitFor(() => expect(seen).toEqual([12]))
    await putRunModelCall({ ...call, id: "b", phase: "review" })
    await waitFor(() => expect(seen.at(-1)).toBe(24))
    live.unsubscribe()
  })
})

it("counts what a person added to the token limit", async () => {
  await seedRun()
  await getDb().agentTeamRuns.update("run-1", {
    executionConstraints: { version: 1, teamConfig: { tokenBudget: 1_000 } } as never,
  })
  expect((await read())?.run.maxTokens).toBe(1_000)
  await getDb().executionRunInterrupts.put({
    id: "ask-1",
    runId: RUN,
    status: "approved",
    reviewKind: "budget_extension",
    decision: { kind: "budget_extension", extraTokens: 500 },
    createdAt: 1,
  } as never)
  expect((await read())?.run.maxTokens).toBe(1_500)
})
