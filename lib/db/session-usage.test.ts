// Coverage for the session-usage CRUD + aggregator layer.

import {
  bookedUsdByRun,
  listUsageForSession,
  pruneSessionUsageOlderThan,
  isLocalSpend,
  listLocalUsageForProjectSince,
  recordConnectorUsage,
  recordExternalAgentUsage,
  recordGoalUsage,
  recordImportedUsage,
  recordSurfaceUsage,
  recordResultUsage,
  resultUsageRow,
  recordTeamUsage,
  recordWorkflowStepUsage,
  externalAgentSurfaceUsage,
  externalAgentUsageRow,
  surfaceUsageFromUsageInfo,
  swallowUsageWrite,
  topByCost,
  totalsByAllSessions,
  totalsBySession,
  upsertSessionUsage,
  type SessionUsageRow,
} from "./session-usage"
import { getDb } from "./schema"
import { createDbTestFixture } from "./test-fixture"
import { isUnpricedUsageRow } from "@/lib/usage/session-analytics"
import type { SDKResultMessage } from "@cognia/agent-config-types"

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().sessionUsage.clear()
})
afterAll(dbFixture.dispose)

function row(
  id: string,
  sessionId: string,
  partial: Partial<SessionUsageRow> = {}
): SessionUsageRow {
  return {
    messageId: id,
    sessionId,
    at: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    durationMs: 0,
    ...partial,
  }
}

describe("bookedUsdByRun", () => {
  it("sums the booked cost of each run's rows, and leaves out runs with none", async () => {
    await getDb().sessionUsage.bulkPut([
      { messageId: "a", sessionId: "s", at: 1, runId: "run-1", costUsd: 0.25 },
      { messageId: "b", sessionId: "s", at: 2, runId: "run-1", costUsd: 0.5 },
      { messageId: "c", sessionId: "s", at: 3, runId: "run-2", costUsd: 0.1 },
      { messageId: "d", sessionId: "s", at: 4, runId: "run-3", costUsd: 1 },
    ] as SessionUsageRow[])
    const booked = await bookedUsdByRun(["run-1", "run-2", "run-none"])
    expect(Object.fromEntries(booked)).toEqual({ "run-1": 0.75, "run-2": 0.1 })
    expect((await bookedUsdByRun([])).size).toBe(0)
  })
})

describe("upsertSessionUsage", () => {
  it("writes a row and round-trips", async () => {
    await upsertSessionUsage(row("m1", "s1", { inputTokens: 100, costUsd: 0.01 }))
    const list = await listUsageForSession("s1")
    expect(list).toHaveLength(1)
    expect(list[0].inputTokens).toBe(100)
    expect(list[0].costUsd).toBe(0.01)
  })

  it("is idempotent on messageId — second put overwrites in place", async () => {
    await upsertSessionUsage(row("m1", "s1", { inputTokens: 100 }))
    await upsertSessionUsage(row("m1", "s1", { inputTokens: 999 }))
    const list = await listUsageForSession("s1")
    expect(list).toHaveLength(1)
    expect(list[0].inputTokens).toBe(999)
  })

  it("ignores rows with empty messageId or sessionId", async () => {
    await upsertSessionUsage(row("", "s1"))
    await upsertSessionUsage(row("m1", ""))
    const all = await getDb().sessionUsage.toArray()
    expect(all).toHaveLength(0)
  })
})

describe("recordExternalAgentUsage", () => {
  it("persists Pi accounting under the chat session and overwrites the same turn", async () => {
    const args = {
      sessionId: "pi-chat",
      messageId: "assistant-1",
      model: "commandcode/model",
      payer: "agent" as const,
      durationMs: 2000,
      usage: {
        promptTokens: 267000,
        completionTokens: 11,
        totalTokens: 267011,
        cacheReadTokens: 42,
        cacheWriteTokens: 6,
        reasoningTokens: 3,
        providerCost: { amount: 0.25, currency: "USD" },
      },
    }
    await recordExternalAgentUsage(args)
    await recordExternalAgentUsage(args)
    expect(await listUsageForSession("pi-chat")).toEqual([
      expect.objectContaining({
        messageId: "assistant-1",
        model: "commandcode/model",
        inputTokens: 267000,
        outputTokens: 11,
        cacheReadTokens: 42,
        cacheCreationTokens: 6,
        reasoningTokens: 3,
        costUsd: 0.25,
        costSource: "sdk",
        costKnown: true,
        durationMs: 2000,
        surface: "chat",
        imported: true,
      }),
    ])
  })

  it("keeps the provider and workspace a Host-run agent turn names", async () => {
    // The Host's member runs build the row themselves and price it at the
    // deployment's rate: Cognia paid, so it is not external spend.
    await upsertSessionUsage(
      externalAgentUsageRow({
        sessionId: "member-chat",
        messageId: "assistant-a1",
        model: "ark-deepseek-v4.1-flash",
        providerId: "deepseek",
        projectId: "project-1",
        usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      })
    )
    const [row] = await listUsageForSession("member-chat")
    expect(row).toMatchObject({
      providerId: "deepseek",
      projectId: "project-1",
      model: "ark-deepseek-v4.1-flash",
    })
    expect(row).not.toHaveProperty("imported")
  })

  it("books nothing for a turn on a Cognia model: the gateway's rows are its spend (F02)", async () => {
    await recordExternalAgentUsage({
      sessionId: "gw-chat",
      messageId: "assistant-gw",
      model: "deepseek-chat",
      providerId: "cognia:external-agent:codex",
      projectId: "project-1",
      payer: "cognia",
      usage: {
        promptTokens: 1000,
        completionTokens: 200,
        totalTokens: 1200,
        // An agent that prices its own calls still reports a figure.
        providerCost: { amount: 0.4, currency: "USD" },
      },
    })
    // Neither its money nor its tokens: the gateway booked both per request.
    expect(await listUsageForSession("gw-chat")).toEqual([])
    expect(await getDb().providerCostDaily.count()).toBe(0)
  })

  it("keeps a turn on the agent's own account out of Cognia's budgets (F02)", async () => {
    await recordExternalAgentUsage({
      sessionId: "own-chat",
      messageId: "assistant-own",
      model: "claude-sonnet-5-5",
      providerId: "cognia:external-agent:claude-code",
      projectId: "project-1",
      payer: "agent",
      usage: {
        promptTokens: 1000,
        completionTokens: 200,
        totalTokens: 1200,
        providerCost: { amount: 2, currency: "USD" },
      },
    })
    const [row] = await listUsageForSession("own-chat")
    expect(row).toMatchObject({
      providerId: "cognia:external-agent:claude-code",
      projectId: "project-1",
      costUsd: 2,
      costSource: "sdk",
      imported: true,
      surface: "chat",
    })
    expect(await getDb().providerCostDaily.count()).toBe(0)
    expect(await listLocalUsageForProjectSince("project-1", 0)).toEqual([])
  })

  it("does not turn unlabelled provider currency into dollars", async () => {
    await recordExternalAgentUsage({
      sessionId: "s",
      messageId: "m",
      payer: "agent",
      usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, providerCost: { amount: 19 } },
    })
    expect((await listUsageForSession("s"))[0]).toMatchObject({
      costUsd: 0,
      costKnown: false,
      costSource: "unknown",
    })
  })
})

