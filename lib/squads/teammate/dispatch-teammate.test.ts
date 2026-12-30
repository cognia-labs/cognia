// Authority storage is exercised with real IndexedDB in run-authority.test.ts.
jest.mock("@/lib/execution/run-authority", () => ({
  ...jest.requireActual("@/lib/execution/run-authority"),
  resolveRunAuthority: jest.fn(async () => ({})),
  enforceRunAuthorityOnSendOptions: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/personal-visibility", () => ({
  preparePersonalDerivedHistory: jest.fn(async (_sessionId: unknown, messages: unknown[]) => ({
    messages,
    visibilityDigest: "test-visibility",
    withheldMessageIds: [],
    readers: [],
  })),
}))
import type { RunModelCallRow } from "@/lib/db/run-model-calls"
import { announceGatewayTaskCall } from "@/lib/gateway/task-attribution"
import type { TurnMeter } from "@/lib/usage/turn-meter"
import { preparePersonalDerivedHistory } from "@/lib/execution/personal-visibility"

import { dispatchTeammate, ExternalRuntimeUnavailableError } from "./dispatch-teammate"
import { closeSession } from "@/lib/ai/agent/execution/sidecar-client"
jest.mock("@/lib/ai/agent/execution/sidecar-client", () => ({
  closeSession: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/acting-authority", () => ({
  ...jest.requireActual("@/lib/execution/acting-authority"),
  startToolExecutionRun: jest.fn(async () => ({ id: "member-run" })),
  finishToolExecutionRun: jest.fn(async () => undefined),
}))
jest.mock("@/lib/execution/run-tree", () => ({
  ...jest.requireActual("@/lib/execution/run-tree"),
  readCallerSession: async (runId?: string) => runId && `caller-of-${runId}`,
}))
import { getRuntimeTranslator } from "@/lib/i18n/runtime-translator"
import { negotiateCapabilityProfile } from "@/lib/ai/agent/external/capability/capability-profile"
import type { TeamRunContext } from "../team-run-context"
jest.mock("@/lib/i18n/runtime-translator", () => ({
  getRuntimeTranslator: jest.fn(async () => (key: string) => `translated:${key}`),
}))
import type { AgentTeam, AgentTeammate } from "@cognia/plugin-contract/types/agent/agent-team"
import { emitSystemBusEvent, SystemEvents } from "@/lib/plugin/messaging/message-bus"
import type { RoutingPlan } from "@cognia/provider-types/auto-router"
import { RUNTIME_CAPABILITIES } from "@/lib/ai/agent/execution/resolve-agent-execution-spec"
import type { RemoteWorkerRunInput } from "../workers/remote-worker-runtime"
import type { DeploymentProfile } from "@cognia/provider-types/provider-profile"
import {
  __resetDeploymentCooldownsForTests,
  deploymentCooldownUntil,
  TeammateBindingError,
} from "./member-execution-target"
import { __resetFusionScopesForTesting } from "@/lib/router-fusion/gate/explicit-run"
import { setAgentTraceWriter } from "@cognia/agent-trace/emitter"
import type { AgentTraceSpan } from "@cognia/plugin-contract/types/agent-trace/span"

const mockedBusEmit = emitSystemBusEvent as jest.Mock
const mockTrackEvent = jest.fn().mockResolvedValue(true)
const recordTeamUsageMock = jest.fn<Promise<null>, unknown[]>(async () => null)
const priceTokensMock = jest.fn()
jest.mock("@/lib/db/session-usage", () => ({
  recordTeamUsage: (...args: unknown[]) => recordTeamUsageMock(...args),
  swallowUsageWrite: (write: Promise<unknown>) => {
    void write.catch(() => undefined)
  },
}))
const putRunModelCallMock = jest.fn(async (row: RunModelCallRow) => row.id)
jest.mock("@/lib/db/run-model-calls", () => ({
  putRunModelCall: (row: RunModelCallRow) => putRunModelCallMock(row),
}))
jest.mock("@/lib/usage/pricing", () => {
  const actual = jest.requireActual("@/lib/usage/pricing")
  return {
    ...actual,
    priceTokensForModel: (...args: unknown[]) => {
      priceTokensMock(...args)
      return actual.priceTokensForModel(...args)
    },
  }
})

jest.mock("@/lib/telemetry/events/track-event", () => ({
  trackEvent: (...args: Parameters<typeof mockTrackEvent>) => mockTrackEvent(...args),
}))

// ── Module mocks ────────────────────────────────────────────────────────────
const isTauriMock = jest.fn<boolean, []>(() => false)
jest.mock("@/lib/tauri", () => ({ isTauri: () => isTauriMock() }))
// Dispatch derives its environment from the host profile; key it to the same
// switch so "sidecar available" still means one mock flip.
jest.mock("@/lib/platform/capabilities", () => ({
  ...jest.requireActual("@/lib/platform/capabilities"),
  detectHostProfile: () => (isTauriMock() ? "desktop" : "web-standalone"),
}))

jest.mock("@/stores/settings", () => ({
  useSettingsStore: {
    getState: () => ({
      settings: { developer: {} },
    }),
  },
}))

// The deployment profile store the member target resolves against. Every
// provider the suites pin has a derived deployment row.
function deploymentProfile(id: string, extra: Partial<DeploymentProfile> = {}): DeploymentProfile {
  return {
    id,
    providerRef: id,
    endpoint: `https://${id}.example`,
    transportProfileRef: "tp-test",
    credentialProfileRef: { kind: "legacy-provider-settings", providerId: id },
    models: [],
    legacyProviderId: id,
    enabled: true,
    ...extra,
  }
}
const DEFAULT_DEPLOYMENTS = ["anthropic", "openai", "zhipu", "dep-a", "dep-b"].map((id) =>
  deploymentProfile(id)
)
const listDeploymentProfilesMock = jest.fn<Promise<DeploymentProfile[]>, []>()
jest.mock("@/lib/db/provider-profiles", () => ({
  listDeploymentProfiles: () => listDeploymentProfilesMock(),
}))
const modelAvailableMock = jest.fn<boolean, [string]>()
jest.mock("@/lib/ai/routing/breaker-state", () => ({
  deploymentBreakerState: (key: string) => (modelAvailableMock(key) ? "closed" : "open"),
}))

const beginTaskWorkspaceTurnMock = jest.fn()
const settleTaskWorkspaceRunMock = jest.fn()
const openRegistryWorkspaceMock = jest.fn()
const recordRegistryWorkspaceResultMock = jest.fn()
jest.mock("@/lib/task-workspace/client", () => ({
  taskIdForMessage: (value: string) => `task:${value}`,
  runIdForTurn: (sessionId: string, runId: number) => `run:${sessionId}:${runId}`,
}))
jest.mock("@/lib/task-workspace/run-lease", () => ({
  openTaskWorkspaceRunLease: async (...args: unknown[]) => {
    const run = await beginTaskWorkspaceTurnMock(...args)
    return run
      ? {
          run,
          settle: (state: unknown) => settleTaskWorkspaceRunMock(run.runId, state),
        }
      : null
  },
}))

const resolveAcpMcpMock = jest.fn<Promise<unknown[]>, unknown[]>(async () => [])
jest.mock("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers", () => ({
  resolveAcpMcpServers: (...a: Parameters<typeof resolveAcpMcpMock>) => resolveAcpMcpMock(...a),
}))

const executeAgentMock = jest.fn()
jest.mock("@/lib/ai/agent/agent-executor", () => ({
  executeAgent: (...a: Parameters<typeof executeAgentMock>) => executeAgentMock(...a),
}))

const createSessionMock = jest.fn((..._a: unknown[]) => Promise.resolve({ id: "sess" }))
const getSessionMock = jest.fn((..._a: unknown[]) => Promise.resolve(undefined as unknown))
const deleteSessionMock = jest.fn((..._a: unknown[]) => Promise.resolve())
jest.mock("@/lib/db/sessions", () => ({
  createSession: (...a: Parameters<typeof createSessionMock>) => createSessionMock(...a),
  getSession: (...a: Parameters<typeof getSessionMock>) => getSessionMock(...a),
  deleteSession: (...a: Parameters<typeof deleteSessionMock>) => deleteSessionMock(...a),
}))

const resolveCharacterByIdMock = jest.fn((..._a: unknown[]) =>
  Promise.resolve(undefined as unknown)
)
jest.mock("@/lib/db/characters", () => ({
  resolveCharacterById: (...a: unknown[]) => resolveCharacterByIdMock(...a),
}))

const getSettingsMock = jest.fn().mockResolvedValue({})
jest.mock("@/lib/db/settings", () => ({ getSettings: () => getSettingsMock() }))

const resolveSendOptionsMock = jest.fn((..._a: unknown[]) => Promise.resolve({}))
jest.mock("@/lib/claude/build-options", () => ({
  resolveSendOptions: (...a: Parameters<typeof resolveSendOptionsMock>) =>
    resolveSendOptionsMock(...a),
}))

const runAndCaptureMock = jest.fn()
jest.mock("@/lib/ai/agent/execution/run-and-capture", () => ({
  runAndCaptureAssistantReply: (...a: Parameters<typeof runAndCaptureMock>) =>
    runAndCaptureMock(...a),
}))

const resolveProviderAttemptOptionsMock = jest.fn()
const applyProviderAttemptLimitsMock = jest.fn(
  (
    ...args: Parameters<
      (typeof import("@/lib/ai/providers/provider-attempt-options"))["applyProviderAttemptLimits"]
    >
  ) =>
    jest
      .requireActual("@/lib/ai/providers/provider-attempt-options")
      .applyProviderAttemptLimits(...args)
)
jest.mock("@/lib/ai/providers/provider-attempt-options", () => ({
  ...jest.requireActual("@/lib/ai/providers/provider-attempt-options"),
  resolveProviderAttemptOptions: (...a: Parameters<typeof resolveProviderAttemptOptionsMock>) =>
    resolveProviderAttemptOptionsMock(...a),
  applyProviderAttemptLimits: (...a: Parameters<typeof applyProviderAttemptLimitsMock>) =>
    applyProviderAttemptLimitsMock(...a),
}))

const hookFns = {
  hasAnyHook: jest.fn(() => false),
  dispatchOnAgentStep: jest.fn(),
  dispatchOnTeammateClaim: jest.fn(),
  dispatchOnTeammateRelease: jest.fn(),
  dispatchOnAgentStart: jest.fn(),
  dispatchOnAgentComplete: jest.fn(),
  dispatchOnAgentError: jest.fn(),
}
jest.mock("@/lib/plugin/messaging/hooks-system", () => ({
  getPluginLifecycleHooks: () => hookFns,
}))

jest.mock("@/lib/plugin/messaging/message-bus", () => {
  const actual = jest.requireActual("@/lib/plugin/messaging/message-bus")
  return { ...actual, emitSystemBusEvent: jest.fn() }
})

const resolveExternalMock = jest.fn<Promise<string | null>, unknown[]>(async () => null)
jest.mock("./resolve-external-backing", () => ({
  resolveTeammateExternalAgent: (...a: Parameters<typeof resolveExternalMock>) =>
    resolveExternalMock(...a),
  resolveTeammatePinnedConfigId: jest.requireActual("./resolve-external-backing")
    .resolveTeammatePinnedConfigId,
  resolveTeammatePresetId: jest.requireActual("./resolve-external-backing").resolveTeammatePresetId,
}))

// Passthrough spy on the ONE resolver, so a test can assert what was handed to
// it. Mocking its RESULT would defeat the purpose — the point of these
// assertions is that the real resolver receives the real projection.
const resolveSpecMock = jest.fn()
jest.mock("@/lib/ai/agent/execution/resolve-agent-execution-spec", () => {
  const actual = jest.requireActual("@/lib/ai/agent/execution/resolve-agent-execution-spec")
  return {
    ...actual,
    resolveAgentExecutionSpec: (input: unknown) => {
      resolveSpecMock(input)
      return actual.resolveAgentExecutionSpec(input)
    },
  }
})

const externalExecuteMock = jest.fn()
const externalSteerMock = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const externalCancelMock = jest.fn<Promise<void>, unknown[]>(async () => undefined)
const externalCancelRetiresSessionMock = jest.fn<boolean, unknown[]>(() => false)
// The capability profile the manager reports for the resolved external agent.
// `undefined` by default so the existing suites exercise the "no negotiated
// profile" path; individual tests set it to assert the projection reaches the
// frozen spec.
let externalCapabilityProfileMock: unknown
let externalProtocolMock = "acp"
let externalTransportMock = "stdio"
let externalEndpointMock: string | undefined
let externalDefaultPermissionModeMock: string | undefined
const knownLocalExternalProcessMock = jest.fn((_processId: string) => false)
jest.mock("@/lib/ai/agent/external/agent-transport", () => ({
  ...jest.requireActual("@/lib/ai/agent/external/agent-transport"),
  isKnownLocalExternalAgentProcess: (processId: string) => knownLocalExternalProcessMock(processId),
}))
const remoteHostActiveMock = jest.fn(() => false)
jest.mock("@/lib/tauri/transport-routing", () => ({
  ...jest.requireActual("@/lib/tauri/transport-routing"),
  isRemoteHostActive: () => remoteHostActiveMock(),
}))
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: () => ({
    execute: (...a: Parameters<typeof externalExecuteMock>) => externalExecuteMock(...a),
    steerSession: (...args: unknown[]) => externalSteerMock(...args),
    cancel: (...args: unknown[]) => externalCancelMock(...args),
    cancelRetiresSession: (...args: unknown[]) => externalCancelRetiresSessionMock(...args),
    getAgentCapabilityProfile: () => externalCapabilityProfileMock,
    connect: async () => undefined,
    getAgent: () => ({
      config: {
        protocol: externalProtocolMock,
        transport: externalTransportMock,
        process: { command: "agent" },
        network: externalEndpointMock ? { endpoint: externalEndpointMock } : undefined,
        ...(externalDefaultPermissionModeMock
          ? { defaultPermissionMode: externalDefaultPermissionModeMock }
          : {}),
      },
    }),
  }),
}))

const placeDispatchedAgentMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/sandbox/host-agent-placement", () => ({
  placeDispatchedAgent: (...args: unknown[]) => placeDispatchedAgentMock(...args),
}))

const applyTeammateTwinContextMock = jest.fn()
jest.mock("./twin-context", () => ({
  applyTeammateTwinContext: (...a: Parameters<typeof applyTeammateTwinContextMock>) =>
    applyTeammateTwinContextMock(...a),
}))

const beginDurableDispatchMock = jest.fn()
const recordSpendMock = jest.fn(async (_spend: unknown) => undefined)
function mockCurrentDispatch() {
  beginDurableDispatchMock.mockResolvedValue({
    childRunId: "current-child",
    startLocalExecution: async () => {},
    prepareTurnContext: async () => "",
    capture: jest.fn(),
    run: (operation: () => Promise<unknown>) => operation(),
    complete: jest.fn(),
    fail: jest.fn(),
  })
}
jest.mock("../durable/durable-dispatch", () => ({
  beginDurableDispatch: async (...args: Parameters<typeof beginDurableDispatchMock>) => {
    const dispatch = await beginDurableDispatchMock(...args)
    return dispatch
      ? {
          projectIfCurrent: async (project: () => void) => {
            project()
            return true
          },
          recordSpend: recordSpendMock,
          ...dispatch,
        }
      : dispatch
  },
}))

/** What the run's record holds of earlier dispatches. */
const listChildrenMock = jest.fn(async (_runId: string): Promise<unknown[]> => [])
const parkSquadRecoveryMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("../squad/squad-lifecycle-runner", () => ({
  parkSquadRecovery: (...args: unknown[]) => parkSquadRecoveryMock(...args),
}))

jest.mock("../durable/durable-runtime", () => ({
  getDurableTeamCoordinator: () => ({
    store: { listChildren: (runId: string) => listChildrenMock(runId) },
  }),
}))

const remoteRunMock = jest.fn()
const remoteWorkersMock = jest.fn(() => [] as unknown[])
jest.mock("../workers/remote-worker-runtime", () => {
  const actual = jest.requireActual("../workers/remote-worker-runtime")
  return {
    ...actual,
    getRemoteWorkerRuntime: () => ({
      listWorkers: () => remoteWorkersMock(),
      run: (...args: Parameters<typeof remoteRunMock>) => remoteRunMock(...args),
    }),
  }
})

const renewDispatchLeaseMock = jest.fn(async (..._args: unknown[]) => true)
const sourceRunStatusMock = jest.fn(() => "running")
const safeReplayMock = jest.fn(async (..._args: unknown[]) => true)
jest.mock("@cognia/agent-orchestration/coordinator", () => ({
  ...jest.requireActual("@cognia/agent-orchestration/coordinator"),
  isStoredChildReplaySafe: (...args: unknown[]) => safeReplayMock(...args),
}))
const claimDispatchLeaseMock = jest.fn<Promise<unknown>, unknown[]>(async () => undefined)
const getAgentTeamChildRunMock = jest.fn(async (..._args: unknown[]) => undefined as unknown)
const updateChildRunMock = jest.fn(async (..._args: unknown[]) => true)
const settleDispatchLeaseMock = jest.fn(async (..._args: unknown[]) => true)
const advanceRemoteEventMock = jest.fn(async (..._args: unknown[]) => true)
jest.mock("@/lib/db/agent-team-runtime", () => ({
  projectAgentTeamDispatchEpoch: async (
    _child: string,
    _epoch: number,
    _now: number,
    project: () => Promise<void>
  ) => {
    await project()
    return true
  },
  projectAgentTeamDispatchEvent: async (
    _child: string,
    _epoch: number,
    _now: number,
    event: { type: string; sourceEventId?: string }
  ) => {
    if (event.sourceEventId?.includes(":remote:")) await projectRemoteEventMock(event)
    else await projectChildLifecycleMock(event)
    return true
  },
  claimAgentTeamDispatchLease: (...args: Parameters<typeof claimDispatchLeaseMock>) =>
    claimDispatchLeaseMock(...args),
  getAgentTeamChildRun: (...args: Parameters<typeof getAgentTeamChildRunMock>) =>
    getAgentTeamChildRunMock(...args),
  getAgentTeamRun: async () => ({
    id: "run1",
    teamId: "team1",
    projectId: "project1",
    objective: "Ship",
    status: sourceRunStatusMock(),
    priority: 0,
    decisionVersion: 0,
    createdAt: 1,
    updatedAt: 1,
  }),
  getLatestAgentTeamCheckpoint: async () => ({ id: "checkpoint", replay: "safe" }),
  renewAgentTeamDispatchLease: (...args: unknown[]) => renewDispatchLeaseMock(...args),
  settleAgentTeamDispatchLease: (...args: Parameters<typeof settleDispatchLeaseMock>) =>
    settleDispatchLeaseMock(...args),
  updateAgentTeamChildRun: (...args: Parameters<typeof updateChildRunMock>) =>
    updateChildRunMock(...args),
  advanceAgentTeamRemoteEvent: (...args: Parameters<typeof advanceRemoteEventMock>) =>
    advanceRemoteEventMock(...args),
}))

const projectRemoteEventMock = jest.fn(async (..._args: unknown[]) => undefined)
const projectChildLifecycleMock = jest.fn(async (..._args: unknown[]) => undefined)
const projectFleetMock = jest.fn(async (..._args: unknown[]) => undefined)
jest.mock("@/lib/execution/agent-team-bridge", () => ({
  agentTeamExecutionRunId: (runId: string) => `execution:team:${runId}`,
  projectRemoteAgentTeamEvent: (...args: Parameters<typeof projectRemoteEventMock>) =>
    projectRemoteEventMock(...args),
  projectAgentTeamChildLifecycle: (...args: Parameters<typeof projectChildLifecycleMock>) =>
    projectChildLifecycleMock(...args),
}))
jest.mock("@/lib/fleet/managed-session-projection", () => ({
  projectManagedFleetSession: (...args: Parameters<typeof projectFleetMock>) =>
    projectFleetMock(...args),
}))

const decisionContextMock = jest.fn(async () => "")
jest.mock("@cognia/agent-orchestration/decision-ledger", () => ({
  createDecisionLedger: () => ({ context: decisionContextMock }),
}))

// Router + Fusion (ADR-0188 D3/D21). Only the dynamic engine import and the
// settings read are stubbed: the gate, `runMemberFusionTurn` and the dispatch
// wiring under test are the real ones.
let fusionSettings: unknown = {
  routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } },
}
const runAgentsWorkflowsFusionMock = jest.fn()
jest.mock("@/lib/router-fusion/gate/current-settings", () => ({
  currentRouterFusionGateSettings: async () => fusionSettings,
}))
jest.mock("@/lib/router-fusion/gate/load-engine", () => ({
  loadRouterFusionHost: async () => ({
    runAgentsWorkflowsFusion: (...args: unknown[]) => runAgentsWorkflowsFusionMock(...args),
  }),
  __resetRouterFusionHostForTesting: () => {},
}))

jest.mock("@/lib/router-fusion/routing/delegate-capabilities", () => ({
  delegateProjectRoot: async () => "/repo",
}))
jest.mock("@/lib/execution/run-control", () => ({
  ...jest.requireActual("@/lib/execution/run-control"),
  createRunInterrupt: jest.fn(),
}))
jest.mock("@/lib/db/execution-runs", () => ({
  ...jest.requireActual("@/lib/db/execution-runs"),
  getExecutionRun: jest.fn(),
}))

// ── Fixtures ────────────────────────────────────────────────────────────────
function makeTeammate(overrides: Partial<AgentTeammate> = {}): AgentTeammate {
  return {
    id: "tm1",
    teamId: "team1",
    name: "Worker",
    description: "does work",
    role: "teammate",
    status: "idle",
    config: {},
    completedTaskIds: [],
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    progress: 0,
    createdAt: new Date(0),
    ...overrides,
  }
}

function routingPlan(): RoutingPlan {
  const orderedCandidates = [
    {
      providerId: "anthropic",
      modelId: "claude-sonnet-4-6",
      deploymentId: "anthropic::claude-sonnet-4-6",
      reasonCodes: [],
    },
    {
      providerId: "openai",
      modelId: "gpt-5.6",
      deploymentId: "openai::gpt-5.6",
      reasonCodes: [],
    },
  ]
  return {
    decisionId: "team-route",
    surface: "agent",
    requested: { kind: "auto" },
    strategy: "reliability",
    selected: orderedCandidates[0],
    orderedCandidates,
    reasonCodes: [],
    rejected: [],
    replayPolicy: "pre-commit-only",
    createdAt: 1,
  }
}

