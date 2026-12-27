/**
 * Tests for the PII-aware safeSendPrompt wrapper.
 *
 * We mock both `runAndCaptureAssistantReply` and `appendAudit` so the
 * tests stay in-process (no Dexie writes, no event subscription).
 */

import {
  GroundingGateBlocked,
  PiiGateBlocked,
  _resetSystemPromptPiiCacheForTest,
  hasNoLeakingPiiCached,
  isPiiSafeSendContent,
  safeSendPrompt,
} from "./safe-send-prompt"

jest.mock("@/lib/ai/agent/execution/run-and-capture", () => {
  return {
    __esModule: true,
    RunAndCaptureError: class RunAndCaptureError extends Error {},
    runAndCaptureAssistantReply: jest.fn(async () => ({
      text: "model reply",
      messageId: "msg-1",
    })),
  }
})

jest.mock("@/lib/connectors/audit", () => {
  return {
    __esModule: true,
    appendAudit: jest.fn(async () => undefined),
  }
})

jest.mock("@/lib/db/session-usage", () => {
  return {
    __esModule: true,
    recordConnectorUsage: jest.fn(async () => ({ messageId: "conn-row" })),
    swallowUsageWrite: jest.fn(),
  }
})

jest.mock("@/lib/task-workspace/client", () => ({
  __esModule: true,
  WorkspacePortLeaseError: jest.requireActual("@/lib/task-workspace/client")
    .WorkspacePortLeaseError,
  acquireWorkspaceBundle: jest.fn(),
  ensureSessionScratchWorkspaceBundle: jest.fn(),
}))

jest.mock("@/lib/db/sessions", () => ({ getSession: jest.fn(), updateSession: jest.fn() }))
jest.mock("@/lib/task-workspace/workspace-provisioning", () => ({
  ...jest.requireActual("@/lib/task-workspace/workspace-provisioning"),
  provisioningForWorkspaceRoot: jest.fn(async () => undefined),
  bundleProvisioningForPath: jest.fn(async () => ({})),
}))
jest.mock("@/lib/platform/detect", () => ({
  ...jest.requireActual("@/lib/platform/detect"),
  isHeadlessHost: jest.fn(() => false),
}))
jest.mock("@/lib/sandbox/session-runtime", () => ({
  rebindSendOptionsWorkspace: jest.fn(async (options) => options),
}))

jest.mock("@/lib/task-workspace/run-lease", () => ({
  __esModule: true,
  openWorkspaceBundleTurnLease: jest.fn(),
}))

jest.mock("@/lib/db/settings", () => ({ getSettings: jest.fn(async () => ({})) }))
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: jest.fn(async (id: string) => ({ id })),
}))
const mockPrepareRoutedAttempt = jest.fn()
jest.mock("@/lib/ai/routing/prepare-attempt", () => ({
  prepareRoutedAttempt: (input: unknown) => mockPrepareRoutedAttempt(input),
}))
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: jest.fn(async () => undefined),
}))

import { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import { appendAudit } from "@/lib/connectors/audit"
import { recordConnectorUsage, swallowUsageWrite } from "@/lib/db/session-usage"
import {
  __resetClaimedTurnUsageForTesting,
  isTurnUsageClaimed,
} from "@/lib/usage/claimed-turn-usage"

/** What a turn without options of its own is sent with. */
const namedTurn = { turnId: expect.any(String) }

/** Let the gate's deferred usage write run. */
const settleWrites = () => new Promise((resolve) => setTimeout(resolve, 0))
import {
  acquireWorkspaceBundle,
  ensureSessionScratchWorkspaceBundle,
} from "@/lib/task-workspace/client"
import { getSession } from "@/lib/db/sessions"
import { isHeadlessHost } from "@/lib/platform/detect"
import { rebindSendOptionsWorkspace } from "@/lib/sandbox/session-runtime"
import { createManagedWorkspaceContext } from "@/lib/task-workspace/managed-workspace"
import { openWorkspaceBundleTurnLease } from "@/lib/task-workspace/run-lease"

const mockRun = runAndCaptureAssistantReply as jest.MockedFunction<
  typeof runAndCaptureAssistantReply
>
const mockAudit = appendAudit as jest.MockedFunction<typeof appendAudit>
const mockRecordConnectorUsage = recordConnectorUsage as jest.MockedFunction<
  typeof recordConnectorUsage
>
const mockSwallowUsageWrite = swallowUsageWrite as jest.MockedFunction<typeof swallowUsageWrite>
const mockAcquireWorkspaceBundle = acquireWorkspaceBundle as jest.MockedFunction<
  typeof acquireWorkspaceBundle
>
const mockOpenWorkspaceBundleTurnLease = openWorkspaceBundleTurnLease as jest.MockedFunction<
  typeof openWorkspaceBundleTurnLease
>

beforeEach(() => {
  jest.mocked(isHeadlessHost).mockReturnValue(false)
  jest.mocked(getSession).mockReset()
  jest.mocked(ensureSessionScratchWorkspaceBundle).mockReset()
  jest
    .mocked(rebindSendOptionsWorkspace)
    .mockReset()
    .mockImplementation(async (options) => options)
  mockRun.mockClear()
  mockAudit.mockClear()
  mockRecordConnectorUsage.mockClear()
  mockSwallowUsageWrite.mockClear()
  __resetClaimedTurnUsageForTesting()
  mockAcquireWorkspaceBundle.mockReset()
  mockOpenWorkspaceBundleTurnLease.mockReset()
})

describe("isPiiSafeSendContent", () => {
  it("accepts a clean string prompt", () => {
    expect(isPiiSafeSendContent("hello there")).toBe(true)
  })

  it("rejects a string prompt containing an email", () => {
    expect(isPiiSafeSendContent("ping me at user@example.com")).toBe(false)
  })

  it("walks SendContentBlock[] arrays — accepts a clean block list", () => {
    expect(isPiiSafeSendContent([{ type: "text", text: "all good" }] as never)).toBe(true)
  })

  it("walks SendContentBlock[] arrays — rejects on any tainted text block", () => {
    expect(
      isPiiSafeSendContent([
        { type: "text", text: "fine" },
        { type: "text", text: "leak: user@example.com" },
      ] as never)
    ).toBe(false)
  })

  it("ignores non-text blocks (image / file) on the gate path", () => {
    expect(
      isPiiSafeSendContent([
        { type: "text", text: "ok" },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "Zm9v" },
        } as never,
      ] as never)
    ).toBe(true)
  })

  it("treats unrecognised content shapes as safe by default", () => {
    expect(isPiiSafeSendContent(null as unknown as string)).toBe(true)
  })
})