describe("recordWorkflowStepUsage", () => {
  it("retracts a previous execution snapshot when its final bill and tokens become zero", async () => {
    const args = { runId: "zero", stepId: "n", stepExecutionId: "a" }
    await recordWorkflowStepUsage({
      ...args,
      usage: {
        inputTokens: 1000,
        outputTokens: 500,
        costUsd: 0.1,
        providerId: "openai",
        model: "gpt-4o",
      },
    })
    await recordWorkflowStepUsage({
      ...args,
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, providerId: "openai", model: "gpt-4o" },
    })
    expect(await listUsageForSession("wf:zero")).toEqual([
      expect.objectContaining({ inputTokens: 0, costUsd: 0, costKnown: true }),
    ])
    expect(
      (await getDb().providerCostDaily.toArray()).reduce((sum, row) => sum + row.totalCostUsd, 0)
    ).toBeCloseTo(0)
  })
  it("shadow-writes a workflow row with synthetic id + surface", async () => {
    const written = await recordWorkflowStepUsage({
      runId: "run1",
      stepId: "n1",
      usage: {
        inputTokens: 100,
        outputTokens: 40,
        cacheReadTokens: 60,
        costUsd: 0.02,
        costSource: "sdk",
        model: "gpt-4o",
        providerId: "openai",
      },
      at: 123,
    })
    expect(written).toMatchObject({
      messageId: "wf:run1:n1",
      sessionId: "wf:run1",
      surface: "workflow",
      model: "gpt-4o",
      providerId: "openai",
      inputTokens: 100,
      cacheReadTokens: 60,
      costUsd: 0.02,
    })
    const list = await listUsageForSession("wf:run1")
    expect(list).toHaveLength(1)
  })

  it("keeps independent step executions and replaces only snapshots of the same execution", async () => {
    for (const [stepExecutionId, costUsd] of [
      ["a", 0.01],
      ["a", 0.02],
      ["b", 0.03],
    ] as const) {
      await recordWorkflowStepUsage({
        runId: "r",
        stepId: "n1",
        stepExecutionId,
        usage: {
          inputTokens: 10,
          outputTokens: 2,
          costUsd,
          costSource: "sdk",
          providerId: "openai",
          model: "gpt-4o",
        },
      })
    }
    const rows = await listUsageForSession("wf:r")
    expect(rows).toHaveLength(2)
    expect(rows.reduce((total, row) => total + row.costUsd, 0)).toBeCloseTo(0.05)
    expect(rows.every((row) => row.runId === "r" && row.attemptId)).toBe(true)
    const daily = await getDb().providerCostDaily.toArray()
    expect(daily.reduce((total, row) => total + row.totalCostUsd, 0)).toBeCloseTo(0.05)
  })

  it("never freezes a bare cost as the provider's: the ledger prices the tokens (F28)", async () => {
    const written = await recordWorkflowStepUsage({
      runId: "r-est",
      stepId: "n1",
      stepExecutionId: "e1",
      usage: {
        inputTokens: 1_000,
        outputTokens: 0,
        costUsd: 99,
        model: "gpt-4o",
        providerId: "openai",
      },
    })
    expect(written?.costSource).not.toBe("sdk")
    expect(written?.costUsd).not.toBe(99)
  })

  it("preserves the legacy key when no step execution identity is available", async () => {
    await recordWorkflowStepUsage({
      runId: "r",
      stepId: "n1",
      usage: { inputTokens: 1, outputTokens: 1 },
    })
    await recordWorkflowStepUsage({
      runId: "r",
      stepId: "n1",
      usage: { inputTokens: 9, outputTokens: 9 },
    })
    const list = await listUsageForSession("wf:r")
    expect(list).toHaveLength(1)
    expect(list[0].inputTokens).toBe(9)
  })

  it("skips stub steps that report zero tokens", async () => {
    const written = await recordWorkflowStepUsage({
      runId: "r",
      stepId: "stub",
      usage: { inputTokens: 0, outputTokens: 0 },
    })
    expect(written).toBeNull()
    expect(await getDb().sessionUsage.toArray()).toHaveLength(0)
  })

  it("no-ops without a runId or stepId", async () => {
    expect(
      await recordWorkflowStepUsage({ runId: "", stepId: "n", usage: { inputTokens: 5 } })
    ).toBeNull()
    expect(
      await recordWorkflowStepUsage({ runId: "r", stepId: "", usage: { inputTokens: 5 } })
    ).toBeNull()
  })
})

