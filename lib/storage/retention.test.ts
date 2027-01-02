const mockRetryDesktopDeletion = jest.fn(async () => 0)
jest.mock("@/lib/automation/managed-desktop-result-deletion", () => ({
  retryManagedDesktopResultDeletions: () => mockRetryDesktopDeletion(),
}))
import {
  getStorageRetentionSnapshot,
  pruneRetainedTables,
  pruneRuntimeEventTables,
  pruneSettledHostStateActions,
  startStorageRetentionSweeper,
  RETENTION_TARGETS,
  RETENTION_SWEEP_INTERVAL_MS,
  type RetentionTarget,
} from "./retention"
import {
  CogniaDB,
  activateAccountDatabase,
  clearAccountDatabaseSelection,
  getDb,
  recreateActiveDatabaseForSchemaUpgrade,
} from "@/lib/db/schema"
import { AccountContentCipher, activateAccountContentCipher } from "@/lib/accounts/content-cipher"
import { createDbTestFixture } from "@/lib/db/test-fixture"
import { pruneMemoryGovernanceData } from "@/lib/db/memory-governance"
import { saveSettings, getSettings, DEFAULTS } from "@/lib/db/settings"
import { DEFAULT_OCR_SETTINGS } from "@cognia/plugin-contract/types/ocr/index"
import { DEFAULT_NOTIFICATION_PREFERENCES } from "@/types/notifications"
import { localDayString } from "@/lib/db/provider-cost-daily"
import en from "@/i18n/messages/en.json"
import zh from "@/i18n/messages/zh-CN.json"

// Wrap getSettings so one test can force the read to reject; every other call
// falls through to the real implementation (which reads the saved row).
jest.mock("@/lib/db/settings", () => {
  const actual = jest.requireActual("@/lib/db/settings")
  return { __esModule: true, ...actual, getSettings: jest.fn(actual.getSettings) }
})

jest.mock("@/lib/db/memory-governance", () => {
  const actual = jest.requireActual("@/lib/db/memory-governance")
  return {
    __esModule: true,
    ...actual,
    pruneMemoryGovernanceData: jest.fn(actual.pruneMemoryGovernanceData),
  }
})

jest.mock("@/lib/ai/media/video-jobs/app-data-sweep", () => ({
  sweepVideoAppData: jest.fn(async () => ({
    databaseDirectories: 0,
    orphanVideos: 0,
    staleStagingCopies: 0,
  })),
}))

// The sweep's own behavior is covered by `lib/db/session-aside-orphans.test.ts`;
// here it only matters that the daily sweep runs it and survives its failure.
const mockPurgeOrphanedSessionSideChats = jest.fn(async () => 0)
jest.mock("@/lib/db/session-aside-orphans", () => ({
  purgeOrphanedSessionSideChats: () => mockPurgeOrphanedSessionSideChats(),
}))

const MS_PER_DAY = 86_400_000

const dbFixture = createDbTestFixture()

beforeAll(dbFixture.initialize)
beforeEach(async () => {
  await dbFixture.restore()
  await getDb().agentTraces.clear()
  await getDb().ocrResults.clear()
})

const scope = () => ({ db: getDb(), assertActive: () => undefined })

/** One single-span trace: retention deletes whole traces (audit A15). */
function span(id: string, startTime: number, traceId = `trace-${id}`) {
  return {
    id,
    spanId: id,
    sessionId: "s1",
    traceId,
    providerName: "test",
    startTime,
    operationName: "noop",
    surface: "chat",
  } as unknown as import("@cognia/plugin-contract/types/agent-trace/span").AgentTraceSpan
}

afterAll(dbFixture.dispose)

it("has a name in both locales for every result the data settings page lists", () => {
  // The page builds these keys from the result, so the i18n gate cannot see them.
  // The last three are results the sweep adds beside the governed targets.
  const ids = [
    ...RETENTION_TARGETS.map((target) => target.id),
    "messageMediaOrphans",
    "sessionSideChats",
    "settings",
  ]
  for (const messages of [en, zh]) {
    const names: Record<string, string> = messages.settings.data.retentionHealth.targets
    expect(ids.filter((id) => !names[id])).toEqual([])
  }
})

