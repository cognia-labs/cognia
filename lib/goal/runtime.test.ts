/** @jest-environment jsdom */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import type { AppSettings } from "@cognia/agent-config-types"
import { __resetDbForTesting, getDb, whenSeeded } from "@/lib/db/schema"
import { __resetRedactionKey } from "@/lib/twin/ingest/redaction-key"
import { listGoalEvents, updateGoal } from "@/lib/db/goals"
import { whileScheduled } from "@/lib/scheduler/run-cause"
import { isTauri } from "@/lib/platform/detect"
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isTauri: jest.fn(() => false),
}))
const emit = jest.fn()
jest.mock("@tauri-apps/api/event", () => ({ emit: (...args: unknown[]) => emit(...args) }))
const onGoalTerminalMock = jest.fn().mockResolvedValue(undefined)
jest.mock("./completion-linkage", () => ({
  onGoalTerminal: (...a: unknown[]) => onGoalTerminalMock(...a),
  toGoalHookPayload: (g: unknown) => g,
}))

import {
  DEFAULT_GOAL_CONFIG,
  __resetGoalRuntimeForTesting,
  getGoalRuntime,
  resolveGoalConfig,
} from "./runtime"

const dbFixture = createRecreatedDbTestFixture()
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  await dbFixture.restore()
  await __resetRedactionKey()
  __resetGoalRuntimeForTesting()
  onGoalTerminalMock.mockClear()
})

describe("resolveGoalConfig", () => {
  it("returns hard-coded defaults when AppSettings is null", () => {
    expect(resolveGoalConfig(null)).toEqual(DEFAULT_GOAL_CONFIG)
  })

  it("uses AppSettings.goals values when present", () => {
    const settings = { goals: { maxTurns: 50, timeoutMs: 60_000 } } as unknown as AppSettings
    const out = resolveGoalConfig(settings)
    expect(out.maxTurns).toBe(50)
    expect(out.timeoutMs).toBe(60_000)
    // Unspecified fields fall back to defaults
    expect(out.maxTokens).toBe(DEFAULT_GOAL_CONFIG.maxTokens)
    expect(out.maxJudgeFailures).toBe(DEFAULT_GOAL_CONFIG.maxJudgeFailures)
  })

  it("overrides win over settings", () => {
    const settings = { goals: { maxTurns: 50 } } as unknown as AppSettings
    const out = resolveGoalConfig(settings, { maxTurns: 10 })
    expect(out.maxTurns).toBe(10)
  })

  it("resolves maxBudgetUsd from override > defaults, undefined when neither set", () => {
    expect(resolveGoalConfig(null).maxBudgetUsd).toBeUndefined()
    const fromDefaults = { goals: { maxBudgetUsd: 5 } } as unknown as AppSettings
    expect(resolveGoalConfig(fromDefaults).maxBudgetUsd).toBe(5)
    expect(resolveGoalConfig(fromDefaults, { maxBudgetUsd: 2 }).maxBudgetUsd).toBe(2)
  })

  it("preserves inlineStopCondition from overrides", () => {
    const out = resolveGoalConfig(null, { inlineStopCondition: "or after 2h" })
    expect(out.inlineStopCondition).toBe("or after 2h")
  })

  it("preserves an immutable published Workflow verifier binding", () => {
    const verificationWorkflow = {
      workflowId: "wf-1",
      versionId: "wfv-1",
      deploymentId: "wfd-1",
      deploymentRevision: 2,
      dependencyLock: { workflows: {}, indexes: {} },
    }
    expect(resolveGoalConfig(null, { verificationWorkflow }).verificationWorkflow).toEqual(
      verificationWorkflow
    )
  })

  it("merges judge + pacing fields from settings (ADR-0019 Phase 2)", () => {
    const settings = {
      goals: {
        judgeModel: "claude-haiku-4-5",
        judgeProvider: "anthropic",
        judgeTemperature: 0.2,
        judgeMaxTokens: 120,
        manualContinue: true,
        continuationIntervalMs: 5_000,
        quietHours: { from: "22:00", to: "07:00", tz: "UTC" },
      },
    } as unknown as AppSettings
    const out = resolveGoalConfig(settings)
    expect(out.judgeModel).toBe("claude-haiku-4-5")
    expect(out.judgeProvider).toBe("anthropic")
    expect(out.judgeTemperature).toBe(0.2)
    expect(out.judgeMaxTokens).toBe(120)
    expect(out.manualContinue).toBe(true)
    expect(out.continuationIntervalMs).toBe(5_000)
    expect(out.quietHours).toEqual({ from: "22:00", to: "07:00", tz: "UTC" })
  })

  it("per-goal overrides win over settings for judge/pacing fields", () => {
    const settings = { goals: { judgeModel: "haiku" } } as unknown as AppSettings
    const out = resolveGoalConfig(settings, { judgeModel: "opus", manualContinue: true })
    expect(out.judgeModel).toBe("opus")
    expect(out.manualContinue).toBe(true)
  })
})

