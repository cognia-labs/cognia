import {
  __resetSpawnPlacementsForTests,
  spawnOriginFor,
} from "@/lib/sandbox/spawn-placement-registry"
import type { AskUserAnswer, AskUserRequest } from "@/lib/ai/agent/execution/ask-user-tool"
import type {
  ExternalAgentEvent,
  ExternalAgentPermissionRequestEvent,
  ExternalAgentSession,
} from "@cognia/plugin-contract/types/agent/external-agent"
import type { ExternalAgentSessionEntry } from "@cognia/agent-contracts/session-operations"
import type { ExternalAgentConfigRecord } from "@/types/agent/external-agent-config-store"
import type {
  HostTurnSetupInput,
  HostTurnSetupResult,
} from "@/lib/project-environment/host-turn-setup"

import {
  executeRemoteSessionOperation,
  DECISION_TIMEOUT_MS,
  FRAME_PUBLISH_RETRY_DELAYS_MS,
  REMOTE_RUN_HEARTBEAT_MS,
  TERMINAL_RETRANSMIT_DELAYS_MS,
  parseRemoteDecisionAnswers,
  parseRemoteRunAttachments,
  parseRemoteRunOrigin,
  remoteRunAttachmentScope,
  REMOTE_RUN_MAX_ATTACHMENTS,
  EXTERNAL_RUN_EVENT_TOPIC,
  MAX_QUEUED_FRAMES,
  MODEL_REPORT_TIMEOUT_MS,
  TERMINAL_RESPONSE_CHARS,
  activeRemoteExternalRuns,
  cancelRemoteExternalRun,
  cancelRemoteExternalRunsOfConfig,
  countActiveRemoteExternalRuns,
  defaultForgetPersistedSessionOwner,
  defaultLoadPersistedRunOutcome,
  defaultLoadSessionOwner,
  defaultPersistRunOutcome,
  defaultPersistSessionOwner,
  defaultPlaceRemoteRun,
  defaultPrepareRemoteExecution,
  inspectRemoteExternalRuns,
  isRemoteExternalRunActive,
  remoteDecisionId,
  resolveRemoteDecision,
  startRemoteExternalRun as startRemoteExternalRunImpl,
  __resetRemoteRunStateForTests,
  __setRemoteRunDepsForTests,
  type ExternalRunManager,
  type RemoteRunFrame,
  type RemoteRunDeps,
} from "./remote-run-service"
import { RunEnvironmentRefusedError } from "@/lib/sandbox/run-environment"
import {
  extractPermissionAnswersFromElicitation,
  registerExternalUserInputPermission,
} from "../../session/chat-decision-bridge"
import { resolveExternalAgentModels } from "../../session/session-models"
import { agentFailure, type RunTranscript, type RunTranscriptEnd } from "./run-transcript"

// Accepted means queued. Let the admitted Host-run preparation and placement
// settle their microtasks before tests drive the mock agent's event channel.
async function startRemoteExternalRun(...args: Parameters<typeof startRemoteExternalRunImpl>) {
  const result = await startRemoteExternalRunImpl(...args)
  for (let tick = 0; tick < 20; tick++) await Promise.resolve()
  return result
}

const mockResolveAttachmentRef = jest.fn()
const mockConsumeAttachmentRefs = jest.fn(async (_refs: readonly string[]) => {})
jest.mock("@/lib/db/session-attachment-uploads", () => ({
  resolveAttachmentRef: (...args: unknown[]) => mockResolveAttachmentRef(...args),
  consumeAttachmentRefs: (refs: readonly string[]) => mockConsumeAttachmentRefs(refs),
}))

function record(over: Partial<ExternalAgentConfigRecord> = {}): ExternalAgentConfigRecord {
  return {
    configId: "eac_1",
    revision: "eacr_1",
    lifecycleGeneration: 1,
    seq: 1,
    enabled: true,
    lifecycleStatus: "ready",
    createdAt: 1,
    updatedAt: 1,
    config: { id: "ignored", name: "Pi", protocol: "pi-rpc", transport: "stdio", enabled: true },
    ...over,
  } as ExternalAgentConfigRecord
}

const STAMP = { configId: "eac_1", revision: "eacr_1", lifecycleGeneration: 1 }

interface Harness {
  frames: RemoteRunFrame[]
  released: string[]
  manager: ExternalRunManager & {
    agents: Set<string>
    added: Array<{ id: string; name: string }>
    removed: string[]
    permissions: Array<{ agentId: string; sessionId: string; response: unknown }>
    elicitations: Array<{ agentId: string; response: unknown }>
    /** The options each `execute` was called with, in order. */
    executed: Array<Record<string, unknown>>
    /** The 4th positional `onExecutorStopped` callbacks passed to `execute`. */
    stopCallbacks: Array<(() => void) | undefined>
  }
  /** Drives the turn the manager is "running". */
  emit: (event: ExternalAgentEvent) => void
  /** Ends the turn, optionally with the result the manager returns. */
  finish: (result?: unknown) => void
  fail: (message: string) => void
}

let restore: (() => void) | undefined
let h: Harness

function evt(over: Partial<ExternalAgentEvent> & { type: string }): ExternalAgentEvent {
  return {
    timestamp: new Date(0),
    ...(over.type === "message_delta" ? { delta: { type: "text", text: "" } } : {}),
    ...over,
  } as ExternalAgentEvent
}

function setup(
  over: {
    admitRefusal?: unknown
    mountThrows?: boolean
    startHostToolHost?: RemoteRunDeps["startHostToolHost"]
  } = {}
) {
  const frames: RemoteRunFrame[] = []
  const released: string[] = []
  let onEvent: ((event: ExternalAgentEvent) => void) | undefined
  let resolveTurn: ((result?: unknown) => void) | undefined
  let rejectTurn: ((error: Error) => void) | undefined

  const manager = {
    agents: new Set<string>(),
    added: [] as Array<{ id: string; name: string }>,
    removed: [] as string[],
    permissions: [] as Array<{ agentId: string; sessionId: string; response: unknown }>,
    elicitations: [] as Array<{ agentId: string; response: unknown }>,
    getAgent(id: string) {
      return manager.agents.has(id) ? {} : undefined
    },
    async addAgent(config: { id: string; name: string }) {
      if (over.mountThrows) throw new Error("no adapter registered for pi-rpc")
      manager.agents.add(config.id)
      manager.added.push({ id: config.id, name: config.name })
      return {}
    },
    async removeAgent(id: string) {
      manager.agents.delete(id)
      manager.removed.push(id)
    },
    executed: [] as Array<Record<string, unknown>>,
    stopCallbacks: [] as Array<(() => void) | undefined>,
    async execute(
      _agentId: string,
      _prompt: string,
      options?: { onEvent?: (e: ExternalAgentEvent) => void },
      onExecutorStopped?: () => void
    ) {
      onEvent = options?.onEvent
      manager.executed.push({ ...(options as Record<string, unknown>) })
      manager.stopCallbacks.push(onExecutorStopped)
      return new Promise<unknown>((res, rej) => {
        resolveTurn = res
        rejectTurn = rej
      })
    },
    async respondToPermission(agentId: string, sessionId: string, response: unknown) {
      manager.permissions.push({ agentId, sessionId, response })
    },
    async respondToElicitation(agentId: string, response: unknown) {
      manager.elicitations.push({ agentId, response })
    },
  } as unknown as Harness["manager"]

  restore?.()
  __resetRemoteRunStateForTests()
  restore = __setRemoteRunDepsForTests({
    startHostToolHost: over.startHostToolHost,
    beginPersonalRun: async () => ({
      executionRunId: "personal-run",
      context: {},
      finish: async () => undefined,
    }),
    admit: async (runId, stamp) =>
      over.admitRefusal
        ? ({ ok: false, refusal: over.admitRefusal } as never)
        : ({
            ok: true,
            run: { runId, record: record({ revision: stamp.revision }), config: record().config },
          } as never),
    release: async (runId) => {
      released.push(runId)
    },
    publish: async (topic, payload) => {
      if (topic === EXTERNAL_RUN_EVENT_TOPIC) frames.push(payload as RemoteRunFrame)
    },
    getManager: async () => manager,
    now: () => 1_700_000_000_000,
    sleep: async () => undefined,
    placeRun: async () => ({}),
    openWorkspace: async () => null,
    prepareExecution: async () => ({ captureAvailable: true }),
    notifyNeedsInput: async () => undefined,
    persistSessionOwner: async () => undefined,
    loadSessionOwner: async () => null,
    persistRunOutcome: async () => undefined,
    loadPersistedRunOutcome: async () => null,
    forgetPersistedSessionOwner: async () => undefined,
  })

  h = {
    frames,
    released,
    manager,
    emit: (event) => onEvent?.(event),
    finish: (result) => resolveTurn?.(result),
    fail: (message) => rejectTurn?.(new Error(message)),
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

beforeEach(() => {
  jest.useRealTimers()
  setup()
})

afterEach(() => {
  restore?.()
  restore = undefined
  __resetRemoteRunStateForTests()
})

describe("starting a run", () => {
  it("ignores a stale resume hint during reset and fails closed if the old session cannot close", async () => {
    h.manager.resolveConversationSessionId = jest.fn((_agentId, _chatId, filter) =>
      filter?.kind === "native" ? "mapped-old" : null
    )
    h.manager.closeSession = jest.fn(async () => {
      throw new Error("close failed")
    })
    await startRemoteExternalRun({
      runId: "reset-close-failed",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "after clear",
      externalSessionId: "unowned-stale-hint",
      resetExternalSession: true,
    })
    await flush()
    expect(h.manager.closeSession).toHaveBeenCalledWith("eac_1", "mapped-old")
    expect(h.manager.executed).toEqual([])
    expect(h.frames.at(-1)).toMatchObject({ terminal: "failed", error: "close failed" })
    expect(h.released).toContain("reset-close-failed")
  })

  it.each([undefined, false, true])(
    "resets only the mapped session when flagged (%s)",
    async (reset) => {
      const mapped = new Map([
        ["chat-1", "native-old"],
        ["other-chat", "other-native"],
      ])
      const closeSession = jest.fn(async (_agentId: string, sessionId: string) => {
        for (const [chat, native] of mapped) if (native === sessionId) mapped.delete(chat)
      })
      h.manager.resolveConversationSessionId = jest.fn(
        (_agentId, chatId) => mapped.get(chatId) ?? null
      )
      h.manager.closeSession = closeSession
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "after clear",
        ...(reset === undefined ? {} : { resetExternalSession: reset }),
      })
      if (reset) {
        expect(closeSession).toHaveBeenCalledWith("eac_1", "native-old")
        expect(h.manager.executed[0]).toHaveProperty("resetExternalSession", true)
        expect(mapped.has("chat-1")).toBe(false)
      } else {
        expect(closeSession).not.toHaveBeenCalled()
        expect(h.manager.executed[0]).not.toHaveProperty("resetExternalSession")
        expect(mapped.get("chat-1")).toBe("native-old")
      }
      expect(mapped.get("other-chat")).toBe("other-native")
      h.finish({ success: true, sessionId: "native-new" })
      await flush()
    }
  )

  it("admits, mounts and accepts", async () => {
    const result = await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    expect(result).toEqual({ started: true, runId: "run-1", agentId: "eac_1" })
    expect(h.manager.added).toEqual([{ id: "eac_1", name: "Pi" }])
  })

  // The host lane had no model axis at all, so a conversation bound to a host
  // configuration ran on the agent's own default however loudly the composer
  // chip promised otherwise.
  it("runs the turn on the model the client picked", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      model: "z-ai/glm-5.3-flash",
      reasoningEffort: "high",
      systemPrompt: "Selected skill: verify results",
      allowedTools: ["read"],
    })
    expect(h.manager.executed[0]).toMatchObject({
      model: "z-ai/glm-5.3-flash",
      reasoningEffort: "high",
      systemPrompt: "Selected skill: verify results",
      allowedTools: ["read"],
      context: { custom: { chatSessionId: "chat-1", deliveryOriginRunRef: "run-1" } },
    })
  })

  // Absent means "inherit whatever the configuration selects". Passing an
  // empty value through would switch the agent's session onto nothing, and the
  // manager's own gate reads a missing key, not a falsy one.
  it("leaves the agent's own selection alone when no model was picked", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    expect(h.manager.executed[0]).not.toHaveProperty("model")
    expect(h.manager.executed[0]).not.toHaveProperty("reasoningEffort")
  })

  // Host-lane Cognia models (ADR-0090, 2026-10-02). Three distinct states
  // reach the manager: absent inherits the Host configuration, `null` is the
  // explicit native choice, a binding runs a gateway task.
  describe("the Cognia model binding", () => {
    const binding = { providerId: "kimi-sub", modelId: "kimi-k2", accountId: "acct-1" }

    it("passes a binding through to the manager", async () => {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
        cogniaModel: binding,
      })
      expect(h.manager.executed[0]).toMatchObject({ cogniaModel: binding })
    })

    it("passes an explicit null, and omits an absent binding", async () => {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
        cogniaModel: null,
      })
      expect(h.manager.executed[0]).toHaveProperty("cogniaModel", null)
      h.finish()
      await flush()
      await startRemoteExternalRun({
        runId: "run-2",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
      })
      expect(h.manager.executed[1]).not.toHaveProperty("cogniaModel")
    })

    // The device that asked rides into the task context, where the gateway
    // task binds itself to it.
    it("carries the calling device in the task context", async () => {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
        cogniaModel: binding,
        callerDeviceId: "device-phone",
      })
      expect(h.manager.executed[0]).toMatchObject({
        context: {
          custom: {
            chatSessionId: "chat-1",
            deliveryOriginRunRef: "run-1",
            callerDeviceId: "device-phone",
          },
        },
      })
    })

    it("leaves the context without a device when the Host itself started the run", async () => {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
      })
      expect(
        (h.manager.executed[0].context as { custom: Record<string, unknown> }).custom
      ).not.toHaveProperty("callerDeviceId")
    })
  })

  it("refuses without mounting when admission refuses", async () => {
    setup({ admitRefusal: { kind: "config", reason: "stale-revision" } })
    const result = await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    expect(result.started).toBe(false)
    expect(h.manager.added).toEqual([])
  })

  // A lease taken by admission has no settle path when the mount fails, so it
  // has to be dropped right here or the revision is pinned forever.
  it("releases the lease when mounting fails", async () => {
    setup({ mountThrows: true })
    const result = await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    expect(result.started).toBe(false)
    if (result.started) return
    expect(result.refusal).toMatchObject({ kind: "readiness", status: "blocked" })
    expect(h.released).toEqual(["run-1"])
  })

  it("reuses a mounted agent for a second run on the same revision", async () => {
    await startRemoteExternalRun({ runId: "a", chatSessionId: "c", stamp: STAMP, prompt: "1" })
    await startRemoteExternalRun({ runId: "b", chatSessionId: "c", stamp: STAMP, prompt: "2" })
    expect(h.manager.added).toHaveLength(1)
    expect(h.manager.removed).toEqual([])
  })

  // Leaving the old agent mounted would run the previous command line under
  // the new revision's name — exactly what the revision check exists to stop.
  it("remounts when the revision moved", async () => {
    await startRemoteExternalRun({ runId: "a", chatSessionId: "c", stamp: STAMP, prompt: "1" })
    await startRemoteExternalRun({
      runId: "b",
      chatSessionId: "c",
      stamp: { ...STAMP, revision: "eacr_2" },
      prompt: "2",
    })
    expect(h.manager.removed).toEqual(["eac_1"])
    expect(h.manager.added).toHaveLength(2)
  })
})

describe("placement on an always-on host (ADR-0224 A8)", () => {
  const globals = globalThis as Record<string, unknown>
  beforeEach(() => {
    globals.__COGNIA_HEADLESS__ = true
  })
  afterEach(() => {
    delete globals.__COGNIA_HEADLESS__
  })

  it("places the run first and hands the agent the session's working directory", async () => {
    const placeRun = jest.fn(async () => ({ workingDirectory: "/workspaces/repo" }))
    const undo = __setRemoteRunDepsForTests({ placeRun })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
      })
      await flush()
      expect(placeRun).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "eac_1", chatSessionId: "chat-1" })
      )
      expect(h.manager.executed[0]).toMatchObject({ workingDirectory: "/workspaces/repo" })
    } finally {
      undo()
    }
  })

  it("fails the turn without starting the agent when its environment is refused", async () => {
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => {
        throw new Error("Approve this project's environment first.")
      },
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
      })
      await flush()
      await flush()
      expect(h.manager.executed).toEqual([])
      const terminal = h.frames.filter((f) => f.terminal)
      expect(terminal).toHaveLength(1)
      expect(terminal[0]).toMatchObject({
        terminal: "failed",
        error: "Approve this project's environment first.",
      })
      expect(h.released).toContain("run-1")
    } finally {
      undo()
    }
  })

  it("ends a run that was refused its place with the code of the refusal", async () => {
    const undo = __setRemoteRunDepsForTests({
      prepareExecution: async () => {
        throw new RunEnvironmentRefusedError("size_class_unknown", "No such size.", { size: "xl" })
      },
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
      })
      await flush()
      await flush()
      expect(h.manager.executed).toEqual([])
      expect(h.frames.filter((f) => f.terminal)).toEqual([
        expect.objectContaining({
          terminal: "failed",
          error: "No such size.",
          refusedPlace: { code: "size_class_unknown", detail: { size: "xl" } },
        }),
      ])
    } finally {
      undo()
    }
  })

  it("resolves a desktop Host's working directory as well", async () => {
    delete globals.__COGNIA_HEADLESS__
    const placeRun = jest.fn(async () => ({ workingDirectory: "/never" }))
    const undo = __setRemoteRunDepsForTests({ placeRun })
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await flush()
    undo()
    expect(placeRun).toHaveBeenCalledWith(expect.objectContaining({ chatSessionId: "chat-1" }))
    expect(h.manager.executed[0]).toHaveProperty("workingDirectory", "/never")
  })
})