describe("recordConnectorUsage", () => {
  it("shadow-writes connector usage with a synthetic id and connector surface", async () => {
    const written = await recordConnectorUsage({
      adapterId: "telegram",
      conversationKey: "telegram:thread-1",
      usage: {
        inputTokens: 12,
        outputTokens: 8,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 2,
        totalCostUsd: 0.004,
        durationMs: 550,
      },
      at: 123_456,
    })

    expect(written).toMatchObject({
      messageId: "conn:telegram:telegram:thread-1:123456",
      sessionId: "conn:telegram",
      surface: "connector",
      inputTokens: 12,
      outputTokens: 8,
      cacheReadTokens: 3,
      cacheCreationTokens: 2,
      costUsd: 0.004,
      durationMs: 550,
    })
    const list = await listUsageForSession("conn:telegram")
    expect(list).toHaveLength(1)
  })

  it("records a cost-only turn that reported no tokens", async () => {
    // A turn carrying real cost is not an empty turn. Dropping it silently lost
    // spend from the billing table — and disagreed with the chat writer
    // (`recordResultUsage`), which applies no emptiness filter at all.
    const written = await recordConnectorUsage({
      adapterId: "telegram",
      conversationKey: "thread",
      usage: { totalCostUsd: 0.001 },
    })
    expect(written).not.toBeNull()
    expect(written?.costUsd).toBe(0.001)
  })

  it("records a fully cache-served turn with zero fresh input/output tokens", async () => {
    const written = await recordConnectorUsage({
      adapterId: "telegram",
      conversationKey: "cached",
      usage: { cacheReadInputTokens: 17_817 },
    })
    expect(written).not.toBeNull()
    expect(written?.cacheReadTokens).toBe(17_817)
  })

  it("skips genuinely empty connector usage and missing ids", async () => {
    expect(
      await recordConnectorUsage({
        adapterId: "telegram",
        conversationKey: "thread",
        usage: {},
      })
    ).toBeNull()
    expect(
      await recordConnectorUsage({
        adapterId: "",
        conversationKey: "thread",
        usage: { inputTokens: 1 },
      })
    ).toBeNull()
    expect(
      await recordConnectorUsage({
        adapterId: "telegram",
        conversationKey: "",
        usage: { inputTokens: 1 },
      })
    ).toBeNull()
    expect(await getDb().sessionUsage.toArray()).toHaveLength(0)
  })
})

describe("recordConnectorUsage attribution", () => {
  it("names who served the reply, so the provider budget and workspace limit count it (F02)", async () => {
    await recordConnectorUsage({
      adapterId: "lark",
      conversationKey: "chat-1",
      providerId: "openai",
      model: "gpt-4o",
      projectId: "project-1",
      usage: { inputTokens: 100, outputTokens: 20, totalCostUsd: 0.01 },
      at: 1000,
    })
    expect(await getDb().providerCostDaily.toArray()).toEqual([
      expect.objectContaining({ providerId: "openai", modelId: "gpt-4o" }),
    ])
    expect(await listLocalUsageForProjectSince("project-1", 0)).toHaveLength(1)
  })
})

describe("recordGoalUsage", () => {
  it("shadow-writes goal usage with a stable goal turn id and goal surface", async () => {
    const written = await recordGoalUsage({
      goalId: "goal-1",
      turnId: "turn-2",
      usage: {
        inputTokens: 20,
        outputTokens: 11,
        cacheReadInputTokens: 4,
        cacheCreationInputTokens: 2,
        totalCostUsd: 0.006,
        durationMs: 900,
      },
      at: 456,
    })

    expect(written).toMatchObject({
      messageId: "goal:goal-1:turn-2",
      sessionId: "goal:goal-1",
      surface: "goal",
      inputTokens: 20,
      outputTokens: 11,
      cacheReadTokens: 4,
      cacheCreationTokens: 2,
      costUsd: 0.006,
      durationMs: 900,
    })
    const list = await listUsageForSession("goal:goal-1")
    expect(list).toHaveLength(1)
  })

  it("lands an attributed goal turn in the provider rollup and the workspace's spend (F02)", async () => {
    await recordGoalUsage({
      goalId: "goal-1",
      turnId: "run-1",
      providerId: "anthropic",
      model: "claude-sonnet-5-5",
      projectId: "project-1",
      runId: "run-1",
      usage: {
        inputTokens: 20,
        outputTokens: 11,
        cacheCreationInputTokens: 10,
        cacheCreation5mInputTokens: 4,
        cacheCreation1hInputTokens: 6,
        serverToolUse: { web_search: 2 },
        totalCostUsd: 0.006,
      },
    })
    const daily = await getDb().providerCostDaily.toArray()
    expect(daily).toEqual([
      expect.objectContaining({ providerId: "anthropic", modelId: "claude-sonnet-5-5" }),
    ])
    expect(daily[0].totalCostUsd).toBeCloseTo(0.006)
    const [row] = await listLocalUsageForProjectSince("project-1", 0)
    expect(row).toMatchObject({
      runId: "run-1",
      // The shared converter keeps what the hand-rolled one dropped.
      cacheCreation5mTokens: 4,
      cacheCreation1hTokens: 6,
      unitBreakdown: { requests: { web_search: 2 } },
    })
  })

  it("takes an SDK runtime's reported zero as the price, not a gap", async () => {
    const written = await recordGoalUsage({
      goalId: "goal-1",
      turnId: "run-2",
      providerId: "anthropic",
      model: "claude-sonnet-5-5",
      costAuthority: true,
      usage: { inputTokens: 5, outputTokens: 1, totalCostUsd: 0 },
    })
    expect(written).toMatchObject({ costUsd: 0, costKnown: true, costSource: "sdk" })
  })

  it("records a cost-only goal turn that reported no tokens", async () => {
    const written = await recordGoalUsage({
      goalId: "goal-1",
      turnId: "turn-1",
      usage: { totalCostUsd: 0.001 },
    })
    expect(written).not.toBeNull()
    expect(written?.costUsd).toBe(0.001)
  })

  it("skips goal usage with empty ids or genuinely empty usage", async () => {
    expect(
      await recordGoalUsage({
        goalId: "goal-1",
        turnId: "turn-1",
        usage: {},
      })
    ).toBeNull()
    expect(
      await recordGoalUsage({
        goalId: "",
        turnId: "turn-1",
        usage: { inputTokens: 1 },
      })
    ).toBeNull()
    expect(
      await recordGoalUsage({
        goalId: "goal-1",
        turnId: "",
        usage: { inputTokens: 1 },
      })
    ).toBeNull()
    expect(await getDb().sessionUsage.toArray()).toHaveLength(0)
  })
})

describe("swallowUsageWrite", () => {
  it("swallows a rejecting shadow-write without throwing", async () => {
    // Must not reject — a failed billing mirror can never break the caller.
    expect(() => swallowUsageWrite(Promise.reject(new Error("dexie down")))).not.toThrow()
    // Let the microtask settle so the internal .catch runs (covers the arrow).
    await new Promise((r) => setTimeout(r, 0))
  })

  it("is a no-op for a resolving promise", async () => {
    swallowUsageWrite(Promise.resolve("ok"))
    await new Promise((r) => setTimeout(r, 0))
  })
})

