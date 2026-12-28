/** @jest-environment jsdom */

import type { ChatSession } from "@cognia/agent-config-types"
import { validateThreadHandoffRefs } from "@cognia/agent-config-types/thread-handoff"

import "fake-indexeddb/auto"
import { getDb } from "@/lib/db/schema"
import { offerThreadHandoff } from "./service"
import {
  buildThreadHandoffOffer,
  recoverThreadHandoffOffer,
  retryThreadHandoff,
  settleUnconfirmedWithdrawals,
  startRemoteThreadHandoff,
  startThreadHandoff,
  withdrawThreadHandoff,
} from "./orchestrator"
import type { ThreadHandoffTicket } from "@cognia/agent-config-types/thread-handoff"

const session: ChatSession = {
  id: "session-1",
  title: "Portable session",
  projectId: "workspace-1",
  providerOverride: "anthropic",
  model: "claude-sonnet",
  engineSession: { engine: "claude-agent-sdk", nativeId: "native-session" },
  permissionMode: "default",
  workingDir: "/Users/alice/private/project",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
}

describe("buildThreadHandoffOffer", () => {
  it.each([
    [{ kind: "subscription-vault", providerId: "provider" }, "subscription-vault:provider"],
    [{ kind: "secret-store", secretId: "secret" }, "secret-store:secret"],
    [{ kind: "env", var: "API_KEY" }, "env:API_KEY"],
  ])(
    "preserves required credential references without transporting secrets: %s",
    async (credentialProfileRef, expected) => {
      const frame = await buildThreadHandoffOffer(
        {
          ...session,
          createdAt: undefined,
          updatedAt: undefined,
          providerOverride: "alias",
          systemPrompt: "Follow project rules",
          characterId: "character",
        } as never,
        { hostRef: "cloud", kind: "cloud" },
        1000,
        {
          messages: [
            { id: "sys", role: "system", parts: [{ type: "text", text: "Rules" }] },
          ] as never,
          deployments: [
            {
              id: "deployment",
              legacyProviderId: "alias",
              providerRef: "provider",
              credentialProfileRef,
              models: [],
            },
          ] as never,
        }
      )
      expect(frame.ticket.requirements.credentialProfileRefs).toEqual([expected])
      expect(frame.ticket.continuation).toMatchObject({
        systemPrompt: "Follow project rules",
        characterId: "character",
        seedTranscript: "System: Rules",
      })
      expect(frame.envelope.header.createdAt).toBe(new Date(1000).toISOString())
    }
  )

  it("selects model deployment when there is no provider override", async () => {
    const frame = await buildThreadHandoffOffer(
      { ...session, providerOverride: undefined },
      { hostRef: "phone", kind: "mobile" },
      1000,
      {
        messages: [],
        deployments: [
          { id: "d", providerRef: "p", models: [{ id: "different", upstreamId: session.model }] },
        ] as never,
      }
    )
    expect(frame.ticket.requirements.providerRefs).toEqual(["p", "d"])
  })

  it("refuses unsupported content instead of silently dropping it", async () => {
    await expect(
      buildThreadHandoffOffer(session, { hostRef: "phone", kind: "mobile" }, 1000, {
        deployments: [],
        messages: [
          { id: "u", role: "user", parts: [{ type: "custom-widget", payload: "important" }] },
        ] as never,
      })
    ).rejects.toThrow("thread_handoff_unsupported_content:turns[0].parts[0]")
  })
  it("preserves reasoning and completed tool results without promising native resume", async () => {
    const frame = await buildThreadHandoffOffer(
      session,
      { hostRef: "phone-1", kind: "mobile" },
      1000,
      {
        ticketId: "structured",
        deployments: [],
        messages: [
          {
            id: "a",
            role: "assistant",
            parts: [
              { type: "reasoning", text: "Reasoning" },
              { type: "text", text: "Result" },
              {
                type: "dynamic-tool",
                toolCallId: "call",
                toolName: "search",
                input: { query: "x" },
                output: "found",
                state: "output-available",
              },
            ],
          },
        ] as never,
      }
    )
    expect(frame.envelope.turns[0]).toMatchObject({
      reasoning: "Reasoning",
      toolCalls: [{ callId: "call", resultText: "found", status: "completed" }],
    })
    expect(frame.ticket.continuation.fidelity).toBe("contextual")
    expect(frame.ticket.continuation.sdkSessionId).toBeUndefined()
  })

  it("refuses a private portable copy of a server-authoritative shared conversation", async () => {
    await expect(
      buildThreadHandoffOffer(
        { ...session, collaboration: { sharedSessionId: "shared" } } as never,
        { hostRef: "phone-1", kind: "mobile" },
        1000,
        { deployments: [], messages: [] }
      )
    ).rejects.toThrow("thread_handoff_shared_session_requires_executor_transfer")
  })

  it("projects a canonical, path-free ticket with provider and credential requirements", async () => {
    const frame = await buildThreadHandoffOffer(
      session,
      { hostRef: "phone-1", kind: "mobile", label: "Phone" },
      1_700_000_002_000,
      {
        ticketId: "ticket-1",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Hello" }] },
          { id: "a1", role: "assistant", parts: [{ type: "text", text: "Hi" }] },
        ] as never,
        deployments: [
          {
            id: "anthropic",
            providerRef: "provider-anthropic",
            endpoint: "https://api.anthropic.com",
            transportProfileRef: "transport-anthropic",
            legacyProviderId: "anthropic",
            credentialProfileRef: {
              kind: "legacy-provider-settings",
              providerId: "anthropic",
            },
            models: [{ id: "claude-sonnet" }],
          },
        ],
      }
    )

    expect(frame.ticket.requirements).toMatchObject({
      capabilities: ["thread-handoff-v1", "thread-handoff-structured-v1"],
      providerRefs: ["provider-anthropic", "anthropic"],
      models: ["claude-sonnet"],
      credentialProfileRefs: ["legacy-provider-settings:anthropic"],
    })
    expect(frame.envelope.turns.map((turn) => turn.text)).toEqual(["Hello", "Hi"])
    expect(frame.ticket.continuation.sequenceDigest).toBe(frame.envelope.header.sequenceDigest)
    expect(validateThreadHandoffRefs(frame.ticket)).toEqual([])
    expect(JSON.stringify(frame)).not.toContain(session.workingDir)
  })

  it("requires no provider when the session pinned neither a model nor an override", async () => {
    // `upstreamId` / `canonicalModelRef` are optional, so an unset
    // `session.model` used to `.includes(undefined)` its way into the first
    // deployment missing either — and the ticket then demanded a provider and
    // credential this session never used, which the target refuses.
    const unpinned: ChatSession = {
      ...session,
      model: undefined,
      providerOverride: undefined,
    }
    const frame = await buildThreadHandoffOffer(
      unpinned,
      { hostRef: "phone-1", kind: "mobile", label: "Phone" },
      1_700_000_002_000,
      {
        ticketId: "ticket-2",
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Hello" }] }] as never,
        deployments: [
          {
            id: "anthropic",
            providerRef: "provider-anthropic",
            endpoint: "https://api.anthropic.com",
            transportProfileRef: "transport-anthropic",
            legacyProviderId: "anthropic",
            credentialProfileRef: {
              kind: "legacy-provider-settings",
              providerId: "anthropic",
            },
            // No `upstreamId`, no `canonicalModelRef` — the shape that matched.
            models: [{ id: "claude-sonnet" }],
          },
        ],
      }
    )

    expect(frame.ticket.requirements.providerRefs).toEqual([])
    expect(frame.ticket.requirements.credentialProfileRefs).toEqual([])
    expect(frame.ticket.requirements.models).toEqual([])
  })

  it("honors explicit providerOverride when another deployment exposes the same model name (F08)", async () => {
    const pinned = {
      ...session,
      providerOverride: "anthropic",
      model: "claude-sonnet",
    }
    const frame = await buildThreadHandoffOffer(
      pinned,
      { hostRef: "phone-1", kind: "mobile", label: "Phone" },
      1_700_000_002_500,
      {
        ticketId: "ticket-f08",
        messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Hi" }] }] as never,
        deployments: [
          {
            id: "openrouter",
            providerRef: "provider-openrouter",
            endpoint: "https://openrouter.ai",
            transportProfileRef: "transport-openrouter",
            legacyProviderId: "openrouter",
            credentialProfileRef: {
              kind: "legacy-provider-settings",
              providerId: "openrouter",
            },
            models: [{ id: "claude-sonnet" }],
          },
          {
            id: "anthropic",
            providerRef: "provider-anthropic",
            endpoint: "https://api.anthropic.com",
            transportProfileRef: "transport-anthropic",
            legacyProviderId: "anthropic",
            credentialProfileRef: {
              kind: "legacy-provider-settings",
              providerId: "anthropic",
            },
            models: [{ id: "claude-sonnet" }],
          },
        ],
      }
    )
    expect(frame.ticket.requirements.providerRefs).toEqual(["provider-anthropic", "anthropic"])
    expect(frame.ticket.requirements.credentialProfileRefs).toEqual([
      "legacy-provider-settings:anthropic",
    ])
  })

  it("carries portable historicalState (tasks, plans, goals, checkpoints) while stripping permissions (F09)", async () => {
    const richSession = {
      ...session,
      importCanonicalState: {
        tasks: [{ taskId: "t-1", description: "Verify build", status: "completed" as const }],
        checkpoints: [{ checkpointId: "cp-1", label: "pre-release" }] as never,
        permissions: [
          {
            requestId: "req-p-1",
            toolName: "Bash",
            decision: "allow" as const,
          },
        ],
      },
    } as typeof session
    const frame = await buildThreadHandoffOffer(
      richSession,
      { hostRef: "phone-1", kind: "mobile", label: "Phone" },
      1_700_000_003_000,
      {
        ticketId: "ticket-f09",
        messages: [
          { id: "u1", role: "user", parts: [{ type: "text", text: "Continue" }] },
        ] as never,
        deployments: [],
        goals: [
          {
            id: "g-1",
            sessionId: session.id,
            rawObjective: "secret raw",
            safeObjective: "Ship v2 safely",
            status: "active",
            createdAt: 100,
            updatedAt: 200,
          } as never,
        ],
        plans: [
          {
            id: "plan-1",
            sessionId: session.id,
            title: "Rollout",
            status: "executing",
            steps: [{ id: "s1", title: "Run checks" }],
            createdAt: 100,
            updatedAt: 200,
          } as never,
        ],
      }
    )
    expect(frame.envelope.tasks).toEqual([
      { taskId: "t-1", description: "Verify build", status: "completed" },
    ])
    expect(frame.envelope.checkpoints).toEqual([{ checkpointId: "cp-1", label: "pre-release" }])
    expect(frame.envelope.goals).toEqual([
      expect.objectContaining({ goalId: "g-1", description: "Ship v2 safely", status: "active" }),
    ])
    expect(frame.envelope.plans).toEqual([
      expect.objectContaining({ planId: "plan-1", title: "Rollout", steps: ["Run checks"] }),
    ])
    expect(frame.envelope.permissions).toBeUndefined()
  })

  it("rejects freezing source if messages or transcriptRevision changed after snapshot (A09)", async () => {
    const db = getDb()
    await db.sessions.put({ ...session, id: "s-race", transcriptRevision: 1 } as never)
    await db.messages.put({
      id: "m-1",
      sessionId: "s-race",
      role: "user",
      parts: [{ type: "text", text: "first" }],
      createdAt: 10,
    } as never)
    const frame = await buildThreadHandoffOffer(
      { ...session, id: "s-race", transcriptRevision: 1 },
      { hostRef: "phone-1", kind: "mobile", label: "Phone" },
      1_700_000_004_000,
      { ticketId: "ticket-a09", deployments: [] }
    )
    // Simulate a message written between snapshot and freeze.
    await db.messages.put({
      id: "m-2",
      sessionId: "s-race",
      role: "user",
      parts: [{ type: "text", text: "concurrent write" }],
      createdAt: 20,
    } as never)
    const { offerThreadHandoff } = await import("./service")
    await expect(
      offerThreadHandoff(frame.ticket, 1_700_000_004_100, frame.snapshotGuard)
    ).rejects.toThrow("thread_handoff_source_transcript_changed")
    expect((await db.sessions.get("s-race"))?.handoffLock).toBeUndefined()
  })

  it("rejects recovery unless the persisted source ticket is frozen and owns the session lock", async () => {
    await expect(
      recoverThreadHandoffOffer(session, {
        ticketVersion: 1,
        ticketId: "ticket-1",
        state: "preparing",
        role: "source",
        source: {
          hostRef: "local",
          kind: "desktop",
          sessionId: session.id,
          title: session.title,
          messageCount: 0,
        },
        target: { hostRef: "phone-1", kind: "mobile", label: "Phone" },
        transport: "companion",
        project: {},
        requirements: {
          capabilities: ["thread-handoff-v1", "thread-handoff-structured-v1"],
          hostOperations: [],
          providerRefs: [],
          models: [],
          credentialProfileRefs: [],
          minProtocolVersion: 1,
        },
        continuation: {
          sourceRuntime: "cognia",
          fidelity: "structured",
          sequenceDigest: "digest",
        },
        attachments: [],
        pendingApprovals: [],
        history: [],
        createdAt: 1,
        updatedAt: 1,
        expiresAt: 2,
      })
    ).rejects.toThrow("thread_handoff_offer_not_recoverable")
  })
})

