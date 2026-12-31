/**
 * @jest-environment jsdom
 */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/db/seed", () => ({
  seedBuiltIns: jest.fn().mockResolvedValue(undefined),
}))

import { getDb } from "@/lib/db/schema"
import { getBackgroundTaskRecord } from "@/lib/db/background-tasks"
import {
  __clearRendererBackgroundRunsForTesting,
  cancelRendererBackgroundRun,
  collectRendererBackgroundResult,
  countRunningRendererBackgroundRuns,
  hasRendererBackgroundRun,
  interruptRendererBackgroundTasksOnBoot,
  journalRendererForegroundRun,
  listRendererBackgroundRuns,
  setRendererBackgroundSettleListener,
  settleWaitingRendererBackgroundRun,
  startRendererBackgroundRun,
  startAcceptedRendererBackgroundRun,
  subscribeRendererBackgroundLifecycle,
} from "./renderer-subagent-registry"
import type { PluginSubagentDispatchResult } from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"

const ok = (text: string, runId = "r1"): PluginSubagentDispatchResult => ({
  text,
  channel: "sidecar",
  toolsAvailable: true,
  runId,
  usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
})

function meta(overrides: Partial<Parameters<typeof startRendererBackgroundRun>[1]> = {}) {
  return {
    kind: "subagent" as const,
    subagentId: "reviewer",
    prompt: "check this",
    sessionId: "ses_1",
    host: "renderer" as const,
    startedAt: 1000,
    ...overrides,
  }
}

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().backgroundTasks.clear()
  __clearRendererBackgroundRunsForTesting()
})

/** The launcher's row for a child run, settled the way `end` says. */
async function childRun(runId: string, end?: "completed" | "failed" | "cancelled") {
  const { startToolExecutionRun, finishToolExecutionRun } =
    await import("@/lib/execution/acting-authority")
  await startToolExecutionRun("ses_1", { runId: `execution:job:${runId}` })
  if (end)
    await finishToolExecutionRun(
      `execution:job:${runId}`,
      end === "completed" ? false : end === "cancelled" ? "cancelled" : true
    )
}

