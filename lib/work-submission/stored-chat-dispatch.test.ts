/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { webcrypto } from "node:crypto"

import { getDb } from "@/lib/db/schema"
import { getWorkSubmission } from "@/lib/db/work-submissions"

import { acceptWorkSubmission, bindWorkExecutionContext } from "./service"
import { TranscriptRuntimeRecoveryError } from "@/lib/ai/agent/execution/sidecar-client"
import { createStoredChatDispatch } from "./stored-chat-dispatch"
import type { WorkAttachmentRefV1 } from "@cognia/agent-config-types/work-submission"

const mockSendPrompt = jest.fn(async (..._args: unknown[]) => undefined)

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  sendPrompt: (...args: unknown[]) => mockSendPrompt(...args),
  // The transport's real module re-enters this mock through the plugin bridge.
  // Keep its typed error at the mocked transport boundary without loading IPC.
  TranscriptRuntimeRecoveryError: class extends Error {
    constructor(readonly code: string) {
      super(code)
      this.name = "TranscriptRuntimeRecoveryError"
    }
  },
}))
const mockAbortRouterFusionSend = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/router-fusion/gate/chat-send", () => ({
  ...jest.requireActual("@/lib/router-fusion/gate/chat-send"),
  abortRouterFusionSend: (...args: unknown[]) => mockAbortRouterFusionSend(...args),
}))

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true })
  }
})

const NOW = 1_755_000_000_000
const KEY = new Uint8Array(32).fill(19)
const loadKey = async () => KEY