describe("GoalRuntime.createGoal", () => {
  it("creates a fresh row with active status and a generationId", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "write a haiku" })
    expect(goal.status).toBe("active")
    expect(goal.generationId).toMatch(/^[0-9a-f]{8}-/)
    expect(goal.turnsUsed).toBe(0)
    expect(goal.tokensUsed).toBe(0)
  })

  it("redacts the objective into safeObjective", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "ping alice@example.com",
    })
    expect(goal.rawObjective).toBe("ping alice@example.com")
    expect(goal.safeObjective).toContain("<EMAIL_001>")
    expect(goal.redactionMapEnc).not.toBe("")
  })

  it("logs a goal_created event", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const events = await listGoalEvents(goal.id)
    expect(events.some((e) => e.kind === "goal_created")).toBe(true)
  })

  it("auto-terminates an existing open goal before creating a new one", async () => {
    const rt = getGoalRuntime()
    const first = await rt.createGoal({ sessionId: "ses_a", rawObjective: "first" })
    expect(first.status).toBe("active")
    const second = await rt.createGoal({ sessionId: "ses_a", rawObjective: "second" })
    expect(second.id).not.toBe(first.id)
    const firstAfter = await rt.getActiveGoalForSession("ses_a")
    expect(firstAfter?.id).toBe(second.id)
    const firstEvents = await listGoalEvents(first.id)
    expect(firstEvents.some((e) => e.kind === "user_stopped")).toBe(true)
  })

  it.each([false, true])("completes only the replaced goal (paused: %s)", async (startPaused) => {
    const rt = getGoalRuntime()
    const previous = await rt.createGoal({ sessionId: "a", rawObjective: "first", startPaused })
    const other = await rt.createGoal({ sessionId: "b", rawObjective: "independent" })
    const next = await rt.createGoal({ sessionId: "a", rawObjective: "next" })
    expect(onGoalTerminalMock).toHaveBeenCalledTimes(1)
    expect(onGoalTerminalMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: previous.id, status: "stopped", endedAt: expect.any(Number) })
    )
    expect((await rt.getActiveGoalForSession("b"))?.id).toBe(other.id)
    expect((await rt.getActiveGoalForSession("a"))?.id).toBe(next.id)
  })

  it("keeps one open goal and one event per committed replacement under concurrency", async () => {
    const rt = getGoalRuntime()
    const before = await rt.createGoal({ sessionId: "a", rawObjective: "first" })
    const created = await Promise.all(
      ["second", "third"].map((rawObjective) => rt.createGoal({ sessionId: "a", rawObjective }))
    )
    const active = await rt.getActiveGoalForSession("a")
    expect(created.map((row) => row.id)).toContain(active?.id)
    const stopped = [before, ...created].filter((row) => row.id !== active?.id)
    for (const row of stopped) {
      expect((await listGoalEvents(row.id)).filter((e) => e.kind === "user_stopped")).toHaveLength(
        1
      )
      expect(onGoalTerminalMock).toHaveBeenCalledWith(
        expect.objectContaining({ id: row.id, status: "stopped" })
      )
    }
    expect(onGoalTerminalMock).toHaveBeenCalledTimes(2)
  })

  it("creates a paused goal when startPaused is true", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      startPaused: true,
    })
    expect(goal.status).toBe("paused")
  })

  it("applies caller config overrides", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      config: { maxTurns: 5 },
    })
    expect(goal.config.maxTurns).toBe(5)
  })
})

// ── ADR-0070 Phase 2 — risk-driven ceremony ──────────────────────────────
describe("GoalRuntime.createGoal — for a run nobody typed", () => {
  const create = (over: object) =>
    getGoalRuntime().createGoal({ sessionId: "s", rawObjective: "new", ...over })

  it("keeps the conversation's open goal", async () => {
    const open = await create({ rawObjective: "old" })
    await expect(create({ keepOpen: true })).rejects.toMatchObject({
      name: "OpenGoalInTheWayError",
      goal: { id: open.id },
    })
    expect(await getGoalRuntime().getActiveGoalForSession("s")).toMatchObject({ id: open.id })
    expect((await listGoalEvents(open.id, 10)).map((e) => e.kind)).toEqual(["goal_created"])
  })

  it("changes nothing once the run is cancelled", async () => {
    const open = await create({ rawObjective: "old" })
    const controller = new AbortController()
    const pending = create({ signal: controller.signal })
    controller.abort(new Error("cancelled"))
    await expect(pending).rejects.toThrow("cancelled")
    expect(await getGoalRuntime().getActiveGoalForSession("s")).toMatchObject({ id: open.id })
    expect(await getDb().chatGoals.count()).toBe(1)
  })
})

describe("GoalRuntime — the end of a background run", () => {
  const create = (executionId = "exec_1") =>
    getGoalRuntime().createGoal({
      sessionId: executionId,
      rawObjective: "x",
      schedule: { executionId },
    })

  it("hands an undriven goal to the person, or closes it, with the reason", async () => {
    const rt = getGoalRuntime()
    const failed = await create("a")
    expect(await rt.endBackgroundRun(failed.id, "run_failed", "no judge")).toMatchObject({
      changed: true,
      goal: { status: "paused" },
    })
    expect((await listGoalEvents(failed.id, 10)).map((e) => e.payload)).toContainEqual({
      kind: "exit_triggered",
      exit: "run_failed",
      reason: "no judge",
    })
    const cancelled = await create("b")
    await rt.endBackgroundRun(cancelled.id, "run_cancelled", "cancelled")
    expect((await getDb().chatGoals.get(cancelled.id))?.status).toBe("stopped")
    // It never had a turn: its run tells the end, not the goal.
    expect(onGoalTerminalMock).not.toHaveBeenCalled()
  })

  it("leaves alone a goal that ended, or that the person took back", async () => {
    const rt = getGoalRuntime()
    const goal = await create()
    await rt.pauseGoal(goal.id)
    expect((await rt.endBackgroundRun(goal.id, "run_failed", "x")).changed).toBe(false)
    await rt.resumeGoal(goal.id)
    expect((await rt.endBackgroundRun(goal.id, "run_failed", "x")).changed).toBe(false)
    expect((await getDb().chatGoals.get(goal.id))?.status).toBe("active")
  })

  it("settles the goals of runs the app was closed on", async () => {
    const cut = await create("cut")
    const other = await create("other")
    await getGoalRuntime().endInterruptedRuns(new Set(["cut"]))
    expect((await getDb().chatGoals.get(cut.id))?.status).toBe("paused")
    expect((await getDb().chatGoals.get(other.id))?.status).toBe("active")
  })
})