describe("renderer subagent background registry", () => {
  it("parks a structured run, journals it, and collects the live value", async () => {
    startRendererBackgroundRun("r1", meta(), Promise.resolve(ok("done")))

    expect(hasRendererBackgroundRun("r1")).toBe(true)
    expect(countRunningRendererBackgroundRuns()).toBe(1)
    expect(listRendererBackgroundRuns()).toEqual([
      expect.objectContaining({ runId: "r1", status: "running", subagentId: "reviewer" }),
    ])
    await expect(getBackgroundTaskRecord("r1")).resolves.toMatchObject({
      runId: "r1",
      status: "running",
      prompt: "check this",
    })

    const collected = await collectRendererBackgroundResult("r1")
    expect(collected).toMatchObject({ text: "done", channel: "sidecar" })
    expect(listRendererBackgroundRuns()).toEqual([])
    await expect(getBackgroundTaskRecord("r1")).resolves.toMatchObject({
      status: "done",
      resultText: "done",
      usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
    })
  })

  it("collapses a rejected live run into the existing error envelope", async () => {
    startRendererBackgroundRun("r1", meta(), Promise.reject(new Error("boom")))

    const collected = await collectRendererBackgroundResult("r1")
    expect(collected).toEqual({
      text: "boom",
      channel: "text",
      toolsAvailable: false,
      runId: "r1",
      finishReason: "error",
      errorEnvelope: { code: "unknown", retryable: false, message: "boom" },
    })
  })

  it("collapses a non-Error live rejection into the existing error envelope", async () => {
    startRendererBackgroundRun("r1", meta(), Promise.reject("plain boom"))

    await expect(collectRendererBackgroundResult("r1")).resolves.toEqual({
      text: "plain boom",
      channel: "text",
      toolsAvailable: false,
      runId: "r1",
      finishReason: "error",
      errorEnvelope: { code: "unknown", retryable: false, message: "plain boom" },
    })
  })

  it("falls back to a journaled done result after live memory is gone", async () => {
    await getDb().backgroundTasks.put({
      runId: "r1",
      kind: "subagent",
      subagentId: "reviewer",
      prompt: "check this",
      sessionId: "ses_1",
      host: "renderer",
      startedAt: 1000,
      settledAt: 2000,
      resultText: "journal done",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    })

    await expect(collectRendererBackgroundResult("r1")).resolves.toMatchObject({
      text: "journal done",
      channel: "text",
      toolsAvailable: false,
      runId: "r1",
      usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
    })
  })

  it("omits incomplete journaled usage when rebuilding a done result", async () => {
    await getDb().backgroundTasks.put({
      runId: "r1",
      kind: "subagent",
      subagentId: "reviewer",
      prompt: "check this",
      sessionId: "ses_1",
      host: "renderer",
      startedAt: 1000,
      settledAt: 2000,
      resultText: "journal done",
      usage: { inputTokens: 1 },
    })

    await expect(collectRendererBackgroundResult("r1")).resolves.toEqual({
      text: "journal done",
      channel: "text",
      toolsAvailable: false,
      runId: "r1",
    })
  })

  it("falls back to journaled error variants after live memory is gone", async () => {
    // The runs failed; the entries hold what each one left to deliver.
    for (const runId of ["with-error", "with-result-text", "without-message"])
      await childRun(runId, "failed")
    await getDb().backgroundTasks.bulkPut([
      {
        runId: "with-error",
        kind: "subagent",
        subagentId: "reviewer",
        prompt: "check this",
        sessionId: "ses_1",
        host: "renderer",
        startedAt: 1000,
        settledAt: 2000,
        error: "journal boom",
      },
      {
        runId: "with-result-text",
        kind: "subagent",
        subagentId: "reviewer",
        prompt: "check this",
        sessionId: "ses_1",
        host: "renderer",
        startedAt: 1000,
        settledAt: 2000,
        resultText: "fallback boom",
      },
      {
        runId: "without-message",
        kind: "subagent",
        subagentId: "reviewer",
        prompt: "check this",
        sessionId: "ses_1",
        host: "renderer",
        startedAt: 1000,
        settledAt: 2000,
      },
    ])

    await expect(collectRendererBackgroundResult("with-error")).resolves.toMatchObject({
      text: "journal boom",
      finishReason: "error",
      errorEnvelope: { code: "unknown", retryable: false, message: "journal boom" },
    })
    await expect(collectRendererBackgroundResult("with-result-text")).resolves.toMatchObject({
      text: "fallback boom",
      finishReason: "error",
      // Salvaged partial output rides along on the rebuilt envelope.
      errorEnvelope: expect.objectContaining({ partialText: "fallback boom" }),
    })
    await expect(collectRendererBackgroundResult("without-message")).resolves.toMatchObject({
      text: "Background run failed.",
      finishReason: "error",
    })
  })

  it("rebuilds an interrupted-coded envelope for interrupted journal rows", async () => {
    await getDb().backgroundTasks.put({
      runId: "r1",
      kind: "subagent",
      subagentId: "reviewer",
      prompt: "check this",
      sessionId: "ses_1",
      host: "renderer",
      startedAt: 1000,
      settledAt: 2000,
      interruptedAt: 2000,
      resultText: "partial before crash",
    })

    await expect(collectRendererBackgroundResult("r1")).resolves.toMatchObject({
      finishReason: "error",
      errorEnvelope: expect.objectContaining({
        code: "interrupted",
        partialText: "partial before crash",
      }),
    })
  })

  it("collect is idempotent — re-collects answer from the journal and stamp collectedAt", async () => {
    startRendererBackgroundRun("r1", meta(), Promise.resolve(ok("done twice")))

    const first = await collectRendererBackgroundResult("r1")
    expect(first).toMatchObject({ text: "done twice" })
    // Second collect falls back to the journal instead of "not found".
    const second = await collectRendererBackgroundResult("r1")
    expect(second).toMatchObject({ text: "done twice", channel: "text" })
    await expect(getBackgroundTaskRecord("r1")).resolves.toMatchObject({
      collectedAt: expect.any(Number),
    })
  })

  it("notifies the registered settle listener with meta + settle payload", async () => {
    const listener = jest.fn()
    setRendererBackgroundSettleListener(listener)
    startRendererBackgroundRun("r1", meta(), Promise.resolve(ok("done")))
    await collectRendererBackgroundResult("r1")

    expect(listener).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({ subagentId: "reviewer", sessionId: "ses_1", mode: "background" }),
      expect.objectContaining({ status: "done", resultText: "done" })
    )
  })

  it("publishes minimal start/settle lifecycle events without prompt or result text", async () => {
    const listener = jest.fn()
    const unsubscribe = subscribeRendererBackgroundLifecycle(listener)

    startRendererBackgroundRun("r1", meta(), Promise.resolve(ok("sensitive result")))
    await collectRendererBackgroundResult("r1")

    expect(listener.mock.calls).toEqual([
      [{ type: "started", runId: "r1", taskKind: "subagent" }],
      [{ type: "settled", runId: "r1", status: "done" }],
    ])
    expect(JSON.stringify(listener.mock.calls)).not.toContain("check this")
    expect(JSON.stringify(listener.mock.calls)).not.toContain("sensitive result")

    unsubscribe()
    startRendererBackgroundRun("r2", meta(), new Promise(() => {}))
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it("keeps lifecycle subscribers alive when the delivery settle listener throws", async () => {
    const lifecycle = jest.fn()
    subscribeRendererBackgroundLifecycle(lifecycle)
    setRendererBackgroundSettleListener(() => {
      throw new Error("delivery observer failed")
    })

    startRendererBackgroundRun("r1", meta(), Promise.resolve(ok("done")))
    await collectRendererBackgroundResult("r1")

    expect(lifecycle).toHaveBeenLastCalledWith({
      type: "settled",
      runId: "r1",
      status: "done",
    })
  })

  it("journals a background failure with its envelope message + partial output", async () => {
    const failed: PluginSubagentDispatchResult = {
      text: "429 too many requests",
      channel: "text",
      toolsAvailable: false,
      runId: "r1",
      finishReason: "error",
      errorEnvelope: {
        code: "rate-limit",
        retryable: true,
        message: "429 too many requests",
        partialText: "got halfway",
      },
    }
    startRendererBackgroundRun("r1", meta(), Promise.resolve(failed))
    await collectRendererBackgroundResult("r1")

    await expect(getBackgroundTaskRecord("r1")).resolves.toMatchObject({
      status: "error",
      error: "429 too many requests",
      resultText: "got halfway",
      mode: "background",
    })
  })

  it("ignores non-renderer and still-running journal rows on collect", async () => {
    await getDb().backgroundTasks.bulkPut([
      {
        runId: "cli-row",
        kind: "subagent",
        subagentId: "reviewer",
        prompt: "check this",
        sessionId: "ses_1",
        host: "cli",
        status: "done",
        startedAt: 1000,
        settledAt: 2000,
        resultText: "cli result",
      },
      {
        runId: "running-row",
        kind: "subagent",
        subagentId: "reviewer",
        prompt: "check this",
        sessionId: "ses_1",
        host: "renderer",
        status: "running",
        startedAt: 1000,
      },
    ])

    await expect(collectRendererBackgroundResult("cli-row")).resolves.toBeUndefined()
    await expect(collectRendererBackgroundResult("running-row")).resolves.toBeUndefined()
  })

  describe("a run that waits at an external agent (R04)", () => {
    const waiting = (runId: string): PluginSubagentDispatchResult => ({
      text: "which branch?",
      channel: "external",
      toolsAvailable: false,
      runId,
      finishReason: "waiting",
    })

    it("answers with the pause as often as it is asked, and is not collected by it", async () => {
      startRendererBackgroundRun("looked", meta(), Promise.resolve(waiting("looked")))
      for (let look = 0; look < 2; look++) {
        await expect(collectRendererBackgroundResult("looked")).resolves.toMatchObject({
          finishReason: "waiting",
          text: "which branch?",
        })
      }
      expect((await getDb().backgroundTasks.get("looked"))?.collectedAt).toBeUndefined()
    })

    it.each([
      [{ status: "done" as const, resultText: "merged" }, { text: "merged" }],
      [
        { status: "error" as const, error: "Cancelled.", interrupted: true },
        { text: "Cancelled.", finishReason: "error" },
      ],
    ])("gives the first collect after the end the end: %j", async (settlement, expected) => {
      const runId = `ended-${settlement.status}`
      const settled = jest.fn()
      setRendererBackgroundSettleListener(settled)
      startRendererBackgroundRun(runId, meta(), Promise.resolve(waiting(runId)))
      await collectRendererBackgroundResult(runId)
      expect(settleWaitingRendererBackgroundRun(runId, settlement)).toBe(true)
      const result = await collectRendererBackgroundResult(runId)
      expect(result).toMatchObject(expected)
      expect(result?.finishReason).not.toBe("waiting")
      expect(settled).toHaveBeenCalledTimes(1)
      expect(hasRendererBackgroundRun(runId)).toBe(false)
    })

    it("is still found after a restart, by the question it left", async () => {
      await getDb().backgroundTasks.put({ runId: "restarted", ...meta(), mode: "background" })
      await childRun("restarted")
      const { createRunInterrupt } = await import("@/lib/execution/run-control")
      await createRunInterrupt({
        id: "q1",
        runId: "execution:job:restarted",
        type: "ask_user",
        status: "pending",
        title: "which branch?",
        subject: {
          externalTaskPause: {
            reason: "input-required",
            taskId: "t1",
            agentId: "a2a",
            externalSessionId: "s1",
            message: "which branch?",
          },
        },
        createdAt: 1,
        expiresAt: Date.now() + 60_000,
      })
      await expect(collectRendererBackgroundResult("restarted")).resolves.toMatchObject({
        finishReason: "waiting",
        text: "which branch?",
        taskPause: { taskId: "t1", agentId: "a2a" },
      })
    })
  })

  it("replays the journal after the live result was collected (idempotent collect)", async () => {
    startRendererBackgroundRun("r1", meta(), Promise.resolve(ok("done")))

    await expect(collectRendererBackgroundResult("r1")).resolves.toMatchObject({ text: "done" })
    await expect(collectRendererBackgroundResult("r1")).resolves.toMatchObject({ text: "done" })
  })

  it("falls back to an interrupted notice for journaled interrupted runs", async () => {
    await getDb().backgroundTasks.put({
      runId: "r1",
      kind: "subagent",
      subagentId: "reviewer",
      prompt: "check this",
      sessionId: "ses_1",
      host: "renderer",
      startedAt: 1000,
      settledAt: 2000,
      interruptedAt: 2000,
    })

    await expect(collectRendererBackgroundResult("r1")).resolves.toMatchObject({
      text: 'Background run "r1" was interrupted before it finished.',
      finishReason: "error",
    })
  })

  it("returns undefined when neither live memory nor journal knows the run", async () => {
    await expect(collectRendererBackgroundResult("missing")).resolves.toBeUndefined()
  })

  it("returns undefined when the journal read fails for a missing live run", async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock("@/lib/db/background-tasks", () => ({
        createDexieBackgroundTaskJournal: () => ({
          recordStart: jest.fn(),
          recordSettle: jest.fn(),
        }),
        getBackgroundTaskRecord: jest.fn().mockRejectedValue(new Error("db down")),
        interruptBackgroundTasksOnBoot: jest.fn(),
      }))
      const fresh = await import("./renderer-subagent-registry")

      await expect(fresh.collectRendererBackgroundResult("missing")).resolves.toBeUndefined()
      jest.dontMock("@/lib/db/background-tasks")
    })
  })

  it("cancels a running task through its registered cancel hook", () => {
    const cancel = jest.fn()
    startRendererBackgroundRun("r1", meta(), new Promise<PluginSubagentDispatchResult>(() => {}), {
      cancel,
    })

    expect(cancelRendererBackgroundRun("r1")).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it("reconciles renderer running rows on boot", async () => {
    await getDb().backgroundTasks.put({
      runId: "stale",
      ownerLease: { ownerId: "closed-window", epoch: 1, expiresAt: 2000 },
      kind: "subagent",
      subagentId: "reviewer",
      prompt: "check this",
      sessionId: "ses_1",
      host: "renderer",
      status: "running",
      startedAt: 1000,
    })

    const flipped = await interruptRendererBackgroundTasksOnBoot({ now: () => 3000 })

    await expect(getBackgroundTaskRecord("stale")).resolves.toMatchObject({
      status: "interrupted",
      settledAt: 3000,
    })
    expect(flipped).toEqual([expect.objectContaining({ runId: "stale", status: "interrupted" })])
  })

  // The launcher that would have settled the run's row died with its host.
  it("settles an interrupted run's child run as cancelled, unknown owners included", async () => {
    const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
    const { getExecutionRun } = await import("@/lib/db/execution-runs")
    await startToolExecutionRun("ses_1", { runId: "execution:job:stale" })
    await startToolExecutionRun("ses_1", { runId: "execution:job:ownerless" })
    await startToolExecutionRun("ses_1", { runId: "execution:job:alive" })
    const base = {
      kind: "subagent" as const,
      subagentId: "reviewer",
      prompt: "check this",
      sessionId: "ses_1",
      host: "renderer" as const,
      status: "running" as const,
      startedAt: 1000,
    }
    await getDb().backgroundTasks.bulkPut([
      {
        ...base,
        runId: "stale",
        ownerLease: { ownerId: "closed-window", epoch: 1, expiresAt: 2000 },
      },
      { ...base, runId: "ownerless" },
      // Another window still holds this one.
      {
        ...base,
        runId: "alive",
        ownerLease: { ownerId: "other-window", epoch: 1, expiresAt: 9000 },
      },
    ])

    await interruptRendererBackgroundTasksOnBoot({ now: () => 3000 })

    await expect(getExecutionRun("execution:job:stale")).resolves.toMatchObject({
      status: "cancelled",
    })
    await expect(getExecutionRun("execution:job:ownerless")).resolves.toMatchObject({
      status: "cancelled",
    })
    await expect(getExecutionRun("execution:job:alive")).resolves.toMatchObject({
      status: "running",
    })
  })
})