describe("recordTeamUsage", () => {
  it("shadow-writes an agent-team row keyed by run/teammate/task", async () => {
    const written = await recordTeamUsage({
      runId: "tr1",
      teammateId: "mate-a",
      taskId: "task-7",
      usage: { inputTokens: 30, outputTokens: 12, model: "claude-sonnet-4-6" },
      at: 9,
    })
    expect(written).toMatchObject({
      messageId: "team:tr1:mate-a:task-7",
      sessionId: "team:tr1",
      surface: "agent-team",
      model: "claude-sonnet-4-6",
      inputTokens: 30,
      outputTokens: 12,
    })
  })

  it("books each dispatch attempt of one task on its own row", async () => {
    // A lead-review revision dispatches the same task to the same teammate
    // again; keyed by task alone, the second attempt overwrote the first.
    const first = await recordTeamUsage({
      runId: "tr1",
      teammateId: "mate-a",
      taskId: "task-7",
      attemptId: "child-1",
      usage: { inputTokens: 30, outputTokens: 12 },
    })
    const second = await recordTeamUsage({
      runId: "tr1",
      teammateId: "mate-a",
      taskId: "task-7",
      attemptId: "child-2",
      usage: { inputTokens: 5, outputTokens: 1 },
    })
    expect(first).toMatchObject({
      messageId: "team:tr1:mate-a:task-7:child-1",
      attemptId: "child-1",
    })
    expect(second).toMatchObject({
      messageId: "team:tr1:mate-a:task-7:child-2",
      attemptId: "child-2",
    })
    expect(await getDb().sessionUsage.where("sessionId").equals("team:tr1").count()).toBe(2)
  })

  it("no-ops on missing ids", async () => {
    expect(
      await recordTeamUsage({ runId: "", teammateId: "m", taskId: "t", usage: { inputTokens: 1 } })
    ).toBeNull()
    expect(
      await recordTeamUsage({ runId: "r", teammateId: "", taskId: "t", usage: { inputTokens: 1 } })
    ).toBeNull()
  })
})

describe("listUsageForSession", () => {
  it("returns rows sorted by `at` ascending", async () => {
    await upsertSessionUsage(row("m2", "s1", { at: 200 }))
    await upsertSessionUsage(row("m1", "s1", { at: 100 }))
    await upsertSessionUsage(row("m3", "s1", { at: 300 }))
    const list = await listUsageForSession("s1")
    expect(list.map((r) => r.messageId)).toEqual(["m1", "m2", "m3"])
  })

  it("filters out other sessions", async () => {
    await upsertSessionUsage(row("m1", "s1"))
    await upsertSessionUsage(row("m2", "s2"))
    const list = await listUsageForSession("s1")
    expect(list).toHaveLength(1)
    expect(list[0].sessionId).toBe("s1")
  })
})

describe("totalsBySession", () => {
  it("aggregates token + cost + duration totals", async () => {
    await upsertSessionUsage(
      row("m1", "s1", {
        inputTokens: 100,
        outputTokens: 50,
        cacheCreationTokens: 10,
        cacheReadTokens: 20,
        costUsd: 0.01,
        durationMs: 500,
        model: "claude-sonnet-4-5",
      })
    )
    await upsertSessionUsage(
      row("m2", "s1", {
        inputTokens: 200,
        outputTokens: 100,
        costUsd: 0.02,
        durationMs: 700,
        model: "claude-sonnet-4-5",
      })
    )
    const totals = await totalsBySession("s1")
    expect(totals.turns).toBe(2)
    expect(totals.inputTokens).toBe(300)
    expect(totals.outputTokens).toBe(150)
    expect(totals.cacheCreationTokens).toBe(10)
    expect(totals.cacheReadTokens).toBe(20)
    expect(totals.costUsd).toBeCloseTo(0.03)
    expect(totals.durationMs).toBe(1200)
    expect(totals.byModel["claude-sonnet-4-5"]).toBeDefined()
    expect(totals.byModel["claude-sonnet-4-5"].turns).toBe(2)
  })

  it("returns all-zero totals when there are no rows", async () => {
    const totals = await totalsBySession("missing")
    expect(totals.turns).toBe(0)
    expect(totals.costUsd).toBe(0)
    expect(totals.byModel).toEqual({})
  })

  it("counts the turns whose stored cost is not a known price (ADR-0253 §10)", async () => {
    await upsertSessionUsage(
      row("m1", "s1", { costUsd: 0.5, costSource: "sdk", costKnown: true, model: "a" })
    )
    await upsertSessionUsage(
      row("m2", "s1", { costUsd: 0, costSource: "unknown", costKnown: false, model: "b" })
    )
    const totals = await totalsBySession("s1")
    expect(totals).toMatchObject({ turns: 2, unpricedTurns: 1, costUsd: 0.5 })
    expect(totals.byModel.a.unpricedTurns).toBe(0)
    expect(totals.byModel.b.unpricedTurns).toBe(1)
  })

  it("reads an unfrozen row as priced only when it carries a positive figure", () => {
    expect(isUnpricedUsageRow(row("x", "s", { costUsd: 0.1 }))).toBe(false)
    expect(isUnpricedUsageRow(row("y", "s", { costUsd: 0 }))).toBe(true)
    expect(
      isUnpricedUsageRow(row("z", "s", { costUsd: 0, costSource: "sdk", costKnown: true }))
    ).toBe(false)
  })

  it("buckets unknown model under '(unknown)'", async () => {
    await upsertSessionUsage(row("m1", "s1", { inputTokens: 10 }))
    const totals = await totalsBySession("s1")
    expect(totals.byModel["(unknown)"]).toBeDefined()
  })
})