function makeCtx(
  teammate: AgentTeammate | null,
  configOverrides: Partial<AgentTeam["config"]> = {},
  modelHint?: string
) {
  const pool = {
    claim: jest.fn(() => teammate),
    recordSuccess: jest.fn(),
    recordFailure: jest.fn(),
    availableCount: jest.fn(() => (teammate ? 1 : 0)),
    isDisqualified: jest.fn(() => false),
    allUnavailable: jest.fn(() => !teammate),
    onAllUnavailable: jest.fn(() => () => {}),
    onTeammateDisqualified: jest.fn(() => () => {}),
    forceUnquarantine: jest.fn(),
    rejoin: jest.fn(),
  }
  const storeWriter = {
    addMessage: jest.fn(),
    setTaskStatus: jest.fn(),
    updateTeammate: jest.fn(),
  }
  const notifier = { notify: jest.fn() }
  const ctx = {
    runId: "run1",
    teamId: "team1",
    team: {
      id: "team1",
      name: "Team",
      config: {
        maxTeammates: 5,
        maxConcurrentTeammates: 3,
        executionMode: "coordinated",
        displayMode: "expanded",
        ...configOverrides,
      },
    },
    pool,
    budget: { add: jest.fn() },
    notifier,
    concurrency: { get: () => 3 },
    modelPref: { get: () => ({ modelHint }) },
    storeWriter,
    resolvedCapabilities: new Map(),
    externalAgentInstances: new Map(),
  } as unknown as TeamRunContext
  if (configOverrides.workingDir) {
    Object.assign(ctx, {
      workspaceController: {
        openDispatch: openRegistryWorkspaceMock,
        recordDispatchResult: recordRegistryWorkspaceResultMock,
      },
    })
  }
  return { ctx, pool, storeWriter, notifier }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(preparePersonalDerivedHistory).mockImplementation(async (_sessionId, messages) => ({
    messages: [...messages],
    visibilityDigest: "test-visibility",
    withheldMessageIds: [],
    readers: [],
  }))
  listDeploymentProfilesMock.mockReset().mockResolvedValue(DEFAULT_DEPLOYMENTS)
  modelAvailableMock.mockReset().mockReturnValue(true)
  __resetDeploymentCooldownsForTests()
  externalProtocolMock = "acp"
  externalTransportMock = "stdio"
  externalEndpointMock = undefined
  externalDefaultPermissionModeMock = undefined
  knownLocalExternalProcessMock.mockReturnValue(false)
  remoteHostActiveMock.mockReturnValue(false)
  externalCancelRetiresSessionMock.mockReset().mockReturnValue(false)
  resolveSendOptionsMock.mockResolvedValue({})
  isTauriMock.mockReturnValue(false)
  // Task Workspace is GA — a dispatch with a working dir always opens a lease,
  // and dispatch fails hard when the host cannot give it an execution root.
  beginTaskWorkspaceTurnMock.mockResolvedValue({
    runId: "task-run-default",
    executionRoot: "/isolated/task-run-default",
  })
  settleTaskWorkspaceRunMock.mockResolvedValue([])
  openRegistryWorkspaceMock.mockResolvedValue({
    bundleTurnId: "bundle-turn-default",
    bundleId: "bundle-default",
    run: { runId: "task-run-default", executionRoot: "/registry/task-run-default" },
    runs: [],
    primaryAlias: "/registry/task-run-default",
    additionalAliases: [],
    settle: (state: unknown) => settleTaskWorkspaceRunMock("task-run-default", state),
    abort: jest.fn(async () => []),
  })
  recordRegistryWorkspaceResultMock.mockReset()
  resolveExternalMock.mockResolvedValue(null)
  applyTeammateTwinContextMock.mockResolvedValue({ systemPrompt: "unused-default", applied: false })
  beginDurableDispatchMock.mockReset()
  remoteRunMock.mockReset()
  remoteWorkersMock.mockReset().mockReturnValue([])
  claimDispatchLeaseMock.mockReset()
  renewDispatchLeaseMock.mockReset().mockResolvedValue(true)
  sourceRunStatusMock.mockReset().mockReturnValue("running")
  safeReplayMock.mockReset().mockResolvedValue(true)
  getAgentTeamChildRunMock.mockReset().mockResolvedValue(undefined)
  updateChildRunMock.mockReset().mockResolvedValue(true)
  settleDispatchLeaseMock.mockClear()
  advanceRemoteEventMock.mockReset().mockResolvedValue(true)
  projectRemoteEventMock.mockClear()
  projectChildLifecycleMock.mockClear()
  projectFleetMock.mockClear()
  decisionContextMock.mockResolvedValue("")
  resolveProviderAttemptOptionsMock.mockResolvedValue({
    providerCredentials: { apiKey: "fallback-key", protocol: "openai" },
  })
  getSettingsMock.mockResolvedValue({})
  fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: false } } }
  runAgentsWorkflowsFusionMock.mockReset()
  __resetFusionScopesForTesting()
})

describe("dispatchTeammate — workflow workspace", () => {
  it.each([
    { access: "write" as const },
    { access: "read" as const, repositoryId: "primary" },
    { access: "read" as const, fileOwnership: ["workflow.json"] },
  ])(
    "rejects repository access %j before admitting a child or opening a workspace",
    async (request) => {
      isTauriMock.mockReturnValue(true)
      const { ctx } = makeCtx(makeTeammate())
      await expect(
        dispatchTeammate(
          {
            ...ctx,
            workflowWorkspace: { sessionId: "parent", squadId: ctx.teamId, key: "graph" },
          },
          { taskId: "t1", prompt: "work", ...request }
        )
      ).rejects.toThrow("Workflow teammates cannot request repository ownership")
      expect(beginDurableDispatchMock).not.toHaveBeenCalled()
      expect(openRegistryWorkspaceMock).not.toHaveBeenCalled()
      expect(runAndCaptureMock).not.toHaveBeenCalled()
      expect(executeAgentMock).not.toHaveBeenCalled()
    }
  )
})

describe("dispatchTeammate — text-only fallback", () => {
  it.each([
    ["stdio", false, "acp", undefined, true],
    ["stdio", true, "acp", undefined, false],
    ["websocket", false, "acp", undefined, false],
    ["stdio", false, "acp", "https://executor.invalid", false],
    ["stdio", false, "a2a", undefined, false],
    ["stdio", false, "custom", undefined, false],
  ] as const)(
    "records the actual external executor owner for %s (remote=%s, protocol=%s, endpoint=%s)",
    async (transport, remote, protocol, endpoint, processOwned) => {
      isTauriMock.mockReturnValue(true)
      externalTransportMock = transport
      externalProtocolMock = protocol
      externalEndpointMock = endpoint
      knownLocalExternalProcessMock.mockReturnValue(!remote)
      resolveExternalMock.mockResolvedValue("agent-1")
      // Connecting may await before choosing a Host. The actual process
      // origin, rather than the pre-admission snapshot, decides ownership.
      externalExecuteMock.mockImplementation(async () => {
        remoteHostActiveMock.mockReturnValue(remote)
        return { success: true, finalResponse: "ok", sessionId: "native-session" }
      })
      const attachControl = jest.fn(async () => () => {})
      mockCurrentDispatch()
      const dispatch = await beginDurableDispatchMock()
      beginDurableDispatchMock.mockResolvedValue({ ...dispatch, attachControl })
      const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))
      await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })
      expect(beginDurableDispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          runtime: "codex",
          executorRegistry: "unconfirmed",
        })
      )
      expect(attachControl).toHaveBeenCalledWith(
        expect.anything(),
        "native-session",
        processOwned ? "external-process" : "unconfirmed",
        expect.any(String)
      )
    }
  )
  it("withholds a child's result when its root readers change during the child turn", async () => {
    let tightened = false
    const prepare = jest.mocked(preparePersonalDerivedHistory)
    prepare.mockImplementation(
      async (_session, messages) =>
        ({
          messages: messages.map((message) =>
            tightened
              ? { ...message, content: "[Withheld: personal content of Host owner]" }
              : message
          ),
          visibilityDigest: "live",
          withheldMessageIds: [],
          readers: [],
        }) as never
    )
    executeAgentMock.mockImplementationOnce(async () => {
      tightened = true
      return { text: "PRIVATE_TEAM_RESULT" }
    })
    try {
      const { ctx } = makeCtx(makeTeammate())
      const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "new task" })
      expect(result.text).toBe("[Withheld: personal content of Host owner]")
      expect(executeAgentMock.mock.calls[0][0]).toBe("new task")
      expect(executeAgentMock.mock.calls[0][1].parentRunId).toEqual(`execution:team:${ctx.runId}`)
      expect(prepare).toHaveBeenLastCalledWith(
        undefined,
        expect.any(Array),
        expect.objectContaining({ executionRunId: `execution:team:${ctx.runId}` })
      )
    } finally {
      prepare.mockImplementation(
        async (_session, messages) =>
          ({
            messages: [...messages],
            visibilityDigest: "test-visibility",
            withheldMessageIds: [],
            readers: [],
          }) as never
      )
    }
  })

  it("keeps a teammate on this Host when the run pins it there (a delivery, ADR-0264 §5)", async () => {
    executeAgentMock.mockResolvedValue({ text: "the answer" })
    const team = {
      defaultExecution: { mode: "inherit", executionTarget: { mode: "auto" } },
    } as const
    // Without the pin the inherited remote target is refused (remote dispatch is off).
    await expect(
      dispatchTeammate(makeCtx(makeTeammate(), team).ctx, { taskId: "t1", prompt: "do it" })
    ).rejects.toThrow("translated:remoteDispatchDisabled")
    expect(executeAgentMock).not.toHaveBeenCalled()

    const { ctx } = makeCtx(makeTeammate(), team)
    const result = await dispatchTeammate(
      { ...ctx, colocateTeammates: true },
      { taskId: "t1", prompt: "do it" }
    )
    expect(result.channel).toBe("text")
    expect(executeAgentMock).toHaveBeenCalled()
  })

  it("runs the AI-SDK path off-desktop and records success", async () => {
    executeAgentMock.mockResolvedValue({ text: "the answer" })
    const { ctx, pool } = makeCtx(makeTeammate())

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(result.channel).toBe("text")
    expect(beginDurableDispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({ executorRegistry: "unconfirmed" })
    )
    expect(result.text).toBe("the answer")
    expect(result.teammateId).toBe("tm1")
    expect(executeAgentMock).toHaveBeenCalledTimes(1)
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(pool.recordSuccess).toHaveBeenCalledWith("tm1")
    expect(hookFns.dispatchOnAgentStart).toHaveBeenCalledTimes(1)
    expect(hookFns.dispatchOnAgentComplete).toHaveBeenCalledTimes(1)
    // Plugin bus mirrors the team agent lifecycle (ids only).
    expect(mockedBusEmit).toHaveBeenCalledWith(
      SystemEvents.AGENT_STARTED,
      expect.objectContaining({ agentId: "tm1", teamId: "team1" })
    )
    expect(mockedBusEmit).toHaveBeenCalledWith(
      SystemEvents.AGENT_COMPLETED,
      expect.objectContaining({ agentId: "tm1" })
    )
    // The resolver is no longer behind a flag, so every team dispatch now also
    // records which runtime/route it froze. Names are pinned exactly so a new
    // event cannot appear here unnoticed.
    expect(mockTrackEvent.mock.calls.map(([name]) => name)).toEqual([
      "agent.teammate.started",
      "agent.execution.resolved",
      "agent.teammate.completed",
    ])
    expect(mockTrackEvent).toHaveBeenCalledWith("agent.teammate.started", {
      runId: "run1",
      teamId: "team1",
      role: "teammate",
    })
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "agent.execution.resolved",
      expect.objectContaining({ surface: "team", legacyMigrated: true })
    )
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "agent.teammate.completed",
      expect.objectContaining({ runId: "run1", teamId: "team1", channel: "text" })
    )
  })

  it("records a bounded failure class without exporting the error message", async () => {
    executeAgentMock.mockRejectedValue(new TypeError("private provider response"))
    const { ctx } = makeCtx(makeTeammate())

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })).rejects.toThrow(
      "private provider response"
    )
    expect(mockTrackEvent).toHaveBeenCalledWith(
      "agent.teammate.failed",
      expect.objectContaining({ runId: "run1", teamId: "team1", errorType: "TypeError" })
    )
    expect(JSON.stringify(mockTrackEvent.mock.calls)).not.toContain("private provider response")
  })

  it("reports degradedReason on the result when a tool-capable claude teammate degrades to text (ADR-0090)", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
    expect(result.degradedReason).toBe("sidecar-unavailable")
  })

  it("draws usage/attempts/failures through the run budget governor when present (ADR-0090)", async () => {
    const { createRunBudgetGovernor } = await import("@/lib/ai/agent/execution/run-budget-governor")
    executeAgentMock.mockResolvedValue({
      text: "ok",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    })
    const { ctx, notifier } = makeCtx(makeTeammate())
    const governor = createRunBudgetGovernor({
      runId: "run1",
      limit: 0,
      onCritical: "notify",
      notifier: notifier as never,
    })
    ;(ctx as { governor?: unknown }).governor = governor

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(governor.children()).toEqual([
      expect.objectContaining({
        childRunId: "run1:tm1:t1",
        usedTokens: 15,
        attempts: 1,
        failures: 0,
      }),
    ])
    expect(governor.totals().usedTokens).toBe(15)

    // A failing dispatch ledgers the failure on the same child account.
    executeAgentMock.mockRejectedValueOnce(new Error("boom"))
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "again" })).rejects.toThrow("boom")
    expect(governor.children()[0]).toMatchObject({ attempts: 2, failures: 1 })
  })

  it("resolver flag on: pool bindings pick the first candidate and legacy provider rows migrate (ADR-0090 P7)", async () => {
    try {
      executeAgentMock.mockResolvedValue({ text: "ok" })
      // Pool member: deterministic first-candidate pick feeds the resolver.
      const pooled = makeTeammate({
        config: { execution: { mode: "pool", candidateIds: ["dep-a", "dep-b"] } },
      })
      const { ctx } = makeCtx(pooled)
      const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })
      expect(result.channel).toBe("text") // no sidecar in this env — parity holds

      // Legacy raw-cred member migrates to its provider-id deployment ref
      // (dispatch does not throw, raw values never leave the config).
      const legacy = makeTeammate({
        config: { provider: "zhipu", apiKey: "sk-legacy", baseURL: "https://x" } as never,
      })
      const { ctx: ctx2 } = makeCtx(legacy)
      const result2 = await dispatchTeammate(ctx2, { taskId: "t2", prompt: "go" })
      expect(result2.text).toBe("ok")
    } finally {
    }
  })

  it("resolver flag on: the unified resolver picks the same text channel (parity)", async () => {
    try {
      executeAgentMock.mockResolvedValue({ text: "ok" })
      const { ctx, notifier } = makeCtx(makeTeammate())

      const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
      expect(result.channel).toBe("text")
      expect(result.degradedReason).toBe("sidecar-unavailable")
      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ dedupeKey: "text-fallback:run1:tm1" })
      )
    } finally {
    }
  })

  it("forwards preferTeammateId to pool.claim (skill-aware assignment)", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx, pool } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it", preferTeammateId: "tm1" })
    expect(pool.claim).toHaveBeenCalledWith("t1", { preferTeammateId: "tm1" })
  })

  it("claims without options when no preferTeammateId is given", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx, pool } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
    expect(pool.claim).toHaveBeenCalledWith("t1", undefined)
  })

  it("resolves a function prompt against the claimed teammate", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate({ name: "Skeptic" }))

    await dispatchTeammate(ctx, { taskId: "t1", prompt: (tm) => `hello ${tm.name}` })

    expect(executeAgentMock).toHaveBeenCalledWith("hello Skeptic", expect.any(Object))
  })

  it("tells a function prompt whether the member will have the team's tools", async () => {
    const prompt = jest.fn(() => "go")
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())
    const autonomous = { ...ctx, desk: {} as never }
    await dispatchTeammate(autonomous, { taskId: "t1", prompt })
    // The text rail runs no tools, whatever the Squad allows.
    expect(prompt).toHaveBeenLastCalledWith(expect.anything(), { teamTools: false })

    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok", messageId: "m1" })
    await dispatchTeammate(autonomous, { taskId: "t1", prompt })
    expect(prompt).toHaveBeenLastCalledWith(expect.anything(), { teamTools: true })
    await dispatchTeammate(ctx, { taskId: "t1", prompt })
    expect(prompt).toHaveBeenLastCalledWith(expect.anything(), { teamTools: false })
  })

  it("names the chat that waits for the Squad's run", async () => {
    const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
    jest
      .mocked(startToolExecutionRun)
      .mockResolvedValueOnce({ id: "member-run", parentRunId: "squad-run" } as never)
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockClear().mockResolvedValue({ text: "ok", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })
    expect(runAndCaptureMock.mock.calls[0][3]).toMatchObject({
      execution: { kind: "team", calledFrom: "caller-of-squad-run" },
    })
  })

  it("forwards the team defaultMaxSteps to executeAgent", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate(), { defaultMaxSteps: 7 })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
    expect(executeAgentMock).toHaveBeenCalledWith("do it", expect.objectContaining({ maxSteps: 7 }))
  })

  it("prefers the teammate's maxSteps over the team default", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { maxSteps: 3 } }), { defaultMaxSteps: 7 })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
    expect(executeAgentMock).toHaveBeenCalledWith("do it", expect.objectContaining({ maxSteps: 3 }))
  })

  it("omits maxSteps when neither teammate nor team set it", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
    expect(executeAgentMock.mock.calls[0][1]).not.toHaveProperty("maxSteps")
  })
})

describe("dispatchTeammate — durable execution environment", () => {
  it.each(["sidecar", "external"])(
    "passes the origin child and dispatch epoch to %s processes",
    async (channel) => {
      isTauriMock.mockReturnValue(true)
      mockCurrentDispatch()
      const dispatch = await beginDurableDispatchMock()
      beginDurableDispatchMock.mockResolvedValue({
        ...dispatch,
        dispatchEpoch: 7,
        attachControl: jest.fn(),
        trackLocalStop: jest.fn(),
        bindLocalSidecarSession: jest.fn(async () => {}),
      })
      createSessionMock.mockResolvedValue({ id: "origin-session" })
      getSessionMock.mockResolvedValue({ id: "origin-session", kind: "team" })
      runAndCaptureMock.mockResolvedValue({ text: "answer" })
      externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "answer" })
      if (channel === "external") resolveExternalMock.mockResolvedValue("agent-1")
      const { ctx } = makeCtx(
        makeTeammate({ config: { runtime: channel === "external" ? "codex" : "claude" } })
      )
      await dispatchTeammate(ctx, { taskId: "t1", prompt: "work" })
      const origin = { childRunId: "current-child", dispatchEpoch: 7 }
      if (channel === "sidecar")
        expect(runAndCaptureMock.mock.calls[0][2]).toMatchObject({ processOrigin: origin })
      else
        expect(externalExecuteMock.mock.calls[0][2]).toMatchObject({
          context: { custom: { processOrigin: origin } },
        })
    }
  )

  it("passes admission cancellation through environment preparation without invoking the executor", async () => {
    const admission = new AbortController()
    mockCurrentDispatch()
    const dispatch = await beginDurableDispatchMock()
    beginDurableDispatchMock.mockResolvedValue({
      ...dispatch,
      attachEnvironment: jest.fn(),
      setWorkspace: jest.fn(),
      run: (operation: (signal: AbortSignal) => Promise<unknown>) => operation(admission.signal),
    })
    const { ctx } = makeCtx(makeTeammate(), {
      repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
    })
    Object.assign(ctx, {
      durableEnvironment: {
        adapter: {
          prepare: async () => {
            admission.abort(Object.assign(new Error("Child terminated"), { name: "AbortError" }))
            return { executionRoot: "/repo" }
          },
          openChild: async () => ({ executionRoot: "/isolated", settle: async () => [] }),
          dispose: async () => {},
        },
        profile: { id: "env-v1" },
        preparedByRepository: new Map(),
      },
    })
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "work" })).rejects.toMatchObject({
      name: "AbortError",
    })
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(runAgentsWorkflowsFusionMock).not.toHaveBeenCalled()
  })

  it("does not write task status when admission rejects before acquiring an epoch", async () => {
    beginDurableDispatchMock.mockRejectedValue(new Error("Child already has an active dispatch"))
    const { ctx, storeWriter } = makeCtx(makeTeammate())
    const updateTask = jest.fn()
    ctx.storeWriter.updateTask = updateTask
    await expect(
      dispatchTeammate(ctx, { taskId: "t1", prompt: "work", recordToStore: true })
    ).rejects.toThrow("Child already has an active dispatch")
    expect(storeWriter.setTaskStatus).not.toHaveBeenCalled()
    expect(updateTask).not.toHaveBeenCalled()
  })
  it("does not fail a newer completed task after stale-epoch rejection", async () => {
    const projectIfCurrent = jest.fn(async (_project: () => void) => false)
    beginDurableDispatchMock.mockResolvedValue({
      childRunId: "child-1",
      prepareTurnContext: async () => "",
      capture: jest.fn(),
      run: async () => {
        throw new Error("Dispatch no longer owns this child attempt")
      },
      fail: jest.fn(),
      projectIfCurrent,
    })
    const { ctx, storeWriter } = makeCtx(makeTeammate())
    await expect(
      dispatchTeammate(ctx, { taskId: "t1", prompt: "work", recordToStore: true })
    ).rejects.toThrow("Dispatch no longer owns this child attempt")
    expect(storeWriter.setTaskStatus).not.toHaveBeenCalled()
    expect(projectIfCurrent).toHaveBeenCalled()
  })
  it("preserves settlement and disposal errors and never reports success", async () => {
    executeAgentMock.mockResolvedValue({ text: "answer" })
    const complete = jest.fn()
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-1",
      capture: jest.fn(),
      attachEnvironment: jest.fn(),
      prepareTurnContext: async () => "",
      setWorkspace: jest.fn(),
      run: (operation: () => Promise<unknown>) => operation(),
      complete,
      fail: jest.fn(),
    })
    const settleError = new Error("snapshot failed")
    const disposeError = new Error("release failed")
    const settle = jest.fn().mockRejectedValue(settleError)
    const dispose = jest.fn().mockRejectedValue(disposeError)
    const { ctx, pool } = makeCtx(makeTeammate(), {
      repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
    })
    Object.assign(ctx, {
      durableEnvironment: {
        adapter: {
          openChild: async () => ({ childRunId: "child-1", executionRoot: "/isolated", settle }),
          dispose,
        },
        profile: { id: "env-v1" },
        preparedByRepository: new Map([["primary", { executionRoot: "/repo" }]]),
      },
    })
    await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toMatchObject({
      errors: [settleError, disposeError],
    })
    expect(settle).toHaveBeenCalledTimes(1)
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(complete).not.toHaveBeenCalled()
    expect(pool.recordSuccess).not.toHaveBeenCalled()
    expect(hookFns.dispatchOnTeammateRelease).toHaveBeenCalledTimes(1)
  })

  it("settles failure and releases the teammate when completion persistence rejects", async () => {
    executeAgentMock.mockResolvedValue({ text: "answer" })
    const fail = jest.fn(async () => undefined)
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-1",
      prepareTurnContext: async () => "",
      capture: jest.fn(),
      run: (operation: () => Promise<unknown>) => operation(),
      complete: async () => {
        throw new Error("completion persistence failed")
      },
      fail,
    })
    const { ctx, pool } = makeCtx(makeTeammate())
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "work" })).rejects.toThrow(
      "completion persistence failed"
    )
    expect(fail).toHaveBeenCalledTimes(1)
    expect(pool.recordFailure).toHaveBeenCalledTimes(1)
    expect(hookFns.dispatchOnTeammateRelease).toHaveBeenCalledTimes(1)
    expect(pool.recordSuccess).not.toHaveBeenCalled()
  })

  it("opens, settles, and disposes the child through the run-scoped environment adapter", async () => {
    executeAgentMock.mockResolvedValue({ text: "durable answer" })
    const setWorkspace = jest.fn(async () => undefined)
    const complete = jest.fn(async () => undefined)
    const attachEnvironment = jest.fn()
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-1",
      capture: jest.fn(),
      attachControl: jest.fn(),
      attachEnvironment,
      prepareTurnContext: jest.fn(async () => ""),
      setWorkspace,
      run: (operation: () => Promise<unknown>) => operation(),
      complete,
      fail: jest.fn(async () => undefined),
    })
    const changes = [
      {
        runId: "workspace-1",
        path: "src/index.ts",
        kind: "modified",
        hash: "content-hash",
        revision: 1,
      },
    ]
    const settle = jest.fn(async () => changes)
    const openChild = jest.fn(async () => ({
      childRunId: "child-1",
      executionRoot: "/repo/.worktrees/child-1",
      branch: "codex/child-1",
      state: "running" as const,
      openedAt: 1,
      settle,
    }))
    const collectEvidence = jest.fn(async () => [
      { kind: "test" as const, title: "pnpm test", content: "passed" },
    ])
    const dispose = jest.fn(async () => undefined)
    const { ctx } = makeCtx(makeTeammate(), {
      repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
    })
    Object.assign(ctx, {
      durableEnvironment: {
        adapter: { openChild, collectEvidence, dispose },
        profile: { id: "env-v1" },
        preparedByRepository: new Map([["primary", { executionRoot: "/repo" }]]),
      },
    })

    await dispatchTeammate(ctx, {
      taskId: "task-1",
      prompt: "do durable work",
      repositoryId: "primary",
    })

    expect(openChild).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run1",
        childRunId: "child-1",
        repositoryPath: "/repo",
        signal: expect.any(AbortSignal),
      })
    )
    expect(beginTaskWorkspaceTurnMock).not.toHaveBeenCalled()
    expect(attachEnvironment).toHaveBeenCalledWith(expect.objectContaining({ openChild }))
    expect(setWorkspace).toHaveBeenCalledWith({
      workspacePath: "/repo/.worktrees/child-1",
      branch: "codex/child-1",
    })
    expect(settle).toHaveBeenCalledWith("ready")
    expect(collectEvidence).toHaveBeenCalledWith("child-1")
    expect(dispose).toHaveBeenCalledWith("child-1")
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        diffContent: JSON.stringify(changes),
        workspaceRevision: expect.stringMatching(/^workspace:sha256:[a-f0-9]{64}$/),
        environmentEvidence: [{ kind: "test", title: "pnpm test", content: "passed" }],
      })
    )
  })
})