describe("remote Host handoff carrier", () => {
  beforeEach(async () => {
    await getDb().threadHandoffTickets.clear()
    await getDb().sessions.clear()
    await getDb().messages.clear()
  })

  it("commits source first and retries only the target unlock after its response fails", async () => {
    const localSession = { id: "source", title: "Remote handoff", createdAt: 1, updatedAt: 1 }
    await getDb().sessions.put(localSession)
    await getDb().messages.put({
      id: "m",
      sessionId: "source",
      role: "user",
      parts: [{ type: "text", text: "Hello" }],
      createdAt: 1,
    })
    let remoteTicket:
      import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket | null = null
    let failCommit = true
    const calls: string[] = []
    const call = jest.fn(async (name: string, args?: Record<string, unknown>) => {
      calls.push(name)
      if (name === "thread_handoff_preflight")
        return { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 }
      if (name === "host_admin_lease_issue") return { token: "lease" }
      if (name === "thread_handoff_accept") {
        remoteTicket = {
          ...(args!
            .ticket as import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket),
          state: "accepted",
        }
        return {
          ticket: remoteTicket,
          proof: {
            ticketId: remoteTicket.ticketId,
            state: "accepted",
            targetHostRef: remoteTicket.target.hostRef,
            targetSessionId: remoteTicket.target.sessionId,
            sequenceDigest: remoteTicket.continuation.sequenceDigest,
          },
        }
      }
      if (name === "thread_handoff_commit") {
        expect((await getDb().sessions.get("source"))?.handoffLock?.state).toBe("committed")
        if (failCommit) {
          failCommit = false
          throw new Error("response lost")
        }
        return { ticket: { ...remoteTicket, state: "committed" }, proof: { state: "committed" } }
      }
      if (name === "thread_handoff_status") return remoteTicket
      throw new Error(`Unexpected ${name}`)
    })
    const close = jest.fn()
    const openTarget = jest.fn(async () => ({
      host: {},
      transport: { call, subscribe: () => () => {} },
      close,
    })) as never
    const target = { hostRef: "cloud", kind: "cloud" as const }
    await expect(
      startRemoteThreadHandoff(localSession, target, 100, { openTarget })
    ).rejects.toThrow("response lost")
    const frozen = (await getDb().sessions.get("source"))!
    const result = await startRemoteThreadHandoff(frozen, target, 200, { openTarget })
    expect(result.state).toBe("committed")
    expect(calls.filter((name) => name === "thread_handoff_accept")).toHaveLength(1)
    expect(calls.filter((name) => name === "thread_handoff_preflight")).toHaveLength(1)
    expect(close).toHaveBeenCalledTimes(2)
  })
})