describe("pruneRetainedTables", () => {
  it("short-circuits without touching targets for days <= 0", async () => {
    const prune = jest.fn(async () => 5)
    expect(await pruneRetainedTables(0, [{ id: "x", prune }])).toEqual([
      { id: "x", removed: 0, status: "off", reason: "configured-off" },
    ])
    expect(await pruneRetainedTables(-3, [{ id: "x", prune }])).toEqual([
      { id: "x", removed: 0, status: "off", reason: "configured-off" },
    ])
    expect(prune).not.toHaveBeenCalled()
  })

  it("short-circuits for non-finite days", async () => {
    const prune = jest.fn(async () => 1)
    expect(await pruneRetainedTables(Number.NaN, [{ id: "x", prune }])).toEqual([
      { id: "x", removed: 0, status: "off", reason: "configured-off" },
    ])
    expect(prune).not.toHaveBeenCalled()
  })

  it("still deletes independently expired rows when trace retention is keep-forever", async () => {
    const windowPrune = jest.fn(async () => 1)
    const expiryPrune = jest.fn(async () => 2)

    await expect(
      pruneRetainedTables(0, [
        { id: "window", policy: "configured-window", prune: windowPrune },
        { id: "expiry", policy: "row-expiry", prune: expiryPrune },
      ])
    ).resolves.toEqual([
      { id: "window", removed: 0, status: "off", reason: "configured-off" },
      { id: "expiry", removed: 2, status: "completed" },
    ])
    expect(windowPrune).not.toHaveBeenCalled()
    expect(expiryPrune).toHaveBeenCalledTimes(1)
  })

  it("passes a cutoff of now - days and aggregates removed counts", async () => {
    let seenCutoff = 0
    const targets: RetentionTarget[] = [
      {
        id: "a",
        prune: async (cutoff) => {
          seenCutoff = cutoff
          return 2
        },
      },
      { id: "b", prune: async () => 3 },
    ]
    const before = Date.now()
    const out = await pruneRetainedTables(7, targets)
    const after = Date.now()
    expect(out).toEqual([
      { id: "a", removed: 2, status: "completed" },
      { id: "b", removed: 3, status: "completed" },
    ])
    expect(seenCutoff).toBeGreaterThanOrEqual(before - 7 * MS_PER_DAY)
    expect(seenCutoff).toBeLessThanOrEqual(after - 7 * MS_PER_DAY)
  })

  it("isolates a failing target — logs and reports removed 0, others continue", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    const targets: RetentionTarget[] = [
      { id: "bad", prune: async () => Promise.reject(new Error("boom")) },
      { id: "good", prune: async () => 4 },
    ]
    const out = await pruneRetainedTables(1, targets)
    expect(out).toEqual([
      { id: "bad", removed: 0, status: "failed", reason: "prune-failed" },
      { id: "good", removed: 4, status: "completed" },
    ])
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("prunes real agentTraces spans older than the window via the default targets", async () => {
    const now = Date.now()
    await getDb().agentTraces.bulkPut([
      span("old", now - 40 * MS_PER_DAY),
      span("fresh", now - 1 * MS_PER_DAY),
    ])
    const out = await pruneRetainedTables(30)
    expect(out).toEqual(
      expect.arrayContaining([
        { id: "actionReviewReceipts", removed: 0, status: "completed-no-work" },
        { id: "agentTraces", removed: 1, status: "completed" },
        { id: "evalArtifacts", removed: 0, status: "completed-no-work" },
        { id: "evalOnline", removed: 0, status: "completed-no-work" },
        { id: "hostStateActions", removed: 0, status: "completed-no-work" },
        { id: "runtimeEvents", removed: 0, status: "completed-no-work" },
        { id: "workSubmissions", removed: 0, status: "completed-no-work" },
        { id: "managedDesktopDeletion", removed: 0, status: "completed-no-work" },
        expect.objectContaining({
          id: "mediaGenerationJobs",
          removed: 0,
          status: "completed-no-work",
        }),
        { id: "memoryGovernance", removed: 0, status: "completed-no-work" },
        { id: "notificationDelivery", removed: 0, status: "completed-no-work" },
        { id: "ocrResults", removed: 0, status: "completed-no-work" },
        { id: "usageHistory", removed: 0, status: "completed-no-work" },
        { id: "retrievalControl", removed: 0, status: "completed-no-work" },
        { id: "workflowAppData", removed: 0, status: "completed-no-work" },
        { id: "siteArtifacts", removed: 0, status: "completed-no-work" },
        { id: "syncTombstones", removed: 0, status: "completed-no-work" },
      ])
    )
    expect(out).toHaveLength(RETENTION_TARGETS.length)
    expect((await getDb().agentTraces.toArray()).map((r) => r.id)).toEqual(["fresh"])
  })

  it("prunes expired runtime events while sparing active, pending, and fresh rows", async () => {
    const db = getDb()
    const now = 200 * MS_PER_DAY
    await db.executionRunEvents.bulkPut([
      { id: "er-old", runId: "r1", seq: 1, type: "step", ts: now - 70 * MS_PER_DAY } as never,
      { id: "er-new", runId: "r1", seq: 2, type: "step", ts: now - 10 * MS_PER_DAY } as never,
    ])
    await db.workflowRuns.bulkPut([
      {
        id: "wf-old",
        workflowId: "w1",
        status: "completed",
        completedAt: now - 70 * MS_PER_DAY,
      } as never,
      {
        id: "wf-new",
        workflowId: "w1",
        status: "completed",
        completedAt: now - 10 * MS_PER_DAY,
      } as never,
    ])
    await db.workflowRunEvents.bulkPut([
      { id: "wre-old", runId: "wf-old", ts: now - 70 * MS_PER_DAY } as never,
      { id: "wre-new", runId: "wf-new", ts: now - 10 * MS_PER_DAY } as never,
    ])
    await db.agentTeamTrajectory.bulkPut([
      { id: "tr-old", runId: "r1", sequence: 1, createdAt: now - 70 * MS_PER_DAY } as never,
      { id: "tr-new", runId: "r1", sequence: 2, createdAt: now - 10 * MS_PER_DAY } as never,
    ])
    await db.runModelCalls.bulkPut([
      { id: "mc-old", runId: "r1", at: now - 70 * MS_PER_DAY } as never,
      { id: "mc-new", runId: "r1", at: now - 10 * MS_PER_DAY } as never,
    ])
    await db.a2uiEventHistory.bulkPut([
      { id: "a2-old", surfaceId: "s1", timestamp: now - 40 * MS_PER_DAY } as never,
      { id: "a2-new", surfaceId: "s1", timestamp: now - 5 * MS_PER_DAY } as never,
    ])
    const integrationEvent = (id: string, day: number, projectionState: string, dueIn?: number) =>
      ({
        id,
        accountId: "a",
        receivedAt: new Date(now - day * MS_PER_DAY).toISOString(),
        projectionState,
        ...(dueIn !== undefined ? { projectionDueAt: now + dueIn * MS_PER_DAY } : {}),
      }) as never
    await db.integrationEvents.bulkPut([
      integrationEvent("ie-old", 40, "complete"),
      integrationEvent("ie-pending", 40, "pending", 0),
      integrationEvent("ie-retryable", 40, "deadletter", 5),
      integrationEvent("ie-new", 5, "complete"),
    ])
    await db.scheduledTaskRuns.bulkPut([
      {
        id: "str-old",
        taskId: "t1",
        status: "completed",
        startedAt: new Date(now - 70 * MS_PER_DAY).toISOString(),
      } as never,
      {
        id: "str-run",
        taskId: "t1",
        status: "running",
        startedAt: new Date(now - 70 * MS_PER_DAY).toISOString(),
      } as never,
      {
        id: "str-new",
        taskId: "t1",
        status: "completed",
        startedAt: new Date(now - 5 * MS_PER_DAY).toISOString(),
      } as never,
    ])

    const removed = await pruneRuntimeEventTables(now)
    expect(removed).toBe(7)
    expect((await db.runModelCalls.toArray()).map((r) => r.id)).toEqual(["mc-new"])
    expect((await db.executionRunEvents.toArray()).map((r) => r.id)).toEqual(["er-new"])
    expect((await db.workflowRunEvents.toArray()).map((r) => r.id)).toEqual(["wre-new"])
    expect((await db.agentTeamTrajectory.toArray()).map((r) => r.id)).toEqual(["tr-new"])
    expect((await db.a2uiEventHistory.toArray()).map((r) => r.id)).toEqual(["a2-new"])
    expect((await db.integrationEvents.toArray()).map((r) => r.id).sort()).toEqual([
      "ie-new",
      "ie-pending",
      "ie-retryable",
    ])
    expect((await db.scheduledTaskRuns.toArray()).map((r) => r.id).sort()).toEqual([
      "str-new",
      "str-run",
    ])
  })

  it("prunes only settled hostStateActions past 30 days and keeps pending work", async () => {
    const db = getDb()
    const now = 200 * MS_PER_DAY
    await db.hostStateActions.bulkPut([
      {
        hostGeneration: 1,
        actionId: "settled-old",
        dispatchState: "completed",
        broadcastState: "completed",
        summaryState: "completed",
        updatedAt: now - 40 * MS_PER_DAY,
      } as never,
      {
        hostGeneration: 1,
        actionId: "pending-old",
        dispatchState: "pending",
        broadcastState: "completed",
        summaryState: "completed",
        updatedAt: now - 40 * MS_PER_DAY,
      } as never,
      {
        hostGeneration: 1,
        actionId: "settled-fresh",
        dispatchState: "completed",
        broadcastState: "completed",
        summaryState: "completed",
        updatedAt: now - 5 * MS_PER_DAY,
      } as never,
      // The ledger's own settledness rule (`lib/db/host-state-actions.ts`):
      // a failed dispatch is retried and an aside retirement is still owed.
      {
        hostGeneration: 1,
        actionId: "failed-old",
        dispatchState: "failed",
        broadcastState: "completed",
        summaryState: "completed",
        updatedAt: now - 40 * MS_PER_DAY,
      } as never,
      {
        hostGeneration: 1,
        actionId: "retiring-old",
        dispatchState: "completed",
        broadcastState: "completed",
        summaryState: "completed",
        asideContextRetirement: { clearedAt: 1, asideIds: ["aside-1"] },
        updatedAt: now - 40 * MS_PER_DAY,
      } as never,
    ])

    expect(await pruneSettledHostStateActions(now)).toBe(1)
    expect((await db.hostStateActions.toArray()).map((r) => r.actionId).sort()).toEqual([
      "failed-old",
      "pending-old",
      "retiring-old",
      "settled-fresh",
    ])
  })

  // Audit A15: retention deletes whole traces. A turn root past the cutoff
  // whose mirror started inside the window stays with it, so a turn never
  // loses its root while its cost survives.
  it("never cuts a trace apart at the cutoff", async () => {
    const now = Date.now()
    await getDb().agentTraces.bulkPut([
      span("root", now - 31 * MS_PER_DAY, "turn"),
      span("mirror", now - 29 * MS_PER_DAY, "turn"),
      span("gone", now - 40 * MS_PER_DAY),
    ])
    const out = await pruneRetainedTables(30)
    expect(out.find((row) => row.id === "agentTraces")).toEqual({
      id: "agentTraces",
      removed: 1,
      status: "completed",
    })
    expect((await getDb().agentTraces.toArray()).map((r) => r.id).sort()).toEqual([
      "mirror",
      "root",
    ])
  })

  it("sweeps the video files no job row accounts for after pruning the rows", async () => {
    const { sweepVideoAppData } = jest.requireMock("@/lib/ai/media/video-jobs/app-data-sweep")
    const target = RETENTION_TARGETS.find((t) => t.id === "mediaGenerationJobs")!
    ;(sweepVideoAppData as jest.Mock).mockClear()
    await expect(target.prune(Date.now(), scope())).resolves.toMatchObject({ removed: 0 })
    expect(sweepVideoAppData).toHaveBeenCalledTimes(1)

    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    ;(sweepVideoAppData as jest.Mock).mockRejectedValueOnce(new Error("fs refused"))
    await expect(target.prune(Date.now(), scope())).resolves.toMatchObject({
      removed: 0,
      status: "partial",
      stages: expect.arrayContaining([expect.objectContaining({ id: "files", status: "failed" })]),
    })
    expect(warn).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it("exposes agentTraces as a default target", () => {
    expect(RETENTION_TARGETS.map((t) => t.id)).toContain("agentTraces")
    expect(RETENTION_TARGETS.map((t) => t.id)).toContain("evalArtifacts")
    expect(RETENTION_TARGETS.map((t) => t.id)).toContain("ocrResults")
    // Declaring `executorId: "evalOnline"` in the governance catalog is a
    // promise; `governedRetentionTargets()` throws if nothing implements it, so
    // this pins that the online tables are actually swept rather than merely
    // documented as swept.
    expect(RETENTION_TARGETS.map((t) => t.id)).toContain("evalOnline")
    // ADR-0115's two prune functions were written, tested, and then called from
    // nowhere, so the memory and retrieval control-plane tables grew without
    // bound. These two entries are what actually sweeps them.
    expect(RETENTION_TARGETS.map((t) => t.id)).toContain("memoryGovernance")
    expect(RETENTION_TARGETS.map((t) => t.id)).toContain("retrievalControl")
    // `pruneActionReviewReceipts` had no caller either (ADR-0239 WP1).
    expect(RETENTION_TARGETS.map((t) => t.id)).toContain("actionReviewReceipts")
  })

  it("preserves deletions already completed when a later file sweep stage fails", async () => {
    const { sweepVideoAppData } = jest.requireMock("@/lib/ai/media/video-jobs/app-data-sweep")
    sweepVideoAppData.mockImplementationOnce(
      async (_deps: unknown, report: { removed: number }) => {
        report.removed = 3
        throw new Error("private filesystem path must not escape")
      }
    )
    const target = RETENTION_TARGETS.find((row) => row.id === "mediaGenerationJobs")!
    const [result] = await pruneRetainedTables(30, [target])
    expect(result).toMatchObject({
      removed: 3,
      status: "partial",
      stages: expect.arrayContaining([
        expect.objectContaining({ id: "files", removed: 3, status: "partial" }),
      ]),
    })
    expect(JSON.stringify(result)).not.toContain("private")
  })

  it("sweeps the memory and retrieval control planes on a real database", async () => {
    const stale = Date.now() - 200 * MS_PER_DAY
    await getDb().memoryAuditEvents.add({
      id: "a-old",
      action: "created",
      reason: "user",
      createdAt: stale,
    })
    await getDb().memoryEvidence.add({
      id: "e-orphan",
      kind: "message",
      sourceId: "s1:turn:2:user",
      contaminationState: "clean",
      reviewed: false,
      createdAt: stale,
    })

    const out = await pruneRetainedTables(30)
    expect(out).toContainEqual({ id: "memoryGovernance", removed: 2, status: "completed" })
    expect(await getDb().memoryAuditEvents.count()).toBe(0)
    // The turn path used to leak two of these per turn, and nothing could reach
    // them because `deleteMemoryEvidence` keys on `memoryId`.
    expect(await getDb().memoryEvidence.count()).toBe(0)
  })

  it("prunes stale OCR cache rows through the shared configured window", async () => {
    const now = Date.now()
    await getDb().ocrResults.bulkPut([
      {
        id: "old",
        fileSha: "old",
        providerId: "mistral-ocr",
        langs: "en",
        result: "{}",
        createdAt: now - 40 * MS_PER_DAY,
        bytesIn: 100,
      },
      {
        id: "fresh",
        fileSha: "fresh",
        providerId: "mistral-ocr",
        langs: "en",
        result: "{}",
        createdAt: now - MS_PER_DAY,
        bytesIn: 100,
      },
    ])

    const out = await pruneRetainedTables(30)

    expect(out).toContainEqual({ id: "ocrResults", removed: 1, status: "completed" })
    expect((await getDb().ocrResults.toArray()).map((row) => row.id)).toEqual(["fresh"])
  })
})

async function seedSettledIntent(updatedAt: number, id = "i1") {
  await getDb().notificationDeliveryIntents.put({
    id,
    scopeKey: "scope",
    scope: { namespaceId: "n", accountId: "a", authorityHostId: "h" },
    operationKey: "op-1",
    targetId: "t",
    targetAddress: { kind: "feishu-webhook", endpointSecretRef: "ref", region: "feishu" },
    targetVersion: 1,
    purpose: "result-summary",
    category: "run.result",
    status: "accepted",
    payload: {
      title: "Deploy finished",
      body: "body",
      level: "info",
      disclosureLevel: "internal",
      clippedFactCount: 0,
      contentHash: "h",
    },
    attemptCount: 1,
    maxAttempts: 3,
    createdAt: updatedAt,
    updatedAt,
  })
}

describe("one pass belongs to one account", () => {
  const TEN_DAYS_AGO = Date.now() - 10 * MS_PER_DAY
  const actualGetSettings =
    jest.requireActual<typeof import("@/lib/db/settings")>("@/lib/db/settings").getSettings
  const event = (id: string) => ({
    id,
    eventName: "app.screen.viewed" as const,
    at: TEN_DAYS_AGO,
    attributes: { route: "/settings" },
  })

  async function openAccount(accountId: string) {
    activateAccountDatabase(accountId)
    activateAccountContentCipher(
      await AccountContentCipher.fromRawKey(accountId, getDb().name, new Uint8Array(32).fill(7))
    )
  }
  /** Switch accounts the moment the next settings read is done. */
  function switchAfterSettingsRead(accountId: string) {
    jest.mocked(getSettings).mockImplementationOnce(async (scope) => {
      const settings = await actualGetSettings(scope)
      await openAccount(accountId)
      return settings
    })
  }

  beforeEach(async () => {
    await openAccount("retention-b")
    await getDb().behaviorEvents.put(event("b"))
    await seedSettledIntent(TEN_DAYS_AGO, "b")
    await openAccount("retention-a")
    await saveSettings({
      storageRetention: { traceRetentionDays: 7 },
      behaviorTelemetry: { ...DEFAULTS.behaviorTelemetry!, retentionDays: 1 },
      notificationPreferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        retentionMaxAgeMs: MS_PER_DAY,
      },
    })
    await getDb().behaviorEvents.put(event("a"))
    await getDb().agentTraces.put(span("a", TEN_DAYS_AGO))
  })
  afterEach(async () => {
    jest.mocked(getSettings).mockReset().mockImplementation(actualGetSettings)
    for (const accountId of ["retention-a", "retention-b"]) {
      activateAccountDatabase(accountId)
      await getDb().delete()
    }
    clearAccountDatabaseSelection()
  })

  it.each(["behaviorEvents", "notificationDelivery"])(
    "never applies one account's %s window to the account opened meanwhile",
    async (id) => {
      const target = RETENTION_TARGETS.find((row) => row.id === id)!
      const next = jest.fn(async () => 0)
      switchAfterSettingsRead("retention-b")
      const results = await pruneRetainedTables(0, [target, { ...target, id: "next", prune: next }])
      expect(results).toEqual([{ id, removed: 0, status: "cancelled", reason: "database-changed" }])
      expect(next).not.toHaveBeenCalled()
      expect(await getDb().behaviorEvents.count()).toBe(1)
      const intent = await getDb().notificationDeliveryIntents.get("b")
      expect(intent?.compactedAt).toBeUndefined()
      await openAccount("retention-a")
      expect(await getDb().behaviorEvents.count()).toBe(1)
    }
  )

  it.each(["behaviorEvents", "notificationDelivery"])(
    "cancels %s before pruning if the connection changed while loading its policy",
    async (id) => {
      const db = getDb()
      const target = RETENTION_TARGETS.find((candidate) => candidate.id === id)!
      await seedSettledIntent(TEN_DAYS_AGO, "a")
      jest.mocked(getSettings).mockImplementationOnce(async (scope) => {
        const settings = await actualGetSettings(scope)
        db.close({ disableAutoOpen: false })
        await db.open()
        return settings
      })
      const results = await pruneRetainedTables(0, [target])
      expect(await db.behaviorEvents.count()).toBe(1)
      expect(await db.notificationDeliveryIntents.get("a")).toMatchObject({
        payload: { title: "Deploy finished" },
      })
      expect(results).toEqual([{ id, removed: 0, status: "cancelled", reason: "database-changed" }])
    }
  )

  it("changes neither account and reports the pass as cancelled when it reads the windows", async () => {
    switchAfterSettingsRead("retention-b")
    ;(await startStorageRetentionSweeper())()
    expect(getStorageRetentionSnapshot()).toBeNull()
    expect(await getDb().behaviorEvents.count()).toBe(1)
    await openAccount("retention-a")
    expect(await getDb().agentTraces.count()).toBe(1)
    expect(await getDb().behaviorEvents.count()).toBe(1)
    expect(getStorageRetentionSnapshot()?.results).toEqual([
      { id: RETENTION_TARGETS[0].id, removed: 0, status: "cancelled", reason: "database-changed" },
    ])
  })
})

it("reads and deletes only through the database the pass was given", async () => {
  // The open account is another one, and it stays open and usable, so a target
  // that looks the database up itself is caught instead of failing by chance.
  const other = getDb()
  const touched: string[] = []
  other.close()
  other.use({
    stack: "dbcore",
    name: "recorder",
    create: (core) => ({
      ...core,
      transaction: (stores, mode, options) => {
        touched.push(...stores)
        return core.transaction(stores, mode, options)
      },
    }),
  })
  await other.open()
  const db = new CogniaDB("retention-given", "test")
  const old = Date.now() - 400 * MS_PER_DAY
  try {
    await db.settings.put({ id: "singleton" } as never)
    await db.workflowHumanInputFiles.put({ id: "file", expiresAt: old } as never)
    await db.workflowBlobs.put({ id: "blob", expiresAt: old } as never)
    await db.workflowWaitEvents.put({ id: "event", expiresAt: old } as never)
    await db.workInputBatches.put({ id: "batch", submissionId: "s", expiresAt: old } as never)
    await db.learningProgress.put({ sessionId: "gone", kind: "memory", at: old } as never)
    await db.agentTraces.put(span("trace", old))
    await db.sessions.put({
      id: "orphan",
      kind: "resource-workbench",
      surfaceBinding: { kind: "session", sessionId: "gone" },
      surfaceBindingKey: "session:gone",
    } as never)
    for (const target of RETENTION_TARGETS)
      await target.prune(Date.now(), { db, assertActive: () => undefined })
    // Shared links bind the open database themselves, checked right before.
    expect([...new Set(touched)]).toEqual(["sharedLinks"])
    for (const table of [
      db.workflowHumanInputFiles,
      db.workflowBlobs,
      db.workflowWaitEvents,
      db.workInputBatches,
      db.learningProgress,
      db.agentTraces,
    ])
      expect([table.name, await table.count()]).toEqual([table.name, 0])
  } finally {
    other.close()
    other.unuse({ stack: "dbcore", name: "recorder" })
    await other.open()
    await db.delete()
  }
})

describe("evaluation recovery at startup", () => {
  async function seedRunningExperiment() {
    const db = getDb()
    await db.evalExperiments.put({
      id: "running-experiment",
      state: "running",
      reservedCost: 10,
      updatedAt: 1,
    } as never)
    await db.evalTasks.bulkPut(
      [
        { id: "plain", idempotencyKey: undefined },
        { id: "repeatable", idempotencyKey: "key" },
      ].map((task) => ({
        ...task,
        experimentId: "running-experiment",
        state: "running",
        reservedCost: 5,
        updatedAt: 1,
      })) as never
    )
  }
  const snapshot = async () => ({
    experiment: await getDb().evalExperiments.get("running-experiment"),
    tasks: await getDb().evalTasks.toArray(),
  })

  it("leaves an evaluation alone while another window runs it", async () => {
    await seedRunningExperiment()
    const before = await snapshot()
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    await new Promise<void>((granted) => {
      void navigator.locks.request(`cognia:eval:${getDb().name}`, async () => {
        granted()
        await held
      })
    })
    try {
      ;(await startStorageRetentionSweeper())()
      expect(await snapshot()).toEqual(before)
    } finally {
      release()
    }
  })

  it("recovers an evaluation nobody runs any more, and gives the lock back", async () => {
    await seedRunningExperiment()
    ;(await startStorageRetentionSweeper())()
    expect(await snapshot()).toMatchObject({
      experiment: { state: "interrupted", reservedCost: 0 },
      tasks: [{ state: "interrupted" }, { state: "queued" }],
    })
    const held = (await navigator.locks.query()).held ?? []
    expect(held.map((lock) => lock.name)).not.toContain(`cognia:eval:${getDb().name}`)
  })
})

describe("startStorageRetentionSweeper", () => {
  it("shares concurrent startup and releases the timer only after the last consumer", async () => {
    const timers = jest.spyOn(globalThis, "setInterval")
    const clear = jest.spyOn(globalThis, "clearInterval")
    const [releaseFirst, releaseSecond] = await Promise.all([
      startStorageRetentionSweeper(),
      startStorageRetentionSweeper(),
    ])
    try {
      const created = timers.mock.calls.flatMap((args, index) =>
        args[1] === RETENTION_SWEEP_INTERVAL_MS ? [timers.mock.results[index]!.value] : []
      )
      expect(created).toHaveLength(1)
      releaseFirst()
      releaseFirst()
      expect(clear).not.toHaveBeenCalledWith(created[0])
      releaseSecond()
      expect(clear.mock.calls.filter(([id]) => id === created[0])).toHaveLength(1)
      // All consumers released their leases, so a real later mount can start again.
      const releaseNext = await startStorageRetentionSweeper()
      releaseNext()
      expect(
        timers.mock.calls.filter((args) => args[1] === RETENTION_SWEEP_INTERVAL_MS)
      ).toHaveLength(2)
    } finally {
      releaseFirst()
      releaseSecond()
      timers.mockRestore()
      clear.mockRestore()
    }
  })
  it("prunes rolling usage on the existing daily callback, preserves the boundary day, and retries atomically", async () => {
    const now = Date.now()
    const cutoff = now - 90 * MS_PER_DAY
    const raw = (messageId: string, at: number) => ({
      messageId,
      at,
      sessionId: "s",
      inputTokens: 1,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      costUsd: 1,
      durationMs: 0,
    })
    const cost = (id: string, day: string) => ({
      id,
      day,
      providerId: "p",
      modelId: "m",
      totalCostUsd: 1,
      requestCount: 1,
      updatedAt: now,
    })
    const setSpy = jest.spyOn(global, "setInterval")
    const stop = await startStorageRetentionSweeper()
    try {
      await getDb().sessionUsage.bulkPut([
        raw("expired", cutoff - 1000),
        raw("boundary", cutoff + 1000),
        raw("today", now),
      ])
      await getDb().providerCostDaily.bulkPut([
        cost("old", localDayString(cutoff - 2 * MS_PER_DAY)),
        cost("boundary", localDayString(cutoff)),
        cost("today", localDayString(now)),
      ])
      const callback = setSpy.mock.calls.find(
        (args) => args[1] === RETENTION_SWEEP_INTERVAL_MS
      )![0] as () => Promise<void>
      const failure = jest
        .spyOn(getDb().providerCostDaily, "bulkDelete")
        .mockRejectedValueOnce(new Error("write refused"))
      await callback()
      expect(await getDb().sessionUsage.get("expired")).toBeDefined()
      expect(getStorageRetentionSnapshot()?.results).toContainEqual({
        id: "usageHistory",
        removed: 0,
        status: "failed",
        reason: "prune-failed",
      })
      failure.mockRestore()
      await callback()
      expect(await getDb().sessionUsage.toCollection().primaryKeys()).toEqual(["boundary", "today"])
      expect(await getDb().providerCostDaily.toCollection().primaryKeys()).toEqual([
        "boundary",
        "today",
      ])
      expect(getStorageRetentionSnapshot()?.results).toContainEqual({
        id: "usageHistory",
        removed: 2,
        status: "completed",
      })
    } finally {
      stop()
      setSpy.mockRestore()
    }
  })
  it("cancels a lazy sweep when the same instance reopens between targets", async () => {
    const db = getDb()
    db.close({ disableAutoOpen: false })
    const results = await pruneRetainedTables(1, [
      { id: "open", prune: () => db.behaviorEvents.count() },
      {
        id: "reopen",
        prune: async () => {
          db.close({ disableAutoOpen: false })
          await db.open()
          return 0
        },
      },
    ])
    expect(results.at(-1)).toMatchObject({ id: "reopen", status: "cancelled" })
  })

  it("cancels an old sweep when its database closes and the same instance reopens", async () => {
    const db = getDb()
    const target = RETENTION_TARGETS.find((candidate) => candidate.id === "behaviorEvents")!
    const prune = jest.spyOn(target, "prune").mockImplementationOnce(async () => {
      db.close({ disableAutoOpen: false })
      await db.open()
      return 0
    })
    let stop: (() => void) | undefined
    try {
      stop = await startStorageRetentionSweeper()
      expect(prune).toHaveBeenCalledTimes(1)
      expect(getStorageRetentionSnapshot()?.results.at(-1)).toEqual({
        id: target.id,
        status: "cancelled",
        removed: 0,
        reason: "database-changed",
      })
    } finally {
      stop?.()
      prune.mockRestore()
    }
  })

  it("leaves learning positions after the memory sweep loses its connection", async () => {
    const db = getDb()
    const target = RETENTION_TARGETS.find((candidate) => candidate.id === "memoryGovernance")!
    const original = jest.requireActual<typeof import("@/lib/db/memory-governance")>(
      "@/lib/db/memory-governance"
    )
    jest.mocked(pruneMemoryGovernanceData).mockImplementationOnce(async (...args) => {
      const report = await original.pruneMemoryGovernanceData(...args)
      db.close({ disableAutoOpen: false })
      await db.open()
      return report
    })
    await db.learningProgress.put({
      sessionId: "orphan",
      kind: "facts",
      lastMessageId: null,
      lastMessageAt: 0,
      updatedAt: 0,
    })
    expect(await pruneRetainedTables(0, [target])).toEqual([
      { id: target.id, removed: 0, status: "cancelled", reason: "database-changed" },
    ])
    expect(await db.learningProgress.get(["orphan", "facts"])).toBeDefined()
  })

  it("purges orphaned side chats on each sweep and survives that purge failing", async () => {
    mockPurgeOrphanedSessionSideChats.mockClear()
    const stop = await startStorageRetentionSweeper()
    expect(mockPurgeOrphanedSessionSideChats).toHaveBeenCalledTimes(1)
    stop()

    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    mockPurgeOrphanedSessionSideChats.mockRejectedValueOnce(new Error("locked"))
    const stopAgain = await startStorageRetentionSweeper()
    expect(getStorageRetentionSnapshot()?.results).toContainEqual({
      id: "sessionSideChats",
      removed: 0,
      status: "failed",
      reason: "prune-failed",
    })
    expect(warn).not.toHaveBeenCalledWith("storage retention sweep failed", expect.anything())
    stopAgain()
    warn.mockRestore()
  })

  it("runs an initial sweep honoring the live retention days", async () => {
    // Real timers: driving Dexie through fake timers deadlocks (IndexedDB
    // schedules its own macrotasks). We assert the initial sweep instead.
    await saveSettings({ storageRetention: { traceRetentionDays: 30 } })
    const now = Date.now()
    await getDb().agentTraces.bulkPut([
      span("old", now - 90 * MS_PER_DAY),
      span("keep", now - 2 * MS_PER_DAY),
    ])
    const stop = await startStorageRetentionSweeper()
    expect((await getDb().agentTraces.toArray()).map((r) => r.id)).toEqual(["keep"])
    stop()
  })

  it("keeps everything when retention is set to 0 (keep forever)", async () => {
    await saveSettings({ storageRetention: { traceRetentionDays: 0 } })
    const now = Date.now()
    await getDb().agentTraces.bulkPut([span("ancient", now - 999 * MS_PER_DAY)])
    const stop = await startStorageRetentionSweeper()
    expect(await getDb().agentTraces.get("ancient")).toBeDefined()
    stop()
  })

  it("uses the OCR cache TTL independently from trace retention", async () => {
    await saveSettings({
      storageRetention: { traceRetentionDays: 0 },
      ocrSettings: { ...DEFAULT_OCR_SETTINGS, cacheTtlDays: 7 },
    })
    const now = Date.now()
    await getDb().ocrResults.bulkPut([
      {
        id: "old-ocr",
        fileSha: "old-ocr",
        providerId: "mistral-ocr",
        langs: "en",
        result: "{}",
        createdAt: now - 10 * MS_PER_DAY,
        bytesIn: 100,
      },
      {
        id: "fresh-ocr",
        fileSha: "fresh-ocr",
        providerId: "mistral-ocr",
        langs: "en",
        result: "{}",
        createdAt: now - MS_PER_DAY,
        bytesIn: 100,
      },
    ])

    const stop = await startStorageRetentionSweeper()

    expect((await getDb().ocrResults.toArray()).map((row) => row.id)).toEqual(["fresh-ocr"])
    stop()
  })

  it("skips destructive targets and records failure when keep-forever settings cannot be read", async () => {
    await saveSettings({ storageRetention: { traceRetentionDays: 0 } })
    ;(getSettings as jest.Mock).mockRejectedValueOnce(new Error("settings unavailable"))
    const now = Date.now()
    await getDb().agentTraces.bulkPut([
      span("old", now - 90 * MS_PER_DAY),
      span("keep", now - 1 * MS_PER_DAY),
    ])
    const expiryPrune = jest.spyOn(RETENTION_TARGETS[0], "prune")
    const stop = await startStorageRetentionSweeper()
    stop()
    expect((await getDb().agentTraces.toArray()).map((r) => r.id).sort()).toEqual(["keep", "old"])
    expect(expiryPrune).not.toHaveBeenCalled()
    expiryPrune.mockRestore()
    expect(getStorageRetentionSnapshot()?.results).toContainEqual({
      id: "settings",
      removed: 0,
      status: "failed",
      reason: "settings-unavailable",
    })
  })

  it("keeps saved data on a real settings read failure and clears the failure on the next sweep", async () => {
    const db = getDb()
    await saveSettings({ storageRetention: { traceRetentionDays: 0 } })
    await db.agentTraces.put(span("saved-forever", Date.now() - 90 * MS_PER_DAY))
    const failRead = () => {
      throw new Error("transient settings read failure")
    }
    const timer = jest.spyOn(globalThis, "setInterval")
    db.settings.hook("reading", failRead)
    let stop: (() => void) | undefined
    try {
      stop = await startStorageRetentionSweeper()
      expect(await db.agentTraces.get("saved-forever")).toBeDefined()
      expect(getStorageRetentionSnapshot()?.results).toEqual([
        { id: "settings", removed: 0, status: "failed", reason: "settings-unavailable" },
      ])
      db.settings.hook("reading").unsubscribe(failRead)
      const tick = timer.mock.calls.find(
        ([, ms]) => ms === RETENTION_SWEEP_INTERVAL_MS
      )![0] as () => Promise<void>
      await tick()
      expect(getStorageRetentionSnapshot()?.results).toContainEqual({
        id: "agentTraces",
        removed: 0,
        status: "off",
        reason: "configured-off",
      })
      expect(
        getStorageRetentionSnapshot()?.results.some((result) => result.status === "failed")
      ).toBe(false)
      expect((await getSettings()).storageRetention?.traceRetentionDays).toBe(0)
      expect(await db.agentTraces.get("saved-forever")).toBeDefined()
    } finally {
      stop?.()
      db.settings.hook("reading").unsubscribe(failRead)
      timer.mockRestore()
    }
  })

  it("follows a database that was closed for another window and reopened, with one timer", async () => {
    const setTimer = jest.spyOn(globalThis, "setInterval")
    const clearTimer = jest.spyOn(globalThis, "clearInterval")
    const daily = () =>
      setTimer.mock.calls.flatMap(([run, ms], i) =>
        ms === RETENTION_SWEEP_INTERVAL_MS
          ? [{ run: run as () => Promise<void>, id: setTimer.mock.results[i]!.value }]
          : []
      )
    const live = () =>
      daily().filter(({ id }) => !clearTimer.mock.calls.some(([cleared]) => cleared === id))
    const stop = await startStorageRetentionSweeper()
    try {
      const before = getDb()
      before.on("versionchange").fire({ newVersion: 1 } as never)
      expect(getDb()).not.toBe(before)
      await getDb().agentTraces.put(span("old", Date.now() - 90 * MS_PER_DAY))
      expect(live()).toHaveLength(1)
      await live()[0]!.run()
      expect(await getDb().agentTraces.count()).toBe(0)
      expect(live()).toHaveLength(1)
      // A window that mounts again after the reopen shares that one timer.
      const stopAgain = await startStorageRetentionSweeper()
      expect(live()).toHaveLength(1)
      stopAgain()
    } finally {
      stop()
      expect(live()).toHaveLength(0)
      setTimer.mockRestore()
      clearTimer.mockRestore()
    }
  })

  it("finishes a pass on the reopened database when the reopen cut it short", async () => {
    await saveSettings({ storageRetention: { traceRetentionDays: 30 } })
    await getDb().agentTraces.put(span("old", Date.now() - 90 * MS_PER_DAY))
    jest.mocked(getSettings).mockImplementationOnce(async (scope) => {
      const settings = await jest
        .requireActual<typeof import("@/lib/db/settings")>("@/lib/db/settings")
        .getSettings(scope)
      recreateActiveDatabaseForSchemaUpgrade()
      return settings
    })
    ;(await startStorageRetentionSweeper())()
    expect(await getDb().agentTraces.count()).toBe(0)
    expect(getStorageRetentionSnapshot()?.results).toContainEqual({
      id: "agentTraces",
      removed: 1,
      status: "completed",
    })
  })

  it("schedules a daily interval and the unsubscribe clears it", async () => {
    const setSpy = jest.spyOn(global, "setInterval")
    const clearSpy = jest.spyOn(global, "clearInterval")
    try {
      const stop = await startStorageRetentionSweeper()
      expect(setSpy).toHaveBeenCalledWith(expect.any(Function), RETENTION_SWEEP_INTERVAL_MS)
      stop()
      expect(clearSpy).toHaveBeenCalled()
    } finally {
      setSpy.mockRestore()
      clearSpy.mockRestore()
    }
  })
})

it("reconciles explicitly deleted draft rows through the governed sweep even with trace keep-forever", async () => {
  const db = getDb()
  await db.chatDrafts.put({
    sessionId: "deleted-draft",
    text: "orphan",
    revision: 1,
    updatedAt: 1,
  } as never)
  await db.syncTombstones.put({ table: "sessions", id: "deleted-draft", deletedAt: 1 })
  const result = await pruneRetainedTables(0)
  expect(result).toContainEqual({ id: "syncTombstones", removed: 2, status: "completed" })
  expect(await db.chatDrafts.get("deleted-draft")).toBeUndefined()
})

it("uses safe fallback windows when legacy settings and optional defaults omit retention fields", async () => {
  const traceDefaults = DEFAULTS.storageRetention
  const ocrDefaults = DEFAULTS.ocrSettings
  const now = Date.now()
  await getDb().agentTraces.bulkPut([
    span("old-fallback", now - 90 * MS_PER_DAY),
    span("keep-fallback", now),
  ])
  await getDb().ocrResults.put({
    id: "old-fallback",
    fileSha: "old-fallback",
    providerId: "ocr",
    langs: "en",
    result: "{}",
    createdAt: now - 90 * MS_PER_DAY,
    bytesIn: 1,
  })
  ;(getSettings as jest.Mock).mockResolvedValueOnce({})
  try {
    DEFAULTS.storageRetention = undefined
    DEFAULTS.ocrSettings = undefined
    const stop = await startStorageRetentionSweeper()
    stop()
    expect(await getDb().agentTraces.get("old-fallback")).toBeUndefined()
    expect(await getDb().agentTraces.get("keep-fallback")).toBeDefined()
    expect(await getDb().ocrResults.get("old-fallback")).toBeUndefined()
  } finally {
    DEFAULTS.storageRetention = traceDefaults
    DEFAULTS.ocrSettings = ocrDefaults
  }
})

describe("notification delivery retention", () => {
  const target = () => RETENTION_TARGETS.find((t) => t.id === "notificationDelivery")!
  const pruneTarget = () => target().prune(Date.now(), scope())

  afterEach(async () => {
    await getDb().notificationDeliveryIntents.clear()
    await saveSettings({ notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES })
  })

  it("is a row-expiry target that follows the inbox's retention window", async () => {
    expect(target().policy).toBe("row-expiry")
    await saveSettings({
      notificationPreferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        retentionMaxAgeMs: 7 * MS_PER_DAY,
      },
    })
    await seedSettledIntent(Date.now() - 8 * MS_PER_DAY)
    // The sweeper hands row-expiry targets "now"; the window is the inbox's.
    expect(await pruneTarget()).toBe(1)
    expect((await getDb().notificationDeliveryIntents.get("i1"))?.compactedAt).toBeDefined()
  })

  it("keeps everything when the inbox keeps everything", async () => {
    await saveSettings({
      notificationPreferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, retentionMaxAgeMs: 0 },
    })
    await seedSettledIntent(Date.now() - 400 * MS_PER_DAY)
    expect(await pruneTarget()).toEqual({
      removed: 0,
      status: "off",
      reason: "configured-off",
    })
    expect((await getDb().notificationDeliveryIntents.get("i1"))?.compactedAt).toBeUndefined()
  })

  it("leaves a delivery still inside the default 30-day window alone", async () => {
    await seedSettledIntent(Date.now() - 10 * MS_PER_DAY)
    expect(await pruneTarget()).toBe(0)
  })
})

