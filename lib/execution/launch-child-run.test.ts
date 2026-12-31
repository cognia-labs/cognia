/** @jest-environment jsdom */
import { setupDbTestFixture } from "@/lib/db/test-fixture"

const executeAgentMock = jest.fn()
jest.mock("@/lib/ai/agent/agent-executor", () => ({
  executeAgent: (...args: unknown[]) => executeAgentMock(...args),
}))

const externalExecuteMock = jest.fn()
const externalCancelMock = jest.fn(async () => undefined)
// The sessions this process still holds, or `everything` for a live process.
const liveSessions = { has: jest.fn((_id: string) => true) }
const externalConnectMock = jest.fn(async (_id: string) => undefined)
const externalResumeMock = jest.fn(async (_agentId: string, _sessionId: string) => undefined)
const readSessionTaskMock = jest.fn(
  async (..._args: unknown[]): Promise<{ taskId: string; state: string } | undefined> => undefined
)
const externalGetAgentMock = jest.fn<
  | {
      config?: { protocol: string; autoApprovePatterns?: string[] }
      connectionStatus?: string
      sessions?: typeof liveSessions
    }
  | undefined,
  [string]
>()
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: () => ({
    execute: externalExecuteMock,
    cancel: externalCancelMock,
    getAgent: (id: string) => externalGetAgentMock(id),
    connect: externalConnectMock,
    resumeSession: externalResumeMock,
    readSessionTask: readSessionTaskMock,
  }),
}))
const ensureReadyMock = jest.fn(async (_id: string): Promise<unknown> => ({
  ok: false,
  reason: "unknown-agent",
}))
jest.mock("@/lib/agent/ensure-external-agent-ready", () => ({
  ensureExternalAgentReady: (id: string) => ensureReadyMock(id),
}))

const placeDispatchedAgentMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/sandbox/host-agent-placement", () => ({
  placeDispatchedAgent: (...args: unknown[]) => placeDispatchedAgentMock(...args),
}))

// A Job Center stand-in: one controller per registered id, like the real one.
const registered = new Map<string, AbortController>()
const registerAgentMock = jest.fn((id: string, _options: unknown) => {
  if (registered.has(id)) throw new Error("Background agent already registered")
  const controller = new AbortController()
  registered.set(id, controller)
  return controller.signal
})
const finishAgentMock = jest.fn((id: string, _outcome: unknown) => registered.delete(id))
const cancelAgentMock = jest.fn((id: string) => {
  registered.get(id)?.abort()
  return true
})
jest.mock("@/lib/ai/agent/background-agent-manager", () => ({
  getBackgroundAgentManager: () => ({
    registerAgent: (id: string, options: unknown) => registerAgentMock(id, options),
    finishAgent: (id: string, outcome: unknown) => finishAgentMock(id, outcome),
    cancelAgent: (id: string) => cancelAgentMock(id),
  }),
}))

const ports = new Map<string, unknown>()
jest.mock("@/lib/modules/ports", () => ({
  loadPort: async (id: string) => ports.get(id) ?? null,
}))

import { hasRunStop, stopRegisteredRun } from "./run-stops"
import {
  LOCAL_PERSON_RUN,
  startToolExecutionRun,
  recordAbsorbedRequester,
} from "./acting-authority"
import { preparePersonalHistory } from "./personal-visibility"
import { __resetChildRunOwnershipForTesting, inProcessOwnership } from "./child-run-ownership"
import {
  __resetAgentTraceEmitterForTesting,
  setAgentTraceWriter,
} from "@cognia/agent-trace/emitter"
import type { AgentCapabilityGrantV1 } from "@cognia/agent-config-types/agent-capability-grant"
import { getDb } from "@/lib/db/schema"
import {
  createExecutionRun,
  getExecutionRun,
  listExecutionRunEvents,
} from "@/lib/db/execution-runs"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"
import type { ChildRunOutcome, StartedChildEngine } from "@/types/execution/child-run"
import type { ExecutionRun } from "@cognia/plugin-contract/types/execution/run"
import type { SquadLaunchInput, SquadLaunchResult } from "@/types/modules/ports/squad-launch"
import type { TwinAnswerInput } from "@/types/modules/ports/twin-answer"
import {
  cancelParkedExternalJob,
  childJobExecutionRunId,
  continueParkedExternalJob,
  grantFieldsSet,
  launchChildRun,
  startAgentEngine,
  type LaunchChildRunResult,
} from "./launch-child-run"
import { reconcileOrphanedChildRuns } from "./child-run-ownership"

const PARENT_ID = "execution:team:run_team_parent"

async function seedParent(overrides: Partial<ExecutionRun> = {}): Promise<void> {
  await createExecutionRun({
    id: PARENT_ID,
    kind: "team",
    sourceId: "run_team_parent",
    sessionId: "session-parent",
    title: "Squad run",
    status: "running",
    currentRevision: 0,
    startedAt: 1,
    updatedAt: 1,
    ...overrides,
  })
}

