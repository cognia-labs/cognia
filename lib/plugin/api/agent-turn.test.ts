// Authority storage is exercised with real IndexedDB in run-authority.test.ts.
jest.mock("@/lib/execution/run-authority", () => ({
  ...jest.requireActual("@/lib/execution/run-authority"),
  resolveRunAuthority: jest.fn(async () => ({})),
  enforceRunAuthorityOnSendOptions: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/personal-marks", () => ({
  ...jest.requireActual("@/lib/execution/personal-marks"),
  bindPersonalMessageRun: jest.fn(
    jest.requireActual("@/lib/execution/personal-marks").bindPersonalMessageRun
  ),
  bindPersonalMessageChanges: jest.fn(
    jest.requireActual("@/lib/execution/personal-marks").bindPersonalMessageChanges
  ),
}))
import * as personalMarks from "@/lib/execution/personal-marks"
/** @jest-environment jsdom */
/**
 * What matters here is caller-owned session reuse and the permission posture:
 * a headless turn that silently widens permissions, or that spawns a new
 * session per call, is the failure mode this API exists to prevent.
 */

const getSession = jest.fn()
const mockCreatedSessions = new Map<string, Record<string, unknown>>()
async function mockReadSession(id: string) {
  const supplied = await getSession(id)
  if (supplied) return supplied
  const created = mockCreatedSessions.get(id)
  if (created) return created
  const listed = await listSessions.mock.results.at(-1)?.value
  return listed?.find((session: Record<string, unknown>) => session.id === id) ?? null
}
// Rows the turn wrote through the (mocked) writer, as the real writer stores them.
const mockWrittenMessages = new Map<string, Record<string, unknown>>()
const mockTurnDb = {
  sessions: { get: async (id: string) => (await mockReadSession(id)) ?? {} },
  messages: {
    get: async (id: string) => mockWrittenMessages.get(id),
    bulkGet: async (ids: string[]) => ids.map((id) => mockWrittenMessages.get(id)),
  },
  messageMediaRefs: {},
  sharedRunJournals: {
    get: async () => undefined,
    add: async () => undefined,
    put: async () => undefined,
  },
  transaction: async (...args: unknown[]) => (args.at(-1) as () => Promise<unknown>)(),
}
jest.mock("@/lib/db/schema", () => ({ getDb: () => mockTurnDb }))
const listSessions = jest.fn(async () => [] as Array<Record<string, unknown>>)
const createSession = jest.fn(async () => ({ id: "sess-new" }))
const updateSession = jest.fn(async () => undefined)
const resolveCharacterById = jest.fn(async () => ({ id: "char-1" }))
const getSettings = jest.fn(async () => ({ theme: "dark" }))
const resolveSendOptions = jest.fn(async () => ({ cwd: "/repo" }) as Record<string, unknown>)
const runAndCaptureAssistantReply = jest.fn(async () => ({ text: "done", messageId: "m1" }))
const commitMessageDelta = jest.fn(async (..._args: unknown[]) => undefined)
const stampSessionLastMessage = jest.fn(async (..._args: unknown[]) => undefined)
const recordSidecarConversation = jest.fn(async (..._args: unknown[]) => undefined)
const acknowledgeTranscriptRuntime = jest.fn(async (..._args: unknown[]) => undefined)
const startToolExecutionRun = jest.fn(
  async (_sessionId?: string, _options?: Record<string, unknown>) => ({ id: "entry-run" })
)
const finishToolExecutionRun = jest.fn(async () => undefined)
jest.mock("@/lib/execution/acting-authority", () => ({
  startToolExecutionRun: (...args: unknown[]) =>
    (startToolExecutionRun as (...a: unknown[]) => unknown)(...args),
  finishToolExecutionRun: (...args: unknown[]) =>
    (finishToolExecutionRun as (...a: unknown[]) => unknown)(...args),
}))
jest.mock("@/lib/execution/run-tree", () => ({
  readCallerSession: async (runId?: string) => runId && `caller-of-${runId}`,
}))
jest.mock("@/lib/db/messages", () => ({
  prepareMessageDelta: async (_sessionId: string, delta: unknown) => delta,
  commitMessageDelta: (...args: unknown[]) => {
    const [sessionId, delta] = args as [string, { upserts?: Array<{ id: string }> }]
    for (const row of delta?.upserts ?? []) mockWrittenMessages.set(row.id, { ...row, sessionId })
    return commitMessageDelta(...args)
  },
  stampSessionLastMessage: (...args: unknown[]) => stampSessionLastMessage(...args),
}))
jest.mock("@/lib/chat/transcript/revision-events", () => ({
  acknowledgeTranscriptRuntime: (...args: unknown[]) => acknowledgeTranscriptRuntime(...args),
  invalidateTranscriptRuntime: async () => undefined,
  withTranscriptRuntimeLock: (_sessionId: string, action: () => Promise<unknown>) => action(),
}))
const parkOutcome = jest.fn(async (): Promise<Record<string, unknown>> => ({ kind: "expired" }))
const parkFinish = jest.fn(async () => undefined)
const createUnattendedPark = jest.fn((_options: Record<string, unknown>) => ({
  park: () => parkOutcome(),
  finish: (...a: unknown[]) => (parkFinish as (...args: unknown[]) => unknown)(...a),
  runId: () => null,
}))