describe("continuing with the code on an always-on host (ADR-0224 A11b)", () => {
  beforeEach(async () => {
    await getDb().threadHandoffTickets.clear()
    await getDb().sessions.clear()
    await getDb().messages.clear()
  })

  it("names the checkout in the offer and reuses the caller's admin lease", async () => {
    const localSession = { id: "source", title: "With code", createdAt: 1, updatedAt: 1 }
    await getDb().sessions.put(localSession)
    const calls: string[] = []
    let accepted: import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket | null =
      null
    const leases: unknown[] = []
    const call = jest.fn(async (name: string, args?: Record<string, unknown>) => {
      calls.push(name)
      if (name === "thread_handoff_preflight")
        return { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 }
      if (name === "thread_handoff_accept") {
        leases.push(args!.adminLease)
        accepted = {
          ...(args!
            .ticket as import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket),
          state: "accepted",
        }
        return {
          ticket: accepted,
          proof: {
            ticketId: accepted.ticketId,
            state: "accepted",
            targetHostRef: accepted.target.hostRef,
            targetSessionId: accepted.target.sessionId,
            sequenceDigest: accepted.continuation.sequenceDigest,
          },
        }
      }
      if (name === "thread_handoff_commit") {
        leases.push(args!.adminLease)
        return { ticket: { ...accepted, state: "committed" }, proof: { state: "committed" } }
      }
      throw new Error(`Unexpected ${name}`)
    })
    const openTarget = jest.fn(async () => ({
      host: {},
      transport: { call, subscribe: () => () => {} },
      close: jest.fn(),
    })) as never
    const checkoutId = "0190e0e0-1111-7222-8333-444455556666"
    const result = await startRemoteThreadHandoff(
      localSession,
      { hostRef: "always-on", kind: "desktop" },
      100,
      { openTarget, codeCheckout: { checkoutId }, adminLease: "lease-from-handover" }
    )
    expect(result.state).toBe("committed")
    expect(result.project.codeCheckout).toEqual({ checkoutId })
    expect(accepted!.project.codeCheckout).toEqual({ checkoutId })
    expect(calls).not.toContain("host_admin_lease_issue")
    expect(leases).toEqual(["lease-from-handover", "lease-from-handover"])
  })

  it("names the Host's workspace and the environment settled with the person (ADR-0281)", async () => {
    const local = { ...session, environment: { kind: "environment", environmentId: "local" } }
    const target = { hostRef: "always-on", kind: "desktop" } as const
    const settled = await buildThreadHandoffOffer(local as ChatSession, target, 1000, {
      messages: [],
      workspace: {
        projectId: "workspace-on-host",
        environment: { kind: "environment", environmentId: "hosted" },
      },
    })
    expect(settled.ticket.project).toMatchObject({
      sourceProjectId: "workspace-1",
      workspaceRef: "workspace-on-host",
      environment: { kind: "environment", environmentId: "hosted" },
    })

    const byDefault = await buildThreadHandoffOffer(local as ChatSession, target, 1000, {
      messages: [],
      workspace: { projectId: "workspace-on-host" },
    })
    expect(byDefault.ticket.project).not.toHaveProperty("environment")
  })

  it("carries this device's own choice to a phone that mirrors it", async () => {
    const environment = { kind: "none" } as const
    const frame = await buildThreadHandoffOffer(
      { ...session, environment } as ChatSession,
      { hostRef: "phone", kind: "mobile" },
      1000,
      { messages: [] }
    )
    expect(frame.ticket.project).toMatchObject({ workspaceRef: "workspace-1", environment })
  })
})