function started(result: LaunchChildRunResult) {
  if (!result.started) throw new Error(`expected a started child, got ${result.reason}`)
  return result
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const grant = (fields: Partial<AgentCapabilityGrantV1>): AgentCapabilityGrantV1 => ({
  schemaVersion: 1,
  source: { kind: "agent-team", id: "squad-1" },
  ...fields,
})

let spans: AgentTraceSpan[]

const restoreDb = setupDbTestFixture({ seeded: false })
beforeEach(async () => {
  await restoreDb()
  executeAgentMock.mockReset()
  externalExecuteMock.mockReset()
  externalGetAgentMock.mockReset().mockReturnValue({
    config: { protocol: "codex-app-server" },
    connectionStatus: "connected",
    sessions: liveSessions,
  })
  placeDispatchedAgentMock.mockReset()
  placeDispatchedAgentMock.mockImplementation(async () => undefined)
  registerAgentMock.mockClear()
  finishAgentMock.mockClear()
  cancelAgentMock.mockClear()
  registered.clear()
  ports.clear()
  __resetAgentTraceEmitterForTesting()
  spans = []
  setAgentTraceWriter((span) => spans.push(span))
})

describe("grantFieldsSet", () => {
  it("lists the fields a grant sets, never its version or source", () => {
    expect(grantFieldsSet(grant({}))).toEqual([])
    expect(grantFieldsSet(grant({ tools: { deny: ["Bash"] }, model: undefined }))).toEqual([
      "tools",
    ])
  })
})

describe("launchChildRun: agent", () => {
  it("writes the child's job row under its parent before the engine starts, then settles it", async () => {
    await seedParent()
    let rowAtStart: ExecutionRun | undefined
    executeAgentMock.mockImplementation(async () => {
      rowAtStart = await getExecutionRun(childJobExecutionRunId("child-1"))
      return { text: "the answer", channel: "sidecar", toolsAvailable: true }
    })

    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        target: { kind: "agent", prompt: "do the thing", systemPrompt: "be brief" },
        title: "team-delegation:d1",
        childId: "child-1",
      })
    )

    expect(launched.executionRunId).toBe("execution:job:child-1")
    await expect(launched.outcome).resolves.toEqual({ status: "completed", text: "the answer" })
    expect(rowAtStart).toMatchObject({
      kind: "job",
      parentRunId: PARENT_ID,
      // The parent's conversation, when the caller names none.
      sessionId: "session-parent",
      title: "team-delegation:d1",
      status: "running",
    })
    expect(executeAgentMock).toHaveBeenCalledWith(
      "do the thing",
      expect.objectContaining({
        systemPrompt: "be brief",
        abortSignal: expect.any(AbortSignal),
        executionIdentity: { runId: "execution:job:child-1", sessionId: "session-parent" },
      })
    )
    const row = await getExecutionRun(launched.executionRunId)
    expect(row?.status).toBe("completed")
    expect(row?.actingIdentity?.trigger).toBe("child")
  })

  it("parents the child on its delegation when it belongs to one", async () => {
    await seedParent()
    await seedParent({ id: "execution:delegation:dl-1", kind: "delegation", sourceId: "dl-1" })
    executeAgentMock.mockResolvedValue({ text: "", channel: "sidecar", toolsAvailable: true })
    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        delegationRunId: "execution:delegation:dl-1",
        target: { kind: "agent", prompt: "p" },
        title: "t",
      })
    )
    await launched.outcome
    expect((await getExecutionRun(launched.executionRunId))?.parentRunId).toBe(
      "execution:delegation:dl-1"
    )
  })

  it("refuses a parent that has no row and writes nothing", async () => {
    const result = await launchChildRun({
      parentRunId: "execution:team:missing",
      target: { kind: "agent", prompt: "p" },
      title: "t",
      childId: "orphan",
    })
    expect(result).toEqual({
      started: false,
      reason: "parent_not_found",
      detail: "execution:team:missing",
    })
    expect(await getExecutionRun(childJobExecutionRunId("orphan"))).toBeUndefined()
    expect(executeAgentMock).not.toHaveBeenCalled()
  })

  it("runs as the named profile, with its tools flag and directory", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok", channel: "text", toolsAvailable: false })
    const launched = started(
      await launchChildRun({
        target: {
          kind: "agent",
          prompt: "p",
          characterId: "char-1",
          toolsEnabled: false,
          cwd: "/repo",
        },
        title: "char-1",
      })
    )
    await launched.outcome
    expect(executeAgentMock).toHaveBeenCalledWith(
      "p",
      expect.objectContaining({ characterId: "char-1", toolsEnabled: false, cwd: "/repo" })
    )
    expect(spans[0]?.agentId).toBe("char-1")
  })

  it("hands the grants to executeAgent, which applies every field", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok", channel: "sidecar", toolsAvailable: true })
    const grants = [grant({ tools: { deny: ["Bash"] }, instructions: ["cite sources"] })]
    const launched = started(
      await launchChildRun({ target: { kind: "agent", prompt: "p" }, grants, title: "t" })
    )
    await launched.outcome
    expect(executeAgentMock.mock.calls[0][1].capabilityGrants).toEqual(grants)
  })

  it("settles a thrown run as failed, on the row and in the outcome", async () => {
    executeAgentMock.mockRejectedValue(new Error("provider down"))
    const launched = started(
      await launchChildRun({ target: { kind: "agent", prompt: "p" }, title: "t" })
    )
    await expect(launched.outcome).resolves.toEqual({ status: "failed", error: "provider down" })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("failed")
  })

  it("refuses to start once the signal is aborted, and writes nothing", async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await launchChildRun({
      target: { kind: "agent", prompt: "p" },
      title: "t",
      childId: "never",
      signal: controller.signal,
    })
    expect(result).toEqual({ started: false, reason: "cancelled" })
    expect(await getExecutionRun(childJobExecutionRunId("never"))).toBeUndefined()
  })

  it("stops the engine on abort and settles the row cancelled", async () => {
    executeAgentMock.mockImplementation(
      (_prompt: string, config: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          config.abortSignal.addEventListener("abort", () => reject(new Error("aborted")))
        )
    )
    const controller = new AbortController()
    const launched = started(
      await launchChildRun({
        target: { kind: "agent", prompt: "p" },
        title: "t",
        signal: controller.signal,
      })
    )
    controller.abort(new Error("team delegation cancelled"))
    await expect(launched.outcome).resolves.toMatchObject({ status: "cancelled" })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("cancelled")
  })

  it("registers a background child in the Job Center only after its row exists, and settles the entry", async () => {
    let rowAtRegistration: ExecutionRun | undefined
    registerAgentMock.mockImplementationOnce((id: string) => {
      void getExecutionRun(childJobExecutionRunId(id)).then((row) => {
        rowAtRegistration = row
      })
      const controller = new AbortController()
      registered.set(id, controller)
      return controller.signal
    })
    executeAgentMock.mockResolvedValue({ text: "done", channel: "sidecar", toolsAvailable: true })
    const launched = started(
      await launchChildRun({
        target: {
          kind: "agent",
          prompt: "summarise",
          background: { label: "team-delegation:d1", kind: "team-delegation" },
        },
        title: "team-delegation:d1",
        childId: "bg_1",
      })
    )
    await launched.outcome
    expect(rowAtRegistration?.id).toBe("execution:job:bg_1")
    expect(registerAgentMock).toHaveBeenCalledWith("bg_1", {
      label: "team-delegation:d1",
      kind: "team-delegation",
      prompt: "summarise",
    })
    expect(finishAgentMock).toHaveBeenCalledWith("bg_1", { text: "done" })
    expect(executeAgentMock).toHaveBeenCalledWith(
      "summarise",
      expect.objectContaining({ calledFrom: null })
    )
  })

  it("registers a caller's engine that asks for it, with its owner and its usage (R05)", async () => {
    const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 }
    const launched = started(
      await launchChildRun({
        sessionId: "chat",
        target: {
          kind: "agent",
          label: "reviewer",
          background: { label: "reviewer", kind: "plugin-agent", prompt: "p", pluginId: "acme" },
          engine: { run: async () => ({ status: "completed", text: "ok", usage }) },
        },
        title: "reviewer",
        childId: "bg_engine",
      })
    )
    await launched.outcome
    expect(registerAgentMock).toHaveBeenCalledWith("bg_engine", {
      label: "reviewer",
      kind: "plugin-agent",
      prompt: "p",
      pluginId: "acme",
      sessionId: "chat",
    })
    expect(finishAgentMock).toHaveBeenCalledWith("bg_engine", { text: "ok", usage })
  })

  it("lets the turn that waits for a background child lend it its place", async () => {
    executeAgentMock.mockResolvedValue({ text: "done", channel: "sidecar", toolsAvailable: true })
    const turn = await startToolExecutionRun("chat", { localAuthorization: LOCAL_PERSON_RUN })
    const launched = started(
      await launchChildRun({
        parentRunId: turn.id,
        target: {
          kind: "agent",
          prompt: "summarise",
          background: { label: "team-delegation:d2", kind: "team-delegation" },
        },
        title: "team-delegation:d2",
        awaited: true,
      })
    )
    await launched.outcome
    expect(executeAgentMock).toHaveBeenCalledWith(
      "summarise",
      expect.objectContaining({ calledFrom: "chat" })
    )
  })

  it("lends no place of the conversation a background workflow only reports to", async () => {
    executeAgentMock.mockResolvedValue({ text: "done", channel: "sidecar", toolsAvailable: true })
    const now = Date.now()
    await getDb().executionRuns.put({
      id: "execution:workflow:im",
      kind: "workflow",
      sourceId: "im",
      sessionId: "chat",
      title: "im",
      status: "running",
      currentRevision: 0,
      startedAt: now,
      updatedAt: now,
    })
    const launched = started(
      await launchChildRun({
        parentRunId: "execution:workflow:im",
        target: { kind: "agent", prompt: "summarise" },
        title: "step",
      })
    )
    await launched.outcome
    expect(executeAgentMock).toHaveBeenCalledWith(
      "summarise",
      expect.objectContaining({ calledFrom: null })
    )
  })

  it("stops a background child cancelled from the Job Center", async () => {
    executeAgentMock.mockImplementation(
      (_prompt: string, config: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          config.abortSignal.addEventListener("abort", () => reject(new Error("aborted")))
        )
    )
    const launched = started(
      await launchChildRun({
        target: {
          kind: "agent",
          prompt: "p",
          background: { label: "team-delegation:d2", kind: "team-delegation" },
        },
        title: "t",
        childId: "bg_2",
      })
    )
    registered.get("bg_2")!.abort()
    await expect(launched.outcome).resolves.toMatchObject({ status: "cancelled" })
    expect(finishAgentMock).toHaveBeenCalledWith(
      "bg_2",
      expect.objectContaining({ error: expect.any(String) })
    )
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("cancelled")
  })

  it("fails a child whose Job Center id is taken without settling the other entry", async () => {
    registered.set("bg_taken", new AbortController())
    const launched = started(
      await launchChildRun({
        target: {
          kind: "agent",
          prompt: "p",
          background: { label: "team-delegation:d3", kind: "team-delegation" },
        },
        title: "t",
        childId: "bg_taken",
      })
    )
    await expect(launched.outcome).resolves.toMatchObject({ status: "failed" })
    expect(finishAgentMock).not.toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
  })
})