describe("totalsByAllSessions + topByCost", () => {
  beforeEach(async () => {
    await upsertSessionUsage(row("a1", "s1", { costUsd: 0.5, inputTokens: 1 }))
    await upsertSessionUsage(row("a2", "s1", { costUsd: 0.5 }))
    await upsertSessionUsage(row("b1", "s2", { costUsd: 0.2 }))
    await upsertSessionUsage(row("c1", "s3", { costUsd: 0 })) // no cost, no tokens — skipped
    await upsertSessionUsage(row("d1", "s4", { costUsd: 0.7 }))
  })

  it("totalsByAllSessions buckets every row by sessionId", async () => {
    const map = await totalsByAllSessions()
    expect(map.size).toBe(4)
    expect(map.get("s1")?.turns).toBe(2)
    expect(map.get("s1")?.costUsd).toBeCloseTo(1.0)
  })

  it("topByCost orders by cost desc and skips sessions with no recorded activity", async () => {
    const top = await topByCost(10)
    expect(top.map((r) => r.sessionId)).toEqual(["s1", "s4", "s2"])
  })

  it("topByCost surfaces free / locally-hosted sessions that carry tokens", async () => {
    // Filtering on `costUsd <= 0` used to hide these entirely, so a local model
    // dominating token volume never appeared — and so did every session whose
    // price was merely unknown, which is stored identically to $0.
    await upsertSessionUsage(row("e1", "s5-local", { costUsd: 0, inputTokens: 900_000 }))
    const top = await topByCost(10)
    expect(top.map((r) => r.sessionId)).toContain("s5-local")
    // Ranked below every paid session, but present.
    expect(top[top.length - 1]?.sessionId).toBe("s5-local")
  })

  it("topByCost respects the limit", async () => {
    const top = await topByCost(2)
    expect(top).toHaveLength(2)
    expect(top[0].sessionId).toBe("s1")
    expect(top[1].sessionId).toBe("s4")
  })

  it("topByCost handles zero limit cleanly", async () => {
    expect(await topByCost(0)).toEqual([])
  })

  it("topByCost ties are broken by turns then sessionId", async () => {
    await getDb().sessionUsage.clear()
    await upsertSessionUsage(row("z1", "z-session", { costUsd: 1, durationMs: 0 }))
    await upsertSessionUsage(row("a1", "a-session", { costUsd: 1, durationMs: 0 }))
    await upsertSessionUsage(row("a2", "a-session", { costUsd: 0, durationMs: 0 }))
    // a-session has 2 turns, z-session has 1 — turns tiebreak wins by total
    // turns even when one of those turns is $0.
    const top = await topByCost(10)
    expect(top.map((r) => r.sessionId)).toEqual(["a-session", "z-session"])
  })
})

describe("pruneSessionUsageOlderThan", () => {
  it("removes rows older than the retention window and leaves boundary rows", async () => {
    const dayMs = 86_400_000
    const now = Date.UTC(2026, 5, 21, 12)
    await upsertSessionUsage(row("old", "s1", { at: now - 91 * dayMs }))
    await upsertSessionUsage(row("boundary", "s1", { at: now - 90 * dayMs }))
    await upsertSessionUsage(row("fresh", "s2", { at: now - 10 * dayMs }))

    await expect(pruneSessionUsageOlderThan(90, now)).resolves.toBe(1)

    const remaining = (await getDb().sessionUsage.toArray()).map((r) => r.messageId).sort()
    expect(remaining).toEqual(["boundary", "fresh"])
  })

  it("does not prune for disabled or invalid retention windows", async () => {
    await upsertSessionUsage(row("kept", "s1", { at: 1 }))

    await expect(pruneSessionUsageOlderThan(0, 2)).resolves.toBe(0)
    await expect(pruneSessionUsageOlderThan(Number.NaN, 2)).resolves.toBe(0)

    expect(await getDb().sessionUsage.count()).toBe(1)
  })
})

describe("recordResultUsage", () => {
  function makeResult(overrides: Partial<Record<string, unknown>> = {}): SDKResultMessage {
    return {
      type: "result",
      subtype: "success",
      duration_ms: 1200,
      is_error: false,
      total_cost_usd: 0.0123,
      uuid: "u-1",
      session_id: "sdk-1",
      usage: {
        input_tokens: 50,
        output_tokens: 25,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 2,
      },
      ...overrides,
    } as unknown as SDKResultMessage
  }

  it("writes a row when usage is present", async () => {
    const written = await recordResultUsage({
      sessionId: "s1",
      messageId: "msg-1",
      model: "claude-sonnet-4-5",
      providerId: "anthropic",
      result: makeResult(),
    })
    expect(written).not.toBeNull()
    expect(written!.inputTokens).toBe(50)
    expect(written!.outputTokens).toBe(25)
    expect(written!.cacheReadTokens).toBe(5)
    expect(written!.cacheCreationTokens).toBe(2)
    expect(written!.costUsd).toBeCloseTo(0.0123)
    expect(written!.durationMs).toBe(1200)
    const list = await listUsageForSession("s1")
    expect(list).toHaveLength(1)
    expect(list[0].model).toBe("claude-sonnet-4-5")
    expect(list[0].providerId).toBe("anthropic")
  })

  it("returns null when sessionId or messageId is missing", async () => {
    expect(
      await recordResultUsage({ sessionId: "", messageId: "m", result: makeResult() })
    ).toBeNull()
    expect(
      await recordResultUsage({ sessionId: "s", messageId: undefined, result: makeResult() })
    ).toBeNull()
  })

  it("returns null when the result carries no usage payload", async () => {
    const empty = {
      type: "result",
      subtype: "error",
      duration_ms: 100,
      is_error: true,
      uuid: "u-2",
      session_id: "sdk-2",
    } as unknown as SDKResultMessage
    expect(await recordResultUsage({ sessionId: "s1", messageId: "m1", result: empty })).toBeNull()
  })

  it("takes a ledgered turn's cost from the Router + Fusion ledger, never the SDK", async () => {
    const written = await recordResultUsage({
      sessionId: "s1",
      messageId: "m-ledger",
      model: "gpt-5",
      providerId: "openai",
      result: makeResult({ total_cost_usd: 0.9 }),
      ledger: { runId: "rf-1", costUsd: 0.0042 },
    })
    expect(written).toMatchObject({
      costUsd: 0.0042,
      costSource: "ledger",
      costKnown: true,
      runId: "rf-1",
      inputTokens: 50,
      outputTokens: 25,
    })
    const [row] = await listUsageForSession("s1")
    expect(row.costSource).toBe("ledger")
    expect(row.costUsd).toBeCloseTo(0.0042)
  })

  it("keeps a ledgered turn's booked spend when its result carried no usage", async () => {
    const refused = {
      type: "result",
      subtype: "success",
      duration_ms: 10,
      is_error: false,
      uuid: "u-3",
      session_id: "sdk-3",
    } as unknown as SDKResultMessage
    const written = await recordResultUsage({
      sessionId: "s1",
      messageId: "m-refused",
      result: refused,
      ledger: { runId: "rf-2", costUsd: 0.001 },
    })
    expect(written).toMatchObject({
      costUsd: 0.001,
      costSource: "ledger",
      inputTokens: 0,
      outputTokens: 0,
    })
  })

  it("is idempotent — re-recording the same messageId overwrites", async () => {
    await recordResultUsage({ sessionId: "s1", messageId: "m1", result: makeResult() })
    await recordResultUsage({
      sessionId: "s1",
      messageId: "m1",
      result: makeResult({ total_cost_usd: 0.99 }),
    })
    const list = await listUsageForSession("s1")
    expect(list).toHaveLength(1)
    expect(list[0].costUsd).toBeCloseTo(0.99)
  })

  it("persists reasoning + context tokens when the provider reports them", async () => {
    const written = await recordResultUsage({
      sessionId: "s1",
      messageId: "m-reason",
      result: makeResult({
        usage: {
          input_tokens: 50,
          output_tokens: 25,
          reasoning_tokens: 12,
          context_input_tokens: 4096,
        },
      }),
    })
    expect(written!.reasoningTokens).toBe(12)
    expect(written!.contextInputTokens).toBe(4096)
    const list = await listUsageForSession("s1")
    expect(list[0].reasoningTokens).toBe(12)
    expect(list[0].contextInputTokens).toBe(4096)
  })

  it("omits reasoning/context fields on turns that don't report them", async () => {
    const written = await recordResultUsage({
      sessionId: "s1",
      messageId: "m-plain",
      result: makeResult(),
    })
    expect(written!.reasoningTokens).toBeUndefined()
    expect(written!.contextInputTokens).toBeUndefined()
  })

  it("captures cost-only results without a usage object", async () => {
    const costOnly = {
      type: "result",
      subtype: "success",
      duration_ms: 300,
      is_error: false,
      total_cost_usd: 0.05,
      uuid: "u-3",
      session_id: "sdk-3",
    } as unknown as SDKResultMessage
    const written = await recordResultUsage({
      sessionId: "s1",
      messageId: "m-cost-only",
      result: costOnly,
    })
    expect(written).not.toBeNull()
    expect(written!.inputTokens).toBe(0)
    expect(written!.costUsd).toBeCloseTo(0.05)
  })
})

