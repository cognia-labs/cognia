/**
 * @jest-environment jsdom
 */
import { createRecreatedDbTestFixture } from "@/lib/db/test-fixture"
import { renderHook, waitFor } from "@testing-library/react"
import { getDb } from "@/lib/db/schema"
import { resetAttentionForTests } from "@/lib/attention/attention-store"
import {
  buildPersonalResponsibilities,
  refreshRemoteApprovals,
  resetRemoteApprovalsForTests,
  sortPersonalResponsibilities,
  usePersonalResponsibilities,
  usePersonalResponsibilityCount,
} from "./use-personal-responsibilities"
import {
  __resetRunApprovalOutboundForTesting,
  rememberRunApprovalOutbound,
} from "@/lib/execution/run-approval-outbound"
import { __setInboxWriteRouteDepsForTests } from "@/lib/connectors/inbox-writes/route"
import { setTransport, transport } from "@/lib/tauri/transport-instance"
import { setActiveRemoteTransport } from "@/lib/tauri/transport-routing"
import { useRemoteHostStore } from "@/stores/remote-host/remote-host-store"

const dbFixture = createRecreatedDbTestFixture({ seeded: false })
beforeAll(dbFixture.initialize)
afterAll(dbFixture.dispose)
beforeEach(async () => {
  resetAttentionForTests()
  resetRemoteApprovalsForTests()
  __resetRunApprovalOutboundForTesting()
  useRemoteHostStore.setState({ activeHostId: null })
  await dbFixture.restore()
})

describe("buildPersonalResponsibilities & usePersonalResponsibilities (F10)", () => {
  it("prioritizes urgent SLA & HITL asks ahead of high drafts/blocked commitments and normal Radar suggestions", () => {
    const now = 100_000
    const items = buildPersonalResponsibilities({
      drafts: [
        {
          id: "d1",
          conversationKey: "lark:b1:c1",
          sessionId: "s1",
          segments: [{ type: "text", text: "Draft reply" }],
          status: "pending",
          createdAt: 5_000,
          updatedAt: 5_000,
        },
      ],
      attention: [
        {
          id: "run:int_1",
          source: "run",
          kind: "run-approval",
          title: "Approve Bash",
          openedAt: 6_000,
          stale: false,
        },
      ],
      dbSnapshot: {
        now,
        sessionTitles: new Map([["lark:b1:c1", "VIP Support"]]),
        overdueOverrides: [
          {
            id: "co1",
            conversationKey: "lark:b1:c1",
            sessionId: "s1",
            nextResponseDueAt: now - 180_000,
            createdAt: 1_000,
            updatedAt: 1_000,
          },
        ],
        recoveryJobs: [],
        blockedGoals: [
          {
            id: "g1",
            sessionId: "s1",
            rawObjective: "Ship Q4 memo",
            safeObjective: "Ship Q4 memo",
            status: "paused",
            createdAt: 2_000,
            updatedAt: 3_000,
          } as never,
        ],
        failedTasks: [],
        radarSuggestions: [
          {
            reportId: "r1",
            generatedAt: 9_000,
            suggestionId: "r1:action:0",
            actionIndex: 0,
            text: "Consolidate weekly notes",
            verdict: "Fragmented reading",
          },
        ],
      },
    })

    expect(items.map((i) => i.kind)).toEqual([
      "sla_overdue",
      "hitl_approval",
      "outbound_draft",
      "blocked_commitment",
      "radar_suggestion",
    ])
    expect(sortPersonalResponsibilities(items)[0]?.id).toBe("sla:lark:b1:c1")
  })

  it("reactively aggregates live Dexie records across drafts, overdue SLAs, stalled jobs, goals, and Radar", async () => {
    const db = getDb()
    const now = Date.now()
    await db.connectorDrafts.put({
      id: "d_live",
      conversationKey: "telegram:t1:chat1",
      sessionId: "s_live",
      segments: [{ type: "text", text: "Hello" }],
      status: "pending",
      createdAt: now - 1000,
      updatedAt: now - 1000,
    })
    await db.conversationOverrides.put({
      id: "co_live",
      conversationKey: "telegram:t1:chat1",
      sessionId: "s_live",
      nextResponseDueAt: now - 120_000,
      createdAt: now - 5000,
      updatedAt: now - 5000,
    })
    await db.radarReports.put({
      id: "rad_1",
      scope: "self",
      generatedAt: now - 500,
      windowDays: 14,
      itemCount: 5,
      heatmap: [],
      verdict: "Good",
      atAGlance: [],
      infoDiet: "",
      subconscious: "",
      graveyard: [],
      blindSpots: "",
      actions: ["Review roadmap"],
      suggestions: [{ id: "rad_1:action:0", actionIndex: 0, status: "pending" }],
      topicCloud: [],
    })

    const { result } = renderHook(() => usePersonalResponsibilities())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.items.map((item) => item.kind)).toEqual([
      "sla_overdue",
      "outbound_draft",
      "radar_suggestion",
    ])
    expect(result.current.countsByKind.outbound_draft).toBe(1)
    expect(result.current.countsByKind.sla_overdue).toBe(1)
    expect(result.current.countsByKind.radar_suggestion).toBe(1)
  })

  it("surfaces failed scheduled tasks through indexed status and failureCount reads", async () => {
    const db = getDb()
    const now = Date.now()
    await db.scheduledTasks.bulkPut([
      {
        id: "t-healthy",
        name: "Healthy",
        status: "active",
        failureCount: 0,
        consecutiveFailures: 0,
        updatedAt: now,
      } as never,
      {
        id: "t-failed",
        name: "Broken sync",
        status: "active",
        failureCount: 2,
        consecutiveFailures: 1,
        lastError: "timeout",
        updatedAt: now,
      } as never,
    ])
    const { result } = renderHook(() => usePersonalResponsibilities())
    await waitFor(() => expect(result.current.loading).toBe(false))
    expect(result.current.items.map((item) => item.id)).toEqual(["task:t-failed"])
  })
})