describe("GoalRuntime — a resumed goal waits for the person's message", () => {
  async function readAfterGuard(id: string) {
    const db = getDb()
    return db.transaction("rw", db.chatGoals, () => db.chatGoals.get(id))
  }

  it.each(["interactive", "scheduler", "plugin", "workflow", "remote"] as const)(
    "only arms a local instruction for an interactive goal, origin %s",
    async (origin) => {
      const goal = await getGoalRuntime().createGoal({
        sessionId: "s",
        origin,
        rawObjective: "review",
      })
      expect(Boolean(goal.awaitingInstruction)).toBe(origin === "interactive")
      expect(Boolean((await getDb().chatGoals.get(goal.id))?.awaitingInstruction)).toBe(
        origin === "interactive"
      )
    }
  )

  it("keeps a pending verdict paused when an ordinary resume arrives", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "s", rawObjective: "review" })
    await updateGoal(goal.id, { status: "paused", awaitingAcceptance: true })
    const result = await rt.resumeGoal(goal.id)
    expect(result).toMatchObject({
      status: "paused",
      awaitingAcceptance: true,
      generationId: goal.generationId,
    })
    expect((await getDb().chatGoals.get(goal.id))?.status).toBe("paused")
    expect((await listGoalEvents(goal.id)).map((event) => event.kind)).not.toContain("user_resumed")
  })

  it("keeps the new instruction pending when a turn from a previous resume finally starts", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "s", rawObjective: "review" })
    await rt.pauseGoal(goal.id)
    const earlier = (await rt.resumeGoal(goal.id))!
    await rt.pauseGoal(goal.id)
    const current = (await rt.resumeGoal(goal.id))!
    expect(earlier.generationId).not.toBe(current.generationId)
    const release = rt.guardTurnDeadline(earlier, () => undefined)
    try {
      expect(await readAfterGuard(goal.id)).toMatchObject({
        generationId: current.generationId,
        awaitingInstruction: true,
      })
    } finally {
      release()
    }
  })

  it("clears the instruction marker when the resumed turn starts", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "s", rawObjective: "x" })
    expect(goal.awaitingInstruction).toBeUndefined()
    await rt.pauseGoal(goal.id)
    const resumed = (await rt.resumeGoal(goal.id))!
    expect(resumed.awaitingInstruction).toBe(true)
    const release = rt.guardTurnDeadline(resumed, () => undefined)
    try {
      expect((await readAfterGuard(goal.id))?.awaitingInstruction).toBe(false)
    } finally {
      release()
    }
  })
})

describe("GoalRuntime.createGoal — the schedules behind a goal", () => {
  const cause = { rootExecutionId: "exec-1", ancestors: ["task-1"] }

  it("keeps the scheduled run that made it", async () => {
    const goal = await getGoalRuntime().createGoal({
      sessionId: "s-schedule",
      rawObjective: "tidy up",
      schedule: { executionId: "exec-1", cause },
    })
    expect(goal).toMatchObject({ cause, schedulerExecutionId: "exec-1" })
  })

  it("counts a goal made in a schedule's turn as its own step on that chain", async () => {
    const make = () => getGoalRuntime().createGoal({ sessionId: "s-turn", rawObjective: "tidy up" })
    const during = await whileScheduled("s-turn", cause, make)
    expect(during.cause).toEqual({ rootExecutionId: during.id, ancestors: ["task-1"] })
    expect(during.schedulerExecutionId).toBeUndefined()
    // What a person makes there afterwards is theirs.
    expect((await make()).cause).toBeUndefined()
  })
})

describe("GoalRuntime.createGoal — risk gating", () => {
  /** A character that can drive the machine → computer-use → high risk. */
  const riskyCharacter = async () => {
    await getDb().characters.put({
      id: "char_risky",
      name: "Risky",
      enableComputerUse: true,
    } as never)
    return "char_risky"
  }

  it("leaves a low-risk goal completely alone", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "summarize the docs" })
    expect(goal.config.requireAcceptance).toBeFalsy()
    expect(goal.config.manualContinue).toBeFalsy()
    const events = await listGoalEvents(goal.id)
    const created = events.find((e) => e.kind === "goal_created")
    expect((created?.payload as { risk?: unknown }).risk).toBeUndefined()
  })

  it("auto-enables requireAcceptance for a medium-risk objective", async () => {
    const rt = getGoalRuntime()
    // credential-auth is `elevated` → medium → acceptance but not manual hold.
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "rotate the api key for staging",
    })
    expect(goal.config.requireAcceptance).toBe(true)
    expect(goal.config.manualContinue).toBeFalsy()
  })

  it("high risk + interactive also holds each turn", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "clean things up",
      characterId: await riskyCharacter(),
    })
    expect(goal.config.requireAcceptance).toBe(true)
    expect(goal.config.manualContinue).toBe(true)
  })

  it.each(["scheduler", "plugin", "remote", "workflow"] as const)(
    "high risk + %s origin gets acceptance but NEVER manualContinue",
    async (origin) => {
      // manualContinue headless would park the goal forever — a hang, not a gate.
      const rt = getGoalRuntime()
      const goal = await rt.createGoal({
        sessionId: "ses_a",
        rawObjective: "clean things up",
        characterId: await riskyCharacter(),
        origin,
      })
      expect(goal.config.requireAcceptance).toBe(true)
      expect(goal.config.manualContinue).toBeFalsy()
    }
  )

  it("records the assessment on goal_created so the operator sees WHY", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      characterId: await riskyCharacter(),
    })
    const events = await listGoalEvents(goal.id)
    const created = events.find((e) => e.kind === "goal_created")
    const risk = (
      created?.payload as { risk?: { tier: string; surfaces: string[]; reason: string } }
    ).risk
    expect(risk?.tier).toBe("high")
    expect(risk?.surfaces).toContain("computer-use")
    expect(risk?.reason).toMatch(/computer-use/)
  })

  it("riskGating:false restores the old behavior", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "delete everything",
      characterId: await riskyCharacter(),
      config: { riskGating: false },
    })
    expect(goal.config.requireAcceptance).toBeFalsy()
    expect(goal.config.manualContinue).toBeFalsy()
  })

  it("never lowers a flag the user set explicitly", async () => {
    // Raise-only: a low assessment must not clear the user's own choice.
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "summarize the docs",
      config: { requireAcceptance: true, manualContinue: true },
    })
    expect(goal.config.requireAcceptance).toBe(true)
    expect(goal.config.manualContinue).toBe(true)
  })

  it("never lowers an explicit manualContinue even under a headless origin", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "summarize the docs",
      config: { manualContinue: true },
      origin: "scheduler",
    })
    expect(goal.config.manualContinue).toBe(true)
  })

  it("survives a character that no longer resolves", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      characterId: "char_missing",
    })
    expect(goal.status).toBe("active")
  })
})