describe("Host-owned workspace capture", () => {
  function capture() {
    const settle = jest.fn(async () => [])
    return {
      workingDirectory: "/managed/alias",
      bundleTurnId: "bundle-turn-1",
      runs: [
        {
          runId: "task-run-1",
          taskId: "task-1",
          workspaceRoot: "/repo",
          executionRoot: "/managed/alias",
          origin: { kind: "local" as const },
        },
      ],
      settle,
    }
  }

  it("executes in the Host-owned alias and captures before publishing completion", async () => {
    const workspace = capture()
    const openWorkspace = jest.fn(async () => workspace)
    const prepareExecution = jest.fn(async () => ({ captureAvailable: true }))
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace,
      prepareExecution,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      expect(openWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run-1",
          chatSessionId: "chat-1",
          workingDirectory: "/repo",
        })
      )
      expect(h.manager.executed[0]).toHaveProperty("workingDirectory", "/managed/alias")
      expect(prepareExecution).toHaveBeenCalledWith(
        expect.objectContaining({ workingDirectory: "/managed/alias", projectPath: "/repo" })
      )
      h.finish({ success: true })
      await flush()
      expect(workspace.settle).toHaveBeenCalledTimes(1)
      expect(workspace.settle).toHaveBeenCalledWith("ready", expect.any(Promise))
      expect(h.frames.find((frame) => frame.terminal)).toMatchObject({
        terminal: "completed",
        workspace: { bundleTurnId: "bundle-turn-1", runs: workspace.runs },
      })
    } finally {
      undo()
    }
  })

  it("aborts an already-opened local lease instead of settling ready when placement is remote (A05)", async () => {
    const captured = capture()
    const abort = jest.fn(async () => [])
    const workspace = { ...captured, abort }
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: async () => workspace,
      prepareExecution: async () => ({ captureAvailable: false }),
    })
    try {
      await startRemoteExternalRun({
        runId: "run-remote-place",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      expect(abort).toHaveBeenCalledTimes(1)
      h.finish({ success: true })
      await flush()
      expect(workspace.settle).not.toHaveBeenCalled()
      expect(h.frames.find((frame) => frame.terminal)).toMatchObject({
        terminal: "completed",
        workspaceUnavailable: "remote-filesystem",
      })
    } finally {
      undo()
    }
  })

  it("keeps explicit Local execution in place without inventing a managed bundle", async () => {
    const captured = capture()
    const workspace = { workingDirectory: "/repo", runs: captured.runs, settle: captured.settle }
    const openWorkspace = jest.fn(async () => workspace)
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo", observeInPlace: true }),
      openWorkspace,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      expect(openWorkspace).toHaveBeenCalledWith(
        expect.objectContaining({ workingDirectory: "/repo", observeInPlace: true })
      )
      expect(h.manager.executed[0]).toHaveProperty("workingDirectory", "/repo")
      h.finish({ success: true })
      await flush()
      const terminal = h.frames.find((frame) => frame.terminal)
      expect(terminal?.workspace?.runs).toEqual(workspace.runs)
      expect(terminal?.workspace).not.toHaveProperty("bundleTurnId")
    } finally {
      undo()
    }
  })

  it("does not claim a Host-local diff for a remote-only filesystem", async () => {
    const openWorkspace = jest.fn(async () => capture())
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({
        workingDirectory: "/remote/repo",
        captureUnavailable: "remote-filesystem" as const,
      }),
      openWorkspace,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      expect(openWorkspace).not.toHaveBeenCalled()
      expect(h.manager.executed[0]).toHaveProperty("workingDirectory", "/remote/repo")
      h.finish({ success: true })
      await flush()
      const terminal = h.frames.find((frame) => frame.terminal)
      expect(terminal).toMatchObject({
        terminal: "completed",
        workspaceUnavailable: "remote-filesystem",
      })
      expect(terminal).not.toHaveProperty("workspace")
    } finally {
      undo()
    }
  })

  it("marks a remote placement receipt unavailable instead of exposing its Host-local snapshot", async () => {
    const workspace = capture()
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: async () => workspace,
      prepareExecution: async () => ({ captureAvailable: false }),
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      h.finish({ success: true })
      await flush()
      const terminal = h.frames.find((frame) => frame.terminal)
      expect(terminal).toMatchObject({
        terminal: "completed",
        workspaceUnavailable: "remote-filesystem",
      })
      expect(terminal).not.toHaveProperty("workspace")
    } finally {
      undo()
    }
  })

  it("settles an unsuccessful execution as failed exactly once", async () => {
    const workspace = capture()
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: async () => workspace,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      h.finish({ success: false, error: "agent failed" })
      await flush()
      expect(workspace.settle).toHaveBeenCalledTimes(1)
      expect(workspace.settle).toHaveBeenCalledWith("failed", expect.any(Promise))
      expect(h.frames.filter((frame) => frame.terminal)).toHaveLength(1)
    } finally {
      undo()
    }
  })

  it("waits for the running executor before capturing cancellation", async () => {
    const workspace = capture()
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: async () => workspace,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      await expect(cancelRemoteExternalRun("run-1")).resolves.toBe("requested")
      await flush()
      expect(workspace.settle).not.toHaveBeenCalled()
      expect(h.frames.some((frame) => frame.terminal)).toBe(false)
      h.finish({ success: false })
      await flush()
      expect(workspace.settle).toHaveBeenCalledTimes(1)
      expect(workspace.settle).toHaveBeenCalledWith("cancelled", expect.any(Promise))
      // R2-P0 #1: onExecutorStopped is passed as the 4th positional argument to
      // manager.execute (never inside options) and resolves executorStop.
      expect(h.manager.executed[0]).not.toHaveProperty("onExecutorStopped")
      const stopCb = h.manager.stopCallbacks[0]
      expect(typeof stopCb).toBe("function")
      stopCb?.()
      const settleCalls = workspace.settle.mock.calls as unknown[][]
      const stopPromise = settleCalls[0][1] as Promise<void>
      await expect(stopPromise).resolves.toBeUndefined()
      expect(h.frames.find((frame) => frame.terminal)?.terminal).toBe("cancelled")
    } finally {
      undo()
    }
  })

  it("does not execute after cancellation while workspace acquisition is pending", async () => {
    const workspace = capture()
    let acquired!: (value: typeof workspace) => void
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: () =>
        new Promise((resolve) => {
          acquired = resolve
        }),
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      await cancelRemoteExternalRun("run-1")
      acquired(workspace)
      await flush()
      expect(h.manager.executed).toEqual([])
      expect(workspace.settle).toHaveBeenCalledWith("cancelled")
    } finally {
      undo()
    }
  })

  // The Host sees a result, not a process: a tool the agent left running would
  // still be writing while the workspace is unlocked for a rollback.
  it.each([
    ["completed", { success: true }],
    ["failed", { success: false, error: "agent failed" }],
  ])(
    "leaves the executor's stop unproven after a %s result until the manager confirms it",
    async (_name, result) => {
      const workspace = capture()
      const undo = __setRemoteRunDepsForTests({
        placeRun: async () => ({ workingDirectory: "/repo" }),
        openWorkspace: async () => workspace,
      })
      try {
        await startRemoteExternalRun({
          runId: "run-1",
          chatSessionId: "chat-1",
          stamp: STAMP,
          prompt: "edit",
        })
        await flush()
        h.finish(result)
        await flush()
        const [, stopped] = (workspace.settle.mock.calls as unknown[][])[0] as [
          string,
          Promise<void>,
        ]
        const proof = () =>
          Promise.race([stopped.then(() => "confirmed"), flush().then(() => "unproven")])
        await expect(proof()).resolves.toBe("unproven")
        h.manager.stopCallbacks[0]?.()
        await expect(proof()).resolves.toBe("confirmed")
      } finally {
        undo()
      }
    }
  )

  it("claims no executor for a turn that was never dispatched", async () => {
    const workspace = capture()
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: async () => workspace,
      prepareExecution: async () => {
        throw new Error("the environment is not ready")
      },
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      expect(h.manager.executed).toEqual([])
      expect(workspace.settle).toHaveBeenCalledWith("failed")
    } finally {
      undo()
    }
  })

  it("reports a capture failure instead of a successful turn with missing history", async () => {
    const workspace = capture()
    workspace.settle.mockRejectedValue(new Error("disk unavailable") as never)
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: async () => workspace,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "edit",
      })
      await flush()
      h.finish({ success: true })
      await flush()
      expect(h.frames.find((frame) => frame.terminal)).toMatchObject({
        terminal: "failed",
        workspaceUnavailable: "capture-failed",
      })
      expect(h.released).toEqual(["run-1"])
    } finally {
      undo()
    }
  })
})

describe("the run's images", () => {
  const png = (data: string) =>
    ({ type: "image", source: { type: "base64", data, mediaType: "image/png" } }) as const
  const staged = [
    { ref: "cognia-upload:u1", name: "image-1.png", mediaType: "image/png" },
    { ref: "cognia-upload:u2", name: "image-2.png", mediaType: "image/png" },
  ]
  let restoreImages: (() => void) | undefined
  let loaded: Array<{ runId: string; refs: string[]; deviceId: string | undefined }>
  let consumed: string[][]

  function images(
    load: (() => ReturnType<typeof png>[] | null) | null,
    verdict?: Awaited<ReturnType<NonNullable<ExternalRunManager["resolvePromptAttachments"]>>>
  ) {
    loaded = []
    consumed = []
    restoreImages = __setRemoteRunDepsForTests({
      loadAttachments: async (runId, attachments, deviceId) => {
        loaded.push({ runId, refs: attachments.map((a) => a.ref), deviceId })
        return load ? load() : null
      },
      consumeAttachments: async (refs) => {
        consumed.push([...refs])
      },
    })
    if (verdict) {
      ;(h.manager as ExternalRunManager).resolvePromptAttachments = jest.fn(
        async () => verdict
      ) as never
    }
  }

  afterEach(() => {
    restoreImages?.()
    restoreImages = undefined
  })

  const start = () =>
    startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "what is this?",
      model: "flash",
      callerDeviceId: "phone-1",
      attachments: staged,
    })

  it("hands the agent the images it can see, then spends their refs", async () => {
    images(() => [png("a"), png("b")], { delivered: [png("a"), png("b")], withheld: null })
    await start()
    await flush()
    expect(loaded).toEqual([
      { runId: "run-1", refs: ["cognia-upload:u1", "cognia-upload:u2"], deviceId: "phone-1" },
    ])
    expect(h.manager.resolvePromptAttachments).toHaveBeenCalledWith("eac_1", [png("a"), png("b")], {
      model: "flash",
    })
    expect(h.manager.executed[0]).toMatchObject({ attachments: [png("a"), png("b")] })
    expect(h.frames.some((frame) => frame.attachmentsWithheld)).toBe(false)
    h.finish()
    await flush()
    expect(consumed).toEqual([["cognia-upload:u1", "cognia-upload:u2"]])
  })

  it("reports what the agent's verdict held back, and runs the turn on its text", async () => {
    images(() => [png("a"), png("b")], {
      delivered: [],
      withheld: { reason: "model", count: 2, model: "DeepSeek V4 Pro" },
    })
    await start()
    await flush()
    const report = h.frames.find((frame) => frame.attachmentsWithheld)
    expect(report?.attachmentsWithheld).toEqual({
      reason: "model",
      count: 2,
      model: "DeepSeek V4 Pro",
    })
    expect(report?.seq).toBe(1)
    expect(h.manager.executed[0]).not.toHaveProperty("attachments")
  })

  it("reports an upload that no longer resolves, and still spends the refs on failure", async () => {
    images(null)
    await start()
    await flush()
    expect(h.frames.find((frame) => frame.attachmentsWithheld)?.attachmentsWithheld).toEqual({
      reason: "upload",
      count: 2,
    })
    expect(h.manager.executed[0]).not.toHaveProperty("attachments")
    h.fail("agent crashed")
    await flush()
    expect(consumed).toEqual([["cognia-upload:u1", "cognia-upload:u2"]])
  })

  it("loads nothing for a turn without images", async () => {
    images(() => [])
    await startRemoteExternalRun({
      runId: "run-2",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await flush()
    h.finish()
    await flush()
    expect(loaded).toEqual([])
    expect(consumed).toEqual([])
  })

  it("resolves refs against this run's scopes and the caller, using the sniffed type", async () => {
    mockResolveAttachmentRef.mockReset()
    mockConsumeAttachmentRefs.mockClear()
    mockResolveAttachmentRef.mockImplementation(async (ref: string) =>
      ref === "cognia-upload:u1"
        ? { mediaType: "image/png", bytes: new Uint8Array([1, 2, 3]) }
        : { mediaType: "image/jpeg", bytes: new Uint8Array([4, 5, 6]) }
    )
    ;(h.manager as ExternalRunManager).resolvePromptAttachments = jest.fn(
      async (_id: string, images: unknown[]) => ({ delivered: images, withheld: null })
    ) as never
    await start()
    await flush()
    expect(mockResolveAttachmentRef.mock.calls).toEqual([
      ["cognia-upload:u1", { sessionId: "external-run:run-1:0", deviceId: "phone-1" }],
      ["cognia-upload:u2", { sessionId: "external-run:run-1:1", deviceId: "phone-1" }],
    ])
    expect(h.manager.executed[0]).toMatchObject({
      attachments: [
        { type: "image", source: { type: "base64", data: "AQID", mediaType: "image/png" } },
        { type: "image", source: { type: "base64", data: "BAUG", mediaType: "image/jpeg" } },
      ],
    })
    h.finish()
    await flush()
    expect(mockConsumeAttachmentRefs).toHaveBeenCalledWith(["cognia-upload:u1", "cognia-upload:u2"])
  })

  it("treats a ref that resolves to something other than a portable image as not staged", async () => {
    mockResolveAttachmentRef.mockReset()
    mockResolveAttachmentRef.mockResolvedValue({
      mediaType: "application/pdf",
      bytes: new Uint8Array([1]),
    })
    await start()
    await flush()
    expect(h.frames.find((frame) => frame.attachmentsWithheld)?.attachmentsWithheld).toEqual({
      reason: "upload",
      count: 2,
    })
  })

  it("scopes each staged image to its run and position", () => {
    expect(remoteRunAttachmentScope("rer_1", 0)).toBe("external-run:rer_1:0")
    expect(remoteRunAttachmentScope("rer_1", 11)).toBe("external-run:rer_1:11")
  })

  it("parses refs off the wire and refuses anything else riding along", () => {
    expect(parseRemoteRunAttachments(undefined)).toBeUndefined()
    expect(parseRemoteRunAttachments(staged)).toEqual(staged)
    expect(() => parseRemoteRunAttachments("x")).toThrow(/must be an array/)
    expect(() =>
      parseRemoteRunAttachments(
        Array.from({ length: REMOTE_RUN_MAX_ATTACHMENTS + 1 }, () => staged[0])
      )
    ).toThrow(/at most 96/)
    expect(() => parseRemoteRunAttachments([{ ...staged[0], bytes: "AAAA" }])).toThrow(
      /attachments\[0\] must be \{ ref, name, mediaType \}/
    )
    expect(() => parseRemoteRunAttachments([{ ref: "", name: "a", mediaType: "x" }])).toThrow()
  })
})

