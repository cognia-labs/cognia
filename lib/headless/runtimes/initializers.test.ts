/**
 * Canonical headless smoke for the boot-initializer batch (ADR-0059 T-A7..A9): every
 * registered runtime must start (and tear down) in a pure-Node process with
 * the fake-indexeddb shim — no DOM, no Tauri.
 *
 * @jest-environment node
 */
import { installFakeIndexedDb } from "../node-indexeddb"
import { bootstrapHeadlessRuntimes } from "../bootstrap"
import { __resetHeadlessRuntimesForTesting, listHeadlessRuntimes } from "../registry"
import type { HeadlessRuntimeContext, RuntimeBridge } from "../types"
import {
  getPluginTrigger,
  registerPluginTrigger,
  type TriggerRegistration,
} from "@/lib/workflow/triggers/registry"
import type { PluginTriggerDef } from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import { createWorkflow } from "@/lib/db/workflows"
import { __resetDbForTesting, activateAccountDatabase, getDb, whenSeeded } from "@/lib/db/schema"
import { DEFAULT_EXECUTION_CONFIG, DEFAULT_NOTIFICATION_CONFIG } from "@/types/scheduler"
import { publishWorkflow } from "@/lib/workflow/publish/publish-workflow"
import {
  claimRunLease,
  startLeaseHeartbeat,
  stopLeaseHeartbeat,
} from "@/lib/workflow/runtime/run-lease"
import { _waitForPluginTriggerReconciliationForTest } from "@/lib/workflow/triggers/lifecycle"
import * as costHistory from "@/lib/db/provider-cost-daily"

jest.mock("@/lib/work-submission/terminal-events", () => {
  const actual = jest.requireActual("@/lib/work-submission/terminal-events")
  return {
    ...actual,
    startWorkSubmissionTerminalEvents: jest.fn(actual.startWorkSubmissionTerminalEvents),
  }
})

jest.mock("@/lib/db/provider-cost-daily", () => {
  const actual = jest.requireActual("@/lib/db/provider-cost-daily")
  return {
    ...actual,
    pruneProviderCostOlderThan: jest.fn((days: number, now?: number) =>
      actual.pruneProviderCostOlderThan(days, now)
    ),
  }
})

const mockStopBackgroundRecovery = jest.fn()
const mockStartBackgroundRecovery = jest.fn(() => mockStopBackgroundRecovery)
jest.mock("@/lib/background-tasks/redispatch", () => ({
  ...jest.requireActual("@/lib/background-tasks/redispatch"),
  startBackgroundTaskRecovery: () => mockStartBackgroundRecovery(),
}))

const EXPECTED = [
  "scheduler",
  "workflow-runtime",
  "workflow-exit-lease-release",
  "agent-team-runtime",
  "external-agent",
  "ocr-runtime",
  "automation-policy",
  "audit-retention",
  "storage-retention",
  "template-trust-reconciliation",
  "desktop-network-runtime",
  "provider-core-runtime",
  "routing-runtime",
  "background-task",
]

function makeCtx(): HeadlessRuntimeContext {
  const bridge: RuntimeBridge = {
    listen: async () => () => undefined,
    invoke: async () => null,
    respondMedia: async () => {},
  }
  return {
    host: "brain",
    localAccountId: "local_acct_a",
    bridge,
    notifyDbWrite: () => undefined,
    resolveMessage: (key) => key,
    log: () => undefined,
  }
}