describe("remote Host recovery failures", () => {
  beforeEach(async () => {
    await getDb().threadHandoffTickets.clear()
    await getDb().sessions.clear()
    await getDb().messages.clear()
  })

  it("durably queues mobile offers and can rebuild a failed delivery while frozen", async () => {
    const localSession = { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 }
    await getDb().sessions.put(localSession)
    const frozen = await startThreadHandoff(localSession, { hostRef: "phone", kind: "mobile" })
    expect(frozen.state).toBe("frozen")
    await expect(
      recoverThreadHandoffOffer((await getDb().sessions.get("source"))!, frozen)
    ).resolves.toBeUndefined()
    await getDb().messages.put({
      id: "changed",
      sessionId: "source",
      role: "user",
      parts: [{ type: "text", text: "changed" }],
      createdAt: 1,
    })
    await expect(
      recoverThreadHandoffOffer((await getDb().sessions.get("source"))!, frozen)
    ).rejects.toThrow("source_digest_changed")
    await expect(recoverThreadHandoffOffer(localSession, frozen)).rejects.toThrow(
      "offer_not_recoverable"
    )
  })

  it("checks a mobile handoff target's reported Minimal support before freezing", async () => {
    const local = {
      ...session,
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      engineMode: "minimal",
    } as const
    const target = { hostRef: "phone-minimal", kind: "mobile" } as const
    await getDb().sessions.put(local)
    const { addPairedDevice } = await import("@/lib/db/paired-devices")
    await addPairedDevice({
      deviceId: target.hostRef,
      label: "Phone",
      platform: "ios",
      pubkey: "fixture",
      appVersion: "1",
    })
    const capabilities = ["thread-handoff-v1", "thread-handoff-structured-v1"]
    await getDb().pairedDevices.update(target.hostRef, { capabilities })
    await expect(startThreadHandoff(local, target)).rejects.toThrow(
      "thread_handoff_ai_sdk_minimal_unsupported"
    )
    expect((await getDb().sessions.get(local.id))?.handoffLock).toBeUndefined()
    await getDb().pairedDevices.update(target.hostRef, {
      capabilities: [...capabilities, "ai-sdk-minimal-v1"],
    })
    await expect(startThreadHandoff(local, target)).resolves.toMatchObject({
      state: "frozen",
      continuation: { engineMode: "minimal" },
    })
  })

  it("does not freeze a minimal thread when the destination cannot read its mode", async () => {
    const local = {
      ...session,
      runtimeRef: { kind: "builtin", engine: "ai-sdk" },
      engineMode: "minimal",
    } as const
    await getDb().sessions.put(local)
    const call = jest.fn()
    await expect(
      startRemoteThreadHandoff(local, { hostRef: "old", kind: "cloud" }, 100, {
        openTarget: jest
          .fn()
          .mockResolvedValue({ host: {}, transport: { call }, close: jest.fn() }),
      })
    ).rejects.toThrow("thread_handoff_ai_sdk_minimal_unsupported")
    expect(call).not.toHaveBeenCalled()
    expect((await getDb().sessions.get(local.id))?.handoffLock).toBeUndefined()
  })

  it("rejects shared sessions before opening a remote connection", async () => {
    const openTarget = jest.fn()
    await expect(
      startRemoteThreadHandoff(
        { ...session, collaboration: {} } as never,
        { hostRef: "cloud", kind: "cloud" },
        100,
        { openTarget }
      )
    ).rejects.toThrow("shared_session_requires_executor_transfer")
    expect(openTarget).not.toHaveBeenCalled()
  })

  it.each(["committed"])("does not import over a target in %s state", async (state) => {
    const localSession = { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 }
    await getDb().sessions.put(localSession)
    const frame = await buildThreadHandoffOffer(
      localSession,
      { hostRef: "cloud", kind: "cloud" },
      Date.now()
    )
    const frozen = await offerThreadHandoff(frame.ticket)
    const call = jest.fn().mockResolvedValue({ ...frozen, role: "target", state })
    const close = jest.fn()
    const openTarget = jest.fn(async () => ({
      host: {},
      transport: { call, subscribe: () => () => {} },
      close,
    })) as never
    await expect(
      startRemoteThreadHandoff((await getDb().sessions.get("source"))!, frozen.target, Date.now(), {
        openTarget,
      })
    ).rejects.toThrow("target_not_recoverable")
    expect(call.mock.calls.map(([name]) => name)).toEqual(["thread_handoff_status"])
    expect(close).toHaveBeenCalledTimes(1)
    expect((await getDb().sessions.get("source"))?.handoffLock?.state).toBe("frozen")
  })

  it("rejects a changed transcript when retrying before acceptance", async () => {
    const localSession = { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 }
    await getDb().sessions.put(localSession)
    const frame = await buildThreadHandoffOffer(
      localSession,
      { hostRef: "cloud", kind: "cloud" },
      Date.now()
    )
    const frozen = await offerThreadHandoff(frame.ticket)
    await getDb().messages.put({
      id: "unexpected",
      sessionId: "source",
      role: "user",
      parts: [{ type: "text", text: "unexpected external write" }],
      createdAt: 1,
    })
    const call = jest.fn().mockResolvedValue(null)
    const openTarget = jest.fn(async () => ({
      host: {},
      transport: { call, subscribe: () => () => {} },
      close: jest.fn(),
    })) as never
    await expect(
      startRemoteThreadHandoff((await getDb().sessions.get("source"))!, frozen.target, Date.now(), {
        openTarget,
      })
    ).rejects.toThrow("source_digest_changed")
    expect(call).toHaveBeenCalledTimes(1)
  })

  /** A remote Host holding one ticket, answering as `dispatchThreadHandoffCommand` does. */
  function remoteHost(overrides: Record<string, (args: Record<string, unknown>) => unknown> = {}) {
    const held: { ticket: ThreadHandoffTicket | null } = { ticket: null }
    const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
      thread_handoff_preflight: () => ({
        ok: true,
        blockers: [],
        achievableFidelity: "contextual",
        checkedAt: 1,
      }),
      host_admin_lease_issue: () => ({ token: "lease" }),
      thread_handoff_status: () => held.ticket,
      thread_handoff_accept: (args) => {
        const offered = args.ticket as ThreadHandoffTicket
        held.ticket = { ...offered, state: "accepted" }
        return {
          ticket: held.ticket,
          proof: {
            ticketId: offered.ticketId,
            state: "accepted",
            targetHostRef: offered.target.hostRef,
            targetSessionId: offered.target.sessionId,
            sequenceDigest: offered.continuation.sequenceDigest,
          },
        }
      },
      thread_handoff_abort: () => {
        held.ticket = { ...held.ticket!, state: "aborted" }
        return held.ticket
      },
      thread_handoff_commit: () => {
        held.ticket = { ...held.ticket!, state: "committed" }
        return { ticket: held.ticket, proof: { state: "committed" } }
      },
      ...overrides,
    }
    const calls: string[] = []
    const call = jest.fn(async (name: string, args: Record<string, unknown> = {}) => {
      calls.push(name)
      return answers[name]!(args)
    })
    const close = jest.fn()
    const openTarget = jest.fn(async () => ({
      host: {},
      transport: { call, subscribe: () => () => {} },
      close,
    })) as never
    return { held, call, calls, close, openTarget }
  }
  const cloud = { hostRef: "cloud", kind: "cloud" } as const
  const phone = { hostRef: "phone", kind: "mobile" } as const
  const thread = { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 }
  const stored = async () => (await getDb().sessions.get("source"))!
  const sourceTicket = async (ticketId: string) =>
    (await getDb().threadHandoffTickets.get([ticketId, "source"]))!

  it("freezes nothing when the destination refuses what it was offered", async () => {
    await getDb().sessions.put(thread)
    const preflight = {
      ok: false,
      blockers: [{ kind: "credential-missing", severity: "blocking", ref: "profile" }],
      achievableFidelity: "contextual",
      checkedAt: 1,
    }
    const remote = remoteHost({ thread_handoff_preflight: () => preflight })
    await expect(
      startRemoteThreadHandoff(thread, cloud, 100, { openTarget: remote.openTarget })
    ).rejects.toMatchObject({ message: "thread_handoff_preflight_blocked", preflight })
    expect((await stored()).handoffLock).toBeUndefined()
    expect(await getDb().threadHandoffTickets.count()).toBe(0)
    expect(remote.calls).toEqual(["thread_handoff_preflight"])
    expect(remote.close).toHaveBeenCalledTimes(1)
  })

  it("freezes nothing when the destination's owner does not consent", async () => {
    await getDb().sessions.put(thread)
    const remote = remoteHost({
      host_admin_lease_issue: () => {
        throw new Error("REMOTE_CONSENT_REQUIRED (code A1B2)")
      },
    })
    await expect(
      startRemoteThreadHandoff(thread, cloud, 100, { openTarget: remote.openTarget })
    ).rejects.toThrow("REMOTE_CONSENT_REQUIRED")
    expect((await stored()).handoffLock).toBeUndefined()
  })

  it("checks again when the conversation moved on while the destination was asked", async () => {
    await getDb().sessions.put(thread)
    let checks = 0
    const remote = remoteHost({
      thread_handoff_preflight: () => {
        checks += 1
        return { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 }
      },
      host_admin_lease_issue: async () => {
        await getDb().messages.put({
          id: "typed-meanwhile",
          sessionId: "source",
          role: "user",
          parts: [{ type: "text", text: "one more thing" }],
          createdAt: 2,
        })
        return { token: "lease" }
      },
    })
    await expect(
      startRemoteThreadHandoff(thread, cloud, 100, { openTarget: remote.openTarget })
    ).resolves.toMatchObject({ state: "committed", source: { messageCount: 1 } })
    expect(checks).toBe(2)
    // One consent covers both attempts.
    expect(remote.calls.filter((name) => name === "host_admin_lease_issue")).toHaveLength(1)
  })

  describe("a handoff that was never taken over (H02)", () => {
    const interrupted = async (answer: () => unknown) => {
      await getDb().sessions.put(thread)
      const remote = remoteHost()
      const accept = remote.call.getMockImplementation()!
      remote.call.mockImplementation(async (name, args) =>
        name === "thread_handoff_accept" ? answer() : accept(name, args)
      )
      await startRemoteThreadHandoff(thread, cloud, 100, {
        openTarget: remote.openTarget,
      }).catch(() => undefined)
      remote.call.mockImplementation(accept)
      const session = await stored()
      expect(session.handoffLock?.state).toBe("frozen")
      return { remote, ticketId: session.handoffLock!.ticketId }
    }
    const lost = () => {
      throw new Error("link dropped")
    }

    it("is taken back when the target never received it", async () => {
      const { remote, ticketId } = await interrupted(lost)
      await withdrawThreadHandoff(ticketId, { openTarget: remote.openTarget })
      expect((await stored()).handoffLock).toBeUndefined()
      expect((await sourceTicket(ticketId)).history.at(-1)).toMatchObject({
        state: "aborted",
        note: "not-accepted",
      })
      expect(remote.calls).not.toContain("thread_handoff_abort")
    })

    it("closes the target's side first when it had begun", async () => {
      const { remote, ticketId } = await interrupted(lost)
      remote.held.ticket = {
        ...(await sourceTicket(ticketId)),
        role: "target",
        state: "preparing",
      }
      await withdrawThreadHandoff(ticketId, { openTarget: remote.openTarget })
      expect(remote.call).toHaveBeenCalledWith("thread_handoff_abort", {
        ticketId,
        role: "target",
        peerDisposition: "not-accepted",
      })
      expect(remote.held.ticket.state).toBe("aborted")
      expect((await stored()).handoffLock).toBeUndefined()
    })

    it("has the accepted copy deleted before this one is writable", async () => {
      const { remote, ticketId } = await interrupted(lost)
      remote.held.ticket = {
        ...(await sourceTicket(ticketId)),
        role: "target",
        state: "accepted",
      }
      const abort = jest.fn(async () => {
        expect((await stored()).handoffLock?.state).toBe("frozen")
        return { ...remote.held.ticket!, state: "aborted" }
      })
      const answer = remote.call.getMockImplementation()!
      remote.call.mockImplementation(async (name, args) =>
        name === "thread_handoff_abort" ? abort() : answer(name, args)
      )
      await withdrawThreadHandoff(ticketId, { openTarget: remote.openTarget })
      expect(abort).toHaveBeenCalledTimes(1)
      expect((await sourceTicket(ticketId)).history.at(-1)?.note).toBe("deleted")
      expect((await stored()).handoffLock).toBeUndefined()
    })

    it("asks the person when the target cannot be reached, and cleans up later", async () => {
      const { remote, ticketId } = await interrupted(lost)
      const away = jest.fn().mockRejectedValue(new Error("offline")) as never
      await expect(withdrawThreadHandoff(ticketId, { openTarget: away })).rejects.toThrow(
        "thread_handoff_target_unconfirmed"
      )
      expect((await stored()).handoffLock?.state).toBe("frozen")

      const now = Date.now()
      await withdrawThreadHandoff(ticketId, { openTarget: away, unconfirmed: true, now })
      expect((await stored()).handoffLock).toBeUndefined()

      // It had accepted after all. Its copy cannot be unlocked any more, and it
      // is removed as soon as the Host answers.
      remote.held.ticket = {
        ...(await sourceTicket(ticketId)),
        role: "target",
        state: "accepted",
      }
      expect(await settleUnconfirmedWithdrawals(now, away)).toBe(0)
      expect(await settleUnconfirmedWithdrawals(now, remote.openTarget)).toBe(1)
      expect(remote.held.ticket.state).toBe("aborted")
      expect(await settleUnconfirmedWithdrawals(now, remote.openTarget)).toBe(0)
    })

    it("does not take back what the target already owns", async () => {
      await getDb().sessions.put(thread)
      const remote = remoteHost()
      const moved = await startRemoteThreadHandoff(thread, cloud, 100, {
        openTarget: remote.openTarget,
      })
      await expect(
        withdrawThreadHandoff(moved.ticketId, { openTarget: remote.openTarget, unconfirmed: true })
      ).rejects.toThrow("thread_handoff_already_moved")
      expect((await stored()).handoffLock?.state).toBe("committed")
    })

    it("removes the target's copy when the person took it back while it was accepting", async () => {
      await getDb().sessions.put(thread)
      const remote = remoteHost()
      const answer = remote.call.getMockImplementation()!
      remote.call.mockImplementation(async (name, args) => {
        const reply = await answer(name, args)
        if (name === "thread_handoff_accept") {
          const { ticketId } = (args as { ticket: ThreadHandoffTicket }).ticket
          await withdrawThreadHandoff(ticketId, {
            openTarget: jest.fn().mockRejectedValue(new Error("busy")) as never,
            unconfirmed: true,
          })
        }
        return reply
      })
      await expect(
        startRemoteThreadHandoff(thread, cloud, 100, { openTarget: remote.openTarget })
      ).rejects.toThrow("cannot transition thread handoff from aborted")
      expect(remote.held.ticket?.state).toBe("aborted")
      expect((await stored()).handoffLock).toBeUndefined()
    })

    it.each([
      ["past its deadline", 100 + 31 * 60_000, null],
      ["closed at the target", 200, "aborted"],
    ] as const)("is offered again under a new ticket when it is %s", async (_why, now, state) => {
      const { remote, ticketId } = await interrupted(lost)
      remote.held.ticket = state
        ? { ...(await sourceTicket(ticketId)), role: "target", state }
        : null
      const moved = await startRemoteThreadHandoff(await stored(), cloud, now, {
        openTarget: remote.openTarget,
      })
      expect(moved).toMatchObject({ state: "committed" })
      expect(moved.ticketId).not.toBe(ticketId)
      expect((await sourceTicket(ticketId)).state).toBe("aborted")
      expect((await stored()).handoffLock).toMatchObject({
        ticketId: moved.ticketId,
        state: "committed",
      })
    })

    it("keeps the checkout, workspace and environment of the first ticket", async () => {
      const inWorkspace = { ...thread, projectId: "local-workspace" }
      await getDb().sessions.put(inWorkspace)
      const remote = remoteHost()
      const answer = remote.call.getMockImplementation()!
      remote.call.mockImplementation(async (name, args) =>
        name === "thread_handoff_accept" ? lost() : answer(name, args)
      )
      const codeCheckout = { checkoutId: "0190e0e0-1111-7222-8333-444455556666" }
      const workspace = {
        projectId: "workspace-on-host",
        environment: { kind: "environment", environmentId: "hosted" },
      } as const
      await expect(
        startRemoteThreadHandoff(inWorkspace, cloud, 100, {
          openTarget: remote.openTarget,
          codeCheckout,
          sourceWorkingDir: "/work/local",
          workspace,
        })
      ).rejects.toThrow("link dropped")
      remote.call.mockImplementation(answer)

      const moved = await startRemoteThreadHandoff(await stored(), cloud, 100 + 31 * 60_000, {
        openTarget: remote.openTarget,
      })
      const project = {
        workspaceRef: workspace.projectId,
        environment: workspace.environment,
        codeCheckout,
      }
      expect(remote.held.ticket!.project).toMatchObject(project)
      expect((await sourceTicket(moved.ticketId)).project).toMatchObject({
        ...project,
        sourceWorkingDir: "/work/local",
      })
    })

    it("offers a phone a new ticket once the old one can no longer be accepted", async () => {
      await getDb().sessions.put(thread)
      await getDb().hostDispatchQueue.clear()
      const first = await startThreadHandoff(thread, phone, 100)
      await retryThreadHandoff(await stored(), first, 200)
      // Still acceptable: the same offer, and the phone knows it by its ticket.
      expect((await stored()).handoffLock?.ticketId).toBe(first.ticketId)

      await retryThreadHandoff(await stored(), first, first.expiresAt)
      const lock = (await stored()).handoffLock!
      expect(lock.state).toBe("frozen")
      expect(lock.ticketId).not.toBe(first.ticketId)
      expect((await getDb().hostDispatchQueue.get(first.ticketId))?.status).toBe("cancelled")
      expect((await getDb().hostDispatchQueue.get(lock.ticketId))?.status).toBe("pending")
    })

    it("gives a phone's conversation back only on the person's word", async () => {
      await getDb().sessions.put(thread)
      const { ticketId } = await startThreadHandoff(thread, phone, 100)
      await expect(withdrawThreadHandoff(ticketId)).rejects.toThrow(
        "thread_handoff_target_unconfirmed"
      )
      await withdrawThreadHandoff(ticketId, { unconfirmed: true })
      expect((await stored()).handoffLock).toBeUndefined()
      expect((await getDb().hostDispatchQueue.get(ticketId))?.status).toBe("cancelled")
    })
  })

  it("reconciles an accepted target after a lost accept response without importing twice", async () => {
    const localSession = { id: "source", title: "Thread", createdAt: 1, updatedAt: 1 }
    await getDb().sessions.put(localSession)
    let remoteTicket:
      import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket | null = null
    const call = jest.fn(async (name: string, args?: Record<string, unknown>) => {
      if (name === "thread_handoff_preflight")
        return { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1 }
      if (name === "host_admin_lease_issue") return { token: "lease" }
      if (name === "thread_handoff_accept") {
        remoteTicket = {
          ...(args!
            .ticket as import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket),
          state: "accepted",
        }
        throw new Error("accept response lost")
      }
      if (name === "thread_handoff_status") return remoteTicket
      if (name === "thread_handoff_commit") return { proof: { state: "committed" } }
      throw new Error(name)
    })
    const openTarget = jest.fn(async () => ({
      host: {},
      transport: { call, subscribe: () => () => {} },
      close: jest.fn(),
    })) as never
    const target = { hostRef: "cloud", kind: "cloud" as const }
    await expect(
      startRemoteThreadHandoff(localSession, target, 100, { openTarget })
    ).rejects.toThrow("accept response lost")
    const source = (await getDb().sessions.get("source"))!
    expect(source.handoffLock?.state).toBe("frozen")
    await expect(
      startRemoteThreadHandoff(source, target, 200, { openTarget })
    ).resolves.toMatchObject({ state: "committed" })
    expect(call.mock.calls.filter(([name]) => name === "thread_handoff_accept")).toHaveLength(1)
  })

  it("refuses recovery to a different Host and always closes its isolated transport", async () => {
    const localSession = {
      id: "source",
      title: "Thread",
      createdAt: 1,
      updatedAt: 1,
      handoffLock: {
        ticketId: "missing",
        state: "frozen" as const,
        targetHostRef: "cloud-one",
        at: 1,
      },
    }
    const close = jest.fn()
    const openTarget = jest.fn(async () => ({
      host: {},
      transport: { call: jest.fn(), subscribe: () => () => {} },
      close,
    })) as never
    await expect(
      startRemoteThreadHandoff(localSession, { hostRef: "cloud-two", kind: "cloud" }, 100, {
        openTarget,
      })
    ).rejects.toThrow("thread_handoff_offer_not_recoverable")
    expect(close).toHaveBeenCalledTimes(1)
  })
})