describe("the Host's copy of the turn", () => {
  const turn = {
    messages: [{ id: "q", role: "user" as const, parts: [{ type: "text" as const, text: "go" }] }],
    questionId: "q",
    reply: { messageId: "a", metadata: {} },
  }
  const asked = {
    runId: "run-1",
    chatSessionId: "chat-1",
    stamp: STAMP,
    prompt: "go",
    callerDeviceId: "phone",
  }

  /** The service's side of `openRunTranscript`, and the order it uses it in. */
  function keep(over: Partial<RunTranscript> = {}) {
    const calls: string[] = []
    const transcript = {
      observe: jest.fn((event: ExternalAgentEvent) => void calls.push(`observe ${event.type}`)),
      follow: jest.fn(async () => void calls.push("follow")),
      settle: jest.fn(async (_end: RunTranscriptEnd) => void calls.push("settle")),
      ...(over as object),
    }
    const openTranscript = jest.fn(async () => {
      calls.push("open")
      return transcript as RunTranscript
    })
    const undo = __setRemoteRunDepsForTests({
      openTranscript: openTranscript as unknown as RemoteRunDeps["openTranscript"],
      publish: async (_topic, payload) => {
        const frame = payload as RemoteRunFrame
        h.frames.push(frame)
        if (frame.terminal) calls.push("terminal frame")
      },
    })
    const previous = restore
    restore = () => {
      undo()
      previous?.()
    }
    return { calls, transcript, openTranscript }
  }

  it("holds the question before the caller hears that the turn runs", async () => {
    const { calls, openTranscript } = keep()

    const receipt = await startRemoteExternalRunImpl({ ...asked, record: turn })

    expect(receipt.started).toBe(true)
    expect(calls).toEqual(["open"])
    expect(openTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ chatSessionId: "chat-1", agentId: "eac_1", record: turn })
    )
  })

  it("tells the agent what it has not seen, once the turn has its session", async () => {
    keep()
    const promptWithHistory = jest.fn(async (prompt: string) => `history\n${prompt}`)
    __setRemoteRunDepsForTests({
      promptWithHistory,
      loadSessionOwner: async (agentId, sessionId, chatSessionId) => ({
        agentId,
        sessionId,
        chatSessionId,
        deviceId: "phone",
        revision: STAMP.revision,
      }),
    })
    await startRemoteExternalRun({ ...asked, externalSessionId: "native-1", record: turn })
    await flush()

    const { completePrompt } = h.manager.executed[0] as {
      completePrompt: (prompt: string, session: { continued: boolean }) => Promise<string>
    }
    expect(promptWithHistory).not.toHaveBeenCalled()
    await expect(completePrompt("next", { continued: false })).resolves.toBe("history\nnext")
    expect(promptWithHistory).toHaveBeenCalledWith("next", {
      chatSessionId: "chat-1",
      agentId: "eac_1",
      record: turn,
      continued: false,
      externalSessionId: "native-1",
      executionRunId: "personal-run",
      signal: expect.any(AbortSignal),
    })
  })

  // Such a page put the history into the prompt itself.
  it("leaves the prompt of a turn without a record as it is", async () => {
    await startRemoteExternalRun(asked)
    await flush()

    expect(h.manager.executed[0]).not.toHaveProperty("completePrompt")
  })

  it("holds the reply before the caller hears that the turn ended", async () => {
    const { calls, transcript } = keep()
    await startRemoteExternalRun({ ...asked, record: turn })

    h.emit(evt({ type: "message_delta", sessionId: "native-1" }))
    h.finish({
      success: true,
      sessionId: "native-1",
      finalResponse: "Done",
      tokenUsage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
    })
    await flush()

    expect(calls).toEqual(["open", "observe message_delta", "settle", "terminal frame"])
    expect(transcript.settle).toHaveBeenCalledWith({
      outcome: "completed",
      finalResponse: "Done",
      tokenUsage: { promptTokens: 1, completionTokens: 2, totalTokens: 3 },
      externalSessionId: "native-1",
      executionRunId: "personal-run",
    })
  })

  it("holds why a turn failed", async () => {
    const { transcript } = keep()
    await startRemoteExternalRun({ ...asked, record: turn })

    h.fail("the agent exited")
    await flush()

    expect(transcript.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: agentFailure("the agent exited") })
    )
  })

  it("holds that a turn was refused its place", async () => {
    const { transcript } = keep()
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => {
        throw new RunEnvironmentRefusedError("size_class_unknown", "No such size.")
      },
    })
    await startRemoteExternalRun({ ...asked, record: turn })
    await flush()
    undo()

    const [end] = transcript.settle.mock.calls[0]
    expect(end.outcome).toMatchObject({ code: "runPlaceRefused" })
  })

  it("holds that a turn was stopped", async () => {
    const { transcript } = keep()
    await startRemoteExternalRun({ ...asked, record: turn })

    await cancelRemoteExternalRun("run-1", "phone")
    h.fail("aborted")
    await flush()

    expect(transcript.settle).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "cancelled" })
    )
  })

  it("runs the turn and ends it when its copy cannot be written", async () => {
    keep({ settle: jest.fn(async () => Promise.reject(new Error("disk full"))) })
    await startRemoteExternalRun({ ...asked, record: turn })
    h.finish({ success: true, sessionId: "native-1", finalResponse: "Done" })
    await flush()
    expect(h.frames.at(-1)).toMatchObject({ terminal: "completed", finalResponse: "Done" })

    __setRemoteRunDepsForTests({
      openTranscript: async () => Promise.reject(new Error("disk full")),
    })
    const receipt = await startRemoteExternalRun({ ...asked, runId: "run-2", record: turn })
    expect(receipt.started).toBe(true)
    expect(h.manager.executed).toHaveLength(2)
  })

  // A page that reads the conversation from this Host found no trace of them.
  it("keeps the turns the agent starts by itself afterwards", async () => {
    keep()
    const listeners = new Set<(event: ExternalAgentEvent) => void>()
    h.manager.addEventListener = jest.fn((_id, listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    })
    const kept: Array<[string, string]> = []
    const undo = __setRemoteRunDepsForTests({
      openAgentTurnKeeper: async ({ chatSessionId }) => {
        return async (event) => {
          if (event.type === "error") throw new Error("disk full")
          kept.push([chatSessionId, event.type])
        }
      },
    })
    const emit = async (event: Partial<ExternalAgentEvent>) => {
      for (const listener of [...listeners]) listener(evt(event as never))
      await flush()
    }
    const mine = { sessionId: "native-1", delivery: "out_of_band" as const }

    // Without a record there is no copy to add them to.
    await startRemoteExternalRun(asked)
    h.emit(evt({ type: "message_delta", sessionId: "native-1" }))
    h.finish({ success: true, sessionId: "native-1", finalResponse: "Done" })
    await flush()
    await emit({ type: "session_start", ...mine })
    expect(kept).toEqual([])

    await startRemoteExternalRun({ ...asked, runId: "run-2", record: turn })
    h.emit(evt({ type: "message_delta", sessionId: "native-1" }))
    h.finish({ success: true, sessionId: "native-1", finalResponse: "Done" })
    await flush()
    await emit({ type: "session_start", ...mine })
    await emit({ type: "session_start", ...mine, sessionId: "child" })
    await emit({ type: "message_delta", sessionId: "native-1" })
    await emit({ type: "error", ...mine })
    await emit({ type: "done", ...mine })
    expect(kept).toEqual([
      ["chat-1", "session_start"],
      ["chat-1", "done"],
    ])
    undo()
  })

  it("keeps nothing for a caller that sends no record", async () => {
    const { openTranscript } = keep()

    await startRemoteExternalRun(asked)

    expect(openTranscript).not.toHaveBeenCalled()
  })

  // A page that lost the answer sends the turn again, with what it holds by then.
  it("takes the same turn with other messages for the same request", async () => {
    keep()
    const first = await startRemoteExternalRun({ ...asked, record: turn })

    await expect(
      startRemoteExternalRun({ ...asked, record: { ...turn, messages: [] } })
    ).resolves.toEqual(first)
    expect(h.manager.executed).toHaveLength(1)
  })
})

// ADR-0269 §4: a person's turn holds its agent as theirs for as long as the
// run lasts, so the sandbox its mount or a respawn starts queues ahead of
// automation. Anything else is derived.
describe("the turn's origin", () => {
  const settled = async () => {
    for (let tick = 0; tick < 10 && isRemoteExternalRunActive("run-1"); tick++) await flush()
  }
  const observeMount = () => {
    const seen: string[] = []
    const addAgent = h.manager.addAgent.bind(h.manager)
    Object.assign(h.manager, {
      addAgent: async (config: { id: string; name: string }) => {
        seen.push(spawnOriginFor(config.id))
        return addAgent(config as never)
      },
    })
    return seen
  }

  afterEach(() => __resetSpawnPlacementsForTests())

  it("parses origin off the wire and refuses any other word", () => {
    expect(parseRemoteRunOrigin(undefined)).toBeUndefined()
    expect(parseRemoteRunOrigin("person")).toBe("person")
    expect(parseRemoteRunOrigin("derived")).toBe("derived")
    expect(() => parseRemoteRunOrigin("operator")).toThrow(/origin must be "person" or "derived"/)
    expect(() => parseRemoteRunOrigin(null)).toThrow(/origin must be/)
  })

  it("holds a person's agent from the mount until the run settles", async () => {
    const seen = observeMount()
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      origin: "person",
    })
    expect(seen).toEqual(["person"])
    // Still running: a respawn the turn waits on is the person's too.
    expect(spawnOriginFor("eac_1")).toBe("person")
    h.finish({ success: true })
    await settled()
    expect(isRemoteExternalRunActive("run-1")).toBe(false)
    expect(spawnOriginFor("eac_1")).toBe("derived")
  })

  it.each([undefined, "derived"] as const)(
    "holds nothing for a turn whose origin is %s",
    async (origin) => {
      const seen = observeMount()
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
        ...(origin ? { origin } : {}),
      })
      expect(seen).toEqual(["derived"])
      h.finish({ success: true })
      await settled()
    }
  )

  it("lets go of a person's agent when the run never starts", async () => {
    setup({ mountThrows: true })
    const result = await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      origin: "person",
    })
    expect(result.started).toBe(false)
    expect(spawnOriginFor("eac_1")).toBe("derived")
  })

  it("lets go when the turn fails", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      origin: "person",
    })
    h.fail("agent crashed")
    await settled()
    expect(spawnOriginFor("eac_1")).toBe("derived")
  })
})

// Audit F1: the bus replays only what reached it. A frame the publish lost was
// a hole in the reply, and a lost terminal frame a turn that never ended.
describe("delivery", () => {
  const start = () =>
    startRemoteExternalRun({ runId: "run-1", chatSessionId: "chat-1", stamp: STAMP, prompt: "hi" })

  function failingPublish(shouldFail: (frame: RemoteRunFrame, attempt: number) => boolean) {
    const attempts = new Map<number, number>()
    __setRemoteRunDepsForTests({
      publish: async (topic, payload) => {
        const frame = payload as RemoteRunFrame
        const attempt = (attempts.get(frame.seq) ?? 0) + 1
        attempts.set(frame.seq, attempt)
        if (shouldFail(frame, attempt)) throw new Error("bridge down")
        if (topic === EXTERNAL_RUN_EVENT_TOPIC) h.frames.push(frame)
      },
    })
    return attempts
  }

  it("retries a frame whose publish failed and keeps later frames behind it", async () => {
    const attempts = failingPublish((frame, attempt) => frame.seq === 1 && attempt <= 2)
    await start()
    h.emit(evt({ type: "message_delta" }))
    h.emit(evt({ type: "message_delta" }))
    await flush()
    expect(attempts.get(1)).toBe(3)
    expect(h.frames.map((f) => f.seq)).toEqual([1, 2])
  })

  it("gives a frame up after its retries and still delivers the terminal frame", async () => {
    const attempts = failingPublish((frame) => frame.seq === 1)
    await start()
    h.emit(evt({ type: "message_delta" }))
    h.finish()
    await flush()
    await flush()
    expect(attempts.get(1)).toBe(FRAME_PUBLISH_RETRY_DELAYS_MS.length + 1)
    expect(h.frames.map((f) => [f.seq, f.terminal])).toEqual([[2, "completed"]])
    expect(h.released).toEqual(["run-1"])
  })

  it("publishes the terminal frame again after settling, with the same seq", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      await start()
      h.emit(evt({ type: "message_delta" }))
      h.finish()
      await jest.advanceTimersByTimeAsync(0)
      expect(h.frames.filter((f) => f.terminal)).toHaveLength(1)
      await jest.advanceTimersByTimeAsync(Math.max(...TERMINAL_RETRANSMIT_DELAYS_MS))
      const terminals = h.frames.filter((f) => f.terminal)
      expect(terminals).toHaveLength(1 + TERMINAL_RETRANSMIT_DELAYS_MS.length)
      expect(new Set(terminals.map((f) => f.seq))).toEqual(new Set([2]))
    } finally {
      jest.useRealTimers()
    }
  })

  it("recovers a terminal frame whose first publish failed through its retransmission", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      failingPublish((frame, attempt) => frame.terminal !== undefined && attempt <= 4)
      await start()
      h.finish()
      await jest.advanceTimersByTimeAsync(0)
      expect(h.frames.filter((f) => f.terminal)).toHaveLength(0)
      await jest.advanceTimersByTimeAsync(Math.min(...TERMINAL_RETRANSMIT_DELAYS_MS))
      // The first copy is the one the client receives; the next is a replay it discards.
      expect(h.frames.filter((f) => f.terminal)).toHaveLength(1)
      expect(h.frames.find((f) => f.terminal)).toMatchObject({ seq: 1, terminal: "completed" })
    } finally {
      jest.useRealTimers()
    }
  })

  it("heartbeats an active run with frame seq 0 and how far its frames went, then stops", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      await start()
      h.emit(evt({ type: "message_delta" }))
      h.emit(evt({ type: "message_delta" }))
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_HEARTBEAT_MS)
      const beats = h.frames.filter((f) => f.heartbeat)
      expect(beats).toHaveLength(1)
      // seq 0: every client, old or new, discards it as a replay of the turn.
      expect(beats[0]).toMatchObject({ runId: "run-1", seq: 0, heartbeat: { seq: 2 } })
      expect(beats[0].terminal).toBeUndefined()
      h.finish()
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_HEARTBEAT_MS * 3)
      expect(h.frames.filter((f) => f.heartbeat)).toHaveLength(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("carries the settled answer and the agent's session on the terminal frame", async () => {
    await start()
    h.finish({ success: true, finalResponse: "only here", sessionId: "native-1" })
    await flush()
    expect(h.frames).toMatchObject([
      {
        terminal: "completed",
        finalResponse: "only here",
        event: { type: "session_end", sessionId: "native-1" },
      },
    ])
  })

  it("points to the Host's record for an answer too long to repeat", async () => {
    await start()
    const answer = "x".repeat(TERMINAL_RESPONSE_CHARS + 1)
    h.finish({ success: true, finalResponse: answer })
    await flush()
    const terminal = h.frames.find((f) => f.terminal)
    expect(terminal).toMatchObject({ terminal: "completed", finalResponseOmitted: true })
    expect(terminal).not.toHaveProperty("finalResponse")
    expect(
      inspectRemoteExternalRuns({ chatSessionId: "chat-1", runId: "run-1" }).run?.finalResponse
    ).toBe(answer)
  })

  it("settles the usage from the turn's events when the executor failed without a figure", async () => {
    await start()
    const tokenUsage = { promptTokens: 5, completionTokens: 3, totalTokens: 8 }
    h.emit(evt({ type: "message_end", messageId: "m1", tokenUsage } as never))
    h.fail("connection lost")
    await flush()
    expect(h.frames.find((f) => f.terminal)).toMatchObject({ terminal: "failed", tokenUsage })
  })

  // Audit F9: a client that lost the `done` frame still books what the turn cost.
  it("carries the manager's settled usage on the terminal frame", async () => {
    await start()
    h.finish({ success: true, tokenUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } })
    await flush()
    expect(h.frames.find((f) => f.terminal)).toMatchObject({
      terminal: "completed",
      tokenUsage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 },
    })
    expect(h.frames.filter((f) => !f.terminal && f.tokenUsage)).toEqual([])
  })
})

describe("delivery while the bus is down", () => {
  const text = (value: string) =>
    evt({ type: "message_delta", messageId: "m1", delta: { type: "text", text: value } } as never)
  const permission = (requestId: string) =>
    ({
      type: "permission_request",
      sessionId: "s1",
      timestamp: new Date(0),
      request: { requestId, id: requestId, title: "Run it", options: [] },
    }) as unknown as ExternalAgentEvent
  let down: boolean
  let waited: number
  let wakeSleepers: Array<() => void>

  /** Waits are only counted; `wake` lets the publish loop go on to its next attempt. */
  async function start(holdSleeps = false) {
    down = true
    waited = 0
    wakeSleepers = []
    __setRemoteRunDepsForTests({
      sleep: async (ms) => {
        waited += ms
        if (holdSleeps) await new Promise<void>((resolve) => wakeSleepers.push(resolve))
      },
      publish: async (_topic, payload) => {
        if (down) throw new Error("bridge down")
        h.frames.push(payload as RemoteRunFrame)
      },
    })
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
  }

  it("spends the retry ladder once per outage, however many deltas are lost", async () => {
    await start()
    for (let index = 0; index < 18; index++) {
      h.emit(evt({ type: "tool_use_start", toolUseId: `t${index}`, toolName: "read" } as never))
      await flush()
    }
    h.finish({ success: true })
    await flush()
    expect(waited).toBe(FRAME_PUBLISH_RETRY_DELAYS_MS.reduce((sum, ms) => sum + ms, 0))
    expect(h.released).toEqual(["run-1"])
  })

  it("releases the run while its terminal frame is still waiting for the bus", async () => {
    await start(true)
    h.emit(text("one"))
    h.finish({ success: true })
    await flush()
    expect(h.frames).toEqual([])
    expect(h.released).toEqual(["run-1"])
    expect(activeRemoteExternalRuns()).toEqual([])
    down = false
    for (const wake of wakeSleepers.splice(0)) wake()
    await flush()
    expect(h.frames.map((frame) => [frame.seq, frame.terminal])).toEqual([
      [1, undefined],
      [2, "completed"],
    ])
  })

  it("folds the text that piles up into one frame, and keeps everything in order", async () => {
    await start(true)
    for (const piece of ["a", "b", "c", "d"]) h.emit(text(piece))
    await flush()
    h.emit(text("e"))
    h.emit(evt({ type: "thinking", thinking: "hm" } as never))
    h.emit(text("f"))
    down = false
    for (const wake of wakeSleepers.splice(0)) wake()
    await flush()
    // "a" was already on the wire when the bus refused it, so it stays as it was.
    expect(
      h.frames.map(({ seq, event }) => [
        seq,
        event.type === "message_delta" ? event.delta.text : event.type,
      ])
    ).toEqual([
      [1, "a"],
      [2, "b"],
      [3, "c"],
      [4, "de"],
      [5, "thinking"],
      [6, "f"],
    ])
  })

  it("asks a question again, under a new seq, when its frame never arrived", async () => {
    await start()
    h.emit(permission("p1"))
    h.emit(permission("p2"))
    await flush()
    expect(h.frames).toEqual([])
    await resolveRemoteDecision({
      decisionId: remoteDecisionId("run-1", "p2"),
      decision: "deny",
    })
    down = false
    h.emit(text("still here"))
    await flush()
    // p2 was answered on another surface meanwhile, so only p1 is still a question.
    expect(h.frames.map(({ seq, event }) => [seq, event.type])).toEqual([
      [3, "message_delta"],
      [4, "permission_request"],
    ])
    await expect(
      resolveRemoteDecision({ decisionId: remoteDecisionId("run-1", "p1"), decision: "allow" })
    ).resolves.toEqual({ resolved: true })
  })

  it("asks it again from the heartbeat when the agent says nothing else", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      await start()
      h.emit(permission("p1"))
      await jest.advanceTimersByTimeAsync(0)
      down = false
      await jest.advanceTimersByTimeAsync(REMOTE_RUN_HEARTBEAT_MS)
      expect(h.frames.filter((frame) => frame.event.type === "permission_request")).toHaveLength(1)
    } finally {
      jest.useRealTimers()
    }
  })

  it("keeps a bounded queue, dropping what a snapshot can restore and never a question", async () => {
    await start(true)
    h.emit(permission("p1"))
    for (let index = 0; index < MAX_QUEUED_FRAMES + 40; index++) {
      h.emit(evt({ type: "tool_use_start", toolUseId: `t${index}`, toolName: "read" } as never))
    }
    h.finish({ success: true })
    await flush()
    down = false
    for (const wake of wakeSleepers.splice(0)) wake()
    await flush()
    expect(h.frames).toHaveLength(MAX_QUEUED_FRAMES)
    expect(h.frames[0].event.type).toBe("permission_request")
    expect(h.frames.at(-1)?.terminal).toBe("completed")
    const seqs = h.frames.map((frame) => frame.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    // The unused numbers are the gap the client reacts to.
    expect(seqs[1]).toBeGreaterThan(2)
  })
})