describe("v172 frozen cost + identity capture", () => {
  function resultWith(usage: Record<string, unknown>, costUsd = 0) {
    return {
      type: "result",
      subtype: "success",
      total_cost_usd: costUsd,
      duration_ms: 100,
      usage,
    } as unknown as Parameters<typeof recordResultUsage>[0]["result"]
  }

  it("books the all-call token delta separately from the main reply's context usage", () => {
    const result = {
      ...resultWith({ input_tokens: 2, output_tokens: 3 }, 0.25),
      accounting_usage: { input_tokens: 12, output_tokens: 13 },
    }
    expect(resultUsageRow({ sessionId: "s1", messageId: "both", result })).toMatchObject({
      inputTokens: 12,
      outputTokens: 13,
      costUsd: 0.25,
    })
  })

  it("does not book an SDK estimate for a gateway model with non-authoritative pricing", () => {
    const row = resultUsageRow({
      sessionId: "s1",
      messageId: "m-gateway",
      costAuthority: false,
      result: resultWith({ input_tokens: 10, output_tokens: 5 }, 0.25),
    })
    expect(row?.costUsd).toBe(0)
    expect(row?.costSource).toBeUndefined()
  })

  it("freezes an SDK-reported cost as authoritative", () => {
    return recordResultUsage({
      sessionId: "s1",
      messageId: "m-sdk",
      result: resultWith({ input_tokens: 10, output_tokens: 5 }, 0.25),
    }).then((row) => {
      expect(row).toMatchObject({ costUsd: 0.25, costSource: "sdk", costKnown: true })
    })
  })

  it("leaves a reported zero unfrozen so the ledger prices the tokens (F01)", () => {
    // The AI SDK result adapters write 0 when the provider reported no cost.
    // Freezing that as `unknown` kept a priceable turn at $0 in every budget.
    expect(
      resultUsageRow({
        sessionId: "s1",
        messageId: "m-zero",
        result: resultWith({ input_tokens: 10, output_tokens: 5 }, 0),
      })
    ).not.toHaveProperty("costSource")
  })

  it("prices an AI SDK turn's tokens at the catalog rate when it reported no cost (F01)", async () => {
    const { getCostRange, localDayString } = await import("@/lib/db/provider-cost-daily")
    const at = Date.now()
    const row = resultUsageRow({
      sessionId: "s-f01",
      messageId: "m-f01",
      model: "gpt-4o",
      providerId: "openai",
      result: resultWith({ input_tokens: 1_000_000, output_tokens: 0 }, 0),
    })!
    const { commitUsageRow } = await import("@/lib/usage/usage-ledger")
    const committed = await commitUsageRow(
      { ...row, at },
      { resolve: () => ({ promptPer1M: 1, completionPer1M: 2 }) }
    )
    expect(committed?.row).toMatchObject({ costUsd: 1, costSource: "derived", costKnown: true })
    const day = localDayString(at)
    const [bucket] = await getCostRange(day, day)
    expect(bucket.totalCostUsd).toBeCloseTo(1, 9)
  })

  it("keeps the cost-computing runtime's zero as a figure", () => {
    expect(
      resultUsageRow({
        sessionId: "s1",
        messageId: "m-zero-sdk",
        costAuthority: true,
        result: resultWith({ input_tokens: 10, output_tokens: 5 }, 0),
      })
    ).toMatchObject({ costUsd: 0, costSource: "sdk", costKnown: true })
  })

  it("persists the cache-TTL split when the provider reports it", () => {
    return recordResultUsage({
      sessionId: "s1",
      messageId: "m-ttl",
      result: resultWith({
        input_tokens: 86,
        cache_creation_input_tokens: 7345,
        cache_creation: {
          ephemeral_5m_input_tokens: 5000,
          ephemeral_1h_input_tokens: 2345,
        },
      }),
    }).then((row) => {
      expect(row?.cacheCreation5mTokens).toBe(5000)
      expect(row?.cacheCreation1hTokens).toBe(2345)
      // The flat total is still carried for callers that don't split.
      expect(row?.cacheCreationTokens).toBe(7345)
    })
  })

  it("omits the TTL split when the provider reports only a flat total", () => {
    return recordResultUsage({
      sessionId: "s1",
      messageId: "m-flat",
      result: resultWith({ input_tokens: 5, cache_creation_input_tokens: 500 }),
    }).then((row) => {
      expect(row?.cacheCreation5mTokens).toBeUndefined()
      expect(row?.cacheCreation1hTokens).toBeUndefined()
    })
  })

  it("persists server-tool invocation counts", () => {
    // Web search bills $10 per 1,000 requests — dropping the count made that
    // spend structurally unrepresentable.
    return recordResultUsage({
      sessionId: "s1",
      messageId: "m-tools",
      result: resultWith({
        input_tokens: 105,
        output_tokens: 6039,
        server_tool_use: { web_search: 3 },
      }),
    }).then((row) => {
      expect(row?.unitBreakdown?.requests).toEqual({ web_search: 3 })
    })
  })

  it("carries the execution identity and pricing modifiers onto the row", () => {
    return recordResultUsage({
      sessionId: "s1",
      messageId: "m-identity",
      result: resultWith({ input_tokens: 1 }, 0.01),
      projectId: "p1",
      runId: "run-1",
      turnId: "turn-1",
      attemptId: "attempt-1",
      speed: "fast",
      inferenceGeo: "us",
      batch: false,
    }).then((row) => {
      expect(row).toMatchObject({
        projectId: "p1",
        runId: "run-1",
        turnId: "turn-1",
        attemptId: "attempt-1",
        speed: "fast",
        inferenceGeo: "us",
        batch: false,
      })
    })
  })

  it("records a shadow turn that carried only 1-hour cache writes", async () => {
    // Previously dropped: no fresh tokens, no flat cache total, no cost.
    const row = await recordWorkflowStepUsage({
      runId: "r1",
      stepId: "s1",
      usage: { cacheCreation1hTokens: 2345 },
    })
    expect(row).not.toBeNull()
    expect(row?.cacheCreation1hTokens).toBe(2345)
  })

  it("records a shadow turn that carried only server-tool calls", async () => {
    const row = await recordWorkflowStepUsage({
      runId: "r2",
      stepId: "s2",
      usage: { unitBreakdown: { requests: { web_search: 1 } } },
    })
    expect(row).not.toBeNull()
    expect(row?.unitBreakdown?.requests).toEqual({ web_search: 1 })
  })
})