it("keeps legacy connector provenance when preparing a canonical handoff offer", async () => {
  const binding = {
    platform: "lark" as const,
    adapterId: "handoff-adapter",
    conversationKey: "chat",
    conversationRef: { platform: "lark" as const, adapterId: "handoff-adapter" },
  }
  await getDb().adapterInstances.put({
    id: "handoff-adapter",
    type: "lark",
    settings: { connectedUser: { openId: "owner" } },
  } as never)
  const frame = await buildThreadHandoffOffer(
    { ...session, platformBinding: binding },
    { hostRef: "cloud", kind: "cloud" },
    1000,
    {
      messages: [
        {
          id: "old",
          role: "assistant",
          parts: [{ type: "text", text: "private" }],
          metadata: { createdAt: 10 },
        },
      ],
      deployments: [],
    }
  )
  expect(JSON.stringify(frame)).toContain('"personalMarks"')
  expect(JSON.stringify(frame)).toContain('"remoteUserId":"owner"')
})

it("excludes contextCleared turns from cross-host turns and seedTranscript (ADV01)", async () => {
  const frame = await buildThreadHandoffOffer(session, { hostRef: "phone", kind: "mobile" }, 1000, {
    goals: [],
    plans: [],
    deployments: [],
    messages: [
      {
        id: "old",
        role: "user",
        parts: [{ type: "text", text: "Retired fixture paragraph" }],
        metadata: { contextCleared: true },
      },
      {
        id: "new",
        role: "user",
        parts: [{ type: "text", text: "Current fixture paragraph" }],
      },
    ],
  })
  expect(frame.envelope.turns.map((turn) => turn.turnId)).toEqual(["new"])
  expect(frame.ticket.continuation.seedTranscript).toBe("User: Current fixture paragraph")
  expect(frame.ticket.source.messageCount).toBe(1)
})