jest.mock("@/lib/db/sessions", () => ({
  getSession: (id: string) => mockReadSession(id),
  listSessions: () => listSessions(),
  recordSidecarConversation: (...args: unknown[]) => recordSidecarConversation(...args),
  createSession: async (...a: unknown[]) => {
    const created = await (createSession as (...args: unknown[]) => Promise<{ id: string }>)(...a)
    mockCreatedSessions.set(created.id, { ...(a[0] as Record<string, unknown>), ...created })
    return created
  },
  updateSession: (...a: unknown[]) => (updateSession as (...args: unknown[]) => unknown)(...a),
}))
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (...a: unknown[]) =>
    (resolveCharacterById as (...args: unknown[]) => unknown)(...a),
}))
jest.mock("@/lib/db/settings", () => ({ getSettings: () => getSettings() }))
jest.mock("@/lib/claude/build-options", () => ({
  resolveSendOptions: (...a: unknown[]) =>
    (resolveSendOptions as (...args: unknown[]) => unknown)(...a),
}))
jest.mock("@/lib/ai/agent/execution/permissions/unattended-park", () => ({
  createUnattendedPark: (options: Record<string, unknown>) => createUnattendedPark(options),
}))
const recordSurfaceUsage = jest.fn(async (..._args: unknown[]) => null as unknown)
jest.mock("@/lib/db/session-usage", () => ({
  ...jest.requireActual("@/lib/db/session-usage"),
  recordSurfaceUsage: (...a: unknown[]) => recordSurfaceUsage(...a),
}))
jest.mock("@/lib/ai/agent/execution/capture-types", () => ({
  RunAndCaptureError: jest.requireActual("@/lib/ai/agent/execution/capture-types")
    .RunAndCaptureError,
}))
jest.mock("@/lib/ai/agent/execution/run-and-capture", () => ({
  runAndCaptureAssistantReply: async (...a: unknown[]) => {
    await (a[3] as { beforeSend?: () => Promise<void> } | undefined)?.beforeSend?.()
    return (runAndCaptureAssistantReply as (...args: unknown[]) => unknown)(...a)
  },
}))
// What a fallback changes in the options has its own suite (prepare-attempt.test.ts).
const prepareRoutedAttempt = jest.fn()
jest.mock("@/lib/ai/routing/prepare-attempt", () => ({
  prepareRoutedAttempt: (input: unknown) => prepareRoutedAttempt(input),
}))
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: jest.fn(async () => undefined),
}))
const openWorkspaceTurn = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/task-workspace/run-lease", () => ({
  ...jest.requireActual("@/lib/task-workspace/run-lease"),
  openSendOptionsWorkspaceTurn: (...args: unknown[]) => openWorkspaceTurn(...args),
}))

import { PluginAgentTurnError, runPluginAgentTurn } from "./agent-turn"
import {
  __resetClaimedTurnUsageForTesting,
  isTurnUsageClaimed,
} from "@/lib/usage/claimed-turn-usage"

const caller = { grantSource: { kind: "plugin" as const, id: "acme" } }
const owner = { kind: "plugin" as const, id: "acme" }
const ownedSession = {
  id: "sess-owned",
  characterId: "char-1",
  workingDir: "/repo",
  agentTurnOwner: owner,
}

function runTurn(
  request: Parameters<typeof runPluginAgentTurn>[0],
  options: Parameters<typeof runPluginAgentTurn>[1] = caller
) {
  return runPluginAgentTurn(request, options)
}

const base = { characterId: "char-1", prompt: "go", cwd: "/repo" }

beforeEach(() => {
  mockWrittenMessages.clear()
  jest.clearAllMocks()
  mockCreatedSessions.clear()
  getSession.mockResolvedValue(null)
  listSessions.mockResolvedValue([])
  createSession.mockResolvedValue({ id: "sess-new" })
  resolveCharacterById.mockResolvedValue({ id: "char-1" })
  resolveSendOptions.mockResolvedValue({ cwd: "/repo" })
  runAndCaptureAssistantReply.mockResolvedValue({ text: "done", messageId: "m1" })
  parkOutcome.mockResolvedValue({ kind: "expired" })
  recordSurfaceUsage.mockResolvedValue(null)
  getSettings.mockResolvedValue({ theme: "dark" })
  __resetClaimedTurnUsageForTesting()
})

/** The host's own grant every unattended turn carries (ADR-0224 A7). */
const HOST_GRANT = { schemaVersion: 1, source: owner, permissionProfile: {} }