// ── v49 — /goal × IM guardrail (inbox-optimization plan) ──────────────
//
// Goals targeting an IM-bound session must check the conversation
// override for `allowGoalDriving`. Off → throw GoalImBlocked + audit
// `goal.blocked.im`. On → audit `goal.started.im` and proceed.
// Non-IM sessions ignore the field entirely.
describe("GoalRuntime.createGoal — IM guardrail", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { GoalImBlocked } = require("./runtime") as {
    GoalImBlocked: new (...a: unknown[]) => Error
  }

  async function seedImSession(
    overrides?: { allowGoalDriving?: boolean },
    adapterCeiling?: string[]
  ): Promise<void> {
    const db = getDb()
    const now = Date.now()
    await db.sessions.put({
      id: "ses_im",
      title: "TG chat",
      modelId: "claude-sonnet-4-6",
      providerId: "anthropic",
      systemPrompt: "",
      kind: "direct",
      platformBinding: {
        platform: "telegram",
        adapterId: "tg-1",
        conversationKey: "telegram:tg-1:42",
      },
      createdAt: now,
      updatedAt: now,
    } as unknown as Parameters<typeof db.sessions.put>[0])

    await db.adapterInstances.put({
      id: "tg-1",
      type: "telegram",
      displayName: "TG",
      enabled: true,
      transportMode: "longpoll",
      settings: {},
      credentialsRef: { keyringService: "test", accounts: [] },
      trigger: { rules: [], blockers: [], storeUnmatchedInDraftMode: false },
      defaultMode: "auto",
      ...(adapterCeiling ? { hostCapabilityCeiling: adapterCeiling } : {}),
      createdAt: now,
      updatedAt: now,
    } as never)

    if (overrides && typeof overrides.allowGoalDriving === "boolean") {
      await db.conversationOverrides.put({
        id: "co-im",
        conversationKey: "telegram:tg-1:42",
        sessionId: "ses_im",
        allowGoalDriving: overrides.allowGoalDriving,
        createdAt: now,
        updatedAt: now,
      })
    }
  }

  it("throws GoalImBlocked + writes audit when IM session has no override", async () => {
    await seedImSession()
    const rt = getGoalRuntime()
    await expect(
      rt.createGoal({ sessionId: "ses_im", rawObjective: "auto-reply spam" })
    ).rejects.toBeInstanceOf(GoalImBlocked)

    const audit = await getDb().connectorAudit.where("kind").equals("goal.blocked.im").toArray()
    expect(audit).toHaveLength(1)
    expect(audit[0].adapterId).toBe("tg-1")
    expect(audit[0].conversationKey).toBe("telegram:tg-1:42")
    expect(audit[0].reason).toBe("allow_goal_driving_off")
  })

  it("throws when override exists but allowGoalDriving is false", async () => {
    await seedImSession({ allowGoalDriving: false })
    const rt = getGoalRuntime()
    await expect(rt.createGoal({ sessionId: "ses_im", rawObjective: "x" })).rejects.toBeInstanceOf(
      GoalImBlocked
    )
  })

  it("allows the goal + writes audit when override opts in", async () => {
    await seedImSession({ allowGoalDriving: true })
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_im", rawObjective: "summarise channel" })
    expect(goal.status).toBe("active")

    const audit = await getDb().connectorAudit.where("kind").equals("goal.started.im").toArray()
    expect(audit).toHaveLength(1)
    expect(audit[0].adapterId).toBe("tg-1")
  })

  it("blocks an opted-in conversation when the adapter ceiling excludes goal driving", async () => {
    await seedImSession({ allowGoalDriving: true }, ["ocr"])
    const rt = getGoalRuntime()
    await expect(rt.createGoal({ sessionId: "ses_im", rawObjective: "x" })).rejects.toBeInstanceOf(
      GoalImBlocked
    )
    const audit = await getDb().connectorAudit.where("kind").equals("goal.blocked.im").first()
    expect(audit?.reason).toBe("adapter_goal_driving_ceiling")
  })

  it("non-IM sessions are not gated", async () => {
    // No platformBinding — the guard short-circuits and the goal starts.
    const rt = getGoalRuntime()
    await expect(
      rt.createGoal({ sessionId: "ses_direct", rawObjective: "fine" })
    ).resolves.toMatchObject({ status: "active" })
    // No audit rows for IM kinds.
    const blocked = await getDb().connectorAudit.where("kind").equals("goal.blocked.im").count()
    const started = await getDb().connectorAudit.where("kind").equals("goal.started.im").count()
    expect(blocked + started).toBe(0)
  })
})