it("requires support for minimal only when the source runs the AI SDK lane", async () => {
  for (const engine of ["ai-sdk", "claude-agent-sdk"] as const) {
    const frame = await buildThreadHandoffOffer(
      { ...session, runtimeRef: { kind: "builtin", engine }, engineMode: "minimal" },
      { hostRef: "target", kind: "cloud" },
      1000,
      { ticketId: "engine-minimal", messages: [], goals: [], plans: [], deployments: [] }
    )
    expect(frame.ticket.continuation.engineMode).toBe(engine === "ai-sdk" ? "minimal" : undefined)
    expect(frame.ticket.requirements.capabilities.includes("ai-sdk-minimal-v1")).toBe(
      engine === "ai-sdk"
    )
    expect(validateThreadHandoffRefs(frame.ticket)).toEqual([])
  }
})

it("preserves portable Codex/external engine selection and engineMode without leaking local IDs (O4)", async () => {
  const frame = await buildThreadHandoffOffer(
    {
      ...session,
      runtimeRef: { kind: "external", agentId: "codex-config" },
      engineMode: "pure",
      engineSession: { engine: "external", agentId: "codex-config", nativeId: "codex-thread" },
    },
    { hostRef: "phone", kind: "mobile" },
    1000,
    { ticketId: "engine-codex", messages: [], goals: [], plans: [], deployments: [] }
  )
  expect(frame.envelope.header.sourceRuntime).toBe("codex-app-server")
  expect(frame.envelope.header.runtimeBinding).toEqual({ presetId: "codex-app-server" })
  expect(frame.ticket.continuation).toMatchObject({
    sourceRuntime: "codex-app-server",
    runtimeKind: "external",
    runtimeFamily: "codex-app-server",
    engineMode: "pure",
    fidelity: "contextual",
  })
  expect(JSON.stringify(frame)).not.toContain("codex-config")
  expect(JSON.stringify(frame)).not.toContain("codex-thread")
  expect(validateThreadHandoffRefs(frame.ticket)).toEqual([])
})