async function seedReplayableSubmission(
  sendOptions: Record<string, unknown> = { cwd: "/original/workspace", model: "claude-sonnet-4-5" },
  attachments: WorkAttachmentRefV1[] = []
) {
  await acceptWorkSubmission(
    {
      intent: {
        contractVersion: 1,
        idempotencyKey: "chat:session-1:message-1",
        source: { kind: "chat", sourceId: "session-1" },
        scope: {
          accountId: "account-1",
          runtimeTargetId: "target-1",
          sessionId: "session-1",
        },
        availabilityPolicy: "wait",
      },
      runId: "run-1",
      turnId: "turn-1",
      inputBatchId: "batch-1",
      submissionId: "submission-1",
      input: { content: "frozen prompt", visibleMessageIds: ["message-1"], attachments },
      now: NOW,
    },
    { loadKey }
  )
  await bindWorkExecutionContext(
    {
      submissionId: "submission-1",
      localAccountId: "account-1",
      contextBundleId: "context-1",
      context: {
        cwd: "/original/workspace",
        projectId: "project-1",
        sendOptions,
      },
      now: NOW,
    },
    { loadKey }
  )
  return (await getWorkSubmission("submission-1"))!
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(restoreDb)

describe("stored chat dispatch", () => {
  beforeEach(() => {
    mockSendPrompt.mockReset().mockResolvedValue(undefined)
    mockAbortRouterFusionSend.mockClear()
  }, 30_000)

  it("replays the frozen prompt and send options through the canonical send path", async () => {
    const row = await seedReplayableSubmission()
    const prepare = jest.fn()

    const outcome = await createStoredChatDispatch({ loadKey, prepareRouterFusionSend: prepare })(
      row
    )
    // [ACC:OFF-02] an unstamped replay never enters Router + Fusion.
    expect(prepare).not.toHaveBeenCalled()

    expect(outcome).toEqual({ status: "dispatched" })
    expect(mockSendPrompt).toHaveBeenCalledWith(
      "session-1",
      "frozen prompt",
      { cwd: "/original/workspace", model: "claude-sonnet-4-5" },
      { commandId: "submission-1", transcriptRuntime: "frozen" }
    )
  }, 30_000)

  it("parks a HostState turn whose staged uploads only the HostState path can resolve", async () => {
    const row = await seedReplayableSubmission(undefined, [
      {
        assetId: "cognia-upload:upl_1",
        digest: "a".repeat(64),
        mediaType: "image/png",
        size: 3,
        fileName: "shot.png",
      },
    ])
    await expect(createStoredChatDispatch({ loadKey })(row)).resolves.toEqual({
      status: "recovery_required",
      errorCode: "frozen_input_attachments_unavailable",
    })
    expect(mockSendPrompt).not.toHaveBeenCalled()
  }, 30_000)

  describe("a turn accepted under Router + Fusion (ADR-0188)", () => {
    const stamped = {
      cwd: "/original/workspace",
      provider: "openai",
      model: "gpt-5",
      routerFusion: { runId: "rf-old", providerId: "openai", modelId: "gpt-5" },
      ledger: {
        runId: "rf-old",
        mode: "per_call",
        transportAttempts: 2,
        deploymentId: "openai::gpt-5",
      },
    }

    it("replays on the same deployment as a new run", async () => {
      const row = await seedReplayableSubmission(stamped)
      const replayed = { ...stamped, routerFusion: { ...stamped.routerFusion, runId: "rf-new" } }
      const prepare = jest.fn().mockResolvedValue({ kind: "send", options: replayed })

      await expect(
        createStoredChatDispatch({ loadKey, prepareRouterFusionSend: prepare })(row)
      ).resolves.toEqual({
        status: "dispatched",
      })
      expect(prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "session-1",
          reused: true,
          workspaceId: "project-1",
          options: expect.objectContaining({ routerFusion: stamped.routerFusion }),
        })
      )
      expect(mockSendPrompt).toHaveBeenCalledWith("session-1", "frozen prompt", replayed, {
        commandId: "submission-1",
        transcriptRuntime: "frozen",
      })
    }, 30_000)

    describe("the legacy cost ceiling (D35)", () => {
      const unledgered = {
        cwd: "/original/workspace",
        provider: "openai",
        model: "gpt-5",
        routerFusionBypass: { code: "db_unavailable", justTripped: false },
      }
      const blocked = { allowed: false, verdict: null, blockedBy: [{ scopeKey: "daily" }] }

      it("checks the ceiling again when the replay goes out unledgered, and fails it when over", async () => {
        const row = await seedReplayableSubmission(stamped)
        const prepare = jest.fn().mockResolvedValue({ kind: "send", options: unledgered })
        const enforce = jest.fn().mockResolvedValue(blocked)

        await expect(
          createStoredChatDispatch({
            loadKey,
            prepareRouterFusionSend: prepare,
            isCostBudgetConfigured: () => true,
            enforceCostBudget: enforce as never,
          })(row)
        ).resolves.toEqual({ status: "failed", errorCode: "cost_budget_exceeded" })
        // The frozen workspace carries through, so its own ceiling applies too.
        expect(enforce).toHaveBeenCalledWith({
          providerId: "openai",
          modelId: "gpt-5",
          projectId: "project-1",
          runId: "run-1",
          sessionId: "session-1",
        })
        expect(mockSendPrompt).not.toHaveBeenCalled()
      }, 30_000)

      it("checks the ceiling on a plain replay too, which no run ever held (F24)", async () => {
        const plain = { cwd: "/original/workspace", provider: "openai", model: "gpt-5" }
        const row = await seedReplayableSubmission(plain)
        const prepare = jest.fn()
        const enforce = jest.fn().mockResolvedValue(blocked)

        await expect(
          createStoredChatDispatch({
            loadKey,
            prepareRouterFusionSend: prepare,
            isCostBudgetConfigured: () => true,
            enforceCostBudget: enforce as never,
          })(row)
        ).resolves.toEqual({ status: "failed", errorCode: "cost_budget_exceeded" })
        expect(prepare).not.toHaveBeenCalled()
        expect(enforce).toHaveBeenCalledWith(
          expect.objectContaining({ providerId: "openai", runId: "run-1" })
        )
        expect(mockSendPrompt).not.toHaveBeenCalled()
      }, 30_000)

      it("dispatches an unledgered replay the ceiling allows", async () => {
        const row = await seedReplayableSubmission(stamped)
        const prepare = jest.fn().mockResolvedValue({ kind: "send", options: unledgered })
        const enforce = jest.fn().mockResolvedValue({ allowed: true, verdict: null, blockedBy: [] })

        await expect(
          createStoredChatDispatch({
            loadKey,
            prepareRouterFusionSend: prepare,
            isCostBudgetConfigured: () => true,
            enforceCostBudget: enforce as never,
          })(row)
        ).resolves.toEqual({ status: "dispatched" })
        expect(mockSendPrompt).toHaveBeenCalledWith("session-1", "frozen prompt", unledgered, {
          commandId: "submission-1",
          transcriptRuntime: "frozen",
        })
      }, 30_000)

      it("leaves a ledgered replay to its run's budget, and skips an unconfigured ceiling", async () => {
        const replayed = { ...stamped, routerFusion: { ...stamped.routerFusion, runId: "rf-new" } }
        const enforce = jest.fn().mockResolvedValue(blocked)
        const ledgered = await seedReplayableSubmission(stamped)
        await expect(
          createStoredChatDispatch({
            loadKey,
            prepareRouterFusionSend: jest
              .fn()
              .mockResolvedValue({ kind: "send", options: replayed }),
            isCostBudgetConfigured: () => true,
            enforceCostBudget: enforce as never,
          })(ledgered)
        ).resolves.toEqual({ status: "dispatched" })

        await expect(
          createStoredChatDispatch({
            loadKey,
            prepareRouterFusionSend: jest
              .fn()
              .mockResolvedValue({ kind: "send", options: unledgered }),
            isCostBudgetConfigured: () => false,
            enforceCostBudget: enforce as never,
          })(ledgered)
        ).resolves.toEqual({ status: "dispatched" })
        expect(enforce).not.toHaveBeenCalled()
      }, 30_000)

      it("still enforces official quota soft-brake on a ledgered Router + Fusion replay", async () => {
        const codexStamped = {
          ...stamped,
          provider: "codex",
          model: "gpt-6.2-sol",
          routerFusion: { runId: "rf-old", providerId: "codex", modelId: "gpt-6.2-sol" },
        }
        const replayed = {
          ...codexStamped,
          routerFusion: { ...codexStamped.routerFusion, runId: "rf-new" },
        }
        const quotaBlock = jest.fn().mockResolvedValue({
          allowed: false,
          verdict: null,
          blockedBy: [],
          quotaProtection: {
            blocked: true,
            code: "official_quota_protection",
            windowId: "five_hour",
          },
        })
        const row = await seedReplayableSubmission(codexStamped)
        await expect(
          createStoredChatDispatch({
            loadKey,
            prepareRouterFusionSend: jest
              .fn()
              .mockResolvedValue({ kind: "send", options: replayed }),
            isCostBudgetConfigured: () => true,
            enforceOfficialQuotaProtection: quotaBlock as never,
          })(row)
        ).resolves.toEqual({ status: "failed", errorCode: "official_quota_protection" })
        expect(quotaBlock).toHaveBeenCalledWith(
          expect.objectContaining({ providerId: "codex", modelId: "gpt-6.2-sol" })
        )
        expect(mockSendPrompt).not.toHaveBeenCalled()
      }, 30_000)
    })

    it("[ACC:ISO-04] fails a replay Router + Fusion refuses instead of sending it", async () => {
      const row = await seedReplayableSubmission(stamped)
      const prepare = jest.fn().mockResolvedValue({ kind: "refused", code: "PROVIDER_UNAVAILABLE" })

      await expect(
        createStoredChatDispatch({ loadKey, prepareRouterFusionSend: prepare })(row)
      ).resolves.toEqual({
        status: "failed",
        errorCode: "router_fusion_refused:PROVIDER_UNAVAILABLE",
      })
      expect(mockSendPrompt).not.toHaveBeenCalled()
    }, 30_000)

    it("releases the new run when the replay could not be handed to the host", async () => {
      const row = await seedReplayableSubmission(stamped)
      const replayed = { ...stamped, routerFusion: { ...stamped.routerFusion, runId: "rf-new" } }
      const prepare = jest.fn().mockResolvedValue({ kind: "send", options: replayed })
      mockSendPrompt.mockRejectedValueOnce(new Error("host away"))

      await expect(
        createStoredChatDispatch({ loadKey, prepareRouterFusionSend: prepare })(row)
      ).rejects.toThrow("host away")
      expect(mockAbortRouterFusionSend).toHaveBeenCalledWith("session-1", replayed, "host away")
    }, 30_000)
  })

  it("parks an accepted turn whose frozen dispatch context was never committed", async () => {
    const row = await seedReplayableSubmission()
    await getDb().executionContextBundles.delete("context-1")

    await expect(createStoredChatDispatch({ loadKey })(row)).resolves.toEqual({
      status: "recovery_required",
      errorCode: "missing_frozen_context",
    })
    expect(mockSendPrompt).not.toHaveBeenCalled()
  }, 30_000)

  it("parks a payload whose recorded digest no longer proves byte-identical replay", async () => {
    const row = await seedReplayableSubmission()
    await getDb().workInputBatches.update("batch-1", { digest: "tampered" })

    await expect(createStoredChatDispatch({ loadKey })(row)).resolves.toEqual({
      status: "recovery_required",
      errorCode: "frozen_input_digest_mismatch",
    })
    expect(mockSendPrompt).not.toHaveBeenCalled()
  }, 30_000)
})

