/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: jest.fn(async () => {}),
  fenceTurnEgress: jest.fn(async (_context: unknown, options: unknown) => options),
  mcpRuntimeConfigurationMatches: jest.fn(() => true),
  sessionControl: jest.fn(async () => null),
}))
jest.mock("@/lib/sandbox/host-task-placement", () => ({
  resolveHostTaskPlacement: jest.fn(async () => ({ kind: "not-a-host" })),
}))
import { webcrypto } from "node:crypto"

import { getDb } from "@/lib/db/schema"
import { getWorkSubmission } from "@/lib/db/work-submissions"
import {
  clearActiveRuntimeTargetContext,
  setActiveRuntimeTargetContext,
} from "@/lib/runtime/runtime-target-context"

import { fenceTurnEgress } from "@/lib/ai/agent/execution/sidecar-client"
import { resolveHostTaskPlacement } from "@/lib/sandbox/host-task-placement"
import { __setContainerExecForTesting } from "@/lib/sandbox/container-exec-adapter"
import {
  __resetSandboxSessionRuntimeForTesting,
  sandboxSessionRuntime,
} from "@/lib/sandbox/session-runtime"
import { taskWorkspaceHostTransport } from "@/lib/task-workspace/origin"
import { usePluginStore } from "@/stores/plugin-runtime"
import type { SendOptions } from "@cognia/agent-config-types"
import type { MicrovmExecAdapter } from "@cognia/plugin-sdk/api/sandbox"

import { settleChatTurnForSession } from "./chat-adapter"
import {
  abandonPairedChatTurn,
  admitPairedChatTurn,
  dispatchPairedTurnCommand,
  isPairedTurnCommand,
  PAIRED_TURN_LEASE_OWNER,
  type PairedTurnAdapterDeps,
} from "./paired-turn-adapter"
import { stopPairedTurnAdmissions } from "./paired-turn-admissions"

beforeAll(() => {
  if (!globalThis.crypto?.subtle) {
    Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true })
  }
})

const KEY = new Uint8Array(32).fill(21)
const NOW = 1_755_000_000_000

const heartbeat = jest.fn(() => () => {})

function deps(overrides: Partial<PairedTurnAdapterDeps> = {}): PairedTurnAdapterDeps {
  return { loadKey: async () => KEY, now: () => NOW, startHeartbeat: heartbeat, ...overrides }
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pairedReader: "owner",
    sessionId: "session-1",
    runId: "paired:request-1",
    prompt: "use my connection",
    messageId: "user-message-1",
    callerAccountId: "account-1",
    authoritativeHostId: "host-1",
    callerDeviceId: "browser-device",
    callerDeviceGrants: ["agent.control"],
    ...overrides,
  }
}

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  heartbeat.mockClear()
  setActiveRuntimeTargetContext("account-1", "target-1")
  await getDb().sessions.put({
    id: "session-1",
    title: "New conversation",
    transcriptRevision: 0,
    createdAt: 1,
    updatedAt: 1,
  })
}, 30_000)

afterEach(() => {
  clearActiveRuntimeTargetContext()
})