describe("GoalRuntime — pause/resume/stop transitions", () => {
  it("publishes a desktop status transition without sharing the goal text", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "private objective" })
    jest.mocked(isTauri).mockReturnValue(true)
    try {
      await rt.pauseGoal(goal.id)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(emit).toHaveBeenCalledWith("goal://status", {
        sessionId: "ses_a",
        goalId: goal.id,
        status: "paused",
      })
    } finally {
      jest.mocked(isTauri).mockReturnValue(false)
    }
  })

  it("pauseGoal: active → paused, rotates generationId, logs event", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const paused = await rt.pauseGoal(g.id)
    expect(paused?.status).toBe("paused")
    expect(paused?.generationId).not.toBe(g.generationId)
    const events = await listGoalEvents(g.id)
    expect(events.some((e) => e.kind === "user_paused")).toBe(true)
  })

  it("ignores a missing judge from before a pause and resume", async () => {
    const rt = getGoalRuntime()
    const original = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    await rt.pauseGoal(original.id)
    const resumed = await rt.resumeGoal(original.id)
    expect(resumed?.status).toBe("active")
    const controller = new AbortController()
    const unregister = rt.registerAbortController(original.id, controller)
    try {
      expect(await rt.pauseGoal(original.id, original.generationId)).toBeNull()
      expect(controller.signal.aborted).toBe(false)
      expect(await rt.getActiveGoalForSession("ses_a")).toMatchObject({
        status: "active",
        generationId: resumed?.generationId,
      })
      const events = await listGoalEvents(original.id)
      expect(events.filter((event) => event.kind === "user_paused")).toHaveLength(1)
      expect((await rt.pauseGoal(original.id, resumed!.generationId))?.status).toBe("paused")
      expect(controller.signal.aborted).toBe(true)
    } finally {
      unregister()
    }
  })

  it("pauseGoal is a no-op when status is not active", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x", startPaused: true })
    const out = await rt.pauseGoal(g.id)
    expect(out?.status).toBe("paused")
    // event count unchanged (still just goal_created)
    const events = await listGoalEvents(g.id)
    expect(events.filter((e) => e.kind === "user_paused")).toHaveLength(0)
  })

  it("leaves a paused goal untouched while a self-paced loop drives the session", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x", startPaused: true })
    await getDb().loops.put({
      id: "loop",
      sessionId: "ses_a",
      mode: "self_paced",
      status: "active",
    } as never)
    await expect(rt.resumeGoal(goal.id)).rejects.toMatchObject({ name: "GoalLoopConflict" })
    expect(await getDb().chatGoals.get(goal.id)).toMatchObject({
      status: "paused",
      generationId: goal.generationId,
    })
  })

  it("resumeGoal: paused → active", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x", startPaused: true })
    const resumed = await rt.resumeGoal(g.id)
    expect(resumed?.status).toBe("active")
    expect(resumed?.generationId).not.toBe(g.generationId)
    const events = await listGoalEvents(g.id)
    expect(events.some((e) => e.kind === "user_resumed")).toBe(true)
  })

  it("resumeGoal is a no-op when status is not paused", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const out = await rt.resumeGoal(g.id)
    expect(out?.status).toBe("active")
  })

  it("stopGoal: any non-terminal → stopped, fires abort", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const ac = new AbortController()
    rt.registerAbortController(g.id, ac)
    const stopped = await rt.stopGoal(g.id)
    expect(stopped?.status).toBe("stopped")
    expect(stopped?.endedAt).toBeGreaterThan(0)
    expect(ac.signal.aborted).toBe(true)
    // Completion linkage (ADR-0019 Phase 2) fires on the terminal transition.
    expect(onGoalTerminalMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: g.id, status: "stopped" })
    )
  })

  it.each(["stop", "preempt", "timeout"])(
    "publishes only the winning concurrent stop versus %s",
    async (action) => {
      const rt = getGoalRuntime()
      const g = await rt.createGoal({ sessionId: "test", rawObjective: "first" })
      const [stopped] = await Promise.all([
        rt.stopGoal(g.id),
        action === "timeout"
          ? rt.expireGoal(g.id, g.generationId, Number.MAX_SAFE_INTEGER)
          : action === "preempt"
            ? rt.preemptGoal(g.id)
            : rt.stopGoal(g.id),
      ])
      expect(onGoalTerminalMock).toHaveBeenCalledTimes(1)
      expect(onGoalTerminalMock).toHaveBeenCalledWith(stopped)
      expect(
        (await listGoalEvents(g.id)).filter(
          (e) => e.kind === "user_stopped" || e.kind === "exit_triggered"
        )
      ).toHaveLength(1)
    }
  )

  it("stopGoal is a no-op for terminal goals", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    await rt.stopGoal(g.id)
    const second = await rt.stopGoal(g.id)
    expect(second?.status).toBe("stopped")
  })

  it("preemptGoal: active → preempted with exit_triggered event", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const out = await rt.preemptGoal(g.id)
    expect(out?.status).toBe("preempted")
    const events = await listGoalEvents(g.id)
    const exitEvent = events.find((e) => e.kind === "exit_triggered")
    expect(exitEvent).toBeDefined()
    if (exitEvent?.payload.kind === "exit_triggered") {
      expect(exitEvent.payload.exit).toBe("preempted")
    }
    expect(onGoalTerminalMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: g.id, status: "preempted" })
    )
  })

  it("returns null for missing goal ids on every transition", async () => {
    const rt = getGoalRuntime()
    expect(await rt.pauseGoal("missing")).toBeNull()
    expect(await rt.resumeGoal("missing")).toBeNull()
    expect(await rt.stopGoal("missing")).toBeNull()
    expect(await rt.preemptGoal("missing")).toBeNull()
  })
})