describe("dispatchTeammate — remote durable worker", () => {
  function setupRemote(capable = true) {
    process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    const dispatch = {
      childRunId: "child-wp3",
      dispatchEpoch: 1,
      bindDispatchEpoch: jest.fn(),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      capture: jest.fn(),
      prepareTurnContext: jest.fn(async () => "checkpoint context"),
      attachControl: jest.fn(async (..._args: unknown[]) => undefined),
      checkpointPause: jest.fn(async () => true),
      recordRemoteDisposal: jest.fn(async () => undefined),
      recordRemoteControlLoss: jest.fn(async (..._args: unknown[]) => undefined),
      run: (operation: (signal: AbortSignal) => Promise<unknown>) => operation(admission.signal),
      complete: jest.fn(async () => undefined),
      fail: jest.fn(async () => undefined),
      dispose: jest.fn(),
    }
    const admission = new AbortController()
    beginDurableDispatchMock.mockResolvedValue(dispatch)
    remoteWorkersMock.mockReturnValue([
      {
        connectionId: "connection-wp3",
        hostRef: "device:wp3",
        online: true,
        activeTurns: 0,
        lastSeenAt: 1,
        manifest: {
          manifestVersion: 1,
          runtime: "cognia-agent",
          models: ["default"],
          hardCapabilities: [
            ...new Set(Object.values(RUNTIME_CAPABILITIES).flat()),
            "worker-policy-v1",
            ...(capable ? ["worker-self-fence-v1", "turn-interrupt-v1"] : []),
          ],
          fenceGraceMs: 30_000,
          maxActiveTurns: 1,
          credentialProfileRefs: [],
          workspaceBindingRefs: ["repository:project1:primary"],
          taskWorkspace: { enabled: true },
          sandbox: { capabilities: ["filesystem"] },
          platform: { os: "linux", arch: "x64" },
          executionProfile: {
            profileVersion: 1,
            backendId: "cognia-agent",
            runtimeAdapter: "claude-agent-sdk",
            modelBindings: { primary: "default" },
            deploymentRefs: ["anthropic"],
            capabilities: [...RUNTIME_CAPABILITIES["claude-agent-sdk"]],
          },
        },
      },
    ])
    claimDispatchLeaseMock.mockImplementation(async (input: unknown) => ({
      id: "child-wp3",
      dispatchEpoch: 2,
      dispatchLeaseId: (input as { leaseId: string }).leaseId,
      fenceCapable: capable,
      lastRenewalSentAt: Date.now(),
      leaseTtlMs: 60_000,
      remoteSessionId: "old-session",
      lastRemoteEventId: "old-event",
    }))
    const { ctx } = makeCtx(
      makeTeammate({
        config: {
          execution: {
            mode: "pinned",
            deploymentRef: "anthropic",
            executionTarget: { mode: "auto" },
          },
        },
      }),
      {
        repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        defaultPermissionMode: "plan",
      }
    )
    ;(ctx.team as AgentTeam).projectId = "project1"
    const control = {
      steer: jest.fn(),
      pause: jest.fn(async () => false),
      terminate: jest.fn(),
      renew: jest.fn(async (..._args: unknown[]): Promise<void> => undefined),
    }
    let accept!: (outcome: object) => void
    let reject!: (error: unknown) => void
    let started!: () => void
    const ready = new Promise<void>((resolve) => {
      started = resolve
    })
    remoteRunMock.mockImplementation(async (input: RemoteWorkerRunInput) => {
      await input.onSession("new-session")
      await input.onControl(control)
      return new Promise((resolve, fail) => {
        accept = resolve
        reject = fail
        input.signal?.addEventListener("abort", () => fail(input.signal?.reason), { once: true })
        started()
      })
    })
    return {
      ctx,
      dispatch,
      control,
      ready,
      admission,
      finish: (outcome: object = { status: "completed", result: { text: "answer" } }) =>
        accept(outcome),
      reject: (error: unknown) => reject(error),
      run: () => dispatchTeammate(ctx, { taskId: "task-wp3", prompt: "task prompt" }),
    }
  }

  afterEach(() => {
    delete process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
    jest.useRealTimers()
  })

  it("sends fences on dispatch and immediately after each successful DB renewal", async () => {
    jest.useFakeTimers()
    const h = setupRemote()
    const running = h.run()
    await h.ready
    const input = remoteRunMock.mock.calls[0]![0] as RemoteWorkerRunInput
    expect(input.fence).toMatchObject({
      childRunId: "child-wp3",
      dispatchEpoch: 2,
      leaseTtlMs: 60_000,
    })
    let renewDb!: (value: boolean) => void
    renewDispatchLeaseMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          renewDb = resolve
        })
    )
    await jest.advanceTimersByTimeAsync(20_000)
    const recordedAt = renewDispatchLeaseMock.mock.calls[0]![2]
    expect(h.control.renew).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(2_000)
    renewDb(true)
    await jest.advanceTimersByTimeAsync(0)
    expect(h.control.renew).toHaveBeenCalledWith({
      childRunId: "child-wp3",
      dispatchEpoch: 2,
      lastRenewalSentAt: recordedAt,
      leaseTtlMs: 60_000,
    })
    await jest.advanceTimersByTimeAsync(18_000)
    expect(h.control.renew).toHaveBeenCalledTimes(2)
    h.finish()
    await running
  })

  it.each(["db", "worker"])(
    "keeps confirmed completion when a delayed %s renewal fails afterwards",
    async (stage) => {
      jest.useFakeTimers()
      const h = setupRemote()
      let failRenewal!: () => void
      if (stage === "db")
        renewDispatchLeaseMock.mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              failRenewal = () => resolve(false)
            })
        )
      else
        h.control.renew.mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              failRenewal = () => reject(new Error("renewal refused after close"))
            })
        )
      const running = h.run()
      const observed = running.then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error })
      )
      await h.ready
      await jest.advanceTimersByTimeAsync(20_000)
      h.finish({
        status: "completed",
        disposalProof: { kind: "ack", epoch: 2, at: Date.now() },
        result: { text: "proven answer" },
      })
      await jest.advanceTimersByTimeAsync(0)
      failRenewal()
      const result = await observed
      expect(result.error).toBeUndefined()
      expect(result.value).toMatchObject({ text: "proven answer" })
      expect(h.dispatch.fail).not.toHaveBeenCalled()
      expect(h.dispatch.recordRemoteDisposal).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "ack", epoch: 2 })
      )
    }
  )

  it("stops renewing at turn completion while the disposal receipt is still pending", async () => {
    jest.useFakeTimers()
    const h = setupRemote()
    let renewDb!: (ok: boolean) => void
    renewDispatchLeaseMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          renewDb = resolve
        })
    )
    const running = h.run()
    await h.ready
    await jest.advanceTimersByTimeAsync(20_000)
    const input = remoteRunMock.mock.calls[0]![0] as RemoteWorkerRunInput
    input.onTurnCompleted?.()
    renewDb(false)
    await jest.advanceTimersByTimeAsync(20_000)
    expect(input.signal?.aborted).toBe(false)
    expect(renewDispatchLeaseMock).toHaveBeenCalledTimes(1)
    h.finish({
      status: "completed",
      disposalProof: { kind: "ack", epoch: 2, at: Date.now() },
      result: { text: "confirmed" },
    })
    await expect(running).resolves.toMatchObject({ text: "confirmed" })
    expect(h.dispatch.fail).not.toHaveBeenCalled()
    expect(h.control.renew).not.toHaveBeenCalled()
  })

  it.each(["db", "worker"])(
    "still fails if the delayed %s renewal is lost before completion",
    async (stage) => {
      jest.useFakeTimers()
      const h = setupRemote()
      let failRenewal!: () => void
      if (stage === "db")
        renewDispatchLeaseMock.mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              failRenewal = () => resolve(false)
            })
        )
      else
        h.control.renew.mockImplementationOnce(
          () =>
            new Promise<void>((_resolve, reject) => {
              failRenewal = () => reject(new Error("renewal lost before completion"))
            })
        )
      const running = h.run()
      const observed = expect(running).rejects.toThrow()
      await h.ready
      await jest.advanceTimersByTimeAsync(20_000)
      failRenewal()
      await observed
      h.finish({
        status: "completed",
        disposalProof: { kind: "ack", epoch: 2, at: Date.now() },
        result: { text: "too late" },
      })
      expect(h.dispatch.fail).toHaveBeenCalledTimes(1)
      expect(h.dispatch.recordRemoteDisposal).not.toHaveBeenCalled()
    }
  )

  it("keeps old Workers free of fences and renewal RPCs", async () => {
    jest.useFakeTimers()
    const h = setupRemote(false)
    const running = h.run()
    await h.ready
    expect(remoteRunMock.mock.calls[0]![0].fence).toBeUndefined()
    await jest.advanceTimersByTimeAsync(40_000)
    expect(renewDispatchLeaseMock).toHaveBeenCalledTimes(2)
    expect(h.control.renew).not.toHaveBeenCalled()
    h.finish()
    await running
    expect(projectFleetMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "waiting-input" })
    )
  })

  it("queues the child again when the chosen worker turns out to be draining", async () => {
    const h = setupRemote()
    const wait = jest.fn(async () => undefined)
    Object.assign(h.dispatch, { wait })
    const { RemoteWorkerWaitingError } = await import("../workers/remote-worker-runtime")
    remoteRunMock.mockImplementationOnce(async (input: RemoteWorkerRunInput) => {
      await input.onDisposalProof?.({ kind: "ack", epoch: 2, at: 1 })
      throw new RemoteWorkerWaitingError("no_compatible_capacity", "device:wp3", "worker_draining")
    })
    await expect(h.run()).rejects.toMatchObject({ name: "RemoteWorkerWaitingError" })
    expect(h.dispatch.recordRemoteDisposal).toHaveBeenCalledWith({ kind: "ack", epoch: 2, at: 1 })
    expect(h.dispatch.checkpointPause).toHaveBeenCalledTimes(1)
    expect(wait).toHaveBeenCalledWith("worker_draining", "device:wp3")
    expect(h.dispatch.fail).not.toHaveBeenCalled()
  })

  it.each(["db_lost", "db_failure", "worker_refusal", "detach"])(
    "aborts on %s and clears the working fleet projection",
    async (failure) => {
      jest.useFakeTimers()
      const h = setupRemote()
      if (failure === "db_lost") renewDispatchLeaseMock.mockResolvedValueOnce(false)
      if (failure === "db_failure")
        renewDispatchLeaseMock.mockRejectedValueOnce(new Error("database failed"))
      if (failure === "worker_refusal")
        h.control.renew.mockRejectedValueOnce(new Error("renewal refused"))
      const running = h.run()
      const observed = expect(running).rejects.toThrow()
      await h.ready
      if (failure === "detach") {
        const { WorkerDetachedError } = await import("../workers/worker-rpc-pool")
        h.reject(new WorkerDetachedError("connection-wp3", "authority_revoked"))
      } else await jest.advanceTimersByTimeAsync(20_000)
      await observed
      expect(h.dispatch.recordRemoteControlLoss).toHaveBeenCalledTimes(1)
      expect(projectFleetMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: "waiting-input" })
      )
      if (failure.startsWith("db_")) expect(h.control.renew).not.toHaveBeenCalled()
    }
  )

  it.each([true, false])(
    "preserves the recovery checkpoint gate with a fresh capable session (capable=%s)",
    async (capable) => {
      const h = setupRemote(capable)
      sourceRunStatusMock.mockReturnValue("recovering")
      const running = h.run()
      await h.ready
      expect(safeReplayMock).toHaveBeenCalled()
      expect(remoteRunMock.mock.calls[0]![0].recoverySessionId).toBe(
        capable ? undefined : "old-session"
      )
      expect(remoteRunMock.mock.calls[0]![0].lastRemoteEventId).toBe(
        capable ? undefined : "old-event"
      )
      expect(remoteRunMock.mock.calls[0]![0].prompt).toContain("checkpoint context")
      h.finish()
      await running
    }
  )

  it("refuses a fresh recovery dispatch when the checkpoint gate fails", async () => {
    const h = setupRemote()
    sourceRunStatusMock.mockReturnValue("recovering")
    safeReplayMock.mockResolvedValue(false)
    await expect(h.run()).rejects.toThrow("safe checkpoint")
    expect(remoteRunMock).not.toHaveBeenCalled()
  })

  it("does not turn coordinator admission cancellation into an abort of pause_after_turn", async () => {
    const h = setupRemote(false)
    const running = h.run()
    const observed = expect(running).rejects.toThrow("control requested")
    await h.ready
    h.admission.abort(new DOMException("Child pause", "AbortError"))
    expect(remoteRunMock.mock.calls[0]![0].signal.aborted).toBe(false)
    h.control.pause.mockResolvedValueOnce(true)
    const durableControl = h.dispatch.attachControl.mock.calls[0]![0] as {
      pause(): Promise<boolean>
    }
    await expect(durableControl.pause()).resolves.toBe(true)
    h.finish()
    await observed
    expect(h.dispatch.checkpointPause).toHaveBeenCalledTimes(1)
    expect(projectFleetMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "waiting-input" })
    )
  })

  beforeEach(() => {
    delete process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
  })
  afterEach(() => {
    delete process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
  })

  it.each(["inherit", "pinned", "pool"] as const)(
    "refuses disabled remote targets even with %s deployment selection",
    async (mode) => {
      for (const targetMode of ["pinned", "auto"] as const) {
        const executionTarget =
          targetMode === "pinned"
            ? { mode: targetMode, hostRef: "device:saved" }
            : { mode: targetMode }
        const execution =
          mode === "pool"
            ? { mode, candidateIds: ["anthropic"], executionTarget }
            : { mode, executionTarget }
        const { ctx, pool } = makeCtx(makeTeammate({ config: { execution } }))
        await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toThrow(
          "translated:remoteDispatchDisabled"
        )
        expect(pool.recordSuccess).not.toHaveBeenCalled()
      }
      expect(getRuntimeTranslator).toHaveBeenCalledWith(
        "agentTeamsWorkspace.teammateConfig.executionBinding"
      )
      expect(executeAgentMock).not.toHaveBeenCalled()
      expect(runAndCaptureMock).not.toHaveBeenCalled()
      expect(resolveExternalMock).not.toHaveBeenCalled()
      expect(remoteRunMock).not.toHaveBeenCalled()
    }
  )

  it("refuses a disabled remote target inherited from the team default", async () => {
    const { ctx } = makeCtx(makeTeammate(), {
      defaultExecution: { mode: "inherit", executionTarget: { mode: "auto" } },
    })
    await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toThrow(
      "translated:remoteDispatchDisabled"
    )
    expect(executeAgentMock).not.toHaveBeenCalled()
  })

  it("does not run locally if durable remote admission is unavailable", async () => {
    process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    const { ctx } = makeCtx(
      makeTeammate({
        config: { execution: { mode: "inherit", executionTarget: { mode: "auto" } } },
      })
    )
    await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toThrow(
      "translated:remoteDispatchUnavailable"
    )
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(remoteRunMock).not.toHaveBeenCalled()
  })

  it("rechecks the flag after admission instead of falling back locally", async () => {
    process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    const fail = jest.fn()
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-remote",
      prepareTurnContext: async () => {
        process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "false"
      },
      run: (operation: () => Promise<unknown>) => operation(),
      fail,
    })
    const { ctx } = makeCtx(
      makeTeammate({
        config: { execution: { mode: "inherit", executionTarget: { mode: "auto" } } },
      })
    )
    await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toThrow(
      "translated:remoteDispatchDisabled"
    )
    expect(fail).toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(remoteRunMock).not.toHaveBeenCalled()
  })

  it("parks an enabled offline pin in the durable queue without migrating", async () => {
    process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    const wait = jest.fn()
    const fail = jest.fn()
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-remote",
      prepareTurnContext: async () => "",
      run: (operation: () => Promise<unknown>) => operation(),
      wait,
      fail,
    })
    const { ctx, pool } = makeCtx(
      makeTeammate({
        config: {
          execution: {
            mode: "inherit",
            executionTarget: { mode: "pinned", hostRef: "device:offline" },
          },
        },
      })
    )
    ;(ctx.team as AgentTeam).projectId = "project1"
    await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toMatchObject({
      name: "RemoteWorkerWaitingError",
    })
    expect(wait).toHaveBeenCalledWith("pinned_host_offline", "device:offline")
    expect(fail).not.toHaveBeenCalled()
    expect(pool.recordFailure).not.toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(remoteRunMock).not.toHaveBeenCalled()
  })

  describe("a child a person sent to a device", () => {
    const boundChild = (patch: Record<string, unknown> = {}) => ({
      id: "child-remote",
      taskId: "task",
      teammateId: "tm1",
      status: "queued",
      updatedAt: 1,
      retryHostRef: "device:offline",
      ...patch,
    })
    const durable = (retryHostRef: string | undefined) => {
      const dispatch = {
        startLocalExecution: jest.fn(async () => {}),
        claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
        childRunId: "child-remote",
        retryHostRef,
        prepareTurnContext: async () => "",
        run: (operation: () => Promise<unknown>) => operation(),
        wait: jest.fn(),
        fail: jest.fn(),
      }
      beginDurableDispatchMock.mockResolvedValue(dispatch)
      return dispatch
    }
    const ranNowhereElse = (dispatch: ReturnType<typeof durable>) => {
      expect(dispatch.startLocalExecution).not.toHaveBeenCalled()
      expect(executeAgentMock).not.toHaveBeenCalled()
      expect(runAndCaptureMock).not.toHaveBeenCalled()
      expect(remoteRunMock).not.toHaveBeenCalled()
    }
    beforeEach(() => {
      process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    })
    afterEach(() => {
      listChildrenMock.mockReset().mockResolvedValue([])
    })

    it.each([
      ["this Host", undefined],
      ["any worker", { mode: "auto" }],
      ["another worker", { mode: "pinned", hostRef: "device:other" }],
    ])("waits for it when it is offline, though the teammate runs on %s", async (_name, target) => {
      listChildrenMock.mockResolvedValue([boundChild()])
      const dispatch = durable("device:offline")
      const { ctx } = makeCtx(
        makeTeammate({
          config: target
            ? { execution: { mode: "inherit", executionTarget: target } as never }
            : {},
        })
      )
      ;(ctx.team as AgentTeam).projectId = "project1"
      await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toMatchObject(
        { name: "RemoteWorkerWaitingError" }
      )
      expect(dispatch.wait).toHaveBeenCalledWith("pinned_host_offline", "device:offline")
      expect(dispatch.fail).not.toHaveBeenCalled()
      ranNowhereElse(dispatch)
    })

    it("refuses rather than run here when remote dispatch is turned off", async () => {
      process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "false"
      listChildrenMock.mockResolvedValue([boundChild()])
      const dispatch = durable("device:offline")
      const { ctx } = makeCtx(makeTeammate())
      await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toThrow(
        "translated:remoteDispatchDisabled"
      )
      ranNowhereElse(dispatch)
    })

    it("does not run on the host it was prepared for when another one was chosen meanwhile", async () => {
      listChildrenMock.mockResolvedValue([])
      const dispatch = durable("device:offline")
      const { ctx } = makeCtx(makeTeammate())
      await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toThrow(
        "chosen execution host changed"
      )
      expect(dispatch.fail).toHaveBeenCalled()
      ranNowhereElse(dispatch)
    })

    it("goes back to the teammate whose work it is, unless the task was given to someone", async () => {
      listChildrenMock.mockResolvedValue([
        boundChild({ id: "older", teammateId: "tm-older", updatedAt: 0 }),
        boundChild(),
        boundChild({ id: "other", taskId: "other-task", teammateId: "tm-other", updatedAt: 9 }),
      ])
      durable("device:offline")
      const { ctx, pool } = makeCtx(makeTeammate())
      ;(ctx.team as AgentTeam).projectId = "project1"
      await dispatchTeammate(ctx, { taskId: "task", prompt: "work" }).catch(() => undefined)
      expect(pool.claim).toHaveBeenLastCalledWith("task", { preferTeammateId: "tm1" })
      await dispatchTeammate(ctx, {
        taskId: "task",
        prompt: "work",
        preferTeammateId: "tm-assigned",
      }).catch(() => undefined)
      expect(pool.claim).toHaveBeenLastCalledWith("task", { preferTeammateId: "tm-assigned" })
      // A failed attempt may go to anyone, as before.
      listChildrenMock.mockResolvedValue([boundChild({ status: "failed" })])
      await dispatchTeammate(ctx, { taskId: "task", prompt: "work" }).catch(() => undefined)
      expect(pool.claim).toHaveBeenLastCalledWith("task", undefined)
    })
  })

  it("waits for a compatible worker when inherited permissions require the new contract", async () => {
    process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-remote",
      wait: jest.fn(async () => undefined),
      capture: jest.fn(),
      prepareTurnContext: async () => "",
      run: (operation: () => Promise<unknown>) => operation(),
      fail: jest.fn(),
    })
    const { ctx, pool } = makeCtx(
      makeTeammate({
        config: {
          execution: {
            mode: "pinned",
            deploymentRef: "anthropic",
            executionTarget: { mode: "auto" },
          },
        },
      }),
      { defaultPermissionMode: "default" }
    )
    ;(ctx.team as AgentTeam).projectId = "project1"
    try {
      await expect(dispatchTeammate(ctx, { taskId: "task", prompt: "work" })).rejects.toThrow(
        "No compatible execution worker"
      )
      expect(remoteRunMock).not.toHaveBeenCalled()
      expect(claimDispatchLeaseMock).not.toHaveBeenCalled()
      expect(pool.recordSuccess).not.toHaveBeenCalled()
    } finally {
      delete process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
    }
  })

  it("resets the durable event cursor before projecting a fresh recovery session", async () => {
    const h = setupRemote()
    sourceRunStatusMock.mockReturnValue("recovering")
    let persistedCursor: string | undefined = "old-event"
    updateChildRunMock.mockImplementation(async (_id, patch) => {
      const update = patch as { lastRemoteEventId?: string }
      if (Object.hasOwn(update, "lastRemoteEventId")) persistedCursor = update.lastRemoteEventId
      return true
    })
    advanceRemoteEventMock.mockImplementation(async (_id, previous, eventId) => {
      if (previous !== persistedCursor) return false
      persistedCursor = eventId as string
      return true
    })
    const running = h.run()
    await h.ready
    const input = remoteRunMock.mock.calls[0]![0] as RemoteWorkerRunInput
    await input.onEvent({
      eventId: "fresh-event",
      sequence: 1,
      event: { kind: "text-delta", delta: "new" },
    })
    h.finish()
    await running
    expect(persistedCursor).toBe("fresh-event")
    expect(projectRemoteEventMock).toHaveBeenCalledTimes(1)
  })

  it("keeps a late event from restoring a disconnected fleet row to working", async () => {
    const h = setupRemote()
    const running = h.run()
    const observed = expect(running).rejects.toThrow("socket_closed")
    await h.ready
    const input = remoteRunMock.mock.calls[0]![0] as RemoteWorkerRunInput
    let projectLate!: (accepted: boolean) => void
    advanceRemoteEventMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          projectLate = resolve
        })
    )
    const lateEvent = input.onEvent({
      eventId: "late-event",
      sequence: 1,
      event: { kind: "text-delta", delta: "late" },
    })
    const { WorkerDetachedError } = await import("../workers/worker-rpc-pool")
    h.reject(new WorkerDetachedError("connection-wp3", "socket_closed"))
    await observed
    projectLate(true)
    await lateEvent
    expect(projectFleetMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ status: "waiting-input" })
    )
  })

  it.each([true, false])(
    "projects a terminal control receipt honestly (confirmed=%s)",
    async (confirmed) => {
      const h = setupRemote()
      h.control.terminate.mockResolvedValue(
        confirmed ? { kind: "ack", epoch: 2, at: 3 } : undefined
      )
      const running = h.run()
      const observed = expect(running).rejects.toThrow("control requested")
      await h.ready
      const control = h.dispatch.attachControl.mock.calls[0]![0] as {
        terminate(): Promise<unknown>
      }
      await control.terminate()
      expect(h.dispatch.recordRemoteDisposal).toHaveBeenCalledTimes(confirmed ? 1 : 0)
      h.finish({ status: "aborted", result: {} })
      await observed
      expect(projectFleetMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: confirmed ? "ended" : "waiting-input" })
      )
    }
  )

  it("claims a child lease, dispatches with marked Host authority by stable repository ref, and captures events once", async () => {
    const { resolveRunAuthority } = await import("@/lib/execution/run-authority")
    const hostAuthority = { schemaVersion: 1 as const, caps: "explicit-v1" as const }
    jest.mocked(resolveRunAuthority).mockResolvedValue({ authority: hostAuthority })
    process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH = "true"
    const complete = jest.fn(async () => undefined)
    const attachControl = jest.fn(async () => undefined)
    const recordRemoteDisposal = jest.fn(async () => undefined)
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-remote",
      dispatchEpoch: 1,
      bindDispatchEpoch: jest.fn(),
      capture: jest.fn(),
      attachControl,
      recordRemoteDisposal,
      attachEnvironment: jest.fn(),
      prepareTurnContext: jest.fn(async () => ""),
      setWorkspace: jest.fn(async () => undefined),
      run: (operation: () => Promise<unknown>) => operation(),
      wait: jest.fn(async () => undefined),
      complete,
      fail: jest.fn(async () => undefined),
    })
    remoteWorkersMock.mockReturnValue([
      {
        connectionId: "connection-a",
        hostRef: "device:worker-a",
        online: true,
        activeTurns: 0,
        lastSeenAt: 1,
        manifest: {
          manifestVersion: 1,
          runtime: "cognia-agent",
          models: ["default"],
          hardCapabilities: [
            ...new Set(Object.values(RUNTIME_CAPABILITIES).flat()),
            "worker-policy-v1",
          ],
          maxActiveTurns: 1,
          credentialProfileRefs: [],
          workspaceBindingRefs: ["repository:project1:primary"],
          taskWorkspace: { enabled: true },
          sandbox: { capabilities: ["filesystem", "network_policy"] },
          platform: { os: "linux", arch: "x64" },
          executionProfile: {
            profileVersion: 1,
            backendId: "cognia-agent",
            runtimeAdapter: "claude-agent-sdk",
            modelBindings: { primary: "default" },
            deploymentRefs: ["anthropic"],
            capabilities: [...RUNTIME_CAPABILITIES["claude-agent-sdk"]],
          },
        },
      },
    ])
    claimDispatchLeaseMock.mockImplementation(async (input: unknown) => ({
      id: "child-remote",
      dispatchEpoch: 2,
      dispatchLeaseId: (input as { leaseId: string }).leaseId,
    }))
    getAgentTeamChildRunMock.mockResolvedValue({ dispatchLeaseId: "dispatch:existing" })
    remoteRunMock.mockImplementation(async (input: RemoteWorkerRunInput) => {
      await input.onSession("remote-session-a")
      await input.onControl({
        steer: jest.fn(),
        pause: jest.fn(),
        terminate: jest.fn(),
      })
      await input.onEvent({
        eventId: "remote-event-1",
        sequence: 1,
        event: { kind: "text-delta", delta: "done" },
      })
      return {
        status: "completed",
        disposalProof: { kind: "ack", epoch: 2, at: 3 },
        // The worker's real result: `AgentRunUsage` and the model it ran.
        result: {
          status: "completed",
          text: "remote answer",
          model: "remote-served-model",
          usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 1 },
        },
      }
    })
    const { ctx: baseCtx, pool } = makeCtx(
      makeTeammate({
        config: {
          tools: ["Read"],
          execution: {
            mode: "pinned",
            deploymentRef: "anthropic",
            executionTarget: { mode: "auto" },
          },
        },
      }),
      {
        repositories: [{ id: "primary", role: "primary", path: "/repo", writable: true }],
        defaultPermissionMode: "plan",
        workingDir: "/repo",
        allowedTools: ["Read", "Grep"],
        disallowedTools: ["Bash"],
        sandboxPolicy: { network: "off", writableRoots: ["/repo/src"] },
      }
    )
    const ctx = { ...baseCtx, parentPermissionCeiling: { mcpServers: [{ name: "github" }] } }
    ;(ctx.team as AgentTeam).projectId = "project1"

    try {
      const result = await dispatchTeammate(ctx, {
        taskId: "task-1",
        prompt: "ship for alice@example.com",
      })

      expect(result.text).toBe("remote answer")
      expect(recordRemoteDisposal).toHaveBeenCalledWith({ kind: "ack", epoch: 2, at: 3 })
      expect(remoteRunMock).toHaveBeenCalledWith(
        expect.objectContaining({
          hostRef: "device:worker-a",
          commandId: expect.stringMatching(/^dispatch:child-remote:/),
          prompt: expect.not.stringContaining("alice@example.com"),
          handoff: expect.objectContaining({
            execution: expect.objectContaining({
              hostRef: "device:worker-a",
              executionFingerprint: expect.any(String),
              // Team defaults remain in the worker-policy-v1 enforcement surface.
            }),
            task: expect.objectContaining({
              prompt: expect.not.stringContaining("alice@example.com"),
            }),
            resources: [{ kind: "repository", ref: "repository:project1:primary" }],
          }),
        })
      )
      expect(remoteRunMock.mock.calls[0]![0].handoff.execution.policy).toMatchObject({
        permissionMode: "plan",
        allowedTools: ["Read"],
        disallowedTools: ["Bash"],
        mcpServerNames: ["github"],
        sandboxRequired: true,
        sandboxPolicy: { network: "off", writableRoots: ["src"] },
      })
      expect(claimDispatchLeaseMock).toHaveBeenCalledWith(
        expect.objectContaining({
          hostRef: "device:worker-a",
          fenceCapable: false,
          fenceGraceMs: 30_000,
          executionFingerprint:
            remoteRunMock.mock.calls[0]![0].handoff.execution.executionFingerprint,
        })
      )
      expect(updateChildRunMock).toHaveBeenCalledWith(
        "child-remote",
        expect.objectContaining({ remoteSessionId: "remote-session-a" })
      )
      expect(advanceRemoteEventMock).toHaveBeenCalledTimes(1)
      expect(projectRemoteEventMock).toHaveBeenCalledTimes(1)
      expect(projectFleetMock).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: "remote-session-a",
          hostRef: "device:worker-a",
          status: "ended",
          agentTeamId: "team1",
          agentTeamChildRunId: "child-remote",
          executionRunId: expect.stringMatching(/^execution:team:/),
        })
      )
      expect(remoteRunMock.mock.calls[0]![0].commandId).not.toBe("dispatch:existing")
      expect(settleDispatchLeaseMock).toHaveBeenCalledWith(
        "child-remote",
        expect.any(String),
        expect.any(Number),
        2
      )
      expect(settleDispatchLeaseMock).toHaveBeenCalledTimes(1)
      expect(complete).toHaveBeenCalledWith(
        expect.objectContaining({
          text: "remote answer",
          usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
        })
      )
      // The row names the model the worker reported, not the spec's binding.
      expect(recordTeamUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          usage: expect.objectContaining({
            inputTokens: 2,
            outputTokens: 3,
            cacheReadTokens: 1,
            model: "remote-served-model",
          }),
        })
      )
      expect(complete.mock.invocationCallOrder[0]!).toBeLessThan(
        settleDispatchLeaseMock.mock.invocationCallOrder[0]!
      )
      expect(pool.recordSuccess).toHaveBeenCalledWith("tm1")
      const acknowledged = remoteRunMock.getMockImplementation()!
      for (const disposalProof of [undefined, { kind: "ack", epoch: 1, at: 3 }]) {
        recordRemoteDisposal.mockClear()
        remoteRunMock.mockImplementationOnce(async (input: RemoteWorkerRunInput) => ({
          ...(await acknowledged(input)),
          disposalProof,
        }))
        await expect(
          dispatchTeammate(ctx, { taskId: "task-1", prompt: "again" })
        ).resolves.toMatchObject({ text: "remote answer" })
        expect(recordRemoteDisposal).not.toHaveBeenCalled()
      }
      remoteWorkersMock.mockReturnValue(
        (remoteWorkersMock() as Array<{ manifest: { hardCapabilities: string[] } }>).map(
          (worker) => ({
            ...worker,
            manifest: {
              ...worker.manifest,
              hardCapabilities: worker.manifest.hardCapabilities.filter(
                (cap: string) => cap !== "worker-policy-v1"
              ),
            },
          })
        )
      )
      remoteRunMock.mockClear()
      await expect(
        dispatchTeammate(ctx, { taskId: "task-1", prompt: "policy must be supported" })
      ).rejects.toThrow()
      expect(remoteRunMock).not.toHaveBeenCalled()
    } finally {
      jest.mocked(resolveRunAuthority).mockResolvedValue({})
      delete process.env.NEXT_PUBLIC_AGENT_TEAM_REMOTE_DISPATCH
    }
  })
})