describe("runPluginAgentTurn", () => {
  it("resolves history-bearing options only after the Host has admitted its execution", async () => {
    await runTurn(base, { ...caller, parentRunId: "bot-root" })
    expect(resolveSendOptions).toHaveBeenCalledWith(
      expect.objectContaining({ executionIdentity: { runId: "entry-run" } })
    )
    expect(startToolExecutionRun.mock.invocationCallOrder[0]).toBeLessThan(
      resolveSendOptions.mock.invocationCallOrder[0]
    )
  })

  it("names the conversation that waits for it, and nobody when the plugin runs it alone", async () => {
    await runTurn(base, { ...caller, parentRunId: "chat-turn" })
    await runTurn(base, caller)
    expect(
      runAndCaptureAssistantReply.mock.calls.map(
        (args: unknown[]) => (args[3] as { execution?: unknown }).execution
      )
    ).toEqual([{ calledFrom: "caller-of-chat-turn" }, { calledFrom: undefined }])
  })

  it("parks a permission ask and reports needs_approval when nobody answers", async () => {
    runAndCaptureAssistantReply.mockImplementation(async (...args: unknown[]) => {
      const opts = args[3] as {
        onPermissionRequest?: (req: unknown) => Promise<{ decision: string; message?: string }>
      }
      const decision = await opts.onPermissionRequest?.({
        type: "permission_request",
        sessionId: "s1",
        requestId: "r1",
        toolUseID: "tu1",
        toolName: "Edit",
        input: {},
      })
      expect(decision?.decision).toBe("deny")
      expect(decision?.message).toContain("needs_approval")
      return { text: "I could not edit the file.", messageId: "m1" }
    })
    const result = await runTurn({ characterId: "c1", prompt: "go", cwd: "/repo" })
    expect(result.status).toBe("needs_approval")
    expect(result.needsApproval).toEqual([
      expect.objectContaining({ requestId: "r1", toolName: "Edit" }),
    ])
    expect(parkFinish).toHaveBeenCalledWith("completed", undefined)
  })

  it("resumes the turn when a person approves the parked request", async () => {
    parkOutcome.mockResolvedValue({ kind: "approved", decision: { decision: "allow" } })
    runAndCaptureAssistantReply.mockImplementation(async (...args: unknown[]) => {
      const opts = args[3] as {
        onPermissionRequest?: (req: unknown) => Promise<{ decision: string }>
        pauseTimeoutWhileAwaitingPermission?: boolean
      }
      expect(opts.pauseTimeoutWhileAwaitingPermission).toBe(true)
      const decision = await opts.onPermissionRequest?.({
        type: "permission_request",
        sessionId: "s1",
        requestId: "r1",
        toolUseID: "tu1",
        toolName: "Edit",
        input: {},
      })
      expect(decision).toEqual({ decision: "allow", attribution: { authority: "human" } })
      return { text: "Edited.", messageId: "m1" }
    })
    const result = await runTurn(base)
    expect(result.status).toBe("completed")
  })

  it("parks a Bot's turn under its own name and links it to the Bots page", async () => {
    await runTurn(base, {
      grantSource: { kind: "bot", id: "inst-1" },
      unattendedLabel: "Bot: Release notes",
    })
    expect(createUnattendedPark).toHaveBeenCalledWith(
      expect.objectContaining({ origin: "bot", sessionId: "sess-new", label: "Bot: Release notes" })
    )
    expect(resolveSendOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityGrants: [{ ...HOST_GRANT, source: { kind: "bot", id: "inst-1" } }],
      })
    )
  })

  // ADR-0239: a Bot's recipient list reaches the turn's outbound planning.
  it("plans the turn's outbound calls with the caller's recipient lists", async () => {
    const lists = [{ policyRef: "bot:inst-1", fingerprints: ["fp"] }]
    await runTurn(base, {
      grantSource: { kind: "bot", id: "inst-1" },
      outboundOrigin: { rootSessionId: "bot:inst-1" },
      outboundPolicyGrants: lists,
    })
    const [, , , opts] = runAndCaptureAssistantReply.mock.calls[0] as unknown[]
    expect((opts as { outboundPolicy?: unknown }).outboundPolicy).toEqual({
      unattended: true,
      executionRunId: "entry-run",
      origin: { rootSessionId: "bot:inst-1" },
      policyGrants: lists,
    })

    runAndCaptureAssistantReply.mockClear()
    await runTurn(base, { grantSource: { kind: "bot", id: "inst-1" }, outboundPolicyGrants: [] })
    const [, , , bare] = runAndCaptureAssistantReply.mock.calls[0] as unknown[]
    expect((bare as { outboundPolicy?: unknown }).outboundPolicy).toEqual({
      unattended: true,
      executionRunId: "entry-run",
    })
  })

  it("closes a parked run as failed when the turn throws", async () => {
    runAndCaptureAssistantReply.mockRejectedValue(new Error("sidecar exited"))
    await expect(runTurn(base)).rejects.toThrow("sidecar exited")
    expect(parkFinish).toHaveBeenCalledWith("failed", undefined)
  })

  it("reports completed when the turn never asked for a permission", async () => {
    const result = await runTurn({ characterId: "c1", prompt: "go", cwd: "/repo" })
    expect(result.status).toBe("completed")
    expect(result.needsApproval).toBeUndefined()
    const [, , , opts] = runAndCaptureAssistantReply.mock.calls[0] as unknown[]
    expect((opts as { onPermissionRequest?: unknown }).onPermissionRequest).toEqual(
      expect.any(Function)
    )
  })

  it("refuses an empty prompt or cwd before touching the database", async () => {
    await expect(runTurn({ ...base, prompt: "  " })).rejects.toBeInstanceOf(PluginAgentTurnError)
    await expect(runTurn({ ...base, cwd: "" })).rejects.toBeInstanceOf(PluginAgentTurnError)
    expect(resolveCharacterById).not.toHaveBeenCalled()
  })

  it("refuses an unknown character rather than running a default persona", async () => {
    resolveCharacterById.mockResolvedValue(null as never)
    await expect(runTurn(base)).rejects.toThrow(/character "char-1" not found/)
  })

  it("never adopts or repins the user's most recent chat when sessionId is absent", async () => {
    const interactive = { id: "user-chat", characterId: "char-1", workingDir: "/user-repo" }
    listSessions.mockResolvedValue([interactive])
    await expect(runTurn(base)).resolves.toMatchObject({ sessionId: "sess-new" })
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        characterId: "char-1",
        workingDir: "/repo",
        agentTurnOwner: owner,
      }),
      undefined,
      { id: expect.stringMatching(/^s_agent_turn_[a-f0-9]{64}$/) }
    )
    expect(updateSession).not.toHaveBeenCalled()
    expect(runAndCaptureAssistantReply).toHaveBeenCalledWith(
      "sess-new",
      "go",
      expect.anything(),
      expect.anything()
    )
    expect(interactive.workingDir).toBe("/user-repo")
  })

  it.each([false, true])(
    "handles a losing deterministic create without overwriting the winner (foreign: %s)",
    async (foreign) => {
      createSession.mockRejectedValue(
        Object.assign(new Error("duplicate"), { name: "ConstraintError" })
      )
      getSession.mockImplementation(async (id: string) => ({
        ...ownedSession,
        id,
        engineSession: { engine: "claude-agent-sdk", nativeId: "winner-runtime" },
        agentTurnOwner: foreign ? { ...owner, id: "someone-else" } : owner,
      }))
      if (foreign) {
        await expect(runTurn(base)).rejects.toThrow(/owned by another caller/)
        expect(runAndCaptureAssistantReply).not.toHaveBeenCalled()
      } else {
        const result = await runTurn(base)
        expect(result.sessionId).toMatch(/^s_agent_turn_[a-f0-9]{64}$/)
        expect((await getSession(result.sessionId)).engineSession?.nativeId).toBe("winner-runtime")
      }
      expect(createSession).toHaveBeenCalledTimes(1)
      expect(updateSession).not.toHaveBeenCalled()
      expect(recordSidecarConversation).not.toHaveBeenCalled()
    }
  )

  it("rejects an unknown explicit sessionId without falling back or creating a session", async () => {
    listSessions.mockResolvedValue([
      ownedSession,
      {
        id: "user-chat",
        characterId: "char-1",
        workingDir: "/user-repo",
      },
    ])
    await expect(runTurn({ ...base, sessionId: "missing" })).rejects.toThrow(/session.*not found/)
    expect(listSessions).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
    expect(updateSession).not.toHaveBeenCalled()
    expect(runAndCaptureAssistantReply).not.toHaveBeenCalled()
  })

  it.each([
    ["interactive", undefined, "char-1"],
    ["another plugin", { kind: "plugin", id: "other" }, "char-1"],
    ["a bot with the same id", { kind: "bot", id: "acme" }, "char-1"],
    ["another caller key", { ...owner, key: "other" }, "char-1"],
    ["another character", owner, "char-2"],
  ])(
    "rejects an explicit session belonging to %s before writing or running",
    async (_label, agentTurnOwner, characterId) => {
      getSession.mockResolvedValue({
        ...ownedSession,
        agentTurnOwner,
        characterId,
        workingDir: "/user-repo",
      })
      await expect(runTurn({ ...base, sessionId: "sess-owned" })).rejects.toThrow(
        PluginAgentTurnError
      )
      expect(createSession).not.toHaveBeenCalled()
      expect(updateSession).not.toHaveBeenCalled()
      expect(runAndCaptureAssistantReply).not.toHaveBeenCalled()
    }
  )

  it("reuses only the caller's session for this character and cwd", async () => {
    listSessions.mockResolvedValue([
      { ...ownedSession, id: "user-chat", agentTurnOwner: undefined },
      { ...ownedSession, id: "other-plugin", agentTurnOwner: { ...owner, id: "other" } },
      { ...ownedSession, id: "other-kind", agentTurnOwner: { ...owner, kind: "bot" } },
      { ...ownedSession, id: "other-key", agentTurnOwner: { ...owner, key: "other" } },
      { ...ownedSession, id: "other-character", characterId: "char-2" },
      { ...ownedSession, id: "other-repo", workingDir: "/other" },
      ownedSession,
    ])
    await expect(runTurn(base)).resolves.toMatchObject({ sessionId: "sess-owned" })
    expect(createSession).not.toHaveBeenCalled()
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("creates separate history in another cwd instead of repinning an implicit session", async () => {
    listSessions.mockResolvedValue([{ ...ownedSession, workingDir: "/other" }])
    await expect(runTurn(base)).resolves.toMatchObject({ sessionId: "sess-new" })
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("allows an explicit owned session to continue in a new cwd", async () => {
    getSession.mockResolvedValue({ ...ownedSession, workingDir: "/old" })
    await expect(runTurn({ ...base, sessionId: " sess-owned " })).resolves.toMatchObject({
      sessionId: "sess-owned",
    })
    expect(updateSession).toHaveBeenCalledWith("sess-owned", { workingDir: "/repo" })
    expect(listSessions).not.toHaveBeenCalled()
    expect(createSession).not.toHaveBeenCalled()
  })

  it("does not rewrite an explicit owned session already in the requested cwd", async () => {
    getSession.mockResolvedValue(ownedSession)
    await expect(runTurn({ ...base, sessionId: "sess-owned" })).resolves.toMatchObject({
      sessionId: "sess-owned",
    })
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("reuses a persisted ownership stamp on subsequent calls", async () => {
    await runTurn(base)
    const created = (createSession.mock.calls[0] as unknown[])[0] as Record<string, unknown>
    listSessions.mockResolvedValue([{ ...created, id: "sess-new" }])
    await expect(runTurn(base)).resolves.toMatchObject({ sessionId: "sess-new" })
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it("isolates bot installations under the same definition", async () => {
    const botSource = { kind: "bot" as const, id: "bot-def" }
    listSessions.mockResolvedValue([
      { ...ownedSession, agentTurnOwner: { ...botSource, key: "installation-a" } },
    ])
    await expect(
      runTurn(base, { grantSource: botSource, sessionKey: "installation-b" })
    ).resolves.toMatchObject({ sessionId: "sess-new" })
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentTurnOwner: { ...botSource, key: "installation-b" },
      }),
      undefined,
      { id: expect.stringMatching(/^s_agent_turn_[a-f0-9]{64}$/) }
    )
    await expect(
      runTurn(base, { grantSource: botSource, sessionKey: "installation-a" })
    ).resolves.toMatchObject({ sessionId: "sess-owned" })
    expect(createSession).toHaveBeenCalledTimes(1)
    expect(updateSession).not.toHaveBeenCalled()
  })

  it("refuses a missing caller identity even when a grant claims one", async () => {
    await expect(
      runPluginAgentTurn({
        ...base,
        capabilityGrants: [{ schemaVersion: 1, source: owner }],
      })
    ).rejects.toThrow(/caller identity/)
    await expect(runTurn(base, { grantSource: { kind: "plugin" } })).rejects.toThrow(
      /caller identity/
    )
    expect(createSession).not.toHaveBeenCalled()
    expect(runAndCaptureAssistantReply).not.toHaveBeenCalled()
  })

  it("leaves the character's permission posture alone unless asked", async () => {
    await runTurn(base)
    const [, , sendOptions] = runAndCaptureAssistantReply.mock.calls[0] as unknown[]
    expect(sendOptions).not.toHaveProperty("permissionMode")
  })

  it("honours a requested bypass by forwarding it into resolveSendOptions without mutating SendOptions post-resolution", async () => {
    resolveSendOptions.mockImplementationOnce(async () => ({
      cwd: "/repo",
      permissionMode: "default",
    }))
    await runTurn({ ...base, permissionMode: "bypassPermissions" })
    expect(resolveSendOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        compositionSelection: { presetId: "standard", authority: "bypassPermissions" },
      })
    )
    // ADR-0198: whatever `resolveSendOptions` returned must not be overwritten afterwards.
    const [, , sendOptions] = runAndCaptureAssistantReply.mock.calls[0] as unknown[]
    expect(sendOptions).toMatchObject({ permissionMode: "default" })
  })

  it("resolves under the caller's composition instead of the desktop default", async () => {
    await runTurn({ ...base, composition: { presetId: "minimal" } })
    expect(resolveSendOptions).toHaveBeenCalledWith(
      expect.objectContaining({ compositionSelection: { presetId: "minimal" } })
    )
  })

  it("hands validated grants to the resolver, stamped with the real caller", async () => {
    await runTurn(
      {
        ...base,
        capabilityGrants: [
          {
            schemaVersion: 1,
            source: { kind: "scheduler", id: "spoofed" },
            skills: { add: ["report"] },
            tools: { deny: ["Bash"] },
          },
        ],
      },
      { grantSource: { kind: "plugin", id: "acme" } }
    )
    expect(resolveSendOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        capabilityGrants: [
          { ...HOST_GRANT, source: { kind: "plugin", id: "acme" } },
          {
            schemaVersion: 1,
            source: { kind: "plugin", id: "acme" },
            skills: { add: ["report"] },
            tools: { deny: ["Bash"] },
          },
        ],
      })
    )
  })

  it("refuses a malformed grant rather than running without it", async () => {
    await expect(
      runTurn({
        ...base,
        capabilityGrants: [{ schemaVersion: 1, source: { kind: "plugin" }, maxTurns: 0 } as never],
      })
    ).rejects.toThrow(/capabilityGrants\[0\] is invalid: maxTurns must be an integer/)
    expect(runAndCaptureAssistantReply).not.toHaveBeenCalled()
  })

  it("sends only the host's unattended grant when the caller set none", async () => {
    await runTurn(base)
    const ctx = (resolveSendOptions.mock.calls[0] as unknown[])[0] as Record<string, unknown>
    expect(ctx).not.toHaveProperty("compositionSelection")
    expect(ctx.capabilityGrants).toEqual([HOST_GRANT])
  })

  it("survives an unreadable settings row", async () => {
    getSettings.mockRejectedValue(new Error("db closed"))
    await expect(runTurn(base)).resolves.toMatchObject({ text: "done" })
    expect(resolveSendOptions).toHaveBeenCalledWith(expect.objectContaining({ appSettings: null }))
  })
})