describe("GoalRuntime.updateObjective", () => {
  it("rotates generationId + logs objective_updated + returns update prompt", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "old" })
    const out = await rt.updateObjective(g.id, "new objective text")
    expect(out).not.toBeNull()
    if (!out) return
    expect(out.goal.generationId).not.toBe(g.generationId)
    expect(out.goal.safeObjective).toBe("new objective text")
    expect(out.updatePrompt).toMatch(/<untrusted_objective>/)
    expect(out.updatePrompt).toContain("new objective text")
    const events = await listGoalEvents(g.id)
    expect(events.some((e) => e.kind === "objective_updated")).toBe(true)
  })

  it("drops the acceptance of a result that answered the old objective", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses", rawObjective: "write a list" })
    await updateGoal(goal.id, { status: "paused", awaitingAcceptance: true })
    const out = await rt.updateObjective(goal.id, "check the stock")
    expect(out?.goal).toMatchObject({ status: "paused", awaitingAcceptance: false })
  })

  it("resets judgeFailureCount when updating objective", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "old" })
    // manually bump failure count via the runtime's internal CRUD
    const { updateGoal } = await import("@/lib/db/goals")
    await updateGoal(g.id, { judgeFailureCount: 2 })
    const out = await rt.updateObjective(g.id, "new objective text")
    expect(out?.goal.judgeFailureCount).toBe(0)
  })

  it("returns null when the new objective is identical (no-op)", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "same" })
    const out = await rt.updateObjective(g.id, "same")
    expect(out).toBeNull()
  })

  it("returns null for missing or terminal goals", async () => {
    const rt = getGoalRuntime()
    expect(await rt.updateObjective("missing", "x")).toBeNull()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    await rt.stopGoal(g.id)
    expect(await rt.updateObjective(g.id, "new")).toBeNull()
  })
})

describe("GoalRuntime.updateConfig", () => {
  it("patches config without rotating generationId", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const patched = await rt.updateConfig(g.id, { maxTurns: 50 })
    expect(patched?.config.maxTurns).toBe(50)
    expect(patched?.generationId).toBe(g.generationId)
    const events = await listGoalEvents(g.id)
    expect(events.some((e) => e.kind === "config_updated")).toBe(true)
  })

  it("returns null for missing goals; no-op for terminal ones", async () => {
    const rt = getGoalRuntime()
    expect(await rt.updateConfig("missing", { maxTurns: 5 })).toBeNull()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    await rt.stopGoal(g.id)
    const out = await rt.updateConfig(g.id, { maxTurns: 5 })
    expect(out?.status).toBe("stopped")
    expect(out?.config.maxTurns).not.toBe(5)
  })
})

describe("GoalRuntime — abort controller registry", () => {
  it("unregister callback removes the registration", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const ac = new AbortController()
    const unreg = rt.registerAbortController(g.id, ac)
    unreg()
    // Pause should NOT abort an already-unregistered controller
    await rt.pauseGoal(g.id)
    expect(ac.signal.aborted).toBe(false)
  })

  it("re-registering the same goal replaces the prior controller", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const ac1 = new AbortController()
    rt.registerAbortController(g.id, ac1)
    const ac2 = new AbortController()
    rt.registerAbortController(g.id, ac2)
    await rt.stopGoal(g.id)
    expect(ac2.signal.aborted).toBe(true)
    // ac1 was overwritten — it never gets aborted by this stop
    expect(ac1.signal.aborted).toBe(false)
  })
})

describe("GoalRuntime — wall-clock deadline (F21)", () => {
  const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

  async function readGoalRow(id: string) {
    const { getGoal } = await import("@/lib/db/goals")
    return getGoal(id)
  }

  it("covers a pending judge when the reply consumed the instruction before the start acknowledgement", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({
      sessionId: "s",
      rawObjective: "review",
      config: { timeoutMs: 1 },
      origin: "interactive",
    })
    expect(goal.awaitingInstruction).toBe(true)
    await updateGoal(goal.id, { turnsUsed: 1, awaitingInstruction: false })
    const judge = new AbortController()
    const unregister = rt.registerAbortController(goal.id, judge)
    const release = rt.guardTurnDeadline(goal, () => undefined)
    try {
      await settle(150)
      expect(judge.signal.aborted).toBe(true)
      expect((await getDb().chatGoals.get(goal.id))?.status).toBe("timed_out")
    } finally {
      unregister()
      release()
    }
  })

  it("ends an active goal as timed_out at its deadline and stops the running turn", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      config: { timeoutMs: 40 },
    })
    const ac = new AbortController()
    rt.registerAbortController(g.id, ac)
    const stopTurn = jest.fn()
    rt.guardTurnDeadline(g, stopTurn)
    // The turn is still running: nothing settles it, the deadline alone ends it.
    await settle(150)
    const row = await readGoalRow(g.id)
    expect(row?.status).toBe("timed_out")
    expect(row?.generationId).not.toBe(g.generationId)
    expect(row?.endedAt).toBeGreaterThan(0)
    expect(stopTurn).toHaveBeenCalledTimes(1)
    expect(ac.signal.aborted).toBe(true)
    const exit = (await listGoalEvents(g.id)).find((e) => e.kind === "exit_triggered")
    expect(exit?.payload).toMatchObject({ exit: "timed_out" })
    expect(onGoalTerminalMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: g.id, status: "timed_out" })
    )
  })

  it("leaves a goal paused before its deadline alone", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      config: { timeoutMs: 40 },
    })
    const stopTurn = jest.fn()
    rt.guardTurnDeadline(g, stopTurn)
    await rt.pauseGoal(g.id)
    await settle(150)
    expect((await readGoalRow(g.id))?.status).toBe("paused")
    expect(stopTurn).not.toHaveBeenCalled()
  })

  it("re-arms when the timeout was raised before the deadline", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      config: { timeoutMs: 40 },
    })
    const stopTurn = jest.fn()
    const release = rt.guardTurnDeadline(g, stopTurn)
    await rt.updateConfig(g.id, { timeoutMs: 60_000 })
    await settle(150)
    expect((await readGoalRow(g.id))?.status).toBe("active")
    expect(stopTurn).not.toHaveBeenCalled()
    release()
  })

  it("does nothing once released, and arming again replaces the earlier guard", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({
      sessionId: "ses_a",
      rawObjective: "x",
      config: { timeoutMs: 40 },
    })
    const first = jest.fn()
    rt.guardTurnDeadline(g, first)
    const second = jest.fn()
    const release = rt.guardTurnDeadline(g, second)
    release()
    await settle(150)
    expect((await readGoalRow(g.id))?.status).toBe("active")
    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
  })

  it("expireGoal only ends an active goal of the same generation past its deadline", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const pastDeadline = g.createdAt + g.config.timeoutMs + 1
    expect(await rt.expireGoal(g.id, g.generationId, g.createdAt + 1)).toBe(false)
    expect(await rt.expireGoal(g.id, "another-generation", pastDeadline)).toBe(false)
    expect((await readGoalRow(g.id))?.status).toBe("active")
    expect(await rt.expireGoal(g.id, g.generationId, pastDeadline)).toBe(true)
    expect((await readGoalRow(g.id))?.status).toBe("timed_out")
    // Already ended: a second expiry is a no-op.
    expect(await rt.expireGoal(g.id, g.generationId, pastDeadline)).toBe(false)
    expect(await rt.expireGoal("missing", "gen", pastDeadline)).toBe(false)
  })
})