describe("streaming", () => {
  beforeEach(async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
  })

  it("publishes each event with a per-run sequence", async () => {
    h.emit(evt({ type: "message_delta" }))
    h.emit(evt({ type: "message_delta" }))
    await flush()
    expect(h.frames.map((f) => f.seq)).toEqual([1, 2])
    expect(h.frames[0]).toMatchObject({ runId: "run-1", chatSessionId: "chat-1" })
  })

  it("addresses frames to the chat session, not the agent's", async () => {
    h.emit(evt({ type: "session_start", sessionId: "agent-session-9" }))
    await flush()
    expect(h.frames[0].chatSessionId).toBe("chat-1")
  })

  it("ends with exactly one terminal frame and releases the lease", async () => {
    h.emit(evt({ type: "message_delta" }))
    h.finish()
    await flush()
    const terminal = h.frames.filter((f) => f.terminal)
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ terminal: "completed" })
    expect(terminal[0].event.type).toBe("session_end")
    expect(h.released).toEqual(["run-1"])
  })

  it("reports a thrown turn as failed, once", async () => {
    h.fail("spawn failed")
    await flush()
    const terminal = h.frames.filter((f) => f.terminal)
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ terminal: "failed", error: "spawn failed" })
  })

  it("reports a turn the agent could not run as failed, with its reason", async () => {
    h.finish({ success: false, error: "Kimi Code is not connected", sessionId: "" })
    await flush()
    const terminal = h.frames.filter((f) => f.terminal)
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ terminal: "failed", error: "Kimi Code is not connected" })
    expect(h.released).toEqual(["run-1"])
  })

  it("passes on the code that forbids sending the turn again", async () => {
    h.finish({ success: false, error: "The agent stopped", errorCode: "turn_incomplete" })
    await flush()
    const ending = { errorCode: "turn_incomplete", error: "The agent stopped" }
    expect(h.frames.at(-1)).toMatchObject({ terminal: "failed", ...ending })
    expect(
      inspectRemoteExternalRuns({ chatSessionId: "chat-1", runId: "run-1" }).run
    ).toMatchObject({ state: "failed", ...ending })
  })

  it("names a failed turn by its code, or generically, when the agent gave no message", async () => {
    h.finish({ success: false, error: "  ", errorCode: "AGENT_OFFLINE" })
    await flush()
    expect(h.frames.find((f) => f.terminal)).toMatchObject({
      terminal: "failed",
      error: "AGENT_OFFLINE",
    })
  })

  it("still completes a successful result", async () => {
    h.finish({ success: true, finalResponse: "391", sessionId: "s" })
    await flush()
    expect(h.frames.find((f) => f.terminal)).toMatchObject({ terminal: "completed" })
  })

  it("drops events emitted after the run settled", async () => {
    h.finish()
    await flush()
    const after = h.frames.length
    h.emit(evt({ type: "message_delta" }))
    await flush()
    expect(h.frames).toHaveLength(after)
  })

  it("stops listing the run once it settles", async () => {
    expect(activeRemoteExternalRuns()).toHaveLength(1)
    h.finish()
    await flush()
    expect(activeRemoteExternalRuns()).toEqual([])
  })
})

// A paired client cannot ask the Host's agent anything, so the session's model
// and thinking options ride the run stream, sent once the turn has applied the
// conversation's model.
describe("reporting the session's models", () => {
  const KIMI_OPTIONS = [
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "kimi-code/k3",
      options: [
        { value: "kimi-code/kimi-for-coding", name: "K2.8 Preview" },
        { value: "kimi-code/k3", name: "K3" },
      ],
    },
  ]
  const fetchSessionModelSurface = jest.fn()
  const getConfigOptions = jest.fn()

  beforeEach(async () => {
    fetchSessionModelSurface.mockReset().mockResolvedValue({
      status: "ok",
      data: {
        models: resolveExternalAgentModels({ configOptions: KIMI_OPTIONS as never }),
        thinking: { levels: [], currentLevel: null, write: { kind: "none" } },
      },
    })
    getConfigOptions.mockReset().mockReturnValue({ status: "ok", data: KIMI_OPTIONS })
    Object.assign(h.manager, { fetchSessionModelSurface, getConfigOptions })
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
  })

  it("sends the session's options just before the terminal frame", async () => {
    h.emit(evt({ type: "message_delta", sessionId: "kimi-session" }))
    h.finish()
    await flush()
    await flush()
    const types = h.frames.map((f) => f.event.type)
    expect(types).toEqual(["message_delta", "config_options_update", "session_end"])
    const report = h.frames[1].event as unknown as {
      sessionId: string
      configOptions: unknown
    }
    expect(report.sessionId).toBe("kimi-session")
    expect(report.configOptions).toEqual(KIMI_OPTIONS)
    expect(fetchSessionModelSurface).toHaveBeenCalledWith("eac_1", "kimi-session")
  })

  it("reports after a failed turn too, when the session had opened", async () => {
    h.emit(evt({ type: "message_delta", sessionId: "kimi-session" }))
    h.fail("model refused")
    await flush()
    await flush()
    expect(h.frames.map((f) => f.event.type)).toEqual([
      "message_delta",
      "config_options_update",
      "session_end",
    ])
  })

  it("says nothing when no session ever opened", async () => {
    h.finish()
    await flush()
    expect(fetchSessionModelSurface).not.toHaveBeenCalled()
    expect(h.frames.map((f) => f.event.type)).toEqual(["session_end"])
  })

  it("does not hold the terminal frame for a report that never comes", async () => {
    fetchSessionModelSurface.mockReturnValue(new Promise(() => {}))
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      h.emit(evt({ type: "message_delta", sessionId: "kimi-session" }))
      h.finish()
      await jest.advanceTimersByTimeAsync(MODEL_REPORT_TIMEOUT_MS - 1)
      expect(h.frames.some((f) => f.terminal)).toBe(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(h.frames.filter((f) => f.terminal)).toHaveLength(1)
      expect(h.frames.some((f) => f.event.type === "config_options_update")).toBe(false)
    } finally {
      jest.useRealTimers()
    }
  })

  it("never lets an unreadable report cost the turn its terminal frame", async () => {
    fetchSessionModelSurface.mockRejectedValue(new Error("adapter gone"))
    h.emit(evt({ type: "message_delta", sessionId: "kimi-session" }))
    h.finish()
    await flush()
    await flush()
    const terminal = h.frames.filter((f) => f.terminal)
    expect(terminal).toHaveLength(1)
    expect(terminal[0]).toMatchObject({ terminal: "completed" })
    expect(h.frames.some((f) => f.event.type === "config_options_update")).toBe(false)
  })
})

// A gateway task's child is released at the end of the turn, and what it would
// report is its `cognia/<model>` route rather than the agent's native models.
describe("not reporting models for a Cognia gateway turn", () => {
  const fetchSessionModelSurface = jest.fn()
  const getConfigOptions = jest.fn()

  beforeEach(() => {
    fetchSessionModelSurface.mockReset().mockResolvedValue({
      status: "ok",
      data: {
        models: resolveExternalAgentModels({
          configOptions: [
            {
              type: "select",
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "cognia/kimi-k2",
              options: [{ value: "cognia/kimi-k2", name: "kimi-k2" }],
            },
          ] as never,
        }),
        thinking: { levels: [], currentLevel: null, write: { kind: "none" } },
      },
    })
    getConfigOptions.mockReset().mockReturnValue({ status: "unsupported" })
    Object.assign(h.manager, { fetchSessionModelSurface, getConfigOptions })
  })

  it("skips the report when the session is a gateway task session", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.emit(evt({ type: "message_delta", sessionId: "cognia-gateway:task_1:native-7" }))
    h.finish()
    await flush()
    await flush()
    expect(h.frames.map((f) => f.event.type)).toEqual(["message_delta", "session_end"])
    expect(fetchSessionModelSurface).not.toHaveBeenCalled()
  })

  it("skips the report when the turn was asked to run on a Cognia model", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      cogniaModel: { providerId: "p", modelId: "m" },
    })
    h.emit(evt({ type: "message_delta", sessionId: "native-session" }))
    h.fail("upstream refused")
    await flush()
    await flush()
    expect(h.frames.map((f) => f.event.type)).toEqual(["message_delta", "session_end"])
    expect(fetchSessionModelSurface).not.toHaveBeenCalled()
  })

  it("still reports for an explicitly native turn", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      cogniaModel: null,
    })
    h.emit(evt({ type: "message_delta", sessionId: "native-session" }))
    h.finish()
    await flush()
    await flush()
    expect(fetchSessionModelSurface).toHaveBeenCalledWith("eac_1", "native-session")
  })
})

describe("cancelling", () => {
  it("settles a live run as cancelled", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await expect(cancelRemoteExternalRun("run-1")).resolves.toBe("requested")
    h.finish({ success: false })
    await flush()
    expect(h.frames.filter((f) => f.terminal)).toMatchObject([{ terminal: "cancelled" }])
  })

  it("keeps the run, its lease and its usage until the executor has returned", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await expect(cancelRemoteExternalRun("run-1")).resolves.toBe("requested")
    await expect(cancelRemoteExternalRun("run-1")).resolves.toBe("requested")
    await flush()
    expect(h.manager.executed[0].signal).toHaveProperty("aborted", true)
    expect(activeRemoteExternalRuns()).toHaveLength(1)
    expect(h.released).toEqual([])
    expect(h.frames.some((frame) => frame.terminal)).toBe(false)

    const tokenUsage = { promptTokens: 7, completionTokens: 3, totalTokens: 10 }
    h.finish({ success: false, tokenUsage })
    await flush()
    expect(h.frames.filter((f) => f.terminal)).toMatchObject([
      { terminal: "cancelled", tokenUsage },
    ])
    expect(h.released).toEqual(["run-1"])
  })

  it("asks nothing more once the run was told to stop", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await cancelRemoteExternalRun("run-1")
    h.emit({
      type: "permission_request",
      sessionId: "s1",
      timestamp: new Date(0),
      request: { requestId: "p1", id: "p1", title: "Run it", options: [] },
    } as unknown as ExternalAgentEvent)
    await flush()
    expect(h.frames).toEqual([])
    expect(inspectRemoteExternalRuns({ chatSessionId: "chat-1" }).pendingDecisions).toEqual([])
  })

  it("reports a turn that finished before the stop reached it as finished", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await cancelRemoteExternalRun("run-1")
    h.finish({ success: true, finalResponse: "done" })
    await flush()
    expect(h.frames.at(-1)).toMatchObject({ terminal: "completed", finalResponse: "done" })
  })

  it("answers finished while the workspace of an ended turn is still being captured", async () => {
    let captured!: () => void
    __setRemoteRunDepsForTests({
      placeRun: async () => ({ workingDirectory: "/repo" }),
      openWorkspace: async () => ({
        workingDirectory: "/repo",
        runs: [],
        settle: () => new Promise((resolve) => (captured = () => resolve([]))),
      }),
    })
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await flush()
    h.finish({ success: true })
    await flush()
    await expect(cancelRemoteExternalRun("run-1")).resolves.toBe("finished")
    captured()
    await flush()
    expect(h.frames.filter((f) => f.terminal)).toMatchObject([{ terminal: "completed" }])
  })

  // "It had already finished" is not "I cannot tell": after the first the
  // terminal frame stands, after the second the run may still be going.
  it("tells a finished run from one it does not know", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.finish()
    await flush()
    await expect(cancelRemoteExternalRun("run-1")).resolves.toBe("finished")
    await expect(cancelRemoteExternalRun("run-2")).resolves.toBe("unconfirmed")
  })

  it("refuses a device that did not start the run", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      callerDeviceId: "device-a",
    })
    await expect(cancelRemoteExternalRun("run-1", "device-b")).resolves.toBe("unconfirmed")
    expect(h.manager.executed[0].signal).toHaveProperty("aborted", false)
    expect(activeRemoteExternalRuns()).toHaveLength(1)
  })

  it("stops every run of a configuration for the Host's owner, whichever device started it", async () => {
    const run = (runId: string, over: Record<string, unknown> = {}) => ({
      runId,
      chatSessionId: `chat-${runId}`,
      stamp: STAMP,
      prompt: "hi",
      ...over,
    })
    const admitted = (runId: string, configId: string) =>
      ({
        ok: true,
        run: { runId, record: record({ configId }), config: record().config },
      }) as never
    __setRemoteRunDepsForTests({
      admit: async (runId, stamp) => admitted(runId, stamp.configId),
    })
    await startRemoteExternalRun(run("of-the-host"))
    await startRemoteExternalRun(run("of-a-phone", { callerDeviceId: "phone" }))
    await startRemoteExternalRun(
      run("elsewhere", { stamp: { ...STAMP, configId: "eac_2" }, callerDeviceId: "phone" })
    )
    let admit!: () => void
    __setRemoteRunDepsForTests({
      admit: async (runId) => {
        await new Promise<void>((resolve) => (admit = resolve))
        return admitted(runId, "eac_1")
      },
    })
    const starting = startRemoteExternalRunImpl(run("starting", { callerDeviceId: "phone" }))
    await flush()

    await cancelRemoteExternalRunsOfConfig("eac_1")
    admit()
    await expect(starting).resolves.toMatchObject({ started: false })
    expect(
      h.manager.executed.map((options) => (options.signal as AbortSignal | undefined)?.aborted)
    ).toEqual([true, true, false])
    // Told to stop, not gone: the leases go when the executors return.
    expect(h.released).toEqual(["starting"])
  })
})

describe("decisions", () => {
  const permission = evt({
    type: "permission_request",
    sessionId: "agent-1",
    request: {
      requestId: "req-1",
      options: [
        { optionId: "yes", kind: "allow_once" },
        { optionId: "no", kind: "reject_once" },
      ],
    },
  } as never)

  async function startWithDevice(deviceId?: string) {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      callerDeviceId: deviceId,
    })
    h.emit(permission)
    await flush()
  }

  it("publishes the question and accepts an answer", async () => {
    await startWithDevice()
    expect(h.frames[0].event.type).toBe("permission_request")
    await expect(
      resolveRemoteDecision({
        decisionId: remoteDecisionId("run-1", "req-1"),
        decision: "allow",
      })
    ).resolves.toEqual({ resolved: true })
    expect(h.manager.permissions[0]).toMatchObject({
      agentId: "eac_1",
      sessionId: "agent-1",
      response: { requestId: "req-1", granted: true, optionId: "yes" },
    })
  })

  it("sends the agent's own reject option on a deny", async () => {
    await startWithDevice()
    await resolveRemoteDecision({
      decisionId: remoteDecisionId("run-1", "req-1"),
      decision: "deny",
    })
    expect(h.manager.permissions[0].response).toMatchObject({ granted: false, optionId: "no" })
  })

  it("expresses allow_always in the agent's protocol", async () => {
    await startWithDevice()
    await resolveRemoteDecision({
      decisionId: remoteDecisionId("run-1", "req-1"),
      decision: "allow_always",
    })
    expect(h.manager.permissions[0].response).toMatchObject({
      granted: true,
      rememberChoice: true,
      scope: "session",
    })
  })

  it("is one-time — a replay is refused", async () => {
    await startWithDevice()
    const id = remoteDecisionId("run-1", "req-1")
    await resolveRemoteDecision({ decisionId: id, decision: "allow" })
    await expect(resolveRemoteDecision({ decisionId: id, decision: "allow" })).resolves.toEqual({
      resolved: false,
      reason: "unknown",
    })
    expect(h.manager.permissions).toHaveLength(1)
  })

  // Audit F3: the question used to be forgotten before the hand-over, so a
  // failed delivery left the agent waiting and every retry `unknown`.
  it("keeps a question answerable when handing the answer to the agent fails", async () => {
    await startWithDevice()
    const deliver = h.manager.respondToPermission.bind(h.manager)
    let failures = 1
    h.manager.respondToPermission = async (...args) => {
      if (failures-- > 0) throw new Error("adapter pipe closed")
      return deliver(...args)
    }
    const id = remoteDecisionId("run-1", "req-1")
    await expect(resolveRemoteDecision({ decisionId: id, decision: "allow" })).rejects.toThrow(
      "adapter pipe closed"
    )
    await expect(resolveRemoteDecision({ decisionId: id, decision: "allow" })).resolves.toEqual({
      resolved: true,
    })
    expect(h.manager.permissions).toHaveLength(1)
    expect(h.manager.permissions[0].response).toMatchObject({ granted: true })
  })

  it("makes a second answer wait for the first, and refuses it once the first lands", async () => {
    await startWithDevice()
    const deliver = h.manager.respondToPermission.bind(h.manager)
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.manager.respondToPermission = async (...args) => {
      await gate
      return deliver(...args)
    }
    const id = remoteDecisionId("run-1", "req-1")
    const first = resolveRemoteDecision({ decisionId: id, decision: "allow" })
    const second = resolveRemoteDecision({ decisionId: id, decision: "deny" })
    await flush()
    release()
    await expect(first).resolves.toEqual({ resolved: true })
    await expect(second).resolves.toEqual({ resolved: false, reason: "unknown" })
    expect(h.manager.permissions).toHaveLength(1)
    expect(h.manager.permissions[0].response).toMatchObject({ granted: true })
  })

  it("refuses an unknown id", async () => {
    await expect(resolveRemoteDecision({ decisionId: "nope" })).resolves.toEqual({
      resolved: false,
      reason: "unknown",
    })
  })

  // Consuming it would let any paired device cancel someone else's turn.
  it("refuses another device and leaves the question answerable", async () => {
    await startWithDevice("device-a")
    const id = remoteDecisionId("run-1", "req-1")
    await expect(
      resolveRemoteDecision({ decisionId: id, callerDeviceId: "device-b" })
    ).resolves.toEqual({ resolved: false, reason: "wrong-device" })
    await expect(
      resolveRemoteDecision({ decisionId: id, callerDeviceId: "device-a", decision: "allow" })
    ).resolves.toEqual({ resolved: true })
  })

  it("scopes ids per run so two runs cannot collide", async () => {
    expect(remoteDecisionId("run-1", "req-1")).not.toBe(remoteDecisionId("run-2", "req-1"))
  })

  it("routes an elicitation answer to the agent, stamping the request id", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.emit(
      evt({ type: "elicitation_request", sessionId: "agent-1", request: { id: "el-1" } } as never)
    )
    await flush()
    await resolveRemoteDecision({
      decisionId: remoteDecisionId("run-1", "el-1"),
      elicitation: { requestId: "ignored", action: "accept", content: { ok: true } } as never,
    })
    expect(h.manager.elicitations[0].response).toMatchObject({
      requestId: "el-1",
      action: "accept",
    })
  })

  it("forgets a run's questions when it settles", async () => {
    await startWithDevice()
    h.finish()
    await flush()
    await expect(
      resolveRemoteDecision({ decisionId: remoteDecisionId("run-1", "req-1") })
    ).resolves.toEqual({ resolved: false, reason: "unknown" })
  })

  it("ignores a duplicate question id from an adapter that re-emits", async () => {
    await startWithDevice()
    h.emit(permission)
    await flush()
    await resolveRemoteDecision({
      decisionId: remoteDecisionId("run-1", "req-1"),
      decision: "allow",
    })
    expect(h.manager.permissions).toHaveLength(1)
  })

  it("ignores a question with no id to answer", async () => {
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.emit(evt({ type: "permission_request", request: {} } as never))
    await flush()
    // Still published — the user should see it — but not answerable, so it must
    // not occupy a registry slot a real question could have used.
    expect(h.frames[0].event.type).toBe("permission_request")
    await expect(
      resolveRemoteDecision({ decisionId: remoteDecisionId("run-1", "") })
    ).resolves.toEqual({ resolved: false, reason: "unknown" })
  })
})