describe("runPluginAgentTurn usage booking", () => {
  const botCaller = { grantSource: { kind: "bot" as const, id: "acme:bot" } }
  const booking = {
    operationId: "bot:run_1:agent-turn",
    sessionId: "bot:run_1",
    runId: "run_1",
    projectId: "proj_1",
  }
  const usage = {
    inputTokens: 120,
    outputTokens: 40,
    cacheReadInputTokens: 300,
    cacheCreationInputTokens: 50,
    reasoningTokens: 10,
    totalCostUsd: 0.012,
    durationMs: 900,
  }

  it("books nothing but still identifies the durable turn when no usage booking was requested", async () => {
    await runTurn(base)
    const [, , sendOptions, opts] = runAndCaptureAssistantReply.mock.calls[0] as unknown[]
    expect(sendOptions).toHaveProperty("turnId", expect.any(String))
    expect(opts).not.toHaveProperty("onEvent")
    expect(recordSurfaceUsage).not.toHaveBeenCalled()
  })

  it("claims the turn and books it as a plugin row with provider, model and run", async () => {
    resolveSendOptions.mockResolvedValue({ cwd: "/repo", provider: "anthropic", model: "sonnet" })
    runAndCaptureAssistantReply.mockResolvedValue({ text: "done", messageId: "m1", usage } as never)
    await runTurn(base, { ...botCaller, usage: booking })

    const [sessionId, , sendOptions] = runAndCaptureAssistantReply.mock.calls[0] as unknown[]
    const turnId = (sendOptions as { turnId?: string }).turnId
    expect(turnId).toEqual(expect.any(String))
    // The desktop chat runtime sees the same stream and must leave this turn alone.
    expect(isTurnUsageClaimed(sessionId as string, turnId)).toBe(true)
    expect(recordSurfaceUsage).toHaveBeenCalledTimes(1)
    expect(recordSurfaceUsage).toHaveBeenCalledWith({
      surface: "plugin",
      operationId: "bot:run_1:agent-turn",
      sessionId: "bot:run_1",
      usage: expect.objectContaining({
        inputTokens: 120,
        outputTokens: 40,
        cacheReadTokens: 300,
        cacheCreationTokens: 50,
        reasoningTokens: 10,
        costUsd: 0.012,
        durationMs: 900,
        providerId: "anthropic",
        model: "sonnet",
        runId: "run_1",
        projectId: "proj_1",
        turnId,
      }),
    })
  })

  it("keeps a turn id the resolver already minted", async () => {
    resolveSendOptions.mockResolvedValue({ cwd: "/repo", turnId: "turn-7" })
    runAndCaptureAssistantReply.mockResolvedValue({ text: "done", messageId: "m1", usage } as never)
    await runTurn(base, { ...botCaller, usage: booking })
    expect(isTurnUsageClaimed("sess-new", "turn-7")).toBe(true)
  })

  it("falls back to the streamed usage when the result carries none", async () => {
    runAndCaptureAssistantReply.mockImplementation(async (...args: unknown[]) => {
      const opts = args[3] as { onEvent: (event: unknown) => void }
      opts.onEvent({ type: "usage", usage: { inputTokens: 1 }, partial: true })
      opts.onEvent({ type: "usage", usage: { inputTokens: 7, outputTokens: 3 } })
      return { text: "done", messageId: "m1" }
    })
    await runTurn(base, { ...botCaller, usage: booking })
    expect(recordSurfaceUsage.mock.calls[0][0]).toMatchObject({
      usage: { inputTokens: 7, outputTokens: 3 },
    })
  })

  it("still books what a failed turn spent, then reports the failure", async () => {
    runAndCaptureAssistantReply.mockImplementation(async (...args: unknown[]) => {
      const opts = args[3] as { onEvent: (event: unknown) => void }
      opts.onEvent({ type: "usage", usage: { inputTokens: 50, outputTokens: 5 } })
      throw new Error("sidecar exited")
    })
    await expect(runTurn(base, { ...botCaller, usage: booking })).rejects.toThrow("sidecar exited")
    expect(recordSurfaceUsage.mock.calls[0][0]).toMatchObject({
      usage: { inputTokens: 50, outputTokens: 5 },
    })
  })

  it("books an external-agent turn without a provider bucket or a guessed price", async () => {
    resolveSendOptions.mockResolvedValue({
      cwd: "/repo",
      provider: "cognia:external-agent:codex",
      model: "gpt-5",
    })
    runAndCaptureAssistantReply.mockResolvedValue({
      text: "done",
      messageId: "m1",
      usage: { inputTokens: 10, outputTokens: 2 },
    } as never)
    await runTurn(base, { ...botCaller, usage: booking })
    const written = (recordSurfaceUsage.mock.calls[0][0] as { usage: Record<string, unknown> })
      .usage
    expect(written).not.toHaveProperty("providerId")
    expect(written).toMatchObject({
      model: "gpt-5",
      costSource: "unknown",
      costKnown: false,
      usageBasis: "provider-reported",
    })
  })

  it("never fails the turn when the booking cannot be written", async () => {
    runAndCaptureAssistantReply.mockResolvedValue({ text: "done", messageId: "m1", usage } as never)
    recordSurfaceUsage.mockRejectedValue(new Error("db closed"))
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {})
    try {
      await expect(runTurn(base, { ...botCaller, usage: booking })).resolves.toMatchObject({
        status: "completed",
      })
    } finally {
      warn.mockRestore()
    }
  })

  it("books nothing when the turn reported no usage at all", async () => {
    await runTurn(base, { ...botCaller, usage: booking })
    expect(recordSurfaceUsage).not.toHaveBeenCalled()
  })
})