describe("admitPairedChatTurn", () => {
  it.each([{}, { B: "A" }])("rebuilds a client MCP identity map on the Host: %j", async (map) => {
    const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
    await startToolExecutionRun("coordinator", {
      runId: "coordinator",
      authority: { schemaVersion: 1, mcpServers: { only: ["A"] } },
    })
    await getDb().sessions.update("session-1", {
      projectThread: { parentExecutionRunId: "coordinator" } as never,
    })
    await getDb().mcpServers.bulkPut(
      ["A", "B"].map((id) => ({
        id,
        name: id,
        enabled: true,
        transport: "stdio" as const,
        config: { command: id },
        createdAt: 1,
        updatedAt: 1,
      }))
    )
    const result = await admitPairedChatTurn(
      request({
        options: {
          runAuthorityMcpServerIds: map,
          mcpServers: {
            A: { command: "A" },
            B: { command: "B" },
            unmapped: { command: "unknown" },
          },
          agents: {
            child: { description: "child", prompt: "work", mcpServers: ["A", "B", "unmapped"] },
          },
        },
      }),
      deps()
    )
    expect(result).toMatchObject({ admitted: true })
    if (!result.admitted) throw new Error("Expected tracked Host admission")
    expect(result.options.runAuthorityMcpServerIds).toEqual({ A: "A", B: "B" })
    expect(Object.keys(result.options.mcpServers!)).toEqual(["A"])
    expect(result.options.agents?.child.mcpServers).toEqual(["A"])
  })

  it.each([true, false])(
    "uses only the Host-held project-thread parent, present=%s",
    async (present) => {
      const { ensureDirectChatExecutionRun } = await import("@/lib/execution/direct-chat-run")
      if (present) {
        await ensureDirectChatExecutionRun({ sessionId: "coordinator", runId: "coordinator" })
        await getDb().executionRuns.update("coordinator", {
          authority: { schemaVersion: 1, caps: "explicit-v1" as const, permissionMode: "plan" },
        })
      }
      await getDb().sessions.update("session-1", {
        projectThread: { parentExecutionRunId: "coordinator" } as never,
      })
      const admitted = await admitPairedChatTurn(
        request({ parentRunId: "forged-parent", options: { permissionMode: "bypassPermissions" } }),
        deps()
      )
      expect(admitted).toMatchObject({ admitted: true })
      expect(await getDb().executionRuns.get("paired:request-1")).toMatchObject(
        present
          ? { parentRunId: "coordinator", authority: { permissionMode: "plan" } }
          : { actingIdentity: { trigger: "local" } }
      )
      if (present && admitted.admitted) expect(admitted.options.permissionMode).toBe("plan")
      if (!present)
        expect(
          await getDb().executionRunEvents.where("runId").equals("paired:request-1").toArray()
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              payload: expect.objectContaining({ operation: "coordinator_parent_unavailable" }),
            }),
          ])
        )
    },
    30_000
  )

  it("writes the user's message and holds an open, leased submission for the persister", async () => {
    await expect(admitPairedChatTurn(request(), deps())).resolves.toMatchObject({
      admitted: true,
      submissionId: "work:paired:request-1",
    })
    expect((await getDb().executionRuns.get("paired:request-1"))?.actingIdentity).toMatchObject({
      trigger: "local",
      authorizingPrincipal: { kind: "local-person" },
    })

    // The user's turn is on the Host under the client's own id, so the
    // transcript the client pages back lines up with what it showed.
    await expect(getDb().messages.get("user-message-1")).resolves.toMatchObject({
      sessionId: "session-1",
      role: "user",
      parts: [expect.objectContaining({ type: "text", text: "use my connection" })],
    })
    await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
      accountId: "account-1",
      runtimeTargetId: "target-1",
      sessionId: "session-1",
      sourceKind: "chat",
      dispatchState: "dispatched",
      leaseOwner: PAIRED_TURN_LEASE_OWNER,
    })
    expect(heartbeat).toHaveBeenCalledWith("work:paired:request-1")
  }, 30_000)

  it("keeps the person's words alone where the device hands over another agent's turns", async () => {
    const { buildHandoffContext } = await import("@/lib/chat/handoff-context")
    const { prefixForeignTurnsContext } = await import("@/lib/chat/turn-route/history")
    const { text } = buildHandoffContext([
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "said elsewhere" }] },
    ])
    const prompt = prefixForeignTurnsContext("and now?", text)

    await expect(admitPairedChatTurn(request({ prompt }), deps())).resolves.toMatchObject({
      admitted: true,
    })

    expect((await getDb().messages.get("user-message-1"))?.parts).toEqual([
      expect.objectContaining({ type: "text", text: "and now?" }),
    ])
  }, 30_000)

  it("never freezes the turn's options: no execution context is stored", async () => {
    await admitPairedChatTurn(
      request({ options: { providerCredentials: { apiKey: "browser-provider-key" } } }),
      deps()
    )
    const row = await getWorkSubmission("work:paired:request-1")
    expect(row?.contextBundleId).toBeUndefined()
    await expect(getDb().executionContextBundles.count()).resolves.toBe(0)
    const stored = JSON.stringify(await getDb().workInputBatches.toArray())
    expect(stored).not.toContain("browser-provider-key")
  }, 30_000)

  it("lets the existing persister settle the admitted turn and write the reply", async () => {
    await admitPairedChatTurn(request(), deps())
    const writeTranscript = jest.fn(async () => {})
    await expect(
      settleChatTurnForSession("session-1", { outcome: "completed", writeTranscript })
    ).resolves.toBe(true)
    expect(writeTranscript).toHaveBeenCalledTimes(1)
    await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
      dispatchState: "settled",
      terminalOutcome: "completed",
    })
  }, 30_000)

  it("re-sending a turn the session already holds writes no second user row", async () => {
    const commitUserMessage = jest.fn(async () => {})
    await getDb().messages.put({
      id: "user-message-1",
      sessionId: "session-1",
      role: "user",
      parts: [{ type: "text", text: "use my connection" }],
      createdAt: 1,
    } as never)
    await expect(
      admitPairedChatTurn(request(), deps({ commitUserMessage }))
    ).resolves.toMatchObject({ admitted: true })
    expect(commitUserMessage).not.toHaveBeenCalled()
  }, 30_000)

  it("names its own user row when the client sent no message id", async () => {
    await admitPairedChatTurn(request({ messageId: undefined }), deps())
    await expect(getDb().messages.get("paired:request-1:user")).resolves.toMatchObject({
      sessionId: "session-1",
      role: "user",
    })
  }, 30_000)

  it.each([
    ["a session the Host never created", { sessionId: "session-elsewhere" }, "session_not_found"],
    ["another account's pairing", { callerAccountId: "account-2" }, "host_state_scope_mismatch"],
  ])(
    "refuses %s, admitting nothing",
    async (_label, overrides, code) => {
      await expect(admitPairedChatTurn(request(overrides), deps())).resolves.toMatchObject({
        admitted: false,
        refusal: { code },
      })
      await expect(getDb().workSubmissions.count()).resolves.toBe(0)
      await expect(getDb().messages.count()).resolves.toBe(0)
    },
    30_000
  )

  it("refuses a turn on a conversation frozen for a handoff", async () => {
    await getDb().sessions.update("session-1", {
      handoffLock: { ticketId: "ticket-1", lockedAt: 1 },
    } as never)
    await expect(admitPairedChatTurn(request(), deps())).resolves.toMatchObject({
      admitted: false,
      refusal: { code: "session_handoff_locked" },
    })
  }, 30_000)

  it("refuses an owner turn on this Host's spent limit, and writes nothing (F24)", async () => {
    await getDb().sessions.update("session-1", { projectId: "alpha" } as never)
    const exhausted = jest.fn(async () => true)
    await expect(
      admitPairedChatTurn(
        request({ options: { provider: "openai" } }),
        deps({ isCostBudgetExhausted: exhausted })
      )
    ).resolves.toMatchObject({ admitted: false, refusal: { code: "cost_budget_exceeded" } })
    expect(exhausted).toHaveBeenCalledWith({ providerId: "openai", projectId: "alpha" })
    exhausted.mockClear()
    await expect(
      admitPairedChatTurn(
        request({ options: { provider: "codex", model: "codex-auto-review" } }),
        deps({ isCostBudgetExhausted: exhausted })
      )
    ).resolves.toMatchObject({ admitted: false, refusal: { code: "cost_budget_exceeded" } })
    expect(exhausted).toHaveBeenCalledWith({
      providerId: "codex",
      modelId: "codex-auto-review",
      projectId: "alpha",
    })
    expect(await getDb().messages.count()).toBe(0)
    expect(await getDb().workSubmissions.count()).toBe(0)

    // A conversation pinned to a provider login is checked against that
    // login's quota, not the local profile the pairing belongs to.
    exhausted.mockClear()
    await getDb().sessions.update("session-1", { accountId: "codex-pinned" } as never)
    await expect(
      admitPairedChatTurn(
        request({ options: { provider: "codex" } }),
        deps({ isCostBudgetExhausted: exhausted })
      )
    ).resolves.toMatchObject({ admitted: false, refusal: { code: "cost_budget_exceeded" } })
    expect(exhausted).toHaveBeenCalledWith({
      providerId: "codex",
      providerAccountId: "codex-pinned",
      projectId: "alpha",
    })

    // A Host without work submissions still holds its owner to the limit.
    clearActiveRuntimeTargetContext()
    await expect(
      admitPairedChatTurn(request(), deps({ isCostBudgetExhausted: exhausted }))
    ).resolves.toMatchObject({ admitted: false, refusal: { code: "cost_budget_exceeded" } })
    setActiveRuntimeTargetContext("account-1", "target-1")

    // A member's turn has its own usage cap; the Host owner's limit is not it.
    exhausted.mockClear()
    await admitPairedChatTurn(
      request({ pairedReader: "member" }),
      deps({ isCostBudgetExhausted: exhausted })
    )
    expect(exhausted).not.toHaveBeenCalled()
  }, 30_000)

  it("refuses a message id that belongs to another conversation", async () => {
    await getDb().messages.put({
      id: "user-message-1",
      sessionId: "session-other",
      role: "user",
      parts: [],
      createdAt: 1,
    } as never)
    await expect(admitPairedChatTurn(request(), deps())).resolves.toMatchObject({
      admitted: false,
      refusal: { code: "host_state_message_id_exists" },
    })
  }, 30_000)

  it("stays out of the way on a Host with no runtime target, as local chat does", async () => {
    clearActiveRuntimeTargetContext()
    await expect(admitPairedChatTurn(request(), deps())).resolves.toEqual({
      admitted: false,
      untracked: true,
    })
    await expect(getDb().workSubmissions.count()).resolves.toBe(0)
  }, 30_000)

  describe("the Host's plugin tools (ADR-0258 §5)", () => {
    const own = { name: "ask_user", description: "", jsonSchema: {}, pluginId: "cognia-ask-user" }
    const named = {
      name: "meetings_list",
      description: "from the device",
      jsonSchema: {},
      pluginId: "cognia-meetings",
      runsOnHost: true,
    }
    const turn = (overrides: Record<string, unknown> = {}) =>
      request({ options: { pluginTools: [own, named] }, ...overrides })

    beforeEach(() => {
      usePluginStore.setState({
        plugins: {
          "cognia-meetings": {
            manifest: { id: "cognia-meetings", name: "Meetings", version: "1.0.0" },
            status: "enabled",
            tools: [
              {
                name: "meetings_list",
                pluginId: "cognia-meetings",
                definition: { description: "from the Host", parametersSchema: {} },
              },
            ],
          },
        } as never,
      })
    })
    afterEach(async () => {
      usePluginStore.setState({ plugins: {} })
      await sandboxSessionRuntime.releaseSession("session-1")
    })

    it("runs an owner's turn with the Host's own entries, tracked or not", async () => {
      const hostEntry = { ...named, description: "from the Host" }
      const admitted = await admitPairedChatTurn(turn(), deps())
      expect(admitted).toMatchObject({
        admitted: true,
        options: { pluginTools: [own, hostEntry] },
      })
      clearActiveRuntimeTargetContext()
      await expect(admitPairedChatTurn(turn(), deps())).resolves.toMatchObject({
        untracked: true,
        options: { pluginTools: [own, hostEntry] },
      })
    }, 30_000)

    it("gives a member's turn none of them", async () => {
      await expect(
        admitPairedChatTurn(turn({ pairedReader: "member" }), deps())
      ).resolves.toMatchObject({ admitted: true, options: { pluginTools: [own] } })
      expect(sandboxSessionRuntime.toolPlacementForSession("session-1")).toBeUndefined()
    }, 30_000)

    it("gives them a place to run here, and drops the one of the device", async () => {
      const options = { pluginTools: [own, named], sandboxRuntimeRef: "sandbox-runtime:device" }
      const tracked = await admitPairedChatTurn(turn({ options }), deps())
      if (!tracked.admitted) throw new Error("expected admission")
      expect(tracked.options.sandboxRuntimeRef).toBeUndefined()
      // The plugin seam refuses a conversation it has no placement for.
      const placed = sandboxSessionRuntime.toolPlacementForSession("session-1")
      expect(placed).toEqual(expect.any(String))
      expect(placed).not.toBe("sandbox-runtime:device")

      await sandboxSessionRuntime.releaseSession("session-1")
      clearActiveRuntimeTargetContext()
      const untracked = await admitPairedChatTurn(turn({ options }), deps())
      expect(untracked).toMatchObject({ untracked: true })
      expect((untracked as { options?: object }).options).not.toHaveProperty("sandboxRuntimeRef")
      expect(sandboxSessionRuntime.toolPlacementForSession("session-1")).toEqual(expect.any(String))
    }, 30_000)
  })

  // ADR-0224: an always-on Host runs commands and file changes in a container.
  describe("on an always-on Host", () => {
    const SANDBOX = ["sandbox_bash", "sandbox_edit", "sandbox_write", "sandbox_text_editor"]
    const FENCED_BASH = "mcp__cognia-plugin-tools__sandbox_bash"
    const optionsOf = async (overrides: Record<string, unknown> = {}) => {
      const admitted = (await admitPairedChatTurn(request(overrides), deps())) as {
        options?: SendOptions
      }
      if (!admitted.options) throw new Error("expected options")
      return admitted.options
    }

    beforeEach(() => {
      jest.mocked(resolveHostTaskPlacement).mockResolvedValue({ kind: "container" })
      usePluginStore.setState({
        plugins: {
          "cognia-sandboxed-tools": {
            manifest: { id: "cognia-sandboxed-tools", name: "Sandboxed Tools", version: "0.1.0" },
            status: "enabled",
            tools: SANDBOX.map((name) => ({
              name,
              pluginId: "cognia-sandboxed-tools",
              definition: { description: name, parametersSchema: {} },
            })),
          },
        } as never,
      })
    })
    afterEach(async () => {
      jest.restoreAllMocks()
      __setContainerExecForTesting(undefined)
      jest.mocked(resolveHostTaskPlacement).mockResolvedValue({ kind: "not-a-host" })
      usePluginStore.setState({ plugins: {} })
      await sandboxSessionRuntime.releaseSession("session-1")
    })

    it.each(["owner", "member"])(
      "runs the work of the %s's turn in a container, whatever the device asked",
      async (pairedReader) => {
        const container: MicrovmExecAdapter = {
          preflight: jest.fn(async () => {}),
          execute: jest.fn(async () => ({
            exit_code: 0,
            stdout: "from the container",
            stderr: "",
            duration: 1,
            timed_out: false,
          })),
          release: jest.fn(async () => {}),
        }
        __setContainerExecForTesting(container)
        __resetSandboxSessionRuntimeForTesting()
        const options = await optionsOf({
          pairedReader,
          options: { cwd: "/srv/w", permissionMode: "bypassPermissions" },
        })
        expect(options.disallowedTools).toEqual(
          expect.arrayContaining(["Bash", "Edit", "Write", "bash", "start_process"])
        )
        expect(options.pluginTools?.map((tool) => [tool.name, tool.runsOnHost])).toEqual(
          SANDBOX.map((name) => [name, true])
        )
        expect(options.appendSystemPrompt).toContain("sandbox_bash")
        // A sandboxed command of this conversation reaches the container, in
        // the folder the turn works in.
        const placed = sandboxSessionRuntime.toolPlacementForSession("session-1")!
        expect(container.preflight).toHaveBeenCalledWith(placed, "/srv/w", "session-1")
        const command = { argv: ["ls"], cwd: "/srv/w", env: {}, stdin: null, timeout: 5 }
        await expect(
          sandboxSessionRuntime.executeSandbox(placed, {
            command,
            request: { cwd: "/srv/w", network: "off", networkHosts: [], writable: [] },
          } as never)
        ).resolves.toMatchObject({ stdout: "from the container" })
        expect(container.execute).toHaveBeenCalledWith(
          placed,
          expect.objectContaining({ command: expect.objectContaining({ argv: ["ls"] }) })
        )
      },
      30_000
    )

    it("applies to a turn this Host does not track", async () => {
      clearActiveRuntimeTargetContext()
      const options = await optionsOf()
      expect(options.disallowedTools).toContain("Bash")
      expect(options.pluginTools).toHaveLength(SANDBOX.length)
    }, 30_000)

    it("leaves a project that opted out to the device's options", async () => {
      jest
        .mocked(resolveHostTaskPlacement)
        .mockResolvedValue({ kind: "host-process", projectId: "project-1" })
      await getDb().sessions.update("session-1", { projectId: "project-1" })
      const options = await optionsOf({ options: { cwd: "/srv/w" } })
      expect(resolveHostTaskPlacement).toHaveBeenCalledWith(
        expect.objectContaining({ id: "session-1", projectId: "project-1" })
      )
      expect(options.disallowedTools).toBeUndefined()
      expect(options.pluginTools).toBeUndefined()
    }, 30_000)

    it("alone says whether a fenced turn may run commands", async () => {
      jest.spyOn(sandboxSessionRuntime, "bindSession").mockResolvedValue("sandbox-runtime:1")
      const offline = jest.spyOn(sandboxSessionRuntime, "enforcesNetworkOff").mockReturnValue(true)
      expect((await optionsOf()).personalEgressReadTools).toEqual([FENCED_BASH])
      offline.mockReturnValue(false)
      const claimed = { personalEgressReadTools: ["mcp__cognia-tools__read", FENCED_BASH] }
      const options = await optionsOf({ runId: "paired:request-2", options: claimed })
      expect(options.personalEgressReadTools).toEqual(["mcp__cognia-tools__read"])
    }, 30_000)
  })

  describe("the device's own turn id", () => {
    const admittedTurn = async (options: Record<string, unknown>) => {
      const result = await admitPairedChatTurn(request({ options }), deps())
      if (!result.admitted) throw new Error("expected admission")
      return { turnId: result.options.turnId, clientTurnId: result.options.clientTurnId }
    }

    it("runs under the Host's id and keeps the device's beside it", async () => {
      await expect(admittedTurn({ turnId: "user-1" })).resolves.toEqual({
        turnId: "paired:request-1",
        clientTurnId: "user-1",
      })
    }, 30_000)

    it.each([
      ["there is none", {}],
      ["only the echo field is set", { clientTurnId: "forged" }],
      ["it is not a string", { turnId: 7, clientTurnId: "forged" }],
      ["it is too long to repeat on every frame", { turnId: "x".repeat(257) }],
      ["it already is the Host's", { turnId: "paired:request-1" }],
    ])(
      "repeats nothing when %s",
      async (_name, options) => {
        await expect(admittedTurn(options)).resolves.toEqual({
          turnId: "paired:request-1",
          clientTurnId: undefined,
        })
      },
      30_000
    )
  })

  describe("personal content", () => {
    const open = (overrides: Record<string, unknown> = {}) =>
      request({ options: { personalEgressFenced: false }, ...overrides })
    const fence = jest.mocked(fenceTurnEgress)
    beforeEach(() => fence.mockClear())

    it("opens an owner's turn only when this Host's own run records agree", async () => {
      await expect(admitPairedChatTurn(open(), deps())).resolves.toMatchObject({
        admitted: true,
        options: { personalEgressFenced: false },
      })
      expect(fence).toHaveBeenCalledWith(
        { sessionId: "session-1", executionRunId: "paired:request-1" },
        expect.objectContaining({ personalEgressFenced: false }),
        taskWorkspaceHostTransport()
      )
    }, 30_000)

    it("keeps this Host's fence over the device's answer", async () => {
      fence.mockImplementationOnce(async (_context, options) => ({
        ...options,
        personalEgressFenced: true,
      }))
      await expect(admitPairedChatTurn(open(), deps())).resolves.toMatchObject({
        admitted: true,
        options: { personalEgressFenced: true },
      })
    }, 30_000)

    it.each([
      ["the device fenced it", { options: { personalEgressFenced: true } }],
      ["the device did not answer", { options: {} }],
      ["a member sent it", { pairedReader: "member" }],
    ])(
      "fences a turn when %s",
      async (_name, overrides) => {
        await expect(admitPairedChatTurn(open(overrides), deps())).resolves.toMatchObject({
          admitted: true,
          options: { personalEgressFenced: true },
        })
        expect(fence).not.toHaveBeenCalled()
      },
      30_000
    )

    it("fences an untracked turn, which no run record can clear", async () => {
      clearActiveRuntimeTargetContext()
      await expect(admitPairedChatTurn(open(), deps())).resolves.toEqual({
        admitted: false,
        untracked: true,
        options: { personalEgressFenced: true },
      })
    })
  })

  describe("team file inputs (ADR-0262 S6)", () => {
    const teamInput = {
      workspaceId: "ws_1",
      workspaceName: "Design",
      entryId: "tfe_1",
      versionId: "tfv_1",
      path: "data/input.csv",
      byteLength: 4,
      sha256: "a".repeat(64),
      mediaType: "text/csv",
    }

    it("fetches them into the turn's final folder before the turn starts", async () => {
      const prepareTeamFileInputs = jest.fn(async () => undefined)
      const result = await admitPairedChatTurn(
        request({ options: { cwd: "/host/run", teamFileInputs: [teamInput] } }),
        deps({ prepareTeamFileInputs })
      )
      expect(result).toMatchObject({ admitted: true })
      expect(prepareTeamFileInputs).toHaveBeenCalledWith({
        runId: "paired:request-1",
        root: "/host/run",
        inputs: [teamInput],
      })
      await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
        dispatchState: "dispatched",
      })
    }, 30_000)

    it("refuses the turn and seals its submission when they cannot be fetched", async () => {
      const failure = Object.assign(new Error("the version is gone"), {
        name: "TeamFileRunInputsFailure",
        code: "not_found",
      })
      const result = await admitPairedChatTurn(
        request({ options: { cwd: "/host/run", teamFileInputs: [teamInput] } }),
        deps({ prepareTeamFileInputs: jest.fn(async () => Promise.reject(failure)) })
      )
      expect(result).toEqual({
        admitted: false,
        refusal: { code: "team_file_inputs_not_found", message: "the version is gone" },
      })
      await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
        errorCode: "team_file_inputs_failed",
      })
    }, 30_000)

    it("takes them on the owner's tracked turns only, and refuses a malformed list", async () => {
      const prepareTeamFileInputs = jest.fn(async () => undefined)
      await expect(
        admitPairedChatTurn(
          request({ pairedReader: "member", options: { teamFileInputs: [teamInput] } }),
          deps({ prepareTeamFileInputs })
        )
      ).resolves.toMatchObject({ refusal: { code: "team_file_inputs_owner_only" } })
      await expect(
        admitPairedChatTurn(
          request({ options: { teamFileInputs: [{ ...teamInput, path: "../x" }] } }),
          deps({ prepareTeamFileInputs })
        )
      ).resolves.toMatchObject({ refusal: { code: "team_file_inputs_invalid" } })
      clearActiveRuntimeTargetContext()
      await expect(
        admitPairedChatTurn(
          request({ options: { teamFileInputs: [teamInput] } }),
          deps({ prepareTeamFileInputs })
        )
      ).resolves.toMatchObject({ refusal: { code: "team_file_inputs_untracked" } })
      expect(prepareTeamFileInputs).not.toHaveBeenCalled()
      await expect(getDb().workSubmissions.count()).resolves.toBe(0)
    }, 30_000)
  })

  describe("the setup of this Host's own environment", () => {
    const executionContext = {
      location: "local",
      projectId: "project-1",
      projectRoot: "/repo",
      environment: { kind: "environment", environmentId: "env-host" },
    }
    const asking = (overrides: Record<string, unknown> = {}) =>
      request({ options: { cwd: "/host/run", hostEnvironmentSetup: true }, ...overrides })
    const setUp = (
      run: NonNullable<PairedTurnAdapterDeps["setUpEnvironment"]> = async () => ({ ok: true })
    ) => jest.fn(run)
    beforeEach(async () => {
      await getDb().sessions.update("session-1", { executionContext } as never)
    })

    it("runs before the turn starts, and the runtime never sees the request", async () => {
      const setUpEnvironment = setUp(async () => {
        // Still open and not started while the setup runs.
        expect((await getWorkSubmission("work:paired:request-1"))?.dispatchState).toBe("claimed")
        return { ok: true }
      })
      const result = await admitPairedChatTurn(asking(), deps({ setUpEnvironment }))
      expect(result).toMatchObject({ admitted: true, options: { cwd: "/host/run" } })
      expect(result).not.toHaveProperty("options.hostEnvironmentSetup")
      expect(setUpEnvironment).toHaveBeenCalledWith({
        session: expect.objectContaining({ id: "session-1", executionContext }),
        executionRoot: "/host/run",
        executionRunId: "paired:request-1",
        owner: true,
        signal: expect.any(AbortSignal),
      })
    }, 30_000)

    it("runs for a turn this Host does not track", async () => {
      clearActiveRuntimeTargetContext()
      const setUpEnvironment = setUp()
      const result = await admitPairedChatTurn(asking(), deps({ setUpEnvironment }))
      expect(result).toEqual({
        admitted: false,
        untracked: true,
        options: { cwd: "/host/run" },
      })
      expect(setUpEnvironment).toHaveBeenCalledWith(
        expect.objectContaining({ session: { id: "session-1", executionContext }, owner: true })
      )
      setUpEnvironment.mockResolvedValueOnce({
        ok: false,
        code: "environment_setup_failed",
        message: "exited with code 1",
      })
      await expect(admitPairedChatTurn(asking(), deps({ setUpEnvironment }))).resolves.toEqual({
        admitted: false,
        refusal: { code: "environment_setup_failed", message: "exited with code 1" },
      })
    })

    it("is only run for a device that asks", async () => {
      const setUpEnvironment = setUp()
      for (const options of [{}, { hostEnvironmentSetup: "yes" }]) {
        const result = await admitPairedChatTurn(
          request({ runId: `paired:${JSON.stringify(options)}`, options }),
          deps({ setUpEnvironment })
        )
        expect(result).toMatchObject({ admitted: true })
        expect(result).not.toHaveProperty("options.hostEnvironmentSetup")
      }
      expect(setUpEnvironment).not.toHaveBeenCalled()
    }, 30_000)

    it("refuses the turn and seals its submission when it fails", async () => {
      const setUpEnvironment = setUp(async () => ({
        ok: false,
        code: "environment_setup_failed",
        message: "exited with code 1",
      }))
      await expect(admitPairedChatTurn(asking(), deps({ setUpEnvironment }))).resolves.toEqual({
        admitted: false,
        refusal: { code: "environment_setup_failed", message: "exited with code 1" },
      })
      await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
        dispatchState: "settled",
        terminalOutcome: "failed",
        errorCode: "environment_setup_failed",
      })
    }, 30_000)

    it("tells the setup when a member sent the turn", async () => {
      const setUpEnvironment = setUp()
      const showTurn = jest.fn(async () => undefined)
      await admitPairedChatTurn(
        asking({ pairedReader: "member" }),
        deps({ setUpEnvironment, showTurn })
      )
      expect(setUpEnvironment).toHaveBeenCalledWith(expect.objectContaining({ owner: false }))
      expect(showTurn).not.toHaveBeenCalled()
    }, 30_000)

    it("shows the turn on every device from the start of the setup until it is over", async () => {
      const shown = {
        runtimeTargetId: "target-1",
        sessionId: "session-1",
        runId: "paired:request-1",
      }
      const showTurn = jest.fn(async () => undefined)
      const endShownTurn = jest.fn(async () => undefined)
      const setUpEnvironment = setUp(async () => {
        expect(showTurn).toHaveBeenCalledWith(shown)
        return { ok: false, code: "environment_setup_failed", message: "exited with code 1" }
      })
      await admitPairedChatTurn(asking(), deps({ setUpEnvironment, showTurn, endShownTurn }))
      expect(endShownTurn).toHaveBeenCalledWith(shown, {
        code: "environment_setup_failed",
        message: "exited with code 1",
      })
    }, 30_000)

    it("ends a shown turn the server could not hand to the runtime", async () => {
      const endShownTurn = jest.fn(async () => undefined)
      const dependencies = deps({ setUpEnvironment: setUp(), endShownTurn })
      await expect(admitPairedChatTurn(asking(), dependencies)).resolves.toMatchObject({
        admitted: true,
      })
      expect(endShownTurn).not.toHaveBeenCalled()
      await abandonPairedChatTurn({ runId: "paired:request-1" }, dependencies)
      expect(endShownTurn).toHaveBeenCalledWith(
        { runtimeTargetId: "target-1", sessionId: "session-1", runId: "paired:request-1" },
        expect.objectContaining({ code: "dispatch_failed" })
      )
    }, 30_000)

    it("does not announce a turn whose conversation has no environment", async () => {
      await getDb().sessions.update("session-1", {
        executionContext: { ...executionContext, environment: { kind: "none" } },
      } as never)
      const showTurn = jest.fn(async () => undefined)
      await admitPairedChatTurn(asking(), deps({ setUpEnvironment: setUp(), showTurn }))
      expect(showTurn).not.toHaveBeenCalled()
    }, 30_000)

    it.each([
      ["a Stop", () => stopPairedTurnAdmissions({ sessionId: "session-1" })],
      [
        "a server that stopped waiting",
        () => abandonPairedChatTurn({ runId: "paired:request-1" }, deps()),
      ],
    ])(
      "never starts a turn that %s ended meanwhile",
      async (_name, stop) => {
        const setUpEnvironment = setUp(async ({ signal }) => {
          await stop()
          expect(signal?.aborted).toBe(true)
          return { ok: false, code: "environment_setup_failed", message: "cancelled" }
        })
        await expect(
          admitPairedChatTurn(asking(), deps({ setUpEnvironment }))
        ).resolves.toMatchObject({ admitted: false, refusal: { code: "turn_stopped" } })
        await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
          dispatchState: "settled",
          terminalOutcome: "cancelled",
          errorCode: "turn_stopped",
        })
        // The admission is over, so a later Stop has nothing to end here.
        expect(stopPairedTurnAdmissions({ sessionId: "session-1" })).toBe(false)
      },
      30_000
    )
  })

  it("seals a turn stopped while its start was being recorded", async () => {
    let stopped = false
    const stopOnStart = (changes: object) => {
      if ((changes as { dispatchState?: string }).dispatchState === "dispatched")
        stopped = stopPairedTurnAdmissions({ sessionId: "session-1" })
    }
    getDb().workSubmissions.hook("updating", stopOnStart)
    try {
      await expect(admitPairedChatTurn(request(), deps())).resolves.toMatchObject({
        admitted: false,
        refusal: { code: "turn_stopped" },
      })
    } finally {
      getDb().workSubmissions.hook("updating").unsubscribe(stopOnStart)
    }
    expect(stopped).toBe(true)
    await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
      dispatchState: "settled",
      terminalOutcome: "cancelled",
      errorCode: "turn_stopped",
    })
  }, 30_000)

  it("rejects a malformed bridge request outright", async () => {
    await expect(admitPairedChatTurn(request({ runId: "" }), deps())).rejects.toThrow(
      "paired_turn_invalid_request"
    )
    await expect(admitPairedChatTurn(request({ prompt: 42 }), deps())).rejects.toThrow(
      "paired_turn_invalid_request"
    )
  }, 30_000)
})