describe("journalRendererForegroundRun", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0))

  it("returns a fenced error instead of late success after its lease expires", async () => {
    let resolveLate!: (value: PluginSubagentDispatchResult) => void
    const producer = new Promise<PluginSubagentDispatchResult>((resolve) => {
      resolveLate = resolve
    })
    const result = journalRendererForegroundRun("fg-expired", meta(), producer)
    await settle()
    const row = await getBackgroundTaskRecord("fg-expired")
    await getDb().backgroundTasks.update("fg-expired", {
      ownerLease: { ...row!.ownerLease!, expiresAt: Date.now() },
    })
    resolveLate(ok("unowned late success", "fg-expired"))
    await expect(result).resolves.toMatchObject({
      runId: "fg-expired",
      finishReason: "error",
      errorEnvelope: { retryable: false },
    })
    expect((await getBackgroundTaskRecord("fg-expired"))?.resultText).toBeUndefined()
  })

  it("journals a foreground run as mode foreground and settles done, never collectable", async () => {
    await journalRendererForegroundRun("fg1", meta(), Promise.resolve(ok("fg done", "fg1")))
    await settle()

    await expect(getBackgroundTaskRecord("fg1")).resolves.toMatchObject({
      mode: "foreground",
      status: "done",
      resultText: "fg done",
      usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 },
    })
    // Foreground rows never enter the collectable registry…
    expect(hasRendererBackgroundRun("fg1")).toBe(false)
    expect(listRendererBackgroundRuns()).toEqual([])
    // …but the journal fallback would still answer a collect for the DONE row;
    // that is acceptable (result reuse), the live path is what must stay clean.
  })

  it("settles a foreground failure with error + salvaged partial output", async () => {
    const failed: PluginSubagentDispatchResult = {
      text: "boom",
      channel: "text",
      toolsAvailable: false,
      runId: "fg1",
      finishReason: "error",
      errorEnvelope: { code: "network", retryable: true, message: "boom", partialText: "half" },
    }
    await journalRendererForegroundRun("fg1", meta(), Promise.resolve(failed))
    await settle()

    await expect(getBackgroundTaskRecord("fg1")).resolves.toMatchObject({
      status: "error",
      error: "boom",
      resultText: "half",
      mode: "foreground",
    })
  })

  it("marks cancelled foreground runs as error rows so boot reconciliation skips them", async () => {
    const cancelled: PluginSubagentDispatchResult = {
      text: "cancelled",
      channel: "text",
      toolsAvailable: false,
      runId: "fg1",
      finishReason: "cancelled",
    }
    await journalRendererForegroundRun("fg1", meta(), Promise.resolve(cancelled))
    await settle()

    await expect(getBackgroundTaskRecord("fg1")).resolves.toMatchObject({
      status: "error",
      error: "cancelled",
    })
  })

  it("settles an unexpected rejection as an error row (belt-and-braces)", async () => {
    await journalRendererForegroundRun("fg1", meta(), Promise.reject(new Error("unexpected")))
    await settle()

    await expect(getBackgroundTaskRecord("fg1")).resolves.toMatchObject({
      status: "error",
      error: "unexpected",
    })
  })

  it("a foreground run interrupted by reload reconciles to interrupted on boot", async () => {
    journalRendererForegroundRun("fg1", meta(), new Promise(() => {}))
    await settle()

    const row = await getBackgroundTaskRecord("fg1")
    const flipped = await interruptRendererBackgroundTasksOnBoot({
      now: () => row!.ownerLease!.expiresAt,
    })

    expect(flipped).toEqual([
      expect.objectContaining({ runId: "fg1", status: "interrupted", mode: "foreground" }),
    ])
  })
})