describe("dispatchTeammate — degraded text-channel diagnostic", () => {
  it("warns once when a tool-capable claude teammate falls back to text", async () => {
    isTauriMock.mockReturnValue(false) // sidecar unavailable
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx, notifier } = makeCtx(makeTeammate())

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(result.channel).toBe("text")
    expect(notifier.notify).toHaveBeenCalledTimes(1)
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        dedupeKey: "text-fallback:run1:tm1",
        teamId: "team1",
        taskId: "t1",
      })
    )
  })

  it("does not warn on the sidecar path (desktop)", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "tool result" })
    const { ctx, notifier } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })

    expect(notifier.notify).not.toHaveBeenCalled()
  })

  it("does not warn when text is intentional (preferToolEnabled false)", async () => {
    isTauriMock.mockReturnValue(false)
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx, notifier } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "reason", preferToolEnabled: false })

    expect(notifier.notify).not.toHaveBeenCalled()
  })

  it("does not warn for an external-backed teammate", async () => {
    resolveExternalMock.mockResolvedValue("ext-agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "external result" })
    const { ctx, notifier } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(notifier.notify).not.toHaveBeenCalled()
  })
})

describe("dispatchTeammate — tool-enabled sidecar path", () => {
  it.each([false, true])(
    "closes the child runtime and waits for disposal (failed=%s)",
    async (failed) => {
      isTauriMock.mockReturnValue(true)
      mockCurrentDispatch()
      const current = await beginDurableDispatchMock()
      beginDurableDispatchMock.mockResolvedValue({
        ...current,
        attachControl: jest.fn(async () => undefined),
        trackLocalStop: jest.fn(),
      })
      let disposed!: () => void
      const proof = new Promise<void>((resolve) => {
        disposed = resolve
      })
      runAndCaptureMock.mockImplementationOnce(async (_session, _prompt, _options, capture) => {
        capture.onExecutorStarted(proof)
        if (failed) throw new Error("capture failed with background jobs")
        return { text: "done" }
      })
      let requested!: () => void
      const closing = new Promise<void>((resolve) => {
        requested = resolve
      })
      const close = closeSession as jest.Mock
      close.mockImplementationOnce(async () => {
        requested()
      })
      const { ctx } = makeCtx(makeTeammate())
      let settled = false
      const operation = dispatchTeammate(ctx, { taskId: "t1", prompt: "work" })
      void operation.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      await closing
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(close).toHaveBeenCalledWith("sess1")
      disposed()
      if (failed) await expect(operation).rejects.toThrow("capture failed")
      else await expect(operation).resolves.toMatchObject({ text: "done" })
    }
  )
  it("uses the manager's independent stop observation after an external timeout", async () => {
    const trackLocalStop = jest.fn()
    mockCurrentDispatch()
    const dispatch = await beginDurableDispatchMock()
    beginDurableDispatchMock.mockResolvedValue({ ...dispatch, trackLocalStop })
    resolveExternalMock.mockResolvedValue("agent-1")
    let stopped!: () => void
    externalExecuteMock.mockImplementation(async (_agent, _prompt, _options, observeStop) => {
      stopped = observeStop
      throw new Error("External agent execution timed out")
    })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "work" })).rejects.toThrow(
      "timed out"
    )
    expect(trackLocalStop).not.toHaveBeenCalled()
    stopped()
    expect(trackLocalStop).toHaveBeenCalledTimes(1)
    await expect(trackLocalStop.mock.calls[0][0]).resolves.toBeUndefined()
  })

  it.each([true, false])(
    "wires sidecar evidence and gates routing fallback (stopped=%s)",
    async (hasStopped) => {
      isTauriMock.mockReturnValue(true)
      const trackLocalStop = jest.fn()
      beginDurableDispatchMock.mockResolvedValue({
        childRunId: "local-child",
        startLocalExecution: jest.fn(async () => {}),
        capture: jest.fn(),
        trackLocalStop,
        attachControl: jest.fn(async () => undefined),
        prepareTurnContext: jest.fn(async () => ""),
        run: (operation: () => Promise<unknown>) => operation(),
        complete: jest.fn(async () => undefined),
        fail: jest.fn(async () => undefined),
      })
      resolveSendOptionsMock.mockResolvedValue({
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        routingPlan: routingPlan(),
      })
      const stopped = hasStopped ? Promise.resolve() : new Promise<void>(() => {})
      runAndCaptureMock.mockImplementationOnce(async (_session, _prompt, _options, capture) => {
        capture.onExecutorStarted(stopped)
        if (!hasStopped) throw new Error("capture watchdog")
        return { text: "done" }
      })
      const { ctx } = makeCtx(makeTeammate())
      const dispatch = dispatchTeammate(ctx, { taskId: "t1", prompt: "work" })
      if (hasStopped) await dispatch
      else await expect(dispatch).rejects.toThrow("capture watchdog")
      expect(trackLocalStop).toHaveBeenCalledWith(stopped)
      expect(runAndCaptureMock).toHaveBeenCalledTimes(1)
    }
  )
  it.each(["text", "sidecar"] as const)(
    "reports that a text-only turn answered over %s stopped",
    async (channel) => {
      const trackLocalStop = jest.fn()
      mockCurrentDispatch()
      const dispatch = await beginDurableDispatchMock()
      beginDurableDispatchMock.mockResolvedValue({ ...dispatch, trackLocalStop })
      const disposed = Promise.resolve()
      executeAgentMock.mockImplementation(async (_prompt, config) => {
        if (channel === "sidecar") config.onExecutorStarted(disposed)
        return { text: "the plan", channel }
      })
      const { ctx } = makeCtx(makeTeammate())
      await expect(
        dispatchTeammate(ctx, { taskId: "t1", prompt: "plan it" })
      ).resolves.toMatchObject({ text: "the plan" })
      expect(executeAgentMock).toHaveBeenCalledTimes(1)
      expect(trackLocalStop).toHaveBeenCalledTimes(1)
      if (channel === "sidecar") expect(trackLocalStop).toHaveBeenCalledWith(disposed)
    }
  )

  it("forwards public workflow knowledge authority and clears the reader when the teammate finishes", async () => {
    const { registerKnowledgeAccessForSession, getKnowledgeAccessForSession } =
      await import("@/lib/knowledge-base/runtime/session-reader")
    const knowledgeAccess = {
      entrypoint: "http" as const,
      allowedKnowledgeBaseIds: ["kb"],
      revisionBindings: { kb: ["gen"] },
    }
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "knowledge-team-session" })
    getSessionMock.mockResolvedValue({ id: "knowledge-team-session", kind: "team" })
    resolveSendOptionsMock.mockImplementationOnce(async () => {
      registerKnowledgeAccessForSession("knowledge-team-session", {
        knowledgeBaseIds: ["kb"],
        knowledgeAccess,
      })
      return {}
    })
    runAndCaptureMock.mockResolvedValue({ text: "result" })
    const { ctx } = makeCtx(makeTeammate())
    await dispatchTeammate({ ...ctx, knowledgeAccess }, { taskId: "t1", prompt: "read" })
    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ knowledgeAccess })
    )
    expect(getKnowledgeAccessForSession("knowledge-team-session")).toBeUndefined()
  })
  it("sets sendOptions.maxTurns from the resolved maxSteps", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "tool result" })
    const { ctx } = makeCtx(makeTeammate(), { defaultMaxSteps: 9 })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })

    expect(runAndCaptureMock).toHaveBeenCalledWith(
      "sess1",
      "edit",
      expect.objectContaining({
        maxTurns: 9,
      }),
      expect.objectContaining({ execution: expect.objectContaining({ kind: "team" }) })
    )
    expect(runAndCaptureMock.mock.calls[0][2]?.runAuthority?.maxTurns).toBeUndefined()
  })

  it("creates a team session and drives runAndCapture on desktop", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "tool result", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate(), { workingDir: "/repo" })

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(result.channel).toBe("sidecar")
    expect(result.text).toBe("tool result")
    // Task Workspace is GA: the teammate session is bound to the ISOLATED
    // execution root, not to the raw repository the team was pointed at.
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "team",
        workingDir: "/registry/task-run-default",
        programmaticCreator: "team-teammate",
      })
    )
    expect(resolveSendOptionsMock).toHaveBeenCalledTimes(1)
    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        personalCredentialContext: {
          sessionId: expect.any(String),
          executionRunId: expect.any(String),
        },
      })
    )
    // The turn names the member's own run. Left out, the session id stands in
    // for it, no such run exists, and the egress fence refuses the file tools.
    const resolved = resolveSendOptionsMock.mock.calls[0][0] as {
      executionIdentity: unknown
      personalCredentialContext: { executionRunId: string }
    }
    expect(resolved.executionIdentity).toEqual({
      sessionId: "sess1",
      runId: resolved.personalCredentialContext.executionRunId,
    })

    // The dispatch names the turn so a lifecycle hook can scope to teammates:
    // without it the run is indistinguishable from the user's own chat turn.
    expect(runAndCaptureMock).toHaveBeenCalledWith(
      "sess1",
      "edit code",
      {
        agentKind: "teammate",
        agentRef: "tm1",
        personalVisibilityDigest: "test-visibility",
        personalVisibilityHasWithheld: false,
        // Its calls are measured under the member's span, and its row is ours.
        traceparent: expect.stringMatching(/^00-/),
        turnId: expect.any(String),
      },
      expect.any(Object)
    )
    expect(deleteSessionMock).toHaveBeenCalledWith("sess1")
    expect(executeAgentMock).not.toHaveBeenCalled()
  })

  it("puts the member's session in the Squad's workspace", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "done", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate())
    ;(ctx.team as AgentTeam).projectId = "project1"

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "look" })

    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "team", projectId: "project1" })
    )
  })

  it("joins ephemeral teammate deletion before returning its result", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "tool result", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate(), { workingDir: "/repo" })
    let started!: () => void
    let finish!: () => void
    const deleting = new Promise<void>((resolve) => {
      started = resolve
    })
    const deletion = new Promise<void>((resolve) => {
      finish = resolve
    })
    deleteSessionMock.mockImplementationOnce(async () => {
      started()
      await deletion
    })
    let settled = false
    const turn = dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" }).finally(() => {
      settled = true
    })
    try {
      await deleting
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(settled).toBe(false)
    } finally {
      finish()
      await turn
    }
  })

  it("extends team subagent defaults with the teammate overlay", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({
        config: { capabilities: { subagentIds: { add: ["acme:reviewer"] } } },
      }),
      { capabilities: { subagentIds: ["workflow-designer"] } }
    )

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })

    expect(resolveSendOptionsMock.mock.calls[0][0]).toMatchObject({
      subagentIds: ["workflow-designer", "acme:reviewer"],
    })
  })

  it("runs a teammate on the saved agent its capabilities name", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok" })
    resolveCharacterByIdMock.mockResolvedValueOnce({
      id: "agent-strict",
      name: "Strict reviewer",
      avatarColor: "red",
      systemPrompt: "Review like a hawk.",
      knowledgeBaseIds: ["kb-1"],
      createdAt: 1,
      updatedAt: 1,
    })
    const { ctx } = makeCtx(
      makeTeammate({ config: { capabilities: { characterPackIds: { add: ["agent-strict"] } } } })
    )

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })

    expect(resolveCharacterByIdMock).toHaveBeenCalledWith("agent-strict")
    expect(resolveSendOptionsMock.mock.calls[0][0]).toMatchObject({
      character: {
        id: "__teammate__:tm1",
        systemPrompt: "Review like a hawk.",
        knowledgeBaseIds: ["kb-1"],
      },
    })
  })

  it("fails the dispatch when the backing agent no longer resolves", async () => {
    isTauriMock.mockReturnValue(true)
    resolveCharacterByIdMock.mockResolvedValueOnce(undefined)
    const { ctx, pool } = makeCtx(
      makeTeammate({ config: { capabilities: { characterPackIds: { add: ["gone"] } } } })
    )

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })).rejects.toThrow(
      'Teammate "Worker" is backed by agent "gone", which was not found'
    )
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(pool.recordFailure).toHaveBeenCalled()
  })

  it("leaves the team subagent surface alone when none are configured", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })

    const { capabilityGrants } = resolveSendOptionsMock.mock.calls[0][0] as {
      capabilityGrants: Record<string, unknown>[]
    }
    expect(capabilityGrants.filter((grant) => "subagents" in grant)).toEqual([])
  })

  it.each([
    ["a read-only task of an autonomous Squad", "read" as const, true, true],
    ["a read-only task the plan alone vouches for", "read" as const, false, false],
    ["a writing task of an autonomous Squad", "write" as const, true, false],
  ])("offers file writers by what the task may do: %s", async (_, access, autonomous, denied) => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())
    if (autonomous) Object.assign(ctx, { desk: {} })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "look", access })

    const { capabilityGrants } = resolveSendOptionsMock.mock.calls[0][0] as {
      capabilityGrants: { tools?: { deny: string[] } }[]
    }
    const deny = capabilityGrants.flatMap((grant) => grant.tools?.deny ?? [])
    expect(deny).toContain("TaskList")
    expect(deny.includes("write")).toBe(denied)
    expect(deny).not.toContain("bash")
  })

  it("attributes teammate planning to agent and retries a pre-commit failure", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    resolveSendOptionsMock.mockResolvedValue({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      routingPlan: routingPlan(),
    })
    runAndCaptureMock
      .mockRejectedValueOnce(new Error("primary unavailable"))
      .mockResolvedValueOnce({ text: "fallback result" })
    const { ctx } = makeCtx(makeTeammate())

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        routingSurface: "agent",
        routingContextHint: { promptText: "edit code" },
      })
    )
    expect(resolveProviderAttemptOptionsMock).toHaveBeenCalledWith(
      "openai",
      {},
      null,
      false,
      "gpt-5.6"
    )
    expect(runAndCaptureMock).toHaveBeenCalledTimes(2)
    expect(runAndCaptureMock.mock.calls[1]?.[2]).toEqual(
      expect.objectContaining({
        provider: "openai",
        model: "gpt-5.6",
        providerCredentials: expect.objectContaining({ apiKey: "fallback-key" }),
      })
    )
    expect(result.text).toBe("fallback result")
  })

  it.each([
    ["the user turned fallback off", { routingFallbackEnabled: false }, "HTTP 503"],
    ["the key was refused", {}, "401 invalid api key"],
  ])("does not leave the member's model when %s", async (_name, settings, message) => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    getSettingsMock.mockResolvedValue(settings)
    resolveSendOptionsMock.mockResolvedValue({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      routingPlan: routingPlan(),
    })
    runAndCaptureMock.mockRejectedValue(new Error(message))
    const { ctx } = makeCtx(makeTeammate())
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })).rejects.toThrow(message)
    expect(runAndCaptureMock).toHaveBeenCalledTimes(1)
  })

  it("declares a code dispatch's task kind to the routing classifier", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "done" })
    const { ctx } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code", taskKind: "code" })

    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        routingContextHint: { promptText: "edit code", category: "coding" },
      })
    )
  })

  it("leaves the category unset for a general dispatch so the text classifier decides", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "done" })
    const { ctx } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code", taskKind: "general" })

    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        routingContextHint: { promptText: "edit code" },
      })
    )
  })

  it("never retries a teammate turn after a tool dispatch commits it", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    resolveSendOptionsMock.mockResolvedValue({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      routingPlan: routingPlan(),
    })
    runAndCaptureMock.mockImplementation(
      async (
        _sessionId: string,
        _prompt: string,
        _options: unknown,
        capture: { onEvent?: (event: { type: string; toolName?: string; input?: unknown }) => void }
      ) => {
        capture.onEvent?.({ type: "tool-call", toolName: "Write", input: {} })
        throw new Error("failed after tool dispatch")
      }
    )
    const { ctx } = makeCtx(makeTeammate())

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })).rejects.toThrow(
      "failed after tool dispatch"
    )
    expect(runAndCaptureMock).toHaveBeenCalledTimes(1)
    expect(resolveProviderAttemptOptionsMock).not.toHaveBeenCalled()
  })

  it("recomputes teammate fallback budgets for the actual model and preserves a smaller output request", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    const plan = routingPlan()
    const fallback = {
      ...plan.orderedCandidates[1],
      providerId: "custom-team-sub",
      modelId: "account-model",
      deploymentId: "custom-team-sub::account-model",
    }
    const settings = {
      customProviders: [
        {
          id: fallback.providerId,
          customName: "Team subscription",
          enabled: true,
          subscription: {},
          customModels: [fallback.modelId],
          customModelMetadata: {
            [fallback.modelId]: {
              id: fallback.modelId,
              contextLength: 8000,
              maxInputTokens: 5000,
              maxOutputTokens: 1000,
            },
          },
        },
      ],
    }
    getSettingsMock.mockResolvedValue(settings)
    resolveSendOptionsMock.mockResolvedValue({
      provider: "anthropic",
      model: "claude-sonnet-4-6",
      routingPlan: { ...plan, orderedCandidates: [plan.orderedCandidates[0], fallback] },
      modelParams: { maxOutputTokens: 600 },
      compaction: { enabled: true, contextWindow: 900000, maxSummaryTokens: 2000 },
    })
    resolveProviderAttemptOptionsMock.mockResolvedValue({
      providerCredentials: { apiKey: "fallback-key", protocol: "openai" },
      modelParams: { maxOutputTokens: 3000, temperature: 0.2 },
    })
    runAndCaptureMock
      .mockRejectedValueOnce(new Error("primary unavailable"))
      .mockResolvedValueOnce({ text: "bounded fallback" })
    const { ctx } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })
    expect(resolveProviderAttemptOptionsMock).toHaveBeenCalledWith(
      fallback.providerId,
      settings,
      null,
      false,
      fallback.modelId
    )
    expect(runAndCaptureMock.mock.calls[1]?.[2]).toMatchObject({
      provider: fallback.providerId,
      model: fallback.modelId,
      modelParams: { maxOutputTokens: 600, temperature: 0.2 },
      compaction: { contextWindow: 5000, maxSummaryTokens: 1000 },
    })
  })

  it("fails rather than running a codex teammate on the built-in engine", async () => {
    // This used to fall back to the text rail with a warning toast. A warning
    // is not consent: the run would have used a different model and a
    // different tool surface than the teammate is configured for, and every
    // downstream record — spec, cost, trace — would have described it as
    // intended.
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue(null) // e.g. unknown preset / web
    executeAgentMock.mockResolvedValue({ text: "acp result" })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      ExternalRuntimeUnavailableError
    )
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
  })

  it("fails loudly and names the config when a pinned external config cannot run", async () => {
    isTauriMock.mockReturnValue(true)
    const { ExternalAgentBindingError } = jest.requireActual(
      "@/lib/ai/agent/external/config/agent-binding"
    )
    resolveExternalMock.mockRejectedValue(
      new ExternalAgentBindingError("disabled", "codex-strict", "codex")
    )
    const { ctx, notifier } = makeCtx(
      makeTeammate({ config: { runtime: "codex", externalAgentConfigId: "codex-strict" } })
    )

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      /codex-strict.*disabled/
    )
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "critical",
        title: "Pinned external agent config unavailable",
        body: expect.stringContaining('"codex-strict"'),
      })
    )
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
  })

  it("lets a pinned config keep its own gateway binding while a preset-only teammate runs native", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("codex-strict")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const pinned = makeCtx(
      makeTeammate({ config: { runtime: "codex", externalAgentConfigId: "codex-strict" } })
    )
    await dispatchTeammate(pinned.ctx, { taskId: "t1", prompt: "x" })
    expect(externalExecuteMock.mock.calls[0][0]).toBe("codex-strict")
    expect(externalExecuteMock.mock.calls[0][2]).not.toHaveProperty("cogniaModel")

    externalExecuteMock.mockClear()
    const presetOnly = makeCtx(makeTeammate({ config: { runtime: "codex" } }))
    await dispatchTeammate(presetOnly.ctx, { taskId: "t2", prompt: "x" })
    expect(externalExecuteMock.mock.calls[0][2]).toMatchObject({ cogniaModel: null })
  })

  it("dispatches to the external CLI agent when a preset resolves", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({
      success: true,
      finalResponse: "external output",
      tokenUsage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
    })
    const { ctx, pool } = makeCtx(makeTeammate({ config: { runtime: "claude-code" } }), {
      workingDir: "/repo",
    })

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(result.channel).toBe("external")
    expect(result.text).toBe("external output")
    expect(result.usage).toEqual({ promptTokens: 3, completionTokens: 4, totalTokens: 7 })
    expect(externalExecuteMock).toHaveBeenCalledWith(
      "agent-1",
      "edit code",
      expect.objectContaining({ workingDirectory: "/registry/task-run-default" })
    )
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(pool.recordSuccess).toHaveBeenCalledWith("tm1")
  })

  it("does not mark a task completed when the lead still has to review it", async () => {
    // Regression: the dispatcher wrote `completed` before the review node ran,
    // so the board claimed work was done while it was still under review — and
    // flipped completed → failed when the lead rejected it. With review on the
    // task stays `in_progress` (true, and a runtime-owned column no one can
    // hand-move) until the review node writes the terminal status.
    isTauriMock.mockReturnValue(false)
    executeAgentMock.mockResolvedValue({ text: "the work" })
    const { ctx, storeWriter } = makeCtx(makeTeammate(), { taskReview: { enabled: true } })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it", recordToStore: true })

    expect(storeWriter.setTaskStatus).not.toHaveBeenCalled()
    // The result message still lands — only the acceptance decision moves.
    expect(storeWriter.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "result_share", taskId: "t1" })
    )
  })

  it("still completes the task itself when review is off", async () => {
    mockCurrentDispatch()
    isTauriMock.mockReturnValue(false)
    executeAgentMock.mockResolvedValue({ text: "the work" })
    const { ctx, storeWriter } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it", recordToStore: true })

    expect(storeWriter.setTaskStatus).toHaveBeenCalledWith("t1", "completed", "the work")
  })

  it("passes the teammate's configured model to the external agent", async () => {
    // Regression: runExternalBacked never received modelHint and never sent a
    // model, so an external teammate silently ran on whatever its own CLI
    // config selected — while the sidecar and text channels both honoured it.
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({ config: { runtime: "codex-app-server", model: "gpt-5.6-sol" } })
    )

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(externalExecuteMock).toHaveBeenCalledWith(
      "agent-1",
      "edit code",
      expect.objectContaining({ model: "gpt-5.6-sol" })
    )
  })

  it("runs a claude teammate on the external preset its capability bundle names", async () => {
    // Regression: the resolver was fed the declared `claude` runtime, froze the
    // built-in rail, and `channelFromSpec` overwrote the external channel —
    // so the resolved external agent never ran.
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "external answer" })
    const { ctx } = makeCtx(
      makeTeammate({
        config: { capabilities: { externalAgentPresetIds: { add: ["codex-app-server"] } } },
      })
    )

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(result.channel).toBe("external")
    expect(result.text).toBe("external answer")
    expect(resolveSpecMock.mock.calls[0][0].legacy.runtime).toBe("codex-app-server")
    expect(externalExecuteMock).toHaveBeenCalledWith("agent-1", "edit code", expect.anything())
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(beginDurableDispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({ runtime: "codex-app-server" })
    )
  })

  it("refuses an external teammate whose binding pins a built-in runtime", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    const { ctx, pool } = makeCtx(
      makeTeammate({
        config: {
          runtime: "codex-app-server",
          execution: { mode: "pinned", runtimePolicy: "claude-agent-sdk" },
        },
      })
    )

    await expect(
      dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })
    ).rejects.toMatchObject({ name: "TeammateRuntimeConflictError" })
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(pool.recordFailure).toHaveBeenCalled()
  })

  it("forwards an explicit provider/model/account binding independently of the native model hint", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({
      success: true,
      finalResponse: "ok",
      tokenUsage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 },
    })
    const cogniaModel = {
      providerId: "plugin:kimi:subscription",
      modelId: "kimi-for-coding",
      accountId: "team-account",
    }
    const { ctx } = makeCtx(
      makeTeammate({ config: { runtime: "codex-app-server", model: "native-model", cogniaModel } })
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })
    expect(externalExecuteMock.mock.calls[0][2]).toMatchObject({
      cogniaModel,
      model: "native-model",
    })
    expect(resolveSpecMock.mock.calls[0][0].legacy.modelId).toBe("kimi-for-coding")
    // A Cognia-model turn is the gateway's to book: the team writes no row of
    // its own and prices nothing, or the tokens would count twice.
    expect(priceTokensMock).not.toHaveBeenCalled()
    expect(recordTeamUsageMock).not.toHaveBeenCalled()
  })

  it("follows the requests an agent makes through the gateway instead of its own count", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    const request = (id: string) => ({
      id,
      providerId: "p",
      modelId: "kimi-for-coding",
      endedAt: 20,
      latencyMs: 5,
      outcome: "ok" as const,
      inputTokens: 100,
      outputTokens: 10,
    })
    const { ctx } = makeCtx(
      makeTeammate({
        config: {
          runtime: "codex-app-server",
          cogniaModel: { providerId: "p", modelId: "kimi-for-coding" },
        },
      })
    )
    const add = (ctx.budget as unknown as { add: jest.Mock }).add
    externalExecuteMock.mockImplementation(async (...args: unknown[]) => {
      const options = args[2] as { onEvent?: (event: unknown) => void }
      options.onEvent?.({
        type: "session_start",
        sessionId: "cognia-gateway:task-a:native-a",
        timestamp: new Date(0),
      })
      announceGatewayTaskCall("task-a", request("r1"))
      expect(add).toHaveBeenCalledTimes(1)
      announceGatewayTaskCall("task-a", request("r2"))
      return {
        success: true,
        sessionId: "cognia-gateway:task-a:native-a",
        finalResponse: "ok",
        tokenUsage: { promptTokens: 9_000, completionTokens: 1, totalTokens: 9_001 },
      }
    })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })
    expect(add.mock.calls.map(([tokens]) => tokens.totalTokens)).toEqual([110, 110])
    expect(putRunModelCallMock.mock.calls.map(([row]) => row)).toEqual([
      expect.objectContaining({ id: "gateway:r1", at: 20, durationMs: 5, taskId: "t1" }),
      expect.objectContaining({ id: "gateway:r2" }),
    ])
    // The gateway books the money.
    expect(recordTeamUsageMock).not.toHaveBeenCalled()
  })

  it("books an own-account external turn as spend paid elsewhere, with the agent's own figure", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({
      success: true,
      finalResponse: "ok",
      tokenUsage: {
        promptTokens: 40,
        promptTokensIncludeCache: true,
        completionTokens: 2,
        totalTokens: 42,
        cacheReadTokens: 30,
        providerCost: { amount: 0.02, currency: "USD" },
      },
    })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex-app-server" } }))
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      cacheReadTokens: 30,
      reportedCostUsd: 0.02,
    })
    expect(priceTokensMock).not.toHaveBeenCalled()
    expect(recordTeamUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: expect.objectContaining({
          inputTokens: 10,
          cacheReadTokens: 30,
          costUsd: 0.02,
          costSource: "sdk",
          imported: true,
        }),
      })
    )
  })

  it("rejects a gateway binding on a builtin teammate without dispatching another model", async () => {
    const cogniaModel = { providerId: "kimi", modelId: "kimi-for-coding" }
    const { ctx, pool, storeWriter } = makeCtx(
      makeTeammate({ config: { runtime: "claude", cogniaModel } })
    )
    await expect(
      dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code", recordToStore: true })
    ).rejects.toThrow("requires an external teammate runtime")
    expect(pool.recordFailure).toHaveBeenCalled()
    // Rejection precedes epoch admission, so it cannot overwrite a task owner.
    expect(storeWriter.setTaskStatus).not.toHaveBeenCalled()
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
  })

  it("persists the mapped gateway session and targets its live control and resume exactly", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    const publicSession = "cognia-gateway:task-a:native-a"
    const release = jest.fn()
    let controlAttached!: () => void
    const attached = new Promise<void>((resolve) => {
      controlAttached = resolve
    })
    const attachControl = jest.fn(async (..._args: unknown[]) => {
      controlAttached()
      return release
    })
    const releaseSession = jest.fn(async (_sessionId: string) => undefined)
    const checkpointPause = jest.fn(async () => false)
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-gateway",
      capture: jest.fn(),
      attachControl,
      releaseSession,
      checkpointPause,
      prepareTurnContext: jest.fn(async () => ""),
      run: (operation: () => Promise<unknown>) => operation(),
      complete: jest.fn(async () => undefined),
      fail: jest.fn(async () => undefined),
    })
    getAgentTeamChildRunMock.mockResolvedValue({
      sessionId: publicSession,
      personalVisibilityDigest: "test-visibility",
    })
    // Cancelling a gateway session releases its task: the session is retired.
    externalCancelRetiresSessionMock.mockReturnValue(true)
    let pauseOutcome: unknown
    externalExecuteMock.mockImplementation(async (_agent, _prompt, options) => {
      expect(options.sessionId).toBe(publicSession)
      expect(options).not.toHaveProperty("cogniaModel")
      options.onEvent({ type: "text_delta", sessionId: publicSession, text: "partial" })
      await attached
      const [control, sessionId] = attachControl.mock.calls[0] as unknown as [
        {
          steer: (message: string) => Promise<void>
          pause: () => Promise<boolean | void>
          terminate: () => Promise<void>
        },
        string,
      ]
      expect(sessionId).toBe(publicSession)
      await control.steer("continue carefully")
      pauseOutcome = await control.pause()
      await control.terminate()
      return { success: true, finalResponse: "ok", sessionId: publicSession }
    })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex-app-server" } }))
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "continue" })
    expect(attachControl).toHaveBeenCalledTimes(1)
    expect(externalSteerMock).toHaveBeenCalledWith("agent-1", publicSession, "continue carefully")
    expect(externalCancelMock).toHaveBeenCalledWith("agent-1", publicSession)
    // The retired session is forgotten and the pause answers to the checkpoint,
    // never reported as a clean pause of a session that no longer exists.
    expect(externalCancelRetiresSessionMock).toHaveBeenCalledWith("agent-1", publicSession)
    expect(releaseSession).toHaveBeenCalledWith(publicSession)
    expect(checkpointPause).toHaveBeenCalledTimes(1)
    expect(pauseOutcome).toBe(false)
    expect(release).toHaveBeenCalledTimes(1)
  })

  it.each([
    { retainedDigest: undefined, withheld: false, rebuild: false },
    { retainedDigest: "old-readers", withheld: false, rebuild: false },
    { retainedDigest: undefined, withheld: true, rebuild: true },
    { retainedDigest: "old-readers", withheld: true, rebuild: true },
  ])(
    "rebuilds a durable external child only for currently withheld history (%j)",
    async ({ retainedDigest, withheld, rebuild }) => {
      jest
        .mocked(preparePersonalDerivedHistory)
        .mockImplementation(async (_sessionId, messages) => ({
          messages: [...messages],
          visibilityDigest: "test-visibility",
          withheldMessageIds: withheld ? ["private"] : [],
          readers: [],
        }))
      isTauriMock.mockReturnValue(true)
      resolveExternalMock.mockResolvedValue("agent-1")
      getAgentTeamChildRunMock.mockResolvedValue({
        sessionId: "cognia-gateway:old:native",
        personalVisibilityDigest: retainedDigest,
      })
      const attachControl = jest.fn(async () => () => undefined)
      beginDurableDispatchMock.mockResolvedValue({
        childRunId: "private-child",
        startLocalExecution: async () => {},
        prepareTurnContext: async () => "",
        capture: jest.fn(),
        attachControl,
        run: (operation: () => Promise<unknown>) => operation(),
        complete: async () => {},
        fail: async () => {},
      })
      externalExecuteMock.mockResolvedValue({
        success: true,
        finalResponse: "safe",
        sessionId: "cognia-gateway:new:native",
      })
      const { ctx } = makeCtx(makeTeammate({ config: { runtime: "claude-code" } }))
      await dispatchTeammate(ctx, { taskId: "t1", prompt: "continue" })
      expect(externalExecuteMock.mock.calls[0][2].sessionId).toBe(
        rebuild ? undefined : "cognia-gateway:old:native"
      )
      expect(attachControl).toHaveBeenCalledWith(
        expect.anything(),
        "cognia-gateway:new:native",
        expect.any(String),
        "test-visibility"
      )
    }
  )

  it("records a reused child's visible digest before an idless adapter reply and rebuilds on later withholding", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    let currentDigest = "owner-visible"
    let withheld = false
    let retained = {
      sessionId: "cognia-gateway:retained:native",
      personalVisibilityDigest: "two-readers",
    }
    jest.mocked(preparePersonalDerivedHistory).mockImplementation(async (_sessionId, messages) => ({
      messages: [...messages],
      visibilityDigest: currentDigest,
      withheldMessageIds: withheld ? ["private"] : [],
      readers: [],
    }))
    getAgentTeamChildRunMock.mockImplementation(async () => retained)
    const attachControl = jest.fn(
      async (_control: unknown, sessionId: string, _ownership: string, digest: string) => {
        retained = { sessionId, personalVisibilityDigest: digest }
        return () => undefined
      }
    )
    beginDurableDispatchMock.mockImplementation(async () => ({
      childRunId: "retained-child",
      startLocalExecution: async () => {},
      prepareTurnContext: async () => "",
      capture: jest.fn(),
      attachControl,
      run: (operation: () => Promise<unknown>) => operation(),
      complete: async () => {},
      fail: async () => {},
    }))
    externalExecuteMock
      .mockImplementationOnce(async (_agent, _prompt, options) => {
        expect(options.sessionId).toBe("cognia-gateway:retained:native")
        expect(retained.personalVisibilityDigest).toBe("owner-visible")
        return { success: true, finalResponse: "owner answer" }
      })
      .mockImplementationOnce(async (_agent, _prompt, options) => {
        expect(options.sessionId).toBeUndefined()
        return { success: true, finalResponse: "filtered answer" }
      })
    await dispatchTeammate(makeCtx(makeTeammate({ config: { runtime: "claude-code" } })).ctx, {
      taskId: "t1",
      prompt: "continue",
    })
    expect(attachControl).toHaveBeenCalledWith(
      expect.anything(),
      "cognia-gateway:retained:native",
      expect.any(String),
      "owner-visible"
    )
    currentDigest = "two-readers"
    withheld = true
    await dispatchTeammate(makeCtx(makeTeammate({ config: { runtime: "claude-code" } })).ctx, {
      taskId: "t1",
      prompt: "continue",
    })
    expect(externalExecuteMock).toHaveBeenCalledTimes(2)
  })

  it("keeps the session of an external teammate whose cancel only ends the turn", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalCancelRetiresSessionMock.mockReturnValue(false)
    const releaseSession = jest.fn(async (_sessionId: string) => undefined)
    const checkpointPause = jest.fn(async () => true)
    let controlAttached!: () => void
    const attached = new Promise<void>((resolve) => {
      controlAttached = resolve
    })
    const attachControl = jest.fn(async (..._args: unknown[]) => {
      controlAttached()
      return () => undefined
    })
    beginDurableDispatchMock.mockResolvedValue({
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      childRunId: "child-turn-cancel",
      capture: jest.fn(),
      attachControl,
      releaseSession,
      checkpointPause,
      prepareTurnContext: jest.fn(async () => ""),
      run: (operation: () => Promise<unknown>) => operation(),
      complete: jest.fn(async () => undefined),
      fail: jest.fn(async () => undefined),
    })
    getAgentTeamChildRunMock.mockResolvedValue(undefined)
    let pauseOutcome: unknown = "unset"
    externalExecuteMock.mockImplementation(async (_agent, _prompt, options) => {
      options.onEvent({ type: "text_delta", sessionId: "native-1", text: "partial" })
      await attached
      const [control] = attachControl.mock.calls[0] as unknown as [
        { pause: () => Promise<boolean | void> },
      ]
      pauseOutcome = await control.pause()
      return { success: true, finalResponse: "ok", sessionId: "native-1" }
    })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex-app-server" } }))
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "continue" })
    expect(externalCancelMock).toHaveBeenCalledWith("agent-1", "native-1")
    expect(releaseSession).not.toHaveBeenCalled()
    expect(checkpointPause).not.toHaveBeenCalled()
    expect(pauseOutcome).toBeUndefined()
  })

  it("keeps the run's Cognia routing alias away from an external member's native model", async () => {
    // The budget's cheap lane is a Cognia routing alias (`fast`); a native CLI
    // would reject it as an unknown model, so the agent keeps its own default.
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }), {}, "fast")

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(externalExecuteMock.mock.calls[0][2]).not.toHaveProperty("model")
  })

  it("prefers the teammate's model over the run's hint", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({ config: { runtime: "codex", model: "gpt-5.6-sol" } }),
      {},
      "gpt-5.6-codex"
    )

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(externalExecuteMock).toHaveBeenCalledWith(
      "agent-1",
      "edit code",
      expect.objectContaining({ model: "gpt-5.6-sol" })
    )
  })

  it("sends no model when neither the teammate nor the run picks one", async () => {
    // The agent then keeps whatever its own config.toml selects.
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    const opts = externalExecuteMock.mock.calls[0]?.[2] as Record<string, unknown>
    expect(opts).not.toHaveProperty("model")
  })

  it("records a failure when the external agent returns success=false", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: false, error: "spawn failed" })
    const { ctx, pool } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      "spawn failed"
    )
    expect(pool.recordFailure).toHaveBeenCalled()
  })

  it("places an external teammate before it runs and stops it on a refusal (ADR-0224 A8)", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockClear()
    placeDispatchedAgentMock.mockClear()
    placeDispatchedAgentMock.mockRejectedValueOnce(new Error("environment refused"))
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      "environment refused"
    )
    expect(placeDispatchedAgentMock).toHaveBeenCalledWith("agent-1", undefined, expect.anything())
    expect(externalExecuteMock).not.toHaveBeenCalled()
  })

  it("honours preferToolEnabled=false even on desktop", async () => {
    isTauriMock.mockReturnValue(true)
    executeAgentMock.mockResolvedValue({ text: "pure reasoning" })
    const { ctx } = makeCtx(makeTeammate(), { capabilities: { mcpServerIds: ["example"] } })
    const { resolveTeammateCapabilities } = await import("./capability-resolver")
    const cached = Object.freeze(resolveTeammateCapabilities(ctx.team))
    ctx.resolvedCapabilities.set("tm1", cached)

    const result = await dispatchTeammate(ctx, {
      taskId: "t1",
      prompt: "reason only",
      preferToolEnabled: false,
    })

    expect(result.channel).toBe("text")
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(ctx.resolvedCapabilities.get("tm1")?.mcpServerIds).toEqual(["example"])
  })

  it("reports the unavailable runtime and releases the teammate", async () => {
    // Non-claude runtime, but no external agent resolves (web/mobile or the CLI
    // is not installed). The user hears about it AND the task fails — the pool
    // slot has to come back, or the run deadlocks on a teammate that is still
    // marked busy.
    isTauriMock.mockReturnValue(false)
    resolveExternalMock.mockResolvedValue(null)
    executeAgentMock.mockResolvedValue({ text: "fallback answer" })
    const { ctx, notifier, pool } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })).rejects.toMatchObject({
      name: "ExternalRuntimeUnavailableError",
      wantedRuntime: "codex",
    })

    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "critical",
        title: "External runtime unavailable",
        dedupeKey: "external-unavailable:run1:tm1",
      })
    )
    expect(pool.recordFailure).toHaveBeenCalled()
    expect(executeAgentMock).not.toHaveBeenCalled()
  })

  it("freezes the spec against the NEGOTIATED external profile, not the family fallback", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    // An ACP profile grants `mcp` — which the `external` family fallback in
    // RUNTIME_CAPABILITIES does NOT list — and refuses `steer`, which it does.
    // Reading either from the fallback table gets both backwards, so the
    // resolved spec is the assertion that the profile actually won.
    externalCapabilityProfileMock = negotiateCapabilityProfile({
      protocol: "acp",
      liveFacts: {},
    })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "claude-code" } }))

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    const input = resolveSpecMock.mock.calls.at(-1)?.[0] as
      | {
          legacy?: { runtime?: string }
          externalCapabilities?: {
            effective: string[]
            profileDigest: string
            negotiated: boolean
          }
        }
      | undefined
    expect(input?.externalCapabilities?.negotiated).toBe(true)
    expect(input?.externalCapabilities?.effective).toContain("mcp")
    expect(input?.externalCapabilities?.effective).not.toContain("steer")
    expect(input?.externalCapabilities?.profileDigest).toMatch(/^eacp1-/)
    // And the runtime reaches the resolver as itself, not rewritten to "claude".
    expect(input?.legacy?.runtime).toBe("claude-code")
  })

  it("forwards the teammate's resolved MCP servers into the external session", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    resolveAcpMcpMock.mockResolvedValue([{ name: "fs", command: "fs", args: [] }])
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    expect(externalExecuteMock.mock.calls[0][2]).toMatchObject({
      context: { custom: { mcpServers: [{ name: "fs", command: "fs", args: [] }] } },
    })
  })

  it("omits the MCP context when the teammate resolves no servers", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    resolveAcpMcpMock.mockResolvedValue([])
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    expect(externalExecuteMock.mock.calls[0][2]).not.toHaveProperty("context")
  })

  it("streams external tool activity into the progress reporter", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    resolveAcpMcpMock.mockResolvedValue([])
    externalExecuteMock.mockImplementation(async (_id: unknown, _p: unknown, opts: unknown) => {
      ;(opts as { onEvent?: (e: unknown) => void }).onEvent?.({
        type: "tool_use_start",
        timestamp: new Date(),
        toolUseId: "x",
        toolName: "Bash",
      })
      return { success: true, finalResponse: "done" }
    })
    const { ctx, storeWriter } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))
    const addEvent = jest.fn()
    ;(storeWriter as { addEvent?: unknown }).addEvent = addEvent

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    const frames = addEvent.mock.calls.map(
      (c) => c[0] as { type: string; data?: { channel?: string; toolCount?: number } }
    )
    expect(
      frames.some(
        (f) =>
          f.type === "progress_update" &&
          f.data?.channel === "external" &&
          (f.data?.toolCount ?? 0) >= 1
      )
    ).toBe(true)
  })
})