it("keeps sourceWorkingDir on the source ticket while stripping it from wire target offers (L1)", async () => {
  const frame = await buildThreadHandoffOffer(
    session,
    { hostRef: "cloud-1", kind: "cloud" },
    1000,
    {
      ticketId: "anchored-root",
      messages: [],
      goals: [],
      plans: [],
      deployments: [],
      codeCheckout: { checkoutId: "0190e0e0-1111-7222-8333-444455556666" },
      sourceWorkingDir: "/Users/alice/original-repo",
    }
  )
  expect(frame.ticket.project.sourceWorkingDir).toBe("/Users/alice/original-repo")
  let sentTargetTicket: Record<string, unknown> | undefined
  await getDb().sessions.put(session)
  await startRemoteThreadHandoff(session, { hostRef: "cloud-1", kind: "cloud" }, 1000, {
    codeCheckout: { checkoutId: "0190e0e0-1111-7222-8333-444455556666" },
    sourceWorkingDir: "/Users/alice/original-repo",
    adminLease: "lease",
    openTarget: async () =>
      ({
        host: {},
        transport: {
          call: async (name: string, args: Record<string, unknown>) => {
            if (name === "thread_handoff_preflight") {
              sentTargetTicket = args.ticket as Record<string, unknown>
              return { ok: true, blockers: [], achievableFidelity: "contextual", checkedAt: 1001 }
            }
            if (name === "thread_handoff_accept") {
              const targetTicket =
                args.ticket as import("@cognia/agent-config-types/thread-handoff").ThreadHandoffTicket
              return {
                ticket: { ...targetTicket, state: "accepted" },
                proof: {
                  ticketId: targetTicket.ticketId,
                  state: "accepted",
                  targetHostRef: targetTicket.target.hostRef,
                  targetSessionId: targetTicket.target.sessionId,
                  sequenceDigest: targetTicket.continuation.sequenceDigest,
                },
              }
            }
            if (name === "thread_handoff_commit") return { ticket: { state: "committed" } }
            return null
          },
          subscribe: () => () => {},
        },
        close: () => {},
      }) as never,
  })
  expect(sentTargetTicket).toBeDefined()
  expect(JSON.stringify(sentTargetTicket)).not.toContain("/Users/alice/original-repo")
  const storedSource = await getDb().sessions.get(session.id)
  const sourceTicket = await getDb().threadHandoffTickets.get([
    storedSource!.handoffLock!.ticketId,
    "source",
  ])
  expect(sourceTicket?.project.sourceWorkingDir).toBe("/Users/alice/original-repo")
})