describe("recordSurfaceUsage — non-conversational surfaces", () => {
  it("records an embedding batch under its own surface and scope", async () => {
    const row = await recordSurfaceUsage({
      surface: "embedding",
      operationId: "job-1",
      scopeId: "twin-7",
      usage: { inputTokens: 12_000, providerId: "openai", model: "text-embedding-3-small" },
    })
    expect(row).toMatchObject({
      messageId: "embedding:job-1",
      sessionId: "embedding:twin-7",
      surface: "embedding",
      inputTokens: 12_000,
    })
  })

  it("is idempotent so a retried job overwrites instead of double-billing", async () => {
    await recordSurfaceUsage({
      surface: "twin",
      operationId: "job-2",
      usage: { inputTokens: 100, outputTokens: 50 },
    })
    await recordSurfaceUsage({
      surface: "twin",
      operationId: "job-2",
      usage: { inputTokens: 200, outputTokens: 60 },
    })
    const rows = await getDb().sessionUsage.where("sessionId").equals("twin:twin").toArray()
    expect(rows).toHaveLength(1)
    expect(rows[0].inputTokens).toBe(200)
  })

  it("records a page-billed OCR run that reports no tokens at all", async () => {
    const row = await recordSurfaceUsage({
      surface: "ocr",
      operationId: "doc-1",
      usage: { unitBreakdown: { pages: 120 }, costUsd: 0.36 },
    })
    // Tokens are all zero here; only the page count and cost make it non-empty.
    expect(row?.unitBreakdown?.pages).toBe(120)
    expect(row?.costUsd).toBeCloseTo(0.36)
  })

  it("records a character-billed TTS utterance", async () => {
    const row = await recordSurfaceUsage({
      surface: "tts",
      operationId: "utt-1",
      usage: { unitBreakdown: { characters: 4_200 }, providerId: "elevenlabs" },
    })
    expect(row?.unitBreakdown?.characters).toBe(4_200)
    expect(row?.surface).toBe("tts")
  })

  it("groups under an exact session id when the producer names one", async () => {
    const row = await recordSurfaceUsage({
      surface: "plugin",
      operationId: "bot:run_1:agent-turn",
      scopeId: "ignored",
      sessionId: "bot:run_1",
      usage: { inputTokens: 10, providerId: "anthropic", model: "sonnet", runId: "run_1" },
    })
    expect(row).toMatchObject({
      messageId: "plugin:bot:run_1:agent-turn",
      sessionId: "bot:run_1",
      surface: "plugin",
      runId: "run_1",
    })
    expect(await listUsageForSession("bot:run_1")).toHaveLength(1)
  })

  it("refuses a call with no surface or no operation id", async () => {
    expect(
      await recordSurfaceUsage({ surface: "ocr", operationId: "", usage: { inputTokens: 1 } })
    ).toBeNull()
  })

  it("still skips a genuinely empty operation", async () => {
    expect(
      await recordSurfaceUsage({ surface: "memory", operationId: "noop", usage: {} })
    ).toBeNull()
  })
})