describe("the decision timeout", () => {
  it("denies rather than allows when nobody answers", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    setup()
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.emit(
      evt({
        type: "permission_request",
        sessionId: "agent-1",
        request: { requestId: "req-1", options: [{ optionId: "no", kind: "reject_once" }] },
      } as never)
    )
    await jest.advanceTimersByTimeAsync(DECISION_TIMEOUT_MS + 1)
    expect(h.manager.permissions[0].response).toMatchObject({ granted: false, optionId: "no" })
    jest.useRealTimers()
  })

  it("cancels an unanswered elicitation instead of declining it", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    setup()
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.emit(evt({ type: "elicitation_request", sessionId: "a", request: { id: "el-1" } } as never))
    await jest.advanceTimersByTimeAsync(DECISION_TIMEOUT_MS + 1)
    expect(h.manager.elicitations[0].response).toMatchObject({ action: "cancel" })
    jest.useRealTimers()
  })

  it("holds the expiry while an answer is in flight and applies it if that answer fails", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    setup()
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.emit(
      evt({
        type: "permission_request",
        sessionId: "a",
        request: { requestId: "req-1", options: [{ optionId: "no", kind: "reject_once" }] },
      } as never)
    )
    const deliver = h.manager.respondToPermission.bind(h.manager)
    let fail!: (error: Error) => void
    h.manager.respondToPermission = (...args) => {
      h.manager.respondToPermission = deliver
      return new Promise<void>((_resolve, reject) => {
        fail = reject
        void args
      })
    }
    const answer = resolveRemoteDecision({
      decisionId: remoteDecisionId("run-1", "req-1"),
      decision: "allow",
    })
    void answer.catch(() => undefined)
    await jest.advanceTimersByTimeAsync(DECISION_TIMEOUT_MS + 1)
    // The user's allow is still in flight: no deny races it to the agent.
    expect(h.manager.permissions).toEqual([])
    fail(new Error("adapter pipe closed"))
    await expect(answer).rejects.toThrow("adapter pipe closed")
    expect(h.manager.permissions).toHaveLength(1)
    expect(h.manager.permissions[0].response).toMatchObject({ granted: false, optionId: "no" })
    jest.useRealTimers()
  })

  it("does not fire for a question that was answered", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    setup()
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    h.emit(
      evt({ type: "permission_request", sessionId: "a", request: { requestId: "req-1" } } as never)
    )
    await resolveRemoteDecision({
      decisionId: remoteDecisionId("run-1", "req-1"),
      decision: "allow",
    })
    await jest.advanceTimersByTimeAsync(DECISION_TIMEOUT_MS + 1)
    expect(h.manager.permissions).toHaveLength(1)
    jest.useRealTimers()
  })
})

describe("owned remote session operations", () => {
  const target = {
    stamp: STAMP,
    chatSessionId: "chat-1",
    externalSessionId: "native-1",
    callerDeviceId: "phone",
  }
  let listeners: Set<(event: ExternalAgentEvent) => void>
  beforeEach(async () => {
    listeners = new Set()
    h.manager.addEventListener = jest.fn((_id, listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    })
    h.manager.getSession = jest.fn((): ExternalAgentSession => ({
      id: "native-1",
      agentId: "eac_1",
      status: "idle",
      createdAt: new Date(),
      lastActivityAt: new Date(),
    }))
    h.manager.renameSession = jest.fn(async () => {})
    h.manager.steerSession = jest.fn(async () => {})
    h.manager.getSessionEntries = jest.fn(async (): Promise<ExternalAgentSessionEntry[]> => [
      {
        id: "turn-2",
        parentId: null,
        type: "turn",
        forkAt: { kind: "turn", id: "turn-2", boundary: "before" },
      },
    ])
    await startRemoteExternalRun({
      runId: "owner",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      callerDeviceId: "phone",
    })
    h.emit(evt({ type: "session_start", sessionId: "native-1" }))
    h.finish()
    await flush()
  })
  it("denies a different device or conversation before mutation", async () => {
    for (const override of [
      { callerDeviceId: "other" },
      { chatSessionId: "other" },
      { externalSessionId: "other" },
    ]) {
      await expect(
        executeRemoteSessionOperation(
          {
            ...target,
            ...override,
            requestId: "bad",
            action: { operation: "rename", name: "Name" },
          },
          false
        )
      ).rejects.toThrow("does not belong")
    }
    expect(h.manager.renameSession).not.toHaveBeenCalled()
  })
  it("dispatches narrow native-child operations under the existing root stamp", async () => {
    h.manager.listGooseChildren = jest.fn(async () => ["child"])
    h.manager.inspectGooseChild = jest.fn(async () => ({
      id: "child",
      parentId: "native-1",
      title: "Task",
      completed: false,
      transcript: "progress",
    }))
    h.manager.prepareGooseRecovery = jest.fn(async () => "Resume child")
    await executeRemoteSessionOperation(
      { ...target, requestId: "goose-list", action: { operation: "gooseChildren" } },
      true
    )
    await executeRemoteSessionOperation(
      {
        ...target,
        requestId: "goose-inspect",
        action: { operation: "gooseInspect", childId: "child" },
      },
      true
    )
    expect(h.manager.inspectGooseChild).toHaveBeenCalledWith("eac_1", "native-1", "child")
    await expect(
      executeRemoteSessionOperation(
        {
          ...target,
          requestId: "goose-read-only-recovery",
          action: { operation: "gooseRecovery", childId: "child" },
        },
        true
      )
    ).rejects.toThrow("interactive")
    await executeRemoteSessionOperation(
      {
        ...target,
        requestId: "goose-recovery",
        action: { operation: "gooseRecovery", childId: "child" },
      },
      false
    )
    expect(h.manager.prepareGooseRecovery).toHaveBeenCalledWith("eac_1", "native-1", "child")
    const change = {
      operationId: "native-change",
      nativeChildThreadId: "child",
      modelId: "model",
      expectedProcessGeneration: 2,
      scope: "future-turns" as const,
    }
    h.manager.getNativeSubagents = jest.fn(async () => undefined)
    h.manager.changeNativeSubagentModel = jest.fn(async () => ({
      operationId: "native-change",
      status: "applied-awaiting-step" as const,
    }))
    await executeRemoteSessionOperation(
      { ...target, requestId: "native-read", action: { operation: "nativeSubagents" } },
      true
    )
    expect(h.manager.getNativeSubagents).toHaveBeenCalledWith("eac_1", "native-1")
    await executeRemoteSessionOperation(
      {
        ...target,
        requestId: "native-write",
        action: { operation: "nativeSubagentModel", change },
      },
      false
    )
    expect(h.manager.changeNativeSubagentModel).toHaveBeenCalledWith("eac_1", "native-1", change)
    await expect(
      executeRemoteSessionOperation(
        {
          ...target,
          requestId: "native-read-mutation",
          action: { operation: "nativeSubagentModel", change },
        },
        true
      )
    ).rejects.toThrow("interactive")
    await expect(
      executeRemoteSessionOperation(
        {
          ...target,
          requestId: "native-arbitrary",
          action: {
            operation: "nativeSubagentModel",
            change: { ...change, method: "turn/start" },
          } as never,
        },
        false
      )
    ).rejects.toThrow()
  })
  it("requires the mutation channel, rejects arbitrary arguments and preserves typed fork boundaries", async () => {
    await expect(
      executeRemoteSessionOperation(
        { ...target, requestId: "bad", action: { operation: "rename", name: "Name" } },
        true
      )
    ).rejects.toThrow("interactive")
    await expect(
      executeRemoteSessionOperation(
        { ...target, requestId: "bad", action: { operation: "entries", path: "/tmp" } as never },
        true
      )
    ).rejects.toThrow()
    await expect(
      executeRemoteSessionOperation(
        { ...target, requestId: "read", action: { operation: "entries" } },
        true
      )
    ).resolves.toMatchObject({ value: [{ forkAt: { kind: "turn", boundary: "before" } }] })
    await executeRemoteSessionOperation(
      { ...target, requestId: "rename", action: { operation: "rename", name: "Name" } },
      false
    )
    expect(h.manager.renameSession).toHaveBeenCalledWith("eac_1", "native-1", "Name")
    expect(h.released).toContain("rename")
  })
  it("replays early background delivery and routes device-scoped decisions through a live watch", async () => {
    const background = evt({
      type: "message_delta",
      sessionId: "native-1",
      delivery: "out_of_band",
      delta: { type: "text", text: "later" },
    })
    for (const listener of listeners) listener(background)
    await executeRemoteSessionOperation(
      { ...target, requestId: "watch", action: { operation: "watch", watchId: "watch" } },
      true
    )
    expect(
      h.frames.filter((frame) => frame.runId === "watch").map((frame) => frame.event)
    ).toContainEqual(background)
    const permission = evt({
      type: "permission_request",
      sessionId: "native-1",
      delivery: "out_of_band",
      request: { id: "p", requestId: "p", toolInfo: { name: "read" }, options: [] },
    } as never)
    for (const listener of listeners) listener(permission)
    await flush()
    await expect(
      resolveRemoteDecision({ decisionId: "watch:p", decision: "allow", callerDeviceId: "other" })
    ).resolves.toEqual({ resolved: false, reason: "wrong-device" })
    await executeRemoteSessionOperation(
      { ...target, requestId: "close", action: { operation: "unwatch", watchId: "watch" } },
      true
    )
    expect(h.manager.permissions.at(-1)?.response).toMatchObject({ granted: false })
    expect(h.released).toContain("watch")
  })
  it("never infers a session while steering", async () => {
    await executeRemoteSessionOperation(
      { ...target, requestId: "steer", action: { operation: "steer", text: "Continue" } },
      false
    )
    expect(h.manager.steerSession).toHaveBeenCalledWith("eac_1", "native-1", "Continue")
  })
  describe("a follow-up the caller shows", () => {
    const message = { id: "s-1", role: "user", parts: [{ type: "text", text: "Continue" }] }
    const steer = (over = {}) =>
      executeRemoteSessionOperation(
        {
          ...target,
          requestId: "steer",
          action: { operation: "steer", text: "Continue", message, ...over },
        },
        false
      )
    const running = async (follow: jest.Mock) => {
      __setRemoteRunDepsForTests({
        openTranscript: async () => ({
          observe: () => undefined,
          follow,
          settle: async () => undefined,
        }),
      })
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: target.chatSessionId,
        stamp: STAMP,
        prompt: "go",
        externalSessionId: target.externalSessionId,
        callerDeviceId: "phone",
        record: { messages: [], questionId: "q", reply: { messageId: "a", metadata: {} } },
      })
    }

    it("is kept with the turn that took it", async () => {
      const follow = jest.fn(async () => undefined)
      await running(follow)

      await steer()

      expect(follow).toHaveBeenCalledWith(message)
    })

    it("counts as delivered although it cannot be kept", async () => {
      await running(jest.fn(async () => Promise.reject(new Error("disk full"))))

      await expect(steer()).resolves.toBeDefined()
      await expect(steer({ message: { id: 1 } })).resolves.toBeDefined()
      expect(h.manager.steerSession).toHaveBeenCalledTimes(2)
    })
  })
  it("accepts shell promptly, keeps approval on its own watch, and publishes the awaited result", async () => {
    const result = { output: "ok", exitCode: 0, cancelled: false, truncated: false }
    h.manager.executeSessionShell = jest.fn(async (_agent, _session, _command, options) => {
      const response = await options.onPermissionRequest({
        id: "shell-permission",
        requestId: "shell-permission",
        toolInfo: { name: "bash" },
        options: [],
      } as never)
      expect(response.granted).toBe(true)
      return result
    })
    await executeRemoteSessionOperation(
      {
        ...target,
        requestId: "shell-watch",
        action: { operation: "watch", watchId: "shell-watch", purpose: "shell" },
      },
      true
    )
    await expect(
      executeRemoteSessionOperation(
        {
          ...target,
          requestId: "shell-run",
          action: { operation: "shell", watchId: "shell-watch", command: "pwd" },
        },
        false
      )
    ).resolves.toEqual({ value: { started: true } })
    expect(h.released).not.toContain("shell-run")
    await resolveRemoteDecision({
      decisionId: "shell-watch:shell-permission",
      decision: "allow",
      callerDeviceId: "phone",
    })
    await flush()
    expect(
      h.frames.find((frame) => frame.operationResult?.requestId === "shell-run")?.operationResult
        ?.value
    ).toEqual(result)
    expect(h.released).toContain("shell-run")
  })
  it("presentation watches do not duplicate transcript permissions", async () => {
    await executeRemoteSessionOperation(
      {
        ...target,
        requestId: "display",
        action: { operation: "watch", watchId: "display", purpose: "presentation" },
      },
      true
    )
    for (const listener of listeners)
      listener(
        evt({
          type: "permission_request",
          sessionId: "native-1",
          delivery: "out_of_band",
          request: { id: "p", toolInfo: { name: "read" }, options: [] },
        } as never)
      )
    await flush()
    expect(h.frames.filter((frame) => frame.runId === "display")).toHaveLength(0)
  })
})

it("Q3 remote correlation mints a real Host run and retains source-session marks", async () => {
  const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
  await fixture.initialize()
  try {
    const { getDb } = await import("@/lib/db/schema")
    const { beginRemotePersonalRun } = await import("./remote-run-service")
    const { personalEgressFenced } = await import("@/lib/execution/personal-egress")
    await getDb().sessions.put({
      id: "q3-remote",
      title: "remote",
      createdAt: 1,
      updatedAt: 1,
    } as never)
    const turn = await beginRemotePersonalRun("q3-remote")
    expect(await getDb().executionRuns.where("sessionId").equals("q3-remote").count()).toBe(1)
    expect(await personalEgressFenced(turn.context)).toBe(false)
    await getDb().messages.put({
      id: "q3-secret",
      sessionId: "q3-remote",
      role: "user",
      parts: [],
      metadata: {
        personalMarks: [{ person: { kind: "local-person" }, source: "Q3", markedAt: 1 }],
      },
    } as never)
    expect(await personalEgressFenced(turn.context)).toBe(true)
    await turn.finish()
  } finally {
    await fixture.dispose()
  }
})

describe("structured decision answers and non-blocking async_questions (F1, F7)", () => {
  it("parses valid answers maps and rejects malformed entries", () => {
    expect(parseRemoteDecisionAnswers(undefined)).toBeUndefined()
    expect(parseRemoteDecisionAnswers({ q1: ["yes"], q2: ["a", "b"] })).toEqual({
      q1: ["yes"],
      q2: ["a", "b"],
    })
    expect(() => parseRemoteDecisionAnswers("bad")).toThrow(/record of string arrays/)
    expect(() => parseRemoteDecisionAnswers({ q1: [123] })).toThrow(/array of strings/)
  })

  it("registers non-blocking async_questions with requestId, enforces device ownership, and resolves once (F1)", async () => {
    await startRemoteExternalRun({
      runId: "run-q1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      callerDeviceId: "phone",
    })
    h.emit(
      evt({
        type: "async_questions",
        sessionId: "codex-s1",
        messageId: "ui-async-1",
        requestId: "ui-async-1",
        questions: [{ id: "tok", title: "Token?", secret: true }],
      } as never)
    )
    await flush()

    const decisionId = remoteDecisionId("run-q1", "ui-async-1")
    await expect(
      resolveRemoteDecision({
        decisionId,
        callerDeviceId: "other-phone",
        answers: { tok: ["nope"] },
      })
    ).resolves.toEqual({ resolved: false, reason: "wrong-device" })
    expect(h.manager.permissions).toEqual([])

    await expect(
      resolveRemoteDecision({
        decisionId,
        callerDeviceId: "phone",
        answers: { tok: ["s3cret-token"] },
      })
    ).resolves.toEqual({ resolved: true })
    expect(h.manager.permissions).toEqual([
      {
        agentId: "eac_1",
        sessionId: "codex-s1",
        response: {
          requestId: "ui-async-1",
          granted: true,
          answers: { tok: ["s3cret-token"] },
        },
      },
    ])

    // Settled once — replay is rejected as unknown.
    await expect(
      resolveRemoteDecision({
        decisionId,
        callerDeviceId: "phone",
        answers: { tok: ["again"] },
      })
    ).resolves.toEqual({ resolved: false, reason: "unknown" })
  })

  it("forwards structured answers on blocking permission_request for Codex userInput / MCP forms (F7)", async () => {
    await startRemoteExternalRun({
      runId: "run-f7",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      callerDeviceId: "phone",
    })
    h.emit(
      evt({
        type: "permission_request",
        sessionId: "codex-s1",
        request: {
          id: "mcp_elicitation_9",
          requestId: "mcp_elicitation_9",
          sessionId: "codex-s1",
          title: "Provide fields",
          kind: "other",
          toolInfo: { id: "mcp_elicitation_9", name: "mcp:github:elicitation", category: "other" },
          metadata: {
            codexUserInput: {
              requestId: "mcp_elicitation_9",
              questions: [
                { id: "owner", question: "Owner" },
                { id: "repo", question: "Repo" },
              ],
            },
          },
        },
      } as never)
    )
    await flush()

    const decisionId = remoteDecisionId("run-f7", "mcp_elicitation_9")
    await expect(
      resolveRemoteDecision({
        decisionId,
        callerDeviceId: "phone",
        decision: "allow",
        answers: { owner: ["acme"], repo: ["cognia"] },
      })
    ).resolves.toEqual({ resolved: true })
    expect(h.manager.permissions).toEqual([
      {
        agentId: "eac_1",
        sessionId: "codex-s1",
        response: {
          requestId: "mcp_elicitation_9",
          granted: true,
          answers: { owner: ["acme"], repo: ["cognia"] },
        },
      },
    ])
  })

  it("drops a pending question decision when permission_response arrives from the adapter", async () => {
    await startRemoteExternalRun({
      runId: "run-auto",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
      callerDeviceId: "phone",
    })
    h.emit(
      evt({
        type: "async_questions",
        sessionId: "codex-s1",
        requestId: "ui-auto-1",
        questions: [{ id: "q", title: "Continue?" }],
      } as never)
    )
    h.emit(
      evt({
        type: "permission_response",
        sessionId: "codex-s1",
        response: { requestId: "ui-auto-1", granted: false, reason: "auto_resolved" },
      } as never)
    )
    await flush()

    await expect(
      resolveRemoteDecision({
        decisionId: remoteDecisionId("run-auto", "ui-auto-1"),
        callerDeviceId: "phone",
        answers: { q: ["yes"] },
      })
    ).resolves.toEqual({ resolved: false, reason: "unknown" })
  })
})