describe("a turn whose route has another candidate", () => {
  const candidates = ["anthropic", "groq"].map((providerId) => ({ providerId, modelId: "m" }))
  const usage = { inputTokens: 8, outputTokens: 2 }
  const unavailable = () => Object.assign(new Error("HTTP 503"), { status: 503 })
  const providersAsked = () =>
    runAndCaptureAssistantReply.mock.calls.map(
      (call) => (call as unknown as [string, string, { provider: string }])[2].provider
    )
  type Capture = {
    onEvent?: (event: unknown) => void
    onSdkEvent: (event: unknown) => void
    onSdkSessionId: (id: string) => Promise<void>
  }

  beforeEach(() => {
    getSettings.mockResolvedValue({
      providerSettings: { anthropic: { providerId: "anthropic", enabled: true, apiKey: "FAKE" } },
    } as never)
    resolveSendOptions.mockResolvedValue({
      cwd: "/repo",
      provider: "anthropic",
      model: "m",
      turnId: "turn-9",
      routingPlan: {
        decisionId: "d",
        requested: { kind: "alias", alias: "fast" },
        orderedCandidates: candidates,
        selected: candidates[0],
        reasonCodes: [],
        rejected: [],
      },
    })
    prepareRoutedAttempt.mockReset().mockImplementation(({ candidate, previous }) => ({
      ...previous,
      provider: candidate.providerId,
      model: candidate.modelId,
    }))
  })

  it("stores the one answer it gave, and books what each provider spent", async () => {
    runAndCaptureAssistantReply.mockImplementationOnce(async (...args: unknown[]) => {
      const cap = args[3] as Capture
      await cap.onSdkSessionId("conversation-of-anthropic")
      cap.onEvent?.({ type: "usage", usage: { inputTokens: 40, outputTokens: 0 } })
      cap.onSdkEvent({
        type: "assistant",
        uuid: "thought",
        message: {
          id: "thought",
          role: "assistant",
          content: [{ type: "thinking", thinking: "Hm", signature: "s" }],
        },
      })
      throw unavailable()
    })
    runAndCaptureAssistantReply.mockResolvedValueOnce({
      text: "from groq",
      messageId: "m2",
      sdkSessionId: "conversation-of-groq",
      usage,
    } as never)
    await expect(
      runTurn(base, { ...caller, usage: { operationId: "op", sessionId: "bot:run_1" } })
    ).resolves.toMatchObject({ text: "from groq", status: "completed" })

    expect(providersAsked()).toEqual(["anthropic", "groq"])
    expect(commitMessageDelta.mock.calls.slice(1)).toEqual([
      [
        "sess-new",
        {
          upserts: [
            expect.objectContaining({
              id: "m2",
              parts: [{ type: "text", text: "from groq", state: "done" }],
            }),
          ],
        },
      ],
    ])
    // Each engine gets back the conversation it holds, never the other's.
    expect(recordSidecarConversation.mock.calls).toEqual([
      ["sess-new", "claude-agent-sdk", "conversation-of-anthropic"],
      ["sess-new", "ai-sdk", "conversation-of-groq"],
    ])
    expect(
      recordSurfaceUsage.mock.calls.map(([row]) => {
        const { operationId, usage } = row as { operationId: string; usage: { providerId: string } }
        return [operationId, usage]
      })
    ).toEqual([
      [
        "op:entry-run:1",
        expect.objectContaining({ providerId: "anthropic", inputTokens: 40, turnId: "turn-9" }),
      ],
      ["op", expect.objectContaining({ providerId: "groq", inputTokens: 8, turnId: "turn-9" })],
    ])
  })

  it("does not take the end of a replaced attempt for the end of the turn", async () => {
    const confirmStop = jest.fn()
    const settle = jest.fn(async () => undefined)
    openWorkspaceTurn.mockImplementationOnce(async (options) => ({
      options,
      lease: { settle },
      executorStop: Promise.resolve(),
      confirmStop,
    }))
    runAndCaptureAssistantReply.mockImplementationOnce(async (...args: unknown[]) => {
      ;(args[3] as Capture).onSdkEvent({ type: "result", subtype: "error_during_execution" })
      throw unavailable()
    })
    const { RunAndCaptureError } = await import("@/lib/ai/agent/execution/capture-types")
    runAndCaptureAssistantReply.mockRejectedValueOnce(
      new RunAndCaptureError("lost the runtime", "control_lost")
    )
    await expect(runTurn(base)).rejects.toThrow("lost the runtime")
    expect(providersAsked()).toEqual(["anthropic", "groq"])
    expect(settle).toHaveBeenCalledWith("failed", expect.any(Promise))
    // Nothing proves that the second runtime is gone from the working folder.
    expect(confirmStop).not.toHaveBeenCalled()
  })

  it.each([
    ["text", { type: "text-delta", delta: "Hel" }],
    ["a tool call", { type: "tool-call", toolName: "Bash", input: {} }],
  ])("does not answer a second time after %s", async (_name, event) => {
    runAndCaptureAssistantReply.mockImplementationOnce(async (...args: unknown[]) => {
      ;(args[3] as Capture).onEvent?.(event)
      throw unavailable()
    })
    await expect(runTurn(base)).rejects.toThrow("HTTP 503")
    expect(providersAsked()).toEqual(["anthropic"])
  })
})