describe("imported spend provenance", () => {
  it("marks an imported row and keeps it out of local totals", async () => {
    await upsertSessionUsage({
      messageId: "local-1",
      sessionId: "s-local",
      at: 1,
      inputTokens: 100,
      outputTokens: 100,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUsd: 1,
      durationMs: 0,
    })
    const imported = await recordImportedUsage({
      operationId: "msg-9",
      sessionId: "s-local",
      usage: { inputTokens: 500, outputTokens: 500, costUsd: 9 },
    })
    expect(imported).toMatchObject({ imported: true, surface: "imported" })

    // This spend was paid in another agent, on another machine — counting it
    // would inflate "what this install cost me".
    const local = await totalsByAllSessions()
    expect(local.get("s-local")?.costUsd).toBeCloseTo(1)

    const all = await totalsByAllSessions({ includeImported: true })
    expect(all.get("s-local")?.costUsd).toBeCloseTo(10)
  })

  it("classifies rows with isLocalSpend", () => {
    expect(isLocalSpend({ imported: undefined })).toBe(true)
    expect(isLocalSpend({ imported: false })).toBe(true)
    expect(isLocalSpend({ imported: true })).toBe(false)
  })

  it("refuses an imported row with no source id or session", async () => {
    expect(
      await recordImportedUsage({ operationId: "", sessionId: "s", usage: { costUsd: 1 } })
    ).toBeNull()
  })
})

describe("listLocalUsageForProjectSince", () => {
  it("reads one project's local rows from the window start, oldest first", async () => {
    await upsertSessionUsage(row("old", "s1", { projectId: "p1", at: 5, costUsd: 1 }))
    await upsertSessionUsage(row("b", "s1", { projectId: "p1", at: 30, costUsd: 2 }))
    await upsertSessionUsage(row("a", "s2", { projectId: "p1", at: 10, costUsd: 3 }))
    await upsertSessionUsage(row("other", "s3", { projectId: "p2", at: 20, costUsd: 4 }))
    await upsertSessionUsage(
      row("imp", "s1", { projectId: "p1", at: 20, costUsd: 9, imported: true })
    )
    const rows = await listLocalUsageForProjectSince("p1", 10)
    expect(rows.map((r) => r.messageId)).toEqual(["a", "b"])
  })
})

describe("surfaceUsageFromUsageInfo", () => {
  it("keeps every billable tier of a turn", () => {
    expect(
      surfaceUsageFromUsageInfo({
        inputTokens: 100,
        outputTokens: 20,
        cacheReadInputTokens: 400,
        cacheCreationInputTokens: 60,
        cacheCreation5mInputTokens: 40,
        cacheCreation1hInputTokens: 20,
        serverToolUse: { web_search: 2 },
        reasoningTokens: 5,
        contextInputTokens: 90,
        totalCostUsd: 0.3,
        durationMs: 1_200,
      })
    ).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 400,
      cacheCreationTokens: 60,
      cacheCreation5mTokens: 40,
      cacheCreation1hTokens: 20,
      unitBreakdown: { requests: { web_search: 2 } },
      reasoningTokens: 5,
      contextInputTokens: 90,
      costUsd: 0.3,
      durationMs: 1_200,
    })
  })

  it("leaves a wire-default zero cost for the ledger to price", async () => {
    const row = await recordSurfaceUsage({
      surface: "plugin",
      operationId: "zero",
      usage: surfaceUsageFromUsageInfo({ inputTokens: 1, totalCostUsd: 0 }),
    })
    expect(row).not.toHaveProperty("costSource")
  })

  it("freezes a cost authority's zero as a real figure", () => {
    expect(
      surfaceUsageFromUsageInfo({ inputTokens: 1, totalCostUsd: 0 }, { costAuthority: true })
    ).toMatchObject({ costUsd: 0, costSource: "sdk", costKnown: true })
    // A positive figure is the provider's either way; the ledger keeps it.
    expect(
      surfaceUsageFromUsageInfo({ inputTokens: 1, totalCostUsd: 0.1 }, { costAuthority: true })
    ).not.toHaveProperty("costSource")
  })

  it("leaves a figure priced for another vendor's model out of the row", () => {
    const usage = { inputTokens: 1, totalCostUsd: 1.23 }
    expect(surfaceUsageFromUsageInfo(usage, { costAuthority: false })).not.toHaveProperty("costUsd")
    expect(surfaceUsageFromUsageInfo(usage)).toMatchObject({ costUsd: 1.23 })
  })
})

describe("externalAgentSurfaceUsage", () => {
  it("never guesses a price the agent did not report", () => {
    expect(externalAgentSurfaceUsage({ inputTokens: 10, outputTokens: 2 })).toMatchObject({
      inputTokens: 10,
      outputTokens: 2,
      costKnown: false,
      costSource: "unknown",
      usageBasis: "provider-reported",
    })
  })

  it("keeps the agent's own USD figure", () => {
    expect(externalAgentSurfaceUsage({ inputTokens: 10, totalCostUsd: 0.04 })).toMatchObject({
      costUsd: 0.04,
      costKnown: true,
      costSource: "sdk",
    })
  })
})

describe("context window fields and byModel cacheCreationTokens", () => {
  it("records main-loop contextTokens, contextWindow, and autoCompactThreshold onto SessionUsageRow", () => {
    const r = resultUsageRow({
      sessionId: "s-ctx",
      messageId: "m-ctx",
      model: "claude-sonnet-4-6",
      result: {
        type: "result",
        subtype: "success",
        usage: {
          input_tokens: 10_000,
          output_tokens: 1_000,
          cache_read_input_tokens: 90_000,
          cache_creation_input_tokens: 5_000,
          context_input_tokens: 45_000,
          context_tokens: 45_800,
          context_window: 1_000_000,
          auto_compact_threshold: 0.85,
        },
        accounting_usage: {
          input_tokens: 20_000,
          output_tokens: 2_000,
          cache_read_input_tokens: 180_000,
          cache_creation_input_tokens: 10_000,
        },
      } as never,
    })
    expect(r).toMatchObject({
      inputTokens: 20_000,
      outputTokens: 2_000,
      cacheReadTokens: 180_000,
      cacheCreationTokens: 10_000,
      contextInputTokens: 45_000,
      contextTokens: 45_800,
      contextWindow: 1_000_000,
      autoCompactThreshold: 0.85,
    })
  })

  it("includes cacheCreationTokens in byModel token totals", async () => {
    await upsertSessionUsage(
      row("m-cc", "s-cc", {
        model: "claude-sonnet-4-6",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 300,
        cacheCreationTokens: 200,
      })
    )
    const totals = await totalsBySession("s-cc")
    expect(totals.byModel["claude-sonnet-4-6"]?.tokens).toBe(650)
  })
})
