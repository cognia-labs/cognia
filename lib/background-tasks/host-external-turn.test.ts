/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"
import { getDb } from "@/lib/db/schema"
import { createExternalAgentConfig } from "@/lib/db/external-agent-configs"
import { gatewaySessionId } from "@/lib/ai/agent/external/config/gateway-task"
import { defaultLoadSessionOwner } from "@/lib/ai/agent/external/runtimes/remote/remote-run-service"
import type { ChatSession, SendOptions } from "@cognia/agent-config-types"
import type { WorkReceiptV1 } from "@cognia/agent-config-types/work-submission"
import type { UIMessage } from "ai"
import type {
  AcpPermissionRequest,
  AcpPermissionResponse,
} from "@cognia/plugin-contract/types/agent/external-agent"
import { runHostExternalAutomatedTurn, type HostExternalTurnDeps } from "./host-external-turn"

jest.mock("@/lib/ai/agent/external/manager", () => ({ getExternalAgentManager: () => ({}) }))
jest.mock("@/lib/ai/agent/external/config/host-config-service", () => ({
  defaultReadinessAssessor: async () => async () => ({ status: "ready" }),
}))

const SESSION = {
  id: "chat-ext-1",
  title: "Codex Thread",
  projectId: "proj-1",
  workingDir: "/repo",
} as ChatSession

const RECEIPT: WorkReceiptV1 = {
  runId: "delivery-ext-1",
  turnId: "delivery-ext-1",
  submissionId: "work:delivery-ext-1",
} as WorkReceiptV1