describe("usePersonalResponsibilities account-switch isolation & remote approvals (F27, F28)", () => {
  it("merges remote Host approvals into hitl_approval items without duplicating local interrupts", () => {
    const items = buildPersonalResponsibilities({
      drafts: [],
      attention: [
        {
          id: "run:int_local",
          source: "run",
          kind: "run-approval",
          title: "Local ask",
          openedAt: 100,
          stale: false,
          interrupt: {
            id: "int_local",
            runId: "r1",
            type: "tool_approval",
            status: "pending",
          } as never,
        },
      ],
      remoteApprovals: [
        {
          interruptId: "int_local",
          runId: "r1",
          type: "tool_approval",
          title: "Duplicate of local",
          runTitle: "Run 1",
          runKind: "agent-turn",
          createdAt: 100,
          expiresAt: 500,
        },
        {
          interruptId: "int_remote_2",
          runId: "r2",
          type: "bot_approval",
          title: "Approve outgoing email",
          runTitle: "Assistant Bot",
          runKind: "bot",
          createdAt: 200,
          expiresAt: 600,
        },
      ],
      dbSnapshot: {
        now: 300,
        sessionTitles: new Map(),
        overdueOverrides: [],
        recoveryJobs: [],
        blockedGoals: [],
        failedTasks: [],
        radarSuggestions: [],
      },
    })
    const hitlIds = items.filter((i) => i.kind === "hitl_approval").map((i) => i.id)
    // Remote approval carries an explicit expiresAt deadline so it sorts ahead of undated local items.
    expect(hitlIds).toEqual(["hitl:run:int_remote_2", "hitl:run:int_local"])
  })

  it("drops previous account items immediately after activateAccountDatabase switches to an empty account (F28)", async () => {
    const { act } = await import("@testing-library/react")
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    const { AccountContentCipher, activateAccountContentCipher } =
      await import("@/lib/accounts/content-cipher")
    const now = Date.now()
    const acctA = "needs-me-switch-a"
    const acctB = "needs-me-switch-b"

    activateAccountDatabase(acctA)
    const dbA = getDb()
    activateAccountContentCipher(await AccountContentCipher.createForTesting(acctA, dbA.name))
    await dbA.conversationOverrides.put({
      id: "co-a1",
      conversationKey: "lark:b1:c-a1",
      sessionId: "s-a1",
      nextResponseDueAt: now - 120_000,
      createdAt: now - 240_000,
      updatedAt: now - 120_000,
    })
    await dbA.radarReports.put({
      id: "rad-a1",
      scope: "self",
      generatedAt: now - 60_000,
      windowDays: 14,
      itemCount: 5,
      verdict: "Account A",
      atAGlance: [],
      infoDiet: "",
      subconscious: "",
      graveyard: [],
      blindSpots: "",
      actions: ["Account A confidential action"],
      topicCloud: [],
      heatmap: [],
      suggestions: [{ id: "rad-a1:action:0", actionIndex: 0, status: "pending" }],
    })

    const { result, unmount } = renderHook(() => usePersonalResponsibilities())
    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.items).toHaveLength(2)
    })

    await act(async () => {
      activateAccountDatabase(acctB)
      const dbB = getDb()
      activateAccountContentCipher(await AccountContentCipher.createForTesting(acctB, dbB.name))
    })

    await waitFor(() => {
      expect(result.current.items).toEqual([])
    })

    unmount()
    await getDb()
      .delete()
      .catch(() => undefined)
    activateAccountDatabase(acctA)
    await getDb()
      .delete()
      .catch(() => undefined)
    clearAccountDatabaseSelection()
  })

  it("preserves outbound recipients, risk, and detail from both remote approvals and local parked outbound reviews (B4)", () => {
    rememberRunApprovalOutbound("int_local_out", {
      enforced: true,
      targets: [{ kind: "mail", channel: "gmail", recipient: "ceo@example.com" }],
      unauthorized: [{ kind: "mail", channel: "gmail", recipient: "ceo@example.com" }],
    })
    const items = buildPersonalResponsibilities({
      drafts: [],
      attention: [
        {
          id: "run:int_local_out",
          source: "run",
          kind: "run-approval",
          title: "Send local email",
          openedAt: 100,
          stale: false,
          interrupt: {
            id: "int_local_out",
            runId: "r-local",
            type: "tool_approval",
            status: "pending",
            approvalRisk: "high",
            approvalDetail: { subject: "Q4 update" },
          } as never,
        },
      ],
      remoteApprovals: [
        {
          interruptId: "int_remote_out",
          runId: "r-remote",
          type: "tool_approval",
          title: "Send remote Slack DM",
          runTitle: "Assistant",
          runKind: "agent-turn",
          risk: "medium",
          detail: { channel: "C123" },
          outbound: {
            recipients: [{ kind: "conversation", channel: "slack", recipient: "C123" }],
            allowForRequest: true,
          },
          createdAt: 200,
          expiresAt: 900,
        },
      ],
      dbSnapshot: {
        now: 300,
        sessionTitles: new Map(),
        overdueOverrides: [],
        recoveryJobs: [],
        blockedGoals: [],
        failedTasks: [],
        radarSuggestions: [],
      },
    })
    const localHitl = items.find((i) => i.id === "hitl:run:int_local_out")
    const remoteHitl = items.find((i) => i.id === "hitl:run:int_remote_out")
    expect(localHitl?.kind === "hitl_approval" && localHitl.outbound?.recipients).toEqual([
      { kind: "mail", channel: "gmail", recipient: "ceo@example.com" },
    ])
    expect(localHitl?.kind === "hitl_approval" && localHitl.risk).toBe("high")
    expect(remoteHitl?.kind === "hitl_approval" && remoteHitl.outbound?.recipients).toEqual([
      { kind: "conversation", channel: "slack", recipient: "C123" },
    ])
    expect(remoteHitl?.kind === "hitl_approval" && remoteHitl.risk).toBe("medium")
    expect(remoteHitl?.kind === "hitl_approval" && remoteHitl.detail).toEqual({ channel: "C123" })
  })

  it("synchronously drops Account A executionRunInterrupts and snapshots on activateAccountDatabase (A5, B4)", async () => {
    const { act } = await import("@testing-library/react")
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    const { AccountContentCipher, activateAccountContentCipher } =
      await import("@/lib/accounts/content-cipher")
    const now = Date.now()
    const acctA = "needs-me-int-a"
    const acctB = "needs-me-int-b"

    activateAccountDatabase(acctA)
    const dbA = getDb()
    activateAccountContentCipher(await AccountContentCipher.createForTesting(acctA, dbA.name))
    await dbA.executionRunInterrupts.put({
      id: "int-only-a",
      runId: "run-a",
      type: "tool_approval",
      status: "pending",
      title: "Account A secret interrupt",
      createdAt: now,
      expiresAt: now + 60_000,
    })

    const { result, unmount } = renderHook(() => usePersonalResponsibilities())
    await waitFor(() => {
      expect(result.current.items.map((i) => i.id)).toContain("hitl:run:int-only-a")
    })

    const cipherB = await AccountContentCipher.createForTesting(
      acctB,
      `cognia-account-${acctB}-encrypted-v1`
    )
    act(() => {
      activateAccountDatabase(acctB)
      activateAccountContentCipher(cipherB)
    })
    // Immediate tick-1 assertion: Account A interrupt is gone synchronously.
    expect(result.current.items.map((i) => i.id)).not.toContain("hitl:run:int-only-a")

    await waitFor(() => {
      expect(result.current.loading).toBe(false)
      expect(result.current.items).toEqual([])
    })

    unmount()
    await getDb()
      .delete()
      .catch(() => undefined)
    activateAccountDatabase(acctA)
    await getDb()
      .delete()
      .catch(() => undefined)
    clearAccountDatabaseSelection()
  })

  it("shares remote approvals across hooks, clears on host switch even when RPC fails, drops stale responses, and re-subscribes on setTransport (B4)", async () => {
    const { act } = await import("@testing-library/react")
    const restoreRoute = __setInboxWriteRouteDepsForTests({
      isRemoteHostActive: () => true,
      hasConnectorRuntime: () => false,
    })
    const originalTransport = transport
    const subscribedHandlers = new Map<string, () => void>()
    let resolveSlowHostA: ((value: unknown) => void) | null = null
    const callMockA = jest
      .fn()
      .mockResolvedValueOnce({
        items: [
          {
            interruptId: "host-a-int-1",
            runId: "run-a1",
            type: "tool_approval",
            title: "Host A approval",
            runTitle: "Host A",
            runKind: "agent-turn",
            createdAt: 100,
            expiresAt: Date.now() + 60_000,
          },
        ],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlowHostA = resolve
          })
      )
      .mockRejectedValueOnce(new Error("Host B unreachable"))

    const fakeTransportA = {
      kind: "companion" as const,
      call: callMockA,
      subscribe: jest.fn((channel: string, cb: () => void) => {
        subscribedHandlers.set(channel, cb)
        return () => subscribedHandlers.delete(channel)
      }),
      subscribeConnectionState: jest.fn(() => () => {}),
      connectionState: () => "online" as const,
    }

    try {
      setTransport(fakeTransportA as never)
      useRemoteHostStore.setState({ activeHostId: "host-a" })

      const { result, unmount } = renderHook(() => ({
        full: usePersonalResponsibilities(),
        count: usePersonalResponsibilityCount(),
      }))

      await waitFor(() => {
        expect(result.current.full.items.map((i) => i.id)).toEqual(["hitl:run:host-a-int-1"])
        expect(result.current.count).toBe(1)
      })
      // Both hooks share one remote store: only one initial RPC issued.
      expect(callMockA).toHaveBeenCalledTimes(1)

      // Trigger a slow Host A refresh, then switch to Host B whose RPC fails.
      void refreshRemoteApprovals()
      act(() => {
        useRemoteHostStore.setState({ activeHostId: "host-b" })
      })
      // Host A items clear synchronously and remain cleared even though Host B RPC rejects.
      expect(result.current.full.items).toEqual([])
      expect(result.current.count).toBe(0)

      // Late out-of-order response from Host A must be dropped.
      await act(async () => {
        resolveSlowHostA?.({
          items: [
            {
              interruptId: "host-a-stale",
              runId: "run-stale",
              type: "tool_approval",
              title: "Stale Host A",
              runTitle: "Host A",
              runKind: "agent-turn",
              createdAt: 100,
              expiresAt: Date.now() + 60_000,
            },
          ],
        })
        await Promise.resolve()
      })
      expect(result.current.full.items).toEqual([])

      // Swapping transport via setTransport re-subscribes events and reloads from the new transport.
      const nextHandlers = new Map<string, () => void>()
      const fakeTransportB = {
        kind: "companion" as const,
        call: jest.fn().mockResolvedValue({
          items: [
            {
              interruptId: "host-b-int-2",
              runId: "run-b2",
              type: "bot_approval",
              title: "Host B approval after transport swap",
              runTitle: "Host B",
              runKind: "bot",
              createdAt: 200,
              expiresAt: Date.now() + 60_000,
            },
          ],
        }),
        subscribe: jest.fn((channel: string, cb: () => void) => {
          nextHandlers.set(channel, cb)
          return () => nextHandlers.delete(channel)
        }),
        subscribeConnectionState: jest.fn(() => () => {}),
        connectionState: () => "online" as const,
      }
      act(() => {
        setTransport(fakeTransportB as never)
      })
      await waitFor(() => {
        expect(result.current.full.items.map((i) => i.id)).toEqual(["hitl:run:host-b-int-2"])
        expect(result.current.count).toBe(1)
      })
      expect(nextHandlers.has("run://approval-pending")).toBe(true)
      expect(nextHandlers.has("run://approval-resolved")).toBe(true)

      unmount()
    } finally {
      setTransport(originalTransport)
      restoreRoute()
    }
  })

  it("refreshes remote approvals when setActiveRemoteTransport reconnects the same activeHostId (Wave 7 #6b)", async () => {
    const { act } = await import("@testing-library/react")
    const restoreRoute = __setInboxWriteRouteDepsForTests({
      isRemoteHostActive: () => true,
      hasConnectorRuntime: () => false,
    })
    const originalTransport = transport
    const callMock = jest
      .fn()
      .mockResolvedValueOnce({
        items: [
          {
            interruptId: "same-host-old",
            runId: "run-1",
            type: "tool_approval",
            title: "Before reconnect",
            runTitle: "Host",
            runKind: "agent-turn",
            createdAt: 100,
            expiresAt: Date.now() + 60_000,
          },
        ],
      })
      .mockResolvedValueOnce({
        items: [
          {
            interruptId: "same-host-fresh",
            runId: "run-2",
            type: "tool_approval",
            title: "After reconnect",
            runTitle: "Host",
            runKind: "agent-turn",
            createdAt: 200,
            expiresAt: Date.now() + 60_000,
          },
        ],
      })
    const fakeTransport = {
      kind: "companion" as const,
      call: callMock,
      subscribe: jest.fn(() => () => {}),
      subscribeConnectionState: jest.fn(() => () => {}),
      connectionState: () => "online" as const,
    }
    try {
      setTransport(fakeTransport as never)
      useRemoteHostStore.setState({ activeHostId: "host-same" })
      const { result, unmount } = renderHook(() => usePersonalResponsibilities())
      await waitFor(() => {
        expect(result.current.items.map((i) => i.id)).toEqual(["hitl:run:same-host-old"])
      })

      // Same activeHostId reconnect swaps the active remote transport via setActiveRemoteTransport.
      act(() => {
        setActiveRemoteTransport({ ...fakeTransport } as never)
      })
      await waitFor(() => {
        expect(result.current.items.map((i) => i.id)).toEqual(["hitl:run:same-host-fresh"])
      })
      expect(callMock).toHaveBeenCalledTimes(2)
      unmount()
    } finally {
      setActiveRemoteTransport(null)
      setTransport(originalTransport)
      restoreRoute()
    }
  })
})