describe("launchChildRun: a caller's own agent engine", () => {
  it("writes the row first, runs the caller's engine and settles the row from its outcome", async () => {
    await seedParent()
    let rowAtRun: ExecutionRun | undefined
    const run = jest.fn(async (signal: AbortSignal) => {
      rowAtRun = await getExecutionRun(childJobExecutionRunId("dispatch-1"))
      expect(signal.aborted).toBe(false)
      return { status: "completed" as const, text: "dispatched answer" }
    })
    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        sessionId: "chat-1",
        target: { kind: "agent", label: "coder", engine: { run } },
        title: "coder",
        childId: "dispatch-1",
      })
    )
    await expect(launched.outcome).resolves.toEqual({
      status: "completed",
      text: "dispatched answer",
    })
    expect(rowAtRun).toMatchObject({
      parentRunId: PARENT_ID,
      sessionId: "chat-1",
      status: "running",
    })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("completed")
    expect(spans[0]).toMatchObject({ providerName: "cognia.subagent", agentId: "coder" })
    // The caller keeps its own journal: no Job Center entry from here.
    expect(registerAgentMock).not.toHaveBeenCalled()
  })

  it("runs a turn of its own under the id its owner recorded, and never replaces that run", async () => {
    const turn = {
      runId: "execution:attempt-1",
      sourceId: "scheduler-execution-1",
      projectId: "p1",
    }
    const identities: unknown[] = []
    const launch = () =>
      launchChildRun({
        turn: { ...turn, schedule: { authorization: LOCAL_PERSON_RUN } },
        childId: "attempt-1",
        target: {
          kind: "agent",
          label: "agent-task",
          engine: {
            run: async (_signal, identity) => {
              identities.push(identity)
              await new Promise((resolve) => setTimeout(resolve))
              expect(hasRunStop(turn.runId)).toBe(true)
              return { status: "completed" }
            },
          },
        },
        title: "Board task",
      })
    const launched = started(await launch())
    expect(launched.executionRunId).toBe(turn.runId)
    await launched.outcome
    expect(await getExecutionRun(turn.runId)).toMatchObject({
      kind: "agent-turn",
      sourceId: "scheduler-execution-1",
      projectId: "p1",
      status: "completed",
      actingIdentity: {
        trigger: "schedule",
        authorizingPrincipal: { kind: "local-person" },
      },
    })
    expect(identities).toEqual([{ runId: turn.runId }])
    // The same attempt started again finds its run instead of opening another.
    const again = await launch()
    if (again.started) await again.outcome
    expect(await getDb().executionRuns.count()).toBe(1)
  })

  it("gives a turn under a parent no session of the parent's, and no admission of its own", async () => {
    await seedParent()
    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        turn: { runId: "execution:attempt-2", schedule: { authorization: LOCAL_PERSON_RUN } },
        target: {
          kind: "agent",
          label: "agent-task",
          engine: { run: async () => ({ status: "completed" }) },
        },
        title: "Board task",
      })
    )
    await launched.outcome
    const row = await getExecutionRun("execution:attempt-2")
    expect(row).toMatchObject({ kind: "agent-turn", parentRunId: PARENT_ID })
    expect(row?.sessionId).toBeUndefined()
    expect(row?.actingIdentity?.trigger).toBe("child")
  })

  it("refuses grants, which the caller's engine does not apply", async () => {
    const run = jest.fn()
    await expect(
      launchChildRun({
        target: { kind: "agent", label: "coder", engine: { run } },
        grants: [grant({ model: "m" })],
        title: "coder",
      })
    ).resolves.toEqual({ started: false, reason: "grant_not_honoured", detail: "model" })
    expect(run).not.toHaveBeenCalled()
  })

  it("aborts the engine's signal on a stop and fails a throwing engine", async () => {
    const controller = new AbortController()
    let seen: AbortSignal | undefined
    const stopped = started(
      await launchChildRun({
        target: {
          kind: "agent",
          label: "coder",
          engine: {
            run: (signal) =>
              new Promise((resolve) => {
                seen = signal
                signal.addEventListener("abort", () => resolve({ status: "cancelled" }))
              }),
          },
        },
        title: "coder",
        signal: controller.signal,
      })
    )
    controller.abort()
    await expect(stopped.outcome).resolves.toEqual({ status: "cancelled" })
    expect(seen?.aborted).toBe(true)
    expect((await getExecutionRun(stopped.executionRunId))?.status).toBe("cancelled")

    const thrown = started(
      await launchChildRun({
        target: {
          kind: "agent",
          label: "coder",
          engine: {
            run: async () => {
              throw new Error("dispatch crashed")
            },
          },
        },
        title: "coder",
      })
    )
    await expect(thrown.outcome).resolves.toEqual({ status: "failed", error: "dispatch crashed" })
  })

  it("observes a missing pinned parent only for Host journal recovery", async () => {
    const run = jest.fn(async () => ({ status: "completed" as const }))
    const result = started(
      await launchChildRun({
        parentRunId: "execution:tool:gone",
        missingParent: "unparented",
        target: { kind: "agent", label: "coder", engine: { run } },
        title: "coder",
      })
    )
    await result.outcome
    expect(run).toHaveBeenCalledTimes(1)
    expect((await getExecutionRun(result.executionRunId))?.parentRunId).toBeUndefined()
  })
})