describe("safeSendPrompt", () => {
  const auditCtx = { adapterId: "adp_1", conversationKey: "telegram:adp_1:c1" }

  function canonicalScratch() {
    jest.mocked(isHeadlessHost).mockReturnValue(true)
    const context = createManagedWorkspaceContext("sess_1", 1, "/scratch/old", "project-default")
    context.execution!.bundleId = "scratch-bundle"
    jest.mocked(getSession).mockResolvedValue({
      id: "sess_1",
      title: "IM",
      createdAt: 1,
      updatedAt: 1,
      projectId: "project-default",
      executionContext: context,
    })
    const bundle = {
      bundleId: "scratch-bundle",
      ownerType: "session" as const,
      ownerRef: "sess_1",
      environmentKind: "managed" as const,
      layoutVersion: 2,
      flatLayout: null,
      state: "active" as const,
      leases: [
        {
          bundleId: "scratch-bundle",
          workspaceId: "scratch-workspace",
          logicalRootId: "primary",
          role: "primary" as const,
          aliasPath: "/scratch/old",
        },
      ],
      lastUsedAt: 1,
      pinned: false,
      createdAt: 1,
    }
    jest.mocked(ensureSessionScratchWorkspaceBundle).mockResolvedValue(bundle)
    const settle = jest.fn(async () => [])
    const abort = jest.fn(async () => [])
    mockOpenWorkspaceBundleTurnLease.mockResolvedValue({
      bundleTurnId: "scratch-turn",
      bundleId: bundle.bundleId,
      run: { runId: "scratch-run" } as never,
      runs: [],
      primaryAlias: "/scratch/current",
      additionalAliases: [],
      settle,
      abort,
    })
    return { bundle, context, settle, abort }
  }

  it("leases canonical scratch before the sandbox early exit and rebinds changed aliases", async () => {
    const fx = canonicalScratch()
    await safeSendPrompt(
      "sess_1",
      "clean",
      {
        cwd: "/scratch/old",
        sandboxRuntimeRef: "sandbox-scratch",
        confinement: { enabled: true, roots: ["/scratch/old"] },
        trustedWorkspaceRoots: ["/scratch/old"],
      },
      auditCtx
    )
    expect(ensureSessionScratchWorkspaceBundle).toHaveBeenCalledWith("sess_1", "scratch-bundle")
    expect(mockAcquireWorkspaceBundle).not.toHaveBeenCalled()
    expect(mockOpenWorkspaceBundleTurnLease).toHaveBeenCalledWith(
      fx.bundle,
      "primary",
      expect.objectContaining({ sessionId: "sess_1", workspaceRoot: "/scratch/old" })
    )
    expect(rebindSendOptionsWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/scratch/current",
        additionalDirectories: [],
        confinement: { enabled: true, roots: ["/scratch/current"] },
        trustedWorkspaceRoots: ["/scratch/current"],
        taskWorkspace: expect.objectContaining({ runId: "scratch-run" }),
      })
    )
    expect(fx.settle).toHaveBeenCalledWith("ready", expect.any(Promise))
    expect(fx.abort).not.toHaveBeenCalled()
  })

  it("gives an IM room member the room's scratch workspace", async () => {
    const fx = canonicalScratch()
    const member = "sess_1::char::c-1::im.m-1.reply-1"
    await safeSendPrompt(member, "clean", { cwd: "/scratch/old", turnId: "t-1" }, auditCtx)
    expect(getSession).toHaveBeenCalledWith("sess_1")
    expect(ensureSessionScratchWorkspaceBundle).toHaveBeenCalledWith("sess_1", "scratch-bundle")
    expect(mockOpenWorkspaceBundleTurnLease).toHaveBeenCalledWith(
      fx.bundle,
      "primary",
      expect.objectContaining({ sessionId: "sess_1", taskId: "task:connector:sess_1" })
    )
    // The member's own session runs the model.
    expect(mockRun).toHaveBeenCalledWith(member, "clean", expect.anything(), expect.anything())
  })

  it("aborts scratch when runtime rebinding fails without calling the model", async () => {
    const fx = canonicalScratch()
    jest.mocked(rebindSendOptionsWorkspace).mockRejectedValueOnce(new Error("rebind failed"))
    await expect(
      safeSendPrompt(
        "sess_1",
        "clean",
        { cwd: "/scratch/old", sandboxRuntimeRef: "sandbox-scratch" },
        auditCtx
      )
    ).rejects.toThrow("rebind failed")
    expect(fx.abort).toHaveBeenCalledTimes(1)
    expect(mockRun).not.toHaveBeenCalled()
  })

  it("rejects missing or cross-owner persisted scratch bundles without fallback", async () => {
    const fx = canonicalScratch()
    fx.bundle.ownerRef = "another-session"
    await expect(
      safeSendPrompt("sess_1", "clean", { cwd: "/scratch/old" }, auditCtx)
    ).rejects.toThrow("another session")
    expect(mockRun).not.toHaveBeenCalled()
    fx.context.execution!.bundleId = undefined
    await expect(
      safeSendPrompt("sess_1", "clean", { cwd: "/scratch/old" }, auditCtx)
    ).rejects.toThrow("no persisted bundle")
    expect(mockAcquireWorkspaceBundle).not.toHaveBeenCalled()
  })

  it("delegates to runAndCaptureAssistantReply when prompt is clean", async () => {
    const result = await safeSendPrompt("sess_1", "hello", undefined, auditCtx)
    expect(result).toEqual({ text: "model reply", messageId: "msg-1" })
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "hello",
      namedTurn,
      expect.objectContaining({ execution: expect.objectContaining({ kind: "connector" }) })
    )
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("preserves the final source validator through workspace preparation", async () => {
    canonicalScratch()
    const beforeSend = jest.fn(async () => undefined)
    await safeSendPrompt("sess_1", "clean", { cwd: "/scratch/old" }, { ...auditCtx, beforeSend })
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "clean",
      expect.anything(),
      expect.objectContaining({ beforeSend })
    )
  })

  it("aborts before sendPrompt when prompt carries PII and audits with reason=pii_blocked", async () => {
    await expect(
      safeSendPrompt("sess_1", "email me at user@example.com", undefined, auditCtx)
    ).rejects.toBeInstanceOf(PiiGateBlocked)
    expect(mockRun).not.toHaveBeenCalled()
    expect(mockAudit).toHaveBeenCalledTimes(1)
    expect(mockAudit.mock.calls[0][0]).toMatchObject({
      adapterId: "adp_1",
      conversationKey: "telegram:adp_1:c1",
      kind: "adapter.error",
      reason: "pii_blocked",
    })
  })

  it("aborts when options.appendSystemPrompt leaks PII", async () => {
    await expect(
      safeSendPrompt(
        "sess_1",
        "clean prompt",
        // Build-options injected a capability prompt that accidentally
        // embedded a user contact — should still abort.
        { appendSystemPrompt: "respond as user@example.com would" },
        auditCtx
      )
    ).rejects.toBeInstanceOf(PiiGateBlocked)
    expect(mockRun).not.toHaveBeenCalled()
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "pii_blocked",
        message: expect.stringContaining("appendSystemPrompt"),
      })
    )
  })

  it("propagates RunAndCaptureError from the underlying call", async () => {
    const err = new Error("kaboom")
    mockRun.mockRejectedValueOnce(err)
    await expect(safeSendPrompt("sess_1", "clean", undefined, auditCtx)).rejects.toThrow("kaboom")
    // No PII gate audit: the failure happened past the gate.
    expect(mockAudit).not.toHaveBeenCalled()
  })

  it("blocks a retrieval-backed outbound reply with unsupported claims", async () => {
    mockRun.mockResolvedValueOnce({
      text: "The workspace uses pnpm. Revenue doubled yesterday.",
      messageId: "msg-grounding",
      a2uiSurfaces: {},
      a2uiSurfaceOrder: [],
    })

    await expect(
      safeSendPrompt(
        "sess_1",
        "clean",
        {
          contextSources: {
            "project-knowledge.retrieval": {
              retrievedChunks: [
                { fileId: "package", content: "The workspace uses pnpm.", score: 1 },
              ],
              degraded: false,
            },
          },
        },
        auditCtx
      )
    ).rejects.toBeInstanceOf(GroundingGateBlocked)
    expect(mockAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "grounding_below_threshold",
        fields: { supportedClaims: 1, unsupportedClaims: 1 },
      })
    )
  })

  it.each([120_000, 0])(
    "passes signal + timeouts through with idleTimeoutMs=%i",
    async (idleTimeoutMs) => {
      const ac = new AbortController()
      await safeSendPrompt("sess_1", "clean", undefined, {
        ...auditCtx,
        signal: ac.signal,
        timeoutMs: 10_000,
        idleTimeoutMs,
      })
      expect(mockRun).toHaveBeenCalledWith(
        "sess_1",
        "clean",
        namedTurn,
        expect.objectContaining({ signal: ac.signal, timeoutMs: 10_000, idleTimeoutMs })
      )
    }
  )

  it("forwards onPermissionRequest + onEvent so IM HITL and live-activity survive the gate", async () => {
    const onPermissionRequest = jest.fn()
    const onEvent = jest.fn()
    await safeSendPrompt("sess_1", "clean", undefined, {
      ...auditCtx,
      onPermissionRequest,
      onEvent,
    })
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "clean",
      namedTurn,
      expect.objectContaining({ onPermissionRequest, onEvent: expect.any(Function) })
    )
    // The gate also watches the stream for billed usage; the caller still sees every event.
    const forwarded = mockRun.mock.calls[0][3] as { onEvent: (event: unknown) => void }
    forwarded.onEvent({ type: "text", text: "hi" })
    expect(onEvent).toHaveBeenCalledWith({ type: "text", text: "hi" })
  })

  it("forwards onSdkSessionId so IM recovery learns the SDK session id", async () => {
    const onSdkSessionId = jest.fn()
    await safeSendPrompt("sess_1", "clean", undefined, {
      ...auditCtx,
      onSdkSessionId,
    })
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "clean",
      namedTurn,
      expect.objectContaining({ onSdkSessionId })
    )
  })

  it("forwards how the turn's outbound calls are planned and whether parking stops the clock", async () => {
    await safeSendPrompt("sess_1", "clean", undefined, {
      ...auditCtx,
      outboundPolicy: { unattended: false },
      pauseTimeoutWhileAwaitingPermission: true,
    })
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "clean",
      namedTurn,
      expect.objectContaining({
        outboundPolicy: { unattended: false },
        pauseTimeoutWhileAwaitingPermission: true,
      })
    )

    mockRun.mockClear()
    await safeSendPrompt("sess_1", "clean", undefined, auditCtx)
    const forwarded = mockRun.mock.calls[0][3] as Record<string, unknown>
    expect(forwarded).not.toHaveProperty("outboundPolicy")
    expect(forwarded).not.toHaveProperty("pauseTimeoutWhileAwaitingPermission")
  })

  // ADR-0269 §4: a person's own message keeps its sandbox in their band.
  it("forwards whose turn it is, and nothing when the door said nothing", async () => {
    await safeSendPrompt("sess_1", "clean", undefined, { ...auditCtx, executionOrigin: "person" })
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "clean",
      namedTurn,
      expect.objectContaining({ executionOrigin: "person" })
    )

    mockRun.mockClear()
    await safeSendPrompt("sess_1", "clean", undefined, auditCtx)
    expect(mockRun.mock.calls[0][3]).not.toHaveProperty("executionOrigin")
  })

  it("records connector usage when the captured result includes usage", async () => {
    const usage = {
      inputTokens: 100,
      outputTokens: 25,
      cacheReadInputTokens: 7,
      cacheCreationInputTokens: 3,
      totalCostUsd: 0.012,
      durationMs: 750,
    }
    mockRun.mockResolvedValueOnce({
      text: "model reply",
      messageId: "msg-usage",
      a2uiSurfaces: {},
      a2uiSurfaceOrder: [],
      usage,
    })

    jest.mocked(getSession).mockResolvedValueOnce({ id: "sess_1", projectId: "proj-1" } as never)
    const result = await safeSendPrompt(
      "sess_1",
      "clean",
      {
        provider: "openai",
        model: "gpt-4o",
        execution: { runtimeAdapter: "claude-agent-sdk" },
      } as never,
      auditCtx
    )

    expect(result.usage).toBe(usage)
    await settleWrites()
    // Who served it and whose workspace it is, or no budget can count it (F02).
    expect(mockRecordConnectorUsage).toHaveBeenCalledWith({
      adapterId: "adp_1",
      conversationKey: "telegram:adp_1:c1",
      usage,
      providerId: "openai",
      model: "gpt-4o",
      projectId: "proj-1",
      // Claude Code priced OpenAI's model as one of its own.
      costAuthority: false,
    })
    expect(mockSwallowUsageWrite).toHaveBeenCalledWith(expect.any(Promise))
    // The desktop chat runtime must not book this turn a second time.
    const sent = mockRun.mock.calls[0][2] as { turnId?: string }
    expect(isTurnUsageClaimed("sess_1", sent.turnId)).toBe(true)
  })

  it("books nothing when the captured result has no usage", async () => {
    await safeSendPrompt("sess_1", "clean", undefined, auditCtx)

    expect(mockRecordConnectorUsage).not.toHaveBeenCalled()
    expect(mockSwallowUsageWrite).not.toHaveBeenCalled()
  })

  it("records connector usage when the provider is unresolved", async () => {
    const usage = {
      inputTokens: 10,
      outputTokens: 5,
      totalCostUsd: 0.002,
      durationMs: 100,
    }
    mockRun.mockResolvedValueOnce({
      text: "model reply",
      messageId: "msg-usage",
      a2uiSurfaces: {},
      a2uiSurfaceOrder: [],
      usage,
    })

    await safeSendPrompt("sess_1", "clean", undefined, auditCtx)
    await settleWrites()

    expect(mockRecordConnectorUsage).toHaveBeenCalledWith({
      adapterId: "adp_1",
      conversationKey: "telegram:adp_1:c1",
      usage,
      costAuthority: undefined,
    })
  })

  it("books a failed turn's billed usage from what the capture streamed (F02)", async () => {
    const streamed = { inputTokens: 40, outputTokens: 2 }
    mockRun.mockImplementationOnce(async (...args: unknown[]) => {
      const cap = args[3] as { onEvent?: (event: unknown) => void }
      cap.onEvent?.({ type: "usage", usage: streamed })
      throw new Error("timed out")
    })
    await expect(
      safeSendPrompt("sess_1", "clean", { provider: "openai", model: "gpt-4o" }, auditCtx)
    ).rejects.toThrow("timed out")
    await settleWrites()
    expect(mockRecordConnectorUsage).toHaveBeenCalledWith(
      expect.objectContaining({ usage: streamed, providerId: "openai", model: "gpt-4o" })
    )
  })

  describe("a turn whose route has another candidate", () => {
    const candidates = ["openai", "groq"].map((providerId) => ({ providerId, modelId: "m" }))
    const routed = {
      provider: "openai",
      model: "m",
      turnId: "t1",
      routingPlan: {
        decisionId: "d",
        requested: { kind: "alias", alias: "fast" },
        orderedCandidates: candidates,
        selected: candidates[0],
        reasonCodes: [],
        rejected: [],
      },
    } as never
    const answer = {
      text: "from groq",
      messageId: "msg-2",
      a2uiSurfaces: {},
      a2uiSurfaceOrder: [],
      usage: { inputTokens: 8, outputTokens: 2 },
    }
    const unavailable = () => Object.assign(new Error("HTTP 503"), { status: 503 })
    const providersAsked = () => mockRun.mock.calls.map(([, , options]) => options?.provider)

    beforeEach(() => {
      jest.mocked(getSession).mockResolvedValue({ id: "sess_1", characterId: "ada" } as never)
      mockPrepareRoutedAttempt.mockReset().mockImplementation(({ candidate, previous }) => ({
        ...previous,
        provider: candidate.providerId,
        model: candidate.modelId,
      }))
    })

    it("answers from it once, and books each provider's own usage", async () => {
      const streamed = { inputTokens: 40, outputTokens: 0 }
      mockRun.mockImplementationOnce(async (...args: unknown[]) => {
        const cap = args[3] as { onEvent?: (event: unknown) => void }
        cap.onEvent?.({ type: "usage", usage: streamed })
        throw unavailable()
      })
      mockRun.mockResolvedValueOnce(answer)
      const onAttempt = jest.fn()
      await expect(
        safeSendPrompt("sess_1", "clean", routed, { ...auditCtx, onAttempt })
      ).resolves.toMatchObject({ text: "from groq" })
      expect(providersAsked()).toEqual(["openai", "groq"])
      expect(onAttempt.mock.calls.map(([options]) => options.provider)).toEqual(["openai", "groq"])
      // Whose account choices the fallback follows.
      expect(mockPrepareRoutedAttempt).toHaveBeenCalledWith(
        expect.objectContaining({
          surface: "connector",
          session: expect.objectContaining({ id: "sess_1" }),
          character: { id: "ada" },
        })
      )
      await settleWrites()
      expect(
        mockRecordConnectorUsage.mock.calls.map(([row]) => [row.providerId, row.usage])
      ).toEqual([
        ["openai", streamed],
        ["groq", answer.usage],
      ])
      expect(isTurnUsageClaimed("sess_1", "t1")).toBe(true)
    })

    it.each([
      ["text", { type: "text-delta", delta: "Hel" }],
      ["a tool call", { type: "tool-call", toolName: "Bash", input: {} }],
    ])("does not answer a second time after %s", async (_name, event) => {
      mockRun.mockImplementationOnce(async (...args: unknown[]) => {
        const cap = args[3] as { onEvent?: (event: unknown) => void }
        cap.onEvent?.(event)
        throw unavailable()
      })
      await expect(safeSendPrompt("sess_1", "clean", routed, auditCtx)).rejects.toThrow("HTTP 503")
      expect(providersAsked()).toEqual(["openai"])
    })

    it("keeps raw media with the provider the conversation allows to see it", async () => {
      mockRun.mockRejectedValueOnce(unavailable())
      const prompt = [
        { type: "text", text: "clean" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
      ] as never
      await expect(safeSendPrompt("sess_1", prompt, routed, auditCtx)).rejects.toThrow("HTTP 503")
      expect(providersAsked()).toEqual(["openai"])
    })
  })

  it("claims nothing for an unnamed adapter, which books no row", async () => {
    await safeSendPrompt(
      "sess_1",
      "clean",
      { provider: "openai", model: "gpt-4o" },
      { ...auditCtx, adapterId: "" }
    )
    const sent = mockRun.mock.calls[0][2] as { turnId?: string }
    expect(isTurnUsageClaimed("sess_1", sent.turnId)).toBe(false)
  })

  it("routes every unique writable root through one managed Bundle Turn", async () => {
    const settle = jest.fn(async () => [])
    const abort = jest.fn(async () => [])
    const bundle = {
      bundleId: "bundle-connector",
      environmentKind: "managed" as const,
      layoutVersion: 2,
      flatLayout: null,
      ownerType: "session" as const,
      ownerRef: "sess_1",
      state: "active" as const,
      leases: [],
      lastUsedAt: 1,
      pinned: false,
      createdAt: 1,
    }
    mockAcquireWorkspaceBundle.mockResolvedValueOnce(bundle)
    mockOpenWorkspaceBundleTurnLease.mockResolvedValueOnce({
      bundleTurnId: "bundle-turn-1",
      bundleId: bundle.bundleId,
      run: { runId: "connector-run-1" } as never,
      runs: [],
      primaryAlias: "/managed/repo",
      additionalAliases: ["/managed/repo/packages/deep", "/managed/repo/docs"],
      settle,
      abort,
    })

    await safeSendPrompt(
      "sess_1",
      "clean",
      {
        cwd: "/repo",
        additionalDirectories: [
          "/repo/docs",
          "/repo/packages/deep",
          "/repo/docs",
          " /repo/packages/deep ",
          "/repo",
        ],
        confinement: {
          enabled: true,
          roots: ["/repo", "/repo/docs", "/read-only/reference"],
        },
        trustedWorkspaceRoots: ["/repo", "/repo/packages/deep"],
        turnId: "turn-1",
      },
      auditCtx
    )

    expect(mockAcquireWorkspaceBundle).toHaveBeenCalledWith({
      ownerType: "session",
      ownerRef: "sess_1",
      environmentKind: "managed",
      base: { kind: "remoteDefault" },
      roots: [
        { logicalRootId: "connector-root-0", role: "primary", sourceRoot: "/repo" },
        {
          logicalRootId: "connector-root-1",
          role: "additional",
          sourceRoot: "/repo/packages/deep",
        },
        {
          logicalRootId: "connector-root-2",
          role: "additional",
          sourceRoot: "/repo/docs",
        },
      ],
    })
    expect(mockOpenWorkspaceBundleTurnLease).toHaveBeenCalledWith(
      bundle,
      "connector-root-0",
      expect.objectContaining({
        sessionId: "sess_1",
        turnId: "turn-1",
        surface: "connector",
        agentId: "adp_1",
        agentKind: "connector",
        workspaceRoot: "/repo",
      })
    )
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "clean",
      expect.objectContaining({
        cwd: "/managed/repo",
        additionalDirectories: ["/managed/repo/packages/deep", "/managed/repo/docs"],
        confinement: {
          enabled: true,
          roots: ["/managed/repo", "/managed/repo/docs", "/read-only/reference"],
        },
        trustedWorkspaceRoots: ["/managed/repo", "/managed/repo/packages/deep"],
        taskWorkspace: expect.objectContaining({
          runId: "connector-run-1",
          workspaceRoot: "/repo",
        }),
      }),
      expect.any(Object)
    )
    expect(settle).toHaveBeenCalledWith("ready", expect.any(Promise))
    expect(abort).not.toHaveBeenCalled()
  })

  it("provisions each repository root from its own declaration", async () => {
    // ADR-0147, 2026-11-08 amendment: the primary's cone no longer reaches a
    // second repository the turn can write to.
    const { provisioningForWorkspaceRoot, bundleProvisioningForPath } = jest.requireMock(
      "@/lib/task-workspace/workspace-provisioning"
    ) as { provisioningForWorkspaceRoot: jest.Mock; bundleProvisioningForPath: jest.Mock }
    bundleProvisioningForPath.mockImplementation(async (root: string) =>
      root === "/repo"
        ? { provisioning: { sparsePaths: ["web"] }, provisioningSource: "/repo" }
        : {}
    )
    provisioningForWorkspaceRoot.mockImplementation(async (root: string) =>
      root === "/repo"
        ? { sparsePaths: ["web"] }
        : root === "/sdk"
          ? { sparsePaths: ["lib"] }
          : undefined
    )
    mockAcquireWorkspaceBundle.mockRejectedValueOnce(new Error("stop after acquisition input"))
    await expect(
      safeSendPrompt(
        "sess_1",
        "clean",
        { cwd: "/repo", additionalDirectories: ["/repo/docs", "/sdk"], turnId: "turn-1" },
        auditCtx
      )
    ).rejects.toThrow()

    expect(mockAcquireWorkspaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({
        provisioning: { sparsePaths: ["web"] },
        provisioningSource: "/repo",
        roots: [
          { logicalRootId: "connector-root-0", role: "primary", sourceRoot: "/repo" },
          { logicalRootId: "connector-root-1", role: "additional", sourceRoot: "/repo/docs" },
          {
            logicalRootId: "connector-root-2",
            role: "additional",
            sourceRoot: "/sdk",
            provisioning: { sparsePaths: ["lib"] },
          },
        ],
      })
    )
    provisioningForWorkspaceRoot.mockReset().mockResolvedValue(undefined)
    bundleProvisioningForPath.mockReset().mockResolvedValue({})
  })

  it("fails closed when Registry Bundle acquisition fails", async () => {
    mockAcquireWorkspaceBundle.mockRejectedValueOnce(new Error("registry unavailable"))

    await expect(safeSendPrompt("sess_1", "clean", { cwd: "/repo" }, auditCtx)).rejects.toThrow(
      "registry unavailable"
    )

    expect(mockOpenWorkspaceBundleTurnLease).not.toHaveBeenCalled()
    expect(mockRun).not.toHaveBeenCalled()
  })

  it("cancels its own checkout when the turn is stopped", async () => {
    mockAcquireWorkspaceBundle.mockRejectedValueOnce(
      new Error("git worktree add failed: the acquisition was cancelled")
    )
    const controller = new AbortController()

    await expect(
      safeSendPrompt(
        "sess_1",
        "clean",
        { cwd: "/repo" },
        { ...auditCtx, signal: controller.signal }
      )
    ).rejects.toThrow("cancelled")

    expect(mockAcquireWorkspaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({ ownerRef: "sess_1" }),
      { signal: controller.signal }
    )
    expect(mockRun).not.toHaveBeenCalled()
  })

  it("leaves a room member's shared checkout to the deadline, not to its own stop", async () => {
    // The checkout is keyed by the room, so a member's stop would also cancel
    // a sibling member's checkout in flight under the same key.
    mockAcquireWorkspaceBundle.mockRejectedValueOnce(new Error("registry unavailable"))
    const member = "sess_1::char::c-1::im.m-1.reply-1"

    await expect(
      safeSendPrompt(
        member,
        "clean",
        { cwd: "/repo" },
        { ...auditCtx, signal: new AbortController().signal }
      )
    ).rejects.toThrow("registry unavailable")

    expect(mockAcquireWorkspaceBundle).toHaveBeenCalledWith(
      expect.objectContaining({ ownerRef: "sess_1" })
    )
    expect(mockAcquireWorkspaceBundle.mock.calls.at(-1)).toHaveLength(1)
  })

  it("stands down gracefully when a sandbox runtime is bound and Bundle Turn is unavailable, and rebinds when available (AGT10)", async () => {
    mockAcquireWorkspaceBundle.mockResolvedValueOnce({
      bundleId: "bundle-connector",
      environmentKind: "managed",
      layoutVersion: 2,
      flatLayout: null,
      ownerType: "session",
      ownerRef: "sess_1",
      state: "active",
      leases: [],
      lastUsedAt: 1,
      pinned: false,
      createdAt: 1,
    })
    mockOpenWorkspaceBundleTurnLease.mockResolvedValueOnce(null)

    await expect(
      safeSendPrompt(
        "sess_1",
        "clean",
        { cwd: "/repo", sandboxRuntimeRef: "sandbox-live-root" },
        auditCtx
      )
    ).resolves.toMatchObject({ text: "model reply" })

    expect(mockAcquireWorkspaceBundle).toHaveBeenCalledTimes(1)
    expect(mockOpenWorkspaceBundleTurnLease).toHaveBeenCalledTimes(1)
    // With Bundle Turn unavailable, the turn stands down and runs under the original placement.
    expect(mockRun).toHaveBeenCalledTimes(1)
    expect(mockRun.mock.calls[0][2]).toMatchObject({
      cwd: "/repo",
      sandboxRuntimeRef: "sandbox-live-root",
    })
  })

  it("fails closed when Registry does not open a Bundle Turn", async () => {
    mockAcquireWorkspaceBundle.mockResolvedValueOnce({
      bundleId: "bundle-connector",
      environmentKind: "managed",
      layoutVersion: 2,
      flatLayout: null,
      ownerType: "session",
      ownerRef: "sess_1",
      state: "active",
      leases: [],
      lastUsedAt: 1,
      pinned: false,
      createdAt: 1,
    })
    mockOpenWorkspaceBundleTurnLease.mockResolvedValueOnce(null)

    await expect(safeSendPrompt("sess_1", "clean", { cwd: "/repo" }, auditCtx)).rejects.toThrow(
      "Connector workspace Bundle Turn is unavailable"
    )

    expect(mockRun).not.toHaveBeenCalled()
  })

  it("aborts the whole Bundle Turn when isolated execution fails", async () => {
    const settle = jest.fn(async () => [])
    const abort = jest.fn(async () => [])
    mockAcquireWorkspaceBundle.mockResolvedValueOnce({
      bundleId: "bundle-connector",
      environmentKind: "managed",
      layoutVersion: 2,
      flatLayout: null,
      ownerType: "session",
      ownerRef: "sess_1",
      state: "active",
      leases: [],
      lastUsedAt: 1,
      pinned: false,
      createdAt: 1,
    })
    mockOpenWorkspaceBundleTurnLease.mockResolvedValueOnce({
      bundleTurnId: "bundle-turn-1",
      bundleId: "bundle-connector",
      run: { runId: "connector-run-1" } as never,
      runs: [],
      primaryAlias: "/managed/repo",
      additionalAliases: [],
      settle,
      abort,
    })
    mockRun.mockRejectedValueOnce(new Error("model failed"))

    await expect(safeSendPrompt("sess_1", "clean", { cwd: "/repo" }, auditCtx)).rejects.toThrow(
      "model failed"
    )

    expect(abort).toHaveBeenCalledTimes(1)
    expect(settle).not.toHaveBeenCalled()
    expect(mockRun).toHaveBeenCalledWith(
      "sess_1",
      "clean",
      expect.objectContaining({ cwd: "/managed/repo" }),
      expect.any(Object)
    )
  })
})