describe("GoalRuntime.requestManualContinue", () => {
  it("reports false when no turn is held for the goal", () => {
    expect(getGoalRuntime().requestManualContinue("g_none")).toBe(false)
  })

  it("releases every held listener and reports true", () => {
    const rt = getGoalRuntime()
    const first = jest.fn()
    const second = jest.fn(() => {
      throw new Error("listener failure must not block the others")
    })
    const third = jest.fn()
    rt.onManualContinue("g1", first)
    rt.onManualContinue("g1", second)
    rt.onManualContinue("g1", third)
    expect(rt.requestManualContinue("g1")).toBe(true)
    expect(first).toHaveBeenCalledTimes(1)
    expect(third).toHaveBeenCalledTimes(1)
  })

  it("reports false again once the listener unsubscribed", () => {
    const rt = getGoalRuntime()
    const unsubscribe = rt.onManualContinue("g1", jest.fn())
    unsubscribe()
    expect(rt.requestManualContinue("g1")).toBe(false)
  })
})

describe("GoalRuntime — pass-through readers + delete", () => {
  it("getActiveGoalForSession / listGoalsBySession honour session boundaries", async () => {
    const rt = getGoalRuntime()
    await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    await rt.createGoal({ sessionId: "ses_b", rawObjective: "y" })
    expect(await rt.getActiveGoalForSession("ses_a")).toBeDefined()
    const list = await rt.listGoalsBySession("ses_a")
    expect(list.every((g) => g.sessionId === "ses_a")).toBe(true)
  })

  it("deleteGoal fires the abort controller", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const ac = new AbortController()
    rt.registerAbortController(g.id, ac)
    await rt.deleteGoal(g.id)
    expect(ac.signal.aborted).toBe(true)
    const { getGoal } = await import("@/lib/db/goals")
    expect(await getGoal(g.id)).toBeUndefined()
  })
})

describe("GoalRuntime — subgoals", () => {
  function client(complete: jest.Mock) {
    return { complete }
  }

  it("generateSubgoals decomposes, persists, and logs an event", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "ship it" })
    const complete = jest.fn().mockResolvedValue('{"steps": ["Plan", "Build", "Verify"]}')
    const updated = await rt.generateSubgoals(goal.id, client(complete))
    expect(updated?.subgoals?.map((s) => s.text)).toEqual(["Plan", "Build", "Verify"])
    expect(updated?.subgoalsGeneratedAt).toBeGreaterThan(0)
    const events = await listGoalEvents(goal.id)
    const ev = events.find((e) => e.kind === "subgoals_generated")
    expect(ev?.payload).toMatchObject({ kind: "subgoals_generated", count: 3 })
  })

  it("generateSubgoals fails OPEN — keeps the prior checklist on empty output", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "ship it" })
    await rt.generateSubgoals(goal.id, client(jest.fn().mockResolvedValue('{"steps": ["A"]}')))
    const after = await rt.generateSubgoals(goal.id, client(jest.fn().mockResolvedValue("garbage")))
    expect(after?.subgoals?.map((s) => s.text)).toEqual(["A"])
  })

  it("returns null when the goal is missing", async () => {
    const rt = getGoalRuntime()
    expect(await rt.generateSubgoals("nope", client(jest.fn()))).toBeNull()
  })

  it("toggleSubgoal flips a single step's done flag", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "ship it" })
    const withSubs = await rt.generateSubgoals(
      goal.id,
      client(jest.fn().mockResolvedValue('{"steps": ["A", "B"]}'))
    )
    const targetId = withSubs!.subgoals![0].id
    const toggled = await rt.toggleSubgoal(goal.id, targetId)
    expect(toggled?.subgoals?.find((s) => s.id === targetId)?.done).toBe(true)
    const back = await rt.toggleSubgoal(goal.id, targetId)
    expect(back?.subgoals?.find((s) => s.id === targetId)?.done).toBe(false)
  })

  it("setSubgoalDone sets the flag idempotently and ignores unknown ids", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "ship it" })
    const withSubs = await rt.generateSubgoals(
      goal.id,
      client(jest.fn().mockResolvedValue('{"steps": ["A", "B"]}'))
    )
    const targetId = withSubs!.subgoals![1].id
    const done = await rt.setSubgoalDone(goal.id, targetId, true)
    expect(done?.subgoals?.find((s) => s.id === targetId)?.done).toBe(true)
    // A replay of the same verdict leaves it done instead of flipping it back.
    const again = await rt.setSubgoalDone(goal.id, targetId, true)
    expect(again?.subgoals?.find((s) => s.id === targetId)?.done).toBe(true)
    const undone = await rt.setSubgoalDone(goal.id, targetId, false)
    expect(undone?.subgoals?.find((s) => s.id === targetId)?.done).toBe(false)
    const unknown = await rt.setSubgoalDone(goal.id, "missing-step", true)
    expect(unknown?.subgoals?.every((s) => !s.done)).toBe(true)
    expect(await rt.setSubgoalDone("missing-goal", targetId, true)).toBeNull()
  })

  it("clearSubgoals empties the checklist", async () => {
    const rt = getGoalRuntime()
    const goal = await rt.createGoal({ sessionId: "ses_a", rawObjective: "ship it" })
    await rt.generateSubgoals(goal.id, client(jest.fn().mockResolvedValue('{"steps": ["A"]}')))
    const cleared = await rt.clearSubgoals(goal.id)
    expect(cleared?.subgoals).toEqual([])
  })
})