describe("launchChildRun: external", () => {
  it("refuses unhonourable grant sub-fields before writing anything", async () => {
    const result = await launchChildRun({
      target: { kind: "external", agentId: "codex", prompt: "p" },
      grants: [grant({ tools: { add: ["Bash"] }, provider: "openai" })],
      title: "t",
      childId: "ext-1",
    })
    expect(result).toEqual({
      started: false,
      reason: "grant_not_honoured",
      detail: "provider,tools.add",
    })
    expect(await getExecutionRun(childJobExecutionRunId("ext-1"))).toBeUndefined()
  })

  it("refuses protocol-unsupported narrowing grants and authority fail-closed before writing anything", async () => {
    externalGetAgentMock.mockReturnValue({ config: { protocol: "a2a" } })
    const a2aProfile = await launchChildRun({
      target: { kind: "external", agentId: "remote-a2a", prompt: "p" },
      grants: [grant({ permissionProfile: { workspace: "ask" } })],
      title: "t",
      childId: "ext-a2a",
    })
    expect(a2aProfile).toMatchObject({ started: false, reason: "unsupported_authority" })
    expect(await getExecutionRun(childJobExecutionRunId("ext-a2a"))).toBeUndefined()

    externalGetAgentMock.mockReturnValue({ config: { protocol: "acp" } })
    const acpDeny = await launchChildRun({
      target: { kind: "external", agentId: "acp-agent", prompt: "p" },
      authority: { schemaVersion: 1, tools: { deny: ["Bash"] } },
      title: "t",
      childId: "ext-acp",
    })
    expect(acpDeny).toMatchObject({ started: false, reason: "unsupported_authority" })
    expect(await getExecutionRun(childJobExecutionRunId("ext-acp"))).toBeUndefined()

    externalGetAgentMock.mockReturnValue(undefined)
    const missing = await launchChildRun({
      target: { kind: "external", agentId: "unregistered", prompt: "p" },
      authority: { schemaVersion: 1, permissionMode: "plan" },
      title: "t",
      childId: "ext-missing",
    })
    expect(missing).toMatchObject({ started: false, reason: "unsupported_authority" })
    expect(await getExecutionRun(childJobExecutionRunId("ext-missing"))).toBeUndefined()
  })

  it("enforces protocol-supported grants, authority, and budget on the external child itself", async () => {
    externalGetAgentMock.mockReturnValue({ config: { protocol: "codex-app-server" } })
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "safe" })
    const launched = started(
      await launchChildRun({
        target: {
          kind: "external",
          agentId: "codex",
          prompt: "audit",
          systemPrompt: "base",
        },
        authority: { schemaVersion: 1, maxTurns: 4 },
        grants: [
          grant({
            instructions: ["extra rule"],
            model: "o3",
            effort: "high",
            permissionMode: "default",
            permissionProfile: { workspace: "ask" },
            tools: { deny: ["Bash"] },
            maxBudgetUsd: 1.5,
          }),
        ],
        title: "t",
        childId: "ext-enforced",
      })
    )
    await expect(launched.outcome).resolves.toEqual({ status: "completed", text: "safe" })
    expect(externalExecuteMock).toHaveBeenCalledWith(
      "codex",
      "audit",
      expect.objectContaining({
        systemPrompt: "base\n\nextra rule",
        model: "o3",
        reasoningEffort: "high",
        maxSteps: 4,
        nativePolicy: { tools: { deny: ["Bash"] } },
        onPermissionRequest: expect.any(Function),
      })
    )
    const stored = await getExecutionRun(launched.executionRunId)
    expect(stored?.authority).toMatchObject({
      permissionMode: "default",
      permissionProfile: { workspace: "ask" },
      tools: { deny: ["Bash"] },
      maxTurns: 4,
    })
    expect(stored?.recoveryAuthority).toMatchObject({ maxTurns: 4, tools: { deny: ["Bash"] } })
    expect(stored?.runLedger?.limits).toMatchObject({ costUsd: 1.5 })
  })

  it("places the agent, runs it in the working directory and returns its answer", async () => {
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "patched" })
    const launched = started(
      await launchChildRun({
        target: {
          kind: "external",
          agentId: "claude-code",
          prompt: "fix it",
          systemPrompt: "sys",
          workingDirectory: "/repo",
        },
        // A grant that sets nothing is not a widening.
        grants: [grant({})],
        title: "t",
      })
    )
    await expect(launched.outcome).resolves.toEqual({ status: "completed", text: "patched" })
    expect(placeDispatchedAgentMock).toHaveBeenCalledWith(
      "claude-code",
      "/repo",
      expect.anything(),
      { projectPath: "/repo" }
    )
    expect(externalExecuteMock).toHaveBeenCalledWith(
      "claude-code",
      "fix it",
      expect.objectContaining({ systemPrompt: "sys", workingDirectory: "/repo" })
    )
    const { personalEgressOptionsSource, assertPersonalEgress } = await import("./personal-egress")
    const source = personalEgressOptionsSource(externalExecuteMock.mock.calls[0][2])
    expect(source).toMatchObject({ executionRunId: launched.executionRunId })
    const db = (await import("@/lib/db/schema")).getDb()
    await db.executionRuns.update(launched.executionRunId, {
      personalMarks: [{ person: { kind: "local-person" }, source: "P2", markedAt: 1 }],
    })
    await expect(assertPersonalEgress(source!)).rejects.toMatchObject({
      code: "personal-egress-denied",
    })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("completed")
  })

  it("fails on a placement refusal without running the agent", async () => {
    placeDispatchedAgentMock.mockRejectedValue(new Error("environment refused"))
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "codex", prompt: "p" },
        title: "t",
      })
    )
    await expect(launched.outcome).resolves.toEqual({
      status: "failed",
      error: "environment refused",
    })
    expect(externalExecuteMock).not.toHaveBeenCalled()
  })

  it("reports the agent's own failure", async () => {
    externalExecuteMock.mockResolvedValue({ success: false, error: "boom" })
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "codex", prompt: "p" },
        title: "t",
      })
    )
    await expect(launched.outcome).resolves.toEqual({ status: "failed", error: "boom" })
  })

  it("ends the run at its deadline and says so", async () => {
    externalExecuteMock.mockImplementation(
      (_id: string, _prompt: string, options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          options.signal.addEventListener("abort", () => reject(new Error("timed out")))
        )
    )
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "codex", prompt: "p", timeoutMs: 5 },
        title: "t",
      })
    )
    await expect(launched.outcome).resolves.toEqual({
      status: "failed",
      error: "timed out",
      timedOut: true,
    })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("failed")
  })

  it("does not start the agent when stopped during placement", async () => {
    const placement = deferred<undefined>()
    placeDispatchedAgentMock.mockImplementation(() => placement.promise)
    const controller = new AbortController()
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "codex", prompt: "p" },
        title: "t",
        signal: controller.signal,
      })
    )
    controller.abort()
    placement.resolve(undefined)
    await expect(launched.outcome).resolves.toMatchObject({ status: "cancelled" })
    expect(externalExecuteMock).not.toHaveBeenCalled()
  })
})