const CONFIG = {
  id: "eac_codex",
  name: "Codex",
  protocol: "codex-app-server",
  transport: "stdio",
  enabled: true,
  lifecycleStatus: "ready",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as const

function makeDeps(patch: Partial<HostExternalTurnDeps> = {}) {
  const assistantRows: UIMessage[] = []
  const parkFinish = jest.fn(async () => undefined)
  const parkWait = jest.fn(async () => ({
    kind: "approved" as const,
    decision: { decision: "allow" as const },
  }))
  const deps: HostExternalTurnDeps = {
    bindContext: jest.fn(async () => undefined),
    markStarted: jest.fn(async () => true),
    settleTurn: jest.fn(async () => true),
    admitHostConfig: jest.fn(async () => ({
      ok: true as const,
      run: {
        runId: RECEIPT.runId,
        record: { configId: "eac_codex", revision: "rev-2" },
        config: CONFIG,
      },
    })),
    releaseHostConfig: jest.fn(async () => undefined),
    mountHostConfig: jest.fn(async (id) => id),
    placeAgent: jest.fn(async () => undefined),
    executeExternal: jest.fn(async () => ({
      success: true,
      sessionId: "ext-thread-2",
      finalResponse: "Build finished cleanly.",
      messages: [],
      steps: [],
      toolCalls: [],
      duration: 120,
      tokenUsage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    })),
    readSettings: jest.fn(async () => undefined),
    runAutoMode: jest.fn(async () => null),
    createPark: jest.fn(() => ({
      park: parkWait,
      finish: parkFinish,
      runId: () => RECEIPT.runId,
    })),
    writeAssistantRow: jest.fn(async (_sid, row) => {
      assistantRows.push(row)
    }),
    updateExternalLink: jest.fn(async () => undefined),
    recordUsage: jest.fn(async () => undefined),
    emitTurnEnded: jest.fn(),
    now: () => 1_700_000_000_000,
    newMessageId: () => "assistant-1",
    ...patch,
  }
  return { deps, assistantRows, parkWait, parkFinish }
}

describe("runHostExternalAutomatedTurn", () => {
  describe("production admission and session persistence", () => {
    beforeEach(setupDbTestFixture({ seeded: false }))

    it("leases the exact Host revision while mounting it and releases it after the turn", async () => {
      const { configId, revision, lifecycleGeneration } = await createExternalAgentConfig({
        config: CONFIG,
      })
      const { admitHostConfig: _admit, releaseHostConfig: _release, ...deps } = makeDeps().deps
      const leasedRevision = () => getDb().externalAgentConfigRevisions.get(revision)
      await runHostExternalAutomatedTurn(
        {
          session: SESSION,
          target: { kind: "host", configId, revision, lifecycleGeneration },
          text: "background done",
          messageId: "delivery-ext-1",
          receipt: RECEIPT,
          options: {} as SendOptions,
        },
        {
          ...deps,
          mountHostConfig: async (id, rev, config) => {
            expect([id, rev]).toEqual([configId, revision])
            expect(config).toMatchObject({ id: configId, createdAt: expect.any(Date) })
            expect((await leasedRevision())?.leaseRuns).toEqual([RECEIPT.runId])
            return id
          },
        }
      )
      expect(deps.executeExternal).toHaveBeenCalledTimes(1)
      expect((await leasedRevision())?.leaseRuns).toEqual([])
    })

    it.each(["local", "paired", "rotated"])(
      "persists a %s wake on the original chat",
      async (lane) => {
        const agentId = "eac_codex"
        const nativeId = "ext-thread-2"
        const externalSessionId = lane === "rotated" ? "ext-thread-1" : nativeId
        const previous = { agentId, nativeId: gatewaySessionId("old", "previous") }
        const row = {
          ...SESSION,
          engineSession: { engine: "external" as const, ...previous, generation: "thread-4" },
          remoteExternalOwners: {
            [`${agentId}:${externalSessionId}`]: {
              deviceId: "phone-a",
              revision: "rev-1",
              updatedAt: 1,
            },
          },
        }
        await getDb().sessions.put(row)
        const { updateExternalLink: _update, ...deps } = makeDeps().deps
        await runHostExternalAutomatedTurn(
          {
            session: row,
            target:
              lane === "local"
                ? { kind: "external", agentId }
                : {
                    kind: "host",
                    configId: agentId,
                    revision: "rev-2",
                    lifecycleGeneration: 1,
                    externalSessionId,
                  },
            text: "background done",
            messageId: "delivery-ext-1",
            receipt: RECEIPT,
            options: {} as SendOptions,
          },
          deps
        )
        expect(await defaultLoadSessionOwner(agentId, nativeId, row.id)).toMatchObject({
          revision: lane === "local" ? "rev-1" : "rev-2",
          deviceId: "phone-a",
        })
        expect((await getDb().sessions.get(row.id))?.engineSession).toMatchObject({
          engine: "external",
          agentId,
          nativeId,
          generation: "thread-4",
          retained: [previous],
        })
      }
    )
  })

  it("runs a host-owned external wake, persists assistant reply, updates owner link, settles and emits turn-end", async () => {
    const { deps, assistantRows, parkFinish } = makeDeps()

    await runHostExternalAutomatedTurn(
      {
        session: SESSION,
        target: {
          kind: "host",
          configId: "eac_codex",
          revision: "rev-2",
          lifecycleGeneration: 1,
          externalSessionId: "ext-thread-1",
        },
        text: "[background task update] shell exited 0",
        messageId: "delivery-ext-1",
        receipt: RECEIPT,
        options: { cwd: "/repo", permissionMode: "acceptEdits", model: "o3" } as SendOptions,
      },
      deps
    )

    expect(deps.bindContext).toHaveBeenCalledWith({
      runId: RECEIPT.runId,
      context: expect.objectContaining({
        cwd: "/repo",
        projectId: "proj-1",
        externalDispatch: expect.objectContaining({
          kind: "host",
          targetId: "eac_codex",
          externalSessionId: "ext-thread-1",
          configRevision: "rev-2",
          automatedTurnProducer: "background-result",
        }),
      }),
    })
    expect(deps.admitHostConfig).toHaveBeenCalledTimes(1)
    expect(deps.mountHostConfig).toHaveBeenCalledWith("eac_codex", "rev-2", expect.anything())
    expect(deps.executeExternal).toHaveBeenCalledWith(
      "eac_codex",
      "[background task update] shell exited 0",
      expect.objectContaining({
        sessionId: "ext-thread-1",
        workingDirectory: "/repo",
        permissionMode: "acceptEdits",
        model: "o3",
        onPermissionRequest: expect.any(Function),
      })
    )
    expect(assistantRows).toHaveLength(1)
    expect(assistantRows[0]).toMatchObject({
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Build finished cleanly.", state: "done" }],
    })
    expect(deps.updateExternalLink).toHaveBeenCalledWith(
      "chat-ext-1",
      "eac_codex",
      "ext-thread-2",
      "rev-2",
      "ext-thread-1"
    )
    expect(deps.recordUsage).toHaveBeenCalledTimes(1)
    expect(deps.settleTurn).toHaveBeenCalledWith("chat-ext-1", { outcome: "completed" })
    expect(deps.releaseHostConfig).toHaveBeenCalledWith(RECEIPT.runId)
    expect(parkFinish).toHaveBeenCalledWith("completed", undefined)
    expect(deps.emitTurnEnded).toHaveBeenCalledWith("chat-ext-1")
  })

  it("uses Auto-Review first and parks high-risk requests on createUnattendedPark for human phone approval", async () => {
    let capturedHandler: ((req: AcpPermissionRequest) => Promise<AcpPermissionResponse>) | undefined
    const { deps, parkWait } = makeDeps({
      runAutoMode: jest
        .fn()
        .mockResolvedValueOnce({ decision: "allow", reason: "safe test command" })
        .mockResolvedValueOnce(null),
      executeExternal: jest.fn(async (_id, _prompt, options) => {
        capturedHandler = options.onPermissionRequest as typeof capturedHandler
        const autoRes = await capturedHandler!({
          id: "r1",
          requestId: "r1",
          toolInfo: { name: "Bash" },
          rawInput: { command: "pnpm test" },
          options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }],
        } as never)
        expect(autoRes).toEqual({
          requestId: "r1",
          granted: true,
          optionId: "opt-allow",
          scope: "once",
        })

        const parkedRes = await capturedHandler!({
          id: "r2",
          requestId: "r2",
          toolInfo: { name: "gh_pr_create" },
          rawInput: { title: "ship" },
          options: [{ optionId: "opt-yes", name: "Allow", kind: "allow_once" }],
        } as never)
        expect(parkedRes).toEqual({
          requestId: "r2",
          granted: true,
          optionId: "opt-yes",
          scope: "once",
        })
        return {
          success: true,
          sessionId: "ext-thread-1",
          finalResponse: "PR created after approval.",
          messages: [],
          steps: [],
          toolCalls: [],
          duration: 50,
        }
      }),
    })

    await runHostExternalAutomatedTurn(
      {
        session: SESSION,
        target: { kind: "external", agentId: "codex-local", externalSessionId: "ext-thread-1" },
        text: "background done",
        messageId: "delivery-ext-1",
        receipt: RECEIPT,
        options: { cwd: "/repo", permissionMode: "acceptEdits" } as SendOptions,
      },
      deps
    )

    expect(parkWait).toHaveBeenCalledTimes(1)
    expect(deps.settleTurn).toHaveBeenCalledWith("chat-ext-1", { outcome: "completed" })
    expect(deps.emitTurnEnded).toHaveBeenCalledWith("chat-ext-1")
  })

  it("always settles the submission and emits turn-end even if host admission fails", async () => {
    const { deps } = makeDeps({
      admitHostConfig: jest.fn(async () => ({ ok: false as const, refusal: "stale_revision" })),
    })

    await expect(
      runHostExternalAutomatedTurn(
        {
          session: SESSION,
          target: {
            kind: "host",
            configId: "eac_codex",
            revision: "rev-old",
            lifecycleGeneration: 1,
          },
          text: "background done",
          messageId: "delivery-ext-1",
          receipt: RECEIPT,
          options: {} as SendOptions,
        },
        deps
      )
    ).rejects.toThrow("refused admission")

    expect(deps.settleTurn).toHaveBeenCalledWith("chat-ext-1", {
      outcome: "failed",
      errorCode: "host_config_admission_refused",
    })
    expect(deps.emitTurnEnded).toHaveBeenCalledWith("chat-ext-1")
  })
})