describe("dispatchTeammate — team permission ceiling", () => {
  it.each(["sandbox", "allow-list", "unsupported-mode"])(
    "refuses external %s policy loss",
    async (constraint) => {
      resolveExternalMock.mockResolvedValue("agent-1")
      const { ctx } = makeCtx(
        makeTeammate({ config: { runtime: "codex", sandboxEnabled: false } }),
        constraint === "sandbox" ? { sandboxEnabled: true } : {}
      )
      const constrained = {
        ...ctx,
        parentPermissionCeiling:
          constraint === "allow-list"
            ? { allowedTools: [] }
            : constraint === "unsupported-mode"
              ? { permissionMode: "plan" as const }
              : ctx.parentPermissionCeiling,
      }
      if (constraint === "unsupported-mode" || constraint === "sandbox") {
        externalProtocolMock = "http"
      }
      await expect(dispatchTeammate(constrained, { taskId: "t1", prompt: "work" })).rejects.toThrow(
        constraint === "allow-list" ? "unsupported_authority" : "cannot enforce"
      )
      expect(externalExecuteMock).not.toHaveBeenCalled()
    }
  )

  it("maps inherited sandbox policy monotonically onto stdio external teammates instead of throwing (F17)", async () => {
    resolveExternalMock.mockResolvedValue("agent-1")
    externalProtocolMock = "acp"
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex", sandboxEnabled: false } }), {
      sandboxEnabled: true,
      sandboxPolicy: { network: "off" },
    })
    const outcome = await dispatchTeammate(ctx, { taskId: "t1", prompt: "work" })
    expect(outcome.channel).toBe("external")
    expect(externalExecuteMock).toHaveBeenCalledWith(
      "agent-1",
      expect.any(String),
      expect.objectContaining({
        context: expect.objectContaining({
          custom: expect.objectContaining({
            sandboxPolicyOverride: expect.objectContaining({
              network: "off",
              readableScope: "workspace",
            }),
          }),
        }),
      })
    )
  })

  it("refuses an external runtime that cannot enforce an inherited deny policy", async () => {
    resolveExternalMock.mockResolvedValue("agent-1")
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))
    const constrained = {
      ...ctx,
      parentPermissionCeiling: { permissionMode: "plan" as const, disallowedTools: ["Write"] },
    }
    await expect(dispatchTeammate(constrained, { taskId: "t1", prompt: "work" })).rejects.toThrow(
      "unsupported_authority"
    )
    expect(externalExecuteMock).not.toHaveBeenCalled()
  })

  it("intersects the IM parent ceiling with Team policy", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate(), {
      allowedTools: ["Read", "Bash"],
      disallowedTools: ["Write"],
    })
    Object.assign(ctx, {
      parentPermissionCeiling: {
        allowedTools: ["Read", "Grep"],
        disallowedTools: ["Computer"],
      },
    })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionCeiling: {
          allowedTools: ["Read"],
          disallowedTools: ["Computer", "Write"],
        },
      })
    )
  })

  it("clamps the sidecar path: team ceiling flows into resolveSendOptions", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate({ config: { tools: ["Read", "Bash"] } }), {
      allowedTools: ["Read"],
      disallowedTools: ["Write"],
    })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        permissionCeiling: { allowedTools: ["Read"], disallowedTools: ["Write"] },
      })
    )
  })

  it("omits the ceiling on the sidecar path when the team expresses none", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    expect(resolveSendOptionsMock.mock.calls[0][0]).not.toHaveProperty("permissionCeiling")
  })

  it.each(["codex-app-server", "acp", "aider-cli", "pi-rpc", "opencode"] as const)(
    "keeps config.tools as own preapprovals for %s",
    async (protocol) => {
      isTauriMock.mockReturnValue(true)
      resolveExternalMock.mockResolvedValue("agent-1")
      externalProtocolMock = protocol
      externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "out" })
      const { ctx } = makeCtx(
        makeTeammate({ config: { runtime: "claude-code", tools: ["Read", "Bash"] } })
      )
      await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })
      const options = externalExecuteMock.mock.calls[0][2]!
      expect(options.allowedTools).toEqual(["Read", "Bash"])
      expect(options.permissionCeiling?.allowedTools).toBeUndefined()
      const { enforceExternalPermissionCeiling } =
        await import("@/lib/ai/agent/external/policy/permission-ceiling")
      expect(
        enforceExternalPermissionCeiling(options, protocol, undefined)?.nativePolicy?.tools
      ).toBeUndefined()
    }
  )

  it("clamps the external path: team mode ceiling caps the teammate", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "out" })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "claude-code" } }), {
      defaultPermissionMode: "plan",
    })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    expect(externalExecuteMock).toHaveBeenCalledWith(
      "agent-1",
      "go",
      expect.objectContaining({ permissionMode: "plan" })
    )
  })
})