describe("initializer batch headless smoke", () => {
  it("starts and stops every batch runtime in Node", async () => {
    await installFakeIndexedDb()
    // schedulerDb captures Dexie's dependencies when its singleton is
    // constructed. Import it only after the Node shim is installed; a static
    // import here makes the smoke test report a started scheduler even though
    // its database initialization failed with MissingAPIError.
    await import("@/lib/scheduler/scheduler-db")
    // Production starts durability (including the full seed pass) before the
    // runtime batch. Mirror that ordering so the first workflow write cannot
    // race the skill/resource seeder inside Dexie's opening transaction.
    await whenSeeded()
    __resetHeadlessRuntimesForTesting()
    await import("./initializers")
    // The Squad bootstrap and the OCR provider registry are the `squads` and
    // `ocr` modules' runtimes since ADR-0250 §14 M2/M3; the roster registers
    // them from the module registry right after.
    await import("./modules")
    const pruneCost = jest.mocked(costHistory.pruneProviderCostOlderThan)
    pruneCost.mockClear()

    const { useExternalAgentStore } = await import("@/stores/agent/external-agent-store")
    expect(useExternalAgentStore.getState().getAllAgents()).toEqual([])
    const result = await bootstrapHeadlessRuntimes(makeCtx())
    let stopped = false
    let leasedRunId: string | undefined
    try {
      expect(result.status()).toContainEqual(
        expect.objectContaining({
          name: "external-agent",
          criticality: "required",
          state: "running",
        })
      )
      expect(result.status()).toContainEqual(
        expect.objectContaining({
          name: "desktop-network-runtime",
          criticality: "optional",
          state: "running",
        })
      )
      expect(mockStartBackgroundRecovery).toHaveBeenCalledTimes(1)
      const failures = result.failed.map(
        (f) => `${f.name}: ${f.error instanceof Error ? f.error.message : String(f.error)}`
      )
      expect(failures).toEqual([])
      for (const name of EXPECTED) {
        expect(result.started).toContain(name)
      }
      // The brain runs the full squad bootstrap (recovery included), not just the
      // runtime adapters, and installs the team's workflow nodes (ADR-0217).
      const { awaitSquadRuntimeReady, getSquadRuntimeState } =
        await import("@/lib/squads/bootstrap")
      await expect(awaitSquadRuntimeReady()).resolves.toBe(true)
      expect(getSquadRuntimeState()).toBe("ready")
      const { hasTeamWorkflowNodes } = await import("@/lib/workflow/nodes/teams/team-runtime-port")
      expect(hasTeamWorkflowNodes()).toBe(true)
      // N-routing-05: a brain reads the user's settings and counts its own spend.
      const { useSettingsStore } = await import("@/stores/settings")
      expect(useSettingsStore.getState()).toMatchObject({ loaded: true, loadFailed: false })
      await useSettingsStore.getState().save({
        customProviders: [
          {
            id: "relay",
            customModelMetadata: { m: { pricing: { promptPer1M: 50, completionPer1M: 0 } } },
          },
        ] as never,
      })
      const { commitUsageRow } = await import("@/lib/usage/usage-ledger")
      await commitUsageRow({
        messageId: "headless-spend",
        sessionId: "s1",
        at: Date.now(),
        model: "m",
        providerId: "relay",
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        costUsd: 0,
        durationMs: 1,
      })
      const { getProviderRoutingRuntimeAdapters } =
        await import("@cognia/provider-routing/runtime-adapters")
      expect(getProviderRoutingRuntimeAdapters().getTodaySpend("relay")).toBe(50)
      const workflow = await createWorkflow({
        name: "Headless plugin trigger",
        nodes: [
          {
            id: "plugin-root",
            type: "trigger.headless.watch" as never,
            typeVersion: 1,
            position: { x: 0, y: 0 },
            data: { label: "Watch", params: { scope: "all" } },
          },
        ],
      })
      expect(workflow.id).toMatch(/^wf_/)
      await publishWorkflow(workflow.id, Date.now())
      leasedRunId = "headless_shutdown_run"
      await getDb().workflowRuns.put({
        id: leasedRunId,
        workflowId: workflow.id,
        status: "running",
        triggerKind: "trigger.manual",
        triggerPayload: {},
        startedAt: Date.now(),
        workflowSnapshot: workflow,
      } as never)
      await expect(claimRunLease(leasedRunId)).resolves.toBe("claimed")
      startLeaseHeartbeat(leasedRunId)
      const stop = jest.fn(async () => undefined)
      const start = jest.fn(async () => ({ stop }))
      const registration: TriggerRegistration = {
        kind: "trigger.headless.watch",
        typeVersion: 1,
        pluginId: "headless",
        def: {
          kind: "trigger.watch",
          typeVersion: 1,
          label: "Watch",
          description: "",
          iconName: "Radio",
          paramsSchema: { type: "object" },
          start,
        } as unknown as PluginTriggerDef,
        instances: new Map(),
      }

      registerPluginTrigger(registration)
      await Promise.resolve()
      await _waitForPluginTriggerReconciliationForTest()
      expect(start).toHaveBeenCalledWith(
        expect.objectContaining({ workflowId: workflow.id, triggerId: "plugin-root" })
      )

      await result.stop()
      stopped = true
      // The central boot sweep prunes once; the cost mirror must not launch a
      // second independent prune outside the coordinated usage transaction.
      expect(pruneCost).toHaveBeenCalledTimes(1)
      pruneCost.mockClear()
      expect(mockStopBackgroundRecovery).toHaveBeenCalledTimes(1)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(getPluginTrigger("trigger.headless.watch", 1)?.instances.size).toBe(0)
      const releasedRun = await getDb().workflowRuns.get(leasedRunId)
      expect(releasedRun?.lease).toBeUndefined()
      expect(releasedRun?.releasedForHandoffAt).toEqual(expect.any(Number))
    } finally {
      if (!stopped) await result.stop().catch(() => undefined)
      if (leasedRunId) stopLeaseHeartbeat(leasedRunId)
      getDb().close()
      __resetDbForTesting()
    }
  }, 60_000)

  it("keeps the scheduler degraded and warns when a maintenance task ID is occupied", async () => {
    await installFakeIndexedDb()
    const ctx = { ...makeCtx(), log: jest.fn() }
    const { AccountContentCipher, activateAccountContentCipher, lockAccountContentCipher } =
      await import("@/lib/accounts/content-cipher")
    activateAccountDatabase(ctx.localAccountId)
    try {
      activateAccountContentCipher(
        await AccountContentCipher.createForTesting(ctx.localAccountId, getDb().name)
      )
      const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
      await whenSeeded()
      await schedulerDb.createTask({
        id: "system:provider-diagnostics-refresh",
        name: "Unrelated task",
        type: "test",
        trigger: { type: "interval", intervalMs: 60_000 },
        status: "disabled",
        config: DEFAULT_EXECUTION_CONFIG,
        notification: DEFAULT_NOTIFICATION_CONFIG,
        createdAt: new Date(),
        updatedAt: new Date(),
        runCount: 0,
        successCount: 0,
        failureCount: 0,
      })
      await import("./initializers")
      const { useSchedulerStore } = await import("@/stores/scheduler")
      const { getTaskScheduler } = await import("@/lib/scheduler")
      const runtime = listHeadlessRuntimes().find((item) => item.name === "scheduler")!
      const stop = await runtime.start(ctx)
      const scheduler = getTaskScheduler()
      try {
        expect(scheduler.getStatus().initialized).toBe(true)
        expect(useSchedulerStore.getState()).toMatchObject({
          isInitialized: true,
          schedulerStatus: "degraded",
          schedulerHealth: { maintenance: { "provider-diagnostics-refresh": "failed" } },
        })
        expect(ctx.log).toHaveBeenCalledWith("warn", expect.stringContaining("degraded"))
      } finally {
        if (typeof stop === "function") await stop()
      }
      expect(scheduler.getStatus().initialized).toBe(false)
      expect(useSchedulerStore.getState()).toMatchObject({
        isInitialized: false,
        schedulerStatus: "stopped",
        schedulerHealth: null,
      })
    } finally {
      getDb().close()
      __resetDbForTesting()
      lockAccountContentCipher()
    }
  }, 60_000)
})

it("starts only the terminal listener for an opted-in person brain", async () => {
  const { initializePersonChat } = await import("../person-chat")
  const terminal = await import("@/lib/work-submission/terminal-events")
  const subscribe = jest.mocked(terminal.startWorkSubmissionTerminalEvents)
  subscribe.mockClear().mockReturnValueOnce(() => {})
  try {
    const runtime = listHeadlessRuntimes().find((item) => item.name === "work-submission-outbox")!
    const ctx = { ...makeCtx(), host: "person-brain" as const }
    initializePersonChat("person-brain", {})
    await runtime.start(ctx)
    expect(subscribe).not.toHaveBeenCalled()
    initializePersonChat("person-brain", { COGNIA_PERSON_CHAT: "tool-less" })
    const stop = await runtime.start(ctx)
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(typeof stop).toBe("function")
    if (typeof stop === "function") await stop()
  } finally {
    initializePersonChat("brain", {})
    subscribe.mockReset()
  }
})