it("delivers an admitted run only after the result is durable and does not overwrite admission", async () => {
  const { createDexieBackgroundTaskJournal } = await import("@/lib/db/background-tasks")
  const journal = createDexieBackgroundTaskJournal()
  await journal.recordStart({ runId: "accepted", ...meta(), status: "running", mode: "background" })
  const persistedAtDelivery: unknown[] = []
  setRendererBackgroundSettleListener(() => {
    persistedAtDelivery.push(getBackgroundTaskRecord("accepted"))
  })
  startAcceptedRendererBackgroundRun(
    "accepted",
    meta(),
    Promise.resolve(ok("durable result")),
    journal
  )
  await expect(collectRendererBackgroundResult("accepted")).resolves.toMatchObject({
    text: "durable result",
  })
  expect(persistedAtDelivery).toHaveLength(1)
  await expect(persistedAtDelivery[0]).resolves.toMatchObject({
    status: "done",
    resultText: "durable result",
  })
})

it("does not interrupt this renderer's live run when boot reconciliation repeats", async () => {
  startRendererBackgroundRun("live", meta(), new Promise<PluginSubagentDispatchResult>(() => {}))
  // Let the existing best-effort admission journal commit.
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(await getBackgroundTaskRecord("live")).toMatchObject({ status: "running" })
  const interrupted = await interruptRendererBackgroundTasksOnBoot()
  expect(interrupted).toEqual([])
  expect(await getBackgroundTaskRecord("live")).toMatchObject({ status: "running" })
})

it("does not settle a waiting external dispatch as done in the background registry (ADV05)", async () => {
  const onSettle = jest.fn()
  setRendererBackgroundSettleListener(onSettle)
  try {
    startRendererBackgroundRun(
      "waiting-a2a",
      meta(),
      Promise.resolve({
        text: "Please authorize",
        channel: "external",
        toolsAvailable: true,
        finishReason: "waiting",
      })
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    const row = await getDb().backgroundTasks.get("waiting-a2a")
    expect(row?.settledAt).toBeUndefined()
    expect(row?.deliveryState).toBeUndefined()
    const record = await getBackgroundTaskRecord("waiting-a2a")
    expect(record?.status).toBe("running")
    expect(onSettle).not.toHaveBeenCalled()
  } finally {
    setRendererBackgroundSettleListener(undefined)
  }
})

it("does not interrupt a CLI host's independent running work", async () => {
  await getDb().backgroundTasks.put({
    ...meta(),
    runId: "cli-live",
    host: "cli",
    status: "running",
  })
  expect(await interruptRendererBackgroundTasksOnBoot()).toEqual([])
  expect(await getBackgroundTaskRecord("cli-live")).toMatchObject({ status: "running" })
})