describe("dispatchTeammate — failures + validation", () => {
  it("throws (retryable) when no teammate is available", async () => {
    const { ctx, pool } = makeCtx(null)
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      /no available teammate/
    )
    expect(pool.recordSuccess).not.toHaveBeenCalled()
  })

  it("records a breaker failure + fires onAgentError when the LLM throws", async () => {
    beginDurableDispatchMock.mockResolvedValue({
      childRunId: "current-failing-child",
      startLocalExecution: async () => {},
      prepareTurnContext: async () => "",
      capture: jest.fn(),
      run: (operation: () => Promise<unknown>) => operation(),
      fail: jest.fn(),
    })
    executeAgentMock.mockRejectedValue(new Error("boom"))
    const { ctx, pool, storeWriter } = makeCtx(makeTeammate())

    await expect(
      dispatchTeammate(ctx, { taskId: "t1", prompt: "x", recordToStore: true })
    ).rejects.toThrow("boom")

    expect(pool.recordFailure).toHaveBeenCalledWith("tm1", expect.any(Error))
    expect(storeWriter.setTaskStatus).toHaveBeenCalledWith("t1", "failed", undefined, "boom")
    expect(hookFns.dispatchOnAgentError).toHaveBeenCalledTimes(1)
    expect(mockedBusEmit).toHaveBeenCalledWith(
      SystemEvents.AGENT_ERROR,
      // Bounded error class only — the "boom" message must NOT reach the bus.
      expect.objectContaining({ agentId: "tm1", error: "Error" })
    )
  })

  it("schedules a guarded resume on a rate-limit failure when the controller is present", async () => {
    executeAgentMock.mockRejectedValue(new Error("429 rate limit exceeded, retry after 30s"))
    const { ctx } = makeCtx(makeTeammate())
    const onRateLimit = jest.fn()
    ;(ctx as unknown as { rateLimitResume: unknown }).rateLimitResume = { onRateLimit }

    await expect(dispatchTeammate(ctx, { taskId: "t9", prompt: "x" })).rejects.toThrow(/rate limit/)

    expect(onRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ memberId: "tm1", retryAfterMs: 30_000 })
    )
  })

  it("does not schedule a resume for a non-rate-limit failure", async () => {
    executeAgentMock.mockRejectedValue(new Error("boom"))
    const { ctx } = makeCtx(makeTeammate())
    const onRateLimit = jest.fn()
    ;(ctx as unknown as { rateLimitResume: unknown }).rateLimitResume = { onRateLimit }

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow("boom")
    expect(onRateLimit).not.toHaveBeenCalled()
  })

  it("rejects empty output as EMPTY_OUTPUT and records failure", async () => {
    executeAgentMock.mockResolvedValue({ text: "   " })
    const { ctx, pool } = makeCtx(makeTeammate())

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      /EMPTY_OUTPUT/
    )
    expect(pool.recordFailure).toHaveBeenCalledWith("tm1", expect.any(Error))
  })

  it("enforces minOutputChars", async () => {
    executeAgentMock.mockResolvedValue({ text: "hi" })
    const { ctx } = makeCtx(makeTeammate(), { minOutputChars: 10 })
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      /minOutputChars=10/
    )
  })

  it("skips validation when validateOutput=false", async () => {
    executeAgentMock.mockResolvedValue({ text: "" })
    const { ctx, pool } = makeCtx(makeTeammate())
    const result = await dispatchTeammate(ctx, {
      taskId: "t1",
      prompt: "x",
      validateOutput: false,
    })
    expect(result.text).toBe("")
    expect(pool.recordSuccess).toHaveBeenCalled()
  })
})

describe("dispatchTeammate — member execution target", () => {
  it("runs a pinned model role on the deployment's own model and freezes that pair", async () => {
    listDeploymentProfilesMock.mockResolvedValue([
      deploymentProfile("openai", { modelRoles: { primary: "gpt-5.6", fast: "gpt-5.6-mini" } }),
    ])
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({
        config: {
          execution: { mode: "pinned", deploymentRef: "provider:openai", modelRole: "fast" },
        },
      })
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(executeAgentMock.mock.calls[0][1]).toMatchObject({
      provider: "openai",
      model: "gpt-5.6-mini",
    })
    const input = resolveSpecMock.mock.calls[0][0]
    expect(input.legacy).toMatchObject({ providerId: "openai", modelId: "gpt-5.6-mini" })
    // The canonical id, never the worker-style `provider:` spelling.
    expect(input.policy.deploymentRef).toBe("openai")
  })

  it("refuses an unknown pinned deployment before anything runs", async () => {
    const { ctx, notifier, pool } = makeCtx(
      makeTeammate({ config: { execution: { mode: "pinned", deploymentRef: "gone" } } })
    )
    const run = dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    await expect(run).rejects.toBeInstanceOf(TeammateBindingError)
    await expect(run).rejects.toMatchObject({
      diagnostic: { code: "deployment_unknown", deploymentRef: "gone" },
    })
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ dedupeKey: "member-binding:run1:tm1:deployment_unknown" })
    )
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(pool.recordSuccess).not.toHaveBeenCalled()
  })

  it("skips a pool candidate whose model's breaker is open", async () => {
    modelAvailableMock.mockImplementation((key) => !key.startsWith("openai::"))
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({ config: { execution: { mode: "pool", candidateIds: ["openai", "zhipu"] } } })
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(executeAgentMock.mock.calls[0][1]).toMatchObject({ provider: "zhipu" })
    expect(resolveSpecMock.mock.calls[0][0].policy).toMatchObject({ deploymentRef: "zhipu" })
  })

  it("moves a rate-limited pool turn to the next deployment and benches the first", async () => {
    executeAgentMock
      .mockRejectedValueOnce(new Error("HTTPError 429: rate_limit_error, retry after 30s"))
      .mockResolvedValueOnce({ text: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({ config: { execution: { mode: "pool", candidateIds: ["openai", "zhipu"] } } })
    )
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(result.text).toBe("ok")
    expect(executeAgentMock).toHaveBeenCalledTimes(2)
    expect(executeAgentMock.mock.calls[0][1]).toMatchObject({ provider: "openai" })
    expect(executeAgentMock.mock.calls[1][1]).toMatchObject({ provider: "zhipu" })
    expect(deploymentCooldownUntil("openai")).toBeGreaterThan(Date.now())
    expect(deploymentCooldownUntil("zhipu")).toBeUndefined()
  })

  it("does not rotate a pool turn that already ran a tool", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockImplementation(
      async (_id: string, _p: string, _o: unknown, cap: { onEvent?: (e: unknown) => void }) => {
        cap.onEvent?.({ type: "tool-call", toolName: "Bash", input: {} })
        throw new Error("HTTPError 429: rate_limit_error")
      }
    )
    const { ctx } = makeCtx(
      makeTeammate({ config: { execution: { mode: "pool", candidateIds: ["openai", "zhipu"] } } }),
      { streamProgress: false }
    )
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow("429")
    expect(runAndCaptureMock).toHaveBeenCalledTimes(1)
    // The failed deployment still sits out the next pick.
    expect(deploymentCooldownUntil("openai")).toBeGreaterThan(Date.now())
  })

  it("never rotates a pinned deployment", async () => {
    executeAgentMock.mockRejectedValue(new Error("HTTPError 429: rate_limit_error"))
    const { ctx } = makeCtx(
      makeTeammate({ config: { execution: { mode: "pinned", deploymentRef: "openai" } } })
    )
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow("429")
    expect(executeAgentMock).toHaveBeenCalledTimes(1)
    expect(deploymentCooldownUntil("openai")).toBeUndefined()
  })

  it("does not read the profile store for a member with no binding", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(listDeploymentProfilesMock).not.toHaveBeenCalled()
  })
})