describe("execution placement, handoff cwd, and paired desktop environment (F2, F10, F13)", () => {
  it("forwards placed Git baseline, projectId, environmentKind, and worktreeName to openWorkspace (F2)", async () => {
    const openWorkspace = jest.fn(async () => ({
      workingDirectory: "/worktrees/feat",
      bundleTurnId: "bt-1",
      runs: [
        {
          runId: "run-base",
          taskId: "task-1",
          workspaceRoot: "/worktrees/feat",
          executionRoot: "/worktrees/feat",
          origin: { kind: "local" as const },
        },
      ],
      settle: async () => [],
    }))
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({
        workingDirectory: "/host/repo",
        projectId: "proj-1",
        environmentKind: "permanent",
        worktreeName: "feat/branch",
        base: { kind: "gitRef", gitRef: "origin/main" },
      }),
      openWorkspace,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-base",
        chatSessionId: "chat-base",
        stamp: STAMP,
        prompt: "hi",
      })
      expect(openWorkspace).toHaveBeenCalledWith({
        runId: "run-base",
        chatSessionId: "chat-base",
        agentId: "eac_1",
        workingDirectory: "/host/repo",
        base: { kind: "gitRef", gitRef: "origin/main" },
        projectId: "proj-1",
        environmentKind: "permanent",
        worktreeName: "feat/branch",
      })
    } finally {
      undo()
    }
  })

  it("prefers validated handoff session.workingDir over project root and agent default cwd (F13)", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().projects.put({
        id: "proj-h",
        name: "Original",
        roots: [{ id: "r1", path: "/host/original-project", isPrimary: true }],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await getDb().sessions.put({
        id: "chat-handoff",
        title: "Handed off",
        projectId: "proj-h",
        workingDir: "/host/checkouts/handoff-checkout-42",
        handoffSource: "thread-handoff",
        createdAt: 1,
        updatedAt: 1,
      } as never)

      const placed = await defaultPlaceRemoteRun(
        {
          agentId: "eac_1",
          chatSessionId: "chat-handoff",
          manager: {
            ...h.manager,
            getAgent: () => ({ config: { id: "eac_1", process: { cwd: "/agent/default" } } }),
          },
        },
        { hostWorkingDirectory: async ({ cwd }) => cwd }
      )
      expect(placed.workingDirectory).toBe("/host/checkouts/handoff-checkout-42")
      expect(placed.observeInPlace).toBe(true)
      expect(placed.projectId).toBe("proj-h")
    } finally {
      await fixture.dispose()
    }
  })

  it("resolves selected rootId and Git base from Host session executionContext (F2)", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().projects.put({
        id: "proj-multi",
        name: "Multi",
        roots: [
          { id: "r-primary", path: "/host/repo-a", isPrimary: true },
          { id: "r-second", path: "/host/repo-b", isPrimary: false },
        ],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await getDb().sessions.put({
        id: "chat-multi",
        title: "Second root",
        projectId: "proj-multi",
        executionContext: {
          location: "managedWorktree",
          projectId: "proj-multi",
          projectRoot: "",
          rootId: "r-second",
          environment: { kind: "environment", environmentId: "env-rust" },
          requestedWorktreeName: "fix/second",
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
          execution: {
            mode: "managed",
            base: { kind: "gitRef", gitRef: "origin/develop" },
            roots: [],
          },
        },
        createdAt: 1,
        updatedAt: 1,
      } as never)

      const placed = await defaultPlaceRemoteRun(
        {
          agentId: "eac_1",
          chatSessionId: "chat-multi",
          manager: h.manager,
        },
        { hostWorkingDirectory: async ({ cwd }) => cwd }
      )
      expect(placed).toMatchObject({
        workingDirectory: "/host/repo-b",
        projectId: "proj-multi",
        base: { kind: "gitRef", gitRef: "origin/develop" },
        worktreeName: "fix/second",
      })
      const request = { agentId: "eac_1", chatSessionId: "chat-multi", manager: h.manager }
      await expect(
        defaultPlaceRemoteRun(request, {
          hostWorkingDirectory: async () => "/host/repo-a",
        })
      ).rejects.toMatchObject({ code: "host_project_source_unavailable" })
      await getDb().projects.update("proj-multi", {
        roots: [{ id: "r-primary", path: "/host/repo-a", isPrimary: true }],
      })
      await expect(
        defaultPlaceRemoteRun(request, {
          hostWorkingDirectory: async ({ cwd }) => cwd,
        })
      ).rejects.toMatchObject({ code: "host_project_source_unavailable" })
      expect(placed.observeInPlace).toBeUndefined()
    } finally {
      await fixture.dispose()
    }
  })

  it("places project runtime environment on a paired desktop Host and refuses/respawns accordingly (F10)", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const placeAgentRunMock = jest.fn()
    const agentNeedsRespawnMock = jest.fn()
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().projects.put({
        id: "proj-env",
        name: "Env Project",
        roots: [{ id: "r1", path: "/host/env-repo", isPrimary: true }],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await getDb().sessions.put({
        id: "chat-env",
        title: "Env Chat",
        projectId: "proj-env",
        executionContext: {
          location: "local",
          projectId: "proj-env",
          projectRoot: "/host/env-repo",
          environment: { kind: "environment", environmentId: "env-docker-1" },
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
        },
        createdAt: 1,
        updatedAt: 1,
      } as never)

      // A stale pick must not resolve to the project's first enabled
      // environment or fall through to an unsandboxed host process.
      await expect(
        defaultPrepareRemoteExecution(
          { agentId: "eac_1", chatSessionId: "chat-env", manager: h.manager },
          { isHeadless: () => false, placeAgentRun: placeAgentRunMock }
        )
      ).rejects.toMatchObject({ code: "environment_unavailable" })
      expect(placeAgentRunMock).not.toHaveBeenCalled()
      await getDb().projectEnvironments.put({
        id: "env-docker-1",
        projectId: "proj-env",
        isEnabled: true,
      } as never)

      // Refused environment blocks the desktop Host run before spawn.
      placeAgentRunMock.mockResolvedValueOnce({
        kind: "refused",
        code: "environment_unavailable",
        detail: "Container driver offline",
      })
      await expect(
        defaultPrepareRemoteExecution(
          {
            agentId: "eac_1",
            chatSessionId: "chat-env",
            manager: h.manager,
            workingDirectory: "/host/env-repo",
            projectPath: "/host/env-repo",
          },
          {
            isHeadless: () => false,
            setUpEnvironment: async () => ({ ok: true }),
            placeAgentRun: placeAgentRunMock as never,
            agentNeedsRespawn: agentNeedsRespawnMock as never,
          }
        )
      ).rejects.toMatchObject({ code: "environment_unavailable" })
      expect(placeAgentRunMock).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "eac_1",
          projectId: "proj-env",
          environment: { kind: "environment", environmentId: "env-docker-1" },
          executionRoot: "/host/env-repo",
          surface: "interactive",
        })
      )

      // Placed in a different environment triggers reconnect on a connected agent.
      const reconnect = jest.fn(async () => undefined)
      placeAgentRunMock.mockResolvedValueOnce({
        kind: "placed",
        target: { kind: "remote" },
      })
      agentNeedsRespawnMock.mockReturnValueOnce(true)
      const outcome = await defaultPrepareRemoteExecution(
        {
          agentId: "eac_1",
          chatSessionId: "chat-env",
          manager: {
            ...h.manager,
            getAgent: () => ({ connectionStatus: "connected" }),
            reconnect,
          },
          workingDirectory: "/host/env-repo",
        },
        {
          isHeadless: () => false,
          setUpEnvironment: async () => ({ ok: true }),
          placeAgentRun: placeAgentRunMock as never,
          agentNeedsRespawn: agentNeedsRespawnMock as never,
        }
      )
      expect(reconnect).toHaveBeenCalledWith("eac_1")
      expect(agentNeedsRespawnMock).toHaveBeenCalledWith(
        "eac_1",
        expect.objectContaining({ kind: "placed" }),
        "/host/env-repo"
      )
      expect(outcome).toEqual({ captureAvailable: false })
    } finally {
      await fixture.dispose()
    }
  })

  it("sets up the desktop Host's own environment before the agent is placed", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const order: string[] = []
    const placeAgentRun = jest.fn(async () => {
      order.push("place")
      return { kind: "off" as const }
    })
    const setUpEnvironment = jest.fn(
      async (_input: HostTurnSetupInput): Promise<HostTurnSetupResult> => {
        order.push("setup")
        return { ok: true }
      }
    )
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().sessions.put({
        id: "chat-setup",
        title: "Setup",
        projectId: "proj-setup",
        executionContext: {
          location: "local",
          projectId: "proj-setup",
          projectRoot: "/host/repo",
          environment: { kind: "environment", environmentId: "env-setup" },
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
        },
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await getDb().projectEnvironments.put({
        id: "env-setup",
        projectId: "proj-setup",
        isEnabled: true,
      } as never)
      const controller = new AbortController()
      const input = {
        agentId: "eac_1",
        chatSessionId: "chat-setup",
        manager: h.manager,
        workingDirectory: "/host/wt",
        projectPath: "/host/repo",
        executionRunId: "personal-run",
        ownerTurn: true,
        signal: controller.signal,
      }
      const overrides = {
        isHeadless: () => false,
        placeAgentRun: placeAgentRun as never,
        agentNeedsRespawn: (() => false) as never,
        setUpEnvironment,
      }
      await defaultPrepareRemoteExecution(input, overrides)
      expect(order).toEqual(["setup", "place"])
      expect(setUpEnvironment).toHaveBeenCalledWith({
        session: expect.objectContaining({ id: "chat-setup" }),
        executionRoot: "/host/wt",
        executionRunId: "personal-run",
        owner: true,
        signal: controller.signal,
      })

      // Unless the Host verified the owner, the setup is asked for as a member.
      const { ownerTurn: _owner, ...unverified } = input
      await defaultPrepareRemoteExecution(unverified, overrides)
      expect(setUpEnvironment.mock.lastCall?.[0].owner).toBe(false)

      // A failed setup ends the turn with the Host's reason; nothing starts.
      placeAgentRun.mockClear()
      setUpEnvironment.mockResolvedValueOnce({
        ok: false,
        code: "environment_setup_failed",
        message: "Project environment setup exited with code 1",
      })
      await expect(defaultPrepareRemoteExecution(input, overrides)).rejects.toMatchObject({
        code: "environment_setup_failed",
        message: "Project environment setup exited with code 1",
      })

      // Stopped while it ran: whatever the setup reports, nothing starts.
      setUpEnvironment.mockImplementationOnce(async () => {
        controller.abort()
        return { ok: true }
      })
      await expect(defaultPrepareRemoteExecution(input, overrides)).rejects.toThrow()
      expect(placeAgentRun).not.toHaveBeenCalled()
    } finally {
      await fixture.dispose()
    }
  })

  it("hands the preparation the run, its caller's standing and its stop signal", async () => {
    const prepareExecution = jest.fn(
      async (_input: { ownerTurn?: boolean; signal?: AbortSignal }) => ({ captureAvailable: true })
    )
    const undo = __setRemoteRunDepsForTests({ placeRun: async () => ({}), prepareExecution })
    try {
      await startRemoteExternalRun({
        runId: "run-owner",
        chatSessionId: "chat-owner",
        stamp: STAMP,
        prompt: "hi",
        ownerTurn: true,
      })
      expect(prepareExecution).toHaveBeenCalledWith(
        expect.objectContaining({ executionRunId: "personal-run", ownerTurn: true })
      )
      const { signal } = prepareExecution.mock.calls[0]![0]
      expect(signal?.aborted).toBe(false)
      await cancelRemoteExternalRun("run-owner")
      expect(signal?.aborted).toBe(true)
      h.fail("aborted")
      await flush()

      await startRemoteExternalRun({
        runId: "run-unverified",
        chatSessionId: "chat-owner",
        stamp: STAMP,
        prompt: "hi",
      })
      expect(prepareExecution.mock.lastCall?.[0].ownerTurn).toBe(false)
    } finally {
      undo()
    }
  })
})