it("replays desktop deletion even when configured retention keeps everything", async () => {
  mockRetryDesktopDeletion.mockResolvedValueOnce(2)
  const target = RETENTION_TARGETS.find((row) => row.id === "managedDesktopDeletion")!
  expect(await pruneRetainedTables(0, [target])).toEqual([
    { id: "managedDesktopDeletion", removed: 2, status: "completed" },
  ])
})

it("sweeps expired action-review receipts and keeps live ones (ADR-0239 WP1)", async () => {
  const now = Date.now()
  const base = { decidedAt: 1, authKeys: [], surfaceIds: [] }
  await getDb().actionReviewReceipts.bulkPut([
    { ...base, id: "expired", expiresAt: now - 1 },
    { ...base, id: "live", expiresAt: now + MS_PER_DAY },
  ] as never)
  const target = RETENTION_TARGETS.find((row) => row.id === "actionReviewReceipts")!
  expect(await pruneRetainedTables(0, [target])).toEqual([
    { id: "actionReviewReceipts", removed: 1, status: "completed" },
  ])
  expect(await getDb().actionReviewReceipts.toCollection().primaryKeys()).toEqual(["live"])
})

it("sweeps expired behaviorEvents centrally even when trace retention is keep-forever and telemetry is off (audit F03)", async () => {
  const now = Date.now()
  await saveSettings({
    behaviorTelemetry: {
      ...DEFAULTS.behaviorTelemetry!,
      enabled: false,
      retentionDays: 1,
      maxStoredEvents: 100,
    },
  })
  await getDb().behaviorEvents.bulkPut([
    {
      id: "old-behavior",
      eventName: "app.screen.viewed",
      at: now - 2 * MS_PER_DAY,
      attributes: { route: "/settings" },
    },
    {
      id: "recent-behavior",
      eventName: "app.screen.viewed",
      at: now - 1000,
      attributes: { route: "/settings" },
    },
  ])
  const target = RETENTION_TARGETS.find((row) => row.id === "behaviorEvents")!
  expect(target).toBeDefined()
  expect(target.policy).toBe("row-expiry")
  expect(await pruneRetainedTables(0, [target])).toEqual([
    { id: "behaviorEvents", removed: 1, status: "completed" },
  ])
  expect(await getDb().behaviorEvents.toCollection().primaryKeys()).toEqual(["recent-behavior"])
})