describe("dispatchTeammate — member model and parameters", () => {
  it("runs the text rail on the member's pair, temperature (even 0) and effort", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({
        config: {
          provider: "openai",
          model: "gpt-5.6",
          temperature: 0,
          effort: "high",
          permissionMode: "plan",
        },
      }),
      { defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-6" }
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    const config = executeAgentMock.mock.calls[0][1]
    expect(config).toMatchObject({ provider: "openai", model: "gpt-5.6", temperature: 0 })
    expect(config.capabilityGrants).toEqual([
      {
        schemaVersion: 1,
        source: { kind: "agent-team", id: "tm1" },
        effort: "high",
        permissionMode: "plan",
      },
    ])
  })

  it("never ships a member's provider with the team default's model", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { provider: "openai" } }), {
      defaultProvider: "anthropic",
      defaultModel: "claude-sonnet-4-6",
    })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    const config = executeAgentMock.mock.calls[0][1]
    expect(config.provider).toBe("openai")
    expect(config).not.toHaveProperty("model")
    expect(resolveSpecMock.mock.calls[0][0].legacy).toMatchObject({ providerId: "openai" })
    expect(resolveSpecMock.mock.calls[0][0].legacy.modelId).toBeUndefined()
  })

  it("hands the budget alias over as the whole pair", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({ config: { provider: "openai", model: "gpt-5.6" } }),
      {},
      "fast"
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    const config = executeAgentMock.mock.calls[0][1]
    expect(config.model).toBe("fast")
    expect(config).not.toHaveProperty("provider")
  })

  it("drops the member's effort while the run's budget asks for the cheap lane", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { effort: "max", permissionMode: "plan" } }))
    ;(ctx as { modelPref: unknown }).modelPref = { get: () => ({ preferCheap: true }) }
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(executeAgentMock.mock.calls[0][1].capabilityGrants).toEqual([
      { schemaVersion: 1, source: { kind: "agent-team", id: "tm1" }, permissionMode: "plan" },
    ])
  })

  it("passes the member's grant, resolved target and temperature into resolveSendOptions (and applies temperature on AI SDK fallbacks only)", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "done" })
    resolveSendOptionsMock.mockResolvedValue({ provider: "openai", model: "gpt-5.6" })
    const { ctx } = makeCtx(
      makeTeammate({
        config: {
          provider: "openai",
          model: "gpt-5.6",
          temperature: 0.2,
          effort: "low",
        },
      })
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    const buildCtx = resolveSendOptionsMock.mock.calls[0][0] as {
      character: { providerId?: string; model?: string }
      capabilityGrants?: unknown[]
      temperature?: number
    }
    expect(buildCtx.character).toMatchObject({ providerId: "openai", model: "gpt-5.6" })
    expect(buildCtx.capabilityGrants?.[0]).toEqual({
      schemaVersion: 1,
      source: { kind: "agent-team", id: "tm1" },
      effort: "low",
    })
    expect(buildCtx.temperature).toBe(0.2)
    // Primary attempt leaves SendOptions untouched post-resolution.
    expect(runAndCaptureMock.mock.calls[0][2].modelParams).toBeUndefined()
  })

  it("forwards a binding-resolved target onto the tool-rail character", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "done" })
    resolveSendOptionsMock.mockResolvedValue({ provider: "openai", model: "gpt-5.6-mini" })
    listDeploymentProfilesMock.mockResolvedValue([
      deploymentProfile("openai", { modelRoles: { fast: "gpt-5.6-mini" } }),
    ])
    const { ctx } = makeCtx(
      makeTeammate({
        config: {
          execution: {
            mode: "pinned",
            deploymentRef: "openai",
            modelRole: "fast",
          },
        },
      })
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    const buildCtx = resolveSendOptionsMock.mock.calls[0][0] as {
      character: { providerId?: string; model?: string }
    }
    expect(buildCtx.character).toMatchObject({ providerId: "openai", model: "gpt-5.6-mini" })
  })

  it("hydrates the model catalog from settingsDb when useSettingsStore has no providers", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    getSettingsMock.mockResolvedValue({
      providerSettings: {
        openai: { enabled: true, enabledModels: ["gpt-5.6-mini"] },
      },
    })
    const { ctx } = makeCtx(makeTeammate({ config: { model: "gpt-5.6-mini" } }))
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(executeAgentMock.mock.calls[0][1]).toMatchObject({
      provider: "openai",
      model: "gpt-5.6-mini",
    })
  })

  it("narrows an external member to its own permission cap, enforces permissionCeiling, and never widens past the agent default", async () => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({
        config: { runtime: "codex-app-server", effort: "high", permissionMode: "plan" },
      })
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })
    expect(externalExecuteMock.mock.calls[0][2]).toMatchObject({
      reasoningEffort: "high",
      permissionMode: "plan",
      permissionCeiling: { permissionMode: "plan" },
    })

    // When the external agent defaults to a stricter mode and the Squad sets no
    // ceiling, a member setting `bypassPermissions` cannot widen past the agent.
    externalExecuteMock.mockClear()
    externalDefaultPermissionModeMock = "default"
    const { ctx: strictCtx } = makeCtx(
      makeTeammate({
        config: { runtime: "codex-app-server", permissionMode: "bypassPermissions" },
      })
    )
    await dispatchTeammate(strictCtx, { taskId: "t2", prompt: "edit code" })
    expect(externalExecuteMock.mock.calls[0][2]).toMatchObject({
      permissionMode: "default",
      permissionCeiling: { permissionMode: "default" },
    })

    // With no inherited ceiling and no agent default, `bypassPermissions`
    // imposes no narrowing ceiling and does not trigger a spurious refusal on
    // non-mode protocols (e.g. `http`).
    externalExecuteMock.mockClear()
    externalDefaultPermissionModeMock = undefined
    externalProtocolMock = "http"
    const { ctx: openCtx } = makeCtx(
      makeTeammate({
        config: { runtime: "codex-app-server", permissionMode: "bypassPermissions" },
      })
    )
    await dispatchTeammate(openCtx, { taskId: "t3", prompt: "edit code" })
    const openOpts = externalExecuteMock.mock.calls[0][2]
    expect(openOpts?.permissionMode).toBeUndefined()
    expect(openOpts?.permissionCeiling).toBeUndefined()
  })
})

describe("dispatchTeammate — usage + signal", () => {
  // The text executor's real return: `ExecuteAgentUsage` (`inputTokens`, …)
  // plus the provider/model that actually answered. The reader used to accept
  // only `promptTokens`, so every one of these turns lost its usage.
  const textExecutorResult = {
    text: "ok",
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 3,
      cacheCreationTokens: 2,
    },
    servedBy: { providerId: "openai", modelId: "gpt-5.6-mini" },
  }

  it("accumulates the text executor's production usage onto the budget", async () => {
    executeAgentMock.mockResolvedValue(textExecutorResult)
    const { ctx } = makeCtx(makeTeammate())
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 3,
      cacheWriteTokens: 2,
    })
    expect((ctx.budget as unknown as { add: jest.Mock }).add).toHaveBeenCalledWith({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    })
  })

  it("books a rejected reply's spend: budget, Usage-tab row and span", async () => {
    const spans: AgentTraceSpan[] = []
    setAgentTraceWriter((span) => {
      spans.push(span)
    })
    try {
      executeAgentMock.mockResolvedValue({ ...textExecutorResult, text: "   " })
      const { ctx } = makeCtx(makeTeammate())
      await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
        /EMPTY_OUTPUT/
      )
      expect((ctx.budget as unknown as { add: jest.Mock }).add).toHaveBeenCalledWith({
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
      })
      expect(recordTeamUsageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "t1",
          usage: expect.objectContaining({ inputTokens: 10, model: "gpt-5.6-mini" }),
        })
      )
      const failed = spans.find((span) => span.status === "error")
      expect(failed?.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 })
      expect(failed?.responseModel).toBe("gpt-5.6-mini")
    } finally {
      setAgentTraceWriter(null)
    }
  })

  it("draws each call from the budget as it ends, and the turn's total only for the rest", async () => {
    const { ctx } = makeCtx(makeTeammate())
    const add = (ctx.budget as unknown as { add: jest.Mock }).add
    executeAgentMock.mockImplementation(async (_prompt: unknown, config: unknown) => {
      const { accounting } = config as { accounting: TurnMeter }
      expect(accounting.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      accounting.onModelCall({
        id: "call-1",
        providerId: "openai",
        model: "gpt-5.6-mini",
        startedAt: 1,
        endedAt: 2,
        outcome: "ok",
        usage: { inputTokens: 6, outputTokens: 2, cacheReadTokens: 3, cacheCreationTokens: 2 },
      })
      expect(add).toHaveBeenCalledTimes(1)
      return textExecutorResult
    })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x", phase: "review" })
    expect(add.mock.calls).toEqual([
      [{ promptTokens: 6, completionTokens: 2, totalTokens: 8 }],
      [{ promptTokens: 4, completionTokens: 3, totalTokens: 7 }],
    ])
    expect(putRunModelCallMock.mock.calls.map(([row]) => row)).toEqual([
      expect.objectContaining({
        id: "call-1",
        runId: expect.stringMatching(/^execution:team:/),
        phase: "review",
        taskId: "t1",
        memberId: "tm1",
        inputTokens: 6,
      }),
      expect.objectContaining({ rest: true, phase: "review", inputTokens: 4, outputTokens: 3 }),
    ])
  })

  it("accounts for the calls of a turn that failed", async () => {
    mockCurrentDispatch()
    const { ctx } = makeCtx(makeTeammate())
    executeAgentMock.mockImplementation(async (_prompt: unknown, config: unknown) => {
      ;(config as { accounting: TurnMeter }).accounting.onModelCall({
        id: "call-1",
        providerId: "openai",
        model: "gpt-5.6-mini",
        startedAt: 1,
        endedAt: 2,
        outcome: "ok",
        usage: { inputTokens: 6, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 },
      })
      throw new Error("provider went away")
    })
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow(
      "provider went away"
    )
    expect(recordSpendMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tokens: { promptTokens: 6, completionTokens: 2, totalTokens: 8 },
      })
    )
    expect((ctx.budget as unknown as { add: jest.Mock }).add).toHaveBeenCalledTimes(1)
    expect(recordTeamUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t1",
        usage: expect.objectContaining({ inputTokens: 6, model: "gpt-5.6-mini" }),
      })
    )
  })

  it("books nothing for a turn that failed before any call", async () => {
    executeAgentMock.mockRejectedValue(new Error("no provider"))
    const { ctx } = makeCtx(makeTeammate())
    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow()
    expect(recordTeamUsageMock).not.toHaveBeenCalled()
    expect(putRunModelCallMock).not.toHaveBeenCalled()
  })

  it("books a turn served from the prompt cache alone", async () => {
    executeAgentMock.mockResolvedValue({
      ...textExecutorResult,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 900 },
    })
    const { ctx } = makeCtx(makeTeammate())
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(result.usage).toMatchObject({ totalTokens: 0, cacheReadTokens: 900 })
    expect(recordTeamUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({ usage: expect.objectContaining({ cacheReadTokens: 900 }) })
    )
  })

  it("books the text turn under the model that served it, not the configured one", async () => {
    executeAgentMock.mockResolvedValue(textExecutorResult)
    const { ctx } = makeCtx(makeTeammate({ config: { model: "configured-model" } }))
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(recordTeamUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run1",
        teammateId: "tm1",
        taskId: "t1",
        usage: expect.objectContaining({
          inputTokens: 10,
          outputTokens: 5,
          cacheReadTokens: 3,
          cacheCreationTokens: 2,
          model: "gpt-5.6-mini",
          providerId: "openai",
        }),
      })
    )
  })

  it("keeps the sidecar capture's production usage and the answering attempt's model", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    resolveSendOptionsMock.mockResolvedValue({ provider: "anthropic", model: "claude-sonnet-x" })
    const { usageInfoFromUsageBlock } = jest.requireActual("@/lib/usage/usage-info")
    runAndCaptureMock.mockResolvedValue({
      text: "done",
      usage: usageInfoFromUsageBlock(
        { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4 },
        { totalCostUsd: 0.01 }
      ),
    })
    const { ctx } = makeCtx(makeTeammate())
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(result.channel).toBe("sidecar")
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 4,
      reportedCostUsd: 0.01,
    })
    expect((ctx.budget as unknown as { add: jest.Mock }).add).toHaveBeenCalledWith({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    })
    expect(recordTeamUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        usage: expect.objectContaining({
          model: "claude-sonnet-x",
          providerId: "anthropic",
          costUsd: 0.01,
          costSource: "sdk",
          costKnown: true,
        }),
      })
    )
  })

  it("ignores a malformed usage object", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok", usage: { promptTokens: "nan" } })
    const { ctx } = makeCtx(makeTeammate())
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(result.usage).toBeUndefined()
    expect((ctx.budget as unknown as { add: jest.Mock }).add).not.toHaveBeenCalled()
  })

  it("combines an explicit caller signal with the per-task timeout", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())
    const signal = new AbortController().signal
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "x", signal })
    expect(result.text).toBe("ok")
    // executeAgent received a combined (non-null) abort signal.
    const opts = executeAgentMock.mock.calls[0][1] as { abortSignal?: AbortSignal }
    expect(opts.abortSignal).toBeInstanceOf(AbortSignal)
  })

  it("respects an explicit timeoutMs override", async () => {
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())
    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "x", timeoutMs: 1000 })
    expect(result.text).toBe("ok")
  })
})

describe("dispatchTeammate — store recording on validation failure", () => {
  beforeEach(mockCurrentDispatch)
  it("writes a failed status when empty output + recordToStore", async () => {
    executeAgentMock.mockResolvedValue({ text: "" })
    const { ctx, storeWriter } = makeCtx(makeTeammate())
    await expect(
      dispatchTeammate(ctx, { taskId: "t1", prompt: "x", recordToStore: true })
    ).rejects.toThrow(/EMPTY_OUTPUT/)
    expect(storeWriter.setTaskStatus).toHaveBeenCalledWith(
      "t1",
      "failed",
      undefined,
      expect.stringContaining("EMPTY_OUTPUT")
    )
  })

  it("writes a failed status when below minOutputChars + recordToStore", async () => {
    executeAgentMock.mockResolvedValue({ text: "hi" })
    const { ctx, storeWriter } = makeCtx(makeTeammate(), { minOutputChars: 10 })
    await expect(
      dispatchTeammate(ctx, { taskId: "t1", prompt: "x", recordToStore: true })
    ).rejects.toThrow(/minOutputChars/)
    expect(storeWriter.setTaskStatus).toHaveBeenCalledWith(
      "t1",
      "failed",
      undefined,
      expect.stringContaining("minOutputChars")
    )
  })
})

describe("dispatchTeammate — store recording", () => {
  beforeEach(mockCurrentDispatch)
  it("writes a result_share message + completed status when recordToStore", async () => {
    executeAgentMock.mockResolvedValue({ text: "deliverable" })
    const { ctx, storeWriter } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x", recordToStore: true })

    expect(storeWriter.addMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "result_share", taskId: "t1", content: "deliverable" })
    )
    expect(storeWriter.setTaskStatus).toHaveBeenCalledWith("t1", "completed", "deliverable")
  })

  it("routes auto-success to review when requireResultReview is on", async () => {
    executeAgentMock.mockResolvedValue({ text: "deliverable" })
    const { ctx, storeWriter } = makeCtx(makeTeammate(), {
      governancePolicy: {
        approval: {
          requirePlanApproval: false,
          requireDelegationApproval: false,
          requireResultReview: true,
        },
      },
    } as never)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x", recordToStore: true })

    expect(storeWriter.setTaskStatus).toHaveBeenCalledWith("t1", "review", "deliverable")
  })

  it("keeps the direct completed path when requireResultReview is off/absent", async () => {
    executeAgentMock.mockResolvedValue({ text: "deliverable" })
    const { ctx, storeWriter } = makeCtx(makeTeammate(), {
      governancePolicy: {
        approval: { requirePlanApproval: false, requireDelegationApproval: false },
      },
    } as never)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x", recordToStore: true })

    expect(storeWriter.setTaskStatus).toHaveBeenCalledWith("t1", "completed", "deliverable")
  })

  it("does not touch the store when recordToStore is omitted", async () => {
    executeAgentMock.mockResolvedValue({ text: "x" })
    const { ctx, storeWriter } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect(storeWriter.addMessage).not.toHaveBeenCalled()
    expect(storeWriter.setTaskStatus).not.toHaveBeenCalled()
  })
})

describe("dispatchTeammate — progress streaming", () => {
  function withEvents(ctx: TeamRunContext) {
    const addEvent = jest.fn()
    ;(ctx.storeWriter as unknown as { addEvent: jest.Mock }).addEvent = addEvent
    return addEvent
  }
  const phasesOf = (m: jest.Mock) =>
    m.mock.calls.map((c) => (c[0] as { data?: { phase?: string } }).data?.phase)

  it("emits start + done progress frames on a successful text run", async () => {
    executeAgentMock.mockResolvedValue({ text: "answer" })
    const { ctx } = makeCtx(makeTeammate())
    const addEvent = withEvents(ctx)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })

    const phases = phasesOf(addEvent)
    expect(phases).toContain("start")
    expect(phases).toContain("done")
    expect(addEvent.mock.calls[0]![0]).toEqual(
      expect.objectContaining({ type: "progress_update", taskId: "t1", teamId: "team1" })
    )
  })

  it("forwards sidecar capture events as running frames when streamProgress on", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockImplementation(
      async (_id: string, _p: string, _o: unknown, cap: { onEvent?: (e: unknown) => void }) => {
        cap.onEvent?.({ type: "tool-call", toolName: "Bash", input: {} })
        return { text: "tool result" }
      }
    )
    const { ctx } = makeCtx(makeTeammate())
    const addEvent = withEvents(ctx)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    const phases = phasesOf(addEvent)
    expect(phases).toContain("running")
    const running = addEvent.mock.calls.find(
      (c) => (c[0] as { data?: { phase?: string } }).data?.phase === "running"
    )!
    expect((running[0] as { data: { currentTool: string } }).data.currentTool).toBe("Bash")
  })

  it("does not thread capture events when streamProgress is false (markers only)", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    const onEventSpy = jest.fn()
    runAndCaptureMock.mockImplementation(
      async (_id: string, _p: string, _o: unknown, cap: { onEvent?: unknown }) => {
        if (cap.onEvent) onEventSpy()
        return { text: "tool result" }
      }
    )
    const { ctx } = makeCtx(makeTeammate(), { streamProgress: false })
    const addEvent = withEvents(ctx)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })

    // No onEvent callback passed to the sidecar runner.
    expect(onEventSpy).not.toHaveBeenCalled()
    // But start/done markers still fire so the panel reflects completion.
    const phases = phasesOf(addEvent)
    expect(phases).toEqual(expect.arrayContaining(["start", "done"]))
    expect(phases).not.toContain("running")
  })

  it("emits a failed frame when the run throws", async () => {
    executeAgentMock.mockRejectedValue(new Error("boom"))
    const { ctx } = makeCtx(makeTeammate())
    const addEvent = withEvents(ctx)

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })).rejects.toThrow("boom")

    expect(phasesOf(addEvent)).toContain("failed")
  })

  it("emits no progress events when the store has no addEvent sink", async () => {
    executeAgentMock.mockResolvedValue({ text: "answer" })
    const { ctx, storeWriter } = makeCtx(makeTeammate())
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    expect((storeWriter as Record<string, unknown>).addEvent).toBeUndefined()
  })
})

describe("dispatchTeammate — twin-backed teammate (ADR-0003)", () => {
  const twinDepsFixture = { store: {}, embedding: { provider: "openai", model: "m", apiKey: "k" } }

  function withTwinDeps(ctx: TeamRunContext, deps: unknown = twinDepsFixture): void {
    ;(ctx as unknown as { twinDeps: unknown }).twinDeps = deps
  }

  it("threads twinDeps + the dispatch prompt into resolveSendOptions on the sidecar path", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate({ config: { twinId: "twin-1" } }))
    withTwinDeps(ctx)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        twinDeps: twinDepsFixture,
        twinUserMessage: "edit code",
        twinInjectSource: "team",
      })
    )
  })

  it("omits twin fields from resolveSendOptions when the teammate has no twinId", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate())
    withTwinDeps(ctx)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    const opts = resolveSendOptionsMock.mock.calls[0][0]
    expect(opts).not.toHaveProperty("twinDeps")
    expect(opts).not.toHaveProperty("twinUserMessage")
    expect(opts).not.toHaveProperty("twinInjectSource")
  })

  it("keeps the twin on keyword search when the run built no twinDeps", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "ok", messageId: "m1" })
    const { ctx } = makeCtx(makeTeammate({ config: { twinId: "twin-1" } }))
    // No twinDeps on the run context.

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit code" })

    const opts = resolveSendOptionsMock.mock.calls[0][0]
    expect(opts).not.toHaveProperty("twinDeps")
    expect(opts).toMatchObject({ twinUserMessage: "edit code", twinInjectSource: "team" })
  })

  it("invokes applyTeammateTwinContext on the text-only channel when twin-bound with twinDeps", async () => {
    isTauriMock.mockReturnValue(false)
    applyTeammateTwinContextMock.mockResolvedValue({
      systemPrompt: "twin-injected system prompt",
      applied: true,
    })
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { twinId: "twin-1" } }))
    withTwinDeps(ctx)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "reason about this" })

    expect(applyTeammateTwinContextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        actorName: "Worker",
        userPrompt: "reason about this",
        twinId: "twin-1",
        twinDeps: twinDepsFixture,
        source: "team",
      })
    )
    expect(executeAgentMock).toHaveBeenCalledWith(
      "reason about this",
      expect.objectContaining({ systemPrompt: "twin-injected system prompt" })
    )
  })

  it("does not invoke applyTeammateTwinContext on the text-only channel when the teammate isn't twin-bound", async () => {
    isTauriMock.mockReturnValue(false)
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate())
    withTwinDeps(ctx)

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "reason about this" })

    expect(applyTeammateTwinContextMock).not.toHaveBeenCalled()
    expect(executeAgentMock).toHaveBeenCalledWith(
      "reason about this",
      expect.objectContaining({ systemPrompt: expect.any(String) })
    )
  })

  it("invokes applyTeammateTwinContext without a vector leg when the run built no twinDeps", async () => {
    isTauriMock.mockReturnValue(false)
    applyTeammateTwinContextMock.mockResolvedValue({ systemPrompt: "keyword twin", applied: true })
    executeAgentMock.mockResolvedValue({ text: "ok" })
    const { ctx } = makeCtx(makeTeammate({ config: { twinId: "twin-1" } }))
    // No twinDeps on the run context.

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "reason about this" })

    expect(applyTeammateTwinContextMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ twinDeps: expect.anything() })
    )
    expect(executeAgentMock).toHaveBeenCalledWith(
      "reason about this",
      expect.objectContaining({ systemPrompt: "keyword twin" })
    )
  })
})

