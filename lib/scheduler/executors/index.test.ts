/**
 * @jest-environment jsdom
 *
 * Tests for scheduler/executors/index — the executor registry that wires
 * built-in chat/agent/skill/external-agent/script/plugin/backup/custom
 * handlers into the task scheduler. The chat-style runner is the bulk of the
 * surface here: it plumbs the same `resolveSendOptions` pipeline that the
 * interactive composer uses, with the payload's capability knobs passed in as
 * a grant, before handing off to `sendPrompt` (`lib/ai/agent/execution/sidecar-client.ts`).
 */

// Host gating goes through `lib/scheduler/host-support` → `lib/platform/detect`
// (`detectPlatform()` + the capability baseline); flip the platform between
// "tauri" and "web" to exercise the supported / unsupported branches, or set
// `platform` for a host `tauri` cannot describe (the headless brain).
// State lives inside the factory: `detectPlatform()` runs during module
// import (transport selection), before a top-level `let` would be initialised.
import "fake-indexeddb/auto"
import { schedulerDb, SchedulerDatabase } from "../scheduler-db"

jest.mock("@/lib/platform/detect", () => {
  const hostState: { tauri: boolean; platform?: string } = { tauri: true }
  return {
    ...jest.requireActual("@/lib/platform/detect"),
    __hostState: hostState,
    detectPlatform: () => hostState.platform ?? (hostState.tauri ? "tauri" : "web"),
    isTauri: () => hostState.tauri,
  }
})
import * as platformDetect from "@/lib/platform/detect"
import { BUILT_IN_EXECUTOR_TASK_TYPES } from "../executor-owners"
import { startExecutionClock } from "../execution-clock"

const hostState = (
  platformDetect as unknown as { __hostState: { tauri: boolean; platform?: string } }
).__hostState
jest.mock("@/lib/tauri", () => ({
  // Delegate to the detect mock's state so both modules agree at import time.
  isTauri: () =>
    (jest.requireMock("@/lib/platform/detect") as { isTauri: () => boolean }).isTauri(),
}))

const approveToolMock = jest.fn(async (..._args: unknown[]) => undefined)
const sendPromptMock = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const onClaudeMessageMock = jest.fn()
const interruptSessionMock = jest.fn(async (..._args: unknown[]) => undefined)
const closeSessionMock = jest.fn(async (..._args: unknown[]) => undefined)
const promptDeliveryMock = jest.fn()
const ensureSidecarReadyMock = jest.fn(async () => ({ ready: true }))
jest.mock("@/lib/native/local-runtime", () => ({
  ensureSidecarReady: () => ensureSidecarReadyMock(),
}))
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  // The order of `dispatchPrompt`: the caller's last step, the cancel check,
  // the boundary, the hand-over.
  sendPrompt: async (
    sessionId: string,
    prompt: string,
    options?: unknown,
    delivery?: {
      signal?: AbortSignal
      beforeDispatch?: () => Promise<void>
      onDispatch?: () => void
    }
  ) => {
    promptDeliveryMock(delivery)
    await delivery?.beforeDispatch?.()
    delivery?.signal?.throwIfAborted()
    delivery?.onDispatch?.()
    return sendPromptMock(sessionId, prompt, options)
  },
  closeSession: (...args: unknown[]) => closeSessionMock(...args),
  onClaudeMessage: (cb: (evt: unknown) => void) => onClaudeMessageMock(cb),
  interruptSession: (...args: unknown[]) => interruptSessionMock(...args),
  approveTool: (...args: unknown[]) => approveToolMock(...args),
}))

// The outbound policy is tested in `plan-tool-call.test.ts`; here it passes
// every ask to the task's responder, and the cases check what it is handed.
const answerWithOutboundPolicyMock = jest.fn(
  (request: unknown, _options: unknown, respond: (r: unknown) => unknown) => respond(request)
)
const recordOutboundShadowMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/policy/action-review/plan-tool-call", () => ({
  answerWithOutboundPolicy: (...args: [unknown, unknown, (r: unknown) => unknown]) =>
    answerWithOutboundPolicyMock(...args),
  recordOutboundShadowObservation: (...args: unknown[]) => recordOutboundShadowMock(...args),
}))

// Parking needs Dexie and the approval registry; the scheduler's part is how it
// answers the request with whatever the park decided (ADR-0224 A7).
const parkOutcomeMock = jest.fn(async (): Promise<Record<string, unknown>> => ({ kind: "expired" }))
const parkFinishMock = jest.fn(async (..._args: unknown[]) => undefined)
const createUnattendedParkMock = jest.fn((_options: Record<string, unknown>) => ({
  park: () => parkOutcomeMock(),
  finish: (...args: unknown[]) => parkFinishMock(...args),
  runId: () => null,
}))
jest.mock("@/lib/ai/agent/execution/permissions/unattended-park", () => ({
  createUnattendedPark: (options: Record<string, unknown>) => createUnattendedParkMock(options),
}))

const reviewSessionToolMock = jest.fn(async (..._args: unknown[]): Promise<unknown> => null)
jest.mock("@/lib/ai/agent/execution/permissions/session-review", () => ({
  reviewSessionTool: (...args: unknown[]) => reviewSessionToolMock(...args),
}))

const createSessionMock = jest.fn(async (input: unknown) => ({
  id: "session-created",
  ...((input as Record<string, unknown>) ?? {}),
}))
const getSessionMock = jest.fn(async (_id: string) => undefined as unknown)
jest.mock("@/lib/db/execution-runs", () => ({
  ...jest.requireActual("@/lib/db/execution-runs"),
  getExecutionRun: jest.fn(async () => undefined),
}))
const startToolExecutionRunMock = jest.fn(
  async (_sessionId: string | undefined, opts?: { runId?: string }) => ({
    id: opts?.runId ?? "tool-run-1",
  })
)
const finishToolExecutionRunMock = jest.fn(async (..._args: unknown[]) => undefined)
const bindToolExecutionRunSessionMock = jest.fn(async (..._args: unknown[]) => undefined)
const onCaptureEventMock = jest.fn(async (_event: unknown) => undefined)
const mockProducerRuns: unknown[] = []
jest.mock("@/lib/execution/sources/agent-turn", () => ({
  AgentRunEventProducer: class {
    constructor(runId: string) {
      mockProducerRuns.push(runId)
    }
    onCaptureEvent = (event: unknown) => onCaptureEventMock(event)
  },
}))
jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  startToolExecutionRun: (sessionId: string | undefined, opts?: { runId?: string }) =>
    startToolExecutionRunMock(sessionId, opts),
  finishToolExecutionRun: (...args: unknown[]) => finishToolExecutionRunMock(...args),
  bindToolExecutionRunSession: (...args: unknown[]) => bindToolExecutionRunSessionMock(...args),
}))
import { getExecutionRun } from "@/lib/db/execution-runs"
import { LOCAL_PERSON_RUN } from "@/lib/execution/acting-authority"
const recordConversationMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/db/sessions", () => ({
  createSession: (input: unknown) => createSessionMock(input),
  getSession: (id: string) => getSessionMock(id),
  recordSidecarConversation: (...args: unknown[]) => recordConversationMock(...args),
}))
const writeMessageMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/chat/upsert-message", () => ({
  upsertConversationMessage: (...args: unknown[]) => writeMessageMock(...args),
}))
const beginAgentTaskAttemptMock = jest.fn()
const placeAgentTaskAttemptMock = jest.fn()
const settleAgentTaskAttemptMock = jest.fn()
const getAgentTaskMock = jest.fn()
const getAgentTaskAttemptMock = jest.fn()
const withOwnCheckoutMock = jest.fn()
jest.mock("./conversation-checkout", () => ({
  ...jest.requireActual<object>("./conversation-checkout"),
  withOwnCheckout: (...args: unknown[]) => withOwnCheckoutMock(...args),
}))
const runExternalAttemptMock = jest.fn()
jest.mock("./external-attempt", () => ({
  runExternalAttempt: (...args: unknown[]) => runExternalAttemptMock(...args),
}))
jest.mock("@/lib/db/agent-tasks", () => ({
  getAgentTask: (...args: unknown[]) => getAgentTaskMock(...args),
  getAgentTaskAttempt: (...args: unknown[]) => getAgentTaskAttemptMock(...args),
  beginAgentTaskAttempt: (...args: unknown[]) => beginAgentTaskAttemptMock(...args),
  agentTaskAttemptRunId: (attemptId: string) => `execution:${attemptId}`,
  placeAgentTaskAttempt: (...args: unknown[]) => placeAgentTaskAttemptMock(...args),
  settleAgentTaskAttempt: (...args: unknown[]) => settleAgentTaskAttemptMock(...args),
}))

/**
 * The child-run launcher as a seam: it records what it was asked and drives
 * the caller's engine the way the real one does, under the run the turn names.
 */
const mockLaunchChildRun = jest.fn()
const mockChildOutcomes: unknown[] = []
jest.mock("@/lib/execution/launch-child-run", () => ({
  launchChildRun: (input: unknown) => mockLaunchChildRun(input),
}))
function launchChildRunDrivingTheEngine() {
  mockLaunchChildRun.mockImplementation(
    async (input: {
      childId: string
      turn: { runId: string }
      target: {
        engine: {
          run: (stop: AbortSignal, identity: { runId: string }) => Promise<unknown>
        }
      }
    }) => {
      const executionRunId = input.turn.runId
      const outcome = input.target.engine
        .run(new AbortController().signal, { runId: executionRunId })
        .then((settled) => {
          mockChildOutcomes.push(settled)
          return settled
        })
      return { started: true, childId: input.childId, executionRunId, outcome }
    }
  )
}

const settleTaskWorkspaceMock = jest.fn(async (..._args: unknown[]) => [])
const openWorkspaceBundleTurnLeaseMock = jest.fn()
jest.mock("@/lib/task-workspace/run-lease", () => ({
  openWorkspaceBundleTurnLease: (...args: unknown[]) => openWorkspaceBundleTurnLeaseMock(...args),
}))
const getWorkspaceBundleMock = jest.fn()
const acquireWorkspaceBundleMock = jest.fn()
// The call options, apart from the input, so the input assertions stay as
// they are: what carries the run's cancel to the host acquisition.
const acquireWorkspaceBundleOptionsMock = jest.fn()
jest.mock("@/lib/task-workspace/client", () => ({
  acquireWorkspaceBundle: (input: unknown, options?: unknown) => {
    acquireWorkspaceBundleOptionsMock(options)
    return acquireWorkspaceBundleMock(input)
  },
  getWorkspaceBundle: (bundleId: string) => getWorkspaceBundleMock(bundleId),
}))

const contextEnvironmentMock = jest.fn()
jest.mock("@/lib/db/project-environments", () => ({
  contextEnvironment: (context: unknown) => contextEnvironmentMock(context),
}))
const usesEnvironment = (environment: object) =>
  contextEnvironmentMock.mockResolvedValue({ kind: "environment", environment })
const executeProjectEnvironmentMock = jest.fn()
jest.mock("@/lib/project-environment/executor", () => ({
  executeProjectEnvironment: (input: unknown) => executeProjectEnvironmentMock(input),
}))

// The owning workspace a scheduled chat run resolves against. Read from Dexie,
// never from the UI store, so this is the only source a test needs to seed.
const getAllProjectsMock = jest.fn(async () => [] as unknown[])
jest.mock("@/lib/db/projects", () => ({
  getAllProjects: () => getAllProjectsMock(),
}))

const getSettingsMock = jest.fn(async () => ({
  id: "singleton",
  alwaysAllowTools: [],
  builtinTools: {
    fileExtras: true,
    git: true,
    process: false,
    environment: true,
    shellAdvanced: false,
  },
}))
const assertDesktopFreeMock = jest.fn(async (_task: unknown) => undefined)
jest.mock("@/lib/agent-tasks/desktop", () => ({
  assertDesktopFree: (task: unknown) => assertDesktopFreeMock(task),
}))
jest.mock("@/lib/db/project-scope", () => ({
  ...jest.requireActual("@/lib/db/project-scope"),
  resolveBackgroundProjectId: async () => "background",
}))
jest.mock("@/lib/db/settings", () => ({
  getSettings: () => getSettingsMock(),
}))

const listEnabledMcpServersMock = jest.fn(async (_scope?: unknown) => [] as unknown[])
const buildMcpServerMapMock = jest.fn(
  (rows: Array<{ id: string }>) =>
    Object.fromEntries(rows.map((r) => [r.id, { id: r.id }])) as Record<string, { id: string }>
)
jest.mock("@/lib/db/mcp-servers", () => ({
  listEnabledMcpServers: (scope?: unknown) => listEnabledMcpServersMock(scope),
  buildMcpServerMap: (rows: Array<{ id: string }>) => buildMcpServerMapMock(rows),
  buildMcpServerMapResolved: (rows: Array<{ id: string }>) => buildMcpServerMapMock(rows),
}))

const listEnabledSkillsByIdsMock = jest.fn(async (_ids: string[]) => [] as unknown[])
const renderSkillsSectionMock = jest.fn((skills: Array<{ id: string }>) =>
  skills.length > 0 ? `# Skills\n${skills.map((s) => `- ${s.id}`).join("\n")}` : ""
)
jest.mock("@/lib/db/skills", () => ({
  listEnabledSkillsByIds: (ids: string[]) => listEnabledSkillsByIdsMock(ids),
  renderSkillsSection: (skills: Array<{ id: string }>) => renderSkillsSectionMock(skills),
}))

const resolveCharacterByIdMock = jest.fn(async (id: string) => ({ id }) as unknown)
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (id: string) => resolveCharacterByIdMock(id),
}))

const getPluginSkillMock = jest.fn((_id: string) => undefined as unknown)
jest.mock("@/lib/plugin/registries/skill-registry", () => ({
  getSkill: (id: string) => getPluginSkillMock(id),
}))

const resolveSendOptionsMock = jest.fn(async (_ctx: unknown) => ({}) as Record<string, unknown>)
jest.mock("@/lib/claude/build-options", () => ({
  resolveSendOptions: (ctx: unknown) => resolveSendOptionsMock(ctx),
}))

// The Host's Workspace Trust. The gate over it (`lib/workspace/trust-gate`)
// runs for real, so these cases exercise the verdict the executor acts on.
// Every root is trusted unless a case says otherwise.
const isWorkspaceTrustedMock = jest.fn(async (_path: string) => true)
jest.mock("@/lib/workspace/host-trust", () => ({
  getHostTrustStatus: async (path: string) => ({
    path,
    canonical: path,
    root: path,
    enforce: true,
    restricted: !(await isWorkspaceTrustedMock(path)),
  }),
}))

const customModeStoreState = {
  customModes: {} as Record<string, { id: string; name: string }>,
}
const enabledPluginModes = jest.fn(() => [{ id: "plugin:work", name: "Work", type: "custom" }])
jest.mock("@/stores/plugin-runtime/plugin-store", () => ({
  usePluginStore: { getState: () => ({ getAllModes: enabledPluginModes }) },
}))
jest.mock("@/stores/agent/custom-mode-store", () => ({
  useCustomModeStore: { getState: () => customModeStoreState },
}))

jest.mock("@/lib/agent/modes/built-ins", () => ({
  BUILT_IN_AGENT_MODES: [
    { id: "general", name: "General", systemPrompt: "be helpful", tools: [] },
    { id: "code-gen", name: "Code Generator", systemPrompt: "code", tools: ["Bash"] },
  ],
}))

const executeOnExternalAgentMock = jest.fn(async (..._args: unknown[]) => null as unknown)
const hostAgentManager = { getAgent: (): unknown => undefined, reconnect: async () => undefined }
jest.mock("@/lib/ai/agent/external/manager", () => ({
  executeOnExternalAgent: (prompt: string, opts: unknown) =>
    executeOnExternalAgentMock(prompt, opts),
  getExternalAgentManager: () => hostAgentManager,
}))

const ensureHostAgentPlacementMock = jest.fn(async (..._args: unknown[]) => ({
  kind: "not-a-host",
}))
const placeDispatchedAgentMock = jest.fn(async (..._args: unknown[]): Promise<unknown> => undefined)
jest.mock("@/lib/sandbox/host-agent-placement", () => ({
  ensureHostAgentPlacement: (...args: unknown[]) => ensureHostAgentPlacementMock(...args),
  placeDispatchedAgent: (...args: unknown[]) => placeDispatchedAgentMock(...args),
}))

const executeScriptMock = jest.fn()
jest.mock("../script-executor", () => ({
  executeInlineScript: (script: unknown, options?: unknown) => executeScriptMock(script, options),
}))

const executePluginTaskMock = jest.fn(async (..._args: unknown[]) => ({
  success: false,
  error: "no runtime",
}))
jest.mock("./plugin-executor", () => ({
  executePluginTask: (...args: unknown[]) => executePluginTaskMock(...args),
}))

const executeBackupTaskMock = jest.fn(async (..._args: unknown[]) => ({ success: true }))
jest.mock("./backup-executor", () => ({
  executeBackupTask: (...args: unknown[]) => executeBackupTaskMock(...args),
}))

const registerTaskExecutorMock = jest.fn()
const cancelExecutionMock = jest.fn()
jest.mock("../task-scheduler", () => ({
  registerTaskExecutor: (...args: unknown[]) => registerTaskExecutorMock(...args),
  getTaskScheduler: () => ({
    cancelExecution: (...args: unknown[]) => cancelExecutionMock(...args),
  }),
}))

jest.mock("@cognia/logging", () => {
  const stub: Record<string, unknown> = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }
  stub.child = () => stub
  return {
    // `lib/execution/broker` (reached through the issue-sync executor's import
    // chain) builds its own logger; without this the whole suite fails to load.
    createLogger: () => stub,
    loggers: {
      app: stub,
      ai: stub,
      network: stub,
      chat: stub,
      agent: stub,
      mcp: stub,
      plugin: stub,
      native: stub,
      ui: stub,
      store: stub,
      scheduler: stub,
      data: stub,
      tauri: stub,
      sidecar: stub,
      a2ui: stub,
      canvas: stub,
      tts: stub,
      auth: stub,
      api: stub,
      config: stub,
      backup: stub,
      session: stub,
      router: stub,
      external: stub,
    },
  }
})

import {
  registerBuiltInExecutors,
  executeChatTask,
  executeAgentTask,
  executeSkillTask,
  executeScriptTask,
  executeExternalAgentTask,
  executePluginTask,
  executeBackupTask,
  executeCustomTask,
  reconcileLegacyPromptFields,
  resolveAgentMode,
  buildSchedulerCapabilityGrant,
  withPayloadBuiltinTools,
  applyPayloadDirectories,
  alignConfinementRoots,
  prewarmChatLikeTask,
  CHAT_LIKE_PREWARM_TYPES,
} from "./index"
import { acquireSessionTurnLease } from "@/lib/execution/session-turn-lock"
import { enterLiveVoiceCall } from "@/lib/runtime/live-voice-call"
import { useTaskWorkspaceStore } from "@/stores/task-workspace-store"
import { schedulesBehind } from "../run-cause"
import { ChosenSkillError } from "@/lib/skills/chosen-skills"
import { SSH_WORKSPACE_SCHEDULE_REFUSAL } from "../ssh-workspace-schedule"
import { getTaskPrewarmer, unregisterTaskPrewarmer } from "../prewarm"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import type { Project } from "@cognia/plugin-contract/types/plugin/_compat"
import type { SendOptions } from "@cognia/agent-config-types"

const checkpointExecution = SchedulerDatabase.prototype.checkpointExecution
const checkpointExecutionMock = jest.spyOn(SchedulerDatabase.prototype, "checkpointExecution")

beforeEach(() => {
  // Most cases hand the executor an execution they did not store. One that does
  // store it puts the real write back (`checkpointExecution`).
  checkpointExecutionMock.mockReset().mockResolvedValue(true)
  jest.mocked(getExecutionRun).mockReset().mockResolvedValue(undefined)
  hostState.tauri = true
  hostState.platform = undefined
  isWorkspaceTrustedMock.mockReset().mockResolvedValue(true)
  sendPromptMock.mockClear()
  onClaudeMessageMock.mockReset()
  interruptSessionMock.mockClear()
  createSessionMock.mockClear()
  beginAgentTaskAttemptMock.mockReset().mockResolvedValue({ id: "attempt-1" })
  placeAgentTaskAttemptMock.mockReset().mockResolvedValue(undefined)
  bindToolExecutionRunSessionMock.mockReset().mockResolvedValue(undefined)
  onCaptureEventMock.mockClear()
  cancelExecutionMock.mockReset().mockResolvedValue({ cancelled: true })
  settleAgentTaskAttemptMock.mockReset().mockResolvedValue({ status: "completed" })
  getAgentTaskMock.mockReset().mockResolvedValue(undefined)
  getAgentTaskAttemptMock.mockReset().mockResolvedValue(undefined)
  recordConversationMock.mockClear()
  writeMessageMock.mockReset().mockResolvedValue(undefined)
  mockLaunchChildRun.mockReset()
  launchChildRunDrivingTheEngine()
  mockChildOutcomes.length = 0
  getWorkspaceBundleMock.mockReset().mockResolvedValue({
    bundleId: "bundle-1",
    environmentKind: "managed",
    ownerType: "session",
    ownerRef: "session-1",
    state: "active",
    leases: [
      {
        logicalRootId: "root-primary",
        role: "primary",
        aliasPath: "/bundle/primary",
        workspaceId: "workspace-primary",
      },
      {
        logicalRootId: "root-docs",
        role: "additional",
        aliasPath: "/bundle/docs",
        workspaceId: "workspace-docs",
      },
    ],
  })
  acquireWorkspaceBundleOptionsMock.mockReset()
  acquireWorkspaceBundleMock.mockReset().mockResolvedValue({
    bundleId: "scheduled-bundle-1",
    leases: [
      {
        bundleId: "scheduled-bundle-1",
        workspaceId: "scheduled-workspace-1",
        logicalRootId: "primary",
        role: "primary",
        aliasPath: "/scheduled/isolated",
      },
    ],
  })
  openWorkspaceBundleTurnLeaseMock.mockReset().mockResolvedValue({
    run: { runId: "task-run-bundle-1", executionRoot: "/bundle/primary" },
    primaryAlias: "/bundle/primary",
    additionalAliases: ["/bundle/docs"],
    settle: settleTaskWorkspaceMock,
  })
  settleTaskWorkspaceMock.mockClear()
  contextEnvironmentMock.mockReset().mockResolvedValue({ kind: "none" })
  executeProjectEnvironmentMock.mockReset().mockResolvedValue({ success: true, bypassed: false })
  // The workspace the cases' bindings name (`project-1`, at /repo) exists: a
  // run bound to a workspace that is gone is refused (A10), its own case.
  getAllProjectsMock.mockReset().mockResolvedValue([
    makeProject("project-1", {
      roots: [{ id: "project-1-root", path: "/repo", isPrimary: true }],
    }),
  ])
  getSessionMock.mockReset()
  getSessionMock.mockResolvedValue(undefined)
  getSettingsMock.mockClear()
  listEnabledMcpServersMock.mockReset()
  listEnabledMcpServersMock.mockResolvedValue([])
  buildMcpServerMapMock.mockClear()
  listEnabledSkillsByIdsMock.mockReset()
  listEnabledSkillsByIdsMock.mockResolvedValue([])
  renderSkillsSectionMock.mockClear()
  resolveSendOptionsMock.mockReset()
  resolveSendOptionsMock.mockResolvedValue({})
  resolveCharacterByIdMock.mockReset()
  resolveCharacterByIdMock.mockImplementation(async (id: string) => ({ id }))
  getPluginSkillMock.mockReset()
  getPluginSkillMock.mockReturnValue(undefined)
  executeScriptMock.mockReset()
  executePluginTaskMock.mockClear()
  executeBackupTaskMock.mockClear()
  registerTaskExecutorMock.mockClear()
  startToolExecutionRunMock.mockClear()
  finishToolExecutionRunMock.mockClear()
  executeOnExternalAgentMock.mockReset()
  placeDispatchedAgentMock.mockClear()
  executeOnExternalAgentMock.mockResolvedValue(null)
  customModeStoreState.customModes = {}
})

function makeTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: "task-1",
    name: "Test",
    type: "chat",
    trigger: { type: "cron", cronExpression: "0 0 * * *" },
    payload: undefined,
    config: {
      timeout: 300_000,
      maxRetries: 0,
      retryDelay: 1000,
      runMissedOnStartup: false,
      maxMissedRuns: 1,
      allowConcurrent: false,
    },
    notification: { onStart: false, onComplete: false, onError: false, channels: ["toast"] },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as unknown as ScheduledTask
}

function makeExecution(): TaskExecution {
  return {
    id: "exec-1",
    taskId: "task-1",
    taskName: "Test",
    taskType: "chat",
    status: "running",
    retryAttempt: 0,
    startedAt: new Date(),
    logs: [],
  } as unknown as TaskExecution
}

function makeSignal() {
  return new AbortController().signal
}

/** The engine's word that nothing of the turn in the run's own conversation runs any more. */
const endOfTurn = { type: "session_ended", sessionId: "session-created" }

function emitTerminalResult(sessionId = "session-created", frame: Record<string, unknown> = {}) {
  onClaudeMessageMock.mockImplementationOnce(async (cb) => {
    setTimeout(() => (cb as (e: unknown) => void)({ sessionId, type: "result", ...frame }), 0)
    return () => undefined
  })
}

describe("registerBuiltInExecutors", () => {
  it("registers the built-ins once and runs cleanup through its registered handler", async () => {
    registerBuiltInExecutors()
    const types = registerTaskExecutorMock.mock.calls.map((c) => c[0])
    // `executor-owners.ts` routes a due task of these types to this function.
    expect([...types].sort()).toEqual([...BUILT_IN_EXECUTOR_TASK_TYPES].sort())
    expect(registerTaskExecutorMock).toHaveBeenCalledWith("chat", executeChatTask)
    expect(registerTaskExecutorMock).toHaveBeenCalledWith("custom", executeCustomTask)
    const cleanupType = "attachment-upload-cleanup"
    expect(registerTaskExecutorMock).toHaveBeenCalledWith(cleanupType, expect.any(Function))
    const cleanup = registerTaskExecutorMock.mock.calls.find(([type]) => type === cleanupType)?.[1]
    const { beginAttachmentUpload, previewAttachmentUploadCleanup } =
      await import("@/lib/db/session-attachment-uploads")
    await beginAttachmentUpload({
      deviceId: "test-device",
      sessionId: "test-session",
      hash: "0".repeat(64),
      name: "expired.png",
      mediaType: "image/png",
      size: 32,
      now: 1,
    })
    expect(await previewAttachmentUploadCleanup()).toBe(1)
    const task = makeTask({ type: cleanupType })
    const execution = { ...makeExecution(), taskType: cleanupType }
    const controller = new AbortController()
    controller.abort()
    await expect(cleanup(task, execution, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(await previewAttachmentUploadCleanup()).toBe(1)
    await expect(cleanup(task, execution, makeSignal())).resolves.toEqual({
      success: true,
      output: { deletedCount: 1 },
    })
    expect(await previewAttachmentUploadCleanup()).toBe(0)
    const firstCount = registerTaskExecutorMock.mock.calls.length
    registerBuiltInExecutors()
    expect(registerTaskExecutorMock.mock.calls.length).toBe(firstCount)
  })

  it("registers the chat prewarmer for every chat-style type", () => {
    registerBuiltInExecutors()
    for (const type of CHAT_LIKE_PREWARM_TYPES) {
      expect(getTaskPrewarmer(type)).toBe(prewarmChatLikeTask)
    }
    expect(getTaskPrewarmer("backup")).toBeUndefined()
  })
})

describe("prewarmChatLikeTask", () => {
  afterAll(() => {
    for (const type of CHAT_LIKE_PREWARM_TYPES) unregisterTaskPrewarmer(type)
  })

  beforeEach(() => ensureSidecarReadyMock.mockClear())

  it("starts the agent host on a host that runs chat tasks", async () => {
    await prewarmChatLikeTask(makeTask(), makeSignal())
    expect(ensureSidecarReadyMock).toHaveBeenCalledTimes(1)
  })

  it("does nothing on a host without the sidecar", async () => {
    hostState.tauri = false
    await prewarmChatLikeTask(makeTask(), makeSignal())
    expect(ensureSidecarReadyMock).not.toHaveBeenCalled()
  })

  it("does nothing once aborted", async () => {
    const controller = new AbortController()
    controller.abort()
    await prewarmChatLikeTask(makeTask(), controller.signal)
    expect(ensureSidecarReadyMock).not.toHaveBeenCalled()
  })
})

describe("reconcileLegacyPromptFields", () => {
  it("rewrites payload.message → payload.prompt", () => {
    const out = reconcileLegacyPromptFields("t", { message: "hi" })
    expect(out.prompt).toBe("hi")
    expect(out.message).toBeUndefined()
  })
  it("rewrites payload.agentTask → payload.prompt", () => {
    const out = reconcileLegacyPromptFields("t", { agentTask: "do work" })
    expect(out.prompt).toBe("do work")
    expect(out.agentTask).toBeUndefined()
  })
  it("hoists nested config.{model,maxSteps}", () => {
    const out = reconcileLegacyPromptFields("t", {
      prompt: "hi",
      config: { model: "claude-x", maxSteps: 7 },
    })
    expect(out.model).toBe("claude-x")
    expect(out.maxTurns).toBe(7)
    expect(out.config).toBeUndefined()
  })
  it("does not overwrite an explicit prompt with a legacy field", () => {
    const out = reconcileLegacyPromptFields("t", { prompt: "real", message: "old" })
    expect(out.prompt).toBe("real")
  })
  it("handles whitespace-only legacy fields", () => {
    const out = reconcileLegacyPromptFields("t", { message: "   " })
    expect(out.prompt).toBeUndefined()
  })
})

describe("resolveAgentMode", () => {
  it("returns undefined when no id is given", () => {
    expect(resolveAgentMode("t", undefined)).toBeUndefined()
  })
  it("passes null through as explicit opt-out", () => {
    expect(resolveAgentMode("t", null)).toBeNull()
  })
  it("resolves a built-in mode", () => {
    expect(resolveAgentMode("t", "general")).toMatchObject({
      presetId: "standard",
      legacyModeId: "general",
    })
  })
  it("falls back to a custom mode in the store", () => {
    customModeStoreState.customModes = { myMode: { id: "myMode", name: "My Mode" } }
    expect(resolveAgentMode("t", "myMode")).toMatchObject({ presetId: "myMode" })
  })
  it("distinguishes an unknown id from an explicit opt-out", () => {
    expect(() => resolveAgentMode("t", "nope")).toThrow("nope")
  })
  it.each(["minimal", "plugin:work"])(
    "dispatches named %s through the live catalog",
    async (agentModeId) => {
      emitTerminalResult()
      const result = await executeChatTask(
        makeTask({ payload: { prompt: "go", agentModeId } }),
        makeExecution(),
        makeSignal()
      )
      expect(result.success).toBe(true)
      expect(resolveSendOptionsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          compositionSelection: expect.objectContaining({ presetId: agentModeId }),
        })
      )
    }
  )
  it("does not dispatch a workflow selection as scheduled chat", async () => {
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "go", agentModeId: "workflow" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain("workflow")
    expect(resolveSendOptionsMock).not.toHaveBeenCalled()
  })
  it("reports a disabled plugin before running the scheduled prompt", async () => {
    enabledPluginModes.mockReturnValueOnce([])
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "go", agentModeId: "plugin:work" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain("plugin:work")
    expect(resolveSendOptionsMock).not.toHaveBeenCalled()
  })
})

describe("buildSchedulerCapabilityGrant", () => {
  const task = { id: "task-1" }

  it("is only the unattended profile when the payload sets no capability knob", () => {
    const bare = {
      schemaVersion: 1,
      source: { kind: "scheduler", id: "task-1" },
      permissionProfile: {},
    }
    expect(buildSchedulerCapabilityGrant(task, { prompt: "p" })).toEqual(bare)
    expect(
      buildSchedulerCapabilityGrant(task, { prompt: "p", model: "  ", appendSystemPrompt: " " })
    ).toEqual(bare)
  })

  it("maps every knob onto the grant, attributed to the task", () => {
    expect(
      buildSchedulerCapabilityGrant(task, {
        prompt: "p",
        model: " m ",
        provider: "openai",
        effort: "high",
        maxTurns: 5,
        appendSystemPrompt: " extra ",
        allowedTools: ["Bash"],
        disallowedTools: ["WebSearch"],
        mcpServerIds: ["a"],
        disabledSkillIds: ["s2"],
        permissionMode: "plan",
      })
    ).toEqual({
      schemaVersion: 1,
      source: { kind: "scheduler", id: "task-1" },
      model: "m",
      provider: "openai",
      effort: "high",
      maxTurns: 5,
      instructions: ["extra"],
      tools: { add: ["Bash"], deny: ["WebSearch"] },
      mcpServers: { only: ["a"], add: ["a"] },
      skills: { remove: ["s2"] },
      permissionMode: "plan",
      permissionProfile: {},
    })
  })

  it("keeps an empty MCP list as an explicit 'no servers'", () => {
    expect(
      buildSchedulerCapabilityGrant(task, { prompt: "p", mcpServerIds: [] })?.mcpServers
    ).toEqual({ only: [], add: [] })
  })

  it("adds denials rather than replacing the resolved deny list", () => {
    const grant = buildSchedulerCapabilityGrant(task, { prompt: "p", disallowedTools: ["New"] })
    expect(grant?.tools).toEqual({ deny: ["New"] })
  })
})

describe("withPayloadBuiltinTools", () => {
  it("returns the settings untouched without a patch", () => {
    const settings = { id: "singleton" } as unknown as Parameters<typeof withPayloadBuiltinTools>[0]
    expect(withPayloadBuiltinTools(settings, { prompt: "p" })).toBe(settings)
  })

  it("shallow-merges the patch over the user's toggles", () => {
    const out = withPayloadBuiltinTools(
      {
        id: "singleton",
        builtinTools: {
          fileExtras: true,
          git: true,
          process: false,
          environment: true,
          shellAdvanced: false,
        },
      } as unknown as Parameters<typeof withPayloadBuiltinTools>[0],
      { prompt: "p", builtinTools: { git: false } }
    )
    expect(out?.builtinTools).toMatchObject({ fileExtras: true, git: false, environment: true })
  })

  it("starts from all-off toggles when there are no settings", () => {
    expect(
      withPayloadBuiltinTools(null, { prompt: "p", builtinTools: { git: true } })?.builtinTools
    ).toEqual({
      fileExtras: false,
      git: true,
      process: false,
      environment: false,
      shellAdvanced: false,
    })
  })
})

describe("applyPayloadDirectories", () => {
  it("unions additionalDirectories", () => {
    const out = applyPayloadDirectories(
      { additionalDirectories: ["/a"] },
      { prompt: "p", additionalDirectories: ["/b", "/a"] }
    )
    expect(out.additionalDirectories).toEqual(["/a", "/b"])
  })

  it("returns the options untouched without directories", () => {
    const base = { allowedTools: ["Read"] }
    expect(applyPayloadDirectories(base, { prompt: "p" })).toBe(base)
  })
})

describe("alignConfinementRoots", () => {
  it("leaves options without a confinement policy untouched", () => {
    const base: SendOptions = { cwd: "/repo", additionalDirectories: ["/docs"] }
    expect(alignConfinementRoots(base)).toBe(base)
  })
  it("leaves a disabled policy untouched", () => {
    const base: SendOptions = { cwd: "/alias", confinement: { enabled: false, roots: ["/repo"] } }
    expect(alignConfinementRoots(base)).toBe(base)
  })
  it("rebuilds the roots from the final cwd and additional directories", () => {
    const out = alignConfinementRoots({
      cwd: "/alias",
      additionalDirectories: ["/alias-docs", "", "/alias"],
      confinement: { enabled: true, roots: ["/repo", "/docs"] },
    })
    expect(out.confinement).toEqual({ enabled: true, roots: ["/alias", "/alias-docs"] })
  })
  it("drops the policy when nothing is left to confine to, as build-options does", () => {
    const out = alignConfinementRoots({ confinement: { enabled: true, roots: ["/repo"] } })
    expect(out).not.toHaveProperty("confinement")
  })
})