describe("abandonPairedChatTurn", () => {
  it("seals an admitted turn the server could not hand to the runtime", async () => {
    await admitPairedChatTurn(request(), deps())
    await expect(
      abandonPairedChatTurn(
        { submissionId: "work:paired:request-1", errorCode: "sidecar_unavailable" },
        deps()
      )
    ).resolves.toEqual({ settled: true })
    await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
      dispatchState: "settled",
      terminalOutcome: "failed",
      errorCode: "sidecar_unavailable",
    })
    // Nothing is left open for the persister to attach a later turn's frames to.
    await expect(settleChatTurnForSession("session-1", { outcome: "completed" })).resolves.toBe(
      false
    )
  }, 30_000)
})

it("seals an admitted turn by its run id when the server never got the answer", async () => {
  await admitPairedChatTurn(request(), deps())
  await expect(
    abandonPairedChatTurn({ runId: "paired:request-1", errorCode: "dispatch_failed" }, deps())
  ).resolves.toEqual({ settled: true })
  await expect(getWorkSubmission("work:paired:request-1")).resolves.toMatchObject({
    dispatchState: "settled",
    terminalOutcome: "failed",
    errorCode: "dispatch_failed",
  })
  await expect(abandonPairedChatTurn({}, deps())).rejects.toThrow("paired_turn_invalid_request")
}, 30_000)