describe("durable unattended transcript", () => {
  it("stores the user before sending, saves the resume id, and appends the reply", async () => {
    getSession.mockResolvedValue({
      ...ownedSession,
      engineSession: { invalidated: "generation", generation: "generation" },
    })
    runAndCaptureAssistantReply.mockImplementation(async (...args: unknown[]) => {
      expect(commitMessageDelta).toHaveBeenCalledTimes(1)
      const send = args[2] as { turnId: string }
      const cap = args[3] as { onSdkSessionId: (id: string) => Promise<void> }
      expect(commitMessageDelta.mock.calls[0]).toEqual([
        "sess-new",
        {
          upserts: [
            expect.objectContaining({
              id: send.turnId,
              role: "user",
              parts: [{ type: "text", text: "go" }],
            }),
          ],
        },
      ])
      await cap.onSdkSessionId("native-resume")
      return { text: "done", messageId: "m1" }
    })
    await runTurn(base)
    expect(recordSidecarConversation).toHaveBeenCalledWith(
      "sess-new",
      "claude-agent-sdk",
      "native-resume"
    )
    expect(commitMessageDelta.mock.calls[1]).toEqual([
      "sess-new",
      {
        upserts: [
          expect.objectContaining({
            id: "m1",
            role: "assistant",
            parts: [{ type: "text", text: "done", state: "done" }],
          }),
        ],
      },
    ])
    expect(acknowledgeTranscriptRuntime).toHaveBeenCalledWith("sess-new", "generation")
  })

  it("keeps the admitted user row after a crash and does not acknowledge the transcript", async () => {
    runAndCaptureAssistantReply.mockRejectedValueOnce(new Error("crashed"))
    await expect(runTurn(base)).rejects.toThrow("crashed")
    expect(commitMessageDelta).toHaveBeenCalledTimes(1)
    expect(acknowledgeTranscriptRuntime).not.toHaveBeenCalled()
  })
})