describe("executeChatTask", () => {
  it("rejects missing prompt", async () => {
    const r = await executeChatTask(makeTask({ payload: {} }), makeExecution(), makeSignal())
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/prompt/)
  })
  it("rejects undefined payload", async () => {
    const r = await executeChatTask(makeTask({ payload: undefined }), makeExecution(), makeSignal())
    expect(r.success).toBe(false)
  })
  it("returns a structured unsupported-on-host result on a host without the sidecar", async () => {
    hostState.tauri = false
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/sidecar capability/)
    expect(r.terminalReason).toBe("unsupported-on-host")
    expect(r.output).toMatchObject({
      hostSupport: { reason: "missing-capability", missing: ["sidecar"], platform: "web" },
    })
  })
  it("reports how the turn ended without changing a chat task's own verdict", async () => {
    // Only an agent task refuses a turn that stopped at a ceiling; a scheduled
    // chat keeps its reply and the outcome travels with it.
    emitTerminalResult("session-created", { subtype: "error_max_turns" })
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
    expect(r.output?.turnOutcome).toEqual({ kind: "incomplete", reason: "error_max_turns" })
  })
  it("rejects whitespace-only prompt", async () => {
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "   " } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Empty prompt/)
  })
  it("invokes resolveSendOptions and forwards merged SendOptions", async () => {
    emitTerminalResult()
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hello", model: "m" } }),
      makeExecution(),
      makeSignal()
    )
    expect(resolveSendOptionsMock).toHaveBeenCalled()
    expect(sendPromptMock).toHaveBeenCalled()
    const [sId, prompt, options] = sendPromptMock.mock.calls[0] as [string, string, SendOptions]
    expect(sId).toBe("session-created")
    expect(prompt).toBe("hello")
    // Only the turn id the run answers its own permission requests under.
    expect(options).toEqual({ turnId: expect.any(String) })
    // The model heads the resolver's chain, so the provider is derived for it.
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as {
      capabilityGrants?: Array<{ model?: string }>
    }
    expect(ctx.capabilityGrants?.[0]?.model).toBe("m")
    expect(r.success).toBe(true)
  })
  it("tells a backfilled run which day it stands in for", async () => {
    emitTerminalResult()
    await executeChatTask(
      makeTask({
        trigger: { type: "cron", cronExpression: "30 14 * * *", timezone: "UTC" },
        payload: { prompt: "Summarise yesterday" },
      }),
      {
        ...makeExecution(),
        triggerSource: "backfill",
        scheduledFor: new Date("2026-12-21T14:30:00Z"),
      },
      makeSignal()
    )
    const prompt = sendPromptMock.mock.calls[0]?.[1] as string
    expect(prompt).toMatch(/^Summarise yesterday\n\n<planned_time>/)
    expect(prompt).toContain("planned for 2026-12-21 14:30 GMT")
  })
  it("waits for the reply that is running in its conversation instead of cutting it off", async () => {
    getSessionMock.mockResolvedValue({ id: "busy", kind: "direct" })
    const theirs = await acquireSessionTurnLease("busy")
    emitTerminalResult("busy", { subtype: "success" })
    const run = executeChatTask(
      makeTask({ payload: { prompt: "hi", sessionId: "busy" } }),
      makeExecution(),
      makeSignal()
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sendPromptMock).not.toHaveBeenCalled()
    await theirs!()
    await expect(run).resolves.toMatchObject({ success: true })
    expect(sendPromptMock).toHaveBeenCalledTimes(1)
    const next = await acquireSessionTurnLease("busy", true)
    expect(next).not.toBeNull()
    await next!()
  })

  it("reuses an existing sessionId when getSession returns a row", async () => {
    getSessionMock.mockResolvedValueOnce({ id: "reuse", title: "x" })
    emitTerminalResult("reuse")
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi", sessionId: "reuse" } }),
      makeExecution(),
      makeSignal()
    )
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(r.success).toBe(true)
  })
  it.each([false, true])("passes only an existing Host execution identity (%s)", async (exists) => {
    if (exists) jest.mocked(getExecutionRun).mockResolvedValue({ id: "exec-1" } as never)
    emitTerminalResult()
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "Run the task" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result.success).toBe(true)
    expect(getExecutionRun).toHaveBeenCalledWith("exec-1")
    const context = resolveSendOptionsMock.mock.calls[0][0] as {
      executionIdentity?: { runId: string; sessionId: string }
    }
    expect(context.executionIdentity).toEqual(
      exists ? { runId: "exec-1", sessionId: "session-created" } : undefined
    )
  })
  it("never starts a run in a conversation bound to a lightweight SSH workspace", async () => {
    getSessionMock.mockResolvedValueOnce({
      id: "remote",
      title: "x",
      executionContext: {
        location: "local",
        workspaceBinding: { kind: "ssh", profileId: "ssh-1", remoteRoot: "/srv/app" },
        projectId: "",
        projectRoot: "",
        taskWorkspace: { taskId: "task-workspace:1", workspaceKey: "ssh:1" },
      },
    })
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi", sessionId: "remote" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r).toEqual({
      success: false,
      retryable: false,
      error: SSH_WORKSPACE_SCHEDULE_REFUSAL,
    })
    expect(SSH_WORKSPACE_SCHEDULE_REFUSAL).toMatch(/Cognia Host/)
    // Refused before the send options are resolved: nothing ran anywhere.
    expect(resolveSendOptionsMock).not.toHaveBeenCalled()
  })
  it("returns an error when sessionId is set but session is missing", async () => {
    getSessionMock.mockResolvedValueOnce(undefined)
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi", sessionId: "missing" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/Session not found/)
  })
  it("creates the run's session in the task's workspace and names the task and run", async () => {
    emitTerminalResult()
    await executeChatTask(
      makeTask({ projectId: "proj-task", payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-task",
        programmaticCreator: "scheduler",
        origin: { kind: "scheduled-task", taskId: "task-1", taskName: "Test", runId: "exec-1" },
      })
    )
  })
  it("leaves a reused conversation's origin alone", async () => {
    getSessionMock.mockResolvedValueOnce({ id: "reuse", title: "x" })
    emitTerminalResult("reuse")
    await executeChatTask(
      makeTask({ projectId: "proj-task", payload: { prompt: "hi", sessionId: "reuse" } }),
      makeExecution(),
      makeSignal()
    )
    expect(createSessionMock).not.toHaveBeenCalled()
  })
  it("creates a team session when payload.teamId is set", async () => {
    emitTerminalResult()
    await executeChatTask(
      makeTask({ payload: { prompt: "hi", teamId: "team-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "team", teamId: "team-1" })
    )
  })
  it("persists and executes a scheduled chat in its durable managed worktree", async () => {
    const executionContext = {
      location: "managedWorktree" as const,
      projectId: "project-1",
      projectRoot: "/repo",
      taskWorkspace: { taskId: "task-workspace:session-1", workspaceKey: "session-1" },
      baseRef: "main",
    }
    emitTerminalResult()
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "hi", executionContext } }),
      { ...makeExecution(), id: "execution-1" },
      makeSignal()
    )

    expect(createSessionMock).toHaveBeenCalledWith(expect.objectContaining({ executionContext }))
    expect(acquireWorkspaceBundleMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerType: "scheduled",
        ownerRef: "task-1",
        base: { kind: "remoteDefault" },
        roots: [expect.objectContaining({ sourceRoot: "/repo" })],
      })
    )
    expect(sendPromptMock).toHaveBeenCalledWith(
      "session-created",
      "hi",
      expect.objectContaining({ cwd: "/bundle/primary" })
    )
    expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("ready", expect.any(Promise))
    expect(openWorkspaceBundleTurnLeaseMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      expect.objectContaining({ executorStopRequired: true }),
      undefined
    )
    expect(result.success).toBe(true)
  })

  it("keeps the independent stop observer until disposal of this scheduled turn", async () => {
    let receive!: (event: unknown) => void
    const unlisten = jest.fn()
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      receive = cb
      setTimeout(() => receive({ sessionId: "session-created", type: "result" }), 0)
      return unlisten
    })
    await executeChatTask(
      makeTask({
        payload: {
          prompt: "work",
          executionContext: {
            location: "managedWorktree",
            projectId: "project-1",
            projectRoot: "/repo",
            taskWorkspace: { taskId: "task", workspaceKey: "session" },
            baseRef: "main",
          },
        },
      }),
      makeExecution(),
      makeSignal()
    )
    const calls = settleTaskWorkspaceMock.mock.calls as unknown as Array<[string, Promise<void>]>
    const stop = calls[0][1]
    expect(stop).toBeInstanceOf(Promise)
    let stopped = false
    void stop.then(() => {
      stopped = true
    })
    const turnId = (sendPromptMock.mock.calls[0][2] as { turnId: string }).turnId
    receive({ type: "executor_started", sessionId: "session-created", turnId, executorId: "loop" })
    receive({ type: "session_disposed", sessionId: "session-created", turnId: "old" })
    await Promise.resolve()
    expect(stopped).toBe(false)
    expect(unlisten).not.toHaveBeenCalled()
    receive({
      type: "session_disposed",
      sessionId: "session-created",
      turnId: "later",
      executorId: "different-loop",
    })
    await Promise.resolve()
    expect(stopped).toBe(false)
    receive({
      type: "session_disposed",
      sessionId: "session-created",
      turnId: "later",
      executorId: "loop",
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(stopped).toBe(true)
    expect(unlisten).toHaveBeenCalledTimes(1)
    expect(closeSessionMock).toHaveBeenCalledWith("session-created")
  })

  it("settles cancellation while send acknowledgement is pending and forwards predispatch cancellation", async () => {
    let stored!: (kept: boolean) => void
    let storing!: () => void
    const sendStarted = new Promise<void>((resolve) => {
      storing = resolve
    })
    checkpointExecutionMock.mockImplementationOnce(() => {
      storing()
      return new Promise<boolean>((resolve) => {
        stored = resolve
      })
    })
    onClaudeMessageMock.mockResolvedValueOnce(jest.fn())
    const controller = new AbortController()
    const run = executeChatTask(
      makeTask({
        payload: {
          prompt: "work",
          executionContext: {
            location: "managedWorktree",
            projectId: "project-1",
            projectRoot: "/repo",
            taskWorkspace: { taskId: "task", workspaceKey: "session" },
            baseRef: "main",
          },
        },
      }),
      makeExecution(),
      controller.signal
    )
    await sendStarted
    controller.abort()
    const result = await run
    expect(result.success).toBe(false)
    expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("cancelled", expect.any(Promise))
    expect(promptDeliveryMock).toHaveBeenCalledWith(
      expect.objectContaining({ signal: controller.signal, onDispatch: expect.any(Function) })
    )
    stored(true)
    const proof = (
      settleTaskWorkspaceMock.mock.calls as unknown as Array<[string, Promise<void>]>
    )[0][1]
    await expect(proof).resolves.toBeUndefined()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("hands the run's cancel to the worktree checkout", async () => {
    const executionContext = {
      location: "managedWorktree" as const,
      projectId: "project-1",
      projectRoot: "/repo",
      taskWorkspace: { taskId: "task-workspace:session-1", workspaceKey: "session-1" },
      baseRef: "main",
    }
    emitTerminalResult()
    const signal = makeSignal()
    await executeChatTask(
      makeTask({ payload: { prompt: "hi", executionContext } }),
      { ...makeExecution(), id: "execution-1" },
      signal
    )

    expect(acquireWorkspaceBundleOptionsMock).toHaveBeenCalledWith({ signal })
  })

  it("captures wrapped SDK terminal events and assistant text", async () => {
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      setTimeout(() => {
        const turnId = (sendPromptMock.mock.calls[0]?.[2] as { turnId: string }).turnId
        cb({
          type: "event",
          sessionId: "session-created",
          turnId: "stale-turn",
          event: { type: "result", is_error: true, result: "stale" },
        })
        cb({
          type: "event",
          sessionId: "foreign",
          turnId,
          event: { type: "result", is_error: true, result: "foreign" },
        })
        cb({
          type: "event",
          sessionId: "session-created",
          turnId,
          event: {
            type: "assistant",
            message: { content: [{ type: "text", text: "WRAPPED_OK" }] },
          },
        })
        cb({
          type: "event",
          sessionId: "session-created",
          turnId,
          event: { type: "result", subtype: "success", is_error: false },
        })
      }, 0)
      return () => undefined
    })
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      AbortSignal.timeout(200)
    )
    expect(result.success).toBe(true)
    expect(result.output).toEqual(
      expect.objectContaining({
        text: "WRAPPED_OK",
        last: expect.objectContaining({ type: "result", subtype: "success" }),
      })
    )
  })

  it("fails a wrapped SDK error result without waiting for task timeout", async () => {
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      setTimeout(
        () =>
          cb({
            type: "event",
            sessionId: "session-created",
            event: {
              type: "result",
              subtype: "error_during_execution",
              is_error: true,
              result: "upstream failed",
            },
          }),
        0
      )
      return () => undefined
    })
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      AbortSignal.timeout(200)
    )
    expect(result.success).toBe(false)
    expect(result.error).toContain("upstream failed")
  })

  it("honors workingState for a non-Git scheduled workspace", async () => {
    const executionContext = {
      location: "local" as const,
      projectId: "project-1",
      projectRoot: "/scratch",
      execution: {
        mode: "local" as const,
        base: { kind: "workingState" as const },
        roots: [{ logicalRootId: "primary", role: "primary" as const, aliasPath: "/scratch" }],
      },
      taskWorkspace: { taskId: "task-workspace:session-1", workspaceKey: "session-1" },
    }
    const leasedRun = {
      taskId: "scheduled:task-1:physical-root",
      runId: "scheduled:execution-1:physical-root",
      parentRunId: null,
      agentId: "scheduler",
      agentKind: "scheduled-chat",
      base: { kind: "workingState" },
      workspaceKey: "lease-workspace",
      executionRunId: "execution-1",
      traceId: "trace-1",
      turnId: "bundle-turn-1",
      attemptId: "a1",
      providerAttemptId: null,
      surface: "scheduler",
      trackingPolicy: { generatedOutputRoots: [], autoDetect: true },
    }
    openWorkspaceBundleTurnLeaseMock.mockResolvedValueOnce({
      run: leasedRun,
      primaryAlias: "/bundle/primary",
      additionalAliases: [],
      settle: settleTaskWorkspaceMock,
    })
    emitTerminalResult()
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "hi", executionContext } }),
      makeExecution(),
      makeSignal()
    )
    expect(acquireWorkspaceBundleMock).toHaveBeenCalledWith(
      expect.objectContaining({ base: { kind: "workingState" } })
    )
    expect(openWorkspaceBundleTurnLeaseMock).toHaveBeenCalledWith(
      expect.anything(),
      "primary",
      expect.objectContaining({ base: { kind: "workingState" }, sessionId: "session-created" }),
      undefined
    )
    expect(sendPromptMock).toHaveBeenCalledWith(
      "session-created",
      "hi",
      expect.objectContaining({
        taskWorkspace: {
          ...leasedRun,
          workspaceRoot: "/bundle/primary",
          parentRunId: undefined,
          providerAttemptId: undefined,
        },
      })
    )
    expect(result.success).toBe(true)
  })

  it("fails closed when a scheduled managed worktree cannot be acquired", async () => {
    acquireWorkspaceBundleMock.mockRejectedValueOnce(new Error("registry unavailable"))
    const result = await executeChatTask(
      makeTask({
        payload: {
          prompt: "hi",
          executionContext: {
            location: "managedWorktree",
            projectId: "project-1",
            projectRoot: "/repo",
            taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
          },
        },
      }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toEqual({
      success: false,
      error: "Scheduled workspace isolation is unavailable",
    })
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("borrows the canonical bundle and replaces live additional directories", async () => {
    const executionContext = {
      execution: {
        mode: "managed" as const,
        bundleId: "bundle-1",
        base: { kind: "remoteDefault" as const },
        roots: [
          {
            logicalRootId: "root-primary",
            role: "primary" as const,
            aliasPath: "/live/repo",
            workspaceId: "workspace-primary",
          },
          {
            logicalRootId: "root-docs",
            role: "additional" as const,
            aliasPath: "/live/docs",
            workspaceId: "workspace-docs",
          },
        ],
      },
      location: "managedWorktree" as const,
      projectId: "project-1",
      projectRoot: "/live/repo",
      taskWorkspace: { taskId: "task-workspace:session-1", workspaceKey: "session-1" },
    }
    resolveSendOptionsMock.mockResolvedValueOnce({
      additionalDirectories: ["/live/docs"],
    } as unknown as Record<string, unknown>)
    getSessionMock.mockResolvedValueOnce({ id: "session-1", executionContext })
    emitTerminalResult("session-1")

    const result = await executeChatTask(
      makeTask({ payload: { prompt: "hi", sessionId: "session-1" } }),
      { ...makeExecution(), id: "execution-bundle-1" },
      makeSignal()
    )

    expect(openWorkspaceBundleTurnLeaseMock).toHaveBeenCalledWith(
      expect.objectContaining({ bundleId: "bundle-1" }),
      "root-primary",
      expect.objectContaining({
        taskId: "task-workspace:session-1",
        surface: "scheduler",
      })
    )
    expect(getWorkspaceBundleMock).toHaveBeenCalledWith("bundle-1")
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(sendPromptMock).toHaveBeenCalledWith(
      "session-1",
      "hi",
      expect.objectContaining({
        cwd: "/bundle/primary",
        additionalDirectories: ["/bundle/docs"],
      })
    )
    expect(result.success).toBe(true)
  })

  it("runs project setup in the selected execution root before scheduled chat", async () => {
    const environment = {
      id: "env-1",
      projectId: "project-1",
      name: "Development",
      isEnabled: true,
      setupScript: { default: "pnpm install" },
      actions: [],
      variables: {},
      keyringReferences: [],
      createdAt: 1,
      updatedAt: 1,
    }
    usesEnvironment(environment)
    emitTerminalResult()

    const result = await executeChatTask(
      makeTask({
        payload: {
          prompt: "hi",
          executionContext: {
            location: "local",
            projectId: "project-1",
            projectRoot: "/repo",
            environment: { kind: "environment", environmentId: "env-1" },
            taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
          },
        },
      }),
      makeExecution(),
      makeSignal()
    )

    expect(executeProjectEnvironmentMock).toHaveBeenCalledWith({
      credentialContext: { executionRunId: "exec-1" },
      environment,
      executionRoot: "/bundle/primary",
      scope: "local",
      surface: "scheduled",
      signal: expect.any(AbortSignal),
    })
    expect(acquireWorkspaceBundleMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerType: "scheduled",
        base: { kind: "remoteDefault" },
        roots: [expect.objectContaining({ sourceRoot: "/repo" })],
      })
    )
    expect(sendPromptMock).toHaveBeenCalled()
    expect(result.success).toBe(true)
  })
  describe("a setup that takes long", () => {
    const task = () =>
      makeTask({
        payload: {
          prompt: "hi",
          executionContext: {
            location: "local",
            projectId: "project-1",
            projectRoot: "/repo",
            environment: { kind: "environment", environmentId: "env-1" },
            taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
          },
        },
      })
    beforeEach(() =>
      usesEnvironment({
        id: "env-1",
        projectId: "project-1",
        name: "Development",
        isEnabled: true,
        setupScript: { default: "pnpm install" },
        actions: [],
        variables: {},
        keyringReferences: [],
        createdAt: 1,
        updatedAt: 1,
      })
    )

    it("does not use up the task's own time", async () => {
      const controller = new AbortController()
      const clock = startExecutionClock(controller, 100)
      executeProjectEnvironmentMock.mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200))
        return { success: true, bypassed: false }
      })
      emitTerminalResult()
      try {
        const result = await executeChatTask(task(), makeExecution(), controller.signal)
        expect(controller.signal.aborted).toBe(false)
        expect(result.success).toBe(true)
      } finally {
        clock.clear()
      }
    })

    it("ends when the task is cancelled, and the turn never starts", async () => {
      const controller = new AbortController()
      executeProjectEnvironmentMock.mockImplementation(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise((resolve) => {
            // The script had just ended when the cancel arrived.
            signal.addEventListener("abort", () => resolve({ success: true, bypassed: false }))
            controller.abort()
          })
      )
      const result = await executeChatTask(task(), makeExecution(), controller.signal)
      expect(result.success).toBe(false)
      expect(sendPromptMock).not.toHaveBeenCalled()
    })
  })

  it("fails with the reason when its environment cannot be used, and never runs without it", async () => {
    contextEnvironmentMock.mockResolvedValue({
      kind: "unavailable",
      environmentId: "env-1",
      reason: "disabled",
      name: "Development",
    })
    const executionContext = {
      location: "local",
      projectId: "project-1",
      projectRoot: "/repo",
      taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
    }
    const result = await executeChatTask(
      makeTask({ payload: { prompt: "hi", executionContext } }),
      makeExecution(),
      makeSignal()
    )
    expect(contextEnvironmentMock).toHaveBeenCalledWith(expect.objectContaining(executionContext))
    expect(result).toMatchObject({
      success: false,
      error: 'The environment "Development" is disabled. Enable it or choose another.',
    })
    expect(executeProjectEnvironmentMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("records where a scheduled chat run's time went", async () => {
    usesEnvironment({
      id: "env-1",
      projectId: "project-1",
      name: "Development",
      isEnabled: true,
      setupScript: { default: "pnpm install" },
      actions: [],
      variables: {},
      keyringReferences: [],
      createdAt: 1,
      updatedAt: 1,
    })
    executeProjectEnvironmentMock.mockResolvedValue({
      success: true,
      bypassed: false,
      reused: true,
    })
    emitTerminalResult()
    const execution = makeExecution()

    await executeChatTask(
      makeTask({
        payload: {
          prompt: "hi",
          executionContext: {
            location: "local",
            projectId: "project-1",
            projectRoot: "/repo",
            environment: { kind: "environment", environmentId: "env-1" },
            taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
          },
        },
      }),
      execution,
      makeSignal()
    )

    expect(execution.phases?.map((phase) => phase.name)).toEqual([
      "session",
      "send-options",
      "workspace-lease",
      "environment-setup",
      "first-response",
      "turn",
    ])
    expect(execution.phases?.find((phase) => phase.name === "environment-setup")?.outcome).toBe(
      "reused"
    )
  })

  it("starts the settings read before the session step finishes", async () => {
    let releaseSession: () => void = () => undefined
    createSessionMock.mockImplementationOnce(
      (input: unknown) =>
        new Promise((resolve) => {
          releaseSession = () =>
            resolve({ id: "session-created", ...((input as Record<string, unknown>) ?? {}) })
        })
    )
    getSettingsMock.mockClear()
    emitTerminalResult()

    const run = executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(getSettingsMock).toHaveBeenCalled()
    releaseSession()

    await expect(run).resolves.toEqual(expect.objectContaining({ success: true }))
  })

  it("records no turn phases when the run fails before sending", async () => {
    resolveSendOptionsMock.mockRejectedValueOnce(new Error("resolver down"))
    const execution = makeExecution()

    await executeChatTask(makeTask({ payload: { prompt: "hi" } }), execution, makeSignal())

    const names = execution.phases?.map((phase) => phase.name)
    expect(names).toEqual(["session", "send-options"])
  })

  it("hands payload.allowedTools to the resolver as a grant instead of patching after it", async () => {
    resolveSendOptionsMock.mockResolvedValueOnce({ allowedTools: ["Read"] } as Record<
      string,
      unknown
    >)
    emitTerminalResult()
    await executeChatTask(
      makeTask({ payload: { prompt: "hi", allowedTools: ["Bash", "Read"] } }),
      makeExecution(),
      makeSignal()
    )
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as {
      capabilityGrants?: Array<{ tools?: { add?: string[] } }>
    }
    expect(ctx.capabilityGrants?.[0]?.tools?.add).toEqual(["Bash", "Read"])
    // What the resolver clamped is what is sent.
    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.allowedTools).toEqual(["Read"])
  })
  it("propagates payload.disabledSkillIds into the grant's skill removals", async () => {
    emitTerminalResult()
    await executeChatTask(
      makeTask({ payload: { prompt: "hi", disabledSkillIds: ["s2"] } }),
      makeExecution(),
      makeSignal()
    )
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as {
      capabilityGrants?: Array<{ skills?: { remove?: string[] } }>
    }
    expect(ctx.capabilityGrants?.[0]?.skills?.remove).toEqual(["s2"])
  })
  it("sends only the unattended profile when the payload sets no capability knob", async () => {
    emitTerminalResult()
    const task = makeTask({ payload: { prompt: "hi" } })
    await executeChatTask(task, makeExecution(), makeSignal())
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as Record<string, unknown>
    expect(ctx.capabilityGrants).toEqual([
      { schemaVersion: 1, source: { kind: "scheduler", id: task.id }, permissionProfile: {} },
    ])
  })
  it("carries the task's permission profile on its grant (ADR-0224 A7)", async () => {
    emitTerminalResult()
    await executeChatTask(
      makeTask({ payload: { prompt: "hi", permissionProfile: { outbound: "deny" } } }),
      makeExecution(),
      makeSignal()
    )
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as {
      capabilityGrants?: Array<{ permissionProfile?: unknown }>
    }
    expect(ctx.capabilityGrants?.[0]?.permissionProfile).toEqual({ outbound: "deny" })
  })
  it("parks a permission ask and resumes the turn when a person approves it", async () => {
    parkOutcomeMock.mockResolvedValueOnce({
      kind: "approved",
      decision: { decision: "allow", updatedInput: { file_path: "/repo/b.ts" } },
    })
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      const cast = cb as (e: unknown) => void
      setTimeout(
        () =>
          cast({
            sessionId: "session-created",
            type: "permission_request",
            requestId: "req-1",
            toolUseID: "tu-1",
            toolName: "Edit",
            input: { file_path: "/repo/a.ts" },
            permissionClass: "workspace",
          }),
        0
      )
      setTimeout(() => cast({ sessionId: "session-created", type: "result" }), 20)
      return () => undefined
    })
    const task = makeTask({ name: "Nightly digest", payload: { prompt: "hi" } })
    const r = await executeChatTask(task, makeExecution(), makeSignal())
    expect(createUnattendedParkMock).toHaveBeenCalledWith(
      expect.objectContaining({
        origin: "scheduler",
        sessionId: "session-created",
        label: "Scheduled task: Nightly digest",
      })
    )
    expect(approveToolMock).toHaveBeenCalledWith(
      "session-created",
      "req-1",
      "allow",
      undefined,
      { file_path: "/repo/b.ts" },
      undefined,
      // The receipt names the person who answered the parked request.
      { authority: "human" }
    )
    expect(r.success).toBe(true)
    expect(parkFinishMock).toHaveBeenCalledWith("completed", undefined)
    // The turn id it answers for rides the send, so the desktop listener stands back.
    const options = sendPromptMock.mock.calls.at(-1)?.[2] as SendOptions
    expect(options.turnId).toEqual(expect.any(String))
  })
  it("plans its outbound asks in the task's own origin and records shadow observations", async () => {
    const shadow = {
      sessionId: "session-created",
      type: "explicit_tool_allowed",
      toolName: "mcp__cognia-plugin-tools__im_broadcast",
      input: {},
      permissionClass: "outbound",
    }
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      const cast = cb as (e: unknown) => void
      setTimeout(() => {
        cast({
          sessionId: "session-created",
          type: "permission_request",
          requestId: "req-1",
          toolUseID: "tu-1",
          toolName: "Edit",
          input: {},
        })
        cast(shadow)
      }, 0)
      setTimeout(() => cast({ sessionId: "session-created", type: "result" }), 20)
      return () => undefined
    })
    const task = makeTask({ payload: { prompt: "hi" } })
    await executeChatTask(task, makeExecution(), makeSignal())
    expect(answerWithOutboundPolicyMock).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: "req-1", toolName: "Edit" }),
      expect.objectContaining({ unattended: true, executionRunId: makeExecution().id }),
      expect.any(Function)
    )
    const options = answerWithOutboundPolicyMock.mock.calls[0]?.[1] as {
      origin: () => Promise<unknown>
    }
    await expect(options.origin()).resolves.toMatchObject({ rootSessionId: `task:${task.id}` })
    expect(recordOutboundShadowMock).toHaveBeenCalledWith(shadow, options)
  })
  it("resolves with the payload's builtinTools patch applied to settings", async () => {
    emitTerminalResult()
    await executeChatTask(
      makeTask({ payload: { prompt: "hi", builtinTools: { git: true } } }),
      makeExecution(),
      makeSignal()
    )
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as {
      appSettings?: { builtinTools?: { git?: boolean } }
    }
    expect(ctx.appSettings?.builtinTools?.git).toBe(true)
  })
  it("translates an `error` event into a failure result", async () => {
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      setTimeout(
        () =>
          (cb as (e: unknown) => void)({
            sessionId: "session-created",
            type: "error",
            error: "sidecar exploded",
          }),
        0
      )
      return () => undefined
    })
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
    expect(r.error).toBe("sidecar exploded")
  })
  it("denies an unattended permission ask and ends the task needs_approval", async () => {
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      const cast = cb as (e: unknown) => void
      setTimeout(
        () =>
          cast({
            sessionId: "session-created",
            type: "permission_request",
            requestId: "req-1",
            toolUseID: "tu-1",
            toolName: "Edit",
            input: { file_path: "/repo/a.ts" },
          }),
        0
      )
      setTimeout(() => cast({ sessionId: "session-created", type: "result" }), 5)
      return () => undefined
    })
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(approveToolMock).toHaveBeenCalledWith(
      "session-created",
      "req-1",
      "deny",
      expect.stringContaining("needs_approval"),
      undefined,
      undefined,
      { authority: "timeout" }
    )
    expect(r.success).toBe(false)
    expect(r.error).toBe("needs approval: Edit")
    // Terminal, so the scheduler does not replay the turn into the same denial.
    expect(r.terminalReason).toBe("needs-approval")
    expect(r.output).toMatchObject({
      status: "needs_approval",
      needsApproval: [expect.objectContaining({ requestId: "req-1", toolName: "Edit" })],
    })
  })
  it("uses default error message when an error event omits .error", async () => {
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      setTimeout(
        () => (cb as (e: unknown) => void)({ sessionId: "session-created", type: "error" }),
        0
      )
      return () => undefined
    })
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toBe("Sidecar error")
  })
  it("ignores events for unrelated sessions", async () => {
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      const cast = cb as (e: unknown) => void
      setTimeout(() => cast({ sessionId: "other", type: "result" }), 0)
      setTimeout(() => cast({ sessionId: "session-created", type: "result" }), 5)
      return () => undefined
    })
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
  })
  it("catches errors thrown by sendPrompt", async () => {
    onClaudeMessageMock.mockImplementationOnce(async () => () => undefined)
    sendPromptMock.mockRejectedValueOnce(new Error("send failed"))
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
    expect(r.error).toBe("send failed")
  })
  it("coerces non-Error sendPrompt failures", async () => {
    onClaudeMessageMock.mockImplementationOnce(async () => () => undefined)
    sendPromptMock.mockRejectedValueOnce("string error")
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toBe("string error")
  })
  it("returns failure when resolveSendOptions throws", async () => {
    resolveSendOptionsMock.mockRejectedValueOnce(new Error("resolver boom"))
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
    expect(r.error).toBe("resolver boom")
  })
  it("tolerates getSettings failure", async () => {
    getSettingsMock.mockRejectedValueOnce(new Error("settings boom"))
    emitTerminalResult()
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
  })
  it("rewrites legacy payload.message before running", async () => {
    emitTerminalResult()
    const r = await executeChatTask(
      makeTask({ payload: { message: "legacy" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
    expect(sendPromptMock.mock.calls[0]?.[1]).toBe("legacy")
  })
  it("tolerates unlisten throwing in finally", async () => {
    const unlisten = jest.fn(() => {
      throw new Error("detach failed")
    })
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      setTimeout(
        () => (cb as (e: unknown) => void)({ sessionId: "session-created", type: "result" }),
        0
      )
      return unlisten
    })
    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
  })
  describe("a stop (ADR-0288 §8)", () => {
    const supplied = { payload: { prompt: "hi", sessionId: "shared" } }
    let emit: (event: Record<string, unknown>) => void
    const unlisten = jest.fn()
    beforeEach(() => {
      unlisten.mockClear()
      getSessionMock.mockResolvedValue({ id: "shared", title: "Shared" })
      onClaudeMessageMock.mockImplementationOnce(async (cb) => {
        emit = cb as typeof emit
        return unlisten
      })
    })
    const sentTurnId = () => (sendPromptMock.mock.calls[0]![2] as { turnId: string }).turnId
    const untilSent = async () => {
      while (sendPromptMock.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 0))
    }

    it("leaves a session alone when the task has sent nothing to it", async () => {
      const controller = new AbortController()
      checkpointExecutionMock.mockImplementationOnce(async () => {
        controller.abort("user-cancelled")
        return true
      })
      const result = await executeChatTask(makeTask(supplied), makeExecution(), controller.signal)
      expect(result).toMatchObject({ success: false, error: expect.stringMatching(/aborted/) })
      expect(sendPromptMock).not.toHaveBeenCalled()
      expect(interruptSessionMock).not.toHaveBeenCalled()
      expect(unlisten).toHaveBeenCalledTimes(1)
    })

    it("interrupts the session while it runs the task's own turn", async () => {
      const controller = new AbortController()
      const run = executeChatTask(makeTask(supplied), makeExecution(), controller.signal)
      await untilSent()
      emit({ type: "executor_started", sessionId: "shared", turnId: sentTurnId() })
      controller.abort("user-cancelled")
      await run
      expect(interruptSessionMock).toHaveBeenCalledTimes(1)
      expect(interruptSessionMock).toHaveBeenCalledWith("shared")
    })

    it("waits for its own turn to start before it interrupts, never on another one", async () => {
      const controller = new AbortController()
      const run = executeChatTask(makeTask(supplied), makeExecution(), controller.signal)
      await untilSent()
      emit({ type: "executor_started", sessionId: "shared", turnId: "somebody-else" })
      controller.abort("user-cancelled")
      await run
      expect(interruptSessionMock).not.toHaveBeenCalled()
      expect(unlisten).not.toHaveBeenCalled()
      emit({ type: "executor_started", sessionId: "shared", turnId: sentTurnId() })
      expect(interruptSessionMock).toHaveBeenCalledTimes(1)
      await new Promise((r) => setTimeout(r, 0))
      expect(unlisten).toHaveBeenCalledTimes(1)
    })

    it("has nothing to interrupt once its turn is over", async () => {
      const controller = new AbortController()
      const run = executeChatTask(makeTask(supplied), makeExecution(), controller.signal)
      await untilSent()
      emit({ type: "session_ended", sessionId: "shared", turnId: sentTurnId() })
      controller.abort("user-cancelled")
      await run
      expect(interruptSessionMock).not.toHaveBeenCalled()
      expect(unlisten).toHaveBeenCalledTimes(1)
    })
  })

  describe("one send (ADR-0288 §7)", () => {
    const run = (overrides: Partial<ScheduledTask> = {}) =>
      executeChatTask(
        makeTask({ payload: { prompt: "hi" }, ...overrides }),
        makeExecution(),
        makeSignal()
      )

    it("stores that it is about to send before the prompt leaves", async () => {
      emitTerminalResult()
      sendPromptMock.mockImplementationOnce(async () => {
        expect(checkpointExecutionMock).toHaveBeenCalledWith(expect.anything(), {
          sessionId: "session-created",
          promptSent: true,
        })
      })
      await expect(run()).resolves.toMatchObject({ success: true })
      expect(sendPromptMock).toHaveBeenCalledTimes(1)
    })

    it("sends nothing when that cannot be stored, and may be tried again", async () => {
      checkpointExecutionMock.mockRejectedValueOnce(new Error("quota"))
      onClaudeMessageMock.mockResolvedValueOnce(() => undefined)
      const result = await run()
      expect(result).toMatchObject({ success: false, error: "quota" })
      expect(result.retryable).toBeUndefined()
      expect(sendPromptMock).not.toHaveBeenCalled()
    })

    it("does not repeat a turn that failed after it was sent", async () => {
      emitTerminalResult("session-created", { is_error: true, result: "Provider overloaded" })
      await expect(run()).resolves.toMatchObject({
        success: false,
        error: "Provider overloaded",
        retryable: false,
      })
    })

    it("does not know whether a hand-over without an answer arrived", async () => {
      onClaudeMessageMock.mockResolvedValueOnce(() => undefined)
      sendPromptMock.mockRejectedValueOnce(new Error("socket closed"))
      await expect(run()).resolves.toMatchObject({
        success: false,
        terminalReason: "delivery-uncertain",
        output: { sessionId: "session-created" },
      })
    })

    it.each([
      ["refused the send", { sendRefused: true, error: "no credentials" }, undefined],
      ["ended without a result", { error: "stream lost" }, false],
    ])("settles a turn the agent host %s", async (_name, frame, retryable) => {
      emitTerminalResult("session-created", { ...frame, type: "session_ended" })
      const result = await run()
      expect(result).toMatchObject({ success: false, error: frame.error })
      expect(result.retryable).toBe(retryable)
    })

    it("settles a turn whose agent host went away instead of waiting for its time limit", async () => {
      onClaudeMessageMock.mockImplementationOnce(async (cb) => {
        setTimeout(() => (cb as (e: unknown) => void)({ type: "sidecar_exited" }), 0)
        return () => undefined
      })
      await expect(run()).resolves.toMatchObject({
        success: false,
        terminalReason: "delivery-uncertain",
      })
    })
  })

  it("does not set an internal timer for timeout", async () => {
    emitTerminalResult()
    const task = makeTask({ payload: { prompt: "hi" } })
    const r = await executeChatTask(task, makeExecution(), makeSignal())
    expect(r.success).toBe(true)
    // The old implementation would start a setTimeout equal to task.config.timeout (300_000ms).
    // With the internal timer removed, execution resolves as soon as the sidecar
    // emits a terminal event, without waiting for a local timer.
  })
})