describe("launchChildRun: twin", () => {
  it("resolves a twin child's readers from the live Host root", async () => {
    const root = await startToolExecutionRun("session-parent", {
      localAuthorization: LOCAL_PERSON_RUN,
    })
    ports.set("twin-answer", {
      start: (input: TwinAnswerInput): StartedChildEngine => ({
        stop: jest.fn(),
        outcome: preparePersonalHistory(
          input.personalContext?.sessionId,
          [
            {
              id: "twin-private",
              text: "PRIVATE_TWIN_PERSONA",
              metadata: {
                personalMarks: [
                  { person: { kind: "local-person" }, source: "twin-history", markedAt: 1 },
                ],
              },
            },
          ],
          input.personalContext
        ).then((history) => ({ status: "completed", text: history.messages[0].text })),
      }),
    })
    const input = {
      parentRunId: root.id,
      target: { kind: "twin" as const, twinId: "tw", question: "q" },
      title: "Twin",
    }
    const own = started(await launchChildRun(input))
    await expect(own.outcome).resolves.toEqual({
      status: "completed",
      text: "PRIVATE_TWIN_PERSONA",
    })
    await recordAbsorbedRequester(root.id, {
      kind: "platform",
      platform: "lark",
      adapterId: "a",
      remoteUserId: "other",
    })
    const shared = started(await launchChildRun(input))
    expect(JSON.stringify(await shared.outcome)).not.toContain("PRIVATE_TWIN_PERSONA")
    await expect(shared.outcome).resolves.toMatchObject({
      text: expect.stringContaining("[Withheld:"),
    })
  })

  it("answers through the twin-answer port with the grants", async () => {
    const start = jest.fn((_input: TwinAnswerInput): StartedChildEngine => ({
      outcome: Promise.resolve({ status: "completed", text: "as the twin" }),
      stop: jest.fn(),
    }))
    ports.set("twin-answer", { start })
    const grants = [grant({ knowledgeBases: { add: ["kb-1"] } })]
    const launched = started(
      await launchChildRun({
        target: { kind: "twin", twinId: "twin-1", question: "what now?", systemPrompt: "base" },
        grants,
        title: "t",
      })
    )
    await expect(launched.outcome).resolves.toEqual({ status: "completed", text: "as the twin" })
    expect(start).toHaveBeenCalledWith({
      twinId: "twin-1",
      question: "what now?",
      systemPrompt: "base",
      grants,
      personalContext: { executionRunId: launched.executionRunId },
      calledFrom: null,
    })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("completed")
  })

  it("fails the child when no module provides the port", async () => {
    const launched = started(
      await launchChildRun({
        target: { kind: "twin", twinId: "twin-1", question: "q" },
        title: "t",
      })
    )
    await expect(launched.outcome).resolves.toEqual({
      status: "failed",
      error: "engine_unavailable: twin-answer",
    })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("failed")
  })

  it("uses the journaled child's context rather than fields on the target", async () => {
    await seedParent()
    const start = jest.fn((): StartedChildEngine => ({
      outcome: Promise.resolve({ status: "completed" }),
      stop: jest.fn(),
    }))
    ports.set("twin-answer", { start })
    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        target: {
          kind: "twin",
          twinId: "twin-1",
          question: "q",
          ...{ personalContext: { executionRunId: "forged" }, readers: [{ kind: "local-person" }] },
        },
        title: "t",
      })
    )
    await launched.outcome
    expect(start).toHaveBeenCalledWith({
      twinId: "twin-1",
      question: "q",
      grants: [],
      personalContext: { sessionId: "session-parent", executionRunId: launched.executionRunId },
      // The parent is a Squad run, which only reports to that conversation.
      calledFrom: null,
    })
  })

  it("forwards a stop to the twin's engine", async () => {
    const outcome = deferred<ChildRunOutcome>()
    const stop = jest.fn(() => outcome.resolve({ status: "cancelled" }))
    ports.set("twin-answer", { start: () => ({ outcome: outcome.promise, stop }) })
    const controller = new AbortController()
    const launched = started(
      await launchChildRun({
        target: { kind: "twin", twinId: "twin-1", question: "q" },
        title: "t",
        signal: controller.signal,
      })
    )
    controller.abort(new Error("team delegation cancelled"))
    await launched.outcome
    expect(stop).toHaveBeenCalledWith("team delegation cancelled")
  })
})

describe("launchChildRun: squad", () => {
  it("is refused when no module provides the port", async () => {
    await expect(
      launchChildRun({
        target: { kind: "squad", squadId: "s2", brief: "", origin: "delegation" },
        title: "t",
      })
    ).resolves.toEqual({ started: false, reason: "engine_unavailable", detail: "squad-launch" })
  })

  it("passes the Squad's refusal through", async () => {
    ports.set("squad-launch", {
      start: async (): Promise<SquadLaunchResult> => ({
        started: false,
        reason: "already_running",
      }),
    })
    await expect(
      launchChildRun({
        target: { kind: "squad", squadId: "s2", brief: "", origin: "delegation" },
        title: "t",
      })
    ).resolves.toEqual({ started: false, reason: "engine_refused", detail: "already_running" })
  })

  it("links the Squad run to its parent, writes no job row and forwards a stop", async () => {
    await seedParent()
    const outcome = deferred<ChildRunOutcome>()
    const stop = jest.fn(() => outcome.resolve({ status: "cancelled" }))
    const start = jest.fn(async (_input: SquadLaunchInput): Promise<SquadLaunchResult> => ({
      started: true,
      executionRunId: "execution:team:run_team_child",
      squadRunId: "run_team_child",
      outcome: outcome.promise,
      stop,
    }))
    ports.set("squad-launch", { start })
    const controller = new AbortController()
    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        target: { kind: "squad", squadId: "s2", brief: "", origin: "delegation", ultracode: true },
        title: "t",
        signal: controller.signal,
      })
    )
    expect(launched).toMatchObject({
      childId: "run_team_child",
      executionRunId: "execution:team:run_team_child",
    })
    // The parent's conversation is not handed on: the Squad would project
    // its progress into a thread that did not ask for it.
    expect(start).toHaveBeenCalledWith({
      squadId: "s2",
      brief: "",
      origin: "delegation",
      launchedByRunId: PARENT_ID,
      ultracode: true,
    })
    controller.abort()
    await expect(launched.outcome).resolves.toEqual({ status: "cancelled" })
    expect(stop).toHaveBeenCalled()
    expect(await getDb().executionRuns.where("kind").equals("job").count()).toBe(0)
  })

  it("hands the Squad a caller brings to the launch, which decides whether to save it", async () => {
    const start = jest.fn(async (_input: SquadLaunchInput): Promise<SquadLaunchResult> => ({
      started: false,
      reason: "not_ready",
    }))
    ports.set("squad-launch", { start })
    const definition = { id: "s2", name: "Ad hoc" } as never
    await launchChildRun({
      target: { kind: "squad", squadId: "s2", definition, brief: "", origin: "plugin" },
      title: "t",
    })
    expect(start).toHaveBeenCalledWith({ squadId: "s2", definition, brief: "", origin: "plugin" })
  })

  it("forwards authority and honoured grants to squad-launch while refusing unhonourable grant fields", async () => {
    await seedParent()
    const outcome = deferred<ChildRunOutcome>()
    const start = jest.fn(async (_input: SquadLaunchInput): Promise<SquadLaunchResult> => ({
      started: true,
      executionRunId: "execution:team:run_team_auth",
      squadRunId: "run_team_auth",
      outcome: outcome.promise,
      stop: jest.fn(),
    }))
    ports.set("squad-launch", { start })

    await expect(
      launchChildRun({
        target: { kind: "squad", squadId: "s2", brief: "", origin: "delegation" },
        grants: [grant({ model: "claude-opus-4", tools: { add: ["Bash"] } })],
        title: "t",
      })
    ).resolves.toEqual({
      started: false,
      reason: "grant_not_honoured",
      detail: "model,tools.add",
    })
    expect(start).not.toHaveBeenCalled()

    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        authority: { schemaVersion: 1, maxTurns: 6 },
        grants: [
          grant({
            instructions: ["stay read-only"],
            effort: "medium",
            permissionMode: "plan",
            tools: { deny: ["Write"] },
            maxBudgetUsd: 2.5,
          }),
        ],
        target: { kind: "squad", squadId: "s2", brief: "review", origin: "delegation" },
        title: "t",
      })
    )
    expect(start).toHaveBeenCalledWith({
      squadId: "s2",
      brief: "review",
      origin: "delegation",
      launchedByRunId: PARENT_ID,
      authority: expect.objectContaining({
        permissionMode: "plan",
        tools: { deny: ["Write"] },
        maxTurns: 6,
      }),
      grantInstructions: ["stay read-only"],
      grantEffort: "medium",
      maxBudgetUsd: 2.5,
    })
    outcome.resolve({ status: "completed", text: "ok" })
    await expect(launched.outcome).resolves.toEqual({ status: "completed", text: "ok" })
  })

  it("pins input.authority on agent children both as a narrowing grant and as immutable inherited authority", async () => {
    executeAgentMock.mockResolvedValueOnce({ text: "done" })
    const launched = started(
      await launchChildRun({
        authority: {
          schemaVersion: 1,
          permissionMode: "plan",
          tools: { deny: ["Bash"] },
          maxTurns: 3,
        },
        target: { kind: "agent", prompt: "inspect" },
        title: "inspect",
        childId: "agent-auth",
      })
    )
    await expect(launched.outcome).resolves.toEqual({ status: "completed", text: "done" })
    expect(executeAgentMock).toHaveBeenCalledWith(
      "inspect",
      expect.objectContaining({
        capabilityGrants: [
          expect.objectContaining({
            permissionMode: "plan",
            tools: { deny: ["Bash"] },
            maxTurns: 3,
          }),
        ],
      })
    )
    const { resolveRunAuthority } = await import("./run-authority")
    const resolved = await resolveRunAuthority({ runId: launched.executionRunId })
    expect(resolved.inheritedAuthority).toMatchObject({
      permissionMode: "plan",
      tools: { deny: ["Bash"] },
      maxTurns: 3,
    })
  })
})