it("binds every captured plugin assistant/tool message to its Host execution before persistence", async () => {
  const binding = jest.mocked(personalMarks.bindPersonalMessageRun).mockClear()
  try {
    await runTurn(base)
    expect(binding).toHaveBeenCalledWith("m1", "entry-run")
    expect(commitMessageDelta).toHaveBeenCalledTimes(2)
  } finally {
    binding.mockClear()
  }
})

it("F1 plugin agent turn supplies its exact entry run to capture permission policy", async () => {
  const result = await runTurn(base)
  expect(
    (await import("@/lib/execution/personal-egress")).personalEgressOptionsSource(result)
  ).toEqual({ executionRunId: "entry-run" })
  const capture = runAndCaptureAssistantReply.mock.calls.at(-1) as unknown[]
  expect(capture[3]).toMatchObject({
    outboundPolicy: { unattended: true, executionRunId: "entry-run" },
    onPermissionRequest: expect.any(Function),
  })
})

it("attaches unattended park directly to entry.id with parentRunId and projectId and drains park before finishing entry", async () => {
  const order: string[] = []
  parkFinish.mockImplementationOnce(async () => {
    order.push("park.finish")
  })
  finishToolExecutionRun.mockImplementationOnce(async () => {
    order.push("finishToolExecutionRun")
  })
  await runTurn(base, {
    grantSource: { kind: "bot", id: "acme:bot" },
    parentRunId: "run_bot_42",
    unattendedLabel: "Bot: Triage",
    usage: {
      operationId: "bot:run_bot_42:agent-turn",
      sessionId: "bot:run_bot_42",
      runId: "run_bot_42",
      projectId: "proj-42",
    },
  })
  expect(startToolExecutionRun).toHaveBeenCalledWith(
    "sess-new",
    expect.objectContaining({
      parentRunId: "run_bot_42",
      projectId: "proj-42",
    })
  )
  expect(createUnattendedPark).toHaveBeenCalledWith(
    expect.objectContaining({
      origin: "bot",
      sessionId: "sess-new",
      existingRunId: "entry-run",
      parentRunId: "run_bot_42",
      projectId: "proj-42",
    })
  )
  expect(order).toEqual(["park.finish", "finishToolExecutionRun"])
})