describe("approval push, reopen runStatus query, and Host restart ownership recovery (F3, F8, F9)", () => {
  it("triggers device-scoped needs-input push and exposes pending decisions via runStatus query (F3)", async () => {
    const pushed: Array<{
      sessionId: string
      decisionId: string
      deviceId?: string
      runId?: string
    }> = []
    const undo = __setRemoteRunDepsForTests({
      notifyNeedsInput: async (payload) => {
        pushed.push(payload)
      },
    })
    try {
      await startRemoteExternalRun({
        runId: "run-push",
        chatSessionId: "chat-push",
        stamp: STAMP,
        prompt: "hi",
        callerDeviceId: "phone",
      })
      h.emit(
        evt({
          type: "permission_request",
          sessionId: "ext-push",
          request: {
            id: "perm-1",
            requestId: "perm-1",
            title: "Run tests",
            kind: "execute",
            toolInfo: { id: "perm-1", name: "bash", category: "execute" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        } as never)
      )
      await flush()

      expect(pushed).toEqual([
        {
          sessionId: "chat-push",
          decisionId: "run-push:perm-1",
          deviceId: "phone",
          runId: "run-push",
        },
      ])

      h.emit(evt({ type: "message_delta", delta: { type: "text", text: "prefix" } } as never))
      await flush()
      // Owner device sees running run and pending decision payload via runStatus query.
      const ownerView = (
        await executeRemoteSessionOperation(
          {
            requestId: "q-1",
            chatSessionId: "chat-push",
            externalSessionId: "run-push",
            stamp: STAMP,
            callerDeviceId: "phone",
            action: { operation: "runStatus", runId: "run-push" },
          },
          true
        )
      ).value as ReturnType<typeof inspectRemoteExternalRuns>
      expect(ownerView.run).toMatchObject({
        runId: "run-push",
        state: "running",
        externalSessionId: "ext-push",
      })
      expect(ownerView.run?.finalResponse).toBe("prefix")
      expect(ownerView.pendingDecisions).toHaveLength(1)
      expect(ownerView.pendingDecisions[0]).toMatchObject({
        decisionId: "run-push:perm-1",
        kind: "permission",
        responseRequestId: "perm-1",
      })

      // Another device must not see this caller's run or pending decision.
      const foreignView = inspectRemoteExternalRuns({
        chatSessionId: "chat-push",
        runId: "run-push",
        callerDeviceId: "other-phone",
      })
      expect(foreignView.run?.state).toBe("unknown")
      expect(foreignView.activeRuns).toEqual([])
      expect(foreignView.pendingDecisions).toEqual([])

      // After settlement, runStatus reports the authoritative terminal state (F9).
      h.finish()
      await flush()
      const settledView = inspectRemoteExternalRuns({
        chatSessionId: "chat-push",
        runId: "run-push",
        callerDeviceId: "phone",
      })
      expect(settledView.run).toMatchObject({
        runId: "run-push",
        state: "completed",
      })
      expect(settledView.activeRuns).toEqual([])
      expect(settledView.pendingDecisions).toEqual([])
    } finally {
      undo()
    }
  })

  it("recovers durable native session ownership from db.sessions after a Host restart while blocking foreign devices (F8)", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const undo = __setRemoteRunDepsForTests({
      persistSessionOwner: defaultPersistSessionOwner,
      loadSessionOwner: defaultLoadSessionOwner,
      forgetPersistedSessionOwner: defaultForgetPersistedSessionOwner,
    })
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().sessions.put({
        id: "chat-restart",
        title: "Restart test",
        createdAt: 1,
        updatedAt: 1,
      } as never)

      // First turn establishes native session ownership and persists it durably.
      await startRemoteExternalRun({
        runId: "run-before-restart",
        chatSessionId: "chat-restart",
        stamp: STAMP,
        prompt: "step 1",
        callerDeviceId: "phone",
      })
      h.emit(evt({ type: "session_start", sessionId: "native-survives" }))
      h.finish({ sessionId: "native-survives" })
      for (let i = 0; i < 20; i++) {
        if (await defaultLoadSessionOwner("eac_1", "native-survives", "chat-restart")) break
        await new Promise((r) => setTimeout(r, 5))
      }
      expect(await defaultLoadSessionOwner("eac_1", "native-survives", "chat-restart")).toEqual(
        expect.objectContaining({
          agentId: "eac_1",
          sessionId: "native-survives",
          chatSessionId: "chat-restart",
          revision: STAMP.revision,
        })
      )
      undo()

      // Simulate Host restart: wipe all in-memory maps while Dexie stays intact.
      __resetRemoteRunStateForTests()
      setup()
      const undo2 = __setRemoteRunDepsForTests({
        persistSessionOwner: defaultPersistSessionOwner,
        loadSessionOwner: defaultLoadSessionOwner,
        forgetPersistedSessionOwner: defaultForgetPersistedSessionOwner,
      })
      try {
        // Rightful device can resume the native session after Host restart
        // (even under a newer config revision, refreshing persisted revision).
        const nextStamp = { ...STAMP, revision: "eacr_2" }
        await startRemoteExternalRun({
          runId: "run-after-restart",
          chatSessionId: "chat-restart",
          stamp: nextStamp,
          prompt: "step 2",
          externalSessionId: "native-survives",
          callerDeviceId: "phone",
        })
        for (let i = 0; i < 20 && h.manager.executed.length === 0; i++) {
          await new Promise((r) => setTimeout(r, 5))
        }
        expect(h.manager.executed).toHaveLength(1)
        expect(h.manager.executed[0]).toMatchObject({ sessionId: "native-survives" })
        h.finish({ sessionId: "native-survives" })
        await flush()
        for (let i = 0; i < 20; i++) {
          const loaded = await defaultLoadSessionOwner("eac_1", "native-survives", "chat-restart")
          if (loaded?.revision === "eacr_2") break
          await new Promise((r) => setTimeout(r, 5))
        }
        expect(
          (await defaultLoadSessionOwner("eac_1", "native-survives", "chat-restart"))?.revision
        ).toBe("eacr_2")

        // The migration holds for what follows the turn too: the next session
        // operation is checked against the revision the turn ran on.
        h.manager.getSession = jest.fn(() => ({ id: "native-survives" })) as never
        const snapshot = (stamp: typeof STAMP) =>
          executeRemoteSessionOperation(
            {
              stamp,
              chatSessionId: "chat-restart",
              externalSessionId: "native-survives",
              requestId: "snapshot",
              callerDeviceId: "phone",
              action: { operation: "snapshot" },
            },
            true
          )
        await expect(snapshot(nextStamp)).resolves.toEqual({ value: { id: "native-survives" } })
        await expect(snapshot(STAMP)).rejects.toThrow(/different configuration revision/)

        // A different device is STILL rejected even after Host restart.
        await startRemoteExternalRun({
          runId: "run-hijack",
          chatSessionId: "chat-restart",
          stamp: nextStamp,
          prompt: "steal",
          externalSessionId: "native-survives",
          callerDeviceId: "attacker",
        })
        for (
          let i = 0;
          i < 20 && !h.frames.some((f) => f.runId === "run-hijack" && f.terminal);
          i++
        ) {
          await new Promise((r) => setTimeout(r, 5))
        }
        const terminal = h.frames.find((f) => f.runId === "run-hijack" && f.terminal)
        expect(terminal).toMatchObject({
          terminal: "failed",
          error: expect.stringMatching(/does not belong/),
        })
      } finally {
        undo2()
      }
    } finally {
      await fixture.dispose()
    }
  })

  it("wakes the session of the last turn after switching back to an earlier one", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    let clock = 1_000
    __setRemoteRunDepsForTests({
      now: () => clock,
      persistSessionOwner: defaultPersistSessionOwner,
      loadSessionOwner: defaultLoadSessionOwner,
    })
    try {
      const { getDb } = await import("@/lib/db/schema")
      const { resolveHostSessionRuntime } =
        await import("@/lib/background-tasks/host-session-runtime")
      await getDb().sessions.put({ id: "chat-1", title: "Chat", createdAt: 1, updatedAt: 1 })
      const settled = () => new Promise((resolve) => setTimeout(resolve, 20))
      const turn = async (sessionId: string, resume: boolean) => {
        clock += 1_000
        await startRemoteExternalRun({
          runId: `run-${clock}`,
          chatSessionId: "chat-1",
          stamp: STAMP,
          prompt: "go",
          callerDeviceId: "phone",
          ...(resume ? { externalSessionId: sessionId } : {}),
        })
        await settled()
        h.emit(evt({ type: "session_start", sessionId }))
        h.finish({ success: true, sessionId })
        await settled()
      }
      const woken = async () =>
        resolveHostSessionRuntime((await getDb().sessions.get("chat-1"))! as never, {
          sessionRuntimeRef: () => ({ kind: "builtin", engine: "claude-agent-sdk" }),
          hasLocalExternalAgent: () => false,
          getHostConfig: async (id) => ({ id, revision: "eacr_1", lifecycleGeneration: 1 }),
          latestBuiltinAssistantTimestamp: async () => undefined,
        })

      await turn("native-a", false)
      await turn("native-b", false)
      await expect(woken()).resolves.toMatchObject({ externalSessionId: "native-b" })
      await turn("native-a", true)
      await expect(woken()).resolves.toMatchObject({ externalSessionId: "native-a" })

      // The same after a restart, when the owner comes back from the row.
      __resetRemoteRunStateForTests()
      await turn("native-b", true)
      await expect(woken()).resolves.toMatchObject({ externalSessionId: "native-b" })
    } finally {
      await fixture.dispose()
    }
  })

  it("does not arm 120s auto-deny or needs-input push for non-blocking async_questions (F1)", async () => {
    const pushed: unknown[] = []
    const undo = __setRemoteRunDepsForTests({
      notifyNeedsInput: async (payload) => {
        pushed.push(payload)
      },
    })
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] })
    try {
      const runPromise = startRemoteExternalRunImpl({
        runId: "run-nonblock",
        chatSessionId: "chat-nb",
        stamp: STAMP,
        prompt: "hi",
        callerDeviceId: "phone",
      })
      await runPromise
      for (let i = 0; i < 20; i++) await Promise.resolve()

      h.emit(
        evt({
          type: "async_questions",
          sessionId: "codex-nb",
          requestId: "nb-1",
          questions: [{ id: "q", title: "Preference?" }],
        } as never)
      )
      await jest.advanceTimersByTimeAsync(DECISION_TIMEOUT_MS + 10_000)

      expect(pushed).toEqual([])
      expect(h.manager.permissions).toEqual([])
      // Still resolvable after 120s because Codex manages its own non-blocking expiry.
      await expect(
        resolveRemoteDecision({
          decisionId: remoteDecisionId("run-nonblock", "nb-1"),
          callerDeviceId: "phone",
          answers: { q: ["fast"] },
        })
      ).resolves.toEqual({ resolved: true })
    } finally {
      jest.useRealTimers()
      undo()
    }
  })

  it("does not disclose Host-local runs (no deviceId) to paired devices via inspectRemoteExternalRuns (F8)", async () => {
    await startRemoteExternalRun({
      runId: "run-host-local",
      chatSessionId: "chat-shared",
      stamp: STAMP,
      prompt: "local host run",
    })
    const pairedView = inspectRemoteExternalRuns({
      chatSessionId: "chat-shared",
      runId: "run-host-local",
      callerDeviceId: "phone",
    })
    expect(pairedView.run?.state).toBe("unknown")
    expect(pairedView.activeRuns).toEqual([])
    expect(pairedView.pendingDecisions).toEqual([])
  })

  it("clears stale placement and reconnects reused desktop agent when !projectId, and scopes workingDir precedence to handoff (F10, F13)", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().sessions.put({
        id: "chat-no-proj",
        title: "General chat",
        createdAt: 1,
        updatedAt: 1,
      } as never)

      const reconnect = jest.fn(async () => undefined)
      await defaultPrepareRemoteExecution(
        {
          agentId: "eac_1",
          chatSessionId: "chat-no-proj",
          manager: {
            ...h.manager,
            getAgent: () => ({ connectionStatus: "connected" }),
            reconnect,
          },
        },
        {
          isHeadless: () => false,
          agentNeedsRespawn: () => true,
        }
      )
      expect(reconnect).toHaveBeenCalledWith("eac_1")

      // Non-handoff session prefers executionContext over legacy session.workingDir.
      await getDb().projects.put({
        id: "proj-legacy",
        name: "Legacy",
        roots: [
          { id: "r1", path: "/host/root-1", isPrimary: true },
          { id: "r2", path: "/host/root-2", isPrimary: false },
        ],
        createdAt: 1,
        updatedAt: 1,
      } as never)
      await getDb().sessions.put({
        id: "chat-non-handoff",
        title: "Non-handoff",
        projectId: "proj-legacy",
        workingDir: "/stale/legacy/dir",
        executionContext: {
          location: "managedWorktree",
          projectId: "proj-legacy",
          projectRoot: "/host/root-2",
          rootId: "r2",
          taskWorkspace: { taskId: "t", workspaceKey: "k" },
        },
        createdAt: 1,
        updatedAt: 1,
      } as never)
      const nonHandoff = await defaultPlaceRemoteRun(
        { agentId: "eac_1", chatSessionId: "chat-non-handoff", manager: h.manager },
        { hostWorkingDirectory: async ({ cwd }) => cwd }
      )
      expect(nonHandoff.workingDirectory).toBe("/host/root-2")
    } finally {
      await fixture.dispose()
    }
  })

  it("invokes prepareExecution unconditionally on paired desktop Hosts even when projectId and workingDirectory are absent (F10)", async () => {
    const prepareExecution = jest.fn(async () => ({ captureAvailable: true }))
    const undo = __setRemoteRunDepsForTests({
      placeRun: async () => ({}),
      prepareExecution,
    })
    try {
      await startRemoteExternalRun({
        runId: "run-no-proj-desktop",
        chatSessionId: "chat-no-proj-desktop",
        stamp: STAMP,
        prompt: "hi",
      })
      expect(prepareExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "eac_1",
          chatSessionId: "chat-no-proj-desktop",
        })
      )
    } finally {
      undo()
    }
  })
})