it("lists Host recoveries for paired clients without a local conversation mirror", async () => {
  const restore = __setInboxWriteRouteDepsForTests({
    isRemoteHostActive: () => true,
    activeHostFeatureManifest: () =>
      ({
        schemaVersion: 1,
        features: {
          "connectors.inbox-relay": {
            version: 1,
            operations: ["connector_inbound_recovery_resolve"],
          },
        },
      }) as never,
  })
  const originalTransport = transport
  const call = jest.fn(async (command: string) =>
    command === "connector_inbound_recovery_get"
      ? { jobs: [{ id: "j", conversationKey: "room", sourceMessageId: "source", updatedAt: 2 }] }
      : { items: [] }
  )
  try {
    setTransport({
      kind: "companion",
      call,
      subscribe: () => () => {},
      subscribeConnectionState: () => () => {},
      connectionState: () => "online",
    } as never)
    const { result, unmount } = renderHook(() => usePersonalResponsibilities())
    await waitFor(() =>
      expect(result.current.items).toEqual([
        expect.objectContaining({ id: "recovery:j", title: "room" }),
      ])
    )
    expect(call).toHaveBeenCalledWith("connector_inbound_recovery_get", { all: true })
    unmount()
  } finally {
    restore()
    setTransport(originalTransport)
  }
})