describe("launchChildRun: run-control stop", () => {
  const hanging = (signal: AbortSignal) =>
    new Promise<ChildRunOutcome>((resolve) =>
      signal.addEventListener("abort", () => resolve({ status: "cancelled" }))
    )

  it("registers the engine's stop under the child's run id while it runs", async () => {
    let seen: AbortSignal | undefined
    const launched = started(
      await launchChildRun({
        target: {
          kind: "agent",
          label: "coder",
          engine: {
            run: (signal) => {
              seen = signal
              return hanging(signal)
            },
          },
        },
        title: "coder",
      })
    )
    expect(hasRunStop(launched.executionRunId)).toBe(true)
    await expect(stopRegisteredRun(launched.executionRunId)).resolves.toBe(true)
    await expect(launched.outcome).resolves.toEqual({ status: "cancelled" })
    expect(seen?.aborted).toBe(true)
    // Gone once the engine settled: a later stop finds nothing.
    expect(hasRunStop(launched.executionRunId)).toBe(false)
  })

  it("registers the caller's own stop when it hands one", async () => {
    const controller = new AbortController()
    const persisted: string[] = []
    const launched = started(
      await launchChildRun({
        target: { kind: "agent", label: "coder", engine: { run: hanging } },
        title: "coder",
        signal: controller.signal,
        stop: async () => {
          persisted.push("intent")
          controller.abort()
        },
      })
    )
    await stopRegisteredRun(launched.executionRunId)
    expect(persisted).toEqual(["intent"])
    await expect(launched.outcome).resolves.toEqual({ status: "cancelled" })
  })

  it("cancels a Job Center child through the manager, whose abort stops the engine", async () => {
    executeAgentMock.mockImplementation(
      (_prompt: string, config: { abortSignal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          config.abortSignal.addEventListener("abort", () => reject(new Error("aborted")))
        )
    )
    const launched = started(
      await launchChildRun({
        target: {
          kind: "agent",
          prompt: "p",
          background: { label: "team-delegation:d3", kind: "team-delegation" },
        },
        title: "t",
        childId: "bg_3",
      })
    )
    await stopRegisteredRun(launched.executionRunId)
    expect(cancelAgentMock).toHaveBeenCalledWith("bg_3")
    await expect(launched.outcome).resolves.toMatchObject({ status: "cancelled" })
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("cancelled")
  })
})

describe("launchChildRun: every target links to its parent (ADR-0252 §6.5)", () => {
  it.each(["agent", "external", "twin", "caller engine"] as const)(
    "writes the %s child's row under the parent, settled from its outcome",
    async (kind) => {
      await seedParent()
      executeAgentMock.mockResolvedValue({ text: "ok", channel: "sidecar", toolsAvailable: true })
      externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
      ports.set("twin-answer", {
        start: (): StartedChildEngine => ({
          outcome: Promise.resolve({ status: "completed", text: "ok" }),
          stop: jest.fn(),
        }),
      })
      const target =
        kind === "agent"
          ? { kind: "agent" as const, prompt: "p" }
          : kind === "external"
            ? { kind: "external" as const, agentId: "codex", prompt: "p" }
            : kind === "twin"
              ? { kind: "twin" as const, twinId: "tw", question: "q" }
              : {
                  kind: "agent" as const,
                  label: "coder",
                  engine: { run: async () => ({ status: "completed" as const }) },
                }
      const launched = started(
        await launchChildRun({ parentRunId: PARENT_ID, target, title: kind, childId: `c-${kind}` })
      )
      await launched.outcome
      expect(await getExecutionRun(launched.executionRunId)).toMatchObject({
        kind: "job",
        parentRunId: PARENT_ID,
        status: "completed",
      })
    }
  )
})

describe("launchChildRun: ownership (X10)", () => {
  afterEach(() => __resetChildRunOwnershipForTesting())

  it("claims the child before its row exists, marks the row, and releases after settling", async () => {
    const claims = inProcessOwnership()
    const order: string[] = []
    __resetChildRunOwnershipForTesting({
      hold: async (runId) => {
        order.push(`hold ${(await getExecutionRun(runId)) ? "after" : "before"} row`)
        return claims.hold(runId)
      },
      held: claims.held,
    })
    let finish!: (outcome: ChildRunOutcome) => void
    const launched = started(
      await launchChildRun({
        target: {
          kind: "agent",
          label: "coder",
          engine: { run: () => new Promise((resolve) => (finish = resolve)) },
        },
        title: "coder",
        childId: "owned",
      })
    )
    expect(order).toEqual(["hold before row"])
    expect(await claims.held()).toEqual(new Set([launched.executionRunId]))
    const opening = (await listExecutionRunEvents(launched.executionRunId))[0]
    expect(opening).toMatchObject({ type: "run.started", payload: { launchedBy: "child-run" } })

    finish({ status: "completed" })
    await launched.outcome
    expect((await getExecutionRun(launched.executionRunId))?.status).toBe("completed")
    expect(await claims.held()).toEqual(new Set())
  })

  it("releases the claim when the row could not be written", async () => {
    const claims = inProcessOwnership()
    __resetChildRunOwnershipForTesting(claims)
    const spy = jest
      .spyOn(getDb().executionRuns, "add")
      .mockRejectedValueOnce(new Error("disk full"))
    const result = await launchChildRun({
      target: {
        kind: "agent",
        label: "coder",
        engine: { run: async () => ({ status: "completed" }) },
      },
      title: "coder",
      childId: "unwritten",
    })
    spy.mockRestore()
    expect(result).toMatchObject({ started: false, reason: "journal_failed" })
    expect(await claims.held()).toEqual(new Set())
  })
})

describe("dispatch span", () => {
  it("records one finished span per child with its dispatch latency and no prompt or answer", async () => {
    await seedParent()
    executeAgentMock.mockResolvedValue({
      text: "secret answer",
      channel: "sidecar",
      toolsAvailable: true,
    })
    const launched = started(
      await launchChildRun({
        parentRunId: PARENT_ID,
        target: { kind: "agent", prompt: "secret prompt" },
        title: "t",
        surface: "agent-team",
      })
    )
    await launched.outcome
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span).toMatchObject({
      operationName: "invoke_agent",
      providerName: "cognia.subagent",
      surface: "agent-team",
      runId: launched.executionRunId,
      sessionId: "session-parent",
      status: "ok",
      handoff: { fromAgent: PARENT_ID, toAgent: launched.executionRunId },
      metadata: expect.objectContaining({
        role: "child-run",
        targetKind: "agent",
        outcome: "completed",
        parentRunId: PARENT_ID,
      }),
    })
    const dispatch = span.events?.find((event) => event.name === "child.dispatch")
    expect(dispatch?.attributes).toEqual({ targetKind: "agent", latencyMs: expect.any(Number) })
    expect(JSON.stringify(span)).not.toMatch(/secret/)
  })

  it("marks a failed child with a code, not its error text", async () => {
    externalExecuteMock.mockResolvedValue({ success: false, error: "secret failure" })
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "codex", prompt: "p" },
        title: "t",
      })
    )
    await launched.outcome
    expect(spans[0]).toMatchObject({
      providerName: "cognia.external",
      status: "error",
      errorType: "child_failed",
      // Unparented and without a conversation: filed under its own run.
      sessionId: launched.executionRunId,
    })
    expect(JSON.stringify(spans[0])).not.toMatch(/secret/)
  })
})