describe("dispatchTeammate — workspace isolation", () => {
  it("uses and settles the Registry Bundle Turn instead of the writable live root", async () => {
    isTauriMock.mockReturnValue(true)
    openRegistryWorkspaceMock.mockResolvedValue({
      bundleTurnId: "bundle-turn-1",
      bundleId: "bundle-1",
      run: { runId: "task-run-1", executionRoot: "/registry/task-run-1" },
      runs: [],
      primaryAlias: "/registry/task-run-1",
      additionalAliases: ["/registry/docs"],
      settle: (state: unknown) => settleTaskWorkspaceRunMock("task-run-1", state),
      abort: jest.fn(async () => []),
    })
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "the answer" })
    const { ctx } = makeCtx(makeTeammate({ name: "Alice" }), { workingDir: "/repo" })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(openRegistryWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t1",
        teammateId: "tm1",
        repositoryId: "primary",
      })
    )
    expect(createSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ workingDir: "/registry/task-run-1" })
    )
    // The team's other repository is a task copy the teammate also works in.
    expect(resolveSendOptionsMock).toHaveBeenCalledWith(
      expect.objectContaining({ bundleRoots: ["/registry/docs"] })
    )
    expect(settleTaskWorkspaceRunMock).toHaveBeenCalledWith("task-run-1", "ready")
  })

  it.each([
    ["native", ["/registry/docs"]],
    // Reached through Cognia's file tools only, which a teammate is not given.
    ["equivalent", undefined],
    ["unknown", undefined],
    ["unsupported", undefined],
  ] as const)(
    "hands an external teammate whose extra-roots support is %s: %p",
    async (level, expected) => {
      externalCapabilityProfileMock = {
        effective: { "workspace.additional-roots": { level, evidence: "handshake" } },
      }
      isTauriMock.mockReturnValue(true)
      resolveExternalMock.mockResolvedValue("ext-agent-1")
      externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "external result" })
      openRegistryWorkspaceMock.mockResolvedValue({
        bundleTurnId: "bundle-turn-1",
        bundleId: "bundle-1",
        run: { runId: "task-run-1", executionRoot: "/registry/task-run-1" },
        runs: [],
        primaryAlias: "/registry/task-run-1",
        additionalAliases: ["/registry/docs"],
        settle: (state: unknown) => settleTaskWorkspaceRunMock("task-run-1", state),
        abort: jest.fn(async () => []),
      })
      const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }), {
        workingDir: "/repo",
      })

      try {
        await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
      } finally {
        externalCapabilityProfileMock = undefined
      }

      const options = externalExecuteMock.mock.calls[0][2]
      expect(options).toMatchObject({ workingDirectory: "/registry/task-run-1" })
      // An agent that does not take them works in the primary repository only.
      expect(options.context?.custom?.additionalDirectories).toEqual(expected)
    }
  )

  it("forwards workspaceKey to the Registry controller for pipeline reuse", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "the answer" })
    const { ctx } = makeCtx(makeTeammate({ name: "Alice" }), { workingDir: "/repo" })

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it", workspaceKey: "pipe" })

    expect(openRegistryWorkspaceMock).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceKey: "pipe" })
    )
  })

  it("fails closed rather than using a writable live root without a Registry controller", async () => {
    isTauriMock.mockReturnValue(true)
    const { ctx, pool } = makeCtx(makeTeammate(), { workingDir: "/repo" })
    delete (ctx as { workspaceController?: unknown }).workspaceController

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })).rejects.toThrow(
      /requires a Registry workspace controller/
    )
    expect(pool.recordFailure).toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
  })

  it("fail-closed: a Registry acquisition error fails before the model runs", async () => {
    isTauriMock.mockReturnValue(true)
    openRegistryWorkspaceMock.mockRejectedValue(new Error("bundle acquisition failed"))
    const { ctx, pool } = makeCtx(makeTeammate(), { workingDir: "/repo" })

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })).rejects.toThrow(
      /bundle acquisition failed/
    )
    expect(pool.recordFailure).toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
  })

  it("settles the Bundle Turn as failed when validation rejects the output", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "" })
    const { ctx } = makeCtx(makeTeammate(), { workingDir: "/repo" })

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })).rejects.toThrow(
      /EMPTY_OUTPUT/
    )
    expect(settleTaskWorkspaceRunMock).toHaveBeenCalledWith("task-run-default", "failed")
  })
})

// ── Router + Fusion member action (ADR-0188 B5, D3/D21) ──────────────────
// The Squad surface's real entry point: `dispatchTeammate` itself.
describe("dispatchTeammate — Router + Fusion member action", () => {
  const answered = {
    kind: "answered" as const,
    runId: "run-member-1",
    mode: "cascade" as const,
    text: "the member's checked answer",
    qualityStatus: "accepted" as const,
    usage: { promptTokens: 90, completionTokens: 30, totalTokens: 120 },
    spentMicrousd: 9_000,
    modelCalls: 2,
    warnings: [],
  }

  it("runs the member's turn as a child fusion run and books it on the team's child account", async () => {
    isTauriMock.mockReturnValue(true)
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    runAgentsWorkflowsFusionMock.mockResolvedValue(answered)
    const { createRunBudgetGovernor } = await import("@/lib/ai/agent/execution/run-budget-governor")
    const { ctx, notifier, pool } = makeCtx(makeTeammate({ config: { fusionAction: "cascade" } }))
    const governor = createRunBudgetGovernor({
      runId: "run1",
      limit: 0,
      onCritical: "notify",
      notifier: notifier as never,
    })
    ;(ctx as { governor?: unknown }).governor = governor

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(result.text).toBe("the member's checked answer")
    expect(beginDurableDispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({ executorRegistry: "unconfirmed" })
    )
    // The fusion run replaced the member's model turn on every channel.
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(runAndCaptureMock).not.toHaveBeenCalled()
    expect(pool.recordSuccess).toHaveBeenCalledWith("tm1")
    expect(runAgentsWorkflowsFusionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "cascade",
        origin: "agent",
        featureId: "teammate:tm1",
        hasFusionAncestor: false,
      })
    )
    // D21: the member is a child of the team run's one budget authority.
    expect(governor.children()).toEqual([
      expect.objectContaining({ childRunId: "run1:tm1:t1", usedTokens: 120, attempts: 1 }),
    ])
  })

  it("binds a delegate member's Fusion approval to the dispatch that raised it", async () => {
    mockCurrentDispatch()
    const { createRunInterrupt } = await import("@/lib/execution/run-control")
    const { getExecutionRun } = await import("@/lib/db/execution-runs")
    ;(getExecutionRun as jest.Mock).mockResolvedValue({
      id: "execution:team:run1",
      status: "running",
    })
    ;(createRunInterrupt as jest.Mock).mockResolvedValue(undefined)
    const dispatch = await beginDurableDispatchMock()
    beginDurableDispatchMock.mockResolvedValue({ ...dispatch, dispatchEpoch: 7 })
    isTauriMock.mockReturnValue(true)
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    runAgentsWorkflowsFusionMock.mockImplementationOnce(async (_input, deps) => {
      await deps.approvals.raise({
        parentExecutionRunId: "execution:team:run1",
        fusionRunId: "fusion-child",
        approval: {
          approvalId: "fusion-approval",
          kind: "scope_expansion",
          requestDigest: "digest",
          revision: "r1",
          logicalStepId: "step",
          summary: {},
        },
        projectId: null,
        expiresAt: Date.now() + 60_000,
      })
      return answered
    })
    const { ctx } = makeCtx(makeTeammate({ config: { fusionAction: "delegate" } }))
    ctx.team.projectId = "project1"
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })
    expect(createRunInterrupt).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "fusion_approval",
        childRunId: "current-child",
        dispatchEpoch: 7,
      })
    )
  })

  it("[ACC:OFF-AGENTS] runs a chosen mode while only the Agents ledger is off: a chosen mode is explicit work", async () => {
    // The default fixture: Router + Fusion on, its ordinary-traffic surface off.
    runAgentsWorkflowsFusionMock.mockResolvedValue(answered)
    const { ctx } = makeCtx(makeTeammate({ config: { fusionAction: "cascade" } }))

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(result.text).toBe("the member's checked answer")
    expect(runAgentsWorkflowsFusionMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "cascade" })
    )
    expect(executeAgentMock).not.toHaveBeenCalled()
  })

  it("leaves the member on its ordinary channel while Router + Fusion is off", async () => {
    fusionSettings = { routerFusion: { enabled: false, surfaces: { agentsWorkflows: true } } }
    executeAgentMock.mockResolvedValue({ text: "the answer" })
    const { ctx } = makeCtx(makeTeammate({ config: { fusionAction: "cascade" } }))

    const result = await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(result.channel).toBe("text")
    expect(result.text).toBe("the answer")
    expect(runAgentsWorkflowsFusionMock).not.toHaveBeenCalled()
  })

  it("[ACC:OFF-AGENTS] a member on auto never reaches Router + Fusion even with the surface on", async () => {
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    executeAgentMock.mockResolvedValue({ text: "the answer" })
    const { ctx } = makeCtx(makeTeammate())

    await dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })

    expect(runAgentsWorkflowsFusionMock).not.toHaveBeenCalled()
    expect(executeAgentMock).toHaveBeenCalledTimes(1)
  })

  it("fails the dispatch when the chosen mode is refused, instead of degrading to a plain turn", async () => {
    fusionSettings = { routerFusion: { enabled: true, surfaces: { agentsWorkflows: true } } }
    runAgentsWorkflowsFusionMock.mockResolvedValue({
      kind: "refused",
      code: "ROUTE_NO_SOLUTION",
      reasons: ["cascade_verify:FUSION_RECURSION"],
    })
    const { ctx, pool } = makeCtx(makeTeammate({ config: { fusionAction: "cascade" } }))

    await expect(dispatchTeammate(ctx, { taskId: "t1", prompt: "do it" })).rejects.toMatchObject({
      code: "ROUTE_NO_SOLUTION",
    })
    expect(executeAgentMock).not.toHaveBeenCalled()
    expect(pool.recordFailure).toHaveBeenCalled()
  })
})

it("delivers agent steps independently of progress-panel rendering", async () => {
  hookFns.hasAnyHook.mockReturnValue(true)
  isTauriMock.mockReturnValue(true)
  createSessionMock.mockResolvedValue({ id: "sess1" })
  getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
  runAndCaptureMock.mockImplementation(
    async (_id: string, _p: string, _o: unknown, cap: { onEvent?: (e: unknown) => void }) => {
      cap.onEvent?.({ type: "tool-call", toolName: "Bash", input: { command: "pwd" } })
      cap.onEvent?.({ type: "text-delta", delta: "done" })
      return { text: "done" }
    }
  )
  try {
    const { ctx } = makeCtx(makeTeammate(), { streamProgress: false })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })
    expect(hookFns.dispatchOnAgentStep).toHaveBeenNthCalledWith(1, "tm1", {
      stepNumber: 1,
      type: "tool_call",
      tool: "Bash",
      toolArgs: { command: "pwd" },
    })
    expect(hookFns.dispatchOnAgentStep).toHaveBeenNthCalledWith(2, "tm1", {
      stepNumber: 2,
      type: "response",
      content: "done",
    })
  } finally {
    hookFns.hasAnyHook.mockReturnValue(false)
  }
})

it.each(["codex", "claude-code"])(
  "%s teammate pre-approvals do not create native tool caps",
  async (runtime) => {
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    externalExecuteMock.mockResolvedValue({ success: true, finalResponse: "ok" })
    const { ctx } = makeCtx(
      makeTeammate({ config: { runtime: runtime as "codex", tools: ["Bash(git add:*)"] } })
    )
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "go" })
    const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
    const admission = jest.mocked(startToolExecutionRun).mock.calls.at(-1)![1]
    expect(admission?.authority?.tools?.allow).toBeUndefined()
    expect(externalExecuteMock).toHaveBeenCalled()
  }
)

// ADR-0269 §4: a teammate of a run a person named starts its sandbox in that
// person's band; a teammate of derived work holds nothing.
describe("dispatchTeammate — whose run it is", () => {
  const externalTurnOrigins = async (executionOrigin?: "person") => {
    const { spawnOriginFor } = await import("@/lib/sandbox/spawn-placement-registry")
    isTauriMock.mockReturnValue(true)
    resolveExternalMock.mockResolvedValue("agent-1")
    const seen: string[] = []
    placeDispatchedAgentMock.mockImplementationOnce(async () => {
      seen.push(spawnOriginFor("agent-1"))
    })
    externalExecuteMock.mockImplementationOnce(async () => {
      seen.push(spawnOriginFor("agent-1"))
      return { success: true, finalResponse: "ok" }
    })
    const { ctx } = makeCtx(makeTeammate({ config: { runtime: "codex" } }))
    if (executionOrigin) Object.assign(ctx, { executionOrigin })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "x" })
    return { seen, after: spawnOriginFor("agent-1") }
  }

  it("holds an external teammate's agent as the person's while its turn runs", async () => {
    await expect(externalTurnOrigins("person")).resolves.toEqual({
      seen: ["person", "person"],
      after: "derived",
    })
  })

  it("holds nothing for a teammate of derived work", async () => {
    await expect(externalTurnOrigins()).resolves.toEqual({
      seen: ["derived", "derived"],
      after: "derived",
    })
  })

  it("hands a Host-run capture the run's origin, and none for derived work", async () => {
    isTauriMock.mockReturnValue(true)
    createSessionMock.mockResolvedValue({ id: "sess1" })
    getSessionMock.mockResolvedValue({ id: "sess1", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "done" })
    const { ctx } = makeCtx(makeTeammate())
    Object.assign(ctx, { executionOrigin: "person" })
    await dispatchTeammate(ctx, { taskId: "t1", prompt: "edit" })
    expect(runAndCaptureMock.mock.calls.at(-1)?.[3]).toHaveProperty("executionOrigin", "person")

    runAndCaptureMock.mockClear()
    const { ctx: derived } = makeCtx(makeTeammate())
    await dispatchTeammate(derived, { taskId: "t1", prompt: "edit" })
    expect(runAndCaptureMock.mock.calls.at(-1)?.[3]).not.toHaveProperty("executionOrigin")
  })
})

describe("dispatchTeammate — a run in a lightweight SSH workspace (ADR-0082, 2026-12-17)", () => {
  const BINDING = { kind: "ssh" as const, profileId: "box", remoteRoot: "/srv/app" }
  const WORKTREE = "/srv/app/.git/cognia-worktrees/run1/w1/task-1"

  function sshCtx(teammate = makeTeammate()) {
    const recordChildResult = jest.fn()
    const settle = jest.fn(async (_state?: string) => [])
    const openChild = jest.fn(async () => ({
      childRunId: "child-1",
      executionRoot: WORKTREE,
      branch: "cognia/squad/run1/w1/task-1",
      state: "running" as const,
      openedAt: 1,
      settle,
    }))
    const { ctx, pool, storeWriter } = makeCtx(teammate, {
      repositories: [{ id: "primary", role: "primary", path: "/srv/app", writable: true }],
    })
    Object.assign(ctx, {
      remoteWorkspace: { binding: BINDING },
      workspaceController: { recordChildResult },
      durableEnvironment: {
        adapter: {
          openChild,
          collectEvidence: jest.fn(async () => []),
          dispose: jest.fn(async () => undefined),
        },
        profile: { id: "env-v1" },
        preparedByRepository: new Map([["primary", { executionRoot: "/srv/app" }]]),
      },
    })
    return { ctx, pool, storeWriter, recordChildResult, settle, openChild }
  }

  function durable(over: Record<string, unknown> = {}) {
    const wait = jest.fn(async (..._args: unknown[]) => undefined)
    const fail = jest.fn(async (..._args: unknown[]) => undefined)
    beginDurableDispatchMock.mockResolvedValue({
      childRunId: "child-1",
      startLocalExecution: jest.fn(async () => {}),
      claimRemoteLease: (...args: unknown[]) => claimDispatchLeaseMock(...args),
      capture: jest.fn(),
      attachControl: jest.fn(),
      trackLocalStop: jest.fn(),
      bindLocalSidecarSession: jest.fn(async () => {}),
      attachEnvironment: jest.fn(),
      prepareTurnContext: jest.fn(async () => ""),
      setWorkspace: jest.fn(async () => undefined),
      run: (operation: () => Promise<unknown>) => operation(),
      complete: jest.fn(async () => undefined),
      fail,
      wait,
      ...over,
    })
    return { wait, fail }
  }

  it("binds the member's session to its worktree on the host, with no local directory", async () => {
    isTauriMock.mockReturnValue(true)
    durable()
    createSessionMock.mockImplementation(async (input: unknown) => ({
      id: "member-session",
      ...(input as object),
    }))
    getSessionMock.mockResolvedValue({ id: "member-session", kind: "team" })
    runAndCaptureMock.mockResolvedValue({ text: "done on the host" })
    const { ctx, recordChildResult, settle } = sshCtx()
    const result = await dispatchTeammate(ctx, {
      taskId: "task-1",
      prompt: "work",
      repositoryId: "primary",
    })
    expect(result.text).toBe("done on the host")
    const created = createSessionMock.mock.calls[0]![0] as Record<string, unknown>
    expect(created).not.toHaveProperty("workingDir")
    expect(created.executionContext).toMatchObject({
      location: "local",
      workspaceBinding: { kind: "ssh", profileId: "box", remoteRoot: WORKTREE },
      projectRoot: "",
    })
    expect(settle).toHaveBeenCalledWith("ready")
    // The reconcile integrates only what succeeded.
    expect(recordChildResult).toHaveBeenCalledWith("child-1", {
      ok: true,
      output: "done on the host",
    })
  })

  it("refuses a session that does not carry the worktree's binding", async () => {
    isTauriMock.mockReturnValue(true)
    durable()
    createSessionMock.mockResolvedValue({ id: "member-session" })
    const { ctx } = sshCtx()
    await expect(
      dispatchTeammate(ctx, { taskId: "task-1", prompt: "work", repositoryId: "primary" })
    ).rejects.toMatchObject({ code: "remote_workspace_inheritance_failed" })
    expect(runAndCaptureMock).not.toHaveBeenCalled()
  })

  it.each([
    ["an external CLI agent", { runtime: "codex" }, "external_agent"],
    ["a Router + Fusion member", { fusionAction: "fuse" }, "member_fusion"],
  ])("refuses %s, which cannot follow the run to the host", async (_label, config, capability) => {
    isTauriMock.mockReturnValue(true)
    durable()
    if ("runtime" in config) resolveExternalMock.mockResolvedValue("agent-1")
    const { ctx, openChild } = sshCtx(makeTeammate({ config: config as never }))
    await expect(
      dispatchTeammate(ctx, { taskId: "task-1", prompt: "work", repositoryId: "primary" })
    ).rejects.toMatchObject({ code: "ssh_squad_member_unsupported", capability })
    // Refused before any attempt starts: no worktree is cut, nothing runs.
    expect(beginDurableDispatchMock).not.toHaveBeenCalled()
    expect(openChild).not.toHaveBeenCalled()
    expect(externalExecuteMock).not.toHaveBeenCalled()
    expect(runAgentsWorkflowsFusionMock).not.toHaveBeenCalled()
  })

  it.each([
    ["ssh_workspace_unreachable", "ssh_host_unreachable"],
    ["ssh_workspace_host_unverified", "ssh_host_unverified"],
    ["lightweight_ssh_workspace_untrusted", "ssh_workspace_untrusted"],
  ])(
    "parks the run when the host fails with %s, keeping the child for the resume",
    async (code, reason) => {
      isTauriMock.mockReturnValue(true)
      const { wait, fail } = durable()
      createSessionMock.mockImplementation(async (input: unknown) => ({
        id: "member-session",
        ...(input as object),
      }))
      getSessionMock.mockResolvedValue({ id: "member-session", kind: "team" })
      runAndCaptureMock.mockRejectedValue(
        new Error("turn failed", { cause: Object.assign(new Error("host"), { code }) })
      )
      const { ctx, pool, storeWriter, recordChildResult, settle } = sshCtx()
      await expect(
        dispatchTeammate(ctx, {
          taskId: "task-1",
          prompt: "work",
          repositoryId: "primary",
          recordToStore: true,
        })
      ).rejects.toThrow("turn failed")
      expect(wait).toHaveBeenCalledWith(reason)
      expect(fail).not.toHaveBeenCalled()
      expect(parkSquadRecoveryMock).toHaveBeenCalledWith("run1", "team1", reason)
      // Waiting is not the member's failure.
      expect(pool.recordFailure).not.toHaveBeenCalled()
      expect(recordChildResult).not.toHaveBeenCalled()
      expect(storeWriter.setTaskStatus).not.toHaveBeenCalledWith(
        "team1",
        "task-1",
        "failed",
        expect.anything()
      )
      // The worktree keeps the turn's edits uncommitted.
      expect(settle).toHaveBeenCalledWith("failed")
    }
  )

  it("fails an ordinary error of the member's own as before", async () => {
    isTauriMock.mockReturnValue(true)
    const { wait, fail } = durable()
    createSessionMock.mockImplementation(async (input: unknown) => ({
      id: "member-session",
      ...(input as object),
    }))
    getSessionMock.mockResolvedValue({ id: "member-session", kind: "team" })
    runAndCaptureMock.mockRejectedValue(new Error("model refused"))
    const { ctx, pool, recordChildResult } = sshCtx()
    await expect(
      dispatchTeammate(ctx, { taskId: "task-1", prompt: "work", repositoryId: "primary" })
    ).rejects.toThrow("model refused")
    expect(fail).toHaveBeenCalled()
    expect(wait).not.toHaveBeenCalled()
    expect(parkSquadRecoveryMock).not.toHaveBeenCalled()
    expect(pool.recordFailure).toHaveBeenCalled()
    expect(recordChildResult).toHaveBeenCalledWith("child-1", { ok: false })
  })
})