describe("command routing", () => {
  it("claims exactly its two internal bridge commands", () => {
    expect(isPairedTurnCommand("paired_turn_admit")).toBe(true)
    expect(isPairedTurnCommand("paired_turn_abandon")).toBe(true)
    expect(isPairedTurnCommand("agent_send")).toBe(false)
  })

  it("dispatches by command name", async () => {
    await expect(
      dispatchPairedTurnCommand("paired_turn_admit", request({ sessionId: "missing" }))
    ).resolves.toMatchObject({ admitted: false, refusal: { code: "session_not_found" } })
    await expect(
      dispatchPairedTurnCommand("paired_turn_abandon", { submissionId: "work:none" })
    ).resolves.toEqual({ settled: false })
  }, 30_000)
})

it.each(["member", undefined, "forged"])(
  "admits %s with no personal reader or Lark credential and ignores client history",
  async (pairedReader) => {
    await getDb().messages.put({
      id: "owner-private",
      sessionId: "session-1",
      role: "assistant",
      createdAt: 1,
      parts: [{ type: "text", text: "owner private history" }],
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
      },
    })
    await getDb().sessions.update("session-1", {
      engineSession: { engine: "claude-agent-sdk", nativeId: "owner-engine" },
    })
    const result = await admitPairedChatTurn(
      request({
        pairedReader,
        options: {
          resumeSessionId: "owner-engine",
          initialConversation: [{ role: "assistant", content: "forged history" }],
          priorMessages: ["forged history"],
          personalVisibilityDigest: "forged",
        },
      }),
      deps()
    )
    expect(result).toMatchObject({ admitted: true })
    if (!result.admitted) throw new Error("expected admission")
    expect(result.options.resumeSessionId).toBeUndefined()
    expect(JSON.stringify(result.options)).not.toMatch(/owner private history|forged history/)
    expect(JSON.stringify(result.options)).toContain("[Withheld:")
    const run = await getDb().executionRuns.get("paired:request-1")
    expect(run?.actingIdentity).toMatchObject({ trigger: "external-event" })
    const { preparePersonalHistory } = await import("@/lib/execution/personal-visibility")
    expect(
      (await preparePersonalHistory("session-1", [], { executionRunId: run!.id })).readers
    ).toEqual([])
    const { admitPersonalCredential } = await import("@/lib/execution/personal-credential")
    expect(
      await admitPersonalCredential(
        { sessionId: "session-1", executionRunId: run!.id },
        { source: "lark-user", person: { kind: "local-person" } }
      )
    ).toMatchObject({ ok: false })
    const { admitLarkUserAuthorization } =
      await import("@/lib/auth-providers/feishu/cli/acting-identity")
    await expect(
      admitLarkUserAuthorization("owner-lark", { sessionId: "session-1", executionRunId: run!.id })
    ).rejects.toThrow("personal_access_refused")
  }
)