function makeProject(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: id,
    roots: [{ id: `${id}-root`, path: `/${id}`, isPrimary: true }],
    knowledgeBase: [],
    sessionIds: [],
    sessionCount: 0,
    messageCount: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    lastAccessedAt: new Date(0),
    ...overrides,
  } as unknown as Project
}

function resolvedActiveProject(): Project | null | undefined {
  return (resolveSendOptionsMock.mock.calls[0]?.[0] as { activeProject?: Project | null })
    ?.activeProject
}

describe("executeChatTask — owning workspace (ADR-0144)", () => {
  it("hands resolveSendOptions the task's own workspace, not the UI-active one", async () => {
    const owning = makeProject("proj-task", { customInstructions: "Run the linter first." })
    getSettingsMock.mockResolvedValueOnce({
      id: "singleton",
      alwaysAllowTools: [],
      activeProjectId: "proj-ui",
    } as unknown as Awaited<ReturnType<typeof getSettingsMock>>)
    getAllProjectsMock.mockResolvedValueOnce([makeProject("proj-ui"), owning])
    emitTerminalResult()

    const r = await executeChatTask(
      makeTask({ projectId: "proj-task", payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    // The whole row, so workspace instructions, roots (CLAUDE.md discovery,
    // additional directories) and project knowledge all resolve from it.
    expect(resolvedActiveProject()).toBe(owning)
  })

  it("resolves a reused conversation against its own workspace", async () => {
    const owning = makeProject("proj-session")
    getSessionMock.mockResolvedValueOnce({ id: "reuse", title: "x", projectId: "proj-session" })
    getAllProjectsMock.mockResolvedValueOnce([makeProject("proj-other"), owning])
    emitTerminalResult("reuse")

    await executeChatTask(
      makeTask({ payload: { prompt: "hi", sessionId: "reuse" } }),
      makeExecution(),
      makeSignal()
    )

    expect(resolvedActiveProject()).toBe(owning)
  })

  it("attributes the capability scope and the send-time workspace to the same workspace", async () => {
    const bound = makeProject("project-1")
    getSessionMock.mockResolvedValueOnce({ id: "reuse", title: "x", projectId: "proj-session" })
    getAllProjectsMock.mockResolvedValueOnce([makeProject("proj-session"), bound])
    emitTerminalResult("reuse")

    const r = await executeChatTask(
      makeTask({
        payload: {
          prompt: "hi",
          sessionId: "reuse",
          mcpServerIds: ["a"],
          executionContext: {
            location: "local",
            projectId: "project-1",
            projectRoot: "/repo",
            taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
          },
        },
      }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    // The resolver scopes the grant's MCP servers by the session it reads.
    expect(resolveSendOptionsMock.mock.calls[0]?.[0]).toMatchObject({
      session: { projectId: "project-1" },
      capabilityGrants: [expect.objectContaining({ mcpServers: { only: ["a"], add: ["a"] } })],
    })
    expect(resolvedActiveProject()).toBe(bound)
  })

  it("refuses to run, and says to rebind, when its own workspace no longer exists (A10)", async () => {
    getSettingsMock.mockResolvedValueOnce({
      id: "singleton",
      alwaysAllowTools: [],
      activeProjectId: "proj-ui",
    } as unknown as Awaited<ReturnType<typeof getSettingsMock>>)
    getAllProjectsMock.mockResolvedValueOnce([makeProject("proj-ui")])
    emitTerminalResult()

    const r = await executeChatTask(
      makeTask({ projectId: "proj-deleted", payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )

    // Neither another workspace nor none: running unbound would skip the
    // workspace's trust gate.
    expect(r.success).toBe(false)
    expect(r.error).toContain("proj-deleted")
    expect(resolveSendOptionsMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })

  it("does not read workspaces for a run no workspace owns", async () => {
    emitTerminalResult()

    await executeChatTask(makeTask({ payload: { prompt: "hi" } }), makeExecution(), makeSignal())

    expect(getAllProjectsMock).not.toHaveBeenCalled()
    expect(resolvedActiveProject()).toBeNull()
  })

  it("still runs, restricted and unverified, when the workspace read fails", async () => {
    getAllProjectsMock.mockRejectedValueOnce(new Error("db closed"))
    emitTerminalResult()

    const r = await executeChatTask(
      makeTask({ projectId: "proj-task", payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    expect(resolvedActiveProject()).toBeNull()
    expect(sendPromptMock).toHaveBeenCalled()
    // A workspace nobody could look up is not "no workspace": fail closed.
    expect(resolveSendOptionsMock.mock.calls[0]?.[0]).toMatchObject({
      workspaceRestricted: true,
      trustedWorkspaceRoots: [],
    })
    expect(r.output).toMatchObject({
      workspaceTrust: { restricted: true, untrustedRoots: [], unverified: true },
    })
  })

  it("does not adopt the UI workspace createSession stamped on an unbound task's session", async () => {
    // `createSession` falls back to the active workspace when none is passed.
    createSessionMock.mockImplementationOnce(async (input: unknown) => ({
      id: "session-created",
      ...((input as Record<string, unknown>) ?? {}),
      projectId: "proj-ui",
    }))
    getAllProjectsMock.mockResolvedValueOnce([makeProject("proj-ui")])
    emitTerminalResult()

    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    expect(getAllProjectsMock).not.toHaveBeenCalled()
    expect(resolvedActiveProject()).toBeNull()
    // resolveSendOptions scopes skills/MCP/memory by `session.projectId` first.
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as { session?: { projectId?: string } }
    expect(ctx.session?.projectId).toBeUndefined()
  })

  it("confines a leased run to its bundle aliases, not the source checkout", async () => {
    getAllProjectsMock.mockResolvedValueOnce([makeProject("project-1")])
    resolveSendOptionsMock.mockResolvedValueOnce({
      cwd: "/repo",
      confinement: { enabled: true, roots: ["/repo"] },
    } as unknown as Record<string, unknown>)
    emitTerminalResult()

    const r = await executeChatTask(
      makeTask({
        payload: {
          prompt: "hi",
          executionContext: {
            location: "local",
            projectId: "project-1",
            projectRoot: "/repo",
            taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
          },
        },
      }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.cwd).toBe("/bundle/primary")
    expect(options.confinement).toEqual({
      enabled: true,
      roots: ["/bundle/primary", "/bundle/docs"],
    })
  })

  it("moves the session's sandbox placement onto the leased alias (ADR-0224 A8)", async () => {
    const { sandboxSessionRuntime } = await import("@/lib/sandbox/session-runtime")
    const rebind = jest
      .spyOn(sandboxSessionRuntime, "rebindWorkspaceRoot")
      .mockResolvedValueOnce("sandbox-runtime:moved")
    getAllProjectsMock.mockResolvedValueOnce([makeProject("project-1")])
    resolveSendOptionsMock.mockResolvedValueOnce({
      cwd: "/repo",
      sandboxRuntimeRef: "sandbox-runtime:bound",
    } as unknown as Record<string, unknown>)
    emitTerminalResult()

    try {
      const r = await executeChatTask(
        makeTask({
          payload: {
            prompt: "hi",
            executionContext: {
              location: "local",
              projectId: "project-1",
              projectRoot: "/repo",
              taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
            },
          },
        }),
        makeExecution(),
        makeSignal()
      )

      expect(r.success).toBe(true)
      // A container placement mounts the root it was bound with; the run
      // writes in the alias, so the placement has to follow it there.
      expect(rebind).toHaveBeenCalledWith("sandbox-runtime:bound", "/bundle/primary")
      const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
      expect(options.sandboxRuntimeRef).toBe("sandbox-runtime:moved")
    } finally {
      rebind.mockRestore()
    }
  })

  it("extends confinement to the task's own additional directories", async () => {
    resolveSendOptionsMock.mockResolvedValueOnce({
      cwd: "/proj-task",
      confinement: { enabled: true, roots: ["/proj-task"] },
    } as unknown as Record<string, unknown>)
    emitTerminalResult()

    await executeChatTask(
      makeTask({ payload: { prompt: "hi", additionalDirectories: ["/shared/assets"] } }),
      makeExecution(),
      makeSignal()
    )

    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.confinement).toEqual({
      enabled: true,
      roots: ["/proj-task", "/shared/assets"],
    })
  })
})

describe("executeAgentTask", () => {
  it("rejects without prompt or characterId", async () => {
    expect(
      (await executeAgentTask(makeTask({ payload: {} }), makeExecution(), makeSignal())).error
    ).toMatch(/prompt/)
    expect(
      (
        await executeAgentTask(
          makeTask({ payload: { prompt: "hi" } }),
          makeExecution(),
          makeSignal()
        )
      ).error
    ).toMatch(/characterId/)
  })
  it("passes characterId to createSession", async () => {
    emitTerminalResult()
    await executeAgentTask(
      makeTask({ payload: { prompt: "hi", characterId: "char-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ characterId: "char-1" })
    )
  })
  it("rewrites legacy payload.agentTask to prompt", async () => {
    emitTerminalResult()
    const r = await executeAgentTask(
      makeTask({ payload: { agentTask: "do work", characterId: "c" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
    expect(sendPromptMock.mock.calls[0]?.[1]).toBe("do work")
  })
  it("journals each board execution as an independent Agent task attempt", async () => {
    emitTerminalResult()
    const execution = makeExecution()
    const result = await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      execution,
      makeSignal()
    )

    expect(result.success).toBe(true)
    expect(beginAgentTaskAttemptMock).toHaveBeenCalledWith(
      "board-1",
      expect.objectContaining({ schedulerExecutionId: execution.id })
    )
    expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({ status: "completed" })
    )
    // Nobody is asked about this one, so what follows it need not wait.
    expect(result).not.toHaveProperty("acceptance")
  })
  it("waits for a person when the attempt went to review (ADR-0288 §9)", async () => {
    settleAgentTaskAttemptMock.mockResolvedValue({ status: "review" })
    emitTerminalResult()
    const result = await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toMatchObject({ success: true, acceptance: "pending" })
  })
  it("names the conversation as the schedule's while its turn lasts, and not after", async () => {
    const cause = { rootExecutionId: "exec-0", ancestors: ["task-0", "task-1"] }
    let during: readonly string[] | undefined
    sendPromptMock.mockImplementationOnce(async (sessionId) => {
      during = await schedulesBehind({ sessionId: sessionId as string })
    })
    emitTerminalResult()
    await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c" } }),
      { ...makeExecution(), cause },
      makeSignal()
    )
    expect(during).toEqual(cause.ancestors)
    expect(await schedulesBehind({ sessionId: "session-created" })).toEqual([])
  })
  it("records how the turn ended on the attempt (ADR-0264 §5)", async () => {
    emitTerminalResult("session-created", { subtype: "success" })
    const result = await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result.success).toBe(true)
    expect(result.output?.turnOutcome).toEqual({ kind: "completed" })
    expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({ status: "completed", finishReason: "completed" })
    )
  })
  it.each([
    ["a turn ceiling", { subtype: "error_max_turns" }, "error_max_turns"],
    ["a budget ceiling", { subtype: "error_max_budget_usd" }, "error_max_budget_usd"],
    [
      "a reply cut at the token limit",
      { subtype: "success", stop_reason: "max_tokens" },
      "max_tokens",
    ],
  ])("does not count %s as success, and does not retry it", async (_label, frame, reason) => {
    emitTerminalResult("session-created", frame)
    const result = await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toMatchObject({
      success: false,
      terminalReason: "turn-incomplete",
      error: `Agent turn did not finish: ${reason}`,
    })
    expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({
        status: "failed",
        errorCode: "agent_turn_incomplete",
        finishReason: reason,
      })
    )
  })
  it("records the failure reason of a turn that failed", async () => {
    emitTerminalResult("session-created", { is_error: true, subtype: "error_during_execution" })
    const result = await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result.success).toBe(false)
    expect(result.terminalReason).toBeUndefined()
    expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({
        status: "failed",
        errorCode: "agent_execution_failed",
        finishReason: "error_during_execution",
      })
    )
  })
  it("runs an attempt as the run it names, and as a child when it has a parent (ADR-0288 §1)", async () => {
    emitTerminalResult("session-created", { subtype: "success" })
    const signal = makeSignal()
    const result = await executeAgentTask(
      makeTask({
        payload: {
          prompt: "do work",
          characterId: "c",
          agentTaskId: "board-1",
          parentRunId: "execution:delegation:d1",
        },
      }),
      makeExecution(),
      signal
    )
    expect(result.success).toBe(true)
    expect(mockLaunchChildRun).toHaveBeenCalledWith(
      expect.objectContaining({
        parentRunId: "execution:delegation:d1",
        childId: "attempt-1",
        turn: {
          runId: "execution:attempt-1",
          sourceId: "exec-1",
          schedule: {},
        },
        signal,
        target: expect.objectContaining({ kind: "agent", label: "agent-task" }),
      })
    )
    // The turn resolves its authority from the attempt's run, not the execution's.
    expect(getExecutionRun).toHaveBeenCalledWith("execution:attempt-1")
    expect(getExecutionRun).not.toHaveBeenCalledWith("exec-1")
    expect(mockChildOutcomes).toEqual([{ status: "completed" }])
    expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({ status: "completed", finishReason: "completed" })
    )
  })
  it("names the conversation on the attempt and its run before the turn is sent", async () => {
    const order: string[] = []
    placeAgentTaskAttemptMock.mockImplementation(async (_id: string, place: object) => {
      order.push(`attempt:${Object.keys(place).join()}`)
    })
    bindToolExecutionRunSessionMock.mockImplementation(async () => {
      order.push("run")
    })
    emitTerminalResult("session-created", { subtype: "success" })
    sendPromptMock.mockImplementationOnce(async () => {
      order.push("send")
    })
    await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(placeAgentTaskAttemptMock).toHaveBeenCalledWith("attempt-1", {
      sessionId: "session-created",
    })
    expect(bindToolExecutionRunSessionMock).toHaveBeenCalledWith(
      "execution:attempt-1",
      "session-created"
    )
    expect(order.slice(0, 2)).toEqual(["attempt:sessionId", "run"])
    expect(order.at(-1)).toBe("send")
  })
  it("records what the turn did, and asks for approval, on the attempt's own run", async () => {
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      setTimeout(() => {
        const emit = (event: object) =>
          (cb as (e: unknown) => void)({ type: "event", sessionId: "session-created", event })
        emit({
          type: "assistant",
          message: {
            content: [{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } }],
          },
        })
        emit({
          type: "user",
          message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
        })
        emit({ type: "result", subtype: "success" })
      }, 0)
      return () => undefined
    })
    await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(mockProducerRuns.at(-1)).toBe("execution:attempt-1")
    expect(onCaptureEventMock.mock.calls.map(([event]) => event)).toEqual([
      { type: "tool-call", id: "t1", toolName: "Read", input: { file_path: "/a" } },
      {
        type: "tool-result",
        id: "t1",
        toolName: "Read",
        input: { file_path: "/a" },
        result: "ok",
        isError: false,
      },
    ])
    expect(createUnattendedParkMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ existingRunId: "execution:attempt-1" })
    )
  })
  it("stops the Scheduler execution when the run is stopped, so all three end as cancelled", async () => {
    emitTerminalResult("session-created", { subtype: "success" })
    await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } }),
      makeExecution(),
      makeSignal()
    )
    const { stop } = mockLaunchChildRun.mock.calls[0][0] as { stop: () => Promise<void> }
    await stop()
    expect(cancelExecutionMock).toHaveBeenCalledWith("exec-1", expect.any(String))
    cancelExecutionMock.mockResolvedValue({ cancelled: false, reason: "not-owned-here" })
    await expect(stop()).rejects.toThrow(/does not hold/)
  })
  it("settles the child as failed when the turn stopped at its ceiling", async () => {
    emitTerminalResult("session-created", { subtype: "error_max_turns" })
    const result = await executeAgentTask(
      makeTask({
        payload: {
          prompt: "do work",
          characterId: "c",
          agentTaskId: "board-1",
          parentRunId: "execution:delegation:d1",
        },
      }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toMatchObject({ success: false, terminalReason: "turn-incomplete" })
    expect(mockChildOutcomes).toEqual([
      { status: "failed", error: "Agent turn did not finish: error_max_turns" },
    ])
    expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({ status: "failed", errorCode: "agent_turn_incomplete" })
    )
  })
  it("does not start an attempt whose parent run is gone", async () => {
    mockLaunchChildRun.mockResolvedValue({
      started: false,
      reason: "parent_not_found",
      detail: "execution:delegation:d1",
    })
    const result = await executeAgentTask(
      makeTask({
        payload: {
          prompt: "do work",
          characterId: "c",
          agentTaskId: "board-1",
          parentRunId: "execution:delegation:d1",
        },
      }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toMatchObject({ success: false })
    expect(result.error).toMatch(/parent_not_found: execution:delegation:d1/)
    expect(sendPromptMock).not.toHaveBeenCalled()
    expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
      "attempt-1",
      expect.objectContaining({ status: "failed", errorCode: "agent_execution_failed" })
    )
  })
  describe("one attempt, one send (ADR-0288 §1, §7)", () => {
    const board = (overrides: Partial<ScheduledTask> = {}) =>
      makeTask({
        payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" },
        config: { ...makeTask().config, maxRetries: 2, retryDelay: 1 },
        ...overrides,
      })
    const inWorktree = {
      payload: {
        prompt: "do work",
        characterId: "c",
        agentTaskId: "board-1",
        executionContext: {
          location: "managedWorktree",
          projectId: "project-1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task", workspaceKey: "session" },
        },
      },
    }

    it("tries again before the send inside the attempt, in the same conversation", async () => {
      openWorkspaceBundleTurnLeaseMock.mockRejectedValueOnce(new Error("disk busy"))
      emitTerminalResult("session-created", { subtype: "success" })
      const result = await executeAgentTask(board(inWorktree), makeExecution(), makeSignal())
      expect(result.success).toBe(true)
      expect(beginAgentTaskAttemptMock).toHaveBeenCalledTimes(1)
      expect(mockLaunchChildRun).toHaveBeenCalledTimes(1)
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(sendPromptMock).toHaveBeenCalledTimes(1)
      // A workspace turn is opened once, so the second try has its own.
      const turns = openWorkspaceBundleTurnLeaseMock.mock.calls.map(
        ([, , input]) => (input as { turnId: string }).turnId
      )
      expect(turns).toEqual(["exec-1", "exec-1:try-2"])
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledTimes(1)
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
        "attempt-1",
        expect.objectContaining({ status: "completed" })
      )
    })

    it("reports failure only when the tries are used up, and leaves the Scheduler none", async () => {
      openWorkspaceBundleTurnLeaseMock.mockRejectedValue(new Error("disk busy"))
      const result = await executeAgentTask(board(inWorktree), makeExecution(), makeSignal())
      expect(openWorkspaceBundleTurnLeaseMock).toHaveBeenCalledTimes(3)
      expect(result).toMatchObject({ success: false, retryable: false })
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledTimes(1)
      // What the attempt was to go on from waits for the next one.
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
        "attempt-1",
        expect.objectContaining({ status: "failed", unsent: true })
      )
      expect(sendPromptMock).not.toHaveBeenCalled()
    })

    it("does not wait to repeat what would be refused again", async () => {
      resolveCharacterByIdMock.mockResolvedValue(undefined)
      const result = await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(resolveCharacterByIdMock).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({ success: false, retryable: false })
    })

    it("sends the instruction once however often settling the workspace fails", async () => {
      settleTaskWorkspaceMock.mockRejectedValue(new Error("disk full"))
      emitTerminalResult("session-created", { subtype: "success", result: "All done" })
      const result = await executeAgentTask(board(inWorktree), makeExecution(), makeSignal())
      settleTaskWorkspaceMock.mockReset().mockResolvedValue([])
      expect(sendPromptMock).toHaveBeenCalledTimes(1)
      expect(result).toMatchObject({ success: false, terminalReason: "result-not-saved" })
      const [, settled] = settleAgentTaskAttemptMock.mock.calls[0] as unknown as [
        string,
        { status: string; errorCode: string; result: string },
      ]
      expect(settled).toMatchObject({ status: "failed", errorCode: "agent_result_not_saved" })
      expect(JSON.parse(settled.result)).toMatchObject({ text: "All done" })
    })

    it("saves the attempt again, never the work", async () => {
      settleAgentTaskAttemptMock.mockRejectedValueOnce(new Error("busy"))
      emitTerminalResult("session-created", { subtype: "success" })
      const result = await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(result.success).toBe(true)
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledTimes(2)
      expect(sendPromptMock).toHaveBeenCalledTimes(1)
    })

    it("closes the attempt without a result it cannot store, which the execution keeps", async () => {
      settleAgentTaskAttemptMock.mockImplementation(async (_id: string, input: object) => {
        if ("result" in input) throw new Error("too large")
      })
      emitTerminalResult("session-created", { subtype: "success", result: "All done" })
      const result = await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(result).toMatchObject({
        success: false,
        terminalReason: "result-not-saved",
        output: { text: "All done" },
      })
      expect(settleAgentTaskAttemptMock).toHaveBeenLastCalledWith("attempt-1", {
        status: "failed",
        errorCode: "agent_result_not_saved",
        errorMessage: expect.stringContaining("too large"),
      })
    })

    it.each([
      ["user-cancelled", "cancelled", "agent_execution_failed", "cancelled"],
      ["execution-timeout", "failed", "agent_execution_timeout", "failed"],
      ["scheduler-stopped", "failed", "agent_execution_interrupted", "failed"],
    ])("ends an attempt stopped by %s as %s", async (reason, status, errorCode, run) => {
      const controller = new AbortController()
      onClaudeMessageMock.mockImplementationOnce(async (cb) => {
        controller.signal.addEventListener("abort", () =>
          setTimeout(() => (cb as (e: unknown) => void)(endOfTurn), 0)
        )
        return () => undefined
      })
      sendPromptMock.mockImplementationOnce(async () => controller.abort(reason))
      await executeAgentTask(board(), makeExecution(), controller.signal)
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
        "attempt-1",
        expect.objectContaining({ status, errorCode })
      )
      expect(mockChildOutcomes).toEqual([expect.objectContaining({ status: run })])
    })
  })
  describe("an attempt that goes on from another one (ADR-0288 §4, §8)", () => {
    const board = () =>
      makeTask({
        projectId: "project-1",
        payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" },
      })
    const continues = {
      attemptId: "attempt-0",
      kind: "rework",
      by: { kind: "human" },
      at: 1,
      reason: "Add the sources",
    }
    beforeEach(() => {
      beginAgentTaskAttemptMock.mockResolvedValue({ id: "attempt-1", continues })
      getAgentTaskAttemptMock.mockResolvedValue({
        id: "attempt-0",
        sessionId: "session-0",
        result: JSON.stringify({ text: "Three findings", sessionId: "session-0" }),
      })
    })
    const prompt = () => sendPromptMock.mock.calls[0]![1] as string

    it("runs in that attempt's conversation and says only what has to change", async () => {
      // Where the person has moved the conversation to since is not where the task works.
      getSessionMock.mockResolvedValue({
        id: "session-0",
        projectId: "elsewhere",
        engineSession: { engine: "claude-agent-sdk", nativeId: "engine-0" },
      })
      emitTerminalResult("session-0", { subtype: "success" })
      const result = await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(result.success).toBe(true)
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(sendPromptMock.mock.calls[0]![0]).toBe("session-0")
      expect(prompt()).toContain("Add the sources")
      expect(prompt()).not.toContain("do work")
      expect(mockLaunchChildRun).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: "session-0" })
      )
      expect(placeAgentTaskAttemptMock).toHaveBeenCalledWith("attempt-1", {
        sessionId: "session-0",
      })
      expect(resolveSendOptionsMock.mock.calls[0]![0]).toMatchObject({
        activeProject: { id: "project-1" },
      })
    })

    it("says the task again when that attempt never got as far as its engine", async () => {
      getSessionMock.mockResolvedValue({ id: "session-0", projectId: "project-1" })
      emitTerminalResult("session-0", { subtype: "success" })
      await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(sendPromptMock.mock.calls[0]![0]).toBe("session-0")
      expect(prompt()).toMatch(/do work.*Add the sources/s)
    })

    it("opens another conversation when that one was deleted, and says so", async () => {
      emitTerminalResult("session-created", { subtype: "success" })
      await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(createSessionMock).toHaveBeenCalledTimes(1)
      expect(prompt()).toMatch(/do work.*Add the sources.*Three findings/s)
      expect(placeAgentTaskAttemptMock).toHaveBeenCalledWith("attempt-1", {
        continues: { ...continues, newConversation: true },
      })
    })

    it("gives the attempt the instructions that waited for it", async () => {
      beginAgentTaskAttemptMock.mockResolvedValue({ id: "attempt-1" })
      getAgentTaskMock.mockResolvedValue({
        comments: [
          { id: "1", text: "Use the new API", sentTo: "next", attemptId: "attempt-1" },
          { id: "2", text: "A note" },
        ],
      })
      emitTerminalResult("session-created", { subtype: "success" })
      await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(prompt()).toMatch(/^do work.*Use the new API/s)
      expect(prompt()).not.toContain("A note")
    })

    it("waits for the turn a person has running in that conversation", async () => {
      getSessionMock.mockResolvedValue({ id: "session-0" })
      const theirs = await acquireSessionTurnLease("session-0")
      emitTerminalResult("session-0", { subtype: "success" })
      const run = executeAgentTask(board(), makeExecution(), makeSignal())
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(sendPromptMock).not.toHaveBeenCalled()
      await theirs!()
      await expect(run).resolves.toMatchObject({ success: true })
      // And it is free again afterwards.
      const next = await acquireSessionTurnLease("session-0", true)
      expect(next).not.toBeNull()
      await next!()
    })
  })

  describe("a task with a conversation of its own (ADR-0290 §3)", () => {
    const board = () =>
      makeTask({
        projectId: "project-1",
        payload: { prompt: "do work", characterId: "assistant", agentTaskId: "board-1" },
      })
    beforeEach(() => {
      beginAgentTaskAttemptMock.mockResolvedValue({ id: "attempt-1" })
      getAgentTaskMock.mockResolvedValue({ id: "board-1", conversationId: "chat-2" })
    })

    it("works in it from the first attempt on", async () => {
      getSessionMock.mockResolvedValue({ id: "chat-2", projectId: "project-1" })
      emitTerminalResult("chat-2", { subtype: "success" })
      await expect(executeAgentTask(board(), makeExecution(), makeSignal())).resolves.toMatchObject(
        { success: true }
      )
      expect(createSessionMock).not.toHaveBeenCalled()
      // The conversation has no agent, so there is none to look for.
      expect(resolveCharacterByIdMock).not.toHaveBeenCalled()
      expect(sendPromptMock.mock.calls[0]!.slice(0, 2)).toEqual(["chat-2", "do work"])
      expect(placeAgentTaskAttemptMock).toHaveBeenCalledWith("attempt-1", { sessionId: "chat-2" })
      expect(runExternalAttemptMock).not.toHaveBeenCalled()
    })

    it("is told which window of the desktop it has, and takes no other one's turn", async () => {
      const window = { processId: 1, windowId: 2, appName: "Notes", title: "Groceries" }
      getSessionMock.mockResolvedValue({
        id: "chat-2",
        projectId: "project-1",
        desktopWindow: window,
      })
      emitTerminalResult("chat-2", { subtype: "success" })
      await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(assertDesktopFreeMock).toHaveBeenCalledWith(expect.objectContaining({ id: "board-1" }))
      expect(sendPromptMock.mock.calls[0]![1]).toContain('"Notes: Groceries"')

      sendPromptMock.mockClear()
      assertDesktopFreeMock.mockRejectedValueOnce(new Error("Another task uses the desktop: Form"))
      await expect(executeAgentTask(board(), makeExecution(), makeSignal())).resolves.toMatchObject(
        { success: false, error: expect.stringContaining("Another task uses the desktop") }
      )
      expect(sendPromptMock).not.toHaveBeenCalled()
      expect(settleAgentTaskAttemptMock).toHaveBeenLastCalledWith(
        "attempt-1",
        expect.objectContaining({ status: "failed" })
      )
    })

    it("lets the chat's command review answer while the person is on its call", async () => {
      getSessionMock.mockResolvedValue({ id: "chat-2", projectId: "project-1" })
      getAgentTaskMock.mockResolvedValue({
        id: "board-1",
        conversationId: "chat-2",
        dispatchedBy: { sessionId: "chat-1", callId: "call-1" },
      })
      reviewSessionToolMock.mockResolvedValueOnce({ decision: "allow", source: "rule", reason: "" })
      onClaudeMessageMock.mockImplementationOnce(async (cb) => {
        const cast = cb as (e: unknown) => void
        const event = { sessionId: "chat-2", type: "permission_request" }
        setTimeout(
          () => cast({ ...event, requestId: "req-1", toolName: "Bash", input: { command: "ls" } }),
          0
        )
        setTimeout(() => cast({ sessionId: "chat-2", type: "result", subtype: "success" }), 20)
        return () => undefined
      })
      const hangUp = enterLiveVoiceCall("chat-1")
      try {
        await executeAgentTask(board(), makeExecution(), makeSignal())
      } finally {
        hangUp()
      }
      expect(reviewSessionToolMock).toHaveBeenCalledWith(
        expect.objectContaining({ toolName: "Bash", sessionId: "chat-2" }),
        expect.anything()
      )
      expect(approveToolMock).toHaveBeenCalledWith(
        "chat-2",
        "req-1",
        "allow",
        undefined,
        undefined,
        undefined,
        { authority: "policy-rule" }
      )
      expect(parkOutcomeMock).not.toHaveBeenCalled()
    })

    it("says so when the conversation's agent is gone, and uses no other", async () => {
      getSessionMock.mockResolvedValue({
        id: "chat-2",
        projectId: "project-1",
        characterId: "writer",
      })
      resolveCharacterByIdMock.mockResolvedValue(undefined)
      await expect(executeAgentTask(board(), makeExecution(), makeSignal())).resolves.toMatchObject(
        { success: false, retryable: false, error: 'Agent "writer" not found' }
      )
      expect(sendPromptMock).not.toHaveBeenCalled()
    })

    it("does not do the work elsewhere when that conversation was deleted", async () => {
      getSessionMock.mockResolvedValue(undefined)
      await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(createSessionMock).not.toHaveBeenCalled()
      expect(sendPromptMock).not.toHaveBeenCalled()
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
        "attempt-1",
        expect.objectContaining({
          status: "failed",
          errorMessage: expect.stringContaining("was deleted"),
        })
      )
    })

    it("makes the conversation's checkout with the first attempt, and tries that again too", async () => {
      const bare = {
        id: "chat-2",
        projectId: "project-1",
        runtimeRef: { kind: "external", agentId: "codex" },
        executionContext: { location: "managedWorktree", projectId: "project-1" },
      }
      const own = {
        ...bare,
        executionContext: { ...bare.executionContext, execution: { bundleId: "bundle-1" } },
      }
      getSessionMock.mockResolvedValue(bare)
      withOwnCheckoutMock.mockRejectedValueOnce(new Error("disk busy")).mockResolvedValueOnce(own)
      runExternalAttemptMock.mockImplementation(async ({ send }) => {
        await send.begin()
        return { success: true, output: { turnOutcome: { kind: "completed" } } }
      })
      const twice = { ...board(), config: { ...board().config, maxRetries: 1, retryDelay: 1 } }
      await expect(executeAgentTask(twice, makeExecution(), makeSignal())).resolves.toMatchObject({
        success: true,
      })
      expect(withOwnCheckoutMock).toHaveBeenCalledTimes(2)
      expect(withOwnCheckoutMock).toHaveBeenLastCalledWith(
        bare,
        expect.objectContaining({ id: "project-1" }),
        expect.objectContaining({ id: "execution:attempt-1" })
      )
      expect(runExternalAttemptMock).toHaveBeenCalledTimes(1)
      expect(runExternalAttemptMock.mock.calls[0]![0]).toMatchObject({ session: own })
    })

    it("runs on the external agent the conversation belongs to", async () => {
      const session = {
        id: "chat-2",
        projectId: "project-1",
        runtimeRef: { kind: "external", agentId: "codex" },
      }
      getSessionMock.mockResolvedValue(session)
      runExternalAttemptMock.mockImplementation(async ({ onModel, send }) => {
        await onModel("gpt-x")
        await send.begin({ sessionId: "chat-2" })
        return {
          success: true,
          output: { sessionId: "chat-2", text: "Done", turnOutcome: { kind: "completed" } },
        }
      })
      await expect(executeAgentTask(board(), makeExecution(), makeSignal())).resolves.toMatchObject(
        { success: true }
      )
      expect(runExternalAttemptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          agentId: "codex",
          session,
          prompt: { whole: "do work", next: "do work" },
          runId: "execution:attempt-1",
        })
      )
      expect(sendPromptMock).not.toHaveBeenCalled()
      expect(placeAgentTaskAttemptMock).toHaveBeenCalledWith("attempt-1", { sessionId: "chat-2" })
      expect(placeAgentTaskAttemptMock).toHaveBeenCalledWith("attempt-1", { model: "gpt-x" })
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
        "attempt-1",
        expect.objectContaining({ status: "completed" })
      )
    })

    it("sends the agent what the conversation's chat would, in the leased folder", async () => {
      const session = {
        id: "chat-2",
        projectId: "somewhere-else",
        characterId: "writer",
        runtimeRef: { kind: "external", agentId: "codex" },
      }
      getSessionMock.mockResolvedValue(session)
      resolveSendOptionsMock.mockResolvedValue({
        systemPrompt: "You are the writer",
        confinement: { enabled: true, roots: ["/project"] },
        trustedWorkspaceRoots: ["/project"],
      })
      let options: unknown
      runExternalAttemptMock.mockImplementation(async ({ resolveOptions, send }) => {
        options = await resolveOptions(
          {
            lease: { primaryAlias: "/copy", additionalAliases: [] },
            bundle: null,
            root: "/project",
          },
          { official: true, takesTools: false },
          { theme: "dark" }
        )
        await send.begin()
        return { success: true, output: { turnOutcome: { kind: "completed" } } }
      })
      await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(resolveSendOptionsMock).toHaveBeenCalledWith(
        expect.objectContaining({
          session: { ...session, projectId: "project-1" },
          appSettings: { theme: "dark" },
          activeProject: expect.objectContaining({ id: "project-1" }),
          agentMode: null,
          externalRuntimeId: "codex",
          skillRenderMode: "full",
          personalCredentialContext: {
            sessionId: "chat-2",
            executionRunId: "execution:attempt-1",
            externalEngine: true,
          },
        })
      )
      expect(options).toEqual({
        systemPrompt: "You are the writer",
        cwd: "/copy",
        additionalDirectories: [],
        confinement: { enabled: true, roots: ["/copy"] },
        trustedWorkspaceRoots: ["/copy"],
      })
    })
  })

  describe("the conversation of an attempt", () => {
    const board = () =>
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } })

    it("keeps what was asked in it and which engine conversation it is", async () => {
      onClaudeMessageMock.mockImplementationOnce(async (cb) => {
        const emit = cb as (event: unknown) => void
        setTimeout(() => {
          emit({
            type: "sdk_session_id",
            sessionId: "session-created",
            sdkSessionId: "engine-1",
            runtimeAdapter: "claude-agent-sdk",
          })
          emit({ type: "result", sessionId: "session-created", subtype: "success", result: "Hi" })
        }, 0)
        return () => undefined
      })
      await executeAgentTask(board(), makeExecution(), makeSignal())
      expect(recordConversationMock).toHaveBeenCalledWith(
        "session-created",
        "claude-agent-sdk",
        "engine-1",
        expect.anything()
      )
      const { turnId } = sendPromptMock.mock.calls[0]![2] as { turnId: string }
      expect(writeMessageMock.mock.calls).toEqual([
        [
          "session-created",
          { id: turnId, role: "user", parts: [{ type: "text", text: "do work" }] },
        ],
      ])
    })

    it("keeps the answer too on a Host, where no chat page does", async () => {
      const globals = globalThis as Record<string, unknown>
      globals.__COGNIA_HEADLESS__ = true
      try {
        emitTerminalResult("session-created", { subtype: "success", result: "All done" })
        await executeAgentTask(board(), makeExecution(), makeSignal())
      } finally {
        delete globals.__COGNIA_HEADLESS__
      }
      expect(writeMessageMock).toHaveBeenLastCalledWith("session-created", {
        id: expect.stringMatching(/:reply$/),
        role: "assistant",
        parts: [{ type: "text", text: "All done" }],
      })
    })

    it("does not fail the work when the conversation cannot be written", async () => {
      writeMessageMock.mockRejectedValue(new Error("disk full"))
      emitTerminalResult("session-created", { subtype: "success" })
      await expect(executeAgentTask(board(), makeExecution(), makeSignal())).resolves.toMatchObject(
        { success: true }
      )
    })
  })

  describe("stopping an attempt (ADR-0288 §8)", () => {
    const board = () =>
      makeTask({ payload: { prompt: "do work", characterId: "c", agentTaskId: "board-1" } })
    let emit: (event: Record<string, unknown>) => void
    beforeEach(() => {
      onClaudeMessageMock.mockImplementationOnce(async (cb) => {
        emit = cb as typeof emit
        return () => undefined
      })
    })
    const untilSent = async () => {
      while (sendPromptMock.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 0))
    }

    it("ends only once the agent's turn has, and keeps what it had said", async () => {
      const controller = new AbortController()
      const run = executeAgentTask(board(), makeExecution(), controller.signal)
      await untilSent()
      emit({
        type: "event",
        sessionId: "session-created",
        event: { type: "assistant", message: { content: [{ type: "text", text: "Half of it" }] } },
      })
      controller.abort("user-cancelled")
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(interruptSessionMock).toHaveBeenCalledWith("session-created")
      expect(settleAgentTaskAttemptMock).not.toHaveBeenCalled()

      emit(endOfTurn)
      await run
      const [, settled] = settleAgentTaskAttemptMock.mock.calls[0] as [
        string,
        { status: string; result: string },
      ]
      expect(settled.status).toBe("cancelled")
      expect(JSON.parse(settled.result)).toMatchObject({ text: "Half of it" })
    })

    it("does not call it stopped when nothing shows that the agent did", async () => {
      const controller = new AbortController()
      const run = executeAgentTask(board(), makeExecution(), controller.signal)
      await untilSent()
      jest.useFakeTimers({ doNotFake: ["setImmediate", "queueMicrotask", "nextTick"] })
      try {
        controller.abort("user-cancelled")
        await jest.advanceTimersByTimeAsync(59_000)
        expect(settleAgentTaskAttemptMock).not.toHaveBeenCalled()
        await jest.advanceTimersByTimeAsync(2_000)
      } finally {
        jest.useRealTimers()
      }
      await run
      expect(settleAgentTaskAttemptMock).toHaveBeenCalledWith(
        "attempt-1",
        expect.objectContaining({ status: "failed", errorCode: "agent_stop_unconfirmed" })
      )
      expect(mockChildOutcomes).toEqual([expect.objectContaining({ status: "failed" })])
    })
  })

  it("runs an agent task that is not on the board without a run of its own", async () => {
    emitTerminalResult("session-created", { subtype: "success" })
    await executeAgentTask(
      makeTask({ payload: { prompt: "do work", characterId: "c" } }),
      makeExecution(),
      makeSignal()
    )
    expect(mockLaunchChildRun).not.toHaveBeenCalled()
    expect(beginAgentTaskAttemptMock).not.toHaveBeenCalled()
    expect(getExecutionRun).toHaveBeenCalledWith("exec-1")
  })
  it("fails without minting a session when the agent no longer exists", async () => {
    resolveCharacterByIdMock.mockResolvedValueOnce(undefined)
    const r = await executeAgentTask(
      makeTask({ payload: { prompt: "hi", characterId: "gone" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r).toMatchObject({ success: false, error: 'Agent "gone" not found' })
    expect(createSessionMock).not.toHaveBeenCalled()
    expect(sendPromptMock).not.toHaveBeenCalled()
  })
  it("rejects undefined payload", async () => {
    const r = await executeAgentTask(
      makeTask({ payload: undefined }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
  })
})

describe("executeSkillTask", () => {
  it("rejects without prompt or skillId", async () => {
    expect(
      (await executeSkillTask(makeTask({ payload: {} }), makeExecution(), makeSignal())).error
    ).toMatch(/prompt/)
    expect(
      (
        await executeSkillTask(
          makeTask({ payload: { prompt: "hi" } }),
          makeExecution(),
          makeSignal()
        )
      ).error
    ).toMatch(/skillId/)
  })
  it("rejects undefined payload", async () => {
    const r = await executeSkillTask(
      makeTask({ payload: undefined }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
  })
  it("attaches the task's skill as an explicit ephemeral skill", async () => {
    listEnabledSkillsByIdsMock.mockResolvedValueOnce([
      { id: "skill-1", allowedTools: ["TodoWrite"] },
    ])
    emitTerminalResult()
    const r = await executeSkillTask(
      makeTask({ payload: { prompt: "hi", skillId: "skill-1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
    expect(listEnabledSkillsByIdsMock).toHaveBeenCalledWith(["skill-1"])
    const ctx = resolveSendOptionsMock.mock.calls[0]?.[0] as { ephemeralSkillIds?: string[] }
    expect(ctx.ephemeralSkillIds).toEqual(["skill-1"])
  })
  it("accepts a plugin-contributed skill", async () => {
    getPluginSkillMock.mockReturnValueOnce({ id: "plugin:skill" })
    emitTerminalResult()
    const r = await executeSkillTask(
      makeTask({ payload: { prompt: "hi", skillId: "plugin:skill" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
  })
  it("stops for good, before a model call, when the skill cannot reach the run", async () => {
    getPluginSkillMock.mockReturnValueOnce({ id: "plugin:hosted" })
    const refusal = new ChosenSkillError([
      { id: "plugin:hosted", name: "Hosted", reason: "managed" },
    ])
    resolveSendOptionsMock.mockRejectedValueOnce(refusal)
    const r = await executeSkillTask(
      makeTask({ payload: { prompt: "hi", skillId: "plugin:hosted" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r).toMatchObject({ success: false, retryable: false, error: refusal.message })
    expect(sendPromptMock).not.toHaveBeenCalled()
  })
  it("does not run without a skill its conversation has switched off", async () => {
    listEnabledSkillsByIdsMock.mockResolvedValueOnce([{ id: "skill-1" }])
    getSessionMock.mockResolvedValueOnce({ id: "reuse", title: "x", disabledSkillIds: ["skill-1"] })
    const r = await executeSkillTask(
      makeTask({
        payload: { prompt: "hi", skillId: "skill-1", sessionId: "reuse" },
      }),
      makeExecution(),
      makeSignal()
    )
    expect(r).toMatchObject({
      success: false,
      retryable: false,
      error: expect.stringContaining('Skill "skill-1" is turned off'),
    })
    expect(sendPromptMock).not.toHaveBeenCalled()
  })
  it("fails when the task's skill is not enabled anywhere", async () => {
    const r = await executeSkillTask(
      makeTask({ payload: { prompt: "hi", skillId: "missing" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r).toMatchObject({ success: false, error: 'Skill "missing" is not enabled' })
    expect(sendPromptMock).not.toHaveBeenCalled()
  })
})

describe("chat-style runs — Workspace Trust", () => {
  /** The owning workspace, rooted where the tests' leases expect it. */
  function trustProject(roots: Array<{ id: string; path: string }>): Project {
    return {
      id: "project-1",
      name: "project-1",
      roots: roots.map((root, index) => ({ ...root, isPrimary: index === 0 })),
      knowledgeBase: [],
      sessionIds: [],
      sessionCount: 0,
      messageCount: 0,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      lastAccessedAt: new Date(0),
    } as unknown as Project
  }

  function sendCtx(): { workspaceRestricted?: boolean; trustedWorkspaceRoots?: string[] } {
    return resolveSendOptionsMock.mock.calls[0]?.[0] as {
      workspaceRestricted?: boolean
      trustedWorkspaceRoots?: string[]
    }
  }

  /** Stamp the trust proof the way `resolveSendOptions` does, from its ctx. */
  function echoTrustProof(base: Record<string, unknown> = {}) {
    resolveSendOptionsMock.mockImplementationOnce(async (ctx) => {
      const roots = (ctx as { trustedWorkspaceRoots?: string[] }).trustedWorkspaceRoots
      return { ...base, ...(roots?.length ? { trustedWorkspaceRoots: roots } : {}) }
    })
  }

  const ownedTask = (payload: Record<string, unknown> = {}) =>
    makeTask({ projectId: "project-1", payload: { prompt: "hi", ...payload } })

  it("runs an untrusted workspace in Restricted Mode and completes, naming the roots", async () => {
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    isWorkspaceTrustedMock.mockResolvedValue(false)
    emitTerminalResult()

    const r = await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(isWorkspaceTrustedMock).toHaveBeenCalledWith("/repo")
    expect(sendCtx()).toMatchObject({ workspaceRestricted: true, trustedWorkspaceRoots: [] })
    // It still ran: read-only work in an untrusted checkout is allowed, and a
    // turn that asked for nothing is not failed (nor counted toward auto-pause).
    expect(sendPromptMock).toHaveBeenCalled()
    expect(r.success).toBe(true)
    expect(r.terminalReason).toBeUndefined()
    expect(r.output).toMatchObject({
      workspaceTrust: { restricted: true, untrustedRoots: ["/repo"] },
    })
    expect(r.output).not.toHaveProperty("status")
    expect((r.output as { workspaceTrust: object }).workspaceTrust).not.toHaveProperty("unverified")
  })

  it("keeps Restricted Mode when the payload denies a tool or allows a mutator", async () => {
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    isWorkspaceTrustedMock.mockResolvedValue(false)
    // What `resolveSendOptions` returns for a restricted send.
    resolveSendOptionsMock.mockResolvedValueOnce({
      allowedTools: ["Read"],
      disallowedTools: ["Bash", "Edit", "Write"],
    } as unknown as Record<string, unknown>)
    emitTerminalResult()

    await executeChatTask(
      ownedTask({ disallowedTools: ["WebSearch"], allowedTools: ["Bash"] }),
      makeExecution(),
      makeSignal()
    )

    // The payload reaches the resolver, which owns Restricted Mode; nothing
    // after it can hand back a tool the restriction removed.
    expect(sendCtx()).toMatchObject({
      workspaceRestricted: true,
      capabilityGrants: [
        expect.objectContaining({ tools: { add: ["Bash"], deny: ["WebSearch"] } }),
      ],
    })
    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.disallowedTools).toEqual(["Bash", "Edit", "Write"])
    expect(options.allowedTools).toEqual(["Read"])
  })

  it("never lets a trusted run's payload disallowedTools replace the resolved denials", async () => {
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    resolveSendOptionsMock.mockResolvedValueOnce({
      disallowedTools: ["Old", "New"],
    } as unknown as Record<string, unknown>)
    emitTerminalResult()

    await executeChatTask(ownedTask({ disallowedTools: ["New"] }), makeExecution(), makeSignal())

    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.disallowedTools).toEqual(["Old", "New"])
  })

  it("names only the roots that lack a grant", async () => {
    getAllProjectsMock.mockResolvedValueOnce([
      trustProject([
        { id: "r1", path: "/repo" },
        { id: "r2", path: "/docs" },
      ]),
    ])
    isWorkspaceTrustedMock.mockImplementation(async (path) => path === "/repo")
    emitTerminalResult()

    const r = await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(sendCtx()).toMatchObject({ workspaceRestricted: true, trustedWorkspaceRoots: [] })
    expect(r.output).toMatchObject({ workspaceTrust: { untrustedRoots: ["/docs"] } })
  })

  it("sends the trust proof for a trusted workspace and completes normally", async () => {
    getAllProjectsMock.mockResolvedValueOnce([
      trustProject([
        { id: "r1", path: "/repo" },
        { id: "r2", path: "/docs" },
      ]),
    ])
    emitTerminalResult()

    const r = await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(sendCtx()).toMatchObject({
      workspaceRestricted: false,
      trustedWorkspaceRoots: ["/repo", "/docs"],
    })
    expect(r.success).toBe(true)
    expect(r.output).not.toHaveProperty("workspaceTrust")
  })

  it("reports denied tools and untrusted roots together", async () => {
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    isWorkspaceTrustedMock.mockResolvedValue(false)
    onClaudeMessageMock.mockImplementationOnce(async (cb) => {
      const cast = cb as (e: unknown) => void
      setTimeout(
        () =>
          cast({
            sessionId: "session-created",
            type: "permission_request",
            requestId: "req-1",
            toolName: "WebFetch",
            input: {},
          }),
        0
      )
      setTimeout(() => cast({ sessionId: "session-created", type: "result" }), 5)
      return () => undefined
    })

    const r = await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(r.error).toBe(
      "needs approval: WebFetch; workspace not trusted (/repo), so the run had no disk or host-mutating tools"
    )
    expect(r.output).toMatchObject({
      status: "needs_approval",
      needsApproval: [expect.objectContaining({ toolName: "WebFetch" })],
      workspaceTrust: { restricted: true, untrustedRoots: ["/repo"] },
    })
  })

  it("gates agent and skill runs through the same runner", async () => {
    getAllProjectsMock.mockResolvedValue([trustProject([{ id: "r1", path: "/repo" }])])
    isWorkspaceTrustedMock.mockResolvedValue(false)

    emitTerminalResult()
    const agent = await executeAgentTask(
      makeTask({
        type: "agent",
        projectId: "project-1",
        payload: { prompt: "hi", characterId: "c" },
      }),
      makeExecution(),
      makeSignal()
    )
    emitTerminalResult()
    listEnabledSkillsByIdsMock.mockResolvedValueOnce([{ id: "s" }])
    const skill = await executeSkillTask(
      makeTask({ type: "skill", projectId: "project-1", payload: { prompt: "hi", skillId: "s" } }),
      makeExecution(),
      makeSignal()
    )

    expect(agent.output).toMatchObject({ workspaceTrust: { restricted: true } })
    expect(skill.output).toMatchObject({ workspaceTrust: { restricted: true } })
    for (const [ctx] of resolveSendOptionsMock.mock.calls) {
      expect(ctx).toMatchObject({ workspaceRestricted: true })
    }
  })

  it("gates the headless brain the same as the desktop", async () => {
    // Not Tauri, but it holds the checkout: `!isTauri()` would wave it through.
    hostState.tauri = false
    hostState.platform = "headless"
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    isWorkspaceTrustedMock.mockResolvedValue(false)
    emitTerminalResult()

    const r = await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(sendCtx()).toMatchObject({ workspaceRestricted: true })
    expect(r.output).toMatchObject({ workspaceTrust: { restricted: true } })
  })

  it("never reaches the trust gate on a host without the sidecar", async () => {
    hostState.tauri = false
    hostState.platform = "mobile"
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])

    const r = await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(r).toMatchObject({ success: false, terminalReason: "unsupported-on-host" })
    expect(isWorkspaceTrustedMock).not.toHaveBeenCalled()
  })

  it("follows the Host, whatever an app setting once said (D23)", async () => {
    // A stale pre-D23 switch in the settings row no longer bypasses anything.
    getSettingsMock.mockResolvedValueOnce({
      id: "singleton",
      alwaysAllowTools: [],
      workspaceTrust: { enabled: false },
    } as unknown as Awaited<ReturnType<typeof getSettingsMock>>)
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    isWorkspaceTrustedMock.mockResolvedValue(false)
    emitTerminalResult()

    await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(isWorkspaceTrustedMock).toHaveBeenCalledWith("/repo")
    expect(sendCtx()).toMatchObject({ workspaceRestricted: true, trustedWorkspaceRoots: [] })
  })

  it("does not gate a run no workspace owns", async () => {
    emitTerminalResult()

    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )

    expect(isWorkspaceTrustedMock).not.toHaveBeenCalled()
    expect(sendCtx()).toMatchObject({ workspaceRestricted: false })
    expect(r.success).toBe(true)
  })

  it("fails closed when the trust ledger cannot be read", async () => {
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    isWorkspaceTrustedMock.mockRejectedValue(new Error("db closed"))
    emitTerminalResult()

    const r = await executeChatTask(ownedTask(), makeExecution(), makeSignal())

    expect(sendCtx()).toMatchObject({ workspaceRestricted: true, trustedWorkspaceRoots: [] })
    expect(r.success).toBe(true)
    expect(r.output).toMatchObject({
      workspaceTrust: { restricted: true, untrustedRoots: ["/repo"], unverified: true },
    })
  })

  it("carries the trust proof onto a leased run's alias", async () => {
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    echoTrustProof({ cwd: "/repo" })
    emitTerminalResult()

    const r = await executeChatTask(
      ownedTask({
        executionContext: {
          location: "local",
          projectId: "project-1",
          projectRoot: "/repo",
          taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
        },
      }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.cwd).toBe("/bundle/primary")
    // The sidecar honours only a trusted root that is active for the send.
    expect(options.trustedWorkspaceRoots).toEqual(["/bundle/primary"])
  })

  it("maps each root of a borrowed canonical bundle to its own alias", async () => {
    getAllProjectsMock.mockResolvedValueOnce([
      trustProject([
        { id: "root-primary", path: "/live/repo" },
        { id: "root-docs", path: "/live/docs" },
      ]),
    ])
    getSessionMock.mockResolvedValueOnce({
      id: "session-1",
      projectId: "project-1",
      executionContext: {
        execution: {
          mode: "managed",
          bundleId: "bundle-1",
          base: { kind: "remoteDefault" },
          roots: [
            { logicalRootId: "root-primary", role: "primary", aliasPath: "/live/repo" },
            { logicalRootId: "root-docs", role: "additional", aliasPath: "/live/docs" },
          ],
        },
        location: "managedWorktree",
        projectId: "project-1",
        projectRoot: "/live/repo",
        taskWorkspace: { taskId: "task-workspace:session-1", workspaceKey: "session-1" },
      },
    })
    echoTrustProof({ cwd: "/live/repo" })
    emitTerminalResult("session-1")

    const r = await executeChatTask(
      makeTask({ payload: { prompt: "hi", sessionId: "session-1" } }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.trustedWorkspaceRoots).toEqual(["/bundle/primary", "/bundle/docs"])
  })

  it("does not extend a grant to an alias whose source is not the trusted root", async () => {
    // Trust is per exact root: the lease checks out a subdirectory nobody trusted.
    getAllProjectsMock.mockResolvedValueOnce([trustProject([{ id: "r1", path: "/repo" }])])
    echoTrustProof({ cwd: "/repo/packages/app" })
    emitTerminalResult()

    await executeChatTask(
      ownedTask({
        executionContext: {
          location: "local",
          projectId: "project-1",
          projectRoot: "/repo/packages/app",
          taskWorkspace: { taskId: "task-1", workspaceKey: "session-1" },
        },
      }),
      makeExecution(),
      makeSignal()
    )

    const options = sendPromptMock.mock.calls[0]?.[2] as SendOptions
    expect(options.cwd).toBe("/bundle/primary")
    expect(options.trustedWorkspaceRoots).toEqual(["/repo"])
  })
})

describe.each([
  ["external-agent", executeExternalAgentTask, { prompt: "go", agentId: "a", cwd: "/old" }],
  ["script", executeScriptTask, { language: "bash", code: "pwd", working_dir: "/old" }],
] as const)("%s workspace admission", (type, execute, payload) => {
  beforeEach(() => {
    executeScriptMock.mockResolvedValue({ success: true })
  })
  it("T005 stops before transferring an old workspace path to the next account's Host", async () => {
    const { activateAccountDatabase, clearAccountDatabaseSelection } =
      await import("@/lib/db/schema")
    getAllProjectsMock.mockImplementationOnce(async () => {
      activateAccountDatabase("external-agent-project")
      return [makeProject("project-1", { roots: [{ id: "root", path: "/repo", isPrimary: true }] })]
    })
    try {
      const result = await execute(
        makeTask({ type, projectId: "project-1", payload }),
        makeExecution(),
        makeSignal()
      )
      expect(result.success).toBe(false)
      expect(isWorkspaceTrustedMock).not.toHaveBeenCalled()
      expect(executeScriptMock).not.toHaveBeenCalled()
      expect(placeDispatchedAgentMock).not.toHaveBeenCalled()
      expect(startToolExecutionRunMock).not.toHaveBeenCalled()
    } finally {
      clearAccountDatabaseSelection()
    }
  })

  it("T006 refuses a missing owning workspace before leasing its old directory", async () => {
    const result = await execute(
      makeTask({ type, projectId: "deleted", payload }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("deleted") })
    expect(acquireWorkspaceBundleMock).not.toHaveBeenCalled()
    expect(executeScriptMock).not.toHaveBeenCalled()
    expect(placeDispatchedAgentMock).not.toHaveBeenCalled()
    expect(startToolExecutionRunMock).not.toHaveBeenCalled()
  })

  it("T006 only opens a checkout after its bound workspace is trusted", async () => {
    isWorkspaceTrustedMock.mockResolvedValueOnce(false)
    const result = await execute(
      makeTask({ type, projectId: "project-1", payload }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("restricted") })
    expect(isWorkspaceTrustedMock).toHaveBeenCalledWith("/repo")
    expect(acquireWorkspaceBundleMock).not.toHaveBeenCalled()
    expect(executeScriptMock).not.toHaveBeenCalled()
    expect(startToolExecutionRunMock).not.toHaveBeenCalled()
  })
})

it.each(["script", "external-agent"] as const)(
  "T005 keeps a scheduled %s checkout, cancellation and turn on the executing Host",
  async (type) => {
    const task = makeTask({
      type,
      payload:
        type === "script"
          ? { language: "js", code: "1", working_dir: "/repo" }
          : { prompt: "hi", agentId: "a", cwd: "/repo" },
    })
    if (type === "script") {
      executeScriptMock.mockResolvedValueOnce({ success: true })
      await executeScriptTask(task, makeExecution(), makeSignal())
    } else {
      executeOnExternalAgentMock.mockResolvedValueOnce({ success: false, error: "stopped" })
      await executeExternalAgentTask(task, makeExecution(), makeSignal())
    }
    expect(acquireWorkspaceBundleOptionsMock).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
      origin: { kind: "local" },
    })
    expect(openWorkspaceBundleTurnLeaseMock.mock.calls[0][3]).toEqual({ kind: "local" })
  }
)

describe("scheduled workspace identity", () => {
  afterEach(() => useTaskWorkspaceStore.getState().clear())

  it.each(["script", "external-agent"] as const)(
    "T005/T108 binds %s turns to physical runs and only the actual Host journal",
    async (type) => {
      const turns: string[] = []
      const runs: string[] = []
      openWorkspaceBundleTurnLeaseMock.mockImplementation(async (_bundle, _primary, input) => {
        turns.push(input.turnId)
        runs.push(input.runId)
        useTaskWorkspaceStore.getState().activate({
          ...input,
          state: "running",
          executionRoot: "/workspace",
          bundleTurnId: input.turnId,
        })
        return {
          run: { runId: input.runId },
          primaryAlias: "/workspace",
          settle: settleTaskWorkspaceMock,
        }
      })
      const observed: (string | undefined)[] = []
      const task = makeTask({
        type,
        payload:
          type === "script"
            ? { language: "js", code: "1", working_dir: "/repo" }
            : { prompt: "hi", agentId: "a", cwd: "/repo" },
      })
      for (const runRevision of ["first", "second"]) {
        const execution = { ...makeExecution(), id: "manual-same", runRevision }
        if (type === "external-agent") {
          startToolExecutionRunMock.mockResolvedValueOnce({ id: "host-" + runRevision })
          executeOnExternalAgentMock.mockResolvedValueOnce({ success: false, error: "stopped" })
          await executeExternalAgentTask(task, execution, makeSignal())
        } else {
          executeScriptMock.mockResolvedValueOnce({ success: true })
          await executeScriptTask(task, execution, makeSignal())
        }
        observed.push(useTaskWorkspaceStore.getState().activeByRun[runs.at(-1)!].executionRunId)
      }
      expect(observed).toEqual(
        type === "script" ? [undefined, undefined] : ["host-first", "host-second"]
      )
      expect(new Set(turns).size).toBe(2)
      expect(new Set(runs).size).toBe(2)
      expect(settleTaskWorkspaceMock).toHaveBeenCalledTimes(2)
    }
  )
})

describe("executeExternalAgentTask", () => {
  it("tells a run that makes up for a missed one when that was planned", async () => {
    executeOnExternalAgentMock.mockResolvedValueOnce({ success: true, finalResponse: "done" })
    await executeExternalAgentTask(
      makeTask({
        type: "external-agent",
        trigger: { type: "cron", cronExpression: "0 9 * * *", timezone: "Asia/Shanghai" },
        payload: { prompt: "Report today", agentId: "a" },
      }),
      {
        ...makeExecution(),
        triggerSource: "catch-up",
        scheduledFor: new Date("2026-12-21T01:00:00Z"),
      },
      makeSignal()
    )
    expect(executeOnExternalAgentMock.mock.calls[0]?.[0]).toMatch(
      /^Report today\n\n<planned_time>\nThis run was planned for 2026-12-21 09:00 GMT\+08:00/
    )
  })

  it("T005 leaves a same-ID Host journal in the new account untouched after a late completion", async () => {
    const { activateAccountDatabase, activeDatabaseName, clearAccountDatabaseSelection, getDb } =
      await import("@/lib/db/schema")
    const { AccountContentCipher, activateAccountContentCipher, lockAccountContentCipher } =
      await import("@/lib/accounts/content-cipher")
    const { default: Dexie } = await import("dexie")
    const authority = jest.requireActual<typeof import("@/lib/execution/acting-authority")>(
      "@/lib/execution/acting-authority"
    )
    const originalFinish = finishToolExecutionRunMock.getMockImplementation()!
    const execution = { ...makeExecution(), id: "cross-account-external" }
    const databases: string[] = []
    const activate = async (accountId: string) => {
      activateAccountDatabase(accountId)
      const name = activeDatabaseName()
      databases.push(name)
      activateAccountContentCipher(await AccountContentCipher.createForTesting(accountId, name))
    }
    try {
      await activate("scheduled-agent-original")
      startToolExecutionRunMock.mockImplementationOnce(authority.startToolExecutionRun)
      finishToolExecutionRunMock.mockImplementation(async (...args) => {
        await authority.finishToolExecutionRun(
          ...(args as Parameters<typeof authority.finishToolExecutionRun>)
        )
        return undefined
      })
      executeOnExternalAgentMock.mockImplementationOnce(async () => {
        expect(await getDb().executionRuns.get(execution.id)).toMatchObject({
          status: "running",
          title: "Scheduled external agent: Test",
        })
        await activate("scheduled-agent-next")
        await authority.startToolExecutionRun(undefined, {
          runId: execution.id,
          title: "Another journal",
          automation: "service",
        })
        return { success: true, finalResponse: "late" }
      })
      const result = await executeExternalAgentTask(
        makeTask({ type: "external-agent", payload: { prompt: "scheduled", agentId: "a" } }),
        execution,
        makeSignal()
      )
      expect(result.success).toBe(false)
      expect(databases).toHaveLength(2)
      expect(databases[0]).not.toEqual(databases[1])
      expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(1)
      expect(finishToolExecutionRunMock).not.toHaveBeenCalled()
      expect(await getDb().executionRuns.toArray()).toEqual([
        expect.objectContaining({ id: execution.id, status: "running", title: "Another journal" }),
      ])
      expect((await getDb().executionRunEvents.toArray()).map((event) => event.type)).toEqual([
        "run.started",
      ])
    } finally {
      finishToolExecutionRunMock.mockImplementation(originalFinish)
      clearAccountDatabaseSelection()
      lockAccountContentCipher()
      for (const name of databases) await Dexie.delete(name)
    }
  })

  it.each(["acquisition", "placement", "dispatch", "reactivation"])(
    "T005/T024 stops the old account's work on a switch during %s",
    async (phase) => {
      const { activateAccountDatabase, clearAccountDatabaseSelection } =
        await import("@/lib/db/schema")
      const switchAccount = () => activateAccountDatabase("external-agent-next")
      if (phase === "acquisition") {
        acquireWorkspaceBundleMock.mockImplementationOnce(async () => {
          switchAccount()
          return { bundleId: "original-bundle" }
        })
      } else if (phase === "placement") {
        placeDispatchedAgentMock.mockImplementationOnce(async () => switchAccount())
      } else {
        executeOnExternalAgentMock.mockImplementationOnce(async () => {
          switchAccount()
          if (phase === "reactivation") clearAccountDatabaseSelection()
          return { success: true, finalResponse: "late" }
        })
      }
      try {
        const result = await executeExternalAgentTask(
          makeTask({
            type: "external-agent",
            payload: { prompt: "scheduled", agentId: "a", cwd: "/repo" },
          }),
          makeExecution(),
          makeSignal()
        )
        if (phase === "acquisition") {
          expect(openWorkspaceBundleTurnLeaseMock).not.toHaveBeenCalled()
          expect(placeDispatchedAgentMock).not.toHaveBeenCalled()
        } else {
          expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("cancelled", expect.any(Promise))
        }
        if (phase === "acquisition" || phase === "placement") {
          expect(startToolExecutionRunMock).not.toHaveBeenCalled()
          expect(executeOnExternalAgentMock).not.toHaveBeenCalled()
        } else {
          expect(startToolExecutionRunMock).toHaveBeenCalledTimes(1)
          expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(1)
          expect(executeOnExternalAgentMock.mock.calls[0]?.[1]).toMatchObject({
            signal: { aborted: true },
          })
        }
        expect(finishToolExecutionRunMock).not.toHaveBeenCalled()
        expect(result.success).toBe(false)
      } finally {
        clearAccountDatabaseSelection()
      }
    }
  )

  it("T006 does not mint a Host run on return from a cancelled placement", async () => {
    const controller = new AbortController()
    placeDispatchedAgentMock.mockImplementationOnce(async () => controller.abort())
    const result = await executeExternalAgentTask(
      makeTask({ type: "external-agent", payload: { prompt: "scheduled", agentId: "a" } }),
      makeExecution(),
      controller.signal
    )
    expect(result.success).toBe(false)
    expect(startToolExecutionRunMock).not.toHaveBeenCalled()
    expect(executeOnExternalAgentMock).not.toHaveBeenCalled()
    expect(finishToolExecutionRunMock).not.toHaveBeenCalled()
  })

  it("rejects without prompt", async () => {
    const r = await executeExternalAgentTask(
      makeTask({ payload: { agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toMatch(/prompt/)
  })
  it("rejects without agentId", async () => {
    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toMatch(/agentId/)
  })
  it("returns 'no matching external agent' when manager returns null", async () => {
    executeOnExternalAgentMock.mockResolvedValueOnce(null)
    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toMatch(/No matching external agent/)
  })
  it("forwards payload to executeOnExternalAgent and unwraps the result", async () => {
    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: true,
      sessionId: "s",
      finalResponse: "done",
      duration: 1,
      messages: [],
      steps: [],
      toolCalls: [],
    })
    const r = await executeExternalAgentTask(
      makeTask({
        payload: {
          prompt: "hi",
          agentId: "a",
          permissionMode: "acceptEdits",
          cwd: "/tmp",
          timeoutMs: 1000,
        },
      }),
      makeExecution(),
      makeSignal()
    )
    expect(placeDispatchedAgentMock).toHaveBeenCalledWith(
      "a",
      "/bundle/primary",
      hostAgentManager,
      { projectPath: "/tmp" }
    )
    expect(executeOnExternalAgentMock).toHaveBeenCalledWith(
      "hi",
      expect.objectContaining({
        agentId: "a",
        permissionMode: "acceptEdits",
        workingDirectory: "/bundle/primary",
        timeout: 1000,
      })
    )
    expect(acquireWorkspaceBundleMock).toHaveBeenCalledWith({
      ownerType: "scheduled",
      ownerRef: "task-1",
      environmentKind: "managed",
      base: { kind: "remoteDefault" },
      roots: [{ logicalRootId: "primary", role: "primary", sourceRoot: "/tmp" }],
    })
    expect(openWorkspaceBundleTurnLeaseMock).toHaveBeenCalledWith(
      expect.objectContaining({ bundleId: "scheduled-bundle-1" }),
      "primary",
      expect.objectContaining({
        runId: "scheduled:exec-1:scheduled-external-agent",
        surface: "scheduler",
        base: { kind: "remoteDefault" },
      }),
      { kind: "local" }
    )
    expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("ready", expect.any(Promise))
    expect(r.success).toBe(true)
  })

  it.each([
    { name: "a replaced root", root: "new", requested: "old", dispatch: false },
    {
      name: "a legacy retry against a new root",
      root: "new",
      requested: undefined,
      dispatch: false,
    },
    { name: "an unversioned chain", root: undefined, requested: undefined, dispatch: true },
    { name: "the current chain", root: "new", requested: "new", dispatch: true },
  ])("checks the physical origin for $name", async ({ root, requested, dispatch }) => {
    const task = makeTask({ type: "external-agent", payload: { prompt: "hi", agentId: "a" } })
    const original: TaskExecution = {
      ...makeExecution(),
      taskType: task.type,
      status: "failed",
      runRevision: root,
    }
    await schedulerDb.createTask(task)
    try {
      await schedulerDb.createExecution(original)
      const result = await executeExternalAgentTask(
        task,
        {
          ...makeExecution(),
          taskType: task.type,
          id: "retry",
          originExecutionId: original.id,
          originRunRevision: requested,
          runRevision: "retry-run",
          retryAttempt: 1,
        },
        makeSignal()
      )
      expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(dispatch ? 1 : 0)
      if (!dispatch) expect(result.terminalReason).toBe("delivery-uncertain")
    } finally {
      await schedulerDb.clearAll()
    }
  })

  it.each(["missing", "confirmed elsewhere", "duplicate", "older page"])(
    "requires a preceding attempt from this dispatch chain (%s)",
    async (scenario) => {
      const task = makeTask({ type: "external-agent", payload: { prompt: "hi", agentId: "a" } })
      const original: TaskExecution = {
        ...makeExecution(),
        taskType: task.type,
        status: "failed",
        runRevision: "current",
      }
      const retry = {
        ...original,
        originExecutionId: original.id,
        originRunRevision: original.runRevision,
        retryAttempt: 1,
      }
      await schedulerDb.createTask(task)
      try {
        await schedulerDb.createExecution(original)
        await schedulerDb.createExecution({
          ...retry,
          id: "earlier",
          runRevision: "earlier-attempt",
          originRunRevision: scenario === "duplicate" ? original.runRevision : "replaced",
          ...(scenario === "confirmed elsewhere" && { output: { agentDispatched: true } }),
        })
        if (scenario !== "missing") {
          await schedulerDb.createExecution({ ...retry, id: "first-retry", runRevision: "first" })
        }
        if (scenario === "older page") {
          for (let index = 0; index < 51; index++) {
            const id = `unrelated-${index}`
            await schedulerDb.createExecution({
              ...original,
              id,
              runRevision: id,
              status: "skipped",
            })
          }
        }
        const result = await executeExternalAgentTask(
          task,
          {
            ...retry,
            id: "next",
            status: "running",
            runRevision: "next",
            retryAttempt: scenario === "duplicate" ? 3 : 2,
          },
          makeSignal()
        )
        if (scenario === "confirmed elsewhere" || scenario === "older page") {
          expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(1)
        } else {
          expect(executeOnExternalAgentMock).not.toHaveBeenCalled()
          expect(result.terminalReason).toBe("delivery-uncertain")
        }
      } finally {
        await schedulerDb.clearAll()
      }
    }
  )

  it.each(["capture", "uncertain"])(
    "does not redispatch a stale retry after the previous retry recorded %s",
    async (outcome) => {
      const task = makeTask({ type: "external-agent", payload: { prompt: "hi", agentId: "a" } })
      const original: TaskExecution = {
        ...makeExecution(),
        taskType: task.type,
        status: "failed",
        terminalReason: "retry-scheduled",
      }
      await schedulerDb.createTask(task)
      try {
        await schedulerDb.createExecution(original)
        await schedulerDb.createExecution({
          ...original,
          id: "retry-1",
          originExecutionId: original.id,
          retryAttempt: 1,
          ...(outcome === "capture"
            ? { output: { agentDispatched: true, workspaceCapture: "failed" } }
            : { terminalReason: "delivery-uncertain" }),
        })
        const next = {
          ...makeExecution(),
          taskType: task.type,
          id: "retry-2",
          originExecutionId: original.id,
          retryAttempt: 2,
        }
        const result = await executeExternalAgentTask(task, next, makeSignal())
        expect(executeOnExternalAgentMock).not.toHaveBeenCalled()
        expect(result).toMatchObject(
          outcome === "capture"
            ? { success: false, retryable: false, output: { agentDispatched: true } }
            : { success: false, terminalReason: "delivery-uncertain" }
        )
      } finally {
        await schedulerDb.clearAll()
      }
    }
  )

  it("retries the same workspace capture without dispatching another successful turn", async () => {
    const task = makeTask({
      type: "external-agent",
      payload: { prompt: "hi", agentId: "a", cwd: "/tmp" },
    })
    task.config.maxRetries = 1
    task.config.retryDelay = 1
    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: true,
      sessionId: "session",
      finalResponse: "done",
      duration: 12,
      toolCalls: [],
    })
    const execution = { ...makeExecution(), taskType: task.type }
    checkpointExecutionMock.mockImplementation(checkpointExecution)
    await schedulerDb.createTask(task)
    await schedulerDb.createExecution(execution)
    let checkpoint: TaskExecution["output"]
    settleTaskWorkspaceMock.mockImplementationOnce(async () => {
      checkpoint = (await schedulerDb.getExecution(execution.id))?.output
      throw new Error("disk full")
    })
    try {
      const result = await executeExternalAgentTask(task, execution, makeSignal())
      expect(checkpoint).toMatchObject({
        agentDispatched: true,
        workspaceCapture: "pending",
        finalResponse: "done",
      })
      expect(result).toMatchObject({
        success: true,
        output: {
          finalResponse: "done",
          agentSession: { agentId: "a", sessionId: "session", cwd: "/tmp" },
          workspaceCapture: "ready",
        },
      })
      expect(settleTaskWorkspaceMock).toHaveBeenCalledTimes(2)
      expect(settleTaskWorkspaceMock).toHaveBeenNthCalledWith(2, "ready", expect.any(Promise))
      expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(1)
      expect(finishToolExecutionRunMock).toHaveBeenCalledWith("exec-1", false)
    } finally {
      await schedulerDb.clearAll()
    }
  })

  it("forwards abort signal and never settles ready or reports success after cancel (A04)", async () => {
    const controller = new AbortController()
    const reason = new Error("user cancelled the schedule")
    const cancelled = jest.fn()
    executeOnExternalAgentMock.mockImplementationOnce(async (_prompt, opts) => {
      const { signal } = opts as { signal: AbortSignal }
      signal.addEventListener("abort", () => cancelled(signal.reason))
      controller.abort(reason)
      return {
        success: true,
        sessionId: "s",
        finalResponse: "late response",
        duration: 1,
        messages: [],
        steps: [],
        toolCalls: [],
      }
    })
    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" } }),
      makeExecution(),
      controller.signal
    )
    expect(cancelled).toHaveBeenCalledTimes(1)
    expect(cancelled).toHaveBeenCalledWith(reason)
    expect(r.success).toBe(false)
    expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("cancelled", expect.any(Promise))
    expect(settleTaskWorkspaceMock).not.toHaveBeenCalledWith("ready", expect.anything())
  })
  describe("on an always-on host (ADR-0224 A8)", () => {
    const globals = globalThis as Record<string, unknown>
    beforeEach(() => {
      globals.__COGNIA_HEADLESS__ = true
      ensureHostAgentPlacementMock.mockClear()
    })
    afterEach(() => {
      delete globals.__COGNIA_HEADLESS__
    })

    it("places the agent in the project's environment at the leased working copy", async () => {
      executeOnExternalAgentMock.mockResolvedValueOnce({
        success: true,
        sessionId: "s",
        finalResponse: "done",
        duration: 1,
        messages: [],
        steps: [],
        toolCalls: [],
      })
      const r = await executeExternalAgentTask(
        makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" } }),
        makeExecution(),
        makeSignal()
      )
      expect(r.success).toBe(true)
      expect(ensureHostAgentPlacementMock).toHaveBeenCalledWith(
        { agentId: "a", cwd: "/bundle/primary", projectPath: "/tmp" },
        hostAgentManager
      )
    })

    it("fails the run before the agent starts when its environment is refused", async () => {
      ensureHostAgentPlacementMock.mockRejectedValueOnce(
        new Error("Approve this project's environment first.")
      )
      const r = await executeExternalAgentTask(
        makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" } }),
        makeExecution(),
        makeSignal()
      )
      expect(r).toMatchObject({
        success: false,
        error: "Approve this project's environment first.",
      })
      expect(executeOnExternalAgentMock).not.toHaveBeenCalled()
      expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("failed", expect.any(Promise))
    })

    it("aborts local lease instead of settling ready when placement resolves to remote (F04, A05)", async () => {
      ensureHostAgentPlacementMock.mockResolvedValueOnce({
        kind: "resolved",
        outcome: { kind: "placed", target: { kind: "remote" } },
      } as never)
      executeOnExternalAgentMock.mockResolvedValueOnce({
        success: true,
        sessionId: "s",
        finalResponse: "done",
        duration: 1,
        messages: [],
        steps: [],
        toolCalls: [],
      })
      const r = await executeExternalAgentTask(
        makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" } }),
        makeExecution(),
        makeSignal()
      )
      expect(r.success).toBe(true)
      expect(settleTaskWorkspaceMock).not.toHaveBeenCalledWith("ready", expect.anything())
    })
  })

  describe("how a scheduled external agent run settles (EA39, EA40, EA41, EA42)", () => {
    const answered = (extra: Record<string, unknown> = {}) => ({
      success: true,
      sessionId: "native-1",
      finalResponse: "done",
      duration: 1,
      messages: [],
      steps: [],
      toolCalls: [],
      ...extra,
    })
    const run = (task: Partial<ScheduledTask> = {}) =>
      executeExternalAgentTask(
        makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" }, ...task }),
        makeExecution(),
        makeSignal()
      )
    /** Whether the stop the lease was settled with has been confirmed by now. */
    const stopConfirmed = async () => {
      const stop = settleTaskWorkspaceMock.mock.calls.at(-1)![1] as Promise<void>
      return Promise.race([
        stop.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), 0)),
      ])
    }

    const retriesOnce = { config: { ...makeTask().config, maxRetries: 1, retryDelay: 1 } }

    it("captures the finished work again instead of sending the prompt again", async () => {
      executeOnExternalAgentMock.mockResolvedValueOnce(answered())
      settleTaskWorkspaceMock.mockRejectedValueOnce(new Error("disk full"))
      await expect(run(retriesOnce)).resolves.toMatchObject({ success: true })
      expect(settleTaskWorkspaceMock).toHaveBeenCalledTimes(2)
      expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(1)
    })

    it("keeps the answer and says it was not saved when the capture keeps failing", async () => {
      executeOnExternalAgentMock.mockResolvedValueOnce(answered())
      settleTaskWorkspaceMock
        .mockRejectedValueOnce(new Error("disk full"))
        .mockRejectedValueOnce(new Error("disk full"))
      await expect(run(retriesOnce)).resolves.toMatchObject({
        success: false,
        terminalReason: "result-not-saved",
        error: expect.stringContaining("disk full"),
        output: { agentSession: { sessionId: "native-1" }, finalResponse: "done" },
      })
    })

    it.each([
      ["success", answered()],
      ["failure", answered({ success: false, error: "refused" })],
    ])("a returned %s does not prove that the agent stopped", async (_name, result) => {
      executeOnExternalAgentMock.mockResolvedValueOnce(result)
      await run()
      expect(await stopConfirmed()).toBe(false)
    })

    it("takes the manager's word that the agent stopped", async () => {
      executeOnExternalAgentMock.mockImplementationOnce(async (_prompt, options) => {
        ;(options as { onExecutorStopped: () => void }).onExecutorStopped()
        return answered()
      })
      await run()
      expect(await stopConfirmed()).toBe(true)
    })

    it("a task that asks for input waits on a person and is not completed", async () => {
      executeOnExternalAgentMock.mockResolvedValueOnce(
        answered({
          taskPause: {
            reason: "input-required",
            taskId: "task-1",
            contextId: "context-1",
            message: "Which region?",
          },
        })
      )
      await expect(run()).resolves.toMatchObject({
        success: false,
        terminalReason: "needs-approval",
        error: "Which region?",
        output: {
          status: "needs_approval",
          agentSession: { agentId: "a", sessionId: "native-1" },
          waiting: { reason: "input-required", taskId: "task-1", contextId: "context-1" },
        },
      })
      expect(finishToolExecutionRunMock).toHaveBeenCalledWith("exec-1", true)
    })

    it("names no session to reopen for a local agent's run nobody armed", async () => {
      const local = { config: { enabled: true, process: { command: "codex" } } }
      const getAgent = jest.spyOn(hostAgentManager, "getAgent").mockReturnValue(local)
      try {
        executeOnExternalAgentMock.mockResolvedValue(answered())
        expect((await run()).output).not.toHaveProperty("agentSession")
        expect((await run({ authorizedBy: { kind: "local-person" } })).output).toMatchObject({
          agentSession: { sessionId: "native-1" },
        })
      } finally {
        getAgent.mockRestore()
        executeOnExternalAgentMock.mockReset()
      }
    })

    it("names no session to reopen for a task on Cognia's gateway", async () => {
      executeOnExternalAgentMock.mockResolvedValueOnce(
        answered({ sessionId: "cognia-gateway:task-1" })
      )
      expect((await run()).output).not.toHaveProperty("agentSession")
    })

    it.each([
      ["another machine's files", { kind: "remote" }, undefined, "cancelled"],
      ["this machine's files", { kind: "local" }, "/bundle/primary", "ready"],
    ])("a desktop run placed on %s", async (_name, target, workingDirectory, settled) => {
      placeDispatchedAgentMock.mockResolvedValueOnce({
        kind: "resolved",
        outcome: { kind: "placed", target },
      })
      executeOnExternalAgentMock.mockResolvedValueOnce(answered())
      const result = await run()
      expect(result).toMatchObject({ success: true })
      const options = executeOnExternalAgentMock.mock.calls.at(-1)![1] as Record<string, unknown>
      expect(options.workingDirectory).toBe(workingDirectory)
      // The project's directory, never the isolated copy the agent worked in.
      expect(result.output?.agentSession).toEqual({
        agentId: "a",
        sessionId: "native-1",
        ...(workingDirectory ? { cwd: "/tmp" } : {}),
      })
      expect(settleTaskWorkspaceMock.mock.calls.map(([state]) => state)).toEqual([settled])
    })
  })

  it("does not place anything off an always-on host", async () => {
    const { placeDispatchedAgent } = jest.requireActual<
      typeof import("@/lib/sandbox/host-agent-placement")
    >("@/lib/sandbox/host-agent-placement")
    placeDispatchedAgentMock.mockImplementationOnce(async (...args) => {
      hostState.tauri = false
      try {
        await placeDispatchedAgent(...(args as Parameters<typeof placeDispatchedAgent>))
      } finally {
        hostState.tauri = true
      }
    })
    ensureHostAgentPlacementMock.mockClear()
    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: true,
      sessionId: "s",
      finalResponse: "",
      duration: 0,
      messages: [],
      steps: [],
      toolCalls: [],
    })
    await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" } }),
      makeExecution(),
      makeSignal()
    )
    expect(ensureHostAgentPlacementMock).not.toHaveBeenCalled()
    expect(placeDispatchedAgentMock).toHaveBeenCalledTimes(1)
    expect(executeOnExternalAgentMock).toHaveBeenCalledTimes(1)
  })

  it("fails closed when the requested cwd cannot acquire a Registry Bundle", async () => {
    acquireWorkspaceBundleMock.mockRejectedValueOnce(new Error("registry unavailable"))

    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" } }),
      makeExecution(),
      makeSignal()
    )

    expect(r).toMatchObject({ success: false, error: "registry unavailable" })
    expect(executeOnExternalAgentMock).not.toHaveBeenCalled()
  })
  it("falls back to task.config.timeout when payload.timeoutMs absent", async () => {
    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: true,
      sessionId: "s",
      finalResponse: "",
      duration: 0,
      messages: [],
      steps: [],
      toolCalls: [],
    })
    await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    const opts = executeOnExternalAgentMock.mock.calls[0]?.[1] as { timeout: number }
    expect(opts.timeout).toBe(300_000)
  })
  it("catches manager throws", async () => {
    executeOnExternalAgentMock.mockRejectedValueOnce(new Error("nope"))
    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toBe("nope")
    expect(r.terminalReason).toBe("delivery-uncertain")
  })
  it("coerces non-Error throws", async () => {
    executeOnExternalAgentMock.mockRejectedValueOnce("string-error")
    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toBe("string-error")
  })
  it("mints a scheduled Host executionRuns row before dispatch and settles its outcome (A1)", async () => {
    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: true,
      sessionId: "s",
      finalResponse: "ok",
      duration: 1,
      messages: [],
      steps: [],
      toolCalls: [],
    })
    const r = await executeExternalAgentTask(
      makeTask({ name: "Nightly", payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
    expect(startToolExecutionRunMock).toHaveBeenCalledWith(undefined, {
      runId: "exec-1",
      automation: "schedule",
      title: "Scheduled external agent: Nightly",
    })
    expect(finishToolExecutionRunMock).toHaveBeenCalledWith("exec-1", false)
  })
  it("runs as the person who armed the task, and only then (ADR-0243)", async () => {
    const authorizedBy = { kind: "local-person" } as const
    for (const armed of [{ authorizedBy }, {}, { createdBy: { kind: "user" as const } }]) {
      await executeExternalAgentTask(
        makeTask({ payload: { prompt: "hi", agentId: "a" }, ...armed }),
        makeExecution(),
        makeSignal()
      )
      const admitted = startToolExecutionRunMock.mock.calls.at(-1)![1] as {
        scheduleAuthorization?: unknown
      }
      expect(admitted.scheduleAuthorization).toBe(
        "authorizedBy" in armed ? LOCAL_PERSON_RUN : undefined
      )
    }
  })
  it("settles the Host executionRuns row as cancelled when aborted (A1)", async () => {
    const controller = new AbortController()
    executeOnExternalAgentMock.mockImplementationOnce(async () => {
      controller.abort()
      return {
        success: false,
        sessionId: "s",
        finalResponse: "",
        duration: 1,
        messages: [],
        steps: [],
        toolCalls: [],
        error: "aborted",
      }
    })
    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      controller.signal
    )
    expect(r.success).toBe(false)
    expect(finishToolExecutionRunMock).toHaveBeenCalledWith("exec-1", "cancelled")
  })
  it("preserves deliveryUncertain errors and turn_delivery_uncertain results as non-retryable (补充 1)", async () => {
    const uncertainErr = Object.assign(new Error("timed out after dispatch"), {
      deliveryUncertain: true,
    })
    executeOnExternalAgentMock.mockRejectedValueOnce(uncertainErr)
    const thrownResult = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(thrownResult).toMatchObject({
      success: false,
      error: "timed out after dispatch",
      terminalReason: "delivery-uncertain",
    })
    expect(finishToolExecutionRunMock).toHaveBeenCalledWith("exec-1", true)

    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: false,
      sessionId: "s",
      finalResponse: "",
      duration: 1,
      messages: [],
      steps: [],
      toolCalls: [],
      errorCode: "turn_delivery_uncertain",
      error: "delivery uncertain",
    })
    const returnedResult = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(returnedResult).toMatchObject({
      success: false,
      error: "delivery uncertain",
      terminalReason: "delivery-uncertain",
    })

    // R-13: thrown errors carrying `errorCode: "turn_delivery_uncertain"` also suppress retries.
    executeOnExternalAgentMock.mockRejectedValueOnce(
      Object.assign(new Error("transport dropped"), { errorCode: "turn_delivery_uncertain" })
    )
    const codedThrow = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a" } }),
      makeExecution(),
      makeSignal()
    )
    expect(codedThrow).toMatchObject({
      success: false,
      terminalReason: "delivery-uncertain",
    })
  })
  it("flips Host executionRuns outcome to failed when post-execution workspace settle throws (P2-1)", async () => {
    executeOnExternalAgentMock.mockResolvedValueOnce({
      success: true,
      sessionId: "s",
      finalResponse: "ok",
      duration: 1,
      messages: [],
      steps: [],
      toolCalls: [],
    })
    settleTaskWorkspaceMock
      .mockRejectedValueOnce(new Error("capture disk full"))
      .mockRejectedValueOnce(new Error("capture disk full"))
    const r = await executeExternalAgentTask(
      makeTask({ payload: { prompt: "hi", agentId: "a", cwd: "/tmp" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
    expect(r.error).toMatch(/capture disk full/)
    expect(r).toMatchObject({
      terminalReason: "result-not-saved",
      output: {
        finalResponse: "ok",
        agentSession: { agentId: "a", sessionId: "s", cwd: "/tmp" },
        workspaceCapture: "failed",
      },
    })
    expect(finishToolExecutionRunMock).toHaveBeenCalledWith("exec-1", true)
  })
})

describe("executeScriptTask", () => {
  it.each([{ args: [false] }, { memory_mb: 512 }, { language: "go" }, { timeout_secs: "15" }])(
    "T041 rejects invalid stored settings before acquiring a checkout or retrying %p",
    async (invalid) => {
      executeScriptMock.mockResolvedValueOnce({ success: true })
      const result = await executeScriptTask(
        makeTask({
          type: "script",
          payload: { language: "bash", code: "fixture", working_dir: "/repo", ...invalid },
        }),
        makeExecution(),
        makeSignal()
      )
      expect(acquireWorkspaceBundleMock).not.toHaveBeenCalled()
      expect(executeScriptMock).not.toHaveBeenCalled()
      expect(result).toMatchObject({ success: false, retryable: false })
      expect(result.error).toContain(Object.keys(invalid)[0])
    }
  )

  it("T041 retains script defaults and normalizes aliases without rewriting the payload", async () => {
    executeScriptMock.mockResolvedValueOnce({ success: true })
    const payload = { language: "PyThOn3", code: "  fixture  ", args: ["", "a b"] }
    const task = makeTask({ type: "script", payload })
    task.config.timeout = 45_000
    await executeScriptTask(task, makeExecution(), makeSignal())
    expect(executeScriptMock).toHaveBeenCalledWith(
      expect.objectContaining({ ...payload, language: "python3", timeout_secs: 45 }),
      expect.anything()
    )
    expect(payload.language).toBe("PyThOn3")
  })

  it.each([false, true])(
    "T005/T042 cancels an unbound script on account close and drains until exit (checkout %s)",
    async (checkout) => {
      const { activateAccountDatabase, clearAccountDatabaseSelection } =
        await import("@/lib/db/schema")
      let finish!: () => void
      let entered!: () => void
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      const stopped = new Promise<void>((resolve) => {
        finish = resolve
      })
      executeScriptMock.mockImplementationOnce(async () => {
        entered()
        await stopped
        return { success: true }
      })
      const run = executeScriptTask(
        makeTask({
          type: "script",
          payload: { language: "bash", code: "pwd", ...(checkout ? { working_dir: "/repo" } : {}) },
        }),
        makeExecution(),
        makeSignal()
      )
      try {
        await started
        if (!checkout) expect(getAllProjectsMock).not.toHaveBeenCalled()
        expect(executeScriptMock.mock.calls[0][1].signal.aborted).toBe(false)
        activateAccountDatabase("script-next")
        expect(executeScriptMock.mock.calls[0][1].signal.aborted).toBe(true)
        expect(settleTaskWorkspaceMock).not.toHaveBeenCalled()
        finish()
        await expect(run).resolves.toMatchObject({ success: false, retryable: false })
        if (checkout) expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("cancelled")
        else expect(settleTaskWorkspaceMock).not.toHaveBeenCalled()
      } finally {
        finish()
        clearAccountDatabaseSelection()
        await run
      }
    }
  )

  it.each(["output failure", "timeout", "host cancellation"] as const)(
    "retains the script evidence and blocks a replay after %s",
    async (reason) => {
      const { executeInlineScript } =
        jest.requireActual<typeof import("../script-executor")>("../script-executor")
      const cancelled = reason === "host cancellation"
      const timedOut = reason === "timeout"
      executeScriptMock.mockImplementationOnce((action, options) =>
        executeInlineScript(action, {
          ...options,
          runner: async () => ({
            stdout: "partial",
            stderr: "",
            exit_code: 143,
            timed_out: timedOut,
            cancelled,
            stdout_truncated: true,
            stderr_truncated: false,
            supervisionError: reason === "output failure" ? "output unavailable" : undefined,
          }),
        })
      )
      const result = await executeScriptTask(
        makeTask({ payload: { language: "bash", code: "fixture", working_dir: "/tmp" } }),
        makeExecution(),
        makeSignal()
      )
      expect(result).toMatchObject({
        success: false,
        retryable: false,
        output: {
          cancelled,
          timed_out: timedOut,
          exit_code: 143,
          stdout: "partial",
          stdout_truncated: true,
        },
      })
      expect(settleTaskWorkspaceMock).toHaveBeenCalledWith(cancelled ? "cancelled" : "failed")
      if (timedOut) expect(result.terminalReason).toBe("execution-timeout")
      if (reason === "output failure") expect(result.error).toBe("output unavailable")
      if (cancelled) expect(result.error).toMatch(/cancelled/)
    }
  )
  it.each([false, true])(
    "records an unknown outcome when nothing confirms the stop (cancelled %s)",
    async (cancelled) => {
      const controller = new AbortController()
      executeScriptMock.mockImplementationOnce(async () => {
        if (cancelled) controller.abort("user-cancelled")
        return {
          success: false,
          cancelled: false,
          exit_unknown: true,
          job_id: "job-9",
          error: "job job-9 may still run",
        }
      })
      const run = executeScriptTask(
        makeTask({ payload: { language: "bash", code: "fixture", working_dir: "/tmp" } }),
        makeExecution(),
        controller.signal
      )
      await expect(run).resolves.toEqual({
        success: false,
        retryable: false,
        terminalReason: "delivery-uncertain",
        error: "job job-9 may still run",
        output: { cancelled: false, exit_unknown: true, job_id: "job-9" },
      })
      const [state, stop] = settleTaskWorkspaceMock.mock.calls[0]
      expect(state).toBe("failed")
      await expect(stop).rejects.toThrow("job-9")
    }
  )
  it("keeps the native flags and stops retries when the outcome cannot be established", async () => {
    executeScriptMock.mockResolvedValueOnce({
      success: false,
      exit_unknown: true,
      timed_out: false,
      stdout_truncated: true,
      stderr_truncated: true,
      error: "missing exit status",
    })
    const result = await executeScriptTask(
      makeTask({ payload: { language: "bash", code: "fixture" } }),
      makeExecution(),
      makeSignal()
    )
    expect(result).toMatchObject({
      success: false,
      retryable: false,
      output: {
        exit_unknown: true,
        timed_out: false,
        stdout_truncated: true,
        stderr_truncated: true,
      },
    })
  })
  it("rejects without language and code", async () => {
    const r = await executeScriptTask(makeTask({ payload: {} }), makeExecution(), makeSignal())
    expect(r.error).toMatch(/language.*code/)
  })
  it("rejects when payload is undefined", async () => {
    const r = await executeScriptTask(
      makeTask({ payload: undefined }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(false)
  })
  it("forwards payload through executeScript", async () => {
    executeScriptMock.mockResolvedValueOnce({
      success: true,
      exit_code: 0,
      stdout: "ok",
      stderr: "",
      duration_ms: 12,
    })
    const r = await executeScriptTask(
      makeTask({ payload: { language: "bash", code: "echo hi" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.success).toBe(true)
    expect(r.output).toMatchObject({ stdout: "ok" })
  })
  it("routes an explicit working directory through an isolated Registry Bundle", async () => {
    executeScriptMock.mockResolvedValueOnce({ success: true })

    const r = await executeScriptTask(
      makeTask({ payload: { language: "bash", code: "pwd", working_dir: "/tmp" } }),
      makeExecution(),
      makeSignal()
    )

    expect(r.success).toBe(true)
    expect(executeScriptMock).toHaveBeenCalledWith(
      expect.objectContaining({ working_dir: "/bundle/primary" }),
      expect.anything()
    )
    expect(acquireWorkspaceBundleMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerType: "scheduled",
        ownerRef: "task-1",
        environmentKind: "managed",
        base: { kind: "remoteDefault" },
      })
    )
    expect(settleTaskWorkspaceMock).toHaveBeenCalledWith("ready")
    // A cancelled run cancels its checkout instead of waiting it out.
    expect(acquireWorkspaceBundleOptionsMock).toHaveBeenCalledWith({
      signal: expect.any(AbortSignal),
      origin: { kind: "local" },
    })
  })
  it("does not run a script whose checkout was cancelled with its run", async () => {
    const controller = new AbortController()
    acquireWorkspaceBundleMock.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error("git worktree add failed: the acquisition was cancelled")
    })

    await expect(
      executeScriptTask(
        makeTask({ payload: { language: "bash", code: "pwd", working_dir: "/tmp" } }),
        makeExecution(),
        controller.signal
      )
    ).rejects.toThrow("the acquisition was cancelled")
    expect(acquireWorkspaceBundleOptionsMock).toHaveBeenCalledWith({
      signal: controller.signal,
      origin: { kind: "local" },
    })
    expect(executeScriptMock).not.toHaveBeenCalled()
  })
  it("reflects errors from executeScript", async () => {
    executeScriptMock.mockResolvedValueOnce({
      success: false,
      error: "boom",
      exit_code: 1,
      stdout: "",
      stderr: "fail",
      duration_ms: 1,
    })
    const r = await executeScriptTask(
      makeTask({ payload: { language: "bash", code: "exit 1" } }),
      makeExecution(),
      makeSignal()
    )
    expect(r.error).toBe("boom")
  })
  it("falls back to task.config.timeout when payload omits timeout_secs", async () => {
    executeScriptMock.mockResolvedValueOnce({ success: true })
    await executeScriptTask(
      makeTask({ payload: { language: "bash", code: "echo" } }),
      makeExecution(),
      makeSignal()
    )
    const action = executeScriptMock.mock.calls[0]?.[0] as { timeout_secs: number }
    expect(action.timeout_secs).toBe(300)
  })
  it("respects payload.timeout_secs", async () => {
    executeScriptMock.mockResolvedValueOnce({ success: true })
    await executeScriptTask(
      makeTask({
        payload: { language: "bash", code: "echo", timeout_secs: 60 },
      }),
      makeExecution(),
      makeSignal()
    )
    const action = executeScriptMock.mock.calls[0]?.[0] as { timeout_secs: number }
    expect(action.timeout_secs).toBe(60)
  })
  it("falls back to default when task.config.timeout is 0", async () => {
    executeScriptMock.mockResolvedValueOnce({ success: true })
    await executeScriptTask(
      makeTask({
        payload: { language: "bash", code: "echo" },
        config: {
          timeout: 0,
          maxRetries: 0,
          retryDelay: 1000,
          runMissedOnStartup: false,
          maxMissedRuns: 1,
          allowConcurrent: false,
        },
      }),
      makeExecution(),
      makeSignal()
    )
    const action = executeScriptMock.mock.calls[0]?.[0] as { timeout_secs: number }
    expect(action.timeout_secs).toBe(300)
  })
})

describe("executeCustomTask", () => {
  it("fails with executor-not-found instead of a silent no-op success", async () => {
    const r = await executeCustomTask(makeTask({}), makeExecution(), makeSignal())
    expect(r.success).toBe(false)
    expect(r.terminalReason).toBe("executor-not-found")
    expect(r.error).toMatch(/registerTaskExecutor\("custom"/)
  })
})

describe("re-exports", () => {
  it("exposes executeBackupTask and executePluginTask", async () => {
    expect(typeof executeBackupTask).toBe("function")
    expect(typeof executePluginTask).toBe("function")
    await executeBackupTask(makeTask({}), makeExecution(), makeSignal())
    expect(executeBackupTaskMock).toHaveBeenCalled()
    await executePluginTask(makeTask({}), makeExecution(), makeSignal())
    expect(executePluginTaskMock).toHaveBeenCalled()
  })
})

describe("template health checks", () => {
  it.each([
    [0, false, true],
    [22, false, false],
    [28, true, false],
  ])(
    "propagates exit %i and timeout %s to the notification outcome",
    async (exitCode, timedOut, success) => {
      const { getTemplateById } = await import("../task-templates")
      const draft = getTemplateById("health-check")!.getInput()
      const args = ["https://service.example.test/health"]
      executeScriptMock.mockResolvedValueOnce({
        success,
        exit_code: exitCode,
        timed_out: timedOut,
        stderr: success ? "" : "check failed",
      })
      const outcome = await executeScriptTask(
        makeTask({ type: "script", payload: { ...draft.payload, args } }),
        makeExecution(),
        makeSignal()
      )
      expect(executeScriptMock).toHaveBeenCalledWith(
        expect.objectContaining({ args, code: expect.stringContaining('-- "$1"') }),
        expect.anything()
      )
      expect(outcome.success).toBe(success)
      expect(draft.notification?.onError).toBe(true)
    }
  )
})