it("forwards clamped compositionSelection authority to resolveSendOptions across capabilityGrants, preset maxAuthority, and autonomy caps", async () => {
  const { resolveTurnAgentMode, turnPermission } =
    await import("@/lib/agent/composition/turn-agent-mode")
  const { foldCapabilityGrants } = await import("@cognia/agent-config-types/agent-capability-grant")
  const { meetPermissionMode } = await import("@cognia/agent-contracts/permission-lattice")

  const simulateResolver = async (ctx: Record<string, unknown>) => {
    const mode = resolveTurnAgentMode({
      selection: ctx.compositionSelection as never,
    })
    const baseMode = turnPermission(mode, undefined, "default", "default")
    const grantMode = foldCapabilityGrants(ctx.capabilityGrants as never)?.permissionMode
    const permissionMode =
      baseMode && grantMode ? meetPermissionMode(baseMode, grantMode) : (baseMode ?? grantMode)
    return { cwd: "/repo", ...(permissionMode ? { permissionMode } : {}) }
  }

  resolveSendOptions.mockImplementationOnce(simulateResolver as never)
  await runTurn({
    ...base,
    permissionMode: "bypassPermissions",
  })
  let [, , sendOptions] = runAndCaptureAssistantReply.mock.calls.at(-1) as unknown[]
  expect(sendOptions).toMatchObject({ permissionMode: "bypassPermissions" })

  resolveSendOptions.mockImplementationOnce(simulateResolver as never)
  await runTurn({
    ...base,
    permissionMode: "bypassPermissions",
    capabilityGrants: [{ schemaVersion: 1, source: owner, permissionMode: "plan" }],
  })
  ;[, , sendOptions] = runAndCaptureAssistantReply.mock.calls.at(-1) as unknown[]
  expect(sendOptions).toMatchObject({ permissionMode: "plan" })

  resolveSendOptions.mockImplementationOnce(simulateResolver as never)
  await runTurn({
    ...base,
    permissionMode: "bypassPermissions",
    composition: { presetId: "minimal" },
  })
  ;[, , sendOptions] = runAndCaptureAssistantReply.mock.calls.at(-1) as unknown[]
  expect(sendOptions).toMatchObject({ permissionMode: "plan" })

  resolveSendOptions.mockImplementationOnce(simulateResolver as never)
  await runTurn({
    ...base,
    permissionMode: "bypassPermissions",
    composition: { presetId: "standard", autonomy: "suggest" },
  })
  ;[, , sendOptions] = runAndCaptureAssistantReply.mock.calls.at(-1) as unknown[]
  expect(sendOptions).toMatchObject({ permissionMode: "plan" })
})

it("rejects unrecognized runtime permissionMode and composition.authority strings before touching DB", async () => {
  await expect(
    runTurn({
      ...base,
      permissionMode: "invalid-mode" as never,
    })
  ).rejects.toThrow(/invalid permissionMode/)
  await expect(
    runTurn({
      ...base,
      permissionMode: "bypassPermissions",
      composition: { presetId: "standard", authority: "invalid-authority" as never },
    })
  ).rejects.toThrow(/invalid composition\.authority/)
  expect(resolveCharacterById).not.toHaveBeenCalled()
})

it("propagates parent execution clock abort even when caller omits request.signal", async () => {
  const { startManagedExecutionClock } = await import("@/lib/execution/execution-clock")
  const parentController = new AbortController()
  const clock = startManagedExecutionClock({
    controller: parentController,
    runId: "run_bot_parent_abort",
  })
  try {
    runAndCaptureAssistantReply.mockImplementationOnce(async (...args: unknown[]) => {
      const { signal } = (args[3] ?? {}) as { signal?: AbortSignal }
      expect(signal?.aborted).toBe(false)
      parentController.abort("parent-cancelled")
      expect(signal?.aborted).toBe(true)
      throw new Error("aborted")
    })
    await expect(
      runTurn(base, { grantSource: owner, parentRunId: "run_bot_parent_abort" })
    ).rejects.toThrow("aborted")
  } finally {
    clock.clear()
  }
})