describe("hasNoLeakingPiiCached", () => {
  beforeEach(() => _resetSystemPromptPiiCacheForTest())

  it("returns true for clean text and false for leaking text", () => {
    expect(hasNoLeakingPiiCached("just a friendly hello")).toBe(true)
    expect(hasNoLeakingPiiCached("email me at alice@example.com")).toBe(false)
  })

  it("returns the cached result on a repeat call (LRU recency-refresh path)", () => {
    const text = "a stable system prompt with no pii in it"
    expect(hasNoLeakingPiiCached(text)).toBe(true)
    // Second call hits the cache (delete + re-set refreshes recency).
    expect(hasNoLeakingPiiCached(text)).toBe(true)
  })

  it("evicts the oldest entry once the cap is exceeded and stays correct", () => {
    for (let i = 0; i < 70; i++) {
      expect(hasNoLeakingPiiCached(`clean system prompt number ${i}`)).toBe(true)
    }
    expect(hasNoLeakingPiiCached("clean system prompt number 69")).toBe(true)
    // A never-seen leaking prompt is a cache miss and still fails the gate.
    expect(hasNoLeakingPiiCached("reach me at bob@example.org any time")).toBe(false)
  })
})

describe("safeSendPrompt — deliverables scope", () => {
  it("opens a deliverable scope during capture and closes it before settling", async () => {
    const { findDeliverableTurnScope } = await import("@/lib/execution/deliverables")
    const observedScopes: unknown[] = []
    mockRun.mockImplementationOnce(async (sid) => {
      const scope = findDeliverableTurnScope(sid)
      observedScopes.push(scope)
      return {
        text: "Done",
        messageId: "msg-deliv",
        a2uiSurfaces: {},
        a2uiSurfaceOrder: [],
      }
    })

    const res = await safeSendPrompt("sess_deliv", "clean prompt", undefined, {
      adapterId: "tg-1",
      conversationKey: "telegram:tg-1:42",
      executionRunId: "exec-deliv-1",
    })

    expect(res.text).toBe("Done")
    expect(observedScopes[0]).toBeDefined()
    expect(findDeliverableTurnScope("sess_deliv", "exec-deliv-1")).toBeUndefined()
  })
})