it("parks stale frozen transcript replay instead of dispatching current history", async () => {
  const row = await seedReplayableSubmission({ transcriptInvalidationId: "generation-1" })
  mockSendPrompt.mockRejectedValueOnce(
    new TranscriptRuntimeRecoveryError("frozen_transcript_generation_mismatch")
  )
  await expect(createStoredChatDispatch({ loadKey })(row)).resolves.toEqual({
    status: "recovery_required",
    errorCode: "frozen_transcript_generation_mismatch",
  })
  expect(mockAbortRouterFusionSend).toHaveBeenCalled()
})

it("never replays an externalDispatch submission through builtin sendPrompt", async () => {
  const { sealWorkSubmissionPayload } = await import("./crypto")
  const { executionContextDigest, workInputDigest } = await import("./service")
  const input = {
    content: "[background task update] done",
    visibleMessageIds: ["m1"],
    attachments: [],
  }
  const context = {
    cwd: "/repo",
    externalDispatch: {
      kind: "external" as const,
      targetId: "codex-1",
      externalSessionId: "ext-sess-1",
      automatedTurnProducer: "background-result" as const,
    },
  }
  const submissionId = "work:ext-delivery-1"
  const [inputEnvelope, contextEnvelope] = await Promise.all([
    sealWorkSubmissionPayload(
      JSON.stringify(input),
      { accountId: "acct-1", submissionId, kind: "input-batch" },
      { loadKey }
    ),
    sealWorkSubmissionPayload(
      JSON.stringify(context),
      { accountId: "acct-1", submissionId, kind: "context-bundle" },
      { loadKey }
    ),
  ])
  const row = {
    id: submissionId,
    accountId: "acct-1",
    runtimeTargetId: "local",
    sourceKind: "chat" as const,
    sessionId: "session-ext",
    runId: "ext-delivery-1",
    turnId: "ext-delivery-1",
    idempotencyKey: "chat:session-ext:ext-delivery-1",
    inputBatchId: "batch-ext",
    contextBundleId: "context-ext",
    dispatchState: "claimed" as const,
    attemptCount: 1,
    createdAt: 1,
    updatedAt: 1,
    policy: "wait" as const,
  }
  await getDb().workSubmissions.put(row as never)
  await getDb().workInputBatches.put({
    id: "batch-ext",
    submissionId,
    digest: workInputDigest(input),
    envelope: inputEnvelope,
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
  } as never)
  await getDb().executionContextBundles.put({
    id: "context-ext",
    submissionId,
    digest: executionContextDigest(context),
    envelope: contextEnvelope,
    createdAt: 1,
    expiresAt: Date.now() + 60_000,
  } as never)

  await expect(createStoredChatDispatch({ loadKey })(row as never)).resolves.toEqual({
    status: "recovery_required",
    errorCode: "external_turn_recovery_required",
  })
  expect(mockSendPrompt).not.toHaveBeenCalled()

  const dispatchExternal = jest.fn(async () => ({ status: "dispatched" as const }))
  await expect(
    createStoredChatDispatch({ loadKey, dispatchExternal })(row as never)
  ).resolves.toEqual({ status: "dispatched" })
  expect(dispatchExternal).toHaveBeenCalledWith(row, input, context.externalDispatch)
  expect(mockSendPrompt).not.toHaveBeenCalled()
})