describe("startAgentEngine", () => {
  it("never starts a run stopped before executeAgent loaded", async () => {
    const engine = startAgentEngine({ prompt: "p" })
    engine.stop("early")
    await expect(engine.outcome).resolves.toMatchObject({ status: "cancelled" })
    expect(executeAgentMock).not.toHaveBeenCalled()
  })
})

describe("launchChildRun external taskPause (F10)", () => {
  it("projects A2A input-required/auth-required as waiting with a durable interrupt instead of completed", async () => {
    externalExecuteMock.mockResolvedValueOnce({
      success: true,
      finalResponse: "Need approval token",
      taskPause: {
        reason: "auth-required",
        taskId: "a2a-task-7",
        contextId: "a2a-ctx-7",
        message: "Need approval token",
      },
    })
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "a2a-remote", prompt: "deploy" },
        title: "remote deploy",
        childId: "a2a_wait_1",
      })
    )
    const outcome = await launched.outcome
    expect(outcome).toMatchObject({
      status: "waiting",
      waiting: {
        reason: "auth-required",
        taskId: "a2a-task-7",
        contextId: "a2a-ctx-7",
      },
    })
    const run = await getExecutionRun(launched.executionRunId)
    expect(run?.status).toBe("waiting")
  })

  it("keeps a parked external A2A job stoppable via stopRunTree and continuable/cancellable via generic job control (O1)", async () => {
    externalCancelMock.mockClear()
    const { executeRunControlCommand, stopRunTree } = await import("./run-control")
    const { installExecutionRunControlHandlers } = await import("./control-handlers")
    const installed = installExecutionRunControlHandlers()
    try {
      // 1. Parked job is stoppable immediately through stopRunTree -> cancels remote session & settles cancelled.
      externalExecuteMock.mockResolvedValueOnce({
        success: true,
        sessionId: "a2a-sess-stop",
        finalResponse: "Need confirmation",
        taskPause: {
          reason: "input-required",
          taskId: "remote-task-stop",
          contextId: "remote-ctx-stop",
        },
      })
      const parked = started(
        await launchChildRun({
          target: { kind: "external", agentId: "a2a-example", prompt: "inspect" },
          title: "parked stop test",
          childId: "a2a_parked_stop",
        })
      )
      await expect(parked.outcome).resolves.toMatchObject({
        status: "waiting",
        waiting: {
          reason: "input-required",
          taskId: "remote-task-stop",
          contextId: "remote-ctx-stop",
          agentId: "a2a-example",
          externalSessionId: "a2a-sess-stop",
        },
      })
      expect(hasRunStop(parked.executionRunId)).toBe(true)
      await expect(stopRunTree(parked.executionRunId)).resolves.toMatchObject({ stopped: true })
      expect(externalCancelMock).toHaveBeenCalledWith("a2a-example", "a2a-sess-stop")
      expect(await getExecutionRun(parked.executionRunId)).toMatchObject({ status: "cancelled" })
      expect(
        await getDb()
          .executionRunInterrupts.where("[runId+status]")
          .equals([parked.executionRunId, "pending"])
          .count()
      ).toBe(0)

      // 2. Generic `approve` continues the SAME remote task session with supplementary input, applied once.
      externalExecuteMock
        .mockResolvedValueOnce({
          success: true,
          sessionId: "a2a-sess-continue",
          finalResponse: "Please authorize prod deploy",
          taskPause: {
            reason: "auth-required",
            taskId: "remote-task-auth",
            contextId: "remote-ctx-auth",
            message: "Please authorize prod deploy",
          },
        })
        .mockResolvedValueOnce({
          success: true,
          sessionId: "a2a-sess-continue",
          finalResponse: "Deployed cleanly",
        })
      const authJob = started(
        await launchChildRun({
          target: { kind: "external", agentId: "a2a-example", prompt: "deploy prod" },
          title: "parked auth test",
          childId: "a2a_parked_auth",
        })
      )
      await authJob.outcome
      const authRun = (await getExecutionRun(authJob.executionRunId))!
      const [interrupt] = await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([authJob.executionRunId, "pending"])
        .toArray()
      expect(interrupt).toMatchObject({ type: "tool_approval" })

      const approved = await executeRunControlCommand(
        {
          runId: authJob.executionRunId,
          action: "approve",
          interruptId: interrupt!.id,
          idempotencyKey: "auth-approve-1",
          expectedRevision: authRun.currentRevision,
          actor: { remoteUserId: "local" },
          steerMessage: "Authorized for staging+prod",
        },
        { operatorIds: ["local"] }
      )
      expect(approved.accepted).toBe(true)
      expect(externalExecuteMock).toHaveBeenLastCalledWith(
        "a2a-example",
        "Authorized for staging+prod",
        expect.objectContaining({ sessionId: "a2a-sess-continue" })
      )
      expect(await getExecutionRun(authJob.executionRunId)).toMatchObject({ status: "completed" })

      // Duplicate approve does not re-execute the remote agent.
      const callsBeforeDup = externalExecuteMock.mock.calls.length
      const dup = await executeRunControlCommand(
        {
          runId: authJob.executionRunId,
          action: "approve",
          interruptId: interrupt!.id,
          idempotencyKey: "auth-approve-2",
          expectedRevision: authRun.currentRevision,
          actor: { remoteUserId: "local" },
        },
        { operatorIds: ["local"] }
      )
      expect(dup.accepted).toBe(false)
      expect(externalExecuteMock.mock.calls.length).toBe(callsBeforeDup)

      // 3. `deny` cancels the remote task and settles the job as cancelled.
      externalCancelMock.mockClear()
      externalExecuteMock.mockResolvedValueOnce({
        success: true,
        sessionId: "a2a-sess-deny",
        finalResponse: "Need approval",
        taskPause: {
          reason: "auth-required",
          taskId: "remote-task-deny",
          contextId: "remote-ctx-deny",
        },
      })
      const denyJob = started(
        await launchChildRun({
          target: { kind: "external", agentId: "a2a-example", prompt: "drop table" },
          title: "parked deny test",
          childId: "a2a_parked_deny",
        })
      )
      await denyJob.outcome
      const denyRun = (await getExecutionRun(denyJob.executionRunId))!
      const [denyInterrupt] = await getDb()
        .executionRunInterrupts.where("[runId+status]")
        .equals([denyJob.executionRunId, "pending"])
        .toArray()
      const denied = await executeRunControlCommand(
        {
          runId: denyJob.executionRunId,
          action: "deny",
          interruptId: denyInterrupt!.id,
          idempotencyKey: "auth-deny-1",
          expectedRevision: denyRun.currentRevision,
          actor: { remoteUserId: "local" },
        },
        { operatorIds: ["local"] }
      )
      expect(denied.accepted).toBe(true)
      expect(externalCancelMock).toHaveBeenCalledWith("a2a-example", "a2a-sess-deny")
      expect(await getExecutionRun(denyJob.executionRunId)).toMatchObject({ status: "cancelled" })

      // 4. `resume` on a parked input-required job uses interrupt CAS and settles without throwing.
      externalExecuteMock
        .mockResolvedValueOnce({
          success: true,
          sessionId: "a2a-sess-resume",
          finalResponse: "Need target branch",
          taskPause: {
            reason: "input-required",
            taskId: "remote-task-resume",
            contextId: "remote-ctx-resume",
          },
        })
        .mockResolvedValueOnce({
          success: true,
          sessionId: "a2a-sess-resume",
          finalResponse: "Merged into release/1.2",
        })
      const resumeJob = started(
        await launchChildRun({
          target: { kind: "external", agentId: "a2a-example", prompt: "merge pr" },
          title: "parked resume test",
          childId: "a2a_parked_resume",
        })
      )
      await resumeJob.outcome
      const resumeRun = (await getExecutionRun(resumeJob.executionRunId))!
      const resumed = await executeRunControlCommand(
        {
          runId: resumeJob.executionRunId,
          action: "resume",
          idempotencyKey: "input-resume-1",
          expectedRevision: resumeRun.currentRevision,
          actor: { remoteUserId: "local" },
          steerMessage: "Use release/1.2",
        },
        { operatorIds: ["local"] }
      )
      expect(resumed.accepted).toBe(true)
      expect(await getExecutionRun(resumeJob.executionRunId)).toMatchObject({ status: "completed" })
    } finally {
      installed.dispose()
    }
  })
})