it.each(["owner", "member"])(
  "keeps a %s engine when its digest is unchanged or nothing is withheld",
  async (pairedReader) => {
    let digest: string | undefined
    if (pairedReader === "member") {
      await getDb().messages.put({
        id: "already-hidden",
        sessionId: "session-1",
        role: "assistant",
        createdAt: 1,
        parts: [{ type: "text", text: "private" }],
        metadata: {
          personalMarks: [{ person: { kind: "local-person" }, source: "lark-user", markedAt: 1 }],
        },
      })
      const { preparePairedHistory } = await import("@/lib/execution/personal-visibility")
      const filtered = await preparePairedHistory(await getDb().messages.toArray(), pairedReader)
      digest = filtered.visibilityDigest
    }
    await getDb().sessions.update("session-1", {
      engineSession: {
        engine: "claude-agent-sdk",
        nativeId: "retained",
        ...(digest ? { personalVisibilityDigest: digest } : {}),
      },
    })
    const result = await admitPairedChatTurn(
      request({ pairedReader, options: { resumeSessionId: "retained" } }),
      deps()
    )
    expect(result).toMatchObject({ admitted: true, options: { resumeSessionId: "retained" } })
  }
)

it("refuses an external route with changed private visibility before it can resume", async () => {
  await getDb().sessions.update("session-1", {
    engineSession: {
      engine: "external",
      agentId: "agent",
      nativeId: "external-owner",
      personalVisibilityDigest: "owner",
    },
  })
  await getDb().messages.put({
    id: "external-private",
    sessionId: "session-1",
    role: "assistant",
    createdAt: 1,
    parts: [{ type: "text", text: "external private" }],
    metadata: {
      personalMarks: [{ person: { kind: "local-person" }, source: "personal", markedAt: 1 }],
    },
  })
  await expect(
    admitPairedChatTurn(
      request({ pairedReader: "member", options: { resumeSessionId: "external-owner" } }),
      deps()
    )
  ).resolves.toMatchObject({ admitted: false, refusal: { code: "personal_visibility_changed" } })
  expect((await getWorkSubmission("work:paired:request-1"))?.dispatchState).toBe("settled")
})

it("refuses a member turn that reuses a withheld canonical message id, writing nothing", async () => {
  const row = {
    id: "owner-row",
    sessionId: "session-1",
    role: "assistant" as const,
    createdAt: 1,
    parts: [{ type: "text" as const, text: "owner only" }],
    metadata: {
      personalMarks: [
        { person: { kind: "local-person" as const }, source: "personal", markedAt: 1 },
      ],
    },
  }
  await getDb().messages.put(row)
  const canonical = await getDb().messages.get(row.id)
  await expect(
    admitPairedChatTurn(request({ pairedReader: "member", messageId: row.id }), deps())
  ).resolves.toMatchObject({ admitted: false, refusal: { code: "personal_visibility_conflict" } })
  expect(await getDb().messages.get(row.id)).toEqual(canonical)
  expect(await getDb().workSubmissions.count()).toBe(0)
})

it("binds a paired tool attempt to the exact Host-admitted run", async () => {
  await admitPairedChatTurn(
    request({ options: { execution: { identity: { attemptId: "paired-attempt" } } } }),
    deps()
  )
  const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
  expect(toolCallExecutionRunId("session-1", "paired:request-1", "paired-attempt")).toBe(
    "paired:request-1"
  )
})