describe("GoalRuntime — singleton lifecycle", () => {
  it("getGoalRuntime() returns the same instance", () => {
    const a = getGoalRuntime()
    const b = getGoalRuntime()
    expect(a).toBe(b)
  })

  it("__resetGoalRuntimeForTesting forces a fresh instance", () => {
    const a = getGoalRuntime()
    __resetGoalRuntimeForTesting()
    const b = getGoalRuntime()
    expect(a).not.toBe(b)
  })
})

describe("resolveGoalConfig — promise gate + adaptive pacing", () => {
  it("merges maxPromiseDenials and adaptivePacing from settings", () => {
    const settings = {
      goals: { maxPromiseDenials: 5, adaptivePacing: true },
    } as unknown as AppSettings
    const out = resolveGoalConfig(settings)
    expect(out.maxPromiseDenials).toBe(5)
    expect(out.adaptivePacing).toBe(true)
  })

  it("takes completionPromise from overrides only (never a global default)", () => {
    const settings = {
      goals: { completionPromise: "GLOBAL TOKEN" },
    } as unknown as AppSettings
    expect(resolveGoalConfig(settings).completionPromise).toBeUndefined()
    expect(resolveGoalConfig(settings, { completionPromise: "PER GOAL" }).completionPromise).toBe(
      "PER GOAL"
    )
  })

  it("per-goal overrides win for the new fields", () => {
    const settings = {
      goals: { maxPromiseDenials: 5, adaptivePacing: true },
    } as unknown as AppSettings
    const out = resolveGoalConfig(settings, { maxPromiseDenials: 2, adaptivePacing: false })
    expect(out.maxPromiseDenials).toBe(2)
    expect(out.adaptivePacing).toBe(false)
  })
})

describe("GoalRuntime.updateObjective — promise gate reset", () => {
  it("clears awaitingPromise and promiseDenialCount on objective change", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "old objective" })
    const { updateGoal: patchGoal, getGoal: readGoal } = await import("@/lib/db/goals")
    await patchGoal(g.id, { awaitingPromise: true, promiseDenialCount: 2 })
    const out = await rt.updateObjective(g.id, "completely new objective")
    expect(out).not.toBeNull()
    const updated = await readGoal(g.id)
    expect(updated?.awaitingPromise).toBe(false)
    expect(updated?.promiseDenialCount).toBe(0)
  })
})

describe("GoalRuntime.recordPacingDecision", () => {
  it("stamps nextContinuationAt + source and logs pacing_decided on defer", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    const untilMs = Date.now() + 120_000
    await rt.recordPacingDecision(
      g.id,
      { kind: "defer", untilMs, reason: "model_suggested" },
      300_000
    )
    const { getGoal: readGoal } = await import("@/lib/db/goals")
    const updated = await readGoal(g.id)
    expect(updated?.nextContinuationAt).toBe(untilMs)
    expect(updated?.nextContinuationSource).toBe("model_suggested")
    const events = await listGoalEvents(g.id)
    const pacing = events.find((e) => e.kind === "pacing_decided")
    expect(pacing).toBeDefined()
    if (pacing?.payload.kind !== "pacing_decided") throw new Error("payload mismatch")
    expect(pacing.payload.source).toBe("model_suggested")
    expect(pacing.payload.untilMs).toBe(untilMs)
    expect(pacing.payload.suggestedMs).toBe(300_000)
  })

  it("clears the stamp on send without logging an event", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    await rt.recordPacingDecision(
      g.id,
      { kind: "defer", untilMs: Date.now() + 1_000, reason: "interval" },
      undefined
    )
    await rt.recordPacingDecision(g.id, { kind: "send" })
    const { getGoal: readGoal } = await import("@/lib/db/goals")
    const updated = await readGoal(g.id)
    expect(updated?.nextContinuationAt).toBeUndefined()
    expect(updated?.nextContinuationSource).toBeUndefined()
    const events = await listGoalEvents(g.id)
    expect(events.filter((e) => e.kind === "pacing_decided")).toHaveLength(1)
  })

  it("is a no-op for hold and never throws on a missing goal", async () => {
    const rt = getGoalRuntime()
    const g = await rt.createGoal({ sessionId: "ses_a", rawObjective: "x" })
    await rt.recordPacingDecision(g.id, { kind: "hold", reason: "manual" })
    const { getGoal: readGoal } = await import("@/lib/db/goals")
    expect((await readGoal(g.id))?.nextContinuationAt).toBeUndefined()
    await expect(rt.recordPacingDecision("missing-goal", { kind: "send" })).resolves.toBeUndefined()
  })
})

it("persists lifecycle transitions in an encrypted account database", async () => {
  const { activateAccountDatabase } = await import("@/lib/db/schema")
  const { provisionBrowserVault, deleteBrowserVault, __resetBrowserVaultForTesting } =
    await import("@/lib/runtime/browser-vault")
  const account = "acct_goal_cipher_regression"
  try {
    await provisionBrowserVault(account, "synthetic goal test passphrase")
    activateAccountDatabase(account)
    await whenSeeded()
    const runtime = getGoalRuntime()
    const goal = await runtime.createGoal({
      sessionId: "ses_cipher",
      rawObjective: "Check encrypted persistence",
    })
    expect((await runtime.pauseGoal(goal.id))?.status).toBe("paused")
    expect((await runtime.resumeGoal(goal.id))?.status).toBe("active")
    expect((await runtime.stopGoal(goal.id))?.status).toBe("stopped")
  } finally {
    await getDb().delete()
    await deleteBrowserVault(account)
    __resetBrowserVaultForTesting()
    __resetDbForTesting()
  }
})