describe("parked external task: what the agent says (R01-R03)", () => {
  const pause = {
    reason: "input-required" as const,
    taskId: "task-1",
    contextId: "ctx-1",
    agentId: "a2a",
    externalSessionId: "sess-1",
  }

  async function park(childId: string) {
    externalExecuteMock.mockResolvedValueOnce({
      success: true,
      sessionId: "sess-1",
      finalResponse: "which one?",
      taskPause: { reason: "input-required", taskId: "task-1", contextId: "ctx-1" },
    })
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "a2a", prompt: "go" },
        title: "remote",
        childId,
      })
    )
    await launched.outcome
    externalExecuteMock.mockReset()
    return launched.executionRunId
  }
  const reasons = async (runId: string) =>
    (await listExecutionRunEvents(runId))
      .filter((event) => event.type === "run.degraded")
      .map((event) => event.payload.reason)

  beforeEach(() => {
    externalCancelMock.mockClear()
    externalResumeMock.mockClear()
    readSessionTaskMock.mockReset().mockResolvedValue(undefined)
    liveSessions.has.mockReturnValue(true)
  })

  it("outlives the process that launched it: the orphan sweep leaves it waiting", async () => {
    const runId = await park("r01")
    await expect(reconcileOrphanedChildRuns()).resolves.toEqual([])
    expect(await getExecutionRun(runId)).toMatchObject({ status: "waiting" })
  })

  it("stays answerable after the time the person had for it", async () => {
    const runId = await park("r01-late")
    const later = Date.now() + 31 * 60_000
    const { recoverPendingRunInterrupts } = await import("./run-control")
    await recoverPendingRunInterrupts(later)
    await recoverPendingRunInterrupts(later)
    const [question] = await getDb().executionRunInterrupts.where("runId").equals(runId).toArray()
    expect(question).toMatchObject({ status: "pending" })
    expect(await reasons(runId)).toEqual(["external_answer_overdue"])
  })

  it.each([
    [{ state: "completed", text: "SAVED" }, { status: "completed", text: "SAVED" }, "completed"],
    [{ state: "failed", error: "broke" }, { status: "failed", error: "broke" }, "failed"],
    [{ state: "canceled" }, { status: "cancelled" }, "cancelled"],
  ])("takes the result of a task that ended offline: %j", async (task, outcome, status) => {
    const runId = await park(`r02-${status}`)
    liveSessions.has.mockReturnValue(false)
    readSessionTaskMock.mockResolvedValue({ taskId: "task-1", ...task })
    const continued = await continueParkedExternalJob(runId, pause, { input: "the first" })
    expect(externalResumeMock).toHaveBeenCalledWith("a2a", "sess-1")
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(continued.outcome).toMatchObject(outcome)
    expect(await getExecutionRun(runId)).toMatchObject({ status })
    expect(await reasons(runId)).toEqual(["external_answer_not_sent"])
  })

  it("starts nothing new when the agent forgot the task", async () => {
    const runId = await park("r02-gone")
    readSessionTaskMock.mockResolvedValue({ taskId: "task-1", state: "not_found" })
    const continued = await continueParkedExternalJob(runId, pause, { input: "the first" })
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(continued.outcome.status).toBe("failed")
  })

  it("keeps the question when the answer did not arrive and the task still waits", async () => {
    const runId = await park("r02-lost")
    readSessionTaskMock.mockResolvedValue({ taskId: "task-1", state: "paused" })
    externalExecuteMock.mockResolvedValue({ success: false, error: "connection reset" })
    await expect(continueParkedExternalJob(runId, pause, { input: "the first" })).rejects.toThrow(
      "connection reset"
    )
    expect(await getExecutionRun(runId)).toMatchObject({ status: "waiting" })
  })

  it("does not call a task cancelled that the agent still runs", async () => {
    const runId = await park("r03-working")
    readSessionTaskMock.mockResolvedValue({ taskId: "task-1", state: "working" })
    jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] })
    try {
      const stop = cancelParkedExternalJob(runId, pause)
      const refused = expect(stop).rejects.toThrow("has not ended yet")
      await jest.advanceTimersByTimeAsync(10_000)
      await refused
    } finally {
      jest.useRealTimers()
    }
    expect(externalCancelMock).toHaveBeenCalledTimes(1)
    expect(await getExecutionRun(runId)).toMatchObject({ status: "waiting" })
    expect(await reasons(runId)).toEqual(["external_stop_unconfirmed"])
  })

  it("settles a stop that came too late from the finished task", async () => {
    const runId = await park("r03-completed")
    readSessionTaskMock.mockResolvedValue({
      taskId: "task-1",
      state: "completed",
      text: "SAVED",
    } as never)
    await cancelParkedExternalJob(runId, pause)
    expect(await getExecutionRun(runId)).toMatchObject({ status: "completed" })
  })

  it("lets go of a task whose agent was removed here, and says so", async () => {
    const runId = await park("r03-removed")
    externalGetAgentMock.mockReturnValueOnce(undefined)
    await cancelParkedExternalJob(runId, pause)
    expect(externalCancelMock).not.toHaveBeenCalled()
    expect(await getExecutionRun(runId)).toMatchObject({ status: "cancelled" })
    expect(await reasons(runId)).toEqual(["external_stop_unconfirmed"])
  })

  it.each([
    [{ success: true, finalResponse: "done first" }, "completed", []],
    [{ success: false, stopReason: "cancelled" }, "cancelled", []],
    [
      {
        success: false,
        stopReason: "cancelled",
        error: "A2A task task-1 may still be running",
        errorCode: "turn_stop_unconfirmed",
      },
      "cancelled",
      ["external_stop_unconfirmed"],
    ],
  ])("settles a stopped turn from its answer: %j", async (result, status, notes) => {
    const controller = new AbortController()
    externalExecuteMock.mockImplementation(async () => {
      controller.abort()
      return result
    })
    const launched = started(
      await launchChildRun({
        target: { kind: "external", agentId: "a2a", prompt: "go" },
        title: "remote",
        signal: controller.signal,
      })
    )
    await expect(launched.outcome).resolves.toMatchObject({ status })
    expect(await getExecutionRun(launched.executionRunId)).toMatchObject({ status })
    expect(await reasons(launched.executionRunId)).toEqual(notes)
  })
})

describe("parked external job settlement", () => {
  it("settles the waiting background run through the background-runs port", async () => {
    const settleWaiting = jest.fn((_runId: string, _settlement: unknown) => true)
    ports.set("background-runs", { settleWaiting })
    await cancelParkedExternalJob(childJobExecutionRunId("parked_child"), {
      reason: "input-required",
    })
    expect(settleWaiting).toHaveBeenCalledWith("parked_child", {
      status: "error",
      error: "Cancelled.",
      interrupted: true,
    })
  })

  it("settles without a background-runs provider", async () => {
    await expect(
      cancelParkedExternalJob(childJobExecutionRunId("parked_orphan"), {
        reason: "input-required",
      })
    ).resolves.toEqual({ finalize: expect.any(Function) })
  })
})