describe("audit regressions: A2, A7, A8, and F2 durable outcome recovery", () => {
  it("A2: passes failed and cancelled outcomes to personalRun.finish instead of completed", async () => {
    const outcomes: Array<string | undefined> = []
    const undo = __setRemoteRunDepsForTests({
      beginPersonalRun: async () => ({
        executionRunId: "personal-run",
        context: { personalSources: [] },
        finish: async (outcome?: "completed" | "failed" | "cancelled") => {
          outcomes.push(outcome)
        },
      }),
    })
    try {
      await startRemoteExternalRun({
        runId: "a2-fail",
        chatSessionId: "chat-a2",
        stamp: STAMP,
        prompt: "fail me",
      })
      h.fail("boom")
      await flush()

      await startRemoteExternalRun({
        runId: "a2-cancel",
        chatSessionId: "chat-a2",
        stamp: STAMP,
        prompt: "cancel me",
      })
      await cancelRemoteExternalRun("a2-cancel")
      h.fail("aborted")
      await flush()

      expect(outcomes).toEqual(["failed", "cancelled"])
    } finally {
      undo()
    }
  })

  it("A7: rejects concurrent startRemoteExternalRun with the same runId before admission resolves", async () => {
    let resolveAdmit!: (v: {
      ok: true
      run: {
        runId: string
        record: ExternalAgentConfigRecord
        config: ExternalAgentConfigRecord["config"]
      }
    }) => void
    const undo = __setRemoteRunDepsForTests({
      admit: () =>
        new Promise((resolve) => {
          resolveAdmit = resolve
        }),
    })
    try {
      const first = startRemoteExternalRunImpl({
        runId: "a7-dup",
        chatSessionId: "chat-a7",
        stamp: STAMP,
        prompt: "first",
      })
      expect(isRemoteExternalRunActive("a7-dup")).toBe(true)
      expect(countActiveRemoteExternalRuns()).toBe(1)

      await expect(
        startRemoteExternalRunImpl({
          runId: "a7-dup",
          chatSessionId: "chat-a7",
          stamp: STAMP,
          prompt: "second",
        })
      ).rejects.toThrow(/already active with a different request/)

      const rec = record()
      resolveAdmit({
        ok: true,
        run: {
          runId: "a7-dup",
          record: rec,
          config: rec.config,
        },
      })
      const started = await first
      expect(started.started).toBe(true)
      for (let tick = 0; tick < 20; tick++) await Promise.resolve()
      h.finish()
      await flush()
      expect(countActiveRemoteExternalRuns()).toBe(0)
    } finally {
      undo()
    }
  })

  describe("one runId, one execution", () => {
    const request = {
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "deploy",
      callerDeviceId: "phone",
    }
    const receipt = { started: true, runId: "run-1", agentId: "eac_1" }

    it("answers the same request with the receipt it already gave, live or ended", async () => {
      const [first, second] = await Promise.all([
        startRemoteExternalRun(request),
        startRemoteExternalRun(request),
      ])
      expect([first, second]).toEqual([receipt, receipt])
      await expect(startRemoteExternalRun(request)).resolves.toEqual(receipt)
      h.emit(evt({ type: "message_delta", delta: { type: "text", text: "ok" } } as never))
      h.finish({ success: true, finalResponse: "deployed" })
      await flush()
      const ending = h.frames.at(-1)
      expect(ending).toMatchObject({ terminal: "completed", finalResponse: "deployed" })

      await expect(startRemoteExternalRun(request)).resolves.toEqual(receipt)
      // Its sender may have lost the ending, so it is sent again unchanged.
      expect(h.frames.at(-1)).toEqual(ending)
      expect(h.frames.filter((frame) => frame.terminal)).toHaveLength(2)
      expect(h.manager.executed).toHaveLength(1)
    })

    it("refuses the id with any other request, also once the run has ended", async () => {
      await startRemoteExternalRun(request)
      h.fail("quota exceeded")
      await flush()
      const sent = h.frames.length
      for (const other of [
        { ...request, prompt: "deploy again" },
        { ...request, callerDeviceId: "tablet" },
        { ...request, cogniaModel: null },
      ]) {
        await expect(startRemoteExternalRun(other)).rejects.toThrow(
          /already ran with a different request/
        )
      }
      expect(h.manager.executed).toHaveLength(1)
      expect(h.frames).toHaveLength(sent)
    })

    it("lets a request that never started be sent again under its id", async () => {
      const undo = __setRemoteRunDepsForTests({
        admit: async () => ({ ok: false, refusal: { kind: "missing" } }) as never,
      })
      await expect(startRemoteExternalRun(request)).resolves.toMatchObject({ started: false })
      undo()
      await expect(startRemoteExternalRun(request)).resolves.toEqual(receipt)
      expect(h.manager.executed).toHaveLength(1)
    })

    it("remembers both across a Host restart", async () => {
      const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
      await fixture.initialize()
      __setRemoteRunDepsForTests({
        persistRunOutcome: defaultPersistRunOutcome,
        loadPersistedRunOutcome: defaultLoadPersistedRunOutcome,
      })
      try {
        const { getDb } = await import("@/lib/db/schema")
        await getDb().sessions.put({ id: "chat-1", title: "Chat", createdAt: 1, updatedAt: 1 })
        await startRemoteExternalRun(request)
        await flush()
        expect(h.manager.executed).toHaveLength(1)
        __resetRemoteRunStateForTests()
        const interrupted = h.frames.length
        // Cut off mid-run: what it did is unknown, so it is neither run again
        // nor given an ending. The client's status query says so.
        await expect(startRemoteExternalRun(request)).resolves.toEqual(receipt)
        expect(h.frames).toHaveLength(interrupted)

        const ended = { ...request, runId: "run-2" }
        await startRemoteExternalRun(ended)
        await flush()
        h.finish({ success: true, finalResponse: "deployed", sessionId: "native-1" })
        // The database decides how many ticks the settlement takes.
        for (let tick = 0; tick < 200 && !h.frames.at(-1)?.terminal; tick += 1) await flush()
        const ending = h.frames.at(-1)
        expect(ending).toMatchObject({ runId: "run-2", terminal: "completed" })
        __resetRemoteRunStateForTests()
        h.frames.length = 0
        await expect(startRemoteExternalRun(ended)).resolves.toEqual({ ...receipt, runId: "run-2" })
        expect(h.frames).toEqual([ending])
        await expect(startRemoteExternalRun({ ...ended, prompt: "other" })).rejects.toThrow(
          /already ran with a different request/
        )
        expect(h.manager.executed).toHaveLength(2)
      } finally {
        await fixture.dispose()
      }
    })
  })

  it("A8: releases the admitted config revision lease if getManager rejects before mount", async () => {
    const undo = __setRemoteRunDepsForTests({
      getManager: async () => {
        throw new Error("manager boot failed")
      },
    })
    try {
      await expect(
        startRemoteExternalRunImpl({
          runId: "a8-leak",
          chatSessionId: "chat-a8",
          stamp: STAMP,
          prompt: "hello",
        })
      ).rejects.toThrow("manager boot failed")
      expect(h.released).toContain("a8-leak")
      expect(isRemoteExternalRunActive("a8-leak")).toBe(false)
    } finally {
      undo()
    }
  })

  it("flags a clipped result and bounds all responses in a session together", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().sessions.put({ id: "durable", title: "Test", createdAt: 1, updatedAt: 1 })
      const entry = { chatSessionId: "durable", agentId: "a", state: "completed" as const, seq: 1 }
      await defaultPersistRunOutcome({ ...entry, runId: "old", settledAt: 1, finalResponse: "old" })
      await defaultPersistRunOutcome({
        ...entry,
        runId: "big",
        settledAt: 2,
        finalResponse: "a".repeat(2_000_000),
      })
      const stored = await defaultLoadPersistedRunOutcome("durable", "big")
      expect(stored?.finalResponse).toHaveLength(20 * 65_536)
      expect(stored).toHaveProperty("finalResponseTruncated", true)
      expect(await defaultLoadPersistedRunOutcome("durable", "old")).toBeNull()
    } finally {
      await fixture.dispose()
    }
  })

  it("returns an interrupted status only to the owner when the Host restarts mid-run", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const undo = __setRemoteRunDepsForTests({
      persistRunOutcome: defaultPersistRunOutcome,
      loadPersistedRunOutcome: defaultLoadPersistedRunOutcome,
    })
    try {
      const { getDb } = await import("@/lib/db/schema")
      const chatSessionId = "interrupted"
      const runId = "run-interrupted"
      await getDb().sessions.put({
        id: chatSessionId,
        title: "Interrupted",
        createdAt: 1,
        updatedAt: 1,
      })
      const status = async (callerDeviceId: string) =>
        (
          await executeRemoteSessionOperation(
            {
              chatSessionId,
              requestId: "check",
              externalSessionId: "pending",
              stamp: STAMP,
              callerDeviceId,
              action: { operation: "runStatus", runId },
            },
            true
          )
        ).value
      await startRemoteExternalRun({
        chatSessionId,
        runId,
        stamp: STAMP,
        prompt: "hello",
        callerDeviceId: "phone",
      })
      expect(await status("phone")).toMatchObject({ run: { state: "running" } })
      __resetRemoteRunStateForTests()
      const result = await status("phone")
      expect(result).toMatchObject({
        run: { state: "unknown", error: "external_agent_run_interrupted" },
        pendingDecisions: [],
      })
      expect(result).not.toHaveProperty("run.settledAt")
      expect(await status("other")).not.toHaveProperty("run.error")
    } finally {
      undo()
      await fixture.dispose()
    }
  })

  it("F2: persists settled outcome and finalResponse across Host restart for runStatus queries", async () => {
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const undo = __setRemoteRunDepsForTests({
      persistRunOutcome: defaultPersistRunOutcome,
      loadPersistedRunOutcome: defaultLoadPersistedRunOutcome,
    })
    try {
      const { getDb } = await import("@/lib/db/schema")
      await getDb().sessions.put({
        id: "chat-f2",
        title: "F2 restart recovery",
        createdAt: 1,
        updatedAt: 1,
      } as never)

      await startRemoteExternalRun({
        runId: "run-f2-durable",
        chatSessionId: "chat-f2",
        stamp: STAMP,
        prompt: "summarize",
        callerDeviceId: "phone-f2",
      })
      expect(await defaultLoadPersistedRunOutcome("chat-f2", "run-f2-durable")).toMatchObject({
        state: "unknown",
        error: "external_agent_run_interrupted",
        deviceId: "phone-f2",
      })
      const answer = "a".repeat(70_000) + "Recovered answer after restart"
      h.finish({
        sessionId: "ext-f2",
        finalResponse: answer,
        tokenUsage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
      })
      await flush()

      // Simulate Host restart: wipe all in-memory run maps & recentRunOutcomes.
      __resetRemoteRunStateForTests()
      setup()
      const undo2 = __setRemoteRunDepsForTests({
        persistRunOutcome: defaultPersistRunOutcome,
        loadPersistedRunOutcome: defaultLoadPersistedRunOutcome,
      })
      try {
        const res = await executeRemoteSessionOperation(
          {
            requestId: "req-f2-1",
            chatSessionId: "chat-f2",
            externalSessionId: "ext-f2",
            stamp: STAMP,
            callerDeviceId: "phone-f2",
            action: { operation: "runStatus", runId: "run-f2-durable" },
          },
          true
        )
        expect(res.value).toMatchObject({
          run: {
            runId: "run-f2-durable",
            state: "completed",
            externalSessionId: "ext-f2",
            finalResponse: answer,
            tokenUsage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
          },
        })

        // Another device must NOT see this device's persisted outcome.
        const foreign = await executeRemoteSessionOperation(
          {
            requestId: "req-f2-2",
            chatSessionId: "chat-f2",
            externalSessionId: "ext-f2",
            stamp: STAMP,
            callerDeviceId: "other-device",
            action: { operation: "runStatus", runId: "run-f2-durable" },
          },
          true
        )
        expect(foreign.value).toMatchObject({
          run: { runId: "run-f2-durable", state: "unknown" },
        })
      } finally {
        undo2()
      }
    } finally {
      undo()
      await fixture.dispose()
    }
  })

  it("R-07: keeps runStatus as running instead of unknown while workspace.settle is in flight", async () => {
    let releaseWorkspace!: () => void
    let notifySettling!: () => void
    const settleStarted = new Promise<void>((resolve) => {
      notifySettling = resolve
    })
    const undo = __setRemoteRunDepsForTests({
      openWorkspace: async () => ({
        workingDirectory: "/tmp/ws",
        runs: [],
        settle: async () => {
          notifySettling()
          await new Promise<void>((resolve) => {
            releaseWorkspace = resolve
          })
          return []
        },
      }),
      placeRun: async () => ({ workingDirectory: "/tmp/ws" }),
    })
    try {
      await startRemoteExternalRun({
        runId: "r07-settling",
        chatSessionId: "chat-r07",
        stamp: STAMP,
        prompt: "build",
        callerDeviceId: "phone-r07",
      })
      h.finish({ finalResponse: "built ok" })
      await settleStarted

      // During workspace.settle(), runStatus must still report `running`, never `unknown`.
      const during = inspectRemoteExternalRuns({
        chatSessionId: "chat-r07",
        runId: "r07-settling",
        callerDeviceId: "phone-r07",
      })
      expect(during.run?.state).toBe("running")

      releaseWorkspace()
      await flush()

      const after = inspectRemoteExternalRuns({
        chatSessionId: "chat-r07",
        runId: "r07-settling",
        callerDeviceId: "phone-r07",
      })
      expect(after.run?.state).toBe("completed")
      expect(after.run?.finalResponse).toBe("built ok")
    } finally {
      undo()
    }
  })

  it("R-08: cancelRemoteExternalRun honours cancellation while startRemoteExternalRun is still in startingRuns", async () => {
    let resolveAdmit!: (v: Awaited<ReturnType<RemoteRunDeps["admit"]>>) => void
    const undo = __setRemoteRunDepsForTests({
      admit: () =>
        new Promise((resolve) => {
          resolveAdmit = resolve
        }),
    })
    try {
      const startPromise = startRemoteExternalRunImpl({
        runId: "r08-starting-cancel",
        chatSessionId: "chat-r08",
        stamp: STAMP,
        prompt: "slow admit",
        callerDeviceId: "phone-r08",
      })
      expect(isRemoteExternalRunActive("r08-starting-cancel")).toBe(true)

      // Foreign device cannot cancel it.
      await expect(cancelRemoteExternalRun("r08-starting-cancel", "other-phone")).resolves.toBe(
        "unconfirmed"
      )
      // Owning device cancels while still in `startingRuns`.
      await expect(cancelRemoteExternalRun("r08-starting-cancel", "phone-r08")).resolves.toBe(
        "requested"
      )

      const rec = record()
      resolveAdmit({
        ok: true,
        run: { runId: "r08-starting-cancel", record: rec, config: rec.config },
      })
      const started = await startPromise
      expect(started.started).toBe(false)
      expect(h.released).toContain("r08-starting-cancel")
      expect(isRemoteExternalRunActive("r08-starting-cancel")).toBe(false)
      expect(
        inspectRemoteExternalRuns({
          chatSessionId: "chat-r08",
          runId: "r08-starting-cancel",
          callerDeviceId: "phone-r08",
        }).run?.state
      ).toBe("cancelled")
    } finally {
      undo()
    }
  })

  it("bounds a cancelled partial response and prefers the manager's settled answer", async () => {
    const request = {
      chatSessionId: "chat-partial",
      stamp: STAMP,
      prompt: "stream",
      callerDeviceId: "phone",
    }
    for (const runId of ["cancelled", "completed"]) {
      await startRemoteExternalRun({ ...request, runId })
      h.emit({
        type: "content_block_start",
        timestamp: new Date(),
        role: "assistant",
        block: { type: "text", text: "prefix" },
      })
      h.emit({
        type: "message_delta",
        timestamp: new Date(),
        delta: { type: "text", text: "x".repeat(20 * 65_536) },
      })
      if (runId === "cancelled") await cancelRemoteExternalRun(runId, request.callerDeviceId)
      h.finish(runId === "cancelled" ? undefined : { finalResponse: "settled" })
      await flush()
      const { run } = inspectRemoteExternalRuns({ ...request, runId })
      expect(run?.state).toBe(runId)
      expect(run?.finalResponseTruncated).toBe(runId === "cancelled" ? true : undefined)
      expect(run?.finalResponse).toBe(
        runId === "cancelled" ? "prefix" + "x".repeat(20 * 65_536 - 6) : "settled"
      )
    }
  })

  it("P2-4: preserves streamed text deltas into finalResponse when a run fails mid-turn", async () => {
    await startRemoteExternalRun({
      runId: "p2-4-partial",
      chatSessionId: "chat-p2-4",
      stamp: STAMP,
      prompt: "stream",
      callerDeviceId: "phone-p2-4",
    })
    const base = { sessionId: "ext-p2-4", timestamp: new Date() }
    h.emit({ ...base, type: "message_delta", delta: { type: "text", text: "partial " } })
    h.emit({ ...base, type: "message_delta", delta: { type: "thinking", text: "reasoning" } })
    h.emit({
      ...base,
      type: "content_block_delta",
      role: "user",
      block: { type: "text", text: "user echo" },
    })
    h.emit({
      ...base,
      type: "content_block_delta",
      channel: "thought",
      block: { type: "text", text: "thought" },
    })
    h.emit({
      ...base,
      type: "content_block_delta",
      role: "assistant",
      block: { type: "text", text: "answer" },
    })
    h.fail("boom mid-stream")
    await flush()

    const view = inspectRemoteExternalRuns({
      chatSessionId: "chat-p2-4",
      runId: "p2-4-partial",
      callerDeviceId: "phone-p2-4",
    })
    expect(view.run).toMatchObject({
      state: "failed",
      finalResponse: "partial answer",
    })
  })

  it("starts the Tool Host under the Host's execution run, not the client's id", async () => {
    const startHostToolHost = jest.fn(async () => null)
    setup({ startHostToolHost })
    await startRemoteExternalRun({
      runId: "client-run",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    expect(startHostToolHost).toHaveBeenCalledWith(
      expect.objectContaining({ executionRunId: "personal-run" })
    )
    // No bridge for this agent is not a failure, so nothing is reported.
    expect(h.frames).toEqual([])
  })

  it("says so when the turn runs without Cognia's tools because the Tool Host failed", async () => {
    setup({
      startHostToolHost: async () => {
        throw new Error("EADDRINUSE 127.0.0.1:4100")
      },
    })
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await flush()
    expect(h.manager.executed).toHaveLength(1)
    expect(h.frames).toMatchObject([{ seq: 1, toolsUnavailable: true }])
    expect(JSON.stringify(h.frames)).not.toContain("EADDRINUSE")
  })

  describe("a session that was started with other tools", () => {
    const release = jest.fn(async () => undefined)
    const run = async (changed: boolean, externalSessionId?: string) => {
      const order: string[] = []
      setup({ startHostToolHost: async () => ({ mcpServers: [], changed, release }) })
      const execute = h.manager.execute.bind(h.manager)
      h.manager.execute = ((...args: Parameters<typeof execute>) => {
        order.push("execute")
        return execute(...args)
      }) as typeof execute
      h.manager.resolveConversationSessionId = () => "native-1"
      h.manager.getSession = ((_agent: string, id: string) =>
        id === "gone" ? undefined : { id }) as never
      h.manager.closeSession = (async (_agent: string, id: string) => {
        order.push(`close ${id}`)
      }) as never
      __setRemoteRunDepsForTests({
        loadSessionOwner: async (agentId, sessionId, chatSessionId) => ({
          agentId,
          sessionId,
          chatSessionId,
          revision: STAMP.revision,
        }),
      })
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
        ...(externalSessionId ? { externalSessionId } : {}),
      })
      await flush()
      return order
    }

    it("ends before the turn, so the agent takes the address that answers", async () => {
      await expect(run(true)).resolves.toEqual(["close native-1", "execute"])
      await expect(run(true, "native-2")).resolves.toEqual(["close native-2", "execute"])
      await expect(run(true, "gone")).resolves.toEqual(["execute"])
    })

    it("stays while the tools are the same", async () => {
      await expect(run(false)).resolves.toEqual(["execute"])
    })

    it("fails the turn and gives the tools back when it does not end", async () => {
      release.mockClear()
      setup({ startHostToolHost: async () => ({ mcpServers: [], changed: true, release }) })
      h.manager.resolveConversationSessionId = () => "native-1"
      h.manager.getSession = (() => ({})) as never
      h.manager.closeSession = async () => {
        throw new Error("close failed")
      }
      await startRemoteExternalRun({
        runId: "run-1",
        chatSessionId: "chat-1",
        stamp: STAMP,
        prompt: "hi",
      })
      await flush()
      expect(release).toHaveBeenCalledTimes(1)
      expect(h.manager.executed).toEqual([])
      expect(h.frames.at(-1)).toMatchObject({ terminal: "failed", error: "close failed" })
    })
  })

  it("does not start the agent when the run was stopped while its Tool Host was starting", async () => {
    let failStart!: (error: Error) => void
    setup({
      startHostToolHost: () =>
        new Promise((_resolve, reject) => {
          failStart = reject
        }),
    })
    await startRemoteExternalRun({
      runId: "run-1",
      chatSessionId: "chat-1",
      stamp: STAMP,
      prompt: "hi",
    })
    await cancelRemoteExternalRun("run-1")
    failStart(new Error("aborted"))
    await flush()
    expect(h.manager.executed).toEqual([])
    expect(h.frames).toMatchObject([{ terminal: "cancelled" }])
  })

  it("mounts Host-local MCP Tool Host servers onto manager.execute, routes permission asks, and releases them on settle", async () => {
    const closeToolHost = jest.fn(async () => undefined)
    let askHostPermission:
      | ((
          request: { requestId: string; toolName: string; input?: unknown },
          signal: AbortSignal
        ) => Promise<{ decision: string }>)
      | undefined
    setup({
      startHostToolHost: async (input) => {
        askHostPermission = input.askPermission as typeof askHostPermission
        return {
          mcpServers: [
            {
              type: "http",
              name: "cognia-plugin-tools",
              url: "http://127.0.0.1:4100/cognia-plugin-tools",
              headers: [{ name: "Authorization", value: "Bearer host-tok" }],
            },
            {
              type: "http",
              name: "github",
              url: "http://127.0.0.1:4100/mcp/github",
              headers: [{ name: "Authorization", value: "Bearer host-tok" }],
            },
          ],
          release: closeToolHost,
        }
      },
    })
    const started = await startRemoteExternalRun({
      runId: "host-mcp-run",
      chatSessionId: "chat-host-mcp",
      stamp: STAMP,
      prompt: "use github",
      callerDeviceId: "device-a",
    })
    expect(started).toMatchObject({ started: true })
    await flush()
    await flush()

    expect(h.manager.executed[0]).toMatchObject({
      context: {
        custom: {
          mcpServers: expect.arrayContaining([
            expect.objectContaining({ name: "cognia-plugin-tools" }),
            expect.objectContaining({ name: "github" }),
          ]),
        },
      },
    })

    const decisionPromise = askHostPermission!(
      { requestId: "th-req-1", toolName: "mcp__github__create_pr", input: { title: "fix" } },
      new AbortController().signal
    )
    await flush()
    expect(
      h.frames.find((frame) => frame.event.type === "permission_request")?.event
    ).toMatchObject({
      request: {
        title: "mcp__github__create_pr",
        toolInfo: { id: "th-req-1", name: "mcp__github__create_pr" },
      },
    })
    await resolveRemoteDecision({
      decisionId: remoteDecisionId("host-mcp-run", "th-req-1"),
      decision: "allow",
      callerDeviceId: "device-a",
    })
    await expect(decisionPromise).resolves.toEqual({ decision: "allow" })

    h.finish({ success: true, finalResponse: "done", sessionId: "ext-mcp" })
    await flush()
    expect(closeToolHost).toHaveBeenCalledTimes(1)
  })

  describe("a tool that asks the person", () => {
    const question: AskUserRequest = {
      header: "Release",
      context: "Two builds are ready.",
      question: "Which one ships?",
      options: [
        { value: "a", label: "Alpha", description: "The older one" },
        { value: "b", label: "Beta" },
      ],
      multiSelect: false,
      allowText: true,
    }

    const askFromTool = async (signal?: AbortSignal) => {
      let askUser!: (question: AskUserRequest, signal?: AbortSignal) => Promise<AskUserAnswer>
      setup({
        startHostToolHost: async (input) => {
          askUser = input.askUser
          return { mcpServers: [], release: async () => undefined }
        },
      })
      await startRemoteExternalRun({
        runId: "ask-run",
        chatSessionId: "chat-ask",
        stamp: STAMP,
        prompt: "ask me",
        callerDeviceId: "device-a",
      })
      await flush()
      await flush()
      const answer = askUser(question, signal)
      await flush()
      const event = h.frames.find((frame) => frame.event.type === "permission_request")!
        .event as ExternalAgentPermissionRequestEvent
      const decisionId = remoteDecisionId("ask-run", event.request.id)
      return { answer, event, decisionId }
    }

    it.each([
      ["a choice", { answer: "Beta" }, { selected: ["b"], text: "", cancelled: false }],
      [
        "words of their own",
        { answer: "Beta", answer__other: "neither" },
        { selected: [], text: "neither", cancelled: false },
      ],
    ])(
      "shows it as a form on the asking device and takes %s from there",
      async (_, filled, expected) => {
        const { answer, event, decisionId } = await askFromTool()
        const form = registerExternalUserInputPermission({
          agentId: "agent-1",
          chatSessionId: "chat-ask",
          event,
          remoteDecisionId: decisionId,
        })!
        expect(JSON.stringify(form.request)).toContain("Two builds are ready.")
        await expect(
          resolveRemoteDecision({ decisionId, answers: { answer: ["Beta"] }, callerDeviceId: "b" })
        ).resolves.toEqual({ resolved: false, reason: "wrong-device" })
        await resolveRemoteDecision({
          decisionId,
          answers: extractPermissionAnswersFromElicitation(form.permissionAnswerTarget!, filled),
          callerDeviceId: "device-a",
        })
        await expect(answer).resolves.toEqual(expected)
      }
    )

    it("tells the tool when the person declines", async () => {
      const { answer, decisionId } = await askFromTool()
      await resolveRemoteDecision({ decisionId, decision: "deny", callerDeviceId: "device-a" })
      await expect(answer).resolves.toMatchObject({ cancelled: true })
    })

    it("drops the question with the call that asked it", async () => {
      const call = new AbortController()
      const { answer, decisionId } = await askFromTool(call.signal)
      call.abort()
      await expect(answer).resolves.toMatchObject({ cancelled: true })
      await expect(
        resolveRemoteDecision({
          decisionId,
          answers: { answer: ["Beta"] },
          callerDeviceId: "device-a",
        })
      ).resolves.toEqual({ resolved: false, reason: "unknown" })
    })
  })
})
