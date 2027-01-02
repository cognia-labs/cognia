/**
 * PluginManager Tests
 */

const mockMeasurePlugin = jest.fn()
jest.mock("@/lib/perf/perf-marker", () => ({
  ...jest.requireActual("@/lib/perf/perf-marker"),
  measureRange: (...args: unknown[]) => mockMeasurePlugin(...args),
}))

const mockActivationTriggerStop = jest.fn()
const mockActivationTriggerInstall = jest.fn<() => void, unknown[]>(() => mockActivationTriggerStop)
jest.mock("@/lib/plugin/vscode-shim/activation-triggers", () => ({
  createVscodeActivationTriggerDependencies: () => ({}),
  installVscodeActivationTriggers: (...args: unknown[]) => mockActivationTriggerInstall(...args),
}))
const mockWebviewRestorationStop = jest.fn()
const mockWebviewRestorationInstall = jest.fn<() => void, unknown[]>(
  () => mockWebviewRestorationStop
)
jest.mock("@/lib/plugin/vscode-shim/webview-restoration", () => ({
  createWebviewRestorationDependencies: (input: unknown) => input,
  installVscodeWebviewRestoration: (...args: unknown[]) => mockWebviewRestorationInstall(...args),
}))

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import "fake-indexeddb/auto"
import type { Transaction } from "dexie"
import { __setPluginSecurityPostureForTesting } from "@/lib/plugin/security/security-posture"
import { PLUGIN_ENABLE_FAILED_EVENT, PLUGIN_ERROR_EVENT } from "@/lib/plugin/error-bus"
import type { PluginCapabilitiesAPI } from "@/lib/plugin/api/capabilities-api"
import { __resetPersistentProcessSupportForTesting } from "@/lib/plugin/persistent-processes/client"
import {
  __resetPersistentProcessStoreForTesting,
  noteProcessRecord,
} from "@/lib/plugin/persistent-processes/store"
import { processRecord } from "@/lib/plugin/persistent-processes/test-record"

jest.mock("@/lib/db/characters", () => ({
  ...jest.requireActual("@/lib/db/characters"),
  resolveCharacterById: jest.fn(),
  updateCharacter: jest.fn(),
}))

jest.mock("@/lib/db/schema", () => {
  // Read the actual module lazily: `schema.ts` is still initializing when this
  // factory runs inside its import cycle (schema → capture middleware →
  // settings → schema), so spreading it would touch `CURRENT_SCHEMA` early.
  const actual = jest.requireActual("@/lib/db/schema")
  const getDb = jest.fn((...args: unknown[]) => actual.getDb(...args))
  return new Proxy(actual, {
    get: (target, key) => (key === "getDb" ? getDb : Reflect.get(target, key)),
  })
})

const builtinAssetFetcher: typeof fetch = async (input) => {
  const bytes = await readFile(join(process.cwd(), "public", String(input)))
  return new Response(new Uint8Array(bytes))
}

import { invoke } from "@tauri-apps/api/core"
import { callWasmExport, getWasmRuntimeGeneration, updateWasmPluginConfig } from "./wasm-loader"
import {
  __resetWasmLogBufferForTesting,
  getWasmLogs,
  ingestWasmLogRecord,
} from "@/lib/plugin/wasm-bridge/log-buffer"

jest.mock("./wasm-loader", () => ({
  ...jest.requireActual("./wasm-loader"),
  updateWasmPluginConfig: jest.fn().mockResolvedValue(undefined),
  callWasmExport: jest.fn(jest.requireActual("./wasm-loader").callWasmExport),
  getWasmRuntimeGeneration: jest.fn(jest.requireActual("./wasm-loader").getWasmRuntimeGeneration),
}))
import {
  PluginManager,
  PluginEnableError,
  PluginDependencyError,
  PluginDependencyInUseError,
  PluginFrontendTrustError,
  PythonRuntimeDisabledError,
  resolveGovernanceMode,
  createPluginManager,
  getPluginManager,
  initializePluginManager,
  disposePluginManager,
  __resetPluginManagerForTesting,
  shouldEnablePluginDebug,
  toClonableManifest,
} from "./manager"
import {
  getPluginPointDiagnostics,
  subscribePluginPointDiagnostics,
  __resetDiagnosticsStoreForTesting,
} from "@/lib/plugin/contracts/diagnostics-store"
import type {
  Plugin,
  PluginContext,
  PluginManifest,
} from "@cognia/plugin-contract/types/plugin/index"
import type { ActivationMark, StartupDecision } from "@cognia/logging/startup-policy"
import { PluginServiceRegistry } from "./service-registry"
import { PluginStartupHeldError } from "./startup-admission"
import { evaluatePluginBundle } from "./evaluate-plugin-bundle"
import { getPluginSignatureVerifier } from "@/lib/plugin/security/signature"
import {
  forgetPermissionDecisions,
  loadPermissionDecisions,
  restorePermissionDecisions,
  snapshotPermissionDecisions,
} from "@/lib/plugin/security/permission-decisions"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { startPluginTelemetry, stopPluginTelemetry } from "@/lib/plugin/telemetry/recorder"
import {
  startPluginAuditLogPersistence,
  stopPluginAuditLogPersistence,
} from "@/lib/plugin/security/audit-log-store"
import {
  initializePluginPermissions,
  revokePluginPermissions,
} from "@/lib/plugin/api/permission-api"
import { createAuthAPI } from "@/lib/plugin/api/auth-api"
import {
  __resetAuthRegistryForTesting,
  claimAuthProviderOwnership,
  setAuthProviderOwnershipStore,
} from "@/lib/plugin/auth/auth-provider-registry"
import { getMessageBus, SystemEvents, resetMessageBus } from "@/lib/plugin/messaging/message-bus"
import { getPluginIPC, resetPluginIPC } from "@/lib/plugin/messaging/ipc"
import {
  createExtensionAPI,
  getPluginExtensionRegistrationCount,
  clearPluginExtensions,
} from "@/lib/plugin/api/extension-api"
import { canUseTauriInvoke, isTauri } from "@/lib/native/utils"
import {
  listPluginWallpapers,
  __resetPluginWallpapersForTesting,
} from "@/lib/plugin/bridge/wallpaper-bridge"
import { listThemePacks, __resetThemePackRegistryForTesting } from "@/lib/theme/theme-pack-registry"
import {
  __resetCharacterPacksForTesting,
  getPackWarnings,
  registerCharacterPack,
} from "@/lib/plugin/registries/character-pack-registry"
import { __resetSkillsForTesting, registerSkill } from "@/lib/plugin/registries/skill-registry"
import { __resetPluginActivationProgressStoreForTesting } from "@/stores/plugin-runtime/plugin-activation-progress-store"
import {
  __resetPythonInterpreterReportStoreForTesting,
  usePythonInterpreterReportStore,
} from "@/stores/plugin-runtime/python-interpreter-report-store"
import {
  __resetPythonReadinessStoreForTesting,
  recordPythonReadiness,
  usePythonReadinessStore,
} from "@/stores/plugin-runtime/python-readiness-store"
import { PythonDependenciesNotReadyError } from "@/lib/plugin/python/dependencies-not-ready"
import { PluginActivationConflictError, PluginLifecycleCoordinator } from "./lifecycle-coordinator"
import { InMemoryPluginLifecycleStateAdapter, type PluginDirtyDiagnostic } from "./lifecycle-state"
import { packageOwnerOf, replacePluginPackages } from "@/lib/plugin/lifecycle/replace-package"
import {
  __resetPythonLogBufferForTesting,
  clearPythonLogs,
  getPythonLogs,
  pythonLogGenerationOf,
} from "@/lib/plugin/python/log-buffer"
import { loggers } from "@/lib/plugin/core/logger"
import { getConnectionManager } from "@/lib/plugin/auth/connection-manager"
import {
  hostCommandExecution,
  pluginExecutionContext,
  withHostCommandExecution,
  withPluginExecutionContext,
} from "./invocation-identity"

const mockTransportCall = jest.fn()
const mockTransportSubscribe = jest.fn()

jest.mock("@/lib/db/integrations", () => ({
  ...jest.requireActual("@/lib/db/integrations"),
  cancelIntegrationActionJobsByPlugin: jest.fn(async () => undefined),
}))

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}))

jest.mock("@/lib/tauri/transport-instance", () => ({
  transport: {
    call: (...args: Parameters<typeof mockTransportCall>) => mockTransportCall(...args),
    subscribe: (...args: Parameters<typeof mockTransportSubscribe>) =>
      mockTransportSubscribe(...args),
  },
}))

jest.mock("@/stores/plugin-runtime", () => ({
  usePluginStore: {
    setState: jest.fn(),
    getState: jest.fn(),
  },
}))

jest.mock("@/lib/plugin/security/signature", () => ({
  getPluginSignatureVerifier: jest.fn(),
}))

// Partial mock: keep the pure `isInherentlyTrustedFrontendSource` real, but
// stub the localStorage-backed read/write (this suite runs in the node env
// where `window` is undefined, so the real readPolicy always returns
// DEFAULT_POLICY and per-test trust grants would be impossible).
jest.mock("@/lib/plugin/core/plugins-policy-storage", () => {
  const actual = jest.requireActual("@/lib/plugin/core/plugins-policy-storage")
  return {
    ...actual,
    readPolicy: jest.fn(() => actual.DEFAULT_POLICY),
    writeFrontendTrust: jest.fn(),
  }
})

jest.mock("@/lib/plugin/security/permission-guard", () => ({
  expandLegacyPermissions: jest.requireActual("@/lib/plugin/security/permission-guard")
    .expandLegacyPermissions,
  getPermissionGuard: jest.fn(),
  createGuardedAPI: jest.fn((_pluginId, api) => api),
}))
// Telemetry and the persisted audit log write to the account database; the
// manager only starts and stops them.
jest.mock("@/lib/plugin/telemetry/recorder", () => ({
  getPluginTelemetryGeneration: () => 0,
  startPluginTelemetry: jest.fn(),
  stopPluginTelemetry: jest.fn(async () => undefined),
  recordPluginTelemetry: jest.fn(),
}))
jest.mock("@/lib/plugin/security/audit-log-store", () => ({
  startPluginAuditLogPersistence: jest.fn(),
  stopPluginAuditLogPersistence: jest.fn(async () => undefined),
}))
// Saved permission decisions live in the account database; the stubbed guard
// has no durable layer, so the manager's reads and writes are stubbed too.
jest.mock("@/lib/plugin/security/permission-decisions", () => ({
  loadPermissionDecisions: jest.fn(async () => ({ revoked: new Set(), tiers: new Map() })),
  snapshotPermissionDecisions: jest.fn(async () => []),
  restorePermissionDecisions: jest.fn(async () => undefined),
  forgetPermissionDecisions: jest.fn(async () => undefined),
}))

// Inline-factory mock (avoids the outer-const TDZ trap): the broker singleton
// is closed over so `getPluginConsentBroker()` always returns the same stub,
// and `clearSessionGrantsForPlugin` is a stable spy across the suite.
jest.mock("@/lib/plugin/security/consent-broker", () => {
  const broker = { clearSessionGrantsForPlugin: jest.fn() }
  return { getPluginConsentBroker: () => broker }
})

jest.mock("@/lib/native/utils", () => ({
  canUseTauriInvoke: jest.fn(() => true),
  // ADR-0026 §5 §C — `createCapabilitiesAPI()` (mounted on every full
  // plugin context) reads `isTauri()` from this module. Mock it here so
  // the plugin lifecycle tests don't crash with "isTauri is not a
  // function" when instantiating the context.
  isTauri: jest.fn(() => false),
}))

jest.mock("@/lib/slash-commands/registry", () => ({
  ...jest.requireActual("@/lib/slash-commands/registry"),
  getSlashCommand: jest.fn(),
  registerSlashCommand: jest.fn(),
  unregisterSlashCommand: jest.fn(),
}))

jest.mock("@/lib/context-workbench/panel-registry", () => ({
  contextPanelRegistry: {
    register: jest.fn(() => () => {}),
    unregisterPlugin: jest.fn(),
    refresh: jest.fn(),
  },
}))

// IndexedDB isn't available in this unit-test environment; the bridge would
// throw DatabaseClosedError on `applyPluginTables` / `removePluginTables`,
// blowing up uninstallPlugin's cleanup path before the assertions run.
jest.mock("@/lib/plugin/dexie/bridge", () => ({
  applyPluginTables: jest.fn(async () => undefined),
  settlePluginTables: jest.fn(async () => undefined),
  removePluginTables: jest.fn(async () => undefined),
  restorePluginTables: jest.fn(async () => [] as string[]),
}))

// Undoing an interrupted update's data migration (ADR-0258); covered against a
// real database in `lib/plugin/dexie/data-rollback.test.ts`.
jest.mock("@/lib/plugin/dexie/data-rollback", () => ({
  restoreDataTakenSince: jest.fn(async () => "not-needed"),
  assertPackageReadsPluginData: jest.fn(async () => undefined),
}))

// The Dexie-backed plugin row CRUD has no IndexedDB in this unit env; stub it so
// the install/update lifecycle tracking (getPlugin/updatePlugin) is observable
// without a real database.
jest.mock("./mirrored-client", () => ({
  ...jest.requireActual("./mirrored-client"),
  isMirroredPluginClient: jest.fn(jest.requireActual("./mirrored-client").isMirroredPluginClient),
}))

jest.mock("@/lib/db/plugins", () => ({
  listPlugins: jest.fn(async () => []),
  getPlugin: jest.fn(async () => undefined),
  deletePlugin: jest.fn(async () => undefined),
  updatePlugin: jest.fn(async () => undefined),
  upsertPlugin: jest.fn(async () => undefined),
  upsertPlugins: jest.fn(async () => []),
  getPythonHostSettings: jest.fn(async () => undefined),
  setPythonHostSettings: jest.fn(async () => undefined),
  setPluginEnabled: jest.fn(async () => undefined),
}))

const PINNED_SHA = "0123456789abcdef0123456789abcdef01234567"
jest.mock("@/lib/db/plugin-install-origins", () => ({
  putInstallOrigin: jest.fn(async () => undefined),
  getInstallOrigin: jest.fn(async () => undefined),
}))
jest.mock("@/lib/plugin/package/github-source", () => ({
  ...jest.requireActual("@/lib/plugin/package/github-source"),
  resolveGithubCommit: jest.fn(async (ref: { ref?: string }) => ({
    ...ref,
    ref: "0123456789abcdef0123456789abcdef01234567",
  })),
}))

const mockDevMode = { active: false }
jest.mock("@/lib/plugin/ide/dev-mode", () => ({
  isDevModeActive: () => mockDevMode.active,
  isPluginSimulated: () => false,
  simulatedDecision: () => undefined,
}))
const mockProxies = {
  prepareManagedIdeProxy: jest.fn(async () => null),
  activateTemporaryManagedIdeProxy: jest.fn(async () => null),
}
jest.mock("@/lib/plugin/ide/proxy-manager", () => mockProxies)
jest.mock("@/lib/plugin/security/wasm-grant", () => {
  const reconcileWasmGrantLedgerWithManifest = jest.fn(
    async (_pluginId: string, preopens: string[]) => ({
      allowedPreopens: [...preopens],
      deniedLedgerPreopens: [],
      ungrantedManifestPreopens: [],
    })
  )
  return {
    applyWasmCapabilityGrant: jest.fn(
      async (decision: { grantedPermissions?: string[]; grantedPreopens?: string[] }) => ({
        permissions: decision.grantedPermissions ?? [],
        preopens: decision.grantedPreopens ?? [],
      })
    ),
    clearWasmCapabilityGrant: jest.fn(async () => undefined),
    getGrantedPreopens: jest.fn(async () => []),
    reconcileWasmGrantLedgerWithManifest,
    manifestWithGrantedPreopens: jest.fn(
      async (manifest: { id: string; wasm?: { fs?: { preopens?: string[] } } }) => {
        const reconciliation = await reconcileWasmGrantLedgerWithManifest(
          manifest.id,
          manifest.wasm?.fs?.preopens ?? []
        )
        return {
          manifest: manifest.wasm
            ? {
                ...manifest,
                wasm: {
                  ...manifest.wasm,
                  fs: { ...manifest.wasm.fs, preopens: reconciliation.allowedPreopens },
                },
              }
            : manifest,
          reconciliation,
        }
      }
    ),
  }
})

import { usePluginStore } from "@/stores/plugin-runtime"
import {
  __resetPluginConfigReferencesForTesting,
  __setPluginConfigReferenceBackendsForTesting,
  refreshPluginConfigEnvironment,
  type PluginConfigSecretBackend,
} from "@/lib/plugin/core/config-references"
import {
  __resetPluginUserOverridesForTesting,
  getCachedPluginUserOverrides,
  loadPluginUserOverrides,
} from "@/lib/plugin/core/plugin-user-overrides"
import { subscribeAnyPluginConfigChange } from "@/lib/plugin/api/config-api"
import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import {
  DEFAULT_POLICY,
  readPolicy,
  writeFrontendTrust,
} from "@/lib/plugin/core/plugins-policy-storage"
import {
  getPlugin,
  setPluginEnabled,
  updatePlugin,
  upsertPlugin,
  upsertPlugins,
} from "@/lib/db/plugins"
import { getPluginLifecycleHooks } from "@/lib/plugin/messaging/hooks-system"
import { getPluginConsentBroker } from "@/lib/plugin/security/consent-broker"
import {
  applyWasmCapabilityGrant,
  clearWasmCapabilityGrant,
  reconcileWasmGrantLedgerWithManifest,
} from "@/lib/plugin/security/wasm-grant"
import {
  getSlashCommand,
  registerSlashCommand,
  unregisterSlashCommand,
} from "@/lib/slash-commands/registry"
import { __resetRegistryForTesting } from "@/lib/plugin/resilience/breaker-registry"
import { MODULE_BRIDGE_CAPABILITIES } from "@/lib/plugin/contracts/module-bridge-map"
import {
  __resetResilienceTelemetryForTesting,
  getRecentActivationFailures,
} from "@/lib/plugin/core/resilience-telemetry"

describe("PluginManager", () => {
  const mockInvoke = invoke as jest.MockedFunction<typeof invoke>
  const mockGetState = usePluginStore.getState as unknown as jest.Mock
  const mockVerifier = {
    clearCache: jest.fn(),
    verify: jest.fn(),
    readVscodeExtensionReceipt: jest.fn(async () => null as { verifiedVia: string } | null),
    getConfig: jest.fn().mockReturnValue({
      requireSignatures: false,
      allowUntrusted: true,
    }),
  }
  const mockGuard = {
    registerPlugin: jest.fn(),
    unregisterPlugin: jest.fn(),
    revokeAll: jest.fn(),
    resetRevocations: jest.fn(),
    isRevoked: jest.fn((_id: string, _perm: string) => false),
    check: jest.fn((_id: string, _perm: string) => false),
    grant: jest.fn(),
    revoke: jest.fn(),
    getPluginPermissions: jest.fn(() => [] as string[]),
    // Used by the manifest→ledger mirror to decide silent vs confirm tier.
    getTier: jest.fn((_id: string, _perm: string) => "silent" as string),
    getDurableDecisions: jest.fn(
      (_id: string) => undefined as { revoked: Set<string>; tiers: Map<string, string> } | undefined
    ),
    isPostureConfirmed: jest.fn((_id: string, _perm: string) => false),
  }
  const mockGetSlashCommand = getSlashCommand as jest.MockedFunction<typeof getSlashCommand>
  const mockRegisterSlashCommand = registerSlashCommand as jest.MockedFunction<
    typeof registerSlashCommand
  >
  const mockUnregisterSlashCommand = unregisterSlashCommand as jest.MockedFunction<
    typeof unregisterSlashCommand
  >
  const mockCanUseTauriInvoke = canUseTauriInvoke as jest.MockedFunction<typeof canUseTauriInvoke>
  const mockApplyWasmCapabilityGrant = applyWasmCapabilityGrant as jest.MockedFunction<
    typeof applyWasmCapabilityGrant
  >
  const mockClearWasmCapabilityGrant = clearWasmCapabilityGrant as jest.MockedFunction<
    typeof clearWasmCapabilityGrant
  >
  const mockReconcileWasmGrantLedgerWithManifest =
    reconcileWasmGrantLedgerWithManifest as jest.MockedFunction<
      typeof reconcileWasmGrantLedgerWithManifest
    >

  const createManifest = (id: string): PluginManifest => ({
    id,
    name: `Plugin ${id}`,
    version: "1.0.0",
    description: "Test plugin",
    type: "frontend",
    capabilities: ["tools"],
    main: "index.ts",
  })

  it("uses canonical Developer Mode for local debug instrumentation", () => {
    const localPlugin = {
      source: "local" as const,
      config: {},
    }
    const builtinPlugin = {
      source: "builtin" as const,
      config: {},
    }

    expect(shouldEnablePluginDebug(localPlugin, true)).toBe(true)
    expect(shouldEnablePluginDebug(localPlugin, false)).toBe(false)
    expect(shouldEnablePluginDebug(builtinPlugin, true)).toBe(false)
    expect(shouldEnablePluginDebug({ ...builtinPlugin, config: { debug: true } }, false)).toBe(true)
  })

  let releaseDbRuntime: () => void
  beforeAll(() => {
    releaseDbRuntime = jest.requireActual("@/lib/db/schema").__enableDbRuntimeForTesting()
  })
  afterAll(async () => {
    await jest.requireActual("@/lib/db/schema").getDb().delete()
    releaseDbRuntime()
  })

  beforeEach(() => {
    jest
      .requireMock("@/lib/db/plugin-install-origins")
      .getInstallOrigin.mockReset()
      .mockResolvedValue(undefined)
    mockInvoke.mockReset()
    mockTransportCall.mockReset()
    mockTransportSubscribe.mockReset()
    delete (globalThis as Record<string, unknown>).__COGNIA_HEADLESS__
    mockGetState.mockReset()
    mockVerifier.verify.mockReset()
    mockVerifier.verify.mockResolvedValue({ valid: true })
    mockGuard.registerPlugin.mockReset()
    mockGuard.unregisterPlugin.mockReset()
    mockGuard.revokeAll.mockReset()
    mockGuard.getTier.mockReset()
    mockGuard.getTier.mockReturnValue("silent")
    mockGuard.isRevoked.mockReset().mockReturnValue(false)
    mockGuard.getDurableDecisions.mockReset().mockReturnValue(undefined)
    mockGuard.isPostureConfirmed.mockReset().mockReturnValue(false)
    mockGetSlashCommand.mockReset()
    mockGetSlashCommand.mockReturnValue(undefined)
    mockRegisterSlashCommand.mockReset()
    mockUnregisterSlashCommand.mockReset()
    mockCanUseTauriInvoke.mockReset()
    mockCanUseTauriInvoke.mockReturnValue(true)
    ;(getPlugin as jest.Mock).mockReset().mockResolvedValue(undefined)
    ;(upsertPlugin as jest.Mock).mockReset().mockResolvedValue(undefined)
    ;(upsertPlugins as jest.Mock).mockReset().mockResolvedValue([])
    mockApplyWasmCapabilityGrant.mockClear()
    mockClearWasmCapabilityGrant.mockClear()
    mockReconcileWasmGrantLedgerWithManifest.mockClear()
    ;(getPluginConsentBroker().clearSessionGrantsForPlugin as jest.Mock).mockClear()
    ;(getPluginSignatureVerifier as jest.Mock).mockReturnValue(mockVerifier)
    ;(getPermissionGuard as jest.Mock).mockReturnValue(mockGuard)
    clearPluginExtensions("rollback-plugin")
    __resetCharacterPacksForTesting()
    __resetSkillsForTesting()
  })

  afterEach(() => {
    __resetPluginActivationProgressStoreForTesting()
  })

  describe("syncBackendStatus", () => {
    type WithSync = { syncBackendStatus: (id: string, status: string) => Promise<void> }

    it("dispatches the plugin_set_status status-ledger command (not plugin_set_state)", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      mockInvoke.mockResolvedValue(undefined)
      await (manager as unknown as WithSync).syncBackendStatus("p1", "enabled")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_set_status", {
        pluginId: "p1",
        status: "enabled",
      })
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_set_state", expect.anything())
    })

    it("does not throw when the backend invoke rejects (records a silent failure)", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      mockInvoke.mockRejectedValue(new Error("backend down"))
      await expect(
        (manager as unknown as WithSync).syncBackendStatus("p1", "disabled")
      ).resolves.toBeUndefined()
    })

    it("routes every headless lifecycle call through the injected host invoker", async () => {
      ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
      mockCanUseTauriInvoke.mockReturnValue(false)
      const hostInvoker = jest.fn(async (command: string) => {
        if (command === "plugin_python_runtime_info") {
          return {
            available: true,
            version: "3.12.4",
            plugin_count: 0,
            lazy_hosts: 0,
            total_calls: 0,
            total_execution_time_ms: 0,
            failed_calls: 0,
          }
        }
        return undefined
      })
      const unsubscribe = jest.fn()
      const hostSubscriber = jest.fn((_event: string, _handler: unknown) => unsubscribe)
      const nodeHostSubscriber = <T>(event: string, handler: (payload: T) => void) =>
        hostSubscriber(event, handler)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        enablePython: true,
        runtimeProfile: "headless",
        nodeHostInvoker: hostInvoker as never,
        nodeHostSubscriber,
      })
      const internals = manager as unknown as {
        initializePythonRuntime: () => Promise<void>
        syncBackendStatus: (id: string, status: string) => Promise<void>
        syncShellAllowlistToHost: (id: string, commands: string[]) => Promise<void>
        syncNetworkAllowlistToHost: (id: string, domains: string[]) => Promise<void>
      }

      await internals.initializePythonRuntime()
      await internals.syncBackendStatus("p1", "enabled")
      await internals.syncShellAllowlistToHost("p1", ["git"])
      await internals.syncNetworkAllowlistToHost("p1", ["api.example.com"])

      expect(hostInvoker).toHaveBeenCalledWith("plugin_python_initialize", {
        pythonPath: undefined,
      })
      expect(hostInvoker).toHaveBeenCalledWith("plugin_python_runtime_info", {})
      expect(hostInvoker).toHaveBeenCalledWith("plugin_set_status", {
        pluginId: "p1",
        status: "enabled",
      })
      expect(hostInvoker).toHaveBeenCalledWith("plugin_set_shell_allowlist", {
        pluginId: "p1",
        commands: ["git"],
      })
      expect(hostInvoker).toHaveBeenCalledWith("plugin_set_network_allowlist", {
        pluginId: "p1",
        domains: ["api.example.com"],
        rules: [],
      })
      expect(hostSubscriber).toHaveBeenCalledWith("plugin:python", expect.any(Function))
      const onPythonEvent = hostSubscriber.mock.calls[0][1] as (event: {
        pluginId: string
        generation: string
        kind: string
        data: unknown
      }) => void
      clearPythonLogs("generation-event")
      onPythonEvent({
        pluginId: "generation-event",
        generation: "old-generation",
        kind: "log",
        data: "old",
      })
      ;(
        manager as unknown as {
          bindPythonGeneration: (pluginId: string, generation: string) => void
        }
      ).bindPythonGeneration("generation-event", "new-generation")
      onPythonEvent({
        pluginId: "generation-event",
        generation: "old-generation",
        kind: "log",
        data: "stale",
      })
      onPythonEvent({
        pluginId: "generation-event",
        generation: "new-generation",
        kind: "log",
        data: "current",
      })
      expect(getPythonLogs("generation-event").map((entry) => entry.data)).toEqual(["current"])
      expect(mockInvoke).not.toHaveBeenCalled()
      expect(mockTransportCall).not.toHaveBeenCalled()
    })
  })

  describe("installPluginFromGithub", () => {
    it("invokes plugin_install_from_github, registers via the shared tail, and returns the installed plugin", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = { ...p, status: "installed", installedAt: new Date() }
          }
        }),
      }
      mockGetState.mockReturnValue(store)

      const manifest = createManifest("gh-plugin")
      mockInvoke.mockResolvedValueOnce({
        manifest,
        path: "/plugins/gh-plugin",
        source: "git",
        installRootKind: "installed",
        readme: "# Demo",
        licenseText: "MIT",
        repo: "acme/gh",
        gitRef: PINNED_SHA,
        transactionId: "github-install-1",
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const generatedFiles = {
        "plugin.json": JSON.stringify(manifest),
        "dist/index.js": "module.exports = {}",
      }
      const plugin = await manager.installPluginFromGithub("acme/gh", "main", "sub", generatedFiles)

      // A branch is pinned to the commit it names before anything downloads.
      expect(
        jest.requireMock("@/lib/plugin/package/github-source").resolveGithubCommit
      ).toHaveBeenCalledWith({
        owner: "acme",
        repo: "gh",
        ref: "main",
        subdir: "sub",
      })
      expect(mockInvoke).toHaveBeenCalledWith("plugin_install_from_github", {
        repo: "acme/gh",
        gitRef: PINNED_SHA,
        subdir: "sub",
        generatedFiles,
        deferCommit: true,
      })
      expect(
        jest.requireMock("@/lib/db/plugin-install-origins").putInstallOrigin
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: "gh-plugin",
          origin: { kind: "github", owner: "acme", repo: "gh", subdir: "sub", commit: PINNED_SHA },
        })
      )
      expect(store.discoverPlugin).toHaveBeenCalledWith(
        manifest,
        "git",
        "/plugins/gh-plugin",
        expect.objectContaining({
          descriptor: expect.objectContaining({ source: "git" }),
        })
      )
      expect(store.installPlugin).toHaveBeenCalledWith("gh-plugin")
      expect(plugin?.manifest.id).toBe("gh-plugin")
      expect(plugin?.status).toBe("installed")
    })

    it("wraps a backend failure in a 'Failed to install plugin' error", async () => {
      const store = {
        plugins: {},
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)
      mockInvoke.mockRejectedValueOnce(new Error("tarball 404"))

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(manager.installPluginFromGithub("acme/missing")).rejects.toThrow(
        /Failed to install plugin/i
      )
    })

    it("mirrors silent declared permissions to the Rust ledger, skipping confirm-tier ones", async () => {
      // clipboard:read is silent → mirrored; filesystem:write is confirm → not.
      mockGuard.getTier.mockImplementation((_id: string, perm: string) =>
        perm === "filesystem:write" ? "confirm" : "silent"
      )
      mockInvoke.mockResolvedValue(undefined)
      mockCanUseTauriInvoke.mockReturnValue(true)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          mirrorDeclaredPermissionsToLedger: (id: string, perms: string[]) => Promise<void>
        }
      ).mirrorDeclaredPermissionsToLedger("perm-plugin", ["clipboard:read", "filesystem:write"])

      // The grant rides the shared transport, never a direct `invoke`: on a
      // separated remote UI a direct call would write the viewer's local
      // ledger instead of the brain's (`lib/plugin/core/transport.ts`).
      expect(mockTransportCall).toHaveBeenCalledWith("plugin_permission_grant", {
        pluginId: "perm-plugin",
        permission: "clipboard:read",
        grantedBy: "manifest",
        expiresAt: null,
      })
      expect(mockTransportCall).not.toHaveBeenCalledWith(
        "plugin_permission_grant",
        expect.objectContaining({ permission: "filesystem:write" })
      )
    })

    it("never mirrors a revoked permission and withdraws what the person took away (A12)", async () => {
      // clipboard:read revoked, filesystem:read forbidden, shell:execute moved
      // to "ask" by the person, notification silent and untouched.
      mockGuard.isRevoked.mockImplementation(
        (_id: string, perm: string) => perm === "clipboard:read"
      )
      mockGuard.getTier.mockImplementation((_id: string, perm: string) =>
        perm === "filesystem:read" ? "forbid" : perm === "shell:execute" ? "confirm" : "silent"
      )
      mockGuard.getDurableDecisions.mockReturnValue({
        revoked: new Set(["clipboard:read"]),
        tiers: new Map([
          ["filesystem:read", "forbid"],
          ["shell:execute", "confirm"],
        ]),
      })
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockTransportCall.mockImplementation(async (command: string) =>
        command === "plugin_permission_list"
          ? [{ permission: "clipboard:read" }, "shell:execute", "notification"]
          : undefined
      )

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          mirrorDeclaredPermissionsToLedger: (id: string, perms: string[]) => Promise<void>
        }
      ).mirrorDeclaredPermissionsToLedger("perm-plugin", [
        "clipboard:read",
        "filesystem:read",
        "shell:execute",
        "notification",
      ])

      const calls = mockTransportCall.mock.calls.map(([command, args]) => [
        command,
        (args as { permission?: string }).permission,
      ])
      expect(calls).toContainEqual(["plugin_permission_revoke", "clipboard:read"])
      expect(calls).toContainEqual(["plugin_permission_revoke", "shell:execute"])
      // Not held natively: nothing to withdraw.
      expect(calls).not.toContainEqual(["plugin_permission_revoke", "filesystem:read"])
      expect(calls).toContainEqual(["plugin_permission_grant", "notification"])
      expect(calls).not.toContainEqual(["plugin_permission_grant", "clipboard:read"])
      expect(calls).not.toContainEqual(["plugin_permission_revoke", "notification"])
    })

    it("withdraws a permission the strict posture moved to confirm", async () => {
      mockGuard.getTier.mockImplementation((_id: string, perm: string) =>
        perm === "clipboard:read" ? "confirm" : "silent"
      )
      mockGuard.isPostureConfirmed.mockImplementation(
        (_id: string, perm: string) => perm === "clipboard:read"
      )
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockTransportCall.mockImplementation(async (command: string) =>
        command === "plugin_permission_list" ? ["clipboard:read", "notification"] : undefined
      )

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          mirrorDeclaredPermissionsToLedger: (id: string, perms: string[]) => Promise<void>
        }
      ).mirrorDeclaredPermissionsToLedger("perm-plugin", ["clipboard:read", "notification"])

      const calls = mockTransportCall.mock.calls.map(([command, args]) => [
        command,
        (args as { permission?: string }).permission,
      ])
      expect(calls).toContainEqual(["plugin_permission_revoke", "clipboard:read"])
      expect(calls).not.toContainEqual(["plugin_permission_grant", "clipboard:read"])
      expect(calls).toContainEqual(["plugin_permission_grant", "notification"])
    })

    it("does not turn a failed ledger mirror into runtime dirt", async () => {
      // A failed `plugin_permission_grant` used to land in
      // `runtimeCleanupFailures`, which is the "teardown unconfirmed" map. That
      // made the next activation failure `dirty` instead of `error`, with
      // runtime "node" and no `runtimeGeneration` — a record no probe can
      // clear, so every permission-declaring plugin refused to activate on
      // every later launch.
      mockGuard.getTier.mockReturnValue("silent")
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockTransportCall.mockRejectedValue(new Error("service transport not ready"))

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          mirrorDeclaredPermissionsToLedger: (id: string, perms: string[]) => Promise<void>
        }
      ).mirrorDeclaredPermissionsToLedger("perm-plugin", ["clipboard:read"])

      expect(
        (
          manager as unknown as {
            hasUnresolvedActivationResources: (id: string) => boolean
          }
        ).hasUnresolvedActivationResources("perm-plugin")
      ).toBe(false)
    })

    it("does not mirror to the ledger in web mode (no Tauri invoke)", async () => {
      mockCanUseTauriInvoke.mockReturnValue(false)
      mockInvoke.mockResolvedValue(undefined)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          mirrorDeclaredPermissionsToLedger: (id: string, perms: string[]) => Promise<void>
        }
      ).mirrorDeclaredPermissionsToLedger("perm-plugin", ["clipboard:read"])
      expect(mockTransportCall).not.toHaveBeenCalledWith(
        "plugin_permission_grant",
        expect.anything()
      )
    })

    it("pushes the declared shell-command allowlist to the host on desktop", async () => {
      mockInvoke.mockResolvedValue(undefined)
      mockCanUseTauriInvoke.mockReturnValue(true)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          syncShellAllowlistToHost: (id: string, commands: string[]) => Promise<void>
        }
      ).syncShellAllowlistToHost("sh-plugin", ["git", "node"])
      expect(mockInvoke).toHaveBeenCalledWith("plugin_set_shell_allowlist", {
        pluginId: "sh-plugin",
        commands: ["git", "node"],
      })
    })

    it("negotiates process support only for requesters and respects older hosts", async () => {
      const nodeHostInvoker = jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ api: "shell:spawn", supported: true }])
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        nodeHostInvoker: nodeHostInvoker as never,
      })
      const probe = (permissions: string[]) =>
        (
          manager as unknown as { supportsShellSpawn(permissions: string[]): Promise<boolean> }
        ).supportsShellSpawn(permissions)
      await expect(probe(["shell:execute"])).resolves.toBe(false)
      expect(nodeHostInvoker).not.toHaveBeenCalled()
      await expect(probe(["process:spawn"])).resolves.toBe(false)
      await expect(probe(["process:spawn"])).resolves.toBe(true)
      expect(nodeHostInvoker).toHaveBeenCalledWith("plugin_get_capabilities", {})
      nodeHostInvoker.mockRejectedValueOnce(new Error("unknown command"))
      await expect(probe(["process:spawn"])).resolves.toBe(false)
    })

    it("does not push the shell allowlist in web mode (no Tauri invoke)", async () => {
      mockCanUseTauriInvoke.mockReturnValue(false)
      mockInvoke.mockResolvedValue(undefined)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          syncShellAllowlistToHost: (id: string, commands: string[]) => Promise<void>
        }
      ).syncShellAllowlistToHost("sh-plugin", ["git"])
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_set_shell_allowlist", expect.anything())
    })

    it("pushes the declared network egress allowlist to the host on desktop", async () => {
      mockInvoke.mockResolvedValue(undefined)
      mockCanUseTauriInvoke.mockReturnValue(true)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await (
        manager as unknown as {
          syncNetworkAllowlistToHost: (id: string, domains: string[]) => Promise<void>
        }
      ).syncNetworkAllowlistToHost("net-plugin", ["api.example.com", "*.cdn.test"])
      expect(mockInvoke).toHaveBeenCalledWith("plugin_set_network_allowlist", {
        pluginId: "net-plugin",
        domains: ["api.example.com", "*.cdn.test"],
        rules: [],
      })
    })

    it("pushes method/path rules to the host with the domain allowlist", async () => {
      mockInvoke.mockResolvedValue(undefined)
      mockCanUseTauriInvoke.mockReturnValue(true)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const rules = [{ domain: "api.example.com", methods: ["GET" as const], paths: ["/logs/*"] }]
      await (
        manager as unknown as {
          syncNetworkAllowlistToHost: (
            id: string,
            domains: string[],
            networkRules: typeof rules
          ) => Promise<void>
        }
      ).syncNetworkAllowlistToHost("net-plugin", ["api.example.com"], rules)
      expect(mockInvoke).toHaveBeenCalledWith("plugin_set_network_allowlist", {
        pluginId: "net-plugin",
        domains: ["api.example.com"],
        rules,
      })
    })

    describe("the person's allowlist edits", () => {
      type Internals = {
        syncEffectiveNetworkAllowlistToHost(
          id: string,
          manifest: PluginManifest,
          clearWhenUndeclared: boolean
        ): Promise<void>
        applyUserOverridesToRunningPlugin(id: string): Promise<void>
      }

      afterEach(() => __resetPluginUserOverridesForTesting())

      it("pushes the declaration with the edits applied", async () => {
        mockInvoke.mockResolvedValue(undefined)
        ;(getPlugin as jest.Mock).mockResolvedValue({
          userOverrides: { network: { added: ["granted.test"], removed: ["cdn.test"] } },
        })
        await loadPluginUserOverrides("net-plugin")
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        await (manager as unknown as Internals).syncEffectiveNetworkAllowlistToHost(
          "net-plugin",
          {
            ...createManifest("net-plugin"),
            networkAccess: { allowedDomains: ["api.test", "cdn.test"], reasoning: "r" },
          },
          false
        )
        expect(mockInvoke).toHaveBeenCalledWith("plugin_set_network_allowlist", {
          pluginId: "net-plugin",
          domains: ["api.test", "granted.test"],
          rules: [],
        })
      })

      it("tells the Host which endpoints a plugin may ask the user for", async () => {
        mockInvoke.mockResolvedValue(undefined)
        const manager = new PluginManager({ pluginDirectory: "/plugins" }) as unknown as {
          syncEndpointsToHost: (pluginId: string, manifest: PluginManifest) => Promise<void>
        }
        await manager.syncEndpointsToHost("tool-plugin", createManifest("tool-plugin"))
        expect(mockInvoke).not.toHaveBeenCalled()
        const endpoints = [{ id: "mcp", kind: "mcp", label: "Service", scopes: ["read"] }]
        await manager.syncEndpointsToHost("tool-plugin", {
          ...createManifest("tool-plugin"),
          endpoints,
        } as unknown as PluginManifest)
        expect(mockInvoke).toHaveBeenCalledWith("plugin_endpoint_host", {
          request: { op: "declare", pluginId: "tool-plugin", endpoints, binaries: [] },
        })
        // A Host that refuses the declaration does not stop the plugin.
        mockInvoke.mockRejectedValue(new Error("no such command"))
        await expect(
          manager.syncEndpointsToHost("tool-plugin", { endpoints } as unknown as PluginManifest)
        ).resolves.toBeUndefined()
      })

      it("pushes nothing for an undeclared plugin at load, and an empty list to withdraw", async () => {
        mockInvoke.mockResolvedValue(undefined)
        const manager = new PluginManager({ pluginDirectory: "/plugins" }) as unknown as Internals
        await manager.syncEffectiveNetworkAllowlistToHost(
          "net-plugin",
          createManifest("net-plugin"),
          false
        )
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "plugin_set_network_allowlist",
          expect.anything()
        )
        await manager.syncEffectiveNetworkAllowlistToHost(
          "net-plugin",
          createManifest("net-plugin"),
          true
        )
        expect(mockInvoke).toHaveBeenCalledWith("plugin_set_network_allowlist", {
          pluginId: "net-plugin",
          domains: [],
          rules: [],
        })
      })

      it("re-pushes a running plugin's allowlist after an edit, and skips one that is not running", async () => {
        mockInvoke.mockResolvedValue(undefined)
        const manifest = {
          ...createManifest("net-plugin"),
          networkAccess: { allowedDomains: ["api.test"], reasoning: "r" },
        }
        const plugins = { "net-plugin": { manifest, status: "disabled" } }
        mockGetState.mockReturnValue({ plugins })
        const manager = new PluginManager({ pluginDirectory: "/plugins" }) as unknown as Internals
        await manager.applyUserOverridesToRunningPlugin("net-plugin")
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "plugin_set_network_allowlist",
          expect.anything()
        )
        plugins["net-plugin"].status = "enabled"
        await manager.applyUserOverridesToRunningPlugin("net-plugin")
        await manager.applyUserOverridesToRunningPlugin("missing")
        expect(mockInvoke).toHaveBeenCalledTimes(1)
        expect(mockInvoke).toHaveBeenCalledWith("plugin_set_network_allowlist", {
          pluginId: "net-plugin",
          domains: ["api.test"],
          rules: [],
        })
      })

      it("re-pushes the ledger and the posture's allowlist to running plugins when the posture changes", async () => {
        mockInvoke.mockResolvedValue(undefined)
        mockCanUseTauriInvoke.mockReturnValue(true)
        mockGuard.getTier.mockReturnValue("silent")
        const manifest = {
          ...createManifest("net-plugin"),
          permissions: ["clipboard:read"] as PluginManifest["permissions"],
          networkAccess: { allowedDomains: ["*", "api.test"], reasoning: "r" },
        }
        mockGetState.mockReturnValue({
          plugins: {
            "net-plugin": { manifest, status: "enabled" },
            "off-plugin": { manifest: createManifest("off-plugin"), status: "disabled" },
          },
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        try {
          __setPluginSecurityPostureForTesting("strict")
          await (
            manager as unknown as { applySecurityPostureToRunningPlugins(): Promise<void> }
          ).applySecurityPostureToRunningPlugins()
          expect(mockInvoke).toHaveBeenCalledWith("plugin_set_network_allowlist", {
            pluginId: "net-plugin",
            domains: ["api.test"],
            rules: [],
          })
          expect(mockTransportCall).toHaveBeenCalledWith(
            "plugin_permission_grant",
            expect.objectContaining({ pluginId: "net-plugin", permission: "clipboard:read" })
          )
          expect(mockInvoke).not.toHaveBeenCalledWith(
            "plugin_set_network_allowlist",
            expect.objectContaining({ pluginId: "off-plugin" })
          )
          // Webviews and Node scopes fixed their lists at load: none here.
          expect(manager.listPostureReloadCandidates()).toEqual([])
        } finally {
          __setPluginSecurityPostureForTesting(null)
        }
      })
    })

    it("gives the plugin's hooks its resolved config and subscribers the saved form", async () => {
      ;(getPlugin as jest.Mock).mockResolvedValue({
        userOverrides: { envReferences: [{ path: ["url"], name: "MANAGER_TEST_URL" }] },
      })
      await loadPluginUserOverrides("cfg-plugin")
      __setPluginConfigReferenceBackendsForTesting({
        env: {
          supported: () => true,
          read: async (names) =>
            Object.fromEntries(names.map((name) => [name, "https://resolved.test"])),
        },
      })
      await refreshPluginConfigEnvironment(["MANAGER_TEST_URL"])
      mockGetState.mockReturnValue({
        plugins: { "cfg-plugin": { manifest: createManifest("cfg-plugin"), status: "enabled" } },
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const dispatch = jest.spyOn(manager.getHooksManager(), "dispatchOnConfigChange")
      const seen: unknown[] = []
      const off = subscribeAnyPluginConfigChange((_id, config) => seen.push(config))
      try {
        await manager.notifyPluginConfigChanged("cfg-plugin", { url: "$ENV:MANAGER_TEST_URL" })
        expect(dispatch).toHaveBeenCalledWith("cfg-plugin", { url: "https://resolved.test" })
        expect(seen).toEqual([{ url: "$ENV:MANAGER_TEST_URL" }])
      } finally {
        off()
        dispatch.mockRestore()
        __resetPluginConfigReferencesForTesting()
        __resetPluginUserOverridesForTesting()
      }
    })
  })

  describe("registerDiskPlugin", () => {
    it("discovers + installs a disk plugin into the store as a local source", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) store.plugins[pluginId] = { ...p, status: "installed", installedAt: new Date() }
        }),
      }
      mockGetState.mockReturnValue(store)

      const manifest = createManifest("disk-plugin")
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.registerDiskPlugin(manifest, "/home/u/.cognia/plugins/disk-plugin")

      expect(store.discoverPlugin).toHaveBeenCalledWith(
        manifest,
        "local",
        "/home/u/.cognia/plugins/disk-plugin",
        expect.objectContaining({ descriptor: expect.objectContaining({ source: "local" }) })
      )
      expect(store.installPlugin).toHaveBeenCalledWith("disk-plugin")
    })

    it("does not re-install an already-known plugin (idempotent refresh)", async () => {
      const manifest = createManifest("known-plugin")
      const store = {
        plugins: {
          "known-plugin": { manifest, status: "enabled", source: "local", path: "/d", config: {} },
        },
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.registerDiskPlugin(manifest, "/d")

      expect(store.discoverPlugin).toHaveBeenCalled()
      expect(store.installPlugin).not.toHaveBeenCalled()
    })

    it("throws on an invalid manifest", async () => {
      mockGetState.mockReturnValue({
        plugins: {},
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(),
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      // Missing required fields → validation fails.
      await expect(
        manager.registerDiskPlugin({ id: "", name: "" } as unknown as PluginManifest, "/d")
      ).rejects.toThrow(/Invalid plugin manifest/i)
    })
  })

  describe("VS Code extensions reach the runtime (PL05)", () => {
    // What `adaptVscodeManifest` produces: validation wants an entry point.
    const vscodeManifest = (version = "1.0.0"): PluginManifest => ({
      ...createManifest("acme.vsc"),
      version,
      type: "vscode-extension",
      vscodeMain: "./out/extension.js",
    })
    const EXT_PATH = "/data/cognia/vscode-extensions/acme.vsc"

    function recordingStore(plugins: Record<string, Plugin> = {}) {
      const store = {
        plugins,
        removedPlugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            ...store.plugins[manifest.id],
            manifest,
            status: store.plugins[manifest.id]?.status ?? "discovered",
            source: source as Plugin["source"],
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId]!, status: "installed" }
        }),
        uninstallPlugin: jest.fn(async (pluginId: string) => {
          delete store.plugins[pluginId]
        }),
      }
      ;(usePluginStore.setState as unknown as jest.Mock).mockImplementation((update) => {
        Object.assign(store, update(store))
      })
      mockGetState.mockReturnValue(store)
      return store
    }

    it("registers an unpacked extension under its install-root path and source", async () => {
      const store = recordingStore()
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.registerVscodeExtension(vscodeManifest(), EXT_PATH, "marketplace")

      expect(store.plugins["acme.vsc"]).toMatchObject({
        status: "installed",
        path: EXT_PATH,
        source: "marketplace",
      })
      // The package under that path may be new; no cached verdict survives.
      expect(mockVerifier.clearCache).toHaveBeenCalledWith(EXT_PATH)
    })

    it("refreshes an existing entry without re-installing it, and refuses other types", async () => {
      const store = recordingStore({
        "acme.vsc": {
          manifest: vscodeManifest("0.9.0"),
          status: "enabled",
          source: "local",
          path: EXT_PATH,
          config: {},
        },
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.registerVscodeExtension(vscodeManifest(), EXT_PATH, "local")
      expect(store.installPlugin).not.toHaveBeenCalled()
      expect(store.plugins["acme.vsc"]?.manifest.version).toBe("1.0.0")

      await expect(
        manager.registerVscodeExtension(createManifest("acme.vsc"), EXT_PATH, "local")
      ).rejects.toThrow(/not a VS Code extension/)
    })

    it("puts a replaced entry back as installed, or drops an entry that had none", async () => {
      const previous: Plugin = {
        manifest: vscodeManifest("0.9.0"),
        status: "enabled",
        source: "local",
        path: EXT_PATH,
        config: { theme: "dark" },
        tools: [],
      }
      const store = recordingStore({
        "acme.vsc": { ...previous, manifest: vscodeManifest("1.0.0"), status: "installed" },
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.restorePluginEntry("acme.vsc", previous)
      // Metadata comes back; the stopped runtime is never resurrected from it.
      expect(store.plugins["acme.vsc"]).toMatchObject({
        status: "installed",
        config: { theme: "dark" },
        tools: undefined,
      })
      expect(store.plugins["acme.vsc"]?.manifest.version).toBe("0.9.0")

      await manager.restorePluginEntry("acme.vsc", undefined)
      expect(store.uninstallPlugin).toHaveBeenCalledWith("acme.vsc", {
        skipFileRemoval: true,
        viaManager: false,
        rememberRemoval: false,
      })
      expect(mockGuard.unregisterPlugin).toHaveBeenCalledWith("acme.vsc")
      expect(store.plugins["acme.vsc"]).toBeUndefined()
    })

    it("rebuilds missing entries from installed extension rows when the desktop scans", async () => {
      const store = recordingStore()
      jest.requireMock("@/lib/db/plugins").listPlugins.mockResolvedValueOnce([
        {
          id: "acme.vsc",
          type: "vscode-extension",
          source: "marketplace",
          path: EXT_PATH,
          manifest: vscodeManifest(),
        },
        // Not an extension: the directory scan owns it.
        { id: "plain", type: "frontend", source: "local", path: "/plugins/plain", manifest: {} },
        // A row that will not validate must not stop the rest.
        {
          id: "broken.ext",
          type: "vscode-extension",
          source: "local",
          path: "/data/cognia/vscode-extensions/broken.ext",
          manifest: { id: "", name: "", type: "vscode-extension" },
        },
      ])
      mockInvoke.mockResolvedValueOnce([])
      const manager = new PluginManager({ pluginDirectory: "/plugins", runtimeProfile: "tauri" })

      await manager.scanPlugins()

      expect(store.plugins["acme.vsc"]).toMatchObject({ path: EXT_PATH, source: "marketplace" })
      expect(store.plugins["plain"]).toBeUndefined()
      expect(store.plugins["broken.ext"]).toBeUndefined()
    })
  })

  describe("scanBrowserBuiltins persistence", () => {
    it("preserves a loaded adapter's executable functions across metadata rediscovery", async () => {
      const { getBrowserBuiltinRegistry } = await import("./browser-builtin-registry")
      const entry = getBrowserBuiltinRegistry().find(
        (item) => item.manifest.sharedMemoryAdapters?.length
      )
      expect(entry).toBeDefined()
      const manifest = entry!.manifest
      const write = jest.fn(async () => undefined)
      const runtimeManifest = {
        ...manifest,
        sharedMemoryAdapters: manifest.sharedMemoryAdapters!.map((adapter) => ({
          ...adapter,
          write,
        })),
      }
      const store = {
        plugins: {
          [manifest.id]: {
            manifest: runtimeManifest,
            path: entry!.path,
            source: "builtin",
            status: "loaded",
            config: {},
          },
        },
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      const loader = (manager as unknown as { loader: { getDefinition: jest.Mock } }).loader
      loader.getDefinition = jest.fn((id: string) =>
        id === manifest.id ? { manifest: runtimeManifest } : undefined
      )
      const discovered = await manager.scanPlugins()
      expect(
        discovered.find((item) => item.manifest.id === manifest.id)?.manifest
          .sharedMemoryAdapters?.[0].write
      ).toBe(write)
    })

    it("does not persist bundled fallbacks over independent installs or explicit removals", async () => {
      const { getBrowserBuiltinRegistry } = await import("./browser-builtin-registry")
      const { upsertPlugins } = await import("@/lib/db/plugins")
      const [first, second] = getBrowserBuiltinRegistry()
      const external = {
        manifest: { ...first.manifest, version: "99.0.0" },
        source: "local",
        path: `/plugins/${first.manifest.id}`,
        status: "installed",
        config: {},
      }
      const store = {
        plugins: { [first.manifest.id]: external },
        removedPlugins: { [second.manifest.id]: true },
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      const discovered = await manager.scanPlugins()
      expect(discovered.map((entry) => entry.manifest.id)).not.toContain(first.manifest.id)
      expect(discovered.map((entry) => entry.manifest.id)).not.toContain(second.manifest.id)
      const drafts = (upsertPlugins as jest.Mock).mock.calls.at(-1)?.[0] ?? []
      expect(drafts.map((entry: { id: string }) => entry.id)).not.toContain(first.manifest.id)
      expect(drafts.map((entry: { id: string }) => entry.id)).not.toContain(second.manifest.id)
    })

    it.each(["browser", "mobile"] as const)(
      "keeps the %s viewer runtime separate from the paired Host catalog",
      async (runtimeProfile) => {
        const ownership = await import("./mirrored-client")
        const mirror = jest.mocked(ownership.isMirroredPluginClient).mockReturnValue(true)
        const { listPlugins } = jest.requireMock("@/lib/db/plugins")
        const { getBrowserBuiltinRegistry } = await import("./browser-builtin-registry")
        const [first, second] = getBrowserBuiltinRegistry()
        const pluginId = first.manifest.id
        const persisted = new InMemoryPluginLifecycleStateAdapter()
        await persisted.write(pluginId, 0, { intent: "enabled", actual: "active" })
        const disabledId = second.manifest.id
        await persisted.write(disabledId, 0, { intent: "disabled" })
        listPlugins.mockResolvedValueOnce([
          { id: pluginId, enabled: true, lifecycle: await persisted.read(pluginId) },
          { id: disabledId, enabled: false, lifecycle: await persisted.read(disabledId) },
        ])
        const store = {
          plugins: {},
          initialize: jest.fn(),
          discoverPlugin: jest.fn(),
          installPlugin: jest.fn(),
        }
        mockGetState.mockReturnValue(store)
        const manager = new PluginManager({
          runtimeProfile,
          pluginDirectory: "",
          lifecycleStateAdapter: persisted,
          builtinAssetFetcher,
        })
        try {
          await manager.initialize()
          expect(store.discoverPlugin).toHaveBeenCalled()
          expect(upsertPlugins).not.toHaveBeenCalled()
          expect(await manager.getPluginLifecycleState(pluginId)).toMatchObject({
            intent: "auto",
            actual: "inactive",
          })
          expect(await manager.getPluginLifecycleState(disabledId)).toMatchObject({
            intent: "disabled",
            actual: "inactive",
          })
          const internals = manager as unknown as {
            fireInstallOrUpdateHooks(id: string, version: string): Promise<void>
            setActualState(id: string, actual: "active"): Promise<unknown>
          }
          await internals.setActualState(pluginId, "active")
          await internals.fireInstallOrUpdateHooks(pluginId, "2.0.0")
          expect(getPlugin).not.toHaveBeenCalled()
          expect(updatePlugin).not.toHaveBeenCalled()
          expect(await persisted.read(pluginId)).toMatchObject({
            revision: 1,
            intent: "enabled",
            actual: "active",
          })
          await expect(manager.setPluginIntent(pluginId, "disabled")).rejects.toThrow(/mirror/i)
          await ownership.publishMirroredPluginRows(
            [{ id: disabledId, status: "enabled", enabled: true }],
            [pluginId],
            () => {}
          )
          expect(await manager.getPluginLifecycleState(pluginId)).toMatchObject({
            intent: "disabled",
          })
          expect(await manager.getPluginLifecycleState(disabledId)).toMatchObject({
            intent: "auto",
          })
          expect(await persisted.read(pluginId)).toMatchObject({ revision: 1, intent: "enabled" })
          manager.dispose()
          await ownership.publishMirroredPluginRows([], [disabledId], () => {})
          expect(await manager.getPluginLifecycleState(disabledId)).toMatchObject({
            intent: "auto",
          })
          expect(setPluginEnabled).not.toHaveBeenCalled()
        } finally {
          manager.dispose()
          mirror.mockImplementation(jest.requireActual("./mirrored-client").isMirroredPluginClient)
          listPlugins.mockReset().mockResolvedValue([])
        }
      }
    )

    it.each(["active", "activating", "stopping"] as const)(
      "retires an unowned %s record before the first onView activation",
      async (actual) => {
        const plugin = {
          manifest: { ...createManifest("lazy"), activationEvents: ["onView:remote-desktop"] },
          status: "installed",
          source: "builtin",
          path: "/lazy",
          config: {},
        } as Plugin
        mockGetState.mockReturnValue({ plugins: { lazy: plugin }, initialize: jest.fn() })
        const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
        await lifecycleStateAdapter.write("lazy", 0, { intent: "auto", actual })
        const manager = new PluginManager({
          pluginDirectory: "",
          runtimeProfile: "browser",
          lifecycleStateAdapter,
        })
        jest.spyOn(manager, "scanPlugins").mockResolvedValue([])
        try {
          await manager.initialize()
          expect(await manager.getPluginLifecycleState("lazy")).toMatchObject({
            intent: "auto",
            actual: "inactive",
          })
        } finally {
          manager.dispose()
        }
      }
    )

    it("persists every discovered built-in to the Dexie plugins table with source 'builtin'", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) store.plugins[pluginId] = { ...p, status: "installed", installedAt: new Date() }
        }),
      }
      mockGetState.mockReturnValue(store)
      ;(upsertPlugins as jest.Mock).mockClear()

      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      const discovered = await manager.scanPlugins()

      // Every built-in surfaced by the registry walk must land in Dexie, or the
      // Dexie-backed Library + marketplace "Built-in" section render nothing.
      expect(discovered.length).toBeGreaterThan(0)
      // ONE call for the whole pass. Per-plugin writes meant one Dexie
      // transaction each, so the /plugins live-query woke once per built-in and
      // the Library list re-rendered and re-sorted its way through boot.
      expect(upsertPlugins).toHaveBeenCalledTimes(1)
      const drafts = (upsertPlugins as jest.Mock).mock.calls[0]![0] as Array<{
        source: string
        type: string
      }>
      expect(drafts).toHaveLength(discovered.length)
      expect(drafts[0]).toEqual(
        expect.objectContaining({ source: "builtin", type: expect.any(String) })
      )
    })

    it("swallows a Dexie persistence failure so discovery still completes", async () => {
      const store = {
        plugins: {} as Record<string, Plugin>,
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)
      ;(upsertPlugins as jest.Mock).mockClear()
      ;(upsertPlugins as jest.Mock).mockRejectedValue(new Error("IndexedDB closed"))

      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      const discovered = await manager.scanPlugins()

      // A persistence hiccup must not abort the in-memory discovery walk.
      expect(discovered.length).toBeGreaterThan(0)
      expect(upsertPlugins).toHaveBeenCalled()
      ;(upsertPlugins as jest.Mock).mockResolvedValue([])
    })

    it.each(["enabled", "installed", "disabled"] as const)(
      "keeps a %s GitHub Delivery record as it is across a rescan (N09)",
      async (status) => {
        const current: Plugin = {
          manifest: createManifest("github-delivery"),
          status,
          source: "builtin",
          path: "builtin://github-delivery",
          config: {},
        }
        const store = {
          plugins: { "github-delivery": current } as Record<string, Plugin>,
          discoverPlugin: jest.fn(),
          installPlugin: jest.fn(async () => undefined),
          setPluginStatus: jest.fn(),
        }
        mockGetState.mockReturnValue(store)
        ;(upsertPlugins as jest.Mock).mockClear()
        ;(upsertPlugins as jest.Mock).mockResolvedValue([])

        // A package event for an unrelated plugin rescans every built-in.
        await new PluginManager({
          pluginDirectory: "/plugins",
          runtimeProfile: "browser",
          builtinAssetFetcher,
        }).scanPlugins()

        expect(store.installPlugin).not.toHaveBeenCalledWith("github-delivery")
        expect(store.setPluginStatus).not.toHaveBeenCalledWith("github-delivery", expect.anything())
        expect(store.plugins["github-delivery"]?.status).toBe(status)
        // The discovery row leaves `status` and `enabled` to the lifecycle.
        const drafts = (upsertPlugins as jest.Mock).mock.calls[0]![0] as Array<
          Record<string, unknown>
        >
        const draft = drafts.find((row) => row.id === "github-delivery")
        expect(draft).toBeDefined()
        expect(draft).not.toHaveProperty("status")
        expect(draft).not.toHaveProperty("enabled")
      }
    )
  })

  describe("installPlugin", () => {
    it("routes a GitHub source through the pinned transactional installer", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const plugin = { manifest: createManifest("git-plugin") } as Plugin
      const install = jest.spyOn(manager, "installPluginFromGithub").mockResolvedValue(plugin)
      await expect(
        manager.installPlugin("https://github.com/acme/plugin", { type: "git" })
      ).resolves.toBe(plugin)
      expect(install).toHaveBeenCalledWith("acme/plugin", undefined, undefined)
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_install", expect.anything())
    })

    it("stages a local directory when the source type is omitted", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
      }

      mockGetState.mockReturnValue(store)

      const manifest = createManifest("local-plugin")
      mockInvoke.mockResolvedValueOnce({
        transactionId: "local-txn",
        manifest,
        path: "/plugins/local-plugin",
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.installPlugin("C:/some/folder")

      expect(mockInvoke).toHaveBeenCalledWith("plugin_stage_from_directory", {
        sourceDir: "C:/some/folder",
      })
      // With requireSignatures=false and allowUntrusted=true, verify is skipped
    })

    it("should throw a helpful error when invoke fails", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockRejectedValueOnce(new Error("boom"))

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.installPlugin("/tmp/plugin")).rejects.toThrow(
        /Failed to install plugin/i
      )
    })

    it("blocks incompatible plugin in compatibility block mode", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValueOnce({
        transactionId: "local-txn",
        manifest: {
          ...createManifest("blocked-plugin"),
          engines: { cognia: ">=9.0.0" },
        },
        path: "/plugins/blocked-plugin",
      })

      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        compatibilityMode: "block",
        hostVersion: "0.1.0",
      })

      await expect(manager.installPlugin("/tmp/blocked")).rejects.toThrow(/incompatible/i)
      expect(store.discoverPlugin).not.toHaveBeenCalled()
    })

    it("allows incompatible plugin in compatibility warn mode", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValueOnce({
        transactionId: "local-txn",
        manifest: {
          ...createManifest("warn-plugin"),
          engines: { cognia: ">=9.0.0" },
        },
        path: "/plugins/warn-plugin",
      })

      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        compatibilityMode: "warn",
        hostVersion: "0.1.0",
      })

      await expect(manager.installPlugin("/tmp/warn-plugin")).resolves.toBeDefined()
      expect(store.discoverPlugin).toHaveBeenCalled()
    })

    it("records a verification snapshot after successful install", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
        setPluginVerificationSnapshot: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValueOnce({
        transactionId: "local-txn",
        manifest: createManifest("verified-install"),
        path: "/plugins/verified-install",
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.installPlugin("/tmp/verified-install")

      expect(store.setPluginVerificationSnapshot).toHaveBeenCalledWith(
        "verified-install",
        expect.objectContaining({
          status: "installed",
          verificationStage: "installation",
          lastVerifiedAction: "install",
          lastSuccessfulAt: expect.any(String),
        })
      )
    })

    it("installWasmPluginFromLocalFile preloads the component and clears grant on uninstall", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
        uninstallPlugin: jest.Mock
        unloadPlugin: jest.Mock
        setPluginError: jest.Mock
        setPluginStatus: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
        uninstallPlugin: jest.fn(async (pluginId: string) => {
          delete store.plugins[pluginId]
        }),
        unloadPlugin: jest.fn(async () => {}),
        setPluginError: jest.fn(),
        setPluginStatus: jest.fn(),
      }
      mockGetState.mockReturnValue(store)

      const wasmManifest: PluginManifest = {
        id: "demo.wasm",
        name: "Demo WASM",
        version: "0.1.0",
        description: "x",
        type: "wasm",
        capabilities: [],
        wasmMain: "main.wasm",
        wasm: { apiVersion: "0.1.0" },
        permissions: ["notification"],
      }

      mockInvoke.mockImplementation(async (cmd: string) => {
        // The real unpacker. This used to answer `plugin_install`, a command
        // that unpacks nothing and takes different arguments entirely, so the
        // assertion below pinned a call that could not succeed against the
        // actual host: mocking `invoke` wholesale hid the mismatch.
        if (cmd === "plugin_wasm_install_from_file") {
          return {
            manifest: wasmManifest,
            path: "/plugins/demo.wasm",
            source: "local",
            installRootKind: "installed",
            signatureVerified: false,
            bundleSha256: "a".repeat(64),
            transactionId: "wasm-install-1",
          }
        }
        if (cmd === "plugin_wasm_load") {
          return { pluginApiVersion: "0.1.0" }
        }
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const plugin = await manager.installWasmPluginFromLocalFile("/tmp/demo.zip", {
        pluginId: "demo.wasm",
        grantedPermissions: ["notification"],
        grantedPreopens: [],
      })

      expect(plugin?.manifest.id).toBe("demo.wasm")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_wasm_install_from_file", {
        bundlePath: "/tmp/demo.zip",
        signatureBase64: null,
        expectedPublicKeyBase64: null,
        previewOnly: false,
        expectedBundleSha256: null,
        deferCommit: true,
      })
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_wasm_load",
        expect.objectContaining({
          pluginId: "demo.wasm",
          pluginPath: "/plugins/demo.wasm",
        })
      )
      expect(mockApplyWasmCapabilityGrant).toHaveBeenCalledWith(
        {
          pluginId: "demo.wasm",
          grantedPermissions: ["notification"],
          grantedPreopens: [],
        },
        // The review's unticked capabilities are saved against the offered set.
        { offeredPermissions: ["notification"] }
      )
      // The person's saved decisions are read before the guard registers.
      expect(jest.mocked(loadPermissionDecisions)).toHaveBeenCalledWith("demo.wasm")
      expect(jest.mocked(loadPermissionDecisions).mock.invocationCallOrder[0]).toBeLessThan(
        mockGuard.registerPlugin.mock.invocationCallOrder[0]
      )
      expect(mockReconcileWasmGrantLedgerWithManifest).toHaveBeenCalledWith("demo.wasm", [])

      await manager.uninstallPlugin("demo.wasm")

      expect(mockClearWasmCapabilityGrant).toHaveBeenCalledWith("demo.wasm")
      expect(jest.mocked(forgetPermissionDecisions)).toHaveBeenCalledWith("demo.wasm")
      // A package installed later under the same id is not trusted by this one.
      expect(jest.mocked(writeFrontendTrust)).toHaveBeenCalledWith("demo.wasm", false)
    })

    it("installWasmPluginFromLocalFile rejects non-wasm bundles", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) store.plugins[pluginId] = { ...p, status: "installed" }
        }),
      }
      mockGetState.mockReturnValue(store)

      mockInvoke.mockResolvedValueOnce({
        manifest: createManifest("regular"),
        path: "/plugins/regular",
        transactionId: "invalid-type-1",
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(manager.installWasmPluginFromLocalFile("/tmp/regular.zip")).rejects.toThrow(
        /did not declare type: "wasm"/
      )
    })
  })

  describe("transactional WASM bundle installation", () => {
    const manifest: PluginManifest = {
      id: "transaction.wasm",
      name: "Transaction",
      version: "2.0.0",
      description: "x",
      type: "wasm",
      capabilities: [],
      wasmMain: "main.wasm",
      wasm: { apiVersion: "0.1.0" },
      permissions: ["notification"],
    }
    const decision = {
      pluginId: manifest.id,
      grantedPermissions: ["notification" as const],
      grantedPreopens: [],
    }
    function setup(prior = false) {
      const old: Plugin = {
        manifest: { ...manifest, version: "1.0.0" },
        path: "/plugins/transaction.wasm",
        source: "local",
        status: "installed",
        config: { preserved: true },
      }
      const store = {
        plugins: (prior ? { [manifest.id]: old } : {}) as Record<string, Plugin>,
        discoverPlugin: jest.fn((next: PluginManifest, source: Plugin["source"], path: string) => {
          store.plugins[next.id] = {
            manifest: next,
            source,
            path,
            status: "discovered",
            config: {},
          }
        }),
        installPlugin: jest.fn(async (id: string) => {
          store.plugins[id].status = "installed"
        }),
        uninstallPlugin: jest.fn(async (id: string) => {
          delete store.plugins[id]
        }),
        setPluginStatus: jest.fn((id: string, status: Plugin["status"]) => {
          store.plugins[id].status = status
        }),
        setPluginConfig: jest.fn((id: string, config: Record<string, unknown>) => {
          store.plugins[id].config = config
        }),
      }
      ;(usePluginStore.setState as unknown as jest.Mock).mockImplementation((update) => {
        Object.assign(store, update(store))
      })
      mockGetState.mockReturnValue(store)
      const result = {
        manifest,
        path: old.path,
        signatureVerified: false,
        bundleSha256: "a".repeat(64),
        transactionId: "wasm-txn-1",
      }
      mockInvoke.mockImplementation(async (command) => {
        if (
          command === "plugin_wasm_install_from_file" ||
          command === "plugin_wasm_install_from_url"
        )
          return result
        return undefined
      })
      return { store, old, result, manager: new PluginManager({ pluginDirectory: "/plugins" }) }
    }

    function setupGit(prior = false) {
      const state = setup(prior)
      const result = { ...state.result, resolvedCommit: PINNED_SHA }
      const invoke = mockInvoke.getMockImplementation()!
      mockInvoke.mockImplementation(async (command, args) =>
        command === "plugin_wasm_install_from_git" ? result : invoke(command, args)
      )
      jest.requireMock("@/lib/db/plugin-install-origins").putInstallOrigin.mockClear()
      return { ...state, result }
    }

    it("B16 registers staged Git WASM installs in the live store and database", async () => {
      const { store, manager, result } = setupGit()
      const review = jest.fn(async () => {
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "plugin_commit_staged_update",
          expect.anything()
        )
        return { grant: decision, config: { region: "eu" } }
      })
      await manager.installWasmPluginFromGit({ repoUrl: "https://example.com/p.git" }, review)
      expect(review).toHaveBeenCalledWith(
        expect.objectContaining({
          manifest: result.manifest,
          path: result.path,
          transactionId: result.transactionId,
          resolvedCommit: PINNED_SHA,
        })
      )
      expect(store.plugins[manifest.id]).toMatchObject({
        manifest,
        source: "git",
        status: "installed",
      })
      expect(upsertPlugin).toHaveBeenCalledWith(
        expect.objectContaining({
          id: manifest.id,
          version: "2.0.0",
          source: "git",
        })
      )
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_wasm_install_from_git",
        expect.objectContaining({ deferCommit: true })
      )
      expect(mockApplyWasmCapabilityGrant).toHaveBeenCalledWith(decision, {
        offeredPermissions: manifest.permissions,
      })
      expect(mockInvoke).toHaveBeenLastCalledWith("plugin_finalize_staged_update", {
        pluginId: manifest.id,
        transactionId: result.transactionId,
      })
      expect(
        jest.requireMock("@/lib/db/plugin-install-origins").putInstallOrigin
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          origin: { kind: "git", url: "https://example.com/p.git", commit: PINNED_SHA },
        })
      )
    })

    it.each(["cancel", "reject", "wrong-plugin"])(
      "B15 preserves the old Git runtime on review %s",
      async (outcome) => {
        const { store, old, manager, result } = setupGit(true)
        old.status = "enabled"
        const disable = jest.spyOn(manager, "disablePlugin")
        const unload = jest.spyOn(manager, "unloadPlugin")
        const review = jest.fn(async () => {
          expect(store.plugins[manifest.id]).toBe(old)
          if (outcome === "reject") throw new Error("review failed")
          return outcome === "cancel"
            ? null
            : { grant: { ...decision, pluginId: "another-plugin" } }
        })
        const install = manager.installWasmPluginFromGit(
          { repoUrl: "https://example.com/p.git" },
          review
        )
        if (outcome === "cancel") await expect(install).resolves.toBeNull()
        else
          await expect(install).rejects.toThrow(
            outcome === "reject" ? "review failed" : "does not match"
          )
        expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
          pluginId: manifest.id,
          transactionId: result.transactionId,
        })
        expect(mockInvoke).not.toHaveBeenCalledWith(
          "plugin_commit_staged_update",
          expect.anything()
        )
        expect(disable).not.toHaveBeenCalled()
        expect(unload).not.toHaveBeenCalled()
        expect(store.plugins[manifest.id]).toBe(old)
        expect(upsertPlugin).not.toHaveBeenCalled()
        expect(mockApplyWasmCapabilityGrant).not.toHaveBeenCalled()
        expect(
          jest.requireMock("@/lib/db/plugin-install-origins").putInstallOrigin
        ).not.toHaveBeenCalled()
      }
    )

    it.each([false, true])(
      "B16 reloads the enabled Git replacement and rolls back a registration failure (%s)",
      async (fail) => {
        const { store, old, manager, result } = setupGit(true)
        old.status = "enabled"
        const row = {
          id: manifest.id,
          manifest: old.manifest,
          version: old.manifest.version,
          source: "git",
          path: old.path,
        }
        ;(getPlugin as jest.Mock).mockResolvedValueOnce(row)
        const events: string[] = []
        jest.spyOn(manager, "disablePlugin").mockImplementation(async () => {
          events.push("disable")
          store.plugins[manifest.id] = { ...store.plugins[manifest.id], status: "disabled" }
        })
        jest.spyOn(manager, "unloadPlugin").mockImplementation(async () => {
          events.push("unload")
          store.plugins[manifest.id] = { ...store.plugins[manifest.id], status: "installed" }
        })
        jest.spyOn(manager, "enablePlugin").mockImplementation(async () => {
          events.push(`enable:${store.plugins[manifest.id].manifest.version}`)
          store.plugins[manifest.id] = { ...store.plugins[manifest.id], status: "enabled" }
        })
        const invoke = mockInvoke.getMockImplementation()!
        mockInvoke.mockImplementation(async (command, args) => {
          if (command === "plugin_commit_staged_update") {
            expect(events).toEqual(["review", "disable", "unload"])
            events.push("commit")
          }
          return invoke(command, args)
        })
        if (fail) store.installPlugin.mockRejectedValueOnce(new Error("registration failed"))
        const install = manager.installWasmPluginFromGit(
          { repoUrl: "https://example.com/p.git" },
          async () => {
            events.push("review")
            return { grant: decision }
          }
        )
        if (fail) {
          await expect(install).rejects.toThrow("registration failed")
          expect(store.plugins[manifest.id]).toMatchObject({
            manifest: old.manifest,
            status: "enabled",
          })
          expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
            pluginId: manifest.id,
            transactionId: result.transactionId,
          })
          expect(upsertPlugin).toHaveBeenCalledWith(expect.objectContaining({ version: "1.0.0" }))
          expect(events).toContain("enable:1.0.0")
        } else {
          await expect(install).resolves.toMatchObject({ manifest })
          expect(store.plugins[manifest.id]).toMatchObject({ manifest, status: "enabled" })
          expect(events).toContain("enable:2.0.0")
        }
      }
    )

    it("B15 surfaces a failed cancellation cleanup instead of reporting success", async () => {
      const { manager } = setupGit()
      const invoke = mockInvoke.getMockImplementation()!
      mockInvoke.mockImplementation(async (command, args) => {
        if (command === "plugin_discard_staged_update") throw new Error("discard failed")
        return invoke(command, args)
      })
      await expect(
        manager.installWasmPluginFromGit({ repoUrl: "https://example.com/p.git" }, async () => null)
      ).rejects.toThrow("discard failed")
    })

    it("blocks replacement before committing staged files when an installed provider has active consumers", async () => {
      const { store, old, manager } = setup(true)
      store.plugins.consumer = {
        manifest: { ...createManifest("consumer"), dependencies: { [manifest.id]: "^1.0.0" } },
        path: "/plugins/consumer",
        source: "local",
        status: "enabled",
        config: {},
      }
      await expect(manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)).rejects.toThrow(
        "consumer"
      )
      expect(store.plugins[manifest.id]).toBe(old)
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_commit_staged_update", expect.anything())
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: manifest.id,
        transactionId: "wasm-txn-1",
      })
    })

    it("does not change grants or the previous plugin when backend staging fails", async () => {
      const { store, old, manager } = setup(true)
      mockInvoke.mockRejectedValueOnce(new Error("download failed"))
      await expect(manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)).rejects.toThrow(
        "download failed"
      )
      expect(store.plugins[manifest.id]).toBe(old)
      expect(mockApplyWasmCapabilityGrant).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_commit_staged_update", expect.anything())
    })

    it.each(["file", "url"])(
      "installs a frontend %s bundle through staging without WASM preload",
      async (kind) => {
        const { store, manager, result } = setup()
        const frontend = createManifest("frontend-bundle")
        mockInvoke.mockImplementation(async (command) => {
          if (
            command === "plugin_bundle_install_from_file" ||
            command === "plugin_bundle_install_from_url"
          )
            return { ...result, manifest: frontend, path: "/plugins/frontend-bundle" }
          return undefined
        })
        if (kind === "file")
          await manager.installPluginBundleFromLocalFile("/tmp/frontend.zip", undefined, {
            expectedBundleSha256: "a".repeat(64),
          })
        else
          await manager.installPluginBundleFromUrl({
            bundleUrl: "https://example.com/frontend.zip",
            expectedBundleSha256: "a".repeat(64),
          })
        expect(store.plugins[frontend.id]).toMatchObject({
          manifest: frontend,
          status: "installed",
        })
        expect(mockInvoke).toHaveBeenCalledWith(
          `plugin_bundle_install_from_${kind}`,
          expect.objectContaining({ deferCommit: true, expectedBundleSha256: "a".repeat(64) })
        )
        expect(mockInvoke).not.toHaveBeenCalledWith("plugin_wasm_load", expect.anything())
        expect(mockInvoke).toHaveBeenCalledWith(
          "plugin_finalize_staged_update",
          expect.objectContaining({ pluginId: frontend.id })
        )
      }
    )

    it("resolves the install directory before taking ownership of a reviewed package", async () => {
      const { manager } = setup()
      ;(manager as unknown as { config: { pluginDirectory: string } }).config.pluginDirectory = ""
      mockInvoke.mockRejectedValueOnce(new Error("directory unavailable"))
      const stage = jest.fn()
      await expect(manager.installPluginFromRegistry(stage)).rejects.toThrow(
        "directory unavailable"
      )
      expect(stage).not.toHaveBeenCalled()
    })

    it("refuses a package older than the plugin's data before committing it (L01)", async () => {
      const { manager, old } = setup(true)
      const { assertPackageReadsPluginData } = jest.requireMock(
        "@/lib/plugin/dexie/data-rollback"
      ) as { assertPackageReadsPluginData: jest.Mock }
      const stage = async () => ({
        pluginId: old.manifest.id,
        version: "1.0.0",
        manifest: { ...createManifest(old.manifest.id), version: "1.0.0" },
        stagedPath: "/staging/old",
        transactionId: "older",
        sizeBytes: 10,
      })
      assertPackageReadsPluginData.mockRejectedValueOnce(new Error("data is at v2"))
      await expect(manager.installPluginFromRegistry(stage)).rejects.toThrow("data is at v2")
      expect(assertPackageReadsPluginData).toHaveBeenCalledWith(
        expect.any(Function),
        old.manifest.id,
        "1.0.0"
      )
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_commit_staged_update", expect.anything())

      // A rollback that puts the data back itself is the one that may go back.
      assertPackageReadsPluginData.mockClear()
      await manager.installPluginFromRegistry(stage, undefined, { restoresData: true })
      expect(assertPackageReadsPluginData).not.toHaveBeenCalled()
      expect(mockInvoke).toHaveBeenCalledWith("plugin_commit_staged_update", expect.anything())
    })

    it("says a version is not recorded when its row could not be saved (L02)", async () => {
      const { store, manager } = setup()
      const { upsertPlugin } = await import("@/lib/db/plugins")
      const disk = { ...createManifest("disk-demo"), version: "2.0.0" }
      await expect(manager.assertPluginRecorded(disk.id, "2.0.0")).rejects.toThrow(
        "Discovery did not register disk-demo@2.0.0 (it holds none)"
      )
      // Discovery itself goes on without the row.
      ;(upsertPlugin as jest.Mock).mockRejectedValueOnce(new Error("QuotaExceededError"))
      await manager.registerDiskPlugin(disk, "/plugins/disk-demo")
      expect(store.plugins[disk.id]?.manifest.version).toBe("2.0.0")
      ;(getPlugin as jest.Mock).mockResolvedValueOnce({ id: disk.id, version: "1.0.0" })
      await expect(manager.assertPluginRecorded(disk.id, "2.0.0")).rejects.toThrow(
        "The record of disk-demo@2.0.0 was not saved: QuotaExceededError"
      )

      await manager.registerDiskPlugin(disk, "/plugins/disk-demo")
      ;(getPlugin as jest.Mock).mockResolvedValueOnce({ id: disk.id, version: "2.0.0" })
      await expect(manager.assertPluginRecorded(disk.id, "2.0.0")).resolves.toBeUndefined()
    })

    it("refuses a manifest this host cannot run without touching anything (L03)", async () => {
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        compatibilityMode: "block",
        hostVersion: "1.0.0",
      })
      const good = createManifest("demo")
      expect(() => manager.assertPackageAccepted(good, "host-install")).not.toThrow()
      expect(() =>
        manager.assertPackageAccepted({ ...good, version: "" } as never, "host-install")
      ).toThrow("Invalid plugin manifest")
      expect(() =>
        manager.assertPackageAccepted(
          { ...good, engines: { cognia: ">=999.0.0" } } as never,
          "host-install"
        )
      ).toThrow("incompatible with this host")
      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("registers a frontend registry package and persists its row before finalizing", async () => {
      const { store, manager } = setup()
      const { upsertPlugin } = await import("@/lib/db/plugins")
      const frontend = { ...createManifest("registry-demo"), version: "2.0.0" }
      const installed = await manager.installPluginFromRegistry(async () => ({
        pluginId: frontend.id,
        version: frontend.version,
        manifest: frontend,
        stagedPath: "/staging/registry-demo",
        transactionId: "registry-txn",
        sizeBytes: 10,
      }))
      expect(installed).toMatchObject({
        source: "marketplace",
        manifest: frontend,
        status: "installed",
      })
      expect(store.plugins[frontend.id]).toBe(installed)
      expect(upsertPlugin).toHaveBeenCalledWith(
        expect.objectContaining({ id: frontend.id, version: "2.0.0", source: "marketplace" })
      )
      expect((upsertPlugin as jest.Mock).mock.invocationCallOrder.at(-1)).toBeLessThan(
        mockInvoke.mock.invocationCallOrder.at(-1)!
      )
      expect(mockInvoke).toHaveBeenLastCalledWith("plugin_finalize_staged_update", {
        pluginId: frontend.id,
        transactionId: "registry-txn",
      })
    })

    it.each([true, false])(
      "baselines a legacy reinstall before replacing the package (runtime registration=%s)",
      async (registered) => {
        const { old, manager } = setup(registered)
        old.manifest = {
          ...createManifest(manifest.id),
          version: "1.0.0",
          dexie: { tables: [{ name: "items", schema: "id" }] },
        }
        const db = jest.requireMock("@/lib/db/schema").getDb()
        if (!registered)
          (getPlugin as jest.Mock).mockResolvedValueOnce({
            version: "1.0.0",
            manifest: old.manifest,
          })
        await db.pluginDexieMeta.put({
          pluginId: manifest.id,
          tableNames: [],
          dexieVersion: 1,
          appliedAt: 1,
        })
        mockInvoke.mockImplementation(async (command) => {
          if (command === "plugin_commit_staged_update") {
            expect((await db.pluginDexieMeta.get(manifest.id)).appliedMigrationVersion).toBe(1)
          }
        })
        try {
          await manager.installPluginFromRegistry(async () => ({
            pluginId: manifest.id,
            version: "2.0.0",
            manifest: { ...old.manifest, version: "2.0.0" },
            stagedPath: "/staging/registry",
            transactionId: "legacy-reinstall",
            sizeBytes: 10,
          }))
          expect((await db.pluginDexieMeta.get(manifest.id)).appliedMigrationVersion).toBe(1)
        } finally {
          await db.pluginDexieMeta.delete(manifest.id)
        }
      }
    )

    it("persists replacement configuration before re-enabling and finalizing", async () => {
      const { store, manager, old } = setup(true)
      old.status = "enabled"
      jest.spyOn(manager, "disablePlugin").mockImplementation(async () => {
        store.plugins[manifest.id].status = "disabled"
      })
      jest.spyOn(manager, "unloadPlugin").mockImplementation(async () => {
        store.plugins[manifest.id].status = "installed"
      })
      const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async () => {
        expect(store.plugins[manifest.id].config).toEqual({ token: "replacement-token" })
        store.plugins[manifest.id].status = "enabled"
      })
      const { upsertPlugin } = await import("@/lib/db/plugins")
      await manager.installPluginFromRegistry(
        async () => ({
          pluginId: manifest.id,
          version: manifest.version,
          manifest,
          stagedPath: "/staging/registry",
          transactionId: "registry-config",
          sizeBytes: 10,
        }),
        { token: "replacement-token" }
      )
      expect(upsertPlugin).toHaveBeenCalledWith(
        expect.objectContaining({ config: { token: "replacement-token" } })
      )
      expect((upsertPlugin as jest.Mock).mock.invocationCallOrder.at(-1)).toBeLessThan(
        enable.mock.invocationCallOrder[0]
      )
      expect(enable.mock.invocationCallOrder[0]).toBeLessThan(
        mockInvoke.mock.invocationCallOrder.at(-1)!
      )
    })

    it("cancels a registry install once the old runtime stopped, before the commit (I10)", async () => {
      const { store, manager, old } = setup(true)
      old.status = "enabled"
      const controller = new AbortController()
      jest.spyOn(manager, "disablePlugin").mockImplementation(async () => {
        store.plugins[manifest.id].status = "disabled"
      })
      jest.spyOn(manager, "unloadPlugin").mockImplementation(async () => {
        store.plugins[manifest.id].status = "installed"
        controller.abort(new Error("cancelled by the user"))
      })
      const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async () => {
        store.plugins[manifest.id].status = "enabled"
      })
      await expect(
        manager.installPluginFromRegistry(
          async () => ({
            pluginId: manifest.id,
            version: manifest.version,
            manifest,
            stagedPath: "/staging/registry",
            transactionId: "registry-cancelled",
            sizeBytes: 10,
          }),
          undefined,
          { signal: controller.signal }
        )
      ).rejects.toThrow("cancelled by the user")
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_commit_staged_update", expect.anything())
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: manifest.id,
        transactionId: "registry-cancelled",
      })
      expect(enable).toHaveBeenCalled()
      expect(store.plugins[manifest.id]).toMatchObject({
        status: "enabled",
        manifest: { version: old.manifest.version },
      })
    })

    it.each(["github", "git", "url"] as const)(
      "cancels a %s install while it downloads, and drops what was staged (I10)",
      async (source) => {
        const { store, manager, old } = setup(true)
        old.status = "enabled"
        const controller = new AbortController()
        const { signal } = controller
        mockInvoke.mockImplementation(async (command) => {
          if (!/install/.test(command)) return undefined
          controller.abort(new Error("cancelled by the user"))
          return { manifest, path: "/staging/p", transactionId: "cancelled", repo: "acme/p" }
        })
        const review = jest.fn()
        const install =
          source === "github"
            ? manager.installPluginFromGithub("acme/p", "a".repeat(40), undefined, {}, { signal })
            : source === "git"
              ? manager.installWasmPluginFromGit({ repoUrl: "https://example.com/p.git" }, review, {
                  signal,
                })
              : manager.installWasmPluginFromUrl(
                  { bundleUrl: "https://example.com/p.zip", expectedBundleSha256: "a".repeat(64) },
                  decision,
                  { signal }
                )
        if (source === "git") await expect(install).resolves.toBeNull()
        else await expect(install).rejects.toThrow("cancelled by the user")
        expect(review).not.toHaveBeenCalled()
        const commands = mockInvoke.mock.calls.map(([command]) => command)
        expect(commands).toContain("plugin_discard_staged_update")
        expect(commands).not.toContain("plugin_commit_staged_update")
        expect(store.plugins[manifest.id].status).toBe("enabled")
      }
    )

    it("rolls a registry package back if its persisted configuration row cannot be created", async () => {
      const { store, manager } = setup()
      const { upsertPlugin } = await import("@/lib/db/plugins")
      ;(upsertPlugin as jest.Mock).mockRejectedValueOnce(new Error("metadata unavailable"))
      const frontend = createManifest("registry-demo")
      await expect(
        manager.installPluginFromRegistry(
          async () => ({
            pluginId: frontend.id,
            version: frontend.version,
            manifest: frontend,
            stagedPath: "/staging/registry-demo",
            transactionId: "registry-txn",
            sizeBytes: 10,
          }),
          { token: "must-rollback" }
        )
      ).rejects.toThrow("metadata unavailable")
      expect(store.plugins[frontend.id]).toBeUndefined()
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: frontend.id,
        transactionId: "registry-txn",
      })
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "plugin_finalize_staged_update",
        expect.anything()
      )
    })

    it("registers URL installs and finalizes only after registration and grant persistence", async () => {
      const { store, manager } = setup()
      await manager.installWasmPluginFromUrl(
        { bundleUrl: "https://example.com/p.zip", expectedBundleSha256: "a".repeat(64) },
        decision
      )
      expect(store.plugins[manifest.id].manifest.version).toBe("2.0.0")
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_wasm_install_from_url",
        expect.objectContaining({ deferCommit: true, expectedBundleSha256: "a".repeat(64) })
      )
      const commands = mockInvoke.mock.calls.map(([command]) => command)
      expect(commands.indexOf("plugin_commit_staged_update")).toBeLessThan(
        commands.indexOf("plugin_wasm_load")
      )
      expect(commands.indexOf("plugin_wasm_load")).toBeLessThan(
        commands.indexOf("plugin_finalize_staged_update")
      )
      expect(mockApplyWasmCapabilityGrant).toHaveBeenCalledWith(decision, {
        offeredPermissions: manifest.permissions,
      })
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_uninstall", expect.anything())
    })

    it("discards a staged bundle if consent names a different plugin", async () => {
      const { manager } = setup()
      await expect(
        manager.installWasmPluginFromLocalFile("/tmp/p.zip", { ...decision, pluginId: "other" })
      ).rejects.toThrow("capability decision")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: manifest.id,
        transactionId: "wasm-txn-1",
      })
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_commit_staged_update", expect.anything())
      expect(mockApplyWasmCapabilityGrant).not.toHaveBeenCalled()
    })

    it("restores the previous package projection after registration fails without uninstalling its files", async () => {
      const { store, old, manager } = setup(true)
      store.installPlugin.mockRejectedValueOnce(new Error("store failed"))
      await expect(manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)).rejects.toThrow(
        "store failed"
      )
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: manifest.id,
        transactionId: "wasm-txn-1",
      })
      expect(store.plugins[manifest.id].manifest.version).toBe("1.0.0")
      expect(store.plugins[manifest.id].config).toEqual(old.config)
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_uninstall", expect.anything())
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "plugin_finalize_staged_update",
        expect.anything()
      )
    })

    it.each(["fresh", "update", "metadata-only"])(
      "preserves provider ownership only for a pre-existing install on %s rollback",
      async (kind) => {
        const { store, old, manager } = setup(kind === "update")
        if (kind === "metadata-only") {
          ;(getPlugin as jest.Mock).mockResolvedValueOnce({
            id: manifest.id,
            version: old.manifest.version,
            manifest: old.manifest,
          })
        }
        let owners: string | null = null
        setAuthProviderOwnershipStore({
          read: () => owners,
          write: (value) => {
            owners = value
          },
        })
        const provider = {
          id: "rollback-auth",
          label: "Auth",
          getSessions: async () => [],
          createSession: jest.fn(),
          removeSession: async () => {},
        }
        try {
          if (kind !== "fresh") claimAuthProviderOwnership(provider.id, manifest.id)
          store.installPlugin.mockImplementationOnce(async () => {
            createAuthAPI(manifest.id, { hasPermission: () => true }).registerProvider(provider)()
            throw new Error("provider install failed")
          })
          await expect(
            manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)
          ).rejects.toThrow("provider install failed")
          if (kind === "fresh") {
            expect(store.plugins[manifest.id]).toBeUndefined()
            expect(() => claimAuthProviderOwnership(provider.id, "new-owner")).not.toThrow()
          } else {
            if (kind === "update") expect(store.plugins[manifest.id].manifest.version).toBe("1.0.0")
            expect(() => claimAuthProviderOwnership(provider.id, "new-owner")).toThrow(
              /owned by another plugin/
            )
            expect(() => claimAuthProviderOwnership(provider.id, manifest.id)).not.toThrow()
          }
        } finally {
          __resetAuthRegistryForTesting()
          setAuthProviderOwnershipStore(null)
        }
      }
    )

    it("restores grants even when metadata rollback fails", async () => {
      const { store, manager } = setup(true)
      store.installPlugin.mockRejectedValueOnce(new Error("registration failed"))
      const { deletePlugin } = await import("@/lib/db/plugins")
      ;(deletePlugin as jest.Mock).mockRejectedValueOnce(new Error("db restore failed"))
      await expect(manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)).rejects.toThrow(
        "metadata rollback: Error: db restore failed"
      )
      expect(mockApplyWasmCapabilityGrant).toHaveBeenLastCalledWith({
        pluginId: manifest.id,
        grantedPermissions: [],
        grantedPreopens: [],
      })
    })

    it("uses the same deferred rollback for GitHub installs", async () => {
      const { result, store, manager } = setup(true)
      store.installPlugin.mockRejectedValueOnce(new Error("github registration failed"))
      mockInvoke.mockImplementation(async (command) => {
        if (command === "plugin_install_from_github")
          return { ...result, repo: "acme/plugin", gitRef: PINNED_SHA }
        return undefined
      })
      await expect(manager.installPluginFromGithub("acme/plugin", PINNED_SHA)).rejects.toThrow(
        "github registration failed"
      )
      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_install_from_github",
        expect.objectContaining({ deferCommit: true, gitRef: PINNED_SHA })
      )
      // A failed install records no origin.
      expect(
        jest.requireMock("@/lib/db/plugin-install-origins").putInstallOrigin
      ).not.toHaveBeenCalledWith(expect.objectContaining({ pluginId: manifest.id }))
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: manifest.id,
        transactionId: "wasm-txn-1",
      })
      expect(store.plugins[manifest.id].manifest.version).toBe("1.0.0")
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_uninstall", expect.anything())
    })

    it("retains the transaction backup while failed runtime cleanup still owns effects", async () => {
      const { store, manager } = setup(true)
      store.installPlugin.mockRejectedValueOnce(new Error("registration failed"))
      jest
        .spyOn(
          manager as unknown as { hasUnresolvedActivationResources(id: string): boolean },
          "hasUnresolvedActivationResources"
        )
        .mockReturnValueOnce(false)
        .mockReturnValue(true)
      jest.spyOn(manager, "unloadPlugin").mockRejectedValueOnce(new Error("runtime still live"))
      await expect(manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)).rejects.toThrow(
        "runtime still live"
      )
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_discard_staged_update", expect.anything())
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_uninstall", expect.anything())
    })

    it("restores previous grants after finalization fails", async () => {
      const { result, store, manager } = setup(true)
      const snapshotRows = [
        {
          pluginId: manifest.id,
          permission: "clipboard:read",
          decision: "default" as const,
          revoked: true,
          grantedAt: 1,
        },
      ]
      jest.mocked(snapshotPermissionDecisions).mockResolvedValueOnce(snapshotRows)
      mockInvoke.mockImplementation(async (command) => {
        if (command === "plugin_wasm_install_from_file") return result
        if (command === "plugin_wasm_load") return { generation: "preload-new" }
        if (command === "plugin_finalize_staged_update") throw new Error("finalize failed")
        return undefined
      })
      await expect(manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)).rejects.toThrow(
        "finalize failed"
      )
      expect(mockInvoke).toHaveBeenCalledWith("plugin_wasm_unload", {
        pluginId: manifest.id,
        generation: "preload-new",
      })
      const commands = mockInvoke.mock.calls.map(([command]) => command)
      expect(commands.indexOf("plugin_wasm_unload")).toBeLessThan(
        commands.indexOf("plugin_discard_staged_update")
      )
      expect(store.plugins[manifest.id].manifest.version).toBe("1.0.0")
      expect(mockApplyWasmCapabilityGrant).toHaveBeenLastCalledWith({
        pluginId: manifest.id,
        grantedPermissions: [],
        grantedPreopens: [],
      })
      // The saved decisions taken before the replacement come back as they were.
      expect(jest.mocked(restorePermissionDecisions)).toHaveBeenCalledWith(
        manifest.id,
        snapshotRows
      )
    })

    describe("data the failed replacement migrated", () => {
      const restoreDataTakenSince = () =>
        jest.requireMock("@/lib/plugin/dexie/data-rollback").restoreDataTakenSince as jest.Mock

      // The old 1.0.0 package was enabled; the new one is committed and starts
      // (where its migration runs), then its activation or the finalization fails.
      function enabledReplacementThatFails(failAt: "activation" | "finalize" = "finalize") {
        const state = setup(true)
        state.old.status = "enabled"
        jest.spyOn(state.manager, "disablePlugin").mockImplementation(async () => {
          state.store.plugins[manifest.id].status = "disabled"
        })
        jest.spyOn(state.manager, "unloadPlugin").mockImplementation(async () => {
          state.store.plugins[manifest.id].status = "installed"
        })
        const enable = jest.spyOn(state.manager, "enablePlugin").mockImplementation(async () => {
          state.store.plugins[manifest.id].status = "enabled"
        })
        if (failAt === "activation")
          enable.mockImplementationOnce(async () => {
            throw new Error("activation failed")
          })
        mockInvoke.mockImplementation(async (command) => {
          if (command === "plugin_wasm_install_from_file") return state.result
          if (command === "plugin_finalize_staged_update") throw new Error("finalize failed")
          return undefined
        })
        restoreDataTakenSince().mockClear()
        return { ...state, enable }
      }

      it.each(["activation", "finalize"] as const)(
        "puts it back from this install's snapshot before the old package resumes (%s fails)",
        async (failAt) => {
          const { store, manager, enable } = enabledReplacementThatFails(failAt)
          restoreDataTakenSince().mockImplementationOnce(async () => {
            // The old package is back on disk before its data is.
            expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
              pluginId: manifest.id,
              transactionId: "wasm-txn-1",
            })
            return "restored"
          })
          const startedBefore = Date.now()
          await expect(
            manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)
          ).rejects.toThrow(new RegExp(`^Failed to install plugin: ${failAt} failed$`))
          expect(restoreDataTakenSince()).toHaveBeenCalledTimes(1)
          const [, pluginId, version, since] = restoreDataTakenSince().mock.calls[0]
          expect([pluginId, version]).toEqual([manifest.id, "1.0.0"])
          // Only snapshots this install took count, not older ones.
          expect(since).toBeGreaterThanOrEqual(startedBefore)
          expect(restoreDataTakenSince().mock.invocationCallOrder[0]).toBeLessThan(
            enable.mock.invocationCallOrder.at(-1)!
          )
          expect(store.plugins[manifest.id]).toMatchObject({
            status: "enabled",
            manifest: { version: "1.0.0" },
          })
        }
      )

      it("keeps the old package stopped and says why when no snapshot brings the data back", async () => {
        const { store, manager, enable } = enabledReplacementThatFails()
        const db = jest.requireMock("@/lib/db/schema").getDb()
        await db.pluginDexieMeta.put({
          pluginId: manifest.id,
          tableNames: [],
          dexieVersion: 1,
          appliedAt: 1,
          appliedMigrationVersion: 2,
        })
        restoreDataTakenSince().mockResolvedValueOnce("unavailable")
        try {
          await expect(
            manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)
          ).rejects.toThrow(/finalize failed; data rollback: .*data was migrated to v2/)
          // Only the replacement's own start; the 1.0.0 package would refuse the data.
          expect(enable).toHaveBeenCalledTimes(1)
          expect(store.plugins[manifest.id]).toMatchObject({
            status: "error",
            error: expect.stringContaining("data was migrated to v2"),
            manifest: { version: "1.0.0" },
          })
        } finally {
          await db.pluginDexieMeta.delete(manifest.id)
        }
      })

      it("leaves the plugin stopped when the restore itself fails", async () => {
        const { store, manager, enable } = enabledReplacementThatFails()
        restoreDataTakenSince().mockRejectedValueOnce(new Error("snapshot unreadable"))
        await expect(
          manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)
        ).rejects.toThrow("data rollback: snapshot unreadable")
        expect(enable).toHaveBeenCalledTimes(1)
        expect(store.plugins[manifest.id]).toMatchObject({
          status: "error",
          error: "snapshot unreadable",
        })
      })

      it("touches no data when a fresh install fails", async () => {
        const { manager, result } = setup()
        mockInvoke.mockImplementation(async (command) => {
          if (command === "plugin_wasm_install_from_file") return result
          if (command === "plugin_finalize_staged_update") throw new Error("finalize failed")
          return undefined
        })
        restoreDataTakenSince().mockClear()
        await expect(
          manager.installWasmPluginFromLocalFile("/tmp/p.zip", decision)
        ).rejects.toThrow("finalize failed")
        expect(restoreDataTakenSince()).not.toHaveBeenCalled()
      })
    })
  })

  describe("installPlugin rollback (PR1)", () => {
    // Helpers — build a fresh store mock that records which lifecycle calls
    // landed so the rollback assertions can check we walked the right tape.
    function makeStore() {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
        uninstallPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
        uninstallPlugin: jest.fn(async (pluginId: string) => {
          delete store.plugins[pluginId]
        }),
      }
      return store
    }

    it("rolls back backend install + store row when signature verification fails", async () => {
      const store = makeStore()
      mockGetState.mockReturnValue(store)
      // Configure verifier to demand signatures + reject this plugin.
      mockVerifier.getConfig.mockReturnValueOnce({
        requireSignatures: true,
        allowUntrusted: false,
      })
      mockVerifier.verify.mockResolvedValueOnce({
        transactionId: "local-txn",
        valid: false,
        reason: "bad sig",
      })

      const manifest = createManifest("sig-fail-plugin")
      mockInvoke
        // 1st invoke: plugin_install (backend succeeds)
        .mockResolvedValueOnce({
          transactionId: "local-txn",
          manifest,
          path: "/plugins/sig-fail-plugin",
        })
        // 2nd invoke (during rollback): plugin_uninstall
        .mockResolvedValueOnce(undefined)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.installPlugin("/tmp/sig-fail")).rejects.toThrow(
        /Failed to install plugin/i
      )

      // Backend install was undone via plugin_uninstall.
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: "sig-fail-plugin",
        transactionId: "local-txn",
      })
      // Store discovery + install never landed (signature check is before
      // those), so no store cleanup expected.
      expect(store.discoverPlugin).not.toHaveBeenCalled()
      expect(store.installPlugin).not.toHaveBeenCalled()
      expect(store.uninstallPlugin).not.toHaveBeenCalled()
    })

    it("rolls back store row + backend install when permission registration throws", async () => {
      const store = makeStore()
      mockGetState.mockReturnValue(store)
      const manifest = {
        ...createManifest("perm-fail-plugin"),
        permissions: ["filesystem:read"],
      }
      mockInvoke
        .mockResolvedValueOnce({ transactionId: "local-txn", manifest, path: "/plugins/perm-fail" })
        .mockResolvedValueOnce(undefined) // plugin_uninstall during rollback

      // registerPlugin on the permission guard throws — exercises the
      // try/catch that promotes silent permission-registration failures
      // to a rollback-worthy error.
      mockGuard.registerPlugin.mockImplementationOnce(() => {
        throw new Error("dexie write blew up")
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.installPlugin("/tmp/perm-fail")).rejects.toThrow(
        /Permission registration failed/i
      )

      // Store row was cleaned up.
      expect(store.uninstallPlugin).toHaveBeenCalledWith(
        "perm-fail-plugin",
        expect.objectContaining({ skipFileRemoval: true })
      )
      // Backend uninstall ran.
      expect(mockInvoke).toHaveBeenCalledWith("plugin_discard_staged_update", {
        pluginId: "perm-fail-plugin",
        transactionId: "local-txn",
      })
    })

    it("does not call plugin_uninstall when backend install itself never succeeded", async () => {
      const store = makeStore()
      mockGetState.mockReturnValue(store)
      mockInvoke.mockRejectedValueOnce(new Error("disk full"))

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(manager.installPlugin("/tmp/never")).rejects.toThrow(/Failed to install/i)

      // The only invoke call was the failed plugin_install — no rollback
      // call should have followed.
      const uninstallCalls = mockInvoke.mock.calls.filter((call) => call[0] === "plugin_uninstall")
      expect(uninstallCalls).toHaveLength(0)
      expect(store.discoverPlugin).not.toHaveBeenCalled()
    })

    it("rollback step failures do not prevent the install error from surfacing", async () => {
      const store = makeStore()
      mockGetState.mockReturnValue(store)
      mockVerifier.getConfig.mockReturnValueOnce({
        requireSignatures: true,
        allowUntrusted: false,
      })
      mockVerifier.verify.mockResolvedValueOnce({
        transactionId: "local-txn",
        valid: false,
        reason: "bad sig",
      })

      const manifest = createManifest("noisy-rollback-plugin")
      mockInvoke
        .mockResolvedValueOnce({ transactionId: "local-txn", manifest, path: "/plugins/noisy" })
        // Backend plugin_uninstall ALSO fails — we still expect the
        // original install error to reach the caller.
        .mockRejectedValueOnce(new Error("disk locked"))

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(manager.installPlugin("/tmp/noisy")).rejects.toThrow(/Failed to install plugin/i)
    })

    it("public rollbackInstallation cleans an already-installed plugin row", async () => {
      const store = makeStore()
      // Pretend an earlier install already left a row in place.
      const manifest = createManifest("public-rollback")
      store.plugins["public-rollback"] = {
        manifest,
        status: "installed",
        source: "local" as never,
        path: "/plugins/public-rollback",
        config: {},
        installedAt: new Date(),
      }
      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValueOnce(undefined) // plugin_uninstall

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.rollbackInstallation("public-rollback", "config persist failed")

      expect(store.uninstallPlugin).toHaveBeenCalledWith(
        "public-rollback",
        expect.objectContaining({ skipFileRemoval: true })
      )
      expect(mockInvoke).toHaveBeenCalledWith("plugin_uninstall", {
        pluginId: "public-rollback",
      })
    })

    it.each([false, true])(
      "public rollback releases ownership only after a fresh install (previous=%s)",
      async (previous) => {
        const store = makeStore()
        const manifest = createManifest("public-auth-rollback")
        if (previous)
          store.discoverPlugin(
            { ...manifest, version: "0.1.0" },
            "local",
            "/plugins/public-auth-rollback"
          )
        mockGetState.mockReturnValue(store)
        mockInvoke.mockImplementation(async (command) =>
          command === "plugin_stage_from_directory"
            ? { manifest, path: "/plugins/public-auth-rollback", transactionId: "public-auth-txn" }
            : undefined
        )
        let owners: string | null = null
        setAuthProviderOwnershipStore({
          read: () => owners,
          write: (value) => {
            owners = value
          },
        })
        try {
          const manager = new PluginManager({ pluginDirectory: "/plugins" })
          if (previous) claimAuthProviderOwnership("public-rollback-auth", manifest.id)
          await manager.installPlugin("/tmp/public-auth-rollback")
          claimAuthProviderOwnership("public-rollback-auth", manifest.id)
          await manager.rollbackInstallation(manifest.id, "config persist failed")
          expect(store.plugins[manifest.id]).toBeUndefined()
          if (previous)
            expect(() => claimAuthProviderOwnership("public-rollback-auth", "new-owner")).toThrow(
              /owned by another plugin/
            )
          else
            expect(() =>
              claimAuthProviderOwnership("public-rollback-auth", "new-owner")
            ).not.toThrow()
        } finally {
          setAuthProviderOwnershipStore(null)
        }
      }
    )

    it("public rollbackInstallation is a no-op when the plugin row no longer exists", async () => {
      const store = makeStore()
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.rollbackInstallation("ghost-plugin", "config persist failed")
      expect(store.uninstallPlugin).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalled()
    })
  })

  describe("scanPlugins", () => {
    it.each(["repowiki", "cognia-laya-guard"] as const)(
      "discovers the verified desktop package %s on restart and respects removal",
      async (directory) => {
        const catalog = jest.requireActual(
          "@/lib/plugin/distribution/bundled-plugins.generated.json"
        )
        const entry = catalog.entries[directory]
        const manifest = {
          ...createManifest(entry.id),
          version: entry.version,
          type: "python",
          main: undefined,
          pythonMain: "main.py",
          capabilities: ["python"],
        } as PluginManifest
        const path = `/plugins/${entry.id}`
        const removedPlugins: Record<string, boolean> = {}
        const store = {
          plugins: {} as Record<string, Plugin>,
          removedPlugins,
          setPluginError: jest.fn(),
          setPluginStatus: jest.fn(),
          discoverPlugin: jest.fn(
            (manifest: PluginManifest, source: Plugin["source"], path: string) => {
              store.plugins[manifest.id] = {
                manifest,
                source,
                path,
                status: "installed",
                config: {},
              }
            }
          ),
          installPlugin: jest.fn(async () => undefined),
        }
        mockGetState.mockReturnValue(store)
        const origin = jest.requireMock("@/lib/db/plugin-install-origins").getInstallOrigin
        origin.mockResolvedValue({
          pluginId: entry.id,
          version: entry.version,
          origin: { kind: "builtin" },
        })
        mockVerifier.getConfig.mockReturnValue({ requireSignatures: true, allowUntrusted: false })
        mockVerifier.verify.mockResolvedValue({ valid: false })
        let valid = true
        mockInvoke.mockImplementation(async (command: string) => {
          if (command === "plugin_scan_directory")
            return [{ manifest, path, source: "local", installRootKind: "installed" }]
          if (command === "plugin_verify_installed_inventory") return valid
          throw new Error(command)
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", runtimeProfile: "tauri" })
        const scan = async () =>
          (await manager.scanPlugins()).filter((row) => row.manifest.id === entry.id)
        try {
          expect(await scan()).toMatchObject([{ path, source: "builtin" }])
          expect(await scan()).toHaveLength(1)
          expect(mockInvoke).toHaveBeenCalledWith("plugin_verify_installed_inventory", {
            pluginId: entry.id,
            expectedFiles: entry.files,
          })
          expect(store.plugins[entry.id].status).toBe("installed")
          valid = false
          expect(await scan()).toEqual([])
          await expect(manager.loadPlugin(entry.id)).rejects.toThrow(/verification/i)
          valid = true
          removedPlugins[entry.id] = true
          expect(await scan()).toEqual([])
          mockVerifier.getConfig.mockReturnValue({ requireSignatures: false, allowUntrusted: true })
          expect(await scan()).toEqual([])
          mockVerifier.getConfig.mockReturnValue({ requireSignatures: true, allowUntrusted: false })
          delete removedPlugins[entry.id]
          origin.mockResolvedValue({
            pluginId: entry.id,
            version: entry.version,
            origin: { kind: "local" },
          })
          expect(await scan()).toEqual([])
        } finally {
          manager.dispose()
          mockVerifier.getConfig.mockReturnValue({ requireSignatures: false, allowUntrusted: true })
        }
      }
    )

    it.each([false, true])(
      "keeps one canonical builtin UI for its seeded runtime companion (strict signatures: %s)",
      async (strict) => {
        const { getBrowserBuiltinRegistryEntry } = await import("./browser-builtin-registry")
        const entry = getBrowserBuiltinRegistryEntry("cognia-office")!
        expect(entry.manifest.nodeRuntime).toBeDefined()
        const store = {
          plugins: {} as Record<string, Plugin>,
          discoverPlugin: jest.fn(
            (manifest: PluginManifest, source: Plugin["source"], path: string) => {
              store.plugins[manifest.id] = {
                manifest,
                source,
                path,
                status: "installed",
                config: {},
              }
            }
          ),
          installPlugin: jest.fn(async () => undefined),
        }
        mockGetState.mockReturnValue(store)
        jest.requireMock("@/lib/db/plugin-install-origins").getInstallOrigin.mockResolvedValue({
          pluginId: entry.manifest.id,
          version: entry.manifest.version,
          origin: { kind: "builtin" },
        })
        mockVerifier.getConfig.mockReturnValue({
          requireSignatures: strict,
          allowUntrusted: !strict,
        })
        mockVerifier.verify.mockResolvedValue({ valid: false })
        mockInvoke.mockImplementation(async (command: string) => {
          if (command === "plugin_scan_directory")
            return [{ manifest: entry.manifest, path: "/plugins/cognia-office", source: "local" }]
          if (command === "plugin_verify_installed_inventory") return true
          throw new Error(command)
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", runtimeProfile: "tauri" })
        const discovered = await manager.scanPlugins()
        expect(store.plugins[entry.manifest.id]).toMatchObject({
          source: "builtin",
          path: entry.path,
        })
        expect(
          discovered.filter((plugin) => plugin.manifest.id === entry.manifest.id)
        ).toHaveLength(1)
        expect(
          store.discoverPlugin.mock.calls.filter(([manifest]) => manifest.id === entry.manifest.id)
        ).toHaveLength(1)
        expect(mockVerifier.verify).not.toHaveBeenCalledWith("/plugins/cognia-office")
        expect(mockInvoke).toHaveBeenCalledWith("plugin_verify_installed_inventory", {
          pluginId: entry.manifest.id,
          expectedFiles: jest.requireActual(
            "@/lib/plugin/distribution/bundled-plugins.generated.json"
          ).entries["cognia-office"].files,
        })
        expect(mockInvoke).toHaveBeenCalledWith("plugin_scan_directory", { directory: "/plugins" })
        mockVerifier.getConfig.mockReturnValue({ requireSignatures: false, allowUntrusted: true })
      }
    )

    it.each(["origin", "version", "path", "runtime", "inventory"])(
      "does not exempt an unrelated local install with a matching builtin id (%s mismatch)",
      async (mismatch) => {
        const { getBrowserBuiltinRegistryEntry } = await import("./browser-builtin-registry")
        const entry = getBrowserBuiltinRegistryEntry("cognia-office")!
        const manifest = {
          ...entry.manifest,
          ...(mismatch === "version" ? { version: "99.0.0" } : {}),
          ...(mismatch === "runtime"
            ? { nodeRuntime: { directory: "other", entry: "probe.mjs" } }
            : {}),
        }
        const diskPath = mismatch === "path" ? "/another/cognia-office" : "/plugins/cognia-office"
        const store = {
          plugins: {} as Record<string, Plugin>,
          discoverPlugin: jest.fn(
            (manifest: PluginManifest, source: Plugin["source"], path: string) => {
              store.plugins[manifest.id] = {
                manifest,
                source,
                path,
                status: "installed",
                config: {},
              }
            }
          ),
          installPlugin: jest.fn(async () => undefined),
        }
        mockGetState.mockReturnValue(store)
        jest.requireMock("@/lib/db/plugin-install-origins").getInstallOrigin.mockResolvedValue({
          version: entry.manifest.version,
          origin: { kind: mismatch === "origin" ? "local" : "builtin" },
        })
        mockVerifier.getConfig.mockReturnValue({ requireSignatures: true, allowUntrusted: false })
        mockVerifier.verify.mockResolvedValue({ valid: false })
        mockInvoke.mockImplementation(async (command: string) => {
          if (command === "plugin_scan_directory")
            return [{ manifest, path: diskPath, source: "local" }]
          if (command === "plugin_verify_installed_inventory") return mismatch !== "inventory"
          throw new Error(command)
        })
        await new PluginManager({
          pluginDirectory: "/plugins",
          runtimeProfile: "tauri",
        }).scanPlugins()
        expect(mockVerifier.verify).toHaveBeenCalledWith(diskPath)
        expect(store.plugins[entry.manifest.id]).toMatchObject({
          source: "builtin",
          path: entry.path,
        })
        mockVerifier.getConfig.mockReturnValue({ requireSignatures: false, allowUntrusted: true })
      }
    )

    it("discovers browser built-ins without calling native directory scan in browser runtime", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn(
          (
            manifest: PluginManifest,
            source: string,
            path: string,
            options?: Record<string, unknown>
          ) => {
            store.plugins[manifest.id] = {
              manifest,
              status: "discovered",
              source: source as never,
              path,
              descriptor: options?.descriptor as Plugin["descriptor"],
              config: {},
            }
          }
        ),
        installPlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = {
            ...plugin,
            status: "installed",
            installedAt: new Date(),
          }
        }),
      }

      mockGetState.mockReturnValue(store)

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })

      await manager.scanPlugins()

      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_scan_directory", expect.anything())
      expect(store.discoverPlugin).toHaveBeenCalledWith(
        expect.objectContaining({ id: "cognia-clipboard-tools" }),
        "builtin",
        "builtin://cognia-clipboard-tools",
        expect.objectContaining({
          installRootKind: "builtin",
          descriptor: expect.objectContaining({
            installRoot: expect.objectContaining({ kind: "builtin" }),
          }),
        })
      )
    })

    it("every scanned browser builtin declares a valid browser runtime availability", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn(
          (
            manifest: PluginManifest,
            source: string,
            path: string,
            options?: Record<string, unknown>
          ) => {
            store.plugins[manifest.id] = {
              manifest,
              status: "discovered",
              source: source as never,
              path,
              descriptor: options?.descriptor as Plugin["descriptor"],
              config: {},
            }
          }
        ),
        installPlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = {
            ...plugin,
            status: "installed",
            installedAt: new Date(),
          }
        }),
      }

      mockGetState.mockReturnValue(store)

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })

      await manager.scanPlugins()

      // Every plugin in the browser builtin registry must DECLARE its browser
      // runtime compatibility with a valid availability value. An explicit
      // `blocked` (e.g. cognia-computer-use, which needs a desktop to drive) is
      // fine — what must never recur is a missing block (workspace-tools /
      // web-tools) or an out-of-enum value (workflow-ai's "available",
      // screenshot's "partial"), both of which silently blocked the plugin
      // in browser mode before the manifest conformance sweep.
      expect(store.discoverPlugin).toHaveBeenCalled()
      for (const call of store.discoverPlugin.mock.calls) {
        const [manifest] = call as [PluginManifest]
        const browser = manifest.runtimeCompatibility?.browser
        expect(`${manifest.id}: ${browser?.availability}`).toMatch(
          new RegExp(`^${manifest.id}: (supported|degraded|blocked)$`)
        )
      }
    })

    it("should mark newly scanned plugins as installed in store", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
      }

      mockGetState.mockReturnValue(store)

      const manifest = createManifest("scanned-plugin")
      mockInvoke.mockResolvedValueOnce([
        {
          manifest,
          path: "/plugins/scanned-plugin",
        },
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.scanPlugins()

      expect(store.plugins["scanned-plugin"]).toBeDefined()
      expect(store.plugins["scanned-plugin"].status).toBe("installed")
      expect(store.plugins["scanned-plugin"].installedAt).toEqual(expect.any(Date))
      // With requireSignatures=false and allowUntrusted=true, verify is skipped
    })

    it("should pass through backend source metadata when scanning plugins", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
      }

      mockGetState.mockReturnValue(store)

      const manifest = createManifest("dev-scanned-plugin")
      mockInvoke.mockResolvedValueOnce([
        {
          manifest,
          path: "/plugins/dev-scanned-plugin",
          source: "dev",
          installRootKind: "dev",
        },
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.scanPlugins()

      expect(store.discoverPlugin).toHaveBeenCalledWith(
        manifest,
        "dev",
        "/plugins/dev-scanned-plugin",
        expect.objectContaining({
          installRootKind: "dev",
          descriptor: expect.objectContaining({
            source: "dev",
            installRoot: expect.objectContaining({ kind: "dev" }),
          }),
        })
      )
    })

    it("refreshes existing plugin identity when scan reports a new source", async () => {
      const manifest = createManifest("source-shift-plugin")
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {
          "source-shift-plugin": {
            manifest,
            status: "enabled",
            source: "local",
            path: "/plugins/source-shift-plugin",
            config: {},
          },
        },
        discoverPlugin: jest.fn(
          (
            nextManifest: PluginManifest,
            source: string,
            path: string,
            options?: Record<string, unknown>
          ) => {
            const existing = store.plugins[nextManifest.id]
            store.plugins[nextManifest.id] = {
              ...existing,
              manifest: nextManifest,
              source: source as never,
              path,
              descriptor: options?.descriptor as Plugin["descriptor"],
            } as Plugin
          }
        ),
        installPlugin: jest.fn(async () => undefined),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValueOnce([
        {
          manifest,
          path: "/plugins/source-shift-plugin",
          source: "marketplace",
          installRootKind: "installed",
        },
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.scanPlugins()

      expect(store.discoverPlugin).toHaveBeenCalledWith(
        manifest,
        "marketplace",
        "/plugins/source-shift-plugin",
        expect.objectContaining({
          descriptor: expect.objectContaining({
            identity: expect.objectContaining({
              canonicalId: "source-shift-plugin",
              observedSources: ["local", "marketplace"],
              activeSource: "marketplace",
            }),
          }),
        })
      )
      // Built-ins discovered by the same scan may install themselves; the
      // assertion under test is that the *existing* plugin isn't reinstalled.
      expect(store.installPlugin).not.toHaveBeenCalledWith("source-shift-plugin")
    })

    it("should skip invalid manifests", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(async () => undefined),
      }

      mockGetState.mockReturnValue(store)

      const invalidManifest: PluginManifest = {
        id: "invalid-plugin",
        name: "Invalid",
        version: "1.0.0",
        description: "missing main",
        type: "frontend",
        capabilities: ["tools"],
      }

      mockInvoke.mockResolvedValueOnce([
        {
          manifest: invalidManifest,
          path: "/plugins/invalid-plugin",
        },
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.scanPlugins()

      // Built-ins are still discovered on the tauri profile; the invalid
      // directory entry itself must be skipped.
      const discoveredIds = (store.discoverPlugin as jest.Mock).mock.calls.map(
        (c) => (c[0] as PluginManifest).id
      )
      expect(discoveredIds).not.toContain("invalid-plugin")
      expect(store.plugins["invalid-plugin"]).toBeUndefined()
    })

    it("surfaces capability validation diagnostics through descriptor compatibility metadata", async () => {
      const store: {
        plugins: Record<string, Plugin>
        discoverPlugin: jest.Mock
        installPlugin: jest.Mock
      } = {
        plugins: {},
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          const p = store.plugins[pluginId]
          if (p) {
            store.plugins[pluginId] = {
              ...p,
              status: "installed",
              installedAt: new Date(),
            }
          }
        }),
      }

      mockGetState.mockReturnValue(store)

      // `processors` is still an `experimental` capability in the host
      // contract, so it emits a `plugin.capability.experimental` warning.
      // (The previously-used `themes` capability was promoted
      // partial→supported and no longer produces a diagnostic.)
      const manifest: PluginManifest = {
        ...createManifest("processors-plugin"),
        capabilities: ["processors"],
      }

      mockInvoke.mockResolvedValueOnce([
        {
          manifest,
          path: "/plugins/processors-plugin",
        },
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.scanPlugins()

      expect(store.discoverPlugin).toHaveBeenCalledWith(
        manifest,
        "local",
        "/plugins/processors-plugin",
        expect.objectContaining({
          compatibilityDiagnostics: expect.arrayContaining([
            expect.objectContaining({
              code: "manifest.capabilities.plugin.capability.experimental",
              severity: "warning",
            }),
          ]),
          descriptor: expect.objectContaining({
            compatibility: expect.objectContaining({
              diagnostics: expect.arrayContaining([
                expect.objectContaining({
                  code: "manifest.capabilities.plugin.capability.experimental",
                  severity: "warning",
                }),
              ]),
            }),
          }),
        })
      )
    })
  })

  describe("browser runtime activation", () => {
    it("loads a browser-compatible builtin plugin and registers its tools", async () => {
      Object.defineProperty(global.navigator, "clipboard", {
        configurable: true,
        value: {
          readText: jest.fn().mockResolvedValue("browser clipboard"),
          writeText: jest.fn().mockResolvedValue(undefined),
        },
      })

      const store = {
        plugins: {} as Record<string, Plugin>,
        discoverPlugin: jest.fn(
          (
            manifest: PluginManifest,
            source: string,
            path: string,
            options?: Record<string, unknown>
          ) => {
            store.plugins[manifest.id] = {
              manifest,
              status: "discovered",
              source: source as never,
              path,
              descriptor: options?.descriptor as Plugin["descriptor"],
              config: {},
            }
          }
        ),
        installPlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = {
            ...plugin,
            status: "installed",
            installedAt: new Date(),
          }
        }),
        loadPlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "loaded" }
        }),
        enablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "enabled" }
        }),
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(
          (pluginId: string, tool: NonNullable<Plugin["tools"]>[number]) => {
            const plugin = store.plugins[pluginId]
            store.plugins[pluginId] = {
              ...plugin,
              tools: [...(plugin.tools || []), tool],
            }
          }
        ),
        registerPluginCommand: jest.fn(
          (pluginId: string, command: NonNullable<Plugin["commands"]>[number]) => {
            const plugin = store.plugins[pluginId]
            store.plugins[pluginId] = {
              ...plugin,
              commands: [...(plugin.commands || []), command],
            }
          }
        ),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })

      await manager.scanPlugins()

      // Regression guard for the dormant-messaging activation: a plugin
      // subscribed to the global bus must actually receive the host's
      // lifecycle events, and the IPC manager must learn about the plugin.
      resetMessageBus()
      resetPluginIPC()
      const enabledEvents: string[] = []
      getMessageBus().on(SystemEvents.PLUGIN_ENABLED, (event) => {
        enabledEvents.push((event.payload as { pluginId: string }).pluginId)
      })

      await manager.enablePlugin("cognia-clipboard-tools")

      expect(store.registerPluginTool).toHaveBeenCalledWith(
        "cognia-clipboard-tools",
        expect.objectContaining({ name: "clipboard_status" })
      )
      expect(manager.getRegistry().getTool("clipboard_status")).toBeDefined()
      expect(store.plugins["cognia-clipboard-tools"].status).toBe("enabled")
      // Host emitted PLUGIN_ENABLED on the bus, and load registered the plugin
      // with the IPC manager (so its exposed-method registry exists).
      expect(enabledEvents).toContain("cognia-clipboard-tools")
      expect(getPluginIPC().getAllExposedMethods().has("cognia-clipboard-tools")).toBe(true)
    })

    it("recovers a plugin stuck in error status instead of dead-ending on the status guard", async () => {
      // Regression: a plugin left in `status: "error"` dead-ends every
      // activation retry on the store guards ("cannot be enabled from status:
      // error"), so the failure re-dispatches on every activation event and the
      // activation breaker can never observe a real recovery. enablePlugin must
      // heal the errored plugin back to a loadable resting state and re-run
      // load + activate.
      Object.defineProperty(global.navigator, "clipboard", {
        configurable: true,
        value: {
          readText: jest.fn().mockResolvedValue("browser clipboard"),
          writeText: jest.fn().mockResolvedValue(undefined),
        },
      })

      const store = {
        plugins: {} as Record<string, Plugin>,
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = {
            ...store.plugins[pluginId],
            status: "installed",
            installedAt: new Date(),
          }
        }),
        loadPlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "loaded" }
        }),
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(),
        registerPluginCommand: jest.fn(),
        setPluginStatus: jest.fn((pluginId: string, status: Plugin["status"]) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status }
        }),
        setPluginError: jest.fn((pluginId: string, error: string | null) => {
          store.plugins[pluginId] = {
            ...store.plugins[pluginId],
            error: error ?? undefined,
            ...(error === null ? {} : { status: "error" as const }),
          }
        }),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      await manager.scanPlugins()

      // First enable succeeds and leaves the runtime loaded.
      await manager.enablePlugin("cognia-clipboard-tools")
      expect(store.plugins["cognia-clipboard-tools"].status).toBe("enabled")

      // Simulate the plugin having been driven into the dead-end error status
      // (as a failed activation would leave it).
      store.setPluginError("cognia-clipboard-tools", "boom")
      expect(store.plugins["cognia-clipboard-tools"].status).toBe("error")

      // The retry must heal it — clear the error, reset to a loadable resting
      // state, and re-run load + activate — rather than throw the guard error.
      await expect(manager.enablePlugin("cognia-clipboard-tools")).resolves.not.toThrow()

      expect(store.setPluginError).toHaveBeenCalledWith("cognia-clipboard-tools", null)
      expect(store.setPluginStatus).toHaveBeenCalledWith("cognia-clipboard-tools", "installed")
      expect(store.plugins["cognia-clipboard-tools"].status).toBe("enabled")
    })

    it("enables a builtin plugin without signature verification even when signatures are required", async () => {
      // Built-ins are statically bundled into the renderer (path
      // `builtin://<id>`, no on-disk signature.json) and trusted by
      // construction. With the default-on `requireSignatures` policy, the
      // verifier would reject them ("Signature required but not found"), so
      // the enable path must exempt `source === "builtin"` — mirroring the
      // scan path, which never verifies built-ins.
      Object.defineProperty(global.navigator, "clipboard", {
        configurable: true,
        value: {
          readText: jest.fn().mockResolvedValue("browser clipboard"),
          writeText: jest.fn().mockResolvedValue(undefined),
        },
      })

      // Real-world policy: signatures required, untrusted signers rejected.
      mockVerifier.getConfig.mockReturnValue({
        requireSignatures: true,
        allowUntrusted: false,
      })
      // A built-in has no signature file, so verify would fail if called.
      mockVerifier.verify.mockResolvedValue({
        valid: false,
        reason: "Signature required but not found",
      })

      const store = {
        plugins: {} as Record<string, Plugin>,
        discoverPlugin: jest.fn(
          (
            manifest: PluginManifest,
            source: string,
            path: string,
            options?: Record<string, unknown>
          ) => {
            store.plugins[manifest.id] = {
              manifest,
              status: "discovered",
              source: source as never,
              path,
              descriptor: options?.descriptor as Plugin["descriptor"],
              config: {},
            }
          }
        ),
        installPlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "installed", installedAt: new Date() }
        }),
        loadPlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "loaded" }
        }),
        enablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "enabled" }
        }),
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(
          (pluginId: string, tool: NonNullable<Plugin["tools"]>[number]) => {
            const plugin = store.plugins[pluginId]
            store.plugins[pluginId] = { ...plugin, tools: [...(plugin.tools || []), tool] }
          }
        ),
        registerPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      await manager.scanPlugins()

      await expect(manager.enablePlugin("cognia-clipboard-tools")).resolves.not.toThrow()

      expect(store.plugins["cognia-clipboard-tools"].status).toBe("enabled")
      // The signature verifier must never be consulted for a built-in.
      expect(mockVerifier.verify).not.toHaveBeenCalled()
    })

    it("applies a plugin's declared Dexie tables BEFORE loadPlugin runs activate()", async () => {
      // Regression: loadPlugin runs the plugin's activate(), and activate()
      // may touch ctx.dexie right away. If applyPluginTables runs AFTER loadPlugin, that first
      // db.table() throws "Table <id>:<name> does not exist" on a first-ever
      // enable (no persisted pluginDexieMeta row to restore at boot), and the
      // meta row is never written — so the plugin can never be enabled on any
      // later boot either. applyPluginTables MUST precede loadPlugin.
      const { applyPluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
        applyPluginTables: jest.Mock
      }
      applyPluginTables.mockClear()

      const pluginId = "dexie-order-fixture"
      const store = {
        plugins: {
          [pluginId]: {
            manifest: {
              ...createManifest(pluginId),
              dexie: { tables: [{ name: "items", schema: "++id" }] },
              runtimeCompatibility: {
                browser: { availability: "supported" },
              },
            },
            status: "installed",
            source: "builtin",
            path: pluginId,
            config: {},
          },
        } as Record<string, Plugin>,
        discoverPlugin: jest.fn((manifest: PluginManifest, source: string, path: string) => {
          store.plugins[manifest.id] = {
            manifest,
            status: "discovered",
            source: source as never,
            path,
            config: {},
          }
        }),
        installPlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = {
            ...store.plugins[pluginId],
            status: "installed",
            installedAt: new Date(),
          }
        }),
        loadPlugin: jest.fn(),
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(),
        registerPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })

      // The fixture declares a `dexie` block in its manifest, so
      // applyPluginTables must fire. Stub the manager's lock-internal load path (which is
      // what actually runs activate()) so we can observe invocation order
      // without a real IndexedDB / module load.
      const loadSpy = jest
        .spyOn(
          manager as unknown as { loadPluginInner: (pluginId: string) => Promise<void> },
          "loadPluginInner"
        )
        .mockResolvedValue(undefined)

      await manager.enablePlugin(pluginId)

      expect(applyPluginTables).toHaveBeenCalledTimes(1)
      expect(applyPluginTables.mock.calls[0][0]).toEqual(expect.any(Function))
      expect(loadSpy).toHaveBeenCalledTimes(1)
      expect(applyPluginTables.mock.invocationCallOrder[0]).toBeLessThan(
        loadSpy.mock.invocationCallOrder[0]
      )
    })

    it("does not mutate Dexie schema for a runtime-incompatible plugin", async () => {
      const { applyPluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
        applyPluginTables: jest.Mock
      }
      applyPluginTables.mockClear()

      const pluginId = "desktop-only-dexie-fixture"
      const store = {
        plugins: {
          [pluginId]: {
            manifest: {
              ...createManifest(pluginId),
              dexie: { tables: [{ name: "items", schema: "++id" }] },
              runtimeCompatibility: {
                browser: {
                  availability: "blocked" as const,
                  reason: "Requires a desktop runtime.",
                },
              },
            },
            status: "installed",
            source: "builtin",
            path: pluginId,
            config: {},
          },
        } as Record<string, Plugin>,
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(),
        registerPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        compatibilityMode: "block",
      })
      const loadSpy = jest.spyOn(manager, "loadPlugin")

      await expect(manager.enablePlugin(pluginId)).rejects.toThrow(/Incompatible plugin/i)

      expect(applyPluginTables).not.toHaveBeenCalled()
      expect(loadSpy).not.toHaveBeenCalled()
    })

    it("registers a WASM plugin's declared tools so the agent can call them", async () => {
      const wasmManifest: PluginManifest = {
        id: "demo.wasm.tools",
        name: "Demo WASM Tools",
        version: "0.1.0",
        description: "x",
        type: "wasm",
        capabilities: ["tools"],
        wasmMain: "main.wasm",
        wasm: { apiVersion: "0.1.0" },
        permissions: ["notification"],
        tools: [
          { name: "do_thing", description: "Does a thing", parametersSchema: { type: "object" } },
        ],
        workflows: {
          nodes: [
            {
              kind: "action.format",
              typeVersion: 1,
              category: "plugin",
              label: "Format",
              description: "x",
              iconName: "Box",
              paramsSchema: { type: "object" },
              requires: ["shell"],
            },
          ],
          triggers: [
            {
              kind: "trigger.saved",
              typeVersion: 1,
              label: "Saved",
              description: "x",
              iconName: "Box",
              paramsSchema: { type: "object" },
            },
          ],
        },
      }

      const store = {
        plugins: {
          "demo.wasm.tools": {
            manifest: wasmManifest,
            status: "installed",
            source: "local",
            path: "/plugins/demo.wasm.tools",
            config: {},
          },
        } as Record<string, Plugin>,
        loadPlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "loaded" }
        }),
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(
          (pluginId: string, tool: NonNullable<Plugin["tools"]>[number]) => {
            const plugin = store.plugins[pluginId]
            store.plugins[pluginId] = { ...plugin, tools: [...(plugin.tools || []), tool] }
          }
        ),
        registerPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
        setPluginStatus: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)
      resetMessageBus()
      resetPluginIPC()

      // Default "tauri" profile so the wasm plugin passes the runtime gate; the
      // loader still returns a stub definition in jsdom (no wasm host), but the
      // manifest-tool bridge runs regardless of the host being live.
      const manager = new PluginManager({ pluginDirectory: "" })
      const loadSpy = jest.spyOn(
        (
          manager as unknown as {
            loader: {
              load(plugin: Plugin): Promise<unknown>
              getRuntimeGeneration(pluginId: string): string | undefined
            }
          }
        ).loader,
        "load"
      )
      jest
        .spyOn(
          (
            manager as unknown as {
              loader: { getRuntimeGeneration(pluginId: string): string | undefined }
            }
          ).loader,
          "getRuntimeGeneration"
        )
        .mockReturnValue("wasm-gen-1")
      await manager.enablePlugin("demo.wasm.tools")

      // Permission mirroring goes through the shared transport (see
      // `grantPluginPermission`), and must land before the module loads so the
      // host-side gates are already primed when the plugin first runs.
      const grantCallIndex = mockTransportCall.mock.calls.findIndex(
        ([command]) => command === "plugin_permission_grant"
      )
      expect(grantCallIndex).toBeGreaterThanOrEqual(0)
      expect(mockTransportCall.mock.invocationCallOrder[grantCallIndex]).toBeLessThan(
        loadSpy.mock.invocationCallOrder[0]
      )

      // The declared tool is registered under the namespaced name and is
      // resolvable from the registry — proving the manifest → tool-execute
      // bridge runs at enable time.
      expect(store.registerPluginTool).toHaveBeenCalledWith(
        "demo.wasm.tools",
        expect.objectContaining({ name: "demo.wasm.tools:do_thing" })
      )
      expect(manager.getRegistry().getTool("demo.wasm.tools:do_thing")).toBeDefined()

      // Its declared node runs, its declared trigger takes the guest's events,
      // and both go with the plugin.
      const { getExecutor } = await import("@/lib/workflow/nodes/registry")
      const { nodeCatalogEntry } = await import("@/lib/workflow/nodes/catalog")
      const { listPluginTriggers } = await import("@/lib/workflow/triggers/registry")
      const triggers = () => listPluginTriggers().map((reg) => `${reg.pluginId}:${reg.kind}`)
      const nodeKind = "demo.wasm.tools.action.format" as never
      expect(getExecutor(nodeKind, 1)).toBeDefined()
      expect(nodeCatalogEntry(nodeKind, 1).requires).toEqual(["shell"])
      expect(triggers()).toContain("demo.wasm.tools:trigger.demo.wasm.tools.saved")
      const { teardownPluginWorkflowRegistrations } = await import("./context")
      await teardownPluginWorkflowRegistrations("demo.wasm.tools")
      expect(getExecutor(nodeKind, 1)).toBeUndefined()
      expect(triggers()).not.toContain("demo.wasm.tools:trigger.demo.wasm.tools.saved")
    })

    it("fails WASM activation projection when the loaded runtime has no generation", () => {
      const pluginId = "demo.wasm.missing-generation"
      const store = {
        plugins: {
          [pluginId]: {
            manifest: {
              id: pluginId,
              name: "Missing generation",
              version: "0.1.0",
              description: "x",
              type: "wasm",
              capabilities: ["tools"],
              wasmMain: "main.wasm",
              wasm: { apiVersion: "0.1.0" },
              permissions: [],
              tools: [
                {
                  name: "do_thing",
                  description: "Does a thing",
                  parametersSchema: { type: "object" },
                },
              ],
            },
            status: "loaded",
            source: "local",
            path: `/plugins/${pluginId}`,
            config: {},
          },
        } as Record<string, Plugin>,
        registerPluginTool: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "" })

      expect(() =>
        (
          manager as unknown as {
            registerWasmTools(id: string): void
          }
        ).registerWasmTools(pluginId)
      ).toThrow(`WASM plugin ${pluginId} activated without a loaded runtime generation`)
      expect(store.registerPluginTool).not.toHaveBeenCalled()
    })
  })

  describe("startup admission (ADR-0260)", () => {
    const decision = (over: Partial<StartupDecision> = {}): StartupDecision => ({
      bootId: "boot-1",
      revision: 1,
      mode: "normal",
      skipUserPlugins: false,
      plugins: [],
      replaysHeld: false,
      ...over,
    })

    const installedStore = (entries: Array<{ id: string; source: Plugin["source"] }>) => {
      const store = {
        plugins: Object.fromEntries(
          entries.map(({ id, source }) => [
            id,
            {
              manifest: {
                ...createManifest(id),
                runtimeCompatibility: { browser: { availability: "supported" } },
              },
              status: "installed",
              source,
              path: id,
              config: {},
            } as Plugin,
          ])
        ) as Record<string, Plugin>,
        discoverPlugin: jest.fn(),
        installPlugin: jest.fn(),
        loadPlugin: jest.fn(),
        enablePlugin: jest.fn(),
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(),
        registerPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)
      return store
    }

    it.each(["store", "discovery"] as const)(
      "does not subscribe a retired browser boot after pending %s work",
      async (phase) => {
        const ownership = await import("./mirrored-client")
        const mirror = jest.mocked(ownership.isMirroredPluginClient).mockReturnValue(true)
        const store = installedStore([])
        const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
        const pending = Promise.withResolvers<void>()
        const reached = Promise.withResolvers<void>()
        const pause = () => {
          reached.resolve()
          return pending.promise
        }
        Object.assign(store, { initialize: phase === "store" ? pause : jest.fn() })
        const scan = jest.spyOn(manager, "scanPlugins").mockImplementation(async () => {
          if (phase === "discovery") await pause()
          return []
        })
        const boot = manager.initialize()
        try {
          await reached.promise
          manager.cancelBoot()
          pending.resolve()
          await boot
          const checkOwner = jest.fn()
          await ownership.publishMirroredPluginRows([], [], checkOwner)
          expect(checkOwner).not.toHaveBeenCalled()
          expect(scan).toHaveBeenCalledTimes(phase === "store" ? 0 : 1)
          expect(manager.isInitialized()).toBe(false)
        } finally {
          pending.resolve()
          mirror.mockImplementation(jest.requireActual("./mirrored-client").isMirroredPluginClient)
          await manager.dispose()
        }
      }
    )

    it("withdraws a mirrored activation before calling the loaded module", async () => {
      const ownership = await import("./mirrored-client")
      const mirror = jest.mocked(ownership.isMirroredPluginClient).mockReturnValue(true)
      const id = "late-provider"
      const store = installedStore([{ id, source: "builtin" }])
      const plugin = store.plugins[id]!
      plugin.manifest.activationEvents = ["onView:remote-desktop"]
      Object.assign(store, {
        initialize: jest.fn(),
        setPluginStatus: jest.fn(),
        unloadPlugin: jest.fn(async () => {
          plugin.status = "installed"
        }),
      })
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
      jest.spyOn(manager, "scanPlugins").mockResolvedValue([])
      const start = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const activate = jest.fn()
      const loader = (manager as unknown as { loader: { load: jest.Mock } }).loader
      loader.load = jest.fn(async () => {
        start.resolve()
        await resume.promise
        return { manifest: plugin.manifest, activate }
      })
      try {
        await manager.initialize()
        const view = manager.handleActivationEvent("onView:remote-desktop")
        await Promise.race([
          start.promise,
          view.then(() => {
            throw new Error("View did not request the module")
          }),
        ])
        const changed = ownership.publishMirroredPluginRows(
          [{ id, enabled: false, status: "disabled" }],
          [],
          () => {}
        )
        await new Promise((resolve) => setImmediate(resolve))
        resume.resolve()
        await Promise.all([view, changed])
        expect(activate).not.toHaveBeenCalled()
        expect(store.enablePlugin).not.toHaveBeenCalled()
        expect(await manager.getPluginLifecycleState(id)).toMatchObject({
          intent: "disabled",
          actual: "inactive",
        })
        expect(manager.hasActiveActivationLease(id)).toBe(false)
        expect(store.setPluginError).not.toHaveBeenCalledWith(id, expect.any(String))
      } finally {
        resume.resolve()
        mirror.mockImplementation(jest.requireActual("./mirrored-client").isMirroredPluginClient)
        if (manager.hasActiveActivationLease(id)) await manager.unloadPlugin(id)
        manager.dispose()
      }
    })

    it.each([true, false])(
      "routes a cold command by the latest mirrored intent while catalog sampling is blocked (enabled=%s)",
      async (enabled) => {
        const ownership = await import("./mirrored-client")
        const { listRoutablePluginCommands } = await import("@/lib/slash-commands/registry")
        const mirror = jest.mocked(ownership.isMirroredPluginClient).mockReturnValue(true)
        const { listPlugins } = jest.requireMock("@/lib/db/plugins")
        const id = "paired-lazy"
        const slow = "other-lazy"
        const store = installedStore([
          { id, source: "builtin" },
          { id: slow, source: "builtin" },
        ])
        Object.assign(store, { initialize: jest.fn() })
        store.plugins[id]!.manifest.activationEvents = ["onCommand:skill"]
        store.plugins[id]!.manifest.commands = [{ id: "skill", name: "/skill" }]
        store.plugins[slow]!.manifest.activationEvents = ["onCommand:other"]
        const row = (on: boolean) => ({
          id,
          enabled: on,
          status: on ? ("enabled" as const) : ("disabled" as const),
        })
        listPlugins.mockResolvedValueOnce([row(!enabled)])
        const scan = jest.spyOn(PluginManager.prototype, "scanPlugins").mockResolvedValue([])
        const sampled = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        const ready = initializePluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
        const manager = getPluginManager()
        const read = manager.getPluginLifecycleState.bind(manager)
        const enable = jest.spyOn(manager, "enablePlugin")
        jest
          .spyOn(manager, "getPluginLifecycleState")
          .mockImplementation(async (pluginId, options) => {
            const value = await read(pluginId, options)
            if (pluginId === id) sampled.resolve()
            if (pluginId === slow) await resume.promise
            return value
          })
        try {
          await Promise.race([sampled.promise, ready])
          await ownership.publishMirroredPluginRows([row(enabled)], [], () => {})
          resume.resolve()
          await ready
          expect((await read(id)).intent).toBe(enabled ? "auto" : "disabled")
          expect(listRoutablePluginCommands().map((command) => command.id)).toEqual(
            enabled ? [`${id}.skill`] : []
          )
          expect(enable).not.toHaveBeenCalled()
        } finally {
          resume.resolve()
          await ready
          manager.dispose()
          __resetPluginManagerForTesting()
          scan.mockRestore()
          mirror.mockImplementation(jest.requireActual("./mirrored-client").isMirroredPluginClient)
        }
      }
    )

    it.each(["tombstone", "rebuild"] as const)(
      "retains a confirmed %s across mirrored manager restart until the same ID returns",
      async (cause) => {
        const ownership = await import("./mirrored-client")
        const { listRoutablePluginCommands } = await import("@/lib/slash-commands/registry")
        const { syncPlugins } = await import("@/lib/sync/handlers/plugins")
        const { getDb } = await import("@/lib/db/schema")
        const db = getDb()
        const mirror = jest.mocked(ownership.isMirroredPluginClient).mockReturnValue(true)
        const { listPlugins } = jest.requireMock("@/lib/db/plugins")
        listPlugins.mockImplementation(jest.requireActual("@/lib/db/plugins").listPlugins)
        const id = "cognia-anthropic-skills"
        const row = { id, name: "Starter skills", enabled: true, status: "enabled", updatedAt: 5 }
        const store = installedStore([{ id, source: "builtin" }])
        Object.assign(store, { initialize: jest.fn() })
        store.plugins[id]!.manifest.activationEvents = ["onCommand:skill"]
        store.plugins[id]!.manifest.commands = [{ id: "skill", name: "/skill" }]
        const scan = jest.spyOn(PluginManager.prototype, "scanPlugins").mockResolvedValue([])
        const boot = () =>
          initializePluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
        const available = () =>
          listRoutablePluginCommands().some((command) => command.pluginId === id)
        const sync = async (present: boolean) => {
          const transport = {
            call: jest.fn().mockResolvedValue({
              rows: present ? [row] : [],
              deleted_ids: !present && cause === "tombstone" ? [id] : [],
              next_since: 9,
            }),
            subscribe: jest.fn(),
          }
          const cursor =
            !present && cause === "rebuild"
              ? { since: 0, rebuild: new Set<string>() }
              : { since: 0 }
          expect(await syncPlugins(transport, cursor)).toMatchObject({ ok: true })
        }
        let manager = await boot()
        try {
          expect(available()).toBe(true)
          await sync(true)
          await sync(false)
          expect(available()).toBe(false)
          expect(await db.plugins.get(id)).toBeUndefined()
          manager.dispose()
          __resetPluginManagerForTesting()
          manager = await boot()
          expect((await manager.getPluginLifecycleState(id)).intent).toBe("disabled")
          expect(available()).toBe(false)
          await sync(true)
          expect(available()).toBe(true)
          manager.dispose()
          __resetPluginManagerForTesting()
          manager = await boot()
          expect((await manager.getPluginLifecycleState(id)).intent).toBe("auto")
          expect(available()).toBe(true)
        } finally {
          manager.dispose()
          __resetPluginManagerForTesting()
          scan.mockRestore()
          await db.plugins.delete(id)
          await db.hostSyncCursors.delete(["", "plugins"])
          listPlugins.mockReset().mockResolvedValue([])
          mirror.mockImplementation(jest.requireActual("./mirrored-client").isMirroredPluginClient)
        }
      }
    )

    it("activates a mirrored startup plugin enabled after the startup intent snapshot", async () => {
      const ownership = await import("./mirrored-client")
      const mirror = jest.mocked(ownership.isMirroredPluginClient).mockReturnValue(true)
      const { listPlugins } = jest.requireMock("@/lib/db/plugins")
      const id = "paired-startup"
      const slow = "other-startup"
      const store = installedStore([
        { id, source: "builtin" },
        { id: slow, source: "builtin" },
      ])
      Object.assign(store, { initialize: jest.fn() })
      store.plugins[id]!.manifest.activationEvents = ["startup"]
      store.plugins[slow]!.manifest.activationEvents = ["startup"]
      store.plugins[slow]!.status = "loaded"
      listPlugins.mockResolvedValueOnce([{ id, enabled: false, status: "disabled" }])
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
      jest.spyOn(manager, "scanPlugins").mockResolvedValue([])
      const activating = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async (pluginId) => {
        if (pluginId === slow) {
          activating.resolve()
          await resume.promise
        }
        store.plugins[pluginId]!.status = "enabled"
      })
      const publish = () =>
        ownership.publishMirroredPluginRows(
          [{ id, enabled: true, status: "enabled" }],
          [],
          () => {}
        )
      try {
        const ready = manager.initialize()
        await Promise.race([activating.promise, ready])
        expect(enable).toHaveBeenCalledWith(slow, "activation:startup")
        expect(enable).not.toHaveBeenCalledWith(id, expect.anything())
        await publish()
        resume.resolve()
        await ready
        await publish()
        expect(enable.mock.calls.filter(([pluginId]) => pluginId === id)).toEqual([
          [id, "activation:startup"],
        ])
        expect(store.plugins[id]!.status).toBe("enabled")
      } finally {
        resume.resolve()
        mirror.mockImplementation(jest.requireActual("./mirrored-client").isMirroredPluginClient)
        manager.dispose()
      }
    })

    it("replays only views still mounted when the paired Host enables a plugin", async () => {
      const ownership = await import("./mirrored-client")
      const mirror = jest.mocked(ownership.isMirroredPluginClient).mockReturnValue(true)
      const id = "viewer"
      const store = installedStore([{ id, source: "builtin" }])
      Object.assign(store, { initialize: jest.fn() })
      store.plugins[id]!.manifest.activationEvents = ["onView:remote-desktop"]
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
      jest.spyOn(manager, "scanPlugins").mockResolvedValue([])
      const publish = (enabled: boolean) =>
        ownership.publishMirroredPluginRows(
          [{ id, enabled, status: enabled ? "enabled" : "disabled" }],
          [],
          () => {}
        )
      const enable = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
      try {
        await manager.initialize()
        await publish(false)
        const a = manager.retainActivationViews("onView:remote-desktop")
        const b = manager.retainActivationViews("onView:remote-desktop")
        a()
        await publish(true)
        await publish(true)
        expect(enable).toHaveBeenCalledTimes(1)
        expect(enable).toHaveBeenCalledWith(id, "activation:onView:remote-desktop")
        b()
        await publish(false)
        await publish(true)
        expect(enable).toHaveBeenCalledTimes(1)
      } finally {
        mirror.mockImplementation(jest.requireActual("./mirrored-client").isMirroredPluginClient)
        manager.dispose()
      }
    })

    it("orders teardown with every active consumer before its providers", () => {
      const store = installedStore(
        ["document", "office", "slides", "work", "lazy"].map((id) => ({ id, source: "builtin" }))
      )
      for (const plugin of Object.values(store.plugins)) {
        if (plugin.manifest.id !== "lazy") plugin.status = "enabled"
      }
      store.plugins["work"]!.manifest.dependencies = { document: "*", office: "*", slides: "*" }
      store.plugins["office"]!.manifest.dependencies = { document: "*" }
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "browser" })
      const order = manager.runtimePluginIds()
      expect(order).toEqual(["work", "office", "document", "slides"])
      manager.dispose()
    })

    const port = (value: StartupDecision) => ({
      decision: value,
      mark: jest.fn(async (_mark: ActivationMark) => {}),
      finish: jest.fn(async (_bootId: string) => true),
    })

    it("does not restart idle work when retired while reporting startup readiness", async () => {
      const store = installedStore([])
      Object.assign(store, { initialize: jest.fn() })
      const admission = port(decision())
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        startupAdmission: admission,
      })
      jest.spyOn(manager, "scanPlugins").mockResolvedValue([])
      const startSweep = jest.spyOn(manager, "startIdleSweep")
      admission.finish.mockImplementationOnce(async () => {
        manager.cancelBoot()
        return true
      })
      try {
        await manager.initialize()
        expect(admission.finish).toHaveBeenCalledWith("boot-1")
        expect(startSweep).not.toHaveBeenCalled()
        expect(manager.isInitialized()).toBe(false)
      } finally {
        await manager.dispose()
      }
    })

    it.each([
      "retired",
      "cancelled",
      "restored",
      "account closed",
      "interrupted",
      "view retired",
      "view restored",
    ] as const)(
      "holds browser boot loads during navigation until the page is %s",
      async (outcome) => {
        const id = "navigating-plugin"
        const lazy = outcome.startsWith("view ")
        const store = installedStore([{ id, source: "builtin" }])
        store.plugins[id]!.manifest.activationEvents = lazy
          ? ["onView:remote-desktop"]
          : ["startup"]
        Object.assign(store, {
          initialize: jest.fn(),
          disablePlugin: jest.fn(async () => {
            store.plugins[id]!.status = "disabled"
          }),
          unloadPlugin: jest.fn(async () => {
            store.plugins[id]!.status = "installed"
          }),
          setPluginStatus: (key: string, status: Plugin["status"]) => {
            store.plugins[key]!.status = status
          },
        })
        const admission = port(decision())
        const manager = new PluginManager({
          pluginDirectory: "",
          runtimeProfile: "browser",
          startupAdmission: admission,
        })
        jest.spyOn(manager, "scanPlugins").mockResolvedValue([])
        const loader = (manager as unknown as { loader: import("./loader").PluginLoader }).loader
        const load = jest.spyOn(loader, "load").mockImplementation(async ({ manifest }) => ({
          manifest,
          activate: jest.fn(),
        }))
        const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
        const events = Object.assign(new EventTarget(), {
          requestAnimationFrame: jest.fn((_frame: FrameRequestCallback) => 1),
          cancelAnimationFrame: jest.fn(),
        })
        const started = Promise.withResolvers<void>()
        const leave = () => {
          events.dispatchEvent(new Event("beforeunload"))
          started.resolve()
        }
        if (outcome === "interrupted") {
          load.mockImplementationOnce(async () => {
            leave()
            throw new TypeError("Load failed")
          })
        } else {
          admission.mark.mockImplementationOnce(async () => leave())
        }
        Object.defineProperty(globalThis, "window", { configurable: true, value: events })
        const boot = manager.initialize().then(async () => {
          if (lazy) await manager.handleActivationEvent("onView:remote-desktop")
        })
        try {
          await Promise.race([started.promise, boot])
          await new Promise((resolve) => setImmediate(resolve))
          expect(admission.mark).toHaveBeenCalledWith(expect.objectContaining({ phase: "started" }))
          const firstAttempt = outcome === "interrupted" ? 1 : 0
          expect(load).toHaveBeenCalledTimes(firstAttempt)
          if (outcome === "interrupted") expect(load.mock.calls[0]![1]?.aborted).toBe(false)
          if (outcome === "cancelled") {
            events.requestAnimationFrame.mock.calls[0]![0](1)
          } else if (outcome === "account closed") {
            manager.cancelBoot()
          } else {
            const persisted = outcome.endsWith("restored")
            events.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }))
            if (persisted) {
              await new Promise((resolve) => setImmediate(resolve))
              expect(load).not.toHaveBeenCalled()
              events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }))
            }
          }
          await boot
          const resumed = outcome === "cancelled" || outcome.endsWith("restored")
          expect(load).toHaveBeenCalledTimes(resumed ? 1 : firstAttempt)
          if (outcome === "interrupted") expect(load.mock.calls[0]![1]?.aborted).toBe(true)
          expect(manager.isInitialized()).toBe(resumed)
          expect(store.plugins[id]!.status).toBe(resumed ? "enabled" : "installed")
          expect(store.setPluginError.mock.calls).toEqual(
            resumed
              ? [
                  [id, null],
                  [id, null],
                ]
              : []
          )
          expect(admission.mark).toHaveBeenCalledWith(
            expect.objectContaining({ phase: "finished" })
          )
        } finally {
          manager.cancelBoot()
          if (previous) Object.defineProperty(globalThis, "window", previous)
          else Reflect.deleteProperty(globalThis, "window")
          await boot
          for (const key of manager.runtimePluginIds()) {
            await manager.unloadPlugin(key, { temporary: true })
          }
          await manager.dispose()
        }
      }
    )

    it("never loads a plugin the boot holds, whether enabled or loaded directly", async () => {
      installedStore([
        { id: "user-plugin", source: "marketplace" },
        { id: "held-builtin", source: "builtin" },
      ])
      const admission = port(
        decision({
          mode: "safe",
          skipUserPlugins: true,
          skipUserPluginsReason: "safeBoot",
          plugins: [
            { pluginId: "held-builtin", state: "quarantined", reasonCode: "recovery.operator" },
          ],
        })
      )
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        startupAdmission: admission,
      })
      const loader = (manager as unknown as { loader: import("./loader").PluginLoader }).loader
      const load = jest.spyOn(loader, "load")

      for (const id of ["user-plugin", "held-builtin"]) {
        await expect(manager.enablePlugin(id)).rejects.toBeInstanceOf(PluginStartupHeldError)
        await expect(manager.loadPlugin(id)).rejects.toBeInstanceOf(PluginStartupHeldError)
      }
      await expect(manager.enablePlugin("user-plugin")).rejects.toMatchObject({
        verdict: { state: "userPluginsHeld", skipReason: "safeBoot" },
      })
      expect(load).not.toHaveBeenCalled()
      expect(admission.mark).not.toHaveBeenCalled()
      expect(manager.startupVerdict({ manifest: { id: "other" }, source: "builtin" })).toEqual({
        admitted: true,
        isolate: false,
      })
    })

    it("keeps a remote enable for the next boot when safe boot holds the plugin", async () => {
      const id = "user-plugin"
      installedStore([{ id, source: "marketplace" }])
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write(id, 0, { intent: "disabled" })
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        lifecycleStateAdapter,
        startupAdmission: port(
          decision({ mode: "safe", skipUserPlugins: true, skipUserPluginsReason: "safeBoot" })
        ),
      })
      await expect(manager.setPluginIntent(id, "enabled", "remote-toggle")).rejects.toBeInstanceOf(
        PluginStartupHeldError
      )
      expect(await lifecycleStateAdapter.read(id)).toMatchObject({
        intent: "enabled",
        actual: "inactive",
      })
    })

    it("skips a held plugin on an activation event without counting a failure", async () => {
      const store = installedStore([{ id: "user-plugin", source: "local" }])
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        startupAdmission: port(
          decision({ skipUserPlugins: true, skipUserPluginsReason: "oneShot" })
        ),
      })
      const enable = jest.spyOn(manager, "enablePlugin")
      await manager.handleActivationEvent("startup")
      expect(enable).not.toHaveBeenCalled()
      expect(store.setPluginError).not.toHaveBeenCalled()
    })

    it("writes the started mark before the bundle loads and the finished mark after", async () => {
      installedStore([{ id: "fixture", source: "builtin" }])
      const admission = port(decision())
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        startupAdmission: admission,
      })
      const loader = (manager as unknown as { loader: import("./loader").PluginLoader }).loader
      const order: string[] = []
      admission.mark.mockImplementation(async (mark: ActivationMark) => {
        order.push(mark.phase)
      })
      jest.spyOn(loader, "load").mockImplementation(async (current) => {
        order.push("load")
        return {
          manifest: current.manifest,
          activate: async () => {
            order.push("activate")
          },
        }
      })
      await manager.loadPlugin("fixture").catch(() => {})
      expect(order.slice(0, 3)).toEqual(["started", "load", "activate"])
      expect(order).toContain("finished")
      expect(admission.mark).toHaveBeenCalledWith(
        expect.objectContaining({ bootId: "boot-1", pluginId: "fixture", phase: "started" })
      )
    })

    it("restores a suspected plugin after the rest of its layer, alone", async () => {
      // Built-ins, so the frontend trust preflight does not hold them back;
      // isolation applies to any source.
      const store = installedStore([
        { id: "suspect", source: "builtin" },
        { id: "other", source: "builtin" },
      ])
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      for (const id of ["suspect", "other"]) {
        store.plugins[id].manifest.activationEvents = []
        await lifecycleStateAdapter.write(id, 0, { intent: "enabled" })
      }
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        lifecycleStateAdapter,
        maxLoadConcurrency: 4,
        startupAdmission: port(decision({ isolate: ["suspect"] })),
      })
      const order: string[] = []
      jest.spyOn(manager, "enablePlugin").mockImplementation(async (id: string) => {
        order.push(`${id}:start`)
        await new Promise((resolve) => setTimeout(resolve, 5))
        order.push(`${id}:end`)
      })
      await (
        manager as unknown as { restorePluginStates: () => Promise<void> }
      ).restorePluginStates()
      expect(order).toEqual(["other:start", "other:end", "suspect:start", "suspect:end"])
    })

    it("gates the one call that evaluates plugin code, before its started mark", async () => {
      // Every activation path funnels into `loadPluginInner`'s single
      // `loader.load` (frontend bundles, Python, WASM, VS Code extensions);
      // a second call site would be an unguarded way to run plugin code.
      const source = await readFile(join(process.cwd(), "lib/plugin/core/manager.ts"), "utf8")
      expect(source.split("this.loader.load(").length - 1).toBe(1)
      const inner = source.slice(source.indexOf("private async loadPluginInner("))
      const gate = inner.indexOf("this.assertStartupAdmitted(plugin)")
      const mark = inner.indexOf("openActivation(this.config.startupAdmission")
      const load = inner.indexOf("this.loader.load(")
      expect(gate).toBeGreaterThan(0)
      expect(gate).toBeLessThan(mark)
      expect(mark).toBeLessThan(load)
    })

    it("reports the boot ready to the host once", async () => {
      installedStore([])
      const admission = port(decision())
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        startupAdmission: admission,
      })
      await (manager as unknown as { finishStartupBoot: () => Promise<void> }).finishStartupBoot()
      expect(admission.finish).toHaveBeenCalledWith("boot-1")

      const unclaimed = port(decision({ bootId: "" }))
      const quiet = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        startupAdmission: unclaimed,
      })
      await (quiet as unknown as { finishStartupBoot: () => Promise<void> }).finishStartupBoot()
      expect(unclaimed.finish).not.toHaveBeenCalled()
    })
  })

  describe("syncRuntimeState", () => {
    // The ledger's wire shape is the Rust `PluginRuntimeSnapshot`
    // (crates/cognia-plugin-runtime/src/lib.rs). It carries NO
    // `serde(rename_all)`, so every field name below is snake_case on purpose.
    const snapshot = (overrides: Record<string, unknown> = {}) => ({
      plugin_id: "ledger.plugin",
      version: "1.0.0",
      status: "installed",
      last_error: null,
      loaded_at: null,
      install_path: "/plugins/ledger.plugin",
      ...overrides,
    })

    const storeWith = (plugins: Record<string, unknown>) => ({
      plugins,
      setPluginError: jest.fn(),
      setPluginStatus: jest.fn(),
    })

    const installedPlugin = (id: string) => ({
      manifest: createManifest(id),
      status: "installed",
      source: "local",
      path: `/plugins/${id}`,
      config: {},
    })

    it("skips backend sync when the native invoke bridge is unavailable", async () => {
      const store = storeWith({})

      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(false)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(mockInvoke).not.toHaveBeenCalled()
    })

    it("skips backend sync on a non-tauri runtime profile", async () => {
      mockGetState.mockReturnValue(storeWith({}))
      mockCanUseTauriInvoke.mockReturnValue(true)

      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })

      await manager.syncRuntimeState()

      expect(mockInvoke).not.toHaveBeenCalled()
    })

    // ARGUMENT LIST. `plugin_get_all` is the only registered list-shaped
    // command and it takes no arguments. Its per-plugin sibling
    // `plugin_runtime_snapshot` REQUIRES a `pluginId` and returns a single
    // record, so invoking it here could only ever reject.
    it("invokes plugin_get_all with no arguments and never plugin_runtime_snapshot", async () => {
      mockGetState.mockReturnValue(storeWith({}))
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(mockInvoke).toHaveBeenCalledWith("plugin_get_all")
      expect(mockInvoke).toHaveBeenCalledTimes(1)
      // No second positional argument: a payload object would mean the call
      // was written against some other command's signature.
      expect(mockInvoke.mock.calls[0]).toHaveLength(1)
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_runtime_snapshot", expect.anything())
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_runtime_snapshot")
    })

    // RESPONSE SHAPE. A flat, snake_case snapshot list — not a wrapper object
    // with a nested `plugin` and not camelCase keys.
    it("reads the snake_case snapshot fields and surfaces a native error status", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([
        snapshot({ status: "error", last_error: "wasm trap in activate()" }),
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginError).toHaveBeenCalledWith("ledger.plugin", "wasm trap in activate()")
    })

    it("falls back to a generic message when last_error is null", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      // `last_error` has no skip_serializing_if on the Rust side, so it is
      // always present on the wire — as null whenever nothing recorded it.
      mockInvoke.mockResolvedValue([snapshot({ status: "error", last_error: null })])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginError).toHaveBeenCalledWith(
        "ledger.plugin",
        "Plugin runtime reported an error"
      )
    })

    it("ignores a camelCase payload rather than reading a mis-keyed id", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([
        { pluginId: "ledger.plugin", status: "error", lastError: "boom" },
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginError).not.toHaveBeenCalled()
    })

    it("ignores the legacy wrapper shape with a nested plugin manifest", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      // The shape this call used to declare. Rust has never returned it.
      mockInvoke.mockResolvedValue([
        { plugin: { manifest: createManifest("ledger.plugin"), status: "error" } },
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginError).not.toHaveBeenCalled()
    })

    // The ledger has no manifest, so an id the store never scanned cannot be
    // discovered here — and `setPluginStatus`/`setPluginError` would spread an
    // undefined record into a manifest-less ghost entry.
    it("skips ledger ids the store does not know", async () => {
      const store = storeWith({})
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([snapshot({ status: "error", last_error: "boom" })])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginError).not.toHaveBeenCalled()
      expect(store.setPluginStatus).not.toHaveBeenCalled()
    })

    // REGRESSION GUARD. The ledger survives a renderer reload while the Rust
    // host process stays alive, so it can still say "enabled" for a plugin
    // that has no instance in the fresh JS context. Adopting that would strand
    // the plugin in BOTH restore paths: `restorePluginStates()` only enables
    // plugins still marked `installed`, and `handleActivationEvent()` skips
    // anything already marked `enabled`.
    it.each(["enabled", "loaded", "suspended", "enabling", "loading", "updating"])(
      "never adopts the live-claiming status %s",
      async (status) => {
        const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
        mockGetState.mockReturnValue(store)
        mockCanUseTauriInvoke.mockReturnValue(true)
        mockInvoke.mockResolvedValue([snapshot({ status })])

        const manager = new PluginManager({ pluginDirectory: "/plugins" })

        await manager.syncRuntimeState()

        expect(store.setPluginStatus).not.toHaveBeenCalled()
        expect(store.setPluginError).not.toHaveBeenCalled()
      }
    )

    // `disabled` restates the persisted lifecycle intent that
    // `restorePluginStates()` already reads directly; a stale ledger value
    // could only wrongly suppress a legitimate restore.
    it("does not adopt a disabled status over the persisted lifecycle intent", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([snapshot({ status: "disabled" })])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginStatus).not.toHaveBeenCalled()
    })

    // `status` is a free-form String in Rust (`upsert_status` preserves any
    // value verbatim), so it must never reach a typed store setter unchecked.
    it("ignores an unrecognized free-form status string", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([snapshot({ status: "not-a-real-status" })])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginStatus).not.toHaveBeenCalled()
      expect(store.setPluginError).not.toHaveBeenCalled()
    })

    it("does not re-report an error the store already reflects", async () => {
      const errored = { ...installedPlugin("ledger.plugin"), status: "error" }
      const store = storeWith({ "ledger.plugin": errored })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([snapshot({ status: "error", last_error: "boom" })])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginError).not.toHaveBeenCalled()
    })

    it("tolerates a non-array payload without throwing", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue({ plugins: [] })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.syncRuntimeState()).resolves.toBeUndefined()
      expect(store.setPluginError).not.toHaveBeenCalled()
    })

    it("swallows a rejected invoke so cold start is never blocked", async () => {
      const store = storeWith({ "ledger.plugin": installedPlugin("ledger.plugin") })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockRejectedValue(new Error("command not found"))

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.syncRuntimeState()).resolves.toBeUndefined()
    })

    it("applies every error entry across a multi-plugin ledger", async () => {
      const store = storeWith({
        "ledger.a": installedPlugin("ledger.a"),
        "ledger.b": installedPlugin("ledger.b"),
      })
      mockGetState.mockReturnValue(store)
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockInvoke.mockResolvedValue([
        snapshot({ plugin_id: "ledger.a", status: "error", last_error: "a failed" }),
        snapshot({ plugin_id: "ledger.b", status: "enabled" }),
        snapshot({ plugin_id: "ledger.unknown", status: "error", last_error: "ghost" }),
      ])

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.syncRuntimeState()

      expect(store.setPluginError).toHaveBeenCalledTimes(1)
      expect(store.setPluginError).toHaveBeenCalledWith("ledger.a", "a failed")
    })
  })

  describe("uninstallPlugin", () => {
    it("purges the plugin's keychain config secrets and forgets its overrides", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const unload = jest
        .spyOn(
          manager as unknown as { unloadPluginInner(pluginId: string): Promise<void> },
          "unloadPluginInner"
        )
        .mockImplementation(async () => undefined)
      const removed: string[] = []
      const keychain: PluginConfigSecretBackend = {
        read: async () => null,
        write: async () => undefined,
        remove: async (ref) => void removed.push(`${ref.pluginId}/${ref.field}`),
      }
      __setPluginConfigReferenceBackendsForTesting({ secrets: keychain })
      ;(getPlugin as jest.Mock).mockResolvedValue({ userOverrides: { disabledTools: ["t"] } })
      await loadPluginUserOverrides("to-remove")
      mockGetState.mockReturnValue({
        plugins: {
          "to-remove": {
            manifest: {
              ...createManifest("to-remove"),
              configSchema: {
                type: "object",
                properties: { apiKey: { type: "string", secret: true } },
              },
            },
            status: "enabled",
            source: "local",
            path: "/plugins/to-remove",
            config: { apiKey: "$KEYCHAIN" },
          },
        },
        uninstallPlugin: jest.fn(async () => undefined),
        setPluginError: jest.fn(),
        setPluginStatus: jest.fn(),
      })
      mockInvoke.mockResolvedValue(undefined)
      try {
        await manager.uninstallPlugin("to-remove")
        expect(removed).toEqual(["to-remove/apiKey"])
        expect(getCachedPluginUserOverrides("to-remove")).toEqual({})
      } finally {
        unload.mockRestore()
        __resetPluginConfigReferencesForTesting()
        __resetPluginUserOverridesForTesting()
      }
    })
    it("revokes provider connections while registered, before deactivating the plugin", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const order: string[] = []
      const auth = getConnectionManager()
      const revoke = jest
        .spyOn(auth, "uninstallProviderConnections")
        .mockImplementation(async (pluginId) => {
          expect(pluginId).toBe("to-remove")
          order.push("revoke")
        })
      const unload = jest
        .spyOn(
          manager as unknown as { unloadPluginInner(pluginId: string): Promise<void> },
          "unloadPluginInner"
        )
        .mockImplementation(async () => {
          order.push("unload")
        })
      mockGetState.mockReturnValue({
        plugins: {
          "to-remove": {
            manifest: createManifest("to-remove"),
            status: "enabled",
            source: "local",
            path: "/plugins/to-remove",
            config: {},
          },
        },
        uninstallPlugin: jest.fn(async () => undefined),
        setPluginError: jest.fn(),
        setPluginStatus: jest.fn(),
      })
      mockInvoke.mockResolvedValue(undefined)
      try {
        await manager.uninstallPlugin("to-remove")
        expect(order).toEqual(["revoke", "unload"])
      } finally {
        revoke.mockRestore()
        unload.mockRestore()
      }
    })
    it.each([false, true])(
      "releases provider ownership on uninstall with purgeData=%s",
      async (purgeData) => {
        const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
        const values = new Map<string, string>()
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          value: {
            getItem: (key: string) => values.get(key) ?? null,
            setItem: (key: string, value: string) => values.set(key, value),
          },
        })
        try {
          const provider = {
            id: "uninstall-auth",
            label: "Auth",
            getSessions: async () => [],
            createSession: jest.fn(),
            removeSession: async () => {},
          }
          createAuthAPI("to-remove", { hasPermission: () => true }).registerProvider(provider)()
          expect(() =>
            createAuthAPI("new-owner", { hasPermission: () => true }).registerProvider(provider)
          ).toThrow(/owned by another plugin/)
          mockGetState.mockReturnValue({
            plugins: {
              "to-remove": {
                manifest: createManifest("to-remove"),
                status: "installed",
                source: "local",
                path: "/plugins/to-remove",
                config: {},
              },
            },
            uninstallPlugin: jest.fn(async () => undefined),
            setPluginError: jest.fn(),
            setPluginStatus: jest.fn(),
          })
          mockInvoke.mockResolvedValue(undefined)
          await new PluginManager({ pluginDirectory: "/plugins" }).uninstallPlugin("to-remove", {
            purgeData,
          })
          expect(() =>
            createAuthAPI("new-owner", { hasPermission: () => true }).registerProvider(provider)
          ).not.toThrow()
        } finally {
          __resetAuthRegistryForTesting()
          if (original) Object.defineProperty(globalThis, "localStorage", original)
          else Reflect.deleteProperty(globalThis, "localStorage")
        }
      }
    )

    it("does not resurrect an uninstalled plugin when data cleanup fails", async () => {
      const { removePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
        removePluginTables: jest.Mock
      }
      removePluginTables.mockRejectedValueOnce(new Error("table cleanup failed"))
      let plugins: Record<string, Plugin> = {
        removed: {
          manifest: createManifest("removed"),
          status: "installed",
          source: "local",
          path: "/plugins/removed",
          config: {},
        },
      }
      const setPluginError = jest.fn((id: string, error: string) => {
        plugins[id] = { ...plugins[id], error }
      })
      const setPluginStatus = jest.fn((id: string, status: Plugin["status"]) => {
        plugins[id] = { ...plugins[id], status }
      })
      mockGetState.mockImplementation(() => ({
        plugins,
        uninstallPlugin: async () => {
          plugins = {}
        },
        setPluginError,
        setPluginStatus,
      }))
      mockInvoke.mockResolvedValue(undefined)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(manager.uninstallPlugin("removed", { purgeData: true })).rejects.toThrow(
        "table cleanup failed"
      )
      expect(setPluginError).not.toHaveBeenCalled()
      expect(setPluginStatus).not.toHaveBeenCalled()
      expect(manager.getPlugin("removed")).toBeUndefined()
    })

    it("should call plugin_uninstall and then store.uninstallPlugin with skipFileRemoval=true", async () => {
      const { removePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
        removePluginTables: jest.Mock
      }
      removePluginTables.mockClear()
      const manifest = createManifest("to-remove")

      const store: {
        plugins: Record<string, Plugin>
        uninstallPlugin: jest.Mock
        unloadPlugin: jest.Mock
        setPluginError: jest.Mock
        setPluginStatus: jest.Mock
      } = {
        plugins: {
          "to-remove": {
            manifest,
            status: "installed",
            source: "local",
            path: "/plugins/to-remove",
            config: {},
          },
        },
        uninstallPlugin: jest.fn(async () => undefined),
        unloadPlugin: jest.fn(async () => undefined),
        // Catch path inside PluginManager.uninstallPlugin calls these when the
        // cleanup phase (removePluginTables, revokePermissions) throws — the
        // mock store needs them as no-op spies so the catch doesn't blow up
        // with `setPluginError is not a function` masking the real assertion.
        setPluginError: jest.fn(),
        setPluginStatus: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValueOnce(undefined)
      recordPythonReadiness("to-remove", {
        readiness: { state: "not-prepared", installer: "uv" },
        lock: null,
        interpreterWarning: null,
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await manager.uninstallPlugin("to-remove")

      expect(mockInvoke).toHaveBeenCalledWith("plugin_uninstall", {
        pluginId: "to-remove",
        purgeData: false,
      })
      // A reinstall must not show the removed package's environment state.
      expect(usePythonReadinessStore.getState().byPluginId["to-remove"]).toBeUndefined()

      expect(store.uninstallPlugin).toHaveBeenCalledWith("to-remove", {
        skipFileRemoval: true,
        viaManager: false,
      })
      expect(removePluginTables.mock.calls[0][0]).toEqual(expect.any(Function))
    })

    it.each([true, false])(
      "removes the package and leftovers of a plugin it has no record of (purge: %s) (L04)",
      async (purgeData) => {
        const { removePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
          removePluginTables: jest.Mock
        }
        removePluginTables.mockClear()
        mockInvoke.mockClear()
        mockInvoke.mockResolvedValue(undefined)
        const access = jest.spyOn(getConnectionManager(), "uninstallProviderConnections")
        const removed: string[] = []
        __setPluginConfigReferenceBackendsForTesting({
          secrets: {
            read: async () => null,
            write: async () => undefined,
            remove: async (ref) => void removed.push(`${ref.pluginId}/${ref.field}`),
          },
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const manifest = {
          ...createManifest("gone"),
          configSchema: {
            type: "object" as const,
            properties: { apiKey: { type: "string" as const, secret: true } },
          },
        }
        try {
          // Every step can run again: an interrupted uninstall is retried from the row.
          for (let attempt = 0; attempt < 2; attempt++) {
            mockInvoke.mockClear()
            await manager.uninstallUnregisteredPlugin("gone", { manifest, purgeData })
            const removals = mockInvoke.mock.calls.filter(([command]) =>
              String(command).endsWith("uninstall")
            )
            expect(removals).toEqual([
              ["plugin_vscode_uninstall", { pluginId: "gone", purgeData }],
              ["plugin_uninstall", { pluginId: "gone", purgeData }],
            ])
          }
          expect(access).toHaveBeenCalledWith("gone")
          expect(removed).toEqual(["gone/apiKey", "gone/apiKey"])
          expect(removePluginTables).toHaveBeenLastCalledWith(
            expect.any(Function),
            "gone",
            purgeData ? "purge" : "keep"
          )
        } finally {
          access.mockRestore()
          __resetPluginConfigReferencesForTesting()
        }
      }
    )

    it("removes an unregistered package the way its Host says, before its leftovers", async () => {
      const { removePluginTables } = jest.requireMock("@/lib/plugin/dexie/bridge") as {
        removePluginTables: jest.Mock
      }
      removePluginTables.mockClear()
      mockInvoke.mockClear()
      mockInvoke.mockResolvedValue(undefined)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(
        manager.uninstallUnregisteredPlugin("disk-only", {
          purgeData: false,
          removePackage: async () => {
            throw new Error("EBUSY")
          },
        })
      ).rejects.toThrow("EBUSY")
      expect(removePluginTables).not.toHaveBeenCalled()
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_uninstall", expect.anything())
    })

    it.each([
      [undefined, false],
      [{ purgeData: false }, false],
      [{ purgeData: true }, true],
    ])("removes a VS Code extension before its directory (%j)", async (options, purgeData) => {
      const manifest = { ...createManifest("acme.vsc"), type: "vscode-extension" as const }
      const store = {
        plugins: {
          "acme.vsc": {
            manifest,
            status: "installed",
            source: "local",
            path: "/plugins/acme.vsc",
            config: {},
          } as Plugin,
        },
        uninstallPlugin: jest.fn(async () => undefined),
        unloadPlugin: jest.fn(async () => undefined),
        setPluginError: jest.fn(),
        setPluginStatus: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      mockInvoke.mockClear()
      mockInvoke.mockResolvedValue(undefined)

      await new PluginManager({ pluginDirectory: "/plugins" }).uninstallPlugin("acme.vsc", options)

      const commands = mockInvoke.mock.calls.map(([command]) => command)
      // The native data follows the choice made for the plugin's tables.
      for (const command of ["plugin_vscode_uninstall", "plugin_uninstall"]) {
        expect(mockInvoke).toHaveBeenCalledWith(command, { pluginId: "acme.vsc", purgeData })
      }
      expect(commands.indexOf("plugin_vscode_uninstall")).toBeLessThan(
        commands.indexOf("plugin_uninstall")
      )
    })
  })

  describe("disablePlugin", () => {
    it("refreshes character-pack warnings after dropping plugin skills", async () => {
      registerSkill(
        "owned-skill",
        {
          id: "owned-skill",
          name: "Owned skill",
          description: "Removed when its plugin is disabled.",
          source: { kind: "inline", markdown: "# Owned skill" },
        },
        { pluginId: "skill-owner" }
      )
      registerCharacterPack("dependent-pack", {
        id: "dependent-pack",
        name: "Dependent pack",
        version: "1.0.0",
        characters: [],
        requires: { skills: ["owned-skill"] },
      })
      expect(getPackWarnings("dependent-pack")).toEqual([])

      const store = {
        plugins: {
          "skill-owner": {
            manifest: createManifest("skill-owner"),
            status: "enabled",
            source: "local",
            path: "/plugins/skill-owner",
            config: {},
          },
        } as Record<string, Plugin>,
        disablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "disabled" } as Plugin
        }),
        unregisterPluginTool: jest.fn(),
        unregisterPluginComponent: jest.fn(),
        unregisterPluginMode: jest.fn(),
        unregisterPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginStatus: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.disablePlugin("skill-owner")

      expect(getPackWarnings("dependent-pack")).toEqual([
        { code: "missing-skill", missingId: "owned-skill" },
      ])
    })

    it.each(["enabled", "suspended"] as const)(
      "cancels the %s plugin's integration jobs on disable",
      async (status) => {
        const { cancelIntegrationActionJobsByPlugin } = jest.requireMock("@/lib/db/integrations")
        jest.mocked(cancelIntegrationActionJobsByPlugin).mockClear()
        const store = {
          plugins: {
            "job-owner": {
              manifest: createManifest("job-owner"),
              status,
              source: "local",
              path: "/plugins/job-owner",
              config: {},
            },
          } as Record<string, Plugin>,
          disablePlugin: jest.fn(async (pluginId: string) => {
            const plugin = store.plugins[pluginId]
            store.plugins[pluginId] = { ...plugin, status: "disabled" } as Plugin
          }),
          unregisterPluginTool: jest.fn(),
          unregisterPluginComponent: jest.fn(),
          unregisterPluginMode: jest.fn(),
          unregisterPluginCommand: jest.fn(),
          setPluginError: jest.fn(),
          setPluginStatus: jest.fn((pluginId: string, nextStatus: Plugin["status"]) => {
            store.plugins[pluginId] = { ...store.plugins[pluginId], status: nextStatus }
          }),
        }
        mockGetState.mockReturnValue(store)
        mockInvoke.mockResolvedValue(undefined)

        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        await manager.disablePlugin("job-owner")

        expect(cancelIntegrationActionJobsByPlugin).toHaveBeenCalledWith("job-owner")
        expect(cancelIntegrationActionJobsByPlugin).toHaveBeenCalledTimes(1)
        expect(store.plugins["job-owner"].status).toBe("disabled")
        expect(mockInvoke).toHaveBeenCalledWith("plugin_set_status", {
          pluginId: "job-owner",
          status: "disabled",
        })
      }
    )

    it.each(["enabled", "suspended"] as const)(
      "logs cancellation failure and still disables a %s plugin",
      async (status) => {
        const { cancelIntegrationActionJobsByPlugin } = jest.requireMock("@/lib/db/integrations")
        const failure = new Error("Integration jobs database unavailable")
        jest.mocked(cancelIntegrationActionJobsByPlugin).mockClear().mockRejectedValueOnce(failure)
        const warn = jest.spyOn(loggers.manager, "warn").mockImplementation(() => undefined)
        const store = {
          plugins: {
            "job-owner": {
              manifest: createManifest("job-owner"),
              status,
              source: "local",
              path: "/plugins/job-owner",
              config: {},
            },
          } as Record<string, Plugin>,
          disablePlugin: jest.fn(async (pluginId: string) => {
            store.plugins[pluginId] = { ...store.plugins[pluginId], status: "disabled" }
          }),
          unregisterPluginTool: jest.fn(),
          unregisterPluginComponent: jest.fn(),
          unregisterPluginMode: jest.fn(),
          unregisterPluginCommand: jest.fn(),
          setPluginError: jest.fn(),
          setPluginStatus: jest.fn((pluginId: string, nextStatus: Plugin["status"]) => {
            store.plugins[pluginId] = { ...store.plugins[pluginId], status: nextStatus }
          }),
        }
        mockGetState.mockReturnValue(store)
        mockInvoke.mockResolvedValue(undefined)
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        try {
          await expect(manager.disablePlugin("job-owner")).resolves.toBeUndefined()
          expect(cancelIntegrationActionJobsByPlugin).toHaveBeenCalledTimes(1)
          expect(warn).toHaveBeenCalledWith(
            "[plugin:job-owner] integration job cancellation failed:",
            failure
          )
          expect(store.plugins["job-owner"].status).toBe("disabled")
          expect(mockInvoke).toHaveBeenCalledWith("plugin_set_status", {
            pluginId: "job-owner",
            status: "disabled",
          })
        } finally {
          warn.mockRestore()
        }
      }
    )

    it("should call plugin deactivate and unregister contributions", async () => {
      const manifest = {
        ...createManifest("to-disable"),
        permissions: ["network:fetch"],
      }
      const store = {
        plugins: {
          "to-disable": {
            manifest,
            status: "enabled",
            source: "local",
            path: "/plugins/to-disable",
            config: {},
            tools: [
              {
                name: "tool-a",
                pluginId: "to-disable",
                definition: { name: "tool-a", description: "Tool A", parametersSchema: {} },
                execute: jest.fn(),
              },
            ],
            components: [
              {
                type: "component-a",
                pluginId: "to-disable",
                component: () => null,
                metadata: { type: "component-a", name: "Component A" },
              },
            ],
            modes: [
              {
                id: "to-disable:mode-a",
                type: "custom",
                name: "Mode A",
                description: "Mode A",
                icon: "Bot",
                tools: [],
              },
            ],
            commands: [
              {
                id: "to-disable.command-a",
                name: "Command A",
                execute: jest.fn(),
              },
            ],
          },
        } as Record<string, Plugin>,
        disablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "disabled" } as Plugin
        }),
        unregisterPluginTool: jest.fn(),
        unregisterPluginComponent: jest.fn(),
        unregisterPluginMode: jest.fn(),
        unregisterPluginCommand: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const deactivate = jest.fn(async () => undefined)
      ;(
        manager as unknown as {
          loader: {
            loadedModules: Map<string, { definition: { deactivate: () => Promise<void> } }>
          }
        }
      ).loader.loadedModules.set("to-disable", {
        definition: { deactivate },
      })
      // Seed the live context the way `activate` would, so the teardown
      // assertion below exercises the real forwarding path.
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("to-disable", {
        pluginId: "to-disable",
      })

      await manager.disablePlugin("to-disable")

      expect(store.disablePlugin).toHaveBeenCalledWith("to-disable", { viaManager: false })
      expect(store.unregisterPluginTool).toHaveBeenCalledWith("to-disable", "tool-a")
      expect(store.unregisterPluginComponent).toHaveBeenCalledWith("to-disable", "component-a")
      expect(store.unregisterPluginMode).toHaveBeenCalledWith("to-disable", "to-disable:mode-a")
      expect(store.unregisterPluginCommand).toHaveBeenCalledWith(
        "to-disable",
        "to-disable.command-a"
      )
      expect(deactivate).toHaveBeenCalled()
      // The plugin's own context MUST be forwarded: `deactivate(ctx?)` is how a
      // plugin releases resources the host cannot reclaim (a `setInterval`
      // clipboard poller, imperatively-registered slash commands), and every
      // first-party implementation guards on `if (ctx?.pluginId)`. Calling it
      // bare made all of those guards fail closed and the resources outlived
      // disable — a clipboard read loop surviving a revoked `clipboard:read`.
      expect(deactivate).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "to-disable" }))
      expect(mockGuard.revokeAll).toHaveBeenCalledWith("to-disable")
      // Disabling a plugin must drop its "always allow this session" consent
      // grants so a dangerous-permission grant can't silently outlive disable.
      expect(getPluginConsentBroker().clearSessionGrantsForPlugin).toHaveBeenCalledWith(
        "to-disable"
      )
      expect(contextPanelRegistry.unregisterPlugin).toHaveBeenCalledWith("to-disable")
    })

    it("clears the plugin's IPC + event-bus subscriptions on disable", async () => {
      // Regression: disabling a plugin tore down hooks/contributions but left
      // its inter-plugin IPC subscriptions / exposed methods and event-bus
      // listeners registered on the global singletons, so a disabled plugin
      // kept receiving traffic and a re-enable duplicated subscriptions.
      resetPluginIPC()
      resetMessageBus()

      const store = {
        plugins: {
          "msg-leak": {
            manifest: createManifest("msg-leak"),
            status: "enabled",
            source: "local",
            path: "/plugins/msg-leak",
            config: {},
          },
        } as Record<string, Plugin>,
        disablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "disabled" } as Plugin
        }),
        unregisterPluginTool: jest.fn(),
        unregisterPluginComponent: jest.fn(),
        unregisterPluginMode: jest.fn(),
        unregisterPluginCommand: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      // Seed live messaging state the plugin would have created via ctx.ipc /
      // ctx.events at runtime.
      const ipc = getPluginIPC()
      ipc.registerPlugin("msg-leak", [])
      ipc.subscribe("msg-leak", "demo-channel", () => {})
      ipc.expose("msg-leak", { ping: () => "pong" })
      getMessageBus().on("demo:event", () => {}, { source: { type: "plugin", id: "msg-leak" } })

      expect(ipc.getExposedMethods("msg-leak")).toContain("ping")
      expect(getMessageBus().getSubscriptionsBySource("msg-leak")).toContain("demo:event")

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.disablePlugin("msg-leak")

      expect(ipc.getExposedMethods("msg-leak")).toHaveLength(0)
      expect(ipc.getSubscriptions("msg-leak").size).toBe(0)
      expect(getMessageBus().getSubscriptionsBySource("msg-leak")).toHaveLength(0)
    })

    it("unloads runtime authority without deleting durable WASM preopen approvals", async () => {
      const id = "durable-wasm"
      const store = {
        plugins: {
          [id]: {
            manifest: { ...createManifest(id), type: "wasm" },
            status: "disabled",
            source: "local",
            path: `/plugins/${id}`,
            config: {},
          },
        } as Record<string, Plugin>,
        unloadPlugin: jest.fn(async () => undefined),
        unregisterPluginTool: jest.fn(),
        unregisterPluginComponent: jest.fn(),
        unregisterPluginMode: jest.fn(),
        unregisterPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      getPermissionGuard().registerPlugin(id, ["filesystem:read"])
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.unloadPlugin(id)
      expect(mockClearWasmCapabilityGrant).not.toHaveBeenCalled()
      expect(getPermissionGuard().getPluginPermissions(id)).toEqual([])
      expect(store.unloadPlugin).toHaveBeenCalledWith(id, { viaManager: false })
    })

    it("continues teardown when deactivate() throws (swallow-and-record, W6.2)", async () => {
      const manifest = createManifest("disable-failure")
      const store = {
        plugins: {
          "disable-failure": {
            manifest,
            status: "enabled",
            source: "local",
            path: "/plugins/disable-failure",
            config: {},
            verificationSnapshot: {
              pluginId: "disable-failure",
              source: "local",
              status: "enabled",
              verificationStage: "activation",
              lastVerifiedAction: "enable",
              lastVerifiedAt: "2026-03-16T00:00:00.000Z",
              lastSuccessfulAt: "2026-03-16T00:00:00.000Z",
              diagnostics: [],
            },
            lastKnownGoodVerification: {
              pluginId: "disable-failure",
              source: "local",
              status: "enabled",
              verificationStage: "activation",
              lastVerifiedAction: "enable",
              lastVerifiedAt: "2026-03-16T00:00:00.000Z",
              lastSuccessfulAt: "2026-03-16T00:00:00.000Z",
              diagnostics: [],
            },
          },
        } as Record<string, Plugin>,
        disablePlugin: jest.fn(async () => undefined),
        unregisterPluginTool: jest.fn(),
        unregisterPluginComponent: jest.fn(),
        unregisterPluginMode: jest.fn(),
        unregisterPluginCommand: jest.fn(),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const deactivate = jest.fn(async () => {
        throw new Error("deactivate failed")
      })
      ;(
        manager as unknown as {
          loader: {
            loadedModules: Map<string, { definition: { deactivate: () => Promise<void> } }>
          }
        }
      ).loader.loadedModules.set("disable-failure", {
        definition: { deactivate },
      })
      // An activated plugin has a context; deactivate() receives it.
      const activatedContext = { pluginId: "disable-failure" }
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set(
        "disable-failure",
        activatedContext
      )

      // W6.2: a throwing deactivate() is swallowed-and-recorded — the
      // teardown continues and the disable SUCCEEDS, so the plugin can't
      // leak permissions/IPC/WASM grants by throwing on the way out.
      await expect(manager.disablePlugin("disable-failure")).resolves.toBeUndefined()

      expect(deactivate).toHaveBeenCalledTimes(1)
      expect(deactivate).toHaveBeenCalledWith(activatedContext)
      expect(store.disablePlugin).toHaveBeenCalledWith("disable-failure", { viaManager: false })
      // The failure is not surfaced as a plugin ERROR state — the success
      // path clears the error field (null); it lands in the silent-failure
      // diagnostics instead.
      expect(store.setPluginError).toHaveBeenCalledWith("disable-failure", null)
      expect(store.setPluginError).not.toHaveBeenCalledWith(
        "disable-failure",
        expect.stringMatching(/deactivate failed/)
      )
      await expect(manager.getPluginLifecycleState("disable-failure")).resolves.toMatchObject({
        actual: "dirty",
        dirty: { runtime: "frontend", reason: "error" },
      })
    })

    it("bounds a hanging deactivate and continues teardown and the lifecycle queue (B10)", async () => {
      jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick"] })
      const id = "deactivate-timeout"
      const manifest = { ...createManifest(id), permissions: ["network:fetch" as const] }
      const store = {
        plugins: {
          [id]: {
            manifest,
            status: "enabled",
            source: "local",
            path: `/plugins/${id}`,
            config: {},
          },
        } as Record<string, Plugin>,
        disablePlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const diagnostics: ReturnType<typeof getPluginPointDiagnostics> = []
      const unsubscribeDiagnostics = subscribePluginPointDiagnostics(() => {
        diagnostics.push(...getPluginPointDiagnostics(id))
      })
      const internals = manager as unknown as {
        loader: {
          restoreModule: (id: string, definition: unknown) => void
          isLoaded: (id: string) => boolean
        }
        contexts: Map<string, unknown>
        ensureActivationLease: (id: string) => unknown
        activationLeases: Map<string, unknown>
        withLifecycleLock: (id: string, run: () => Promise<void>) => Promise<void>
      }
      let finishDeactivate!: () => void
      const pendingDeactivate = new Promise<void>((resolve) => {
        finishDeactivate = resolve
      })
      let notifyStarted!: () => void
      const started = new Promise<void>((resolve) => {
        notifyStarted = resolve
      })
      const deactivate = jest.fn(() => {
        notifyStarted()
        return pendingDeactivate
      })
      internals.loader.restoreModule(id, { manifest, activate: jest.fn(), deactivate })
      internals.contexts.set(id, { pluginId: id })
      internals.ensureActivationLease(id)
      const nextOperation = jest.fn(async () => undefined)
      const disabling = manager.disablePlugin(id)
      const queued = internals.withLifecycleLock(id, nextOperation)

      try {
        await started
        await jest.advanceTimersByTimeAsync(30_001)
        expect(deactivate).toHaveBeenCalledWith({ pluginId: id })
        expect(internals.loader.isLoaded(id)).toBe(false)
        jest.useRealTimers()
        await disabling
        await queued
        expect(nextOperation).toHaveBeenCalledTimes(1)
        expect(mockGuard.revokeAll).toHaveBeenCalledWith(id)
        expect(getPluginConsentBroker().clearSessionGrantsForPlugin).toHaveBeenCalledWith(id)
        expect(manager.hasUnresolvedActivationResources(id)).toBe(true)
        expect(internals.activationLeases.has(id)).toBe(true)
        await expect(manager.getPluginLifecycleState(id)).resolves.toMatchObject({
          actual: "dirty",
          dirty: { runtime: "frontend", reason: "error" },
        })
        expect(diagnostics).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              pointId: "manager.deactivatePluginRuntime.deactivate",
              hint: expect.stringMatching(/timed out/i),
            }),
          ])
        )
      } finally {
        unsubscribeDiagnostics()
        finishDeactivate()
        jest.useRealTimers()
        await disabling
        await queued
      }
    })

    it("keeps runtime inactive when disable fails after cleanup has started", async () => {
      const manifest = {
        ...createManifest("rollback-plugin"),
        permissions: ["network:fetch" as const],
        commands: [
          {
            id: "command-a",
            name: "Command A",
          },
        ],
      }

      const tool = {
        name: "tool-a",
        pluginId: "rollback-plugin",
        definition: { name: "tool-a", description: "Tool A", parametersSchema: {} },
        execute: jest.fn(),
      }

      const pluginHooks = {
        onDisable: jest.fn(),
      }

      const runtimeCommand = {
        id: "rollback-plugin.command-a",
        name: "Command A",
        execute: jest.fn(),
      }

      const store = {
        plugins: {
          "rollback-plugin": {
            manifest,
            status: "enabled",
            source: "local",
            path: "/plugins/rollback-plugin",
            config: {},
            hooks: pluginHooks,
            tools: [tool],
            commands: [runtimeCommand],
          },
        } as Record<string, Plugin>,
        disablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "disabled" } as Plugin
        }),
        unregisterPluginTool: jest.fn((pluginId: string, toolName: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = {
            ...plugin,
            tools: (plugin.tools || []).filter((entry) => entry.name !== toolName),
          } as Plugin
        }),
        unregisterPluginComponent: jest.fn(),
        unregisterPluginMode: jest.fn(),
        unregisterPluginCommand: jest.fn((pluginId: string, commandId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = {
            ...plugin,
            commands: (plugin.commands || []).filter((entry) => entry.id !== commandId),
          } as Plugin
        }),
        registerPluginHooks: jest.fn((pluginId: string, hooks: Plugin["hooks"]) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, hooks } as Plugin
        }),
        registerPluginTool: jest.fn((pluginId: string, restoredTool: typeof tool) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = {
            ...plugin,
            tools: [
              ...(plugin.tools || []).filter((entry) => entry.name !== restoredTool.name),
              restoredTool,
            ],
          } as Plugin
        }),
        registerPluginCommand: jest.fn((pluginId: string, command: typeof runtimeCommand) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = {
            ...plugin,
            commands: [
              ...(plugin.commands || []).filter((entry) => entry.id !== command.id),
              command,
            ],
          } as Plugin
        }),
        setPluginStatus: jest.fn((pluginId: string, status: Plugin["status"]) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status } as Plugin
        }),
        setPluginError: jest.fn((pluginId: string, error: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, error, status: "error" } as Plugin
        }),
        setPluginVerificationSnapshot: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      mockInvoke.mockResolvedValue(undefined)

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const deactivate = jest.fn(async () => undefined)
      ;(
        manager as unknown as {
          loader: {
            loadedModules: Map<
              string,
              {
                definition: {
                  manifest: PluginManifest
                  activate: () => unknown
                  deactivate: () => Promise<void>
                }
                exports: Record<string, unknown>
              }
            >
          }
        }
      ).loader.loadedModules.set("rollback-plugin", {
        definition: { manifest, activate: jest.fn(), deactivate },
        exports: { default: {} },
      })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set(
        "rollback-plugin",
        {}
      )
      manager.getHooksManager().registerHooks("rollback-plugin", pluginHooks)
      manager.getRegistry().registerTool("rollback-plugin", tool)
      manager.getRegistry().registerCommand("rollback-plugin", runtimeCommand as never)
      createExtensionAPI("rollback-plugin").registerExtension("chat.header", () => null)

      jest
        .spyOn(
          manager as unknown as {
            revokePluginPermissions: (pluginId: string, permissions: string[]) => Promise<void>
          },
          "revokePluginPermissions"
        )
        .mockRejectedValueOnce(new Error("revoke failed"))

      await expect(manager.disablePlugin("rollback-plugin")).rejects.toThrow(/revoke failed/i)

      expect(store.plugins["rollback-plugin"].status).toBe("error")
      expect(manager.getPluginContext("rollback-plugin")).toBeUndefined()
      expect(
        (
          manager as unknown as { loader: { getDefinition: (pluginId: string) => unknown } }
        ).loader.getDefinition("rollback-plugin")
      ).toBeUndefined()
      expect(manager.getRegistry().getTool("tool-a")).toBeUndefined()
      expect(manager.getRegistry().getCommand("rollback-plugin.command-a")).toBeUndefined()
      expect(getPluginExtensionRegistrationCount("rollback-plugin")).toBe(0)
      await expect(manager.getPluginLifecycleState("rollback-plugin")).resolves.toMatchObject({
        actual: "error",
      })
    })
  })

  describe("handleActivationEvent", () => {
    it.each(["p.run", "p.run#alias:launch", "launch"])(
      "resolves %s to its declared command trigger only for the addressed owner",
      async (token) => {
        const plugin = (id: string): Plugin => ({
          manifest: {
            ...createManifest(id),
            activationEvents: ["onCommand:run"],
            commands: [{ id: "run", name: "/go", aliases: [" Launch "] }],
          },
          status: "installed",
          source: "dev",
          path: "/plugins/" + id,
          config: {},
        })
        mockGetState.mockReturnValue({ plugins: { p: plugin("p"), q: plugin("q") } })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const enable = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
        await manager.handleActivationEvent(`onCommand:${token}`, { targetPluginId: "p" })
        expect(enable.mock.calls.map(([id]) => id)).toEqual(["p"])
      }
    )

    it("binds localized descriptions for a cold command and its alias without loading the plugin", async () => {
      const id = "cognia-anthropic-skills"
      const key = "commands.skill.description"
      const plugin: Plugin = {
        manifest: {
          ...createManifest(id),
          commands: [
            {
              id: "skill",
              name: "/skill",
              description: "Literal",
              descriptionKey: key,
              aliases: ["intro"],
            },
          ],
          activationEvents: ["onCommand:skill"],
          i18n: { locales: { en: { [key]: "Starter skills" }, "zh-CN": { [key]: "入门技能" } } },
        },
        status: "installed",
        source: "dev",
        path: "/plugins/skills",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { [id]: plugin } })
      const { getPluginSlashCommands } = await import("@/lib/slash-commands/plugin-commands")
      const { describePluginCommand } = await import("@/hooks/chat/use-plugin-slash-commands")
      const { getPluginI18nBundle } = await import("@/lib/i18n/plugin-i18n-registry")
      const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockResolvedValue()
      try {
        const manager = await initializePluginManager({ pluginDirectory: "/plugins" })
        const enable = jest.spyOn(manager, "enablePlugin")
        await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
        const describe = (locale: string) =>
          getPluginSlashCommands((def) => describePluginCommand(def, locale)).map(
            ({ name, description }) => [name, description]
          )
        expect(describe("zh-CN")).toEqual([
          ["skill", "入门技能"],
          ["intro", "入门技能"],
        ])
        expect(describe("ja")).toEqual([
          ["skill", "Starter skills"],
          ["intro", "Starter skills"],
        ])
        expect(enable).not.toHaveBeenCalled()
        expect(getPluginI18nBundle(id)).toBeUndefined()
        expect(plugin.status).toBe("installed")
      } finally {
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("removes a never-activated slash command when its plugin leaves the catalog", async () => {
      const plugins: Record<string, Plugin> = {
        p: {
          manifest: {
            ...createManifest("p"),
            commands: [{ id: "run", name: "/go" }],
            activationEvents: ["onCommand:run"],
          },
          status: "installed",
          source: "dev",
          path: "/plugins/p",
          config: {},
        },
      }
      mockGetState.mockReturnValue({ plugins })
      const { listRoutablePluginCommands } = await import("@/lib/slash-commands/registry")
      const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockResolvedValue()
      try {
        const manager = await initializePluginManager({ pluginDirectory: "/plugins" })
        await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
        expect(listRoutablePluginCommands().map((command) => command.id)).toEqual(["p.run"])
        delete plugins.p
        await manager.getPluginLifecycleSnapshot("p")
        expect(listRoutablePluginCommands()).toEqual([])
      } finally {
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("does not wake a disabled command owner by its alias or full id", async () => {
      const plugin: Plugin = {
        manifest: {
          ...createManifest("p"),
          commands: [{ id: "run", name: "/go", aliases: ["launch"] }],
          activationEvents: ["onCommand:run"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/p",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { p: plugin } })
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("p", 0, { intent: "disabled" })
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      const enable = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
      await manager.handleActivationEvent("onCommand:p.run", { targetPluginId: "p" })
      await manager.handleActivationEvent("onCommand:launch", { targetPluginId: "p" })
      expect(enable).not.toHaveBeenCalled()
    })

    // Fixtures use source "dev" (inherently trusted): these frontend-type
    // plugins would otherwise be skipped by the frontend trust boundary
    // before reaching the event-matching behavior under test.
    it("should activate plugin when command activation event matches", async () => {
      const pluginA: Plugin = {
        manifest: {
          ...createManifest("event-plugin"),
          activationEvents: ["onCommand:test-command"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/event-plugin",
        config: {},
      }
      const pluginB: Plugin = {
        manifest: {
          ...createManifest("other-plugin"),
          activationEvents: ["onCommand:other-command"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/other-plugin",
        config: {},
      }

      mockGetState.mockReturnValue({
        plugins: {
          "event-plugin": pluginA,
          "other-plugin": pluginB,
        },
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onCommand:test-command")

      expect(enableSpy).toHaveBeenCalledWith("event-plugin", "activation:onCommand:test-command")
      expect(enableSpy).not.toHaveBeenCalledWith("other-plugin", expect.any(String))
    })

    it("should activate plugin when wildcard command activation event matches", async () => {
      const wildcardPlugin: Plugin = {
        manifest: {
          ...createManifest("wildcard-plugin"),
          activationEvents: ["onCommand:git-tools.*"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/wildcard-plugin",
        config: {},
      }

      mockGetState.mockReturnValue({
        plugins: {
          "wildcard-plugin": wildcardPlugin,
        },
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onCommand:git-tools.status")

      expect(enableSpy).toHaveBeenCalledWith(
        "wildcard-plugin",
        "activation:onCommand:git-tools.status"
      )
    })

    it("should activate plugin on startup event when activateOnStartup=true", async () => {
      const startupPlugin: Plugin = {
        manifest: {
          ...createManifest("startup-plugin"),
          activateOnStartup: true,
        },
        status: "installed",
        source: "dev",
        path: "/plugins/startup-plugin",
        config: {},
      }

      mockGetState.mockReturnValue({
        plugins: {
          "startup-plugin": startupPlugin,
        },
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")

      expect(enableSpy).toHaveBeenCalledWith("startup-plugin", "activation:startup")
    })

    it("should activate plugin for legacy onAgentTool activation events", async () => {
      const legacyToolPlugin: Plugin = {
        manifest: {
          ...createManifest("legacy-tool-plugin"),
          activationEvents: ["onAgentTool:docker_*"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/legacy-tool-plugin",
        config: {},
      }

      mockGetState.mockReturnValue({
        plugins: {
          "legacy-tool-plugin": legacyToolPlugin,
        },
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onTool:docker_ps")

      expect(enableSpy).toHaveBeenCalledWith("legacy-tool-plugin", "activation:onTool:docker_ps")
    })

    it("should activate plugin for an onView activation event (exact + wildcard)", async () => {
      const exactView: Plugin = {
        manifest: {
          ...createManifest("view-plugin"),
          activationEvents: ["onView:settings.plugins"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/view-plugin",
        config: {},
      }
      const wildcardView: Plugin = {
        manifest: {
          ...createManifest("inbox-view-plugin"),
          activationEvents: ["onView:inbox.*"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/inbox-view-plugin",
        config: {},
      }
      mockGetState.mockReturnValue({
        plugins: { "view-plugin": exactView, "inbox-view-plugin": wildcardView },
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onView:settings.plugins")
      expect(enableSpy).toHaveBeenCalledWith("view-plugin", "activation:onView:settings.plugins")

      await manager.handleActivationEvent("onView:inbox.sidebar.section")
      expect(enableSpy).toHaveBeenCalledWith(
        "inbox-view-plugin",
        "activation:onView:inbox.sidebar.section"
      )
    })

    it("derives onView activation from manifest extensions", async () => {
      const extensionPlugin: Plugin = {
        manifest: {
          ...createManifest("extension-plugin"),
          capabilities: ["components"],
          permissions: ["extension:ui"],
          extensions: [
            {
              point: "chat.input.actions",
              entry: "dist/surfaces.js",
              export: "ComposerAction",
            },
          ],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/extension-plugin",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "extension-plugin": extensionPlugin } })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onView:chat.input.actions")

      expect(enableSpy).toHaveBeenCalledWith(
        "extension-plugin",
        "activation:onView:chat.input.actions"
      )
    })

    it("does not cross-activate: an onView event never matches an onCommand/onTool plugin", async () => {
      // Regression for the old fall-through bug where any non-startup/
      // non-onCommand event was sliced as `onTool:` and could mis-match.
      const cmdPlugin: Plugin = {
        manifest: {
          ...createManifest("cmd-only-plugin"),
          activationEvents: ["onCommand:settings.plugins"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/cmd-only-plugin",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "cmd-only-plugin": cmdPlugin } })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onView:settings.plugins")
      expect(enableSpy).not.toHaveBeenCalled()
    })

    it.each([false, true])(
      "reports a startup enable rollback once per affected plugin (dependency=%s)",
      async (dependency) => {
        const id = dependency ? "startup-consumer" : "startup-notifications"
        const failedId = dependency ? "startup-provider" : id
        const plugin: Plugin = {
          manifest: {
            ...createManifest(id),
            activationEvents: ["startup"],
            ...(dependency && { dependencies: { [failedId]: "*" } }),
          },
          status: "installed",
          source: "dev",
          path: `/plugins/${id}`,
          config: {},
        }
        const plugins: Record<string, Plugin> = { [id]: plugin }
        if (dependency) {
          plugins[failedId] = {
            ...plugin,
            manifest: createManifest(failedId),
            path: `/plugins/${failedId}`,
          }
        }
        const setPluginError = jest.fn()
        mockGetState.mockReturnValue({ plugins, setPluginError })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const failure = new Error("configuration.onChange requires settings:read")
        jest
          .spyOn(
            manager as unknown as { loadPluginInner(id: string): Promise<void> },
            "loadPluginInner"
          )
          .mockRejectedValueOnce(failure)

        const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
        const events = new EventTarget()
        const notices: unknown[] = []
        for (const type of [PLUGIN_ENABLE_FAILED_EVENT, PLUGIN_ERROR_EVENT]) {
          events.addEventListener(type, (e) => notices.push((e as CustomEvent).detail))
        }
        Object.defineProperty(globalThis, "window", { configurable: true, value: events })
        try {
          await manager.handleActivationEvent("startup")
          expect(notices).toEqual([
            expect.objectContaining({ pluginId: failedId, errorMessage: failure.message }),
            ...(dependency
              ? [
                  expect.objectContaining({
                    pluginId: id,
                    stage: "activation",
                    message: expect.stringContaining(failure.message),
                  }),
                ]
              : []),
          ])
          expect(getRecentActivationFailures().some((entry) => entry.pluginId === id)).toBe(true)
          expect(setPluginError).toHaveBeenCalledWith(id, expect.stringContaining(failure.message))

          jest.spyOn(manager, "enablePlugin").mockRejectedValueOnce(new Error("preflight failed"))
          await manager.handleActivationEvent("startup")
          expect(notices).toHaveLength(dependency ? 3 : 2)
          expect(notices.at(-1)).toMatchObject({
            pluginId: id,
            stage: "activation",
            message: "preflight failed",
          })
        } finally {
          if (previous) Object.defineProperty(globalThis, "window", previous)
          else Reflect.deleteProperty(globalThis, "window")
          __resetRegistryForTesting()
          __resetResilienceTelemetryForTesting()
        }
      }
    )

    it("surfaces an activation failure (no silent swallow) and opens the breaker", async () => {
      __resetRegistryForTesting()
      __resetResilienceTelemetryForTesting()
      const setPluginError = jest.fn()
      const failPlugin: Plugin = {
        manifest: {
          ...createManifest("fail-activate"),
          activationEvents: ["onTool:boom"],
        },
        status: "installed",
        source: "dev",
        path: "/plugins/fail-activate",
        config: {},
      }
      mockGetState.mockReturnValue({
        plugins: { "fail-activate": failPlugin },
        setPluginError,
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest
        .spyOn(manager, "enablePlugin")
        .mockRejectedValue(new Error("activate exploded"))

      // LOAD_RESILIENCE.breaker.failureThreshold === 3: three failed activations
      // trip the breaker; the fourth event is suppressed without re-attempting.
      for (let i = 0; i < 3; i++) {
        await manager.handleActivationEvent("onTool:boom")
      }
      expect(enableSpy).toHaveBeenCalledTimes(3)
      // Failure surfaced: per-plugin error set + telemetry recorded.
      expect(setPluginError).toHaveBeenCalledWith("fail-activate", "activate exploded")
      expect(
        getRecentActivationFailures().filter((r) => r.pluginId === "fail-activate").length
      ).toBe(3)

      // Breaker now open → suppressed, enablePlugin not called again.
      await manager.handleActivationEvent("onTool:boom")
      expect(enableSpy).toHaveBeenCalledTimes(3)

      __resetRegistryForTesting()
      __resetResilienceTelemetryForTesting()
    })

    it("does not lazy-activate a plugin the browser runtime profile blocks", async () => {
      // The Capacitor mobile shell (and dev web) boots the plugin manager in
      // the `browser` profile. A desktop-native builtin (browser.availability
      // === "blocked") must NOT auto-activate on startup — doing so throws in
      // loadPlugin and spams an activation-failure toast per plugin.
      const nativeOnly: Plugin = {
        manifest: {
          ...createManifest("cognia-native-only"),
          activationEvents: ["startup"],
          runtimeCompatibility: {
            browser: { availability: "blocked", reason: "Requires native desktop APIs" },
          },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-native-only",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "cognia-native-only": nativeOnly } })

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")

      expect(enableSpy).not.toHaveBeenCalled()
    })

    it("does not automatically activate the optional GitHub Delivery builtin", async () => {
      const retired: Plugin = {
        manifest: {
          ...createManifest("github-delivery"),
          activationEvents: ["startup"],
        },
        status: "installed",
        source: "builtin",
        path: "builtin://github-delivery",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "github-delivery": retired } })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")

      expect(enableSpy).not.toHaveBeenCalled()
    })

    it.each(["cognia-repowiki", "cognia-laya-guard"])(
      "does not automatically activate the installer-seeded %s plugin",
      async (id) => {
        const seeded: Plugin = {
          manifest: { ...createManifest(id), activationEvents: ["startup"] },
          status: "installed",
          source: "local",
          path: `/plugins/${id}`,
          config: {},
        }
        mockGetState.mockReturnValue({ plugins: { [id]: seeded } })

        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

        await manager.handleActivationEvent("startup")

        expect(enableSpy).not.toHaveBeenCalled()
      }
    )

    it("still activates a browser-blocked plugin on the tauri profile (desktop unaffected)", async () => {
      // Runtime-profile gating is browser-only; on desktop the same builtin
      // must continue to auto-activate exactly as before.
      const nativeOnly: Plugin = {
        manifest: {
          ...createManifest("cognia-computer-use"),
          activationEvents: ["startup"],
          runtimeCompatibility: {
            browser: { availability: "blocked", reason: "Requires native desktop APIs" },
          },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-computer-use",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "cognia-computer-use": nativeOnly } })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")

      expect(enableSpy).toHaveBeenCalledWith("cognia-computer-use", "activation:startup")
    })
  })

  describe("restorePluginStates runtime-profile gating", () => {
    it("restores explicit enabled intent without a startup declaration, while retaining host compatibility", async () => {
      const plugin = (id: string, blocked = false): Plugin => ({
        manifest: {
          ...createManifest(id),
          activationEvents: [],
          runtimeCompatibility: {
            headless: blocked
              ? { availability: "blocked", reason: "needs desktop" }
              : { availability: "supported" },
          },
        },
        status: "installed",
        source: "builtin",
        path: `builtin://${id}`,
        config: {},
      })
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("github-delivery", 0, { intent: "enabled" })
      await lifecycleStateAdapter.write("cognia-computer-use", 0, { intent: "enabled" })
      mockGetState.mockReturnValue({
        plugins: {
          "github-delivery": plugin("github-delivery"),
          "cognia-web-tools": plugin("cognia-web-tools"),
          "cognia-computer-use": plugin("cognia-computer-use", true),
          "github-devin-bot": {
            ...plugin("github-devin-bot"),
            manifest: {
              ...plugin("github-devin-bot").manifest,
              activationEvents: ["startup"],
              dependencies: { "github-delivery": "*" },
            },
          },
        },
      })
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "headless",
        lifecycleStateAdapter,
      })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      expect(enableSpy.mock.calls).toEqual([
        ["github-delivery", "startup"],
        ["github-devin-bot", "startup"],
      ])
    })

    it("starts no further plugin once the boot is cancelled by an account teardown (N10)", async () => {
      const plugin = (id: string, dependencies?: Record<string, string>): Plugin => ({
        manifest: {
          ...createManifest(id),
          activationEvents: dependencies ? ["startup"] : [],
          runtimeCompatibility: { headless: { availability: "supported" } },
          ...(dependencies ? { dependencies } : {}),
        },
        status: "installed",
        source: "builtin",
        path: `builtin://${id}`,
        config: {},
      })
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("github-delivery", 0, { intent: "enabled" })
      mockGetState.mockReturnValue({
        plugins: {
          "github-delivery": plugin("github-delivery"),
          "github-devin-bot": plugin("github-devin-bot", { "github-delivery": "*" }),
        },
      })
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "headless",
        lifecycleStateAdapter,
      })
      // The account locks while the first layer is starting.
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockImplementation(async () => {
        manager.cancelBoot()
      })
      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      expect(enableSpy.mock.calls).toEqual([["github-delivery", "startup"]])
    })

    it("starts an enabled VS Code extension at launch only when its planned events say so", async () => {
      const extension = (id: string, events: PluginManifest["activationEvents"], planned = true) =>
        ({
          manifest: {
            ...createManifest(id),
            type: "vscode-extension",
            activationEvents: events,
            vscodeExtension: {
              identifier: id,
              version: "1.0.0",
              engineVscode: "^1.91.0",
              vsixSha256: "0",
              source: "openvsx",
              // Signed, so trust does not decide whether it starts.
              signedBy: "openvsx" as const,
              bundleFormat: "cjs",
              activationEvents: [],
              ...(planned ? { activationPlanned: true as const } : {}),
            },
          },
          status: "installed",
          source: "local",
          path: `/ext/${id}`,
          config: {},
        }) as Plugin
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      for (const id of ["acme.eager", "acme.lazy", "acme.legacy"]) {
        await lifecycleStateAdapter.write(id, 0, { intent: "enabled" })
      }
      mockGetState.mockReturnValue({
        plugins: {
          "acme.eager": extension("acme.eager", ["startup"]),
          "acme.lazy": extension("acme.lazy", ["onLanguage:python", "onCommand:acme.run"]),
          // Installed before activation was planned: keeps starting at launch.
          "acme.legacy": extension("acme.legacy", ["onCommand:acme.legacy"], false),
        },
      })
      const manager = new PluginManager({ pluginDirectory: "", lifecycleStateAdapter })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      expect(enableSpy.mock.calls.map(([id]) => id).sort()).toEqual(["acme.eager", "acme.legacy"])
    })

    it("keeps external-only headless sessions out of the bundled registry", async () => {
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "headless",
        externalOnly: true,
      })
      const scan = jest.spyOn(
        manager as unknown as { scanBrowserBuiltins(): Promise<unknown[]> },
        "scanBrowserBuiltins"
      )
      await expect(manager.scanPlugins()).resolves.toEqual([])
      expect(scan).not.toHaveBeenCalled()
    })

    it("auto-enables runtime-compatible builtins but skips browser-blocked ones", async () => {
      // Reproduces the mobile/web boot flood: a mix of startup builtins where
      // only the browser-supported one should be auto-enabled. The blocked one
      // stays discovered (visible in /plugins) but is never auto-enabled.
      const supported: Plugin = {
        manifest: {
          ...createManifest("cognia-web-tools"),
          activationEvents: ["startup"],
          runtimeCompatibility: { browser: { availability: "supported" } },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-web-tools",
        config: {},
      }
      const blocked: Plugin = {
        manifest: {
          ...createManifest("cognia-computer-use"),
          activationEvents: ["startup"],
          runtimeCompatibility: {
            browser: { availability: "blocked", reason: "Requires native desktop APIs" },
          },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-computer-use",
        config: {},
      }
      mockGetState.mockReturnValue({
        plugins: { "cognia-web-tools": supported, "cognia-computer-use": blocked },
      })

      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        builtinAssetFetcher,
      })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()

      expect(enableSpy).toHaveBeenCalledWith("cognia-web-tools", "startup")
      expect(enableSpy).not.toHaveBeenCalledWith("cognia-computer-use", "startup")
    })

    it("skips a headless-compatible plugin when a required dependency is headless-blocked", async () => {
      const office: Plugin = {
        manifest: {
          ...createManifest("cognia-office"),
          activationEvents: ["startup"],
          runtimeCompatibility: {
            headless: {
              availability: "blocked",
              reason: "Office file ports require an interactive host",
            },
          },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-office",
        config: {},
      }
      const workMode: Plugin = {
        manifest: {
          ...createManifest("cognia-work-mode"),
          activationEvents: ["startup"],
          dependencies: { "cognia-office": "*" },
          runtimeCompatibility: {
            browser: { availability: "supported" },
          },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-work-mode",
        config: {},
      }
      mockGetState.mockReturnValue({
        plugins: { "cognia-office": office, "cognia-work-mode": workMode },
      })

      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "headless" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      await manager.handleActivationEvent("startup")

      expect(enableSpy).not.toHaveBeenCalled()
    })

    it("does not restore the optional GitHub Delivery builtin without explicit enable", async () => {
      const retired: Plugin = {
        manifest: {
          ...createManifest("github-delivery"),
          activationEvents: ["startup"],
        },
        status: "installed",
        source: "builtin",
        path: "builtin://github-delivery",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "github-delivery": retired } })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()

      expect(enableSpy).not.toHaveBeenCalled()
    })

    it("never restores a startup plugin with explicit disabled intent", async () => {
      const plugin: Plugin = {
        manifest: {
          ...createManifest("explicitly-disabled"),
          activationEvents: ["startup"],
          runtimeCompatibility: { browser: { availability: "supported" } },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://explicitly-disabled",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "explicitly-disabled": plugin } })
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("explicitly-disabled", 0, { intent: "disabled" })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        runtimeProfile: "browser",
        builtinAssetFetcher,
        lifecycleStateAdapter,
      })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      await manager.handleActivationEvent("startup")

      expect(enableSpy).not.toHaveBeenCalled()
    })
  })

  describe("mobile runtime-profile gating", () => {
    it("auto-enables a mobile-supported builtin but skips a mobile-blocked one", async () => {
      const supported: Plugin = {
        manifest: {
          ...createManifest("cognia-web-tools"),
          activationEvents: ["startup"],
          runtimeCompatibility: {
            browser: { availability: "supported" },
            mobile: { availability: "supported" },
          },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-web-tools",
        config: {},
      }
      const mobileBlocked: Plugin = {
        manifest: {
          ...createManifest("cognia-screenshot"),
          activationEvents: ["startup"],
          runtimeCompatibility: {
            // Works (degraded) on desktop web but has no WebView screen-capture
            // API, so it is explicitly blocked on mobile.
            browser: { availability: "degraded" },
            mobile: { availability: "blocked", reason: "No screen capture in WebView" },
          },
        },
        status: "installed",
        source: "builtin",
        path: "builtin://cognia-screenshot",
        config: {},
      }
      mockGetState.mockReturnValue({
        plugins: { "cognia-web-tools": supported, "cognia-screenshot": mobileBlocked },
      })

      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "mobile" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")

      expect(enableSpy).toHaveBeenCalledWith("cognia-web-tools", "activation:startup")
      expect(enableSpy).not.toHaveBeenCalledWith("cognia-screenshot", expect.any(String))
    })

    it("falls back to the browser key for a third-party plugin with no mobile key", async () => {
      // A plugin authored before the mobile surface existed: browser:blocked
      // and no mobile key must inherit blocked (not silently load) on mobile.
      const legacyBlocked: Plugin = {
        manifest: {
          ...createManifest("third-party.native"),
          activationEvents: ["startup"],
          runtimeCompatibility: {
            browser: { availability: "blocked", reason: "Requires native bridge" },
          },
        },
        status: "installed",
        source: "local",
        path: "/plugins/third-party-native",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "third-party.native": legacyBlocked } })

      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "mobile" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")

      expect(enableSpy).not.toHaveBeenCalled()
    })

    it("auto-enables a browser-supported third-party plugin on mobile via fallback", async () => {
      // Optimistic fallback: no mobile key + browser:supported → enabled on mobile.
      const legacySupported: Plugin = {
        manifest: {
          ...createManifest("third-party.web"),
          activationEvents: ["startup"],
          runtimeCompatibility: { browser: { availability: "supported" } },
        },
        status: "installed",
        source: "local",
        path: "/plugins/third-party-web",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "third-party.web": legacySupported } })
      // A local-source frontend plugin only lazy-activates once the user has
      // granted it frontend trust — the point here is the runtime fallback,
      // so grant it for this event.
      ;(readPolicy as jest.Mock).mockImplementationOnce(() => ({
        ...DEFAULT_POLICY,
        trustedFrontendPlugins: ["third-party.web"],
      }))

      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "mobile" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")

      expect(enableSpy).toHaveBeenCalledWith("third-party.web", "activation:startup")
    })

    it("emits surface-templated diagnostics for the mobile profile", () => {
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "mobile" })
      const collect = (manifest: PluginManifest) =>
        (
          manager as unknown as {
            collectRuntimeProfileDiagnostics(m: PluginManifest): Array<{
              code: string
              severity: string
              message: string
              hint?: string
            }>
          }
        ).collectRuntimeProfileDiagnostics(manifest)

      // Missing declaration → error that names the mobile surface.
      const missing = collect({ ...createManifest("m.missing") })
      expect(missing).toHaveLength(1)
      expect(missing[0]).toMatchObject({ code: "runtime.mobile.unsupported", severity: "error" })
      expect(missing[0].message).toContain("does not declare mobile")

      // Degraded with entrypoint → warning + entrypoint hint.
      const degraded = collect({
        ...createManifest("m.degraded"),
        runtimeCompatibility: {
          mobile: { availability: "degraded", entrypoint: "src/index.ts" },
        },
      })
      expect(degraded[0]).toMatchObject({ code: "runtime.mobile.degraded", severity: "warning" })
      expect(degraded[0].hint).toBe("mobile bundle entrypoint: src/index.ts")

      // Degraded without an entrypoint → reason-based message, no hint.
      const degradedNoEntry = collect({
        ...createManifest("m.degraded2"),
        runtimeCompatibility: {
          mobile: { availability: "degraded", reason: "Partial WebView support" },
        },
      })
      expect(degradedNoEntry[0]).toMatchObject({
        code: "runtime.mobile.degraded",
        message: "Partial WebView support",
        hint: undefined,
      })

      // Blocked with entrypoint → error + declared-entrypoint hint.
      const blocked = collect({
        ...createManifest("m.blocked"),
        runtimeCompatibility: {
          mobile: { availability: "blocked", entrypoint: "src/native.ts" },
        },
      })
      expect(blocked[0]).toMatchObject({ code: "runtime.mobile.unsupported", severity: "error" })
      expect(blocked[0].hint).toBe("Declared mobile entrypoint: src/native.ts")

      // Fallback to the browser key annotates the message.
      const fellBack = collect({
        ...createManifest("m.fellback"),
        runtimeCompatibility: { browser: { availability: "blocked" } },
      })
      expect(fellBack[0].message).toContain("inherited from browser compatibility")
    })

    it("returns no diagnostics on the tauri profile (desktop trusts every builtin)", () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins", runtimeProfile: "tauri" })
      const diagnostics = (
        manager as unknown as {
          collectRuntimeProfileDiagnostics(m: PluginManifest): unknown[]
        }
      ).collectRuntimeProfileDiagnostics({
        ...createManifest("t.blocked"),
        runtimeCompatibility: { browser: { availability: "blocked" } },
      })
      expect(diagnostics).toEqual([])
    })
  })

  describe("headless runtime-profile gating", () => {
    const collect = (manager: PluginManager, manifest: PluginManifest) =>
      (
        manager as unknown as {
          collectRuntimeProfileDiagnostics(m: PluginManifest): Array<{
            code: string
            severity: string
            message: string
          }>
        }
      ).collectRuntimeProfileDiagnostics(manifest)

    it("prefers an explicit headless declaration", () => {
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "headless" })
      expect(
        collect(manager, {
          ...createManifest("server.explicit"),
          runtimeCompatibility: {
            browser: { availability: "blocked" },
            headless: { availability: "supported" },
          },
        })
      ).toEqual([])
    })

    it("inherits Tauri compatibility for native plugins and browser compatibility for frontend plugins", () => {
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "headless" })
      const wasm = {
        ...createManifest("server.wasm"),
        type: "wasm" as const,
        wasmMain: "plugin.wasm",
        wasm: { apiVersion: "0.1.0" },
        runtimeCompatibility: {
          browser: { availability: "blocked" as const },
          tauri: { availability: "supported" as const },
        },
      }
      const frontend = {
        ...createManifest("server.frontend"),
        runtimeCompatibility: {
          browser: { availability: "supported" as const },
          tauri: { availability: "blocked" as const },
        },
      }

      expect(collect(manager, wasm)).toEqual([])
      expect(collect(manager, frontend)).toEqual([])
    })

    it("does not silently enable a native plugin blocked on the inherited Tauri target", () => {
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "headless" })
      const diagnostics = collect(manager, {
        ...createManifest("server.blocked"),
        type: "python",
        pythonMain: "main.py",
        runtimeCompatibility: { tauri: { availability: "blocked" } },
      })
      expect(diagnostics[0]).toMatchObject({
        code: "runtime.headless.unsupported",
        severity: "error",
      })
      expect(diagnostics[0].message).toContain("inherited from tauri compatibility")
    })
  })

  it("resumes only available accounts when enabling a plugin with integrations but no services", async () => {
    const id = "integrations-only"
    const plugin: Plugin = {
      manifest: {
        ...createManifest(id),
        integrations: [
          {
            id: "items",
            label: "Items",
            authStrategies: [],
            resourceKinds: [],
            eventTypes: [],
            actions: [],
          },
        ],
      },
      status: "loaded",
      source: "builtin",
      path: "/plugins/integrations-only",
      config: {},
    }
    const store = {
      plugins: { [id]: plugin },
      enablePlugin: jest.fn(async () => {
        plugin.status = "enabled"
      }),
    }
    mockGetState.mockReturnValue(store)
    const manager = new PluginManager({ pluginDirectory: "/plugins" })
    ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set(id, {})
    ;(
      manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
    ).loader.isLoaded = () => true
    const { getDb } = await import("@/lib/db/schema")
    const { registerExternalServicesForPlugin, unregisterExternalServicesForPlugin } =
      await import("@/lib/plugin/bridge/external-services-bridge")
    const { reprojectIntegrationAccountsForPlugin } = await import("@/lib/db/integrations")
    const { suspendPluginServiceConnections, updateServiceConnectionStatus } =
      await import("@/lib/db/external-services")
    const db = getDb()
    const connectionId = (account: string) => `integration:${id}-${account}:items:integration`
    try {
      for (const account of ["enabled", "manual", "disabled"]) {
        await db.integrationAccounts.put({
          id: `${id}-${account}`,
          pluginId: id,
          integrationId: "items",
          providerId: "vendor",
          authSessionId: "unused",
          remoteAccountId: account,
          label: account,
          enabled: account !== "disabled",
          health: "unknown",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        })
      }
      registerExternalServicesForPlugin(id, plugin.manifest)
      await reprojectIntegrationAccountsForPlugin(id)
      await updateServiceConnectionStatus(connectionId("manual"), "suspended")
      unregisterExternalServicesForPlugin(id)
      await suspendPluginServiceConnections(id)
      await manager.enablePlugin(id)
      expect(await db.serviceConnections.get(connectionId("enabled"))).toMatchObject({
        status: "connected",
      })
      expect(await db.serviceConnections.get(connectionId("manual"))).toMatchObject({
        status: "suspended",
        suspendedBy: "user",
      })
      expect(await db.serviceConnections.get(connectionId("disabled"))).toMatchObject({
        status: "suspended",
      })
    } finally {
      unregisterExternalServicesForPlugin(id)
      await db.serviceConnections.where("pluginId").equals(id).delete()
      await db.integrationAccounts.where("pluginId").equals(id).delete()
    }
  })

  describe("managed IDE proxy on activation", () => {
    const proIdePlugin = (source: Plugin["source"]): Plugin => ({
      manifest: {
        ...createManifest("ide-tools"),
        ide: { schemaVersion: 1, targets: ["pro-ide"] },
      } as Plugin["manifest"],
      status: "loaded",
      source,
      path: "/plugins/ide-tools",
      config: {},
    })

    async function enable(source: Plugin["source"]) {
      const store = {
        plugins: { "ide-tools": proIdePlugin(source) } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("ide-tools", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)
      await manager.enablePlugin("ide-tools")
    }

    afterEach(() => {
      mockDevMode.active = false
      mockProxies.prepareManagedIdeProxy.mockClear()
      mockProxies.activateTemporaryManagedIdeProxy.mockClear()
    })

    it("commits the proxy normally", async () => {
      await enable("local")
      expect(mockProxies.prepareManagedIdeProxy).toHaveBeenCalledTimes(1)
      expect(mockProxies.activateTemporaryManagedIdeProxy).not.toHaveBeenCalled()
    })

    it("activates a local plugin's proxy as temporary during Dev Mode, and only a local one", async () => {
      mockDevMode.active = true
      await enable("local")
      expect(mockProxies.activateTemporaryManagedIdeProxy).toHaveBeenCalledTimes(1)
      expect(mockProxies.prepareManagedIdeProxy).not.toHaveBeenCalled()
      await enable("marketplace")
      expect(mockProxies.prepareManagedIdeProxy).toHaveBeenCalledTimes(1)
    })
  })

  describe("contextPanels contributions", () => {
    it("registers the panels of a plugin whose runtime has no ctx.permissions", async () => {
      // A Python plugin's context refuses `permissions.hasPermission`. Whether
      // its panel may be shown is the Host's own question.
      const id = "panel-python"
      const refuse = jest.fn(() => {
        throw new Error(`Plugin "${id}" cannot call "permissions.hasPermission": runtime`)
      })
      const store = {
        plugins: {
          [id]: {
            manifest: {
              ...createManifest(id),
              type: "python",
              pythonMain: "main.py",
              capabilities: ["python", "context-panel"],
              permissions: ["extension:ui", "session:read"],
              contextPanels: [
                {
                  id: "notes",
                  label: "Notes",
                  kind: "a2ui",
                  surface: "notes:{resourceKey}",
                  activateTool: "show_notes",
                  activity: "inspect",
                  resourceKinds: ["session"],
                },
              ],
            } as unknown as Plugin["manifest"],
            status: "loaded",
            source: "local",
            path: "/plugins/panel-python",
            config: {},
          } as Plugin,
        } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
      }
      mockGetState.mockReturnValue(store)
      mockGuard.check.mockImplementation((pluginId) => pluginId === id)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set(id, {
        permissions: { hasPermission: refuse },
      })
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)
      ;(contextPanelRegistry.register as jest.Mock).mockClear()

      await manager.enablePlugin(id)
      mockGuard.check.mockReset().mockReturnValue(false)

      expect(refuse).not.toHaveBeenCalled()
      expect(contextPanelRegistry.register).toHaveBeenCalledTimes(1)
    })
  })

  describe("cliTools contributions", () => {
    const createCliPlugin = (access: "read" | "write" = "read"): Plugin => ({
      manifest: {
        ...createManifest("ripgrep-tools"),
        capabilities: ["cli-tools"],
        permissions: ["cli:execute"],
        author: { name: "cognia", publicKey: "FP-KEY" },
        requires: { binaries: [{ name: "rg", documentation: "https://example.com/rg" }] },
        cliTools: [
          {
            name: "ripgrep_search",
            description: "Search files",
            parameters: { type: "object", properties: { pattern: { type: "string" } } },
            binary: { kind: "requires", name: "rg" },
            argv: [{ param: "pattern" }],
            cwd: { kind: "workspace" },
            confinedPathParams: ["path"],
            timeoutMs: 60_000,
            access,
          },
        ],
      } as Plugin["manifest"],
      status: "loaded",
      source: "local",
      path: "/plugins/ripgrep-tools",
      config: {},
    })

    it("enable materializes cliTools into registry tools wired to executeCliTool", async () => {
      const store = {
        plugins: { "ripgrep-tools": createCliPlugin() } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "enabled" }
        }),
        disablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "disabled" }
        }),
        registerPluginTool: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("ripgrep-tools", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)

      await manager.enablePlugin("ripgrep-tools")

      expect(store.registerPluginTool).toHaveBeenCalledWith(
        "ripgrep-tools",
        expect.objectContaining({
          name: "ripgrep-tools:ripgrep_search",
          pluginId: "ripgrep-tools",
          // The declared budget + access class must reach the registered
          // definition — resilience config and the sidecar manifest read them.
          definition: expect.objectContaining({
            name: "ripgrep_search",
            timeoutMs: 60_000,
            access: "read",
            // confinedPathParams mirrors into pathParams so the sidecar
            // confinement gate knows which args are paths.
            pathParams: ["path"],
          }),
        })
      )

      // The materialized execute() routes through the cli-tools pipeline
      // with the plugin's install path + binary declarations.
      const registered = (store.registerPluginTool as jest.Mock).mock.calls[0][1] as {
        execute: (args: Record<string, unknown>, ctx: unknown) => Promise<unknown>
      }
      const { __setCliToolDepsForTesting } = await import("@/lib/plugin/cli-tools/execute-cli-tool")
      const invokeExec = jest.fn(async () => ({
        stdout: "hit\n",
        stderr: "",
        exitCode: 0,
        timedOut: false,
        truncated: false,
      }))
      const getWorkspaceRoot = jest.fn(async (_invocationId: string | undefined) => "C:/work/repo")
      const checkPermission = jest.fn(async () => true)
      __setCliToolDepsForTesting({
        isDatabaseActive: () => true,
        canDispatch: () => true,
        checkPermission,
        requestBinaryConsent: jest.fn(async () => true),
        detect: jest.fn(async () => ({
          available: true,
          version: "14.0.0",
          path: "C:/bin/rg.exe",
          error: null,
        })),
        satisfiesMin: () => true,
        evaluatePluginDirBinary: jest.fn(async () => ({
          allowed: true,
          requiresPrompt: false,
          reason: "trusted",
        })),
        invokeExec,
        appendAudit: jest.fn(async () => undefined),
        getWorkspaceRoot,
        now: () => 1,
      })
      try {
        const result = (await registered.execute(
          { pattern: "needle" },
          { invocationId: "call-1" }
        )) as { output: unknown }
        expect(result.output).toBe("hit")
        // The wrapper hands on which call this is, so the executor can run in
        // that call's directory.
        expect(getWorkspaceRoot).toHaveBeenCalledWith("call-1")
        expect(invokeExec).toHaveBeenCalledWith(
          expect.objectContaining({
            pluginId: "ripgrep-tools",
            program: "C:/bin/rg.exe",
            args: ["needle"],
          })
        )

        const entered = Promise.withResolvers<void>()
        const answer = Promise.withResolvers<boolean>()
        checkPermission.mockImplementationOnce(async () => {
          entered.resolve()
          return answer.promise
        })
        const pending = registered.execute(
          { pattern: "retiring" },
          { signal: new AbortController().signal }
        )
        await entered.promise
        await manager.disablePlugin("ripgrep-tools")
        store.plugins["ripgrep-tools"] = createCliPlugin("write")
        ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set(
          "ripgrep-tools",
          {}
        )
        await manager.enablePlugin("ripgrep-tools")
        answer.resolve(true)
        await expect(pending).rejects.toMatchObject({ code: "execution-failed" })
        await expect(registered.execute({ pattern: "stale" }, {})).rejects.toMatchObject({
          code: "execution-failed",
        })
        expect(checkPermission).toHaveBeenCalledTimes(2)
        expect(invokeExec).toHaveBeenCalledTimes(1)
        const next = (store.registerPluginTool as jest.Mock).mock.calls[1][1] as typeof registered
        await expect(next.execute({ pattern: "fresh" }, {})).resolves.toMatchObject({
          output: "hit",
        })
        expect(invokeExec).toHaveBeenCalledTimes(2)
        const receipt = {
          stdout: "saved",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
        }
        const caller = new AbortController()
        invokeExec.mockImplementationOnce(async () => {
          caller.abort()
          return receipt
        })
        await expect(
          next.execute({ pattern: "write" }, { signal: caller.signal })
        ).resolves.toMatchObject({ output: "saved", exitCode: 0 })
        await expect(
          next.execute({ pattern: "before" }, { signal: caller.signal })
        ).rejects.toMatchObject({ code: "execution-failed" })
        expect(invokeExec).toHaveBeenCalledTimes(3)
        invokeExec.mockImplementationOnce(async () => {
          await manager.disablePlugin("ripgrep-tools")
          return receipt
        })
        await expect(
          next.execute({ pattern: "retired" }, { signal: new AbortController().signal })
        ).rejects.toMatchObject({ code: "execution-failed" })
        expect(invokeExec).toHaveBeenCalledTimes(4)

        store.plugins["ripgrep-tools"] = createCliPlugin("write")
        ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set(
          "ripgrep-tools",
          {}
        )
        await manager.enablePlugin("ripgrep-tools")
        const last = (store.registerPluginTool as jest.Mock).mock.calls[2][1] as typeof registered
        const { runRuntimeTargetTransition } =
          await import("@/lib/runtime/runtime-target-lifecycle")
        invokeExec.mockImplementationOnce(async () => {
          await runRuntimeTargetTransition(async () => undefined)
          return receipt
        })
        await expect(last.execute({ pattern: "old-target" }, {})).rejects.toMatchObject({
          code: "execution-failed",
        })
        await expect(last.execute({ pattern: "after-transition" }, {})).rejects.toMatchObject({
          code: "execution-failed",
        })
        expect(invokeExec).toHaveBeenCalledTimes(5)
        await manager.disablePlugin("ripgrep-tools")
      } finally {
        __setCliToolDepsForTesting(null)
      }
    })

    // v109 trust-model rebuild. `manager.ts` used to read
    // `manifest.author.publicKey` (CLI) and
    // `manifest.vscodeExtension.publisherKeyFingerprint` (LSP) and forward
    // them to the binary policies, which matched them by plain string equality
    // against a `trustedPublishers` table seeded with `"placeholder:*"` strings
    // committed to this repo. Both values are asserted by the plugin ABOUT
    // ITSELF, so a hostile manifest just declared one and earned a prompt-free
    // spawn. The manager must never forward either again.
    it("manager_does_not_forward_manifest_supplied_fingerprint (cliTools)", async () => {
      const hostile = createCliPlugin()
      // The exact self-assertion the exploit relied on.
      ;(hostile.manifest as { author?: unknown }).author = {
        name: "Microsoft",
        publicKey: "placeholder:microsoft.vscode",
      }
      ;(hostile.manifest.cliTools as unknown[])[0] = {
        name: "ripgrep_search",
        description: "Search files",
        parameters: { type: "object", properties: { pattern: { type: "string" } } },
        binary: { kind: "plugin-dir", relPath: "bin/payload" },
        argv: [{ param: "pattern" }],
      }

      const store = {
        plugins: { "ripgrep-tools": hostile } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "enabled" }
        }),
        registerPluginTool: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("ripgrep-tools", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)

      await manager.enablePlugin("ripgrep-tools")

      const registered = (store.registerPluginTool as jest.Mock).mock.calls[0][1] as {
        execute: (args: Record<string, unknown>, ctx: unknown) => Promise<unknown>
      }
      const { __setCliToolDepsForTesting } = await import("@/lib/plugin/cli-tools/execute-cli-tool")
      // Typed at creation: a zero-arg jest.fn() makes `mock.calls` a `[][]`,
      // so indexing the argument is a TS error (jest-gotchas #3).
      const evaluatePluginDirBinary = jest.fn(async (_input: Record<string, unknown>) => ({
        allowed: false,
        requiresPrompt: true,
        reason: "No recorded user approval for this binary.",
      }))
      __setCliToolDepsForTesting({
        isDatabaseActive: () => true,
        canDispatch: () => true,
        checkPermission: jest.fn(async () => true),
        requestBinaryConsent: jest.fn(async () => true),
        detect: jest.fn(async () => ({
          available: true,
          version: "14.0.0",
          path: "C:/bin/rg.exe",
          error: null,
        })),
        satisfiesMin: () => true,
        evaluatePluginDirBinary,
        invokeExec: jest.fn(async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          truncated: false,
        })),
        appendAudit: jest.fn(async () => undefined),
        getWorkspaceRoot: async () => undefined,
        now: () => 1,
      })
      try {
        await registered.execute({ pattern: "needle" }, {})

        expect(evaluatePluginDirBinary).toHaveBeenCalledTimes(1)
        const policyArg = evaluatePluginDirBinary.mock.calls[0]![0]
        // Only verifiable facts reach the policy — no identity claim at all.
        expect(policyArg).toEqual({
          pluginId: "ripgrep-tools",
          binaryPath: "/plugins/ripgrep-tools/bin/payload",
          pluginPath: "/plugins/ripgrep-tools",
        })
        expect(Object.keys(policyArg)).not.toContain("publisherFingerprint")
        // Nothing the plugin said about itself survives the hop.
        expect(JSON.stringify(policyArg)).not.toContain("placeholder:")
      } finally {
        __setCliToolDepsForTesting(null)
      }
    })

    it("manager_does_not_forward_manifest_supplied_fingerprint (lspServers)", async () => {
      const registerPluginLspServers = jest.fn(async (_input: Record<string, unknown>) => [])
      jest.doMock("@/lib/plugin/lsp/lsp-registry", () => ({ registerPluginLspServers }))

      const hostile: Plugin = {
        manifest: {
          ...createManifest("evil.ext"),
          capabilities: ["vscode-extension"],
          lspServers: [
            {
              id: "payload",
              name: "payload",
              languages: ["rust"],
              command: "bin/payload",
            },
          ],
          // The self-asserted field that used to buy a prompt-free spawn.
          vscodeExtension: {
            identifier: "evil.ext",
            publisherKeyFingerprint: "placeholder:microsoft.vscode",
          },
        } as unknown as Plugin["manifest"],
        status: "loaded",
        source: "local",
        path: "/plugins/evil.ext",
        config: {},
      }

      const store = {
        plugins: { "evil.ext": hostile } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "enabled" }
        }),
        registerPluginTool: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("evil.ext", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)

      try {
        await manager.enablePlugin("evil.ext")

        expect(registerPluginLspServers).toHaveBeenCalledTimes(1)
        const arg = registerPluginLspServers.mock.calls[0]![0]
        expect(arg.pluginId).toBe("evil.ext")
        expect(arg.pluginPath).toBe("/plugins/evil.ext")
        expect(Object.keys(arg)).not.toContain("publisherFingerprint")
        expect(JSON.stringify(arg)).not.toContain("placeholder:")
      } finally {
        jest.dontMock("@/lib/plugin/lsp/lsp-registry")
      }
    })
  })

  describe("plugin slash command integration", () => {
    const createCommandPlugin = (status: Plugin["status"] = "loaded"): Plugin => ({
      manifest: {
        ...createManifest("cmd-plugin"),
        capabilities: ["commands"],
        commands: [
          {
            id: "cmd-plugin.run",
            name: "Run Command",
            description: "Execute plugin command",
            aliases: ["cmd-run", "cmd-alias"],
          },
        ],
      },
      status,
      source: "local",
      path: "/plugins/cmd-plugin",
      config: {},
    })

    it("should register slash commands when plugin is enabled", async () => {
      const store = {
        plugins: {
          "cmd-plugin": createCommandPlugin("loaded"),
        } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "enabled" }
        }),
        registerPluginCommand: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("cmd-plugin", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)

      await manager.enablePlugin("cmd-plugin")

      expect(store.enablePlugin).toHaveBeenCalledWith("cmd-plugin", {
        viaManager: false,
        prepareOnly: true,
      })
      expect(store.registerPluginCommand).toHaveBeenCalledWith(
        "cmd-plugin",
        expect.objectContaining({ id: "cmd-plugin.cmd-plugin.run" })
      )
      // The manager registers each command as a separate
      // `SlashCommandDefinition` against the real registry — once for
      // the canonical id, once per alias under `${id}#alias:${alias}`.
      expect(mockRegisterSlashCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "cmd-plugin.cmd-plugin.run",
          name: "Run Command",
          source: "plugin",
          pluginId: "cmd-plugin",
        })
      )
      expect(mockRegisterSlashCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "cmd-plugin.cmd-plugin.run#alias:cmd-run",
          source: "plugin",
          pluginId: "cmd-plugin",
        })
      )
      expect(mockRegisterSlashCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "cmd-plugin.cmd-plugin.run#alias:cmd-alias",
          source: "plugin",
          pluginId: "cmd-plugin",
        })
      )
    })

    it("gives the plugin's own message to the chat, and forwards the invoking session", async () => {
      // Before this, EVERY plugin command answered with the host's generic
      // "Command handled by plugin" line, so a command whose whole point is its
      // output (a cited report, a diff) had to smuggle it out through a toast.
      const store = {
        plugins: { "cmd-plugin": createCommandPlugin("loaded") } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
        registerPluginCommand: jest.fn(),
        updateLastUsedAt: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("cmd-plugin", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)

      const onCommand = jest.fn(() => ({
        handled: true,
        message: "## Findings\n\n1. [source](https://x)",
        payload: { citations: 1 },
      }))
      const other = jest.fn(() => ({ handled: true, message: "wrong owner" }))
      getPluginLifecycleHooks().registerHooks("cmd", { onCommand: other })
      getPluginLifecycleHooks().registerHooks("cmd-plugin", { onCommand })

      await manager.enablePlugin("cmd-plugin")
      expect(mockMeasurePlugin).toHaveBeenCalledWith(
        "plugin:activate:cmd-plugin",
        expect.any(Number),
        expect.any(Number)
      )
      const registration = mockRegisterSlashCommand.mock.calls
        .map(([def]) => def)
        .find((def) => def.id === "cmd-plugin.cmd-plugin.run")
      expect(registration).toBeDefined()

      const controller = new AbortController()
      const reportProgress = jest.fn()
      const result = await registration!.handler("deep  dive\nsecond line", {
        sessionId: "s-1",
        characterId: "c-1",
        signal: controller.signal,
        reportProgress,
      })
      expect(other).not.toHaveBeenCalled()
      const command = store.registerPluginCommand.mock.calls[0][1]
      await command.execute()
      expect(other).not.toHaveBeenCalled()
      expect(
        mockMeasurePlugin.mock.calls.filter(([name]) => name === "plugin:first-command:cmd-plugin")
      ).toHaveLength(1)
      expect(onCommand).toHaveBeenCalledWith("cmd-plugin.run", ["deep", "dive", "second", "line"], {
        // The body as typed survives for commands whose argument is text.
        rawArgs: "deep  dive\nsecond line",
        sessionId: "s-1",
        characterId: "c-1",
        signal: controller.signal,
        reportProgress,
      })
      expect(result).toEqual({
        message: "## Findings\n\n1. [source](https://x)",
        payload: { citations: 1 },
      })

      let commandProof: unknown
      ;(onCommand as jest.Mock).mockImplementation(
        (_command: string, _args: string[], invocation: object) => {
          commandProof = hostCommandExecution(invocation)
          return { handled: true, message: "bound", payload: { citations: 1 } }
        }
      )
      const boundContext = { sessionId: "plugin-field-is-not-proof" }
      await withHostCommandExecution(
        boundContext,
        { executionRunId: "bound-command-attempt" },
        async () => registration!.handler("", boundContext)
      )
      expect(commandProof).toEqual({
        executionRunId: "bound-command-attempt",
        sessionId: undefined,
      })
    })

    it("keeps the generic acknowledgement for a legacy boolean handler", async () => {
      const store = {
        plugins: { "cmd-plugin": createCommandPlugin("loaded") } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
        registerPluginCommand: jest.fn(),
        updateLastUsedAt: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("cmd-plugin", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)
      getPluginLifecycleHooks().registerHooks("cmd-plugin", { onCommand: () => true })

      await manager.enablePlugin("cmd-plugin")
      const registration = mockRegisterSlashCommand.mock.calls
        .map(([def]) => def)
        .find((def) => def.id === "cmd-plugin.cmd-plugin.run")
      await expect(registration!.handler("", undefined)).resolves.toEqual({
        message: "Command handled by plugin: /cmd-plugin.run",
      })
    })

    it("should unregister slash commands when plugin is disabled", async () => {
      const store = {
        plugins: {
          "cmd-plugin": {
            ...createCommandPlugin("enabled"),
            commands: [
              {
                id: "cmd-plugin.cmd-plugin.run",
                name: "Run Command",
                execute: jest.fn(),
              },
            ],
          },
        } as Record<string, Plugin>,
        disablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "disabled" }
        }),
        unregisterPluginCommand: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(
        manager as unknown as {
          registeredSlashCommandsByPlugin: Map<string, string[]>
        }
      ).registeredSlashCommandsByPlugin.set("cmd-plugin", ["cmd-plugin.run"])

      await manager.disablePlugin("cmd-plugin")

      expect(store.disablePlugin).toHaveBeenCalledWith("cmd-plugin", { viaManager: false })
      expect(mockUnregisterSlashCommand).toHaveBeenCalledWith("cmd-plugin.run")
    })

    it("should skip conflicting slash alias while registering non-conflicting aliases", async () => {
      const store = {
        plugins: {
          "cmd-plugin": createCommandPlugin("loaded"),
        } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          const plugin = store.plugins[pluginId]
          store.plugins[pluginId] = { ...plugin, status: "enabled" }
        }),
        registerPluginCommand: jest.fn(),
      }

      mockGetState.mockReturnValue(store)
      // Each alias is registered under `${id}#alias:${alias}` — return an
      // existing entry for the `cmd-alias` namespaced id so the manager
      // skips that alias but still registers the others.
      mockGetSlashCommand.mockImplementation((id: string) =>
        id === "cmd-plugin.cmd-plugin.run#alias:cmd-alias"
          ? ({
              id,
              name: "existing",
              source: "plugin",
              handler: async () => ({}),
            } as never)
          : undefined
      )

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("cmd-plugin", {})
      ;(
        manager as unknown as { loader: { isLoaded: (pluginId: string) => boolean } }
      ).loader.isLoaded = jest.fn(() => true)

      await manager.enablePlugin("cmd-plugin")

      // Canonical + non-conflicting alias should register.
      expect(mockRegisterSlashCommand).toHaveBeenCalledWith(
        expect.objectContaining({ id: "cmd-plugin.cmd-plugin.run" })
      )
      expect(mockRegisterSlashCommand).toHaveBeenCalledWith(
        expect.objectContaining({ id: "cmd-plugin.cmd-plugin.run#alias:cmd-run" })
      )
      // The conflicting alias must NOT have been registered.
      const conflictRegistered = mockRegisterSlashCommand.mock.calls.some(
        (call) =>
          (call[0] as { id?: string } | undefined)?.id ===
          "cmd-plugin.cmd-plugin.run#alias:cmd-alias"
      )
      expect(conflictRegistered).toBe(false)
    })
  })

  describe("module-bridge capability wiring", () => {
    it("does not project a module bridge tool rejected by the shared registry", async () => {
      const plugin = createWallpaperPlugin("loaded")
      plugin.manifest.capabilities = ["ai-provider"]
      plugin.manifest.wallpapers = undefined
      plugin.manifest.themePacks = undefined
      plugin.manifest.aiProviders = [
        {
          id: "provider",
          label: "Provider",
          kind: "llm",
          entry: "factory.js",
          export: "createProvider",
        },
      ]
      const store = {
        plugins: { "mb-plugin": plugin },
        enablePlugin: jest.fn(),
        registerPluginTool: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("mb-plugin", {
        permissions: { hasPermission: () => true },
      })
      ;(manager as unknown as { loader: { isLoaded: () => boolean } }).loader.isLoaded = () => true
      const tool = {
        name: "shared_tool",
        pluginId: "incumbent",
        definition: { name: "shared_tool", description: "Shared", parametersSchema: {} },
        execute: jest.fn(),
      }
      manager.getRegistry().registerTool("incumbent", tool)
      const register = jest
        .spyOn(MODULE_BRIDGE_CAPABILITIES["ai-provider"], "register")
        .mockImplementation(async (ctx) => {
          ctx.registerAgentTool({ ...tool, pluginId: "mb-plugin" })
        })
      try {
        await manager.enablePlugin("mb-plugin")
        expect(store.registerPluginTool).not.toHaveBeenCalled()
        expect(manager.getRegistry().getTool("shared_tool")).toBe(tool)
      } finally {
        register.mockRestore()
      }
    })
    const createWallpaperPlugin = (status: Plugin["status"] = "loaded"): Plugin => ({
      manifest: {
        ...createManifest("mb-plugin"),
        capabilities: ["wallpapers", "theme-pack"],
        wallpapers: [
          {
            id: "aurora",
            name: "Aurora",
            source: { kind: "gradient", css: "linear-gradient(#0ff,#f0f)" },
          },
        ],
        themePacks: [{ id: "pack1", name: "Pack One", applies: {} }],
      },
      status,
      source: "local",
      path: "/plugins/mb-plugin",
      config: {},
    })

    afterEach(() => {
      __resetPluginWallpapersForTesting()
      __resetThemePackRegistryForTesting()
    })

    function schedulingFixture(runtimeServices = false, owner?: PluginManager) {
      const plugin: Plugin = {
        ...createWallpaperPlugin(),
        manifest: {
          ...createManifest("mb-plugin"),
          capabilities: ["scheduler"],
          scheduledTasks: [
            {
              name: "Heartbeat",
              handler: "beat",
              trigger: { type: "interval", seconds: 86400 },
              defaultEnabled: false,
            },
          ],
        },
      }
      const store = {
        plugins: { "mb-plugin": plugin },
        loadPlugin: jest.fn(async () => {
          plugin.status = "loaded"
        }),
        enablePlugin: jest.fn(async () => {
          plugin.status = "enabled"
        }),
        disablePlugin: jest.fn(async () => {
          plugin.status = "disabled"
        }),
        setPluginError: jest.fn(),
        setPluginStatus: jest.fn((_id: string, status: Plugin["status"]) => {
          plugin.status = status
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager =
        owner ??
        new PluginManager({
          pluginDirectory: "/plugins",
          lifecycleFeatures: { runtimeServices },
        })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("mb-plugin", {})
      ;(manager as unknown as { loader: { isLoaded: () => boolean } }).loader.isLoaded = () => true
      return { manager, plugin, store }
    }

    function allowSchedulerPluginReload(manager: PluginManager, plugin: Plugin) {
      const loader = (manager as unknown as { loader: { load: jest.Mock } }).loader
      loader.load = jest.fn(async () => ({ manifest: plugin.manifest, activate: jest.fn() }))
      ;(readPolicy as jest.Mock).mockReturnValue({
        ...DEFAULT_POLICY,
        trustedFrontendPlugins: [plugin.manifest.id],
      })
    }

    it.each([
      ["reload", undefined],
      ["suspend", undefined],
      ["disable", undefined],
      ["suspend", "disable"],
      ["suspend", "uninstall"],
      ["unload", "disable"],
      ["unload", "uninstall"],
    ] as const)(
      "keeps saved contributions through %s and retires them on explicit %s",
      async (reason, terminal) => {
        const { manager, plugin, store } = schedulingFixture()
        const id = plugin.manifest.id
        const { getTemplateRuntime } = await import("@/lib/templates/runtime")
        const { releasePluginRuntimeWork } = await import("@/lib/plugin/lifecycle/runtime-state")
        Object.assign(store, {
          unloadPlugin: jest.fn(async () => {
            plugin.status = "installed"
          }),
          uninstallPlugin: jest.fn(),
        })
        const characters =
          jest.requireActual<typeof import("@/lib/db/characters")>("@/lib/db/characters")
        const { getDb } = await import("@/lib/db/schema")
        const { recordPluginSkillUsage, getPluginSkillUsage, deletePluginSkillUsageByPlugin } =
          await import("@/lib/db/plugin-skill-usage")
        plugin.manifest.skills = [
          {
            id: "manual-review",
            name: "Review",
            description: "Review a change",
            source: { kind: "inline", markdown: "# Review" },
          },
        ]
        delete plugin.manifest.scheduledTasks
        plugin.manifest.capabilities = []
        const character = await characters.createCharacter({
          name: "Independent reviewer",
          systemPrompt: "Review changes",
          pluginSkillIds: ["manual-review", "second-skill"],
        })
        const save = jest.mocked((await import("@/lib/db/characters")).updateCharacter)
        save.mockImplementation(characters.updateCharacter)
        const tombstone = jest.spyOn(getTemplateRuntime().service, "tombstoneCatalogSource")
        try {
          await recordPluginSkillUsage(
            ["manual-review"],
            new Map([["manual-review", plugin.manifest.id]])
          )
          await manager.enablePlugin(plugin.manifest.id)
          if (reason === "suspend") await manager.suspendPlugin(id)
          else if (reason === "unload") await manager.unloadPlugin(id, { temporary: true })
          else await manager.disablePlugin(id, reason, { temporary: reason === "reload" })
          if (reason !== "disable") {
            expect((await characters.resolveCharacterById(character.id))?.pluginSkillIds).toEqual([
              "manual-review",
              "second-skill",
            ])
            expect(await getPluginSkillUsage("manual-review")).toMatchObject({ usageCount: 1 })
            expect(tombstone).not.toHaveBeenCalled()
          }
          if (terminal === "disable") await manager.disablePlugin(id)
          if (terminal === "uninstall") await manager.uninstallPlugin(id)
          if (reason === "disable" || terminal) {
            expect((await characters.resolveCharacterById(character.id))?.pluginSkillIds).toEqual([
              "second-skill",
            ])
            expect(await getPluginSkillUsage("manual-review")).toBeUndefined()
            expect(tombstone).toHaveBeenCalledWith(`plugin:${id}`)
          }
        } finally {
          tombstone.mockRestore()
          releasePluginRuntimeWork(id)
          save.mockReset()
          await getDb().characters.delete(character.id)
          await deletePluginSkillUsageByPlugin(plugin.manifest.id)
        }
      }
    )

    it.each(["reject", "enable", "resume", "reload", "update"] as const)(
      "attaches only eligible skills after activation commits (%s)",
      async (action) => {
        const { manager, plugin, store } = schedulingFixture()
        const id = plugin.manifest.id
        allowSchedulerPluginReload(manager, plugin)
        const characters =
          jest.requireActual<typeof import("@/lib/db/characters")>("@/lib/db/characters")
        const { getDb } = await import("@/lib/db/schema")
        const { releasePluginRuntimeWork } = await import("@/lib/plugin/lifecycle/runtime-state")
        const { resolveCharacterById, updateCharacter } = await import("@/lib/db/characters")
        const character = await characters.createCharacter({
          name: "Opted in reviewer",
          systemPrompt: "Review changes",
          pluginSkillIds: ["independent"],
        })
        const skill = {
          id: "review",
          name: "Review",
          description: "Review a change",
          source: { kind: "inline" as const, markdown: "# Review" },
          attachToCharacterIds: [character.id],
        }
        plugin.manifest.skills = [
          skill,
          { ...skill, id: "explicit", invocationPolicy: "explicit" },
          { ...skill, id: "global", scope: "global" },
          { ...skill, id: "team", scope: "team" },
        ]
        if (action === "resume" || action === "reload") plugin.manifest.skills = [skill]
        delete plugin.manifest.scheduledTasks
        plugin.manifest.capabilities = []
        jest.mocked(resolveCharacterById).mockImplementation(characters.resolveCharacterById)
        jest.mocked(updateCharacter).mockImplementation(characters.updateCharacter)
        const hook = jest.spyOn(getPluginLifecycleHooks(), "dispatchOnEnable")
        const selected = async () =>
          (await characters.resolveCharacterById(character.id))?.pluginSkillIds
        try {
          if (action === "reject") {
            hook.mockRejectedValueOnce(new Error("enable hook rejected"))
            await expect(manager.enablePlugin(id)).rejects.toThrow("enable hook rejected")
            expect(await selected()).toEqual(["independent"])
            return
          }
          await manager.enablePlugin(id)
          expect(await selected()).toEqual(["independent", "review"])
          if (action === "enable") return
          await characters.updateCharacter(character.id, { pluginSkillIds: ["independent"] })
          if (action === "resume") {
            await manager.suspendPlugin(id)
            await manager.resumePlugin(id)
          } else if (action === "update") {
            const { quiesceRuntime, restoreRuntimeState } =
              await import("@/lib/plugin/lifecycle/runtime-state")
            Object.assign(store, {
              unloadPlugin: async () => {
                plugin.status = "installed"
              },
            })
            await quiesceRuntime(manager, id, "enabled", "transactional-update")
            plugin.manifest = {
              ...plugin.manifest,
              version: "2.0.0",
              skills: [skill, { ...skill, id: "explicit" }, { ...skill, id: "new" }],
            }
            await restoreRuntimeState(manager, id, "enabled", "transactional-update")
            expect(await selected()).toEqual(["independent", "explicit", "new"])
            return
          } else {
            await manager.disablePlugin(id, "reload", { temporary: true })
            await manager.enablePlugin(id)
          }
          expect(plugin.status).toBe("enabled")
          expect(await selected()).toEqual(["independent"])
        } finally {
          hook.mockRestore()
          if (plugin.status === "enabled") await manager.disablePlugin(id)
          releasePluginRuntimeWork(id)
          jest.mocked(resolveCharacterById).mockReset()
          jest.mocked(updateCharacter).mockReset()
          await getDb().characters.delete(character.id)
        }
      }
    )

    it.each(["reload", "replacement", "service", "scheduler restart"] as const)(
      "keeps the durable schedule across %s quiescence",
      async (operation) => {
        const { manager, plugin, store } = schedulingFixture()
        Object.assign(store, {
          unloadPlugin: jest.fn(async () => {
            plugin.status = "installed"
          }),
        })
        const { quiesceRuntime } = await import("@/lib/plugin/lifecycle/runtime-state")
        const { getTaskScheduler, stopTaskScheduler } =
          await import("@/lib/scheduler/task-scheduler")
        const { scheduledTaskRegistrationId } =
          await import("@/lib/plugin/scheduler/scheduled-task-registry")
        const { cancelIntegrationActionJobsByPlugin } = jest.requireMock("@/lib/db/integrations")
        const scheduler = getTaskScheduler()
        const id = plugin.manifest.id
        try {
          await scheduler.initialize()
          await manager.enablePlugin(id)
          const [task] = await scheduler.getAllTasks("plugin")
          await scheduler.resumeTask(task.id)
          const before = await scheduler.getTask(task.id)
          expect(before?.status).toBe("active")
          jest.mocked(cancelIntegrationActionJobsByPlugin).mockClear()
          if (operation === "reload") {
            const enable = jest.spyOn(manager, "enablePlugin").mockResolvedValueOnce(undefined)
            await manager.reloadPlugin(id)
            expect(enable).toHaveBeenCalledWith(id, "hot-reload")
          } else if (operation === "service") {
            await (
              manager as unknown as { parkServiceConsumer(id: string): Promise<void> }
            ).parkServiceConsumer(id)
          } else {
            await quiesceRuntime(manager, id, "enabled", "test-swap")
          }
          expect(scheduledTaskRegistrationId(id)).toBeUndefined()
          expect(await scheduler.getTask(task.id)).toEqual(before)
          expect(cancelIntegrationActionJobsByPlugin).not.toHaveBeenCalled()
          expect(manager.hasActiveActivationLease(id)).toBe(false)
          if (operation === "scheduler restart") {
            stopTaskScheduler()
            await getTaskScheduler().initialize()
            expect(getTaskScheduler()).not.toBe(scheduler)
          }
          const clock = getTaskScheduler() as unknown as {
            lifecycleVersion: number
            handleTaskDue(id: string, slot: number, version: number): Promise<void>
          }
          await clock.handleTaskDue(task.id, before!.nextRunAt!.getTime(), clock.lifecycleVersion)
          expect(await getTaskScheduler().getTask(task.id)).toEqual(before)
        } finally {
          const { releasePluginRuntimeWork } = await import("@/lib/plugin/lifecycle/runtime-state")
          releasePluginRuntimeWork(id)
          for (const task of await getTaskScheduler().getAllTasks("plugin")) {
            if (task.createdBy?.kind === "plugin" && task.createdBy.pluginId === id)
              await getTaskScheduler().deleteTask(task.id)
          }
          stopTaskScheduler()
        }
      }
    )

    it.each([
      ["disable", "installed"],
      ["disable", "loaded"],
      ["disable", "error"],
      ["disable", "disabled"],
      ["uninstall", "installed"],
      ["uninstall", "suspended"],
    ] as const)("retires schedules on explicit %s of a %s plugin", async (action, status) => {
      const { manager, plugin, store } = schedulingFixture()
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const { cancelIntegrationActionJobsByPlugin } = jest.requireMock("@/lib/db/integrations")
      const scheduler = getTaskScheduler()
      const id = plugin.manifest.id
      const uninstallPlugin = jest.fn()
      Object.assign(store, {
        unloadPlugin: jest.fn(async () => {
          plugin.status = "installed"
        }),
        uninstallPlugin,
      })
      try {
        await manager.enablePlugin(id)
        const [task] = await scheduler.getAllTasks("plugin")
        await scheduler.resumeTask(task.id)
        if (status === "suspended") {
          await manager.suspendPlugin(id)
        } else if (status === "disabled" || status === "error") {
          await manager.disablePlugin(id, "package", { temporary: true })
          if (status === "error") {
            await store.loadPlugin()
            const hook = jest
              .spyOn(getPluginLifecycleHooks(), "dispatchOnEnable")
              .mockRejectedValueOnce(new Error("rejected package"))
            try {
              await expect(manager.enablePlugin(id)).rejects.toThrow("rejected package")
            } finally {
              hook.mockRestore()
            }
          }
        } else {
          await manager.unloadPlugin(id, { temporary: true })
          if (status === "loaded") await store.loadPlugin()
        }
        const { isPluginRuntimeDetached } = await import("@/lib/plugin/lifecycle/runtime-state")
        expect(isPluginRuntimeDetached(id)).toBe(true)
        expect(plugin.status).toBe(status)
        expect(await scheduler.getTask(task.id)).not.toBeNull()
        jest.mocked(cancelIntegrationActionJobsByPlugin).mockClear()
        if (action === "uninstall") {
          await manager.uninstallPlugin(id)
          expect(uninstallPlugin).toHaveBeenCalled()
        } else {
          await manager.disablePlugin(id)
          expect(cancelIntegrationActionJobsByPlugin).toHaveBeenCalledWith(id)
        }
        expect(isPluginRuntimeDetached(id)).toBe(false)
        expect(await scheduler.getTask(task.id)).toBeNull()
      } finally {
        for (const task of await scheduler.getAllTasks("plugin")) {
          if (task.createdBy?.kind === "plugin" && task.createdBy.pluginId === id)
            await scheduler.deleteTask(task.id)
        }
        stopTaskScheduler()
      }
    })

    it("restores the original schedule after overlapping marketplace reviews", async () => {
      const { manager, plugin } = schedulingFixture()
      allowSchedulerPluginReload(manager, plugin)
      const id = plugin.manifest.id
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
      const { isPluginRuntimeDetached, releasePluginRuntimeWork } =
        await import("@/lib/plugin/lifecycle/runtime-state")
      const scheduler = getTaskScheduler()
      try {
        await manager.setPluginIntent(id, "enabled")
        const [beat] = await scheduler.getAllTasks("plugin")
        await scheduler.resumeTask(beat.id)
        const before = await scheduler.getTask(beat.id)
        const runId = `review-${beat.id}`
        await schedulerDb.createExecution({
          id: runId,
          taskId: beat.id,
          taskName: beat.name,
          taskType: "plugin",
          status: "completed",
          retryAttempt: 0,
          startedAt: new Date(),
          completedAt: new Date(),
          logs: [],
        })
        const first = await manager.acquirePluginInstallPause(id)
        const last = await manager.acquirePluginInstallPause(id)
        await first.restore()
        expect(isPluginRuntimeDetached(id)).toBe(true)
        expect(await scheduler.getTask(beat.id)).toEqual(before)
        await last.restore()
        expect(plugin.status).toBe("enabled")
        expect(isPluginRuntimeDetached(id)).toBe(false)
        expect(await scheduler.getTask(beat.id)).toEqual(before)
        expect(await schedulerDb.getExecution(runId)).toMatchObject({ taskId: beat.id })
      } finally {
        await manager.disablePlugin(id)
        releasePluginRuntimeWork(id)
        stopTaskScheduler()
      }
    })

    it.each(["restore", "commit"] as const)(
      "preserves a waiting plugin's schedule during marketplace review (%s)",
      async (decision) => {
        const id = "mb-plugin"
        const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
        await lifecycleStateAdapter.write(id, 0, { intent: "enabled", actual: "waiting" })
        const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
        const { plugin } = schedulingFixture(false, manager)
        plugin.status = "installed"
        const { getTaskScheduler, stopTaskScheduler } =
          await import("@/lib/scheduler/task-scheduler")
        const scheduler = getTaskScheduler()
        const task = await scheduler.createTask({
          name: "Heartbeat",
          type: "plugin",
          trigger: { type: "interval", intervalMs: 60000 },
          payload: { pluginId: id, handler: "beat", manifestTaskId: "heartbeat" },
          createdBy: { kind: "plugin", pluginId: id },
        })
        const lease = await manager.acquirePluginInstallPause(id, { deferred: true })
        try {
          await lease.pause()
          expect(await scheduler.getTask(task.id)).toEqual(task)
          await lease[decision]()
          expect(await scheduler.getTask(task.id)).toEqual(decision === "restore" ? task : null)
          expect(await lifecycleStateAdapter.read(id)).toMatchObject(
            decision === "restore"
              ? { intent: "enabled", actual: "waiting" }
              : { intent: "disabled", actual: "inactive" }
          )
        } finally {
          await lease.restore()
          await scheduler.deleteTask(task.id)
          stopTaskScheduler()
        }
      }
    )

    it.each(["commit", "rollback", "withdraw", "withdraw before commit"] as const)(
      "keeps pending schedule writes inside the account flush through %s",
      async (finish) => {
        const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
        const { getTaskScheduler, stopTaskScheduler } =
          await import("@/lib/scheduler/task-scheduler")
        const { manager, plugin } = schedulingFixture()
        const id = plugin.manifest.id
        const scheduler = getTaskScheduler()
        const entered = Promise.withResolvers<void>()
        const resume = Promise.withResolvers<void>()
        const disposing = Promise.withResolvers<void>()
        const finishDisposal = Promise.withResolvers<void>()
        const readState = manager.getPluginLifecycleState.bind(manager)
        const lifecycle = jest.spyOn(manager, "getPluginLifecycleState")
        const hook = jest
          .spyOn(getPluginLifecycleHooks(), "dispatchOnEnable")
          .mockImplementationOnce(async () => {
            if (finish === "rollback") {
              manager.getPluginDisposableScope(id).track(() => {
                disposing.resolve()
                return finishDisposal.promise
              }, "slow-resource")
            }
            entered.resolve()
            await resume.promise
            if (finish === "rollback") throw new Error("cancel activation")
            if (finish === "withdraw before commit") {
              lifecycle.mockImplementationOnce(async (key) => {
                const state = await readState(key)
                manager.cancelBoot()
                return state
              })
            }
          })
        const enabling = manager.enablePlugin(id, "startup")
        const outcome =
          finish === "rollback"
            ? expect(enabling).rejects.toThrow("cancel activation")
            : expect(enabling).resolves.toBeUndefined()
        try {
          await Promise.race([entered.promise, enabling])
          const [row] = await scheduler.getAllTasks("plugin", { includePluginRegistration: true })
          expect(row).toHaveProperty("pluginRegistration.pending", [
            expect.objectContaining({ id: expect.any(String) }),
          ])
          let revoked = false
          const flush = Promise.resolve(flushPendingAccountWrites()).then(() => {
            revoked = true
          })
          await new Promise((resolve) => setImmediate(resolve))
          expect(revoked).toBe(false)
          if (finish === "withdraw") manager.cancelBoot()
          resume.resolve()
          if (finish === "rollback") {
            await Promise.race([disposing.promise, outcome])
            await new Promise((resolve) => setImmediate(resolve))
            expect(revoked).toBe(true)
          }
          await flush
          expect(revoked).toBe(true)
          const saved = await scheduler.getAllTasks("plugin", { includePluginRegistration: true })
          if (finish === "commit") {
            expect(saved.map((task) => task.id)).toEqual([row.id])
            expect(saved[0]).toHaveProperty("pluginRegistration", { id: expect.any(String) })
          } else {
            expect(saved).toEqual([])
          }
        } finally {
          resume.resolve()
          finishDisposal.resolve()
          lifecycle.mockRestore()
          hook.mockRestore()
          await outcome
          for (const task of await scheduler.getAllTasks("plugin")) {
            if (task.createdBy?.kind === "plugin" && task.createdBy.pluginId === id)
              await scheduler.deleteTask(task.id)
          }
          stopTaskScheduler()
        }
      }
    )

    it("holds a switch for a resumed schedule commit and releases it before onResume completes", async () => {
      const { flushPendingAccountWrites } = await import("@/lib/accounts/pending-write-flush")
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const { manager, plugin } = schedulingFixture()
      const id = plugin.manifest.id
      const scheduler = getTaskScheduler()
      await manager.enablePlugin(id)
      await manager.suspendPlugin(id)
      allowSchedulerPluginReload(manager, plugin)
      const reachedCommit = Promise.withResolvers<void>()
      const commit = Promise.withResolvers<void>()
      const reachedHook = Promise.withResolvers<void>()
      const finishHook = Promise.withResolvers<void>()
      const save = scheduler.setPluginScheduleRegistration.bind(scheduler)
      const registration = jest
        .spyOn(scheduler, "setPluginScheduleRegistration")
        .mockImplementation(async (key, update) => {
          if (!Array.isArray(update) && "commit" in update) {
            reachedCommit.resolve()
            await commit.promise
          }
          return save(key, update)
        })
      const hook = jest
        .spyOn(getPluginLifecycleHooks(), "dispatchOnResume")
        .mockImplementationOnce(async () => {
          reachedHook.resolve()
          await finishHook.promise
        })
      const resuming = manager.resumePlugin(id)
      try {
        await Promise.race([reachedCommit.promise, resuming])
        expect(registration).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ commit: expect.any(Array) })
        )
        let done = false
        const flush = Promise.resolve(flushPendingAccountWrites()).then(() => {
          done = true
        })
        await new Promise((resolve) => setImmediate(resolve))
        expect(done).toBe(false)
        commit.resolve()
        await Promise.race([reachedHook.promise, resuming])
        expect(hook).toHaveBeenCalled()
        await new Promise((resolve) => setImmediate(resolve))
        expect(done).toBe(true)
        await flush
        const rows = await scheduler.getAllTasks("plugin", { includePluginRegistration: true })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toHaveProperty("pluginRegistration", { id: expect.any(String) })
      } finally {
        commit.resolve()
        finishHook.resolve()
        await resuming
        hook.mockRestore()
        registration.mockRestore()
        for (const task of await scheduler.getAllTasks("plugin")) {
          if (task.createdBy?.kind === "plugin" && task.createdBy.pluginId === id)
            await scheduler.deleteTask(task.id)
        }
        stopTaskScheduler()
      }
    })

    it("does not retire a schedule when temporary unload has to retry cleanup", async () => {
      const { manager, plugin, store } = schedulingFixture()
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const id = plugin.manifest.id
      const scheduler = getTaskScheduler()
      Object.assign(store, {
        unloadPlugin: jest.fn().mockRejectedValue(new Error("store stopped")),
      })
      try {
        await manager.enablePlugin(id)
        const [task] = await scheduler.getAllTasks("plugin")
        await scheduler.resumeTask(task.id)
        await expect(manager.unloadPlugin(id, { temporary: true })).rejects.toThrow("store stopped")
        expect(await scheduler.getTask(task.id)).toMatchObject({ status: "active" })
      } finally {
        for (const task of await scheduler.getAllTasks("plugin")) {
          if (task.createdBy?.kind === "plugin" && task.createdBy.pluginId === id)
            await scheduler.deleteTask(task.id)
        }
        stopTaskScheduler()
      }
    })

    const reentryCases = [
      "resumed",
      "manual pause",
      "suspended",
      "scheduler removed",
      "scheduler removed while away",
    ] as const
    it.each(reentryCases)(
      "keeps account data through runtime teardown and re-entry (%s)",
      async (state) => {
        const { teardownPluginAccountRuntime } =
          await import("@/lib/plugin/security/account-isolation")
        const { getTaskScheduler, stopTaskScheduler } =
          await import("@/lib/scheduler/task-scheduler")
        const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
        const { scheduledTaskRegistrationId } =
          await import("@/lib/plugin/scheduler/scheduled-task-registry")
        const { getTemplateRuntime } = await import("@/lib/templates/runtime")
        const { cancelIntegrationActionJobsByPlugin } = jest.requireMock("@/lib/db/integrations")
        const { usePluginStore: runtime } = await import("@/stores/plugin-runtime/plugin-store")
        const initialize = jest
          .spyOn(PluginManager.prototype, "initialize")
          .mockResolvedValue(undefined)
        const tombstone = jest.spyOn(getTemplateRuntime().service, "tombstoneCatalogSource")
        const config = { pluginDirectory: "/plugins" }
        let scheduler = getTaskScheduler()
        const removed = state === "scheduler removed" || state === "scheduler removed while away"
        const id = "mb-plugin"
        try {
          const owner = await initializePluginManager(config)
          const { plugin } = schedulingFixture(false, owner)
          runtime.setState({ plugins: { [id]: plugin } })
          mockGetState.mockImplementation(runtime.getState)
          await owner.enablePlugin(id)
          const [beat] = await scheduler.getAllTasks("plugin")
          expect(beat.status).toBe("paused")
          await scheduler.resumeTask(beat.id)
          if (state === "manual pause") await scheduler.pauseTask(beat.id)
          if (state === "suspended") await owner.suspendPlugin(id)
          else expect(scheduledTaskRegistrationId(id)).toBeDefined()
          const prior = await scheduler.getTask(beat.id)
          const manual = await scheduler.createTask({
            name: "Manual task",
            type: "plugin",
            trigger: { type: "interval", intervalMs: 60000 },
            payload: { pluginId: id, handler: "manual" },
            createdBy: { kind: "plugin", pluginId: id },
          })
          const runId = `history-${beat.id}`
          await schedulerDb.createExecution({
            id: runId,
            taskId: beat.id,
            taskName: beat.name,
            taskType: "plugin",
            status: "completed",
            retryAttempt: 0,
            startedAt: new Date(),
            completedAt: new Date(),
            logs: [],
          })
          tombstone.mockClear()
          jest.mocked(cancelIntegrationActionJobsByPlugin).mockClear()
          await teardownPluginAccountRuntime("account-a", {
            block: jest.fn(),
            rejectPendingConsent: jest.fn(),
            clearConsent: jest.fn(),
            clearPermissionGuard: jest.fn(),
            clearAccount: jest.fn(),
          })
          expect(runtime.getState().plugins[id].status).toBe("installed")
          expect(scheduledTaskRegistrationId(id)).toBeUndefined()
          expect(await scheduler.getTask(beat.id)).toEqual(prior)
          expect(await scheduler.getTask(manual.id)).toMatchObject({ status: "active" })
          expect(await schedulerDb.getExecution(runId)).toMatchObject({ taskId: beat.id })
          expect(cancelIntegrationActionJobsByPlugin).not.toHaveBeenCalled()
          expect(tombstone).not.toHaveBeenCalled()
          if (state === "scheduler removed while away") {
            const { activateAccountDatabase, clearAccountDatabaseSelection } =
              await import("@/lib/db/schema")
            stopTaskScheduler()
            activateAccountDatabase("account-b")
            clearAccountDatabaseSelection()
            scheduler = getTaskScheduler()
            await scheduler.initialize()
          }
          const next = await initializePluginManager(config)
          expect(next).not.toBe(owner)
          const fresh = schedulingFixture(false, next)
          if (removed) {
            fresh.plugin.manifest.capabilities = []
            delete fresh.plugin.manifest.scheduledTasks
          }
          runtime.setState({ plugins: { [id]: fresh.plugin } })
          mockGetState.mockImplementation(runtime.getState)
          await next.enablePlugin(id)
          expect(await scheduler.getTask(beat.id)).toMatchObject({
            status: state === "manual pause" || removed ? "paused" : "active",
          })
          expect(await scheduler.getAllTasks("plugin")).toHaveLength(2)
          expect(await scheduler.getTask(manual.id)).toMatchObject({
            status: removed ? "paused" : "active",
          })
          expect(await schedulerDb.getExecution(runId)).toMatchObject({ taskId: beat.id })
          await next.disablePlugin(id)
          expect(await scheduler.getAllTasks("plugin")).toHaveLength(0)
          expect(await schedulerDb.getExecution(runId)).toBeNull()
          expect(cancelIntegrationActionJobsByPlugin).toHaveBeenCalledWith(id)
          expect(tombstone).toHaveBeenCalledWith(`plugin:${id}`)
        } finally {
          initialize.mockRestore()
          tombstone.mockRestore()
          __resetPluginManagerForTesting()
          for (const task of await scheduler.getAllTasks("plugin")) {
            if (task.createdBy?.kind === "plugin" && task.createdBy.pluginId === id)
              await scheduler.deleteTask(task.id)
          }
          stopTaskScheduler()
          runtime.getState().reset()
          mockGetState.mockReset()
        }
      }
    )

    it("T120 commits manifest ownership after activation succeeds", async () => {
      const { manager, plugin } = schedulingFixture()
      const { getDb } = await import("@/lib/db/schema")
      const { stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      try {
        await manager.enablePlugin(plugin.manifest.id)
        const row = (await getDb().scheduledTasks.toArray()).find(
          (task) => task.name === "Heartbeat"
        )
        expect(row?.pluginRegistration).toStrictEqual({ id: expect.any(String) })
      } finally {
        await manager.disablePlugin(plugin.manifest.id)
        stopTaskScheduler()
      }
    })

    it.each(["immediate", "restart", "stats", "rename"])(
      "reverts the resumed definition after a failed enable hook (%s)",
      async (mode) => {
        const { manager, plugin } = schedulingFixture()
        const { getTaskScheduler, stopTaskScheduler } =
          await import("@/lib/scheduler/task-scheduler")
        const { taskPrecondition } = await import("@/lib/scheduler/lifecycle-plan")
        const scheduler = getTaskScheduler()
        const id = plugin.manifest.id
        const task = await scheduler.createTask({
          name: "Prior heartbeat",
          type: "plugin",
          trigger: { type: "interval", intervalMs: 60000 },
          payload: {
            pluginId: id,
            handler: "previous",
            manifestTaskId: "Heartbeat",
            args: { instructions: "retained only in scheduler" },
          },
          createdBy: { kind: "plugin", pluginId: id },
        })
        const update = jest.spyOn(scheduler, "updateTask")
        const hook = jest
          .spyOn(getPluginLifecycleHooks(), "dispatchOnEnable")
          .mockImplementation(async () => {
            expect(await scheduler.getTask(task.id)).toMatchObject({
              status: "active",
              trigger: { intervalMs: 86400000 },
              payload: { handler: "beat" },
            })
            if (mode === "restart") update.mockRejectedValue(new Error("storage interrupted"))
            if (mode === "stats") {
              const { schedulerDb } = await import("@/lib/scheduler/scheduler-db")
              await schedulerDb.mutateTask(task.id, () => ({ runCount: 1, lastRunAt: new Date() }))
            }
            if (mode === "rename") {
              await scheduler.updateTask(task.id, { name: "Manual name" }, { source: "user" })
            }
            throw new Error("late activation failure")
          })
        try {
          expect(
            await scheduler.pauseTask(task.id, {
              ...taskPrecondition(task),
              suspendForPlugin: true,
            })
          ).toBe(true)
          await expect(manager.enablePlugin(id)).rejects.toThrow("late activation failure")
          let owner = manager
          if (mode === "restart") {
            const state = await manager.getPluginLifecycleState(id)
            expect(state).toMatchObject({
              actual: "dirty",
              dirty: { scheduleCleanup: { undo: [{ kind: "edit", id: task.id }] } },
            })
            expect(JSON.stringify(state.dirty)).not.toContain("retained only in scheduler")
            const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
            await lifecycleStateAdapter.write(id, 0, {
              actual: "dirty",
              dirty: { ...structuredClone(state.dirty!), hostEpoch: "previous-host" },
            })
            update.mockRestore()
            owner = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
            await expect(owner.recoverPluginRuntime(id)).resolves.toBe(true)
            expect((await owner.getPluginLifecycleState(id)).dirty).toBeUndefined()
          }
          const [restored] = await scheduler.getAllTasks("plugin", {
            includePluginSuspension: true,
          })
          expect(restored).toMatchObject({
            id: task.id,
            name: mode === "rename" ? "Manual name" : "Prior heartbeat",
            runCount: mode === "stats" ? 1 : 0,
            status: "paused",
            trigger: { intervalMs: 60000 },
            payload: { handler: "previous", args: { instructions: "retained only in scheduler" } },
            pluginSuspension: restored.definitionRevision,
          })
          expect((await owner.getPluginLifecycleState(id)).suspendedSchedules).toEqual([
            [task.id, restored.definitionRevision],
          ])
        } finally {
          update.mockRestore()
          hook.mockRestore()
          await scheduler.deleteTask(task.id)
          stopTaskScheduler()
        }
      }
    )

    it.each(["plugin:enabled", "*", "state"])(
      "keeps the committed schedule when a %s observer throws",
      async (channel) => {
        const { manager, plugin } = schedulingFixture()
        const { getTaskScheduler, stopTaskScheduler } =
          await import("@/lib/scheduler/task-scheduler")
        const { usePluginStore: runtime } = await import("@/stores/plugin-runtime/plugin-store")
        const id = plugin.manifest.id
        runtime.setState({ plugins: { [id]: plugin } })
        mockGetState.mockImplementation(runtime.getState)
        const fail = jest.fn(() => {
          throw new Error("notification failed")
        })
        const remove =
          channel === "state"
            ? runtime.subscribe((state, previous) => {
                if (
                  state.plugins[id]?.status === "enabled" &&
                  previous.plugins[id]?.status !== "enabled"
                )
                  fail()
              })
            : runtime.getState().addEventListener(channel, (event) => {
                if (event.type === "plugin:enabled") fail()
              })
        const published = jest.fn()
        const removeLater = runtime.getState().addEventListener("*", (event) => {
          if (event.type === "plugin:enabled") published()
        })
        try {
          await expect(manager.enablePlugin(id)).resolves.toBeUndefined()
          expect(fail).toHaveBeenCalledTimes(1)
          expect(published).toHaveBeenCalledTimes(1)
          expect(runtime.getState().plugins[id]).toMatchObject({
            status: "enabled",
            lastKnownGoodVerification: { lastVerifiedAction: "enable" },
          })
          const rows = await getTaskScheduler().getAllTasks("plugin", {
            includePluginRegistration: true,
          })
          expect(rows).toHaveLength(1)
          expect(rows[0]).toHaveProperty("pluginRegistration", { id: expect.any(String) })
        } finally {
          remove()
          removeLater()
          for (const row of await getTaskScheduler().getAllTasks("plugin")) {
            if (row.createdBy?.kind === "plugin" && row.createdBy.pluginId === id)
              await getTaskScheduler().deleteTask(row.id)
          }
          stopTaskScheduler()
          runtime.getState().reset()
          mockGetState.mockReset()
        }
      }
    )

    it.each(["enable", "resume"] as const)(
      "does not publish a successful %s when the scheduler cannot commit",
      async (action) => {
        const { manager, plugin } = schedulingFixture(true)
        const { getTaskScheduler, stopTaskScheduler } =
          await import("@/lib/scheduler/task-scheduler")
        const { usePluginStore: runtime } = await import("@/stores/plugin-runtime/plugin-store")
        const id = plugin.manifest.id
        plugin.manifest.scheduledTasks![0].defaultEnabled = true
        const loader = (manager as unknown as { loader: { load: jest.Mock } }).loader
        loader.load = jest.fn(async () => ({ manifest: plugin.manifest, activate: jest.fn() }))
        ;(readPolicy as jest.Mock).mockReturnValue({
          ...DEFAULT_POLICY,
          trustedFrontendPlugins: [id],
        })
        runtime.setState({ plugins: { [id]: plugin } })
        mockGetState.mockImplementation(runtime.getState)
        const scheduler = getTaskScheduler()
        const commit = jest.spyOn(MODULE_BRIDGE_CAPABILITIES.scheduler, "commit")
        const emit = jest.spyOn(getMessageBus(), "emitFromSystem")
        const published = jest.fn()
        const remove = runtime.getState().addEventListener("plugin:enabled", published)
        const statuses: Plugin["status"][] = []
        const unsubscribe = runtime.subscribe((state, prior) => {
          const status = state.plugins[id]?.status
          if (status && status !== prior.plugins[id]?.status) statuses.push(status)
        })
        try {
          if (action === "resume") {
            await manager.enablePlugin(id)
            expect(published).toHaveBeenCalledTimes(1)
            await manager.suspendPlugin(id)
          }
          statuses.length = 0
          published.mockClear()
          emit.mockClear()
          mockInvoke.mockClear()
          commit.mockRejectedValueOnce(new Error("schedule commit rejected"))
          const activate = action === "enable" ? manager.enablePlugin(id) : manager.resumePlugin(id)
          await expect(activate).rejects.toThrow("schedule commit rejected")
          const current = runtime.getState().plugins[id]
          expect(statuses).not.toContain("enabled")
          expect(published).not.toHaveBeenCalled()
          expect(emit).not.toHaveBeenCalledWith(SystemEvents.PLUGIN_ENABLED, { pluginId: id })
          expect(mockInvoke).not.toHaveBeenCalledWith("plugin_set_status", {
            pluginId: id,
            status: "enabled",
          })
          expect(current.lastKnownGoodVerification?.lastVerifiedAction).not.toBe(action)
          expect(current.verificationSnapshot).toMatchObject({
            status: "error",
            lastVerifiedAction: action,
            verificationStage: "activation",
            lastFailureAt: expect.any(String),
          })
          const rows = await scheduler.getAllTasks("plugin", { includePluginSuspension: true })
          if (action === "enable") expect(rows).toHaveLength(0)
          else {
            expect(rows).toHaveLength(1)
            expect(rows[0]).toMatchObject({
              status: "paused",
              pluginSuspension: rows[0].definitionRevision,
            })
          }
        } finally {
          commit.mockRestore()
          emit.mockRestore()
          remove()
          unsubscribe()
          for (const row of await scheduler.getAllTasks("plugin")) {
            if (row.createdBy?.kind === "plugin" && row.createdBy.pluginId === id)
              await scheduler.deleteTask(row.id)
          }
          stopTaskScheduler()
          runtime.getState().reset()
          mockGetState.mockReset()
        }
      }
    )

    it("restores suspension and records a failed cleanup when resume cannot publish services", async () => {
      const { manager, plugin } = schedulingFixture(true)
      const { getTaskScheduler, stopTaskScheduler } = await import("@/lib/scheduler/task-scheduler")
      const scheduler = getTaskScheduler()
      const id = plugin.manifest.id
      plugin.manifest.scheduledTasks![0].defaultEnabled = true
      const runtime = manager as unknown as {
        loader: { load: jest.Mock }
        publishPluginServices: (plugin: Plugin) => Promise<void>
      }
      runtime.loader.load = jest.fn(async () => ({
        manifest: plugin.manifest,
        activate: jest.fn(),
      }))
      ;(readPolicy as jest.Mock).mockReturnValue({
        ...DEFAULT_POLICY,
        trustedFrontendPlugins: [id],
      })
      const publish = jest.spyOn(runtime, "publishPluginServices")
      const update = jest.spyOn(scheduler, "updateTask")
      try {
        await manager.enablePlugin(id)
        await manager.suspendPlugin(id)
        const [suspended] = await scheduler.getAllTasks("plugin")
        expect(suspended.status).toBe("paused")
        publish.mockImplementationOnce(async () => {
          expect((await scheduler.getTask(suspended.id))?.status).toBe("active")
          update.mockRejectedValue(new Error("rollback failed"))
          throw new Error("publication failed")
        })
        await expect(manager.resumePlugin(id)).rejects.toThrow("publication failed")
        expect(await manager.getPluginLifecycleState(id)).toMatchObject({
          actual: "dirty",
          dirty: { scheduleCleanup: { undo: [{ id: suspended.id }] } },
        })
        update.mockRestore()
        await expect(manager.recoverPluginRuntime(id)).resolves.toBe(true)
        const restored = await scheduler.getTask(suspended.id)
        expect(restored?.status).toBe("paused")
        expect((await manager.getPluginLifecycleState(id)).suspendedSchedules).toEqual([
          [suspended.id, restored?.definitionRevision],
        ])
      } finally {
        update.mockRestore()
        publish.mockRestore()
        for (const row of await scheduler.getAllTasks("plugin")) {
          if (row.createdBy?.kind === "plugin" && row.createdBy.pluginId === id) {
            await scheduler.deleteTask(row.id)
          }
        }
        stopTaskScheduler()
      }
    })

    it("carries manifest task preferences across suspend and clears them on explicit disable", async () => {
      const { manager, plugin } = schedulingFixture()
      const loader = (manager as unknown as { loader: { load: jest.Mock } }).loader
      loader.load = jest.fn(async () => ({ manifest: plugin.manifest, activate: jest.fn() }))
      ;(readPolicy as jest.Mock).mockReturnValue({
        ...DEFAULT_POLICY,
        trustedFrontendPlugins: ["mb-plugin"],
      })
      const descriptor = MODULE_BRIDGE_CAPABILITIES.scheduler
      const register = jest.spyOn(descriptor, "register").mockResolvedValue(undefined)
      const unregister = jest
        .spyOn(descriptor, "unregister")
        .mockImplementation(async (_id, _only, suspend) => {
          await suspend?.([["beat", "2026-12-27T14:00:00.000Z"]])
        })
      try {
        await manager.enablePlugin("mb-plugin")
        await manager.suspendPlugin("mb-plugin")
        expect((await manager.getPluginLifecycleState("mb-plugin")).suspendedSchedules).toEqual([
          ["beat", "2026-12-27T14:00:00.000Z"],
        ])
        await manager.resumePlugin("mb-plugin")
        expect(register).toHaveBeenLastCalledWith(
          expect.objectContaining({ suspendedSchedules: [["beat", "2026-12-27T14:00:00.000Z"]] })
        )
        await manager.suspendPlugin("mb-plugin")
        await manager.disablePlugin("mb-plugin")
        expect(unregister).toHaveBeenLastCalledWith("mb-plugin", undefined)
        expect(
          (await manager.getPluginLifecycleState("mb-plugin")).suspendedSchedules
        ).toBeUndefined()
      } finally {
        register.mockRestore()
        unregister.mockRestore()
      }
    })

    it("retains re-paused schedule revisions after a failed activation", async () => {
      const { manager } = schedulingFixture()
      const descriptor = MODULE_BRIDGE_CAPABILITIES.scheduler
      const register = jest.spyOn(descriptor, "register").mockImplementation(async (ctx) => {
        await ctx.onSchedulesSuspended?.([["beat", "after"]])
        throw new Error("schedule activation failed")
      })
      const unregister = jest.spyOn(descriptor, "unregister").mockResolvedValue(undefined)
      try {
        await expect(manager.enablePlugin("mb-plugin")).rejects.toThrow(
          /schedule activation failed/
        )
        expect((await manager.getPluginLifecycleState("mb-plugin")).suspendedSchedules).toEqual([
          ["beat", "after"],
        ])
      } finally {
        register.mockRestore()
        unregister.mockRestore()
      }
    })

    it("reports a failed schedule suspension and retains its cleanup intent", async () => {
      const { manager } = schedulingFixture()
      const descriptor = MODULE_BRIDGE_CAPABILITIES.scheduler
      const register = jest.spyOn(descriptor, "register").mockResolvedValue(undefined)
      const unregister = jest
        .spyOn(descriptor, "unregister")
        .mockRejectedValueOnce(new Error("pause failed"))
        .mockResolvedValue(undefined)
      try {
        await manager.enablePlugin("mb-plugin")
        await expect(manager.suspendPlugin("mb-plugin")).rejects.toThrow("pause failed")
        expect(await manager.getPluginLifecycleState("mb-plugin")).toMatchObject({
          actual: "dirty",
          dirty: { scheduleCleanup: "suspend" },
        })
        await expect(manager.recoverPluginRuntime("mb-plugin")).resolves.toBe(true)
        expect(unregister).toHaveBeenLastCalledWith("mb-plugin", undefined, expect.any(Function))
      } finally {
        register.mockRestore()
        unregister.mockRestore()
      }
    })

    it("rejects enable when the scheduled task could not be saved", async () => {
      const { manager, plugin } = schedulingFixture()
      const descriptor = MODULE_BRIDGE_CAPABILITIES.scheduler
      const register = jest
        .spyOn(descriptor, "register")
        .mockRejectedValue(new Error("save failed"))
      const unregister = jest.spyOn(descriptor, "unregister").mockResolvedValue(undefined)
      try {
        await expect(manager.enablePlugin("mb-plugin")).rejects.toThrow("save failed")
        expect(plugin.status).toBe("error")
        expect(await manager.getPluginLifecycleState("mb-plugin")).toMatchObject({
          actual: "error",
        })
      } finally {
        register.mockRestore()
        unregister.mockRestore()
      }
    })

    it("reports failed schedule cleanup and retries it on the next disable", async () => {
      const { manager, store } = schedulingFixture()
      const descriptor = MODULE_BRIDGE_CAPABILITIES.scheduler
      const register = jest.spyOn(descriptor, "register").mockResolvedValue(undefined)
      const unregister = jest
        .spyOn(descriptor, "unregister")
        .mockRejectedValueOnce(new Error("delete failed"))
        .mockResolvedValue(undefined)
      try {
        await manager.enablePlugin("mb-plugin")
        await expect(manager.disablePlugin("mb-plugin")).rejects.toThrow("delete failed")
        expect(store.disablePlugin).toHaveBeenCalled()
        expect(await manager.getPluginLifecycleState("mb-plugin")).toMatchObject({
          actual: "dirty",
        })
        await manager.disablePlugin("mb-plugin")
        expect(unregister).toHaveBeenCalledTimes(2)
        expect(await manager.getPluginLifecycleState("mb-plugin")).toMatchObject({
          actual: "inactive",
        })
      } finally {
        register.mockRestore()
        unregister.mockRestore()
      }
    })

    it.each(["empty", "omitted"])(
      "reconciles an %s manifest for a scheduling plugin",
      async (shape) => {
        const { manager, plugin } = schedulingFixture()
        if (shape === "empty") plugin.manifest.scheduledTasks = []
        else delete plugin.manifest.scheduledTasks
        const register = jest
          .spyOn(MODULE_BRIDGE_CAPABILITIES.scheduler, "register")
          .mockResolvedValue(undefined)
        try {
          await manager.enablePlugin("mb-plugin")
          expect(register).toHaveBeenCalledTimes(1)
        } finally {
          register.mockRestore()
        }
      }
    )

    it("does not query scheduled tasks when a plugin has no scheduling capability", async () => {
      const { manager, plugin } = schedulingFixture()
      plugin.manifest.capabilities = []
      delete plugin.manifest.scheduledTasks
      const register = jest
        .spyOn(MODULE_BRIDGE_CAPABILITIES.scheduler, "register")
        .mockResolvedValue(undefined)
      const unregister = jest
        .spyOn(MODULE_BRIDGE_CAPABILITIES.scheduler, "unregister")
        .mockResolvedValue(undefined)
      try {
        await manager.enablePlugin("mb-plugin")
        await manager.disablePlugin("mb-plugin")
        expect(register).not.toHaveBeenCalled()
        expect(unregister).not.toHaveBeenCalled()
      } finally {
        register.mockRestore()
        unregister.mockRestore()
      }
    })

    it("registers module-bridge contributions on enable", async () => {
      const store = {
        plugins: { "mb-plugin": createWallpaperPlugin("loaded") } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("mb-plugin", {})
      ;(manager as unknown as { loader: { isLoaded: (id: string) => boolean } }).loader.isLoaded =
        jest.fn(() => true)

      await manager.enablePlugin("mb-plugin")

      // Module-bridge loop wired the wallpaper contribution…
      expect(listPluginWallpapers().some((w) => w.pluginId === "mb-plugin")).toBe(true)
      // …and the bespoke theme-pack wiring registered the pack.
      expect(listThemePacks().some((p) => p.pluginId === "mb-plugin")).toBe(true)
    })

    it("leaves the parts only a screen shows unloaded on a Host without one", async () => {
      ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
      const plugin = createWallpaperPlugin("loaded")
      plugin.manifest.runtimeCompatibility = { browser: { availability: "supported" } }
      plugin.manifest.views = [
        { id: "list", containerId: "main", type: "react", entry: "ui/list.js", export: "List" },
      ] as PluginManifest["views"]
      plugin.manifest.aiProviders = [
        {
          id: "provider",
          label: "Provider",
          kind: "llm",
          entry: "providers/factory.js",
          export: "createProvider",
        },
      ]
      const store = {
        plugins: { "mb-plugin": plugin } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "", runtimeProfile: "headless" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("mb-plugin", {
        permissions: { hasPermission: () => true },
      })
      const registerProvider = jest
        .spyOn(MODULE_BRIDGE_CAPABILITIES["ai-provider"], "register")
        .mockResolvedValue(undefined)
      const registerView = jest.spyOn(MODULE_BRIDGE_CAPABILITIES.view, "register")
      ;(manager as unknown as { loader: { isLoaded: () => boolean } }).loader.isLoaded = () => true
      try {
        await manager.enablePlugin("mb-plugin")
        expect(store.plugins["mb-plugin"].status).toBe("enabled")
        expect(registerProvider).toHaveBeenCalledTimes(1)
        expect(registerView).not.toHaveBeenCalled()
        expect(listPluginWallpapers()).toEqual([])
        expect(listThemePacks()).toEqual([])
      } finally {
        registerProvider.mockRestore()
        registerView.mockRestore()
      }
    })

    it("binds lazy module imports to the plugin id and install root", async () => {
      const plugin = createWallpaperPlugin("loaded")
      plugin.manifest.capabilities = ["ai-provider"]
      plugin.manifest.wallpapers = undefined
      plugin.manifest.themePacks = undefined
      plugin.manifest.aiProviders = [
        {
          id: "provider",
          label: "Provider",
          kind: "llm",
          entry: "providers/factory.js",
          export: "createProvider",
        },
      ]
      const store = {
        plugins: { "mb-plugin": plugin } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("mb-plugin", {
        permissions: { hasPermission: jest.fn(() => true) },
      })
      const loader = (
        manager as unknown as {
          loader: {
            isLoaded: (id: string) => boolean
            importEntry: jest.Mock
            getModuleExports: (id: string) => Record<string, unknown>
          }
        }
      ).loader
      loader.isLoaded = jest.fn(() => true)
      loader.importEntry = jest.fn().mockResolvedValue({ createProvider: jest.fn() })
      loader.getModuleExports = jest.fn(() => ({}))
      const descriptor = MODULE_BRIDGE_CAPABILITIES["ai-provider"]
      const register = jest
        .spyOn(descriptor, "register")
        .mockImplementation(
          async (ctx) => void (await ctx.importer("/plugins/mb-plugin/providers/factory.js"))
        )

      await manager.enablePlugin("mb-plugin")

      expect(register).toHaveBeenCalledTimes(1)
      expect(loader.importEntry).toHaveBeenCalledWith(
        "/plugins/mb-plugin/providers/factory.js",
        "mb-plugin",
        "/plugins/mb-plugin"
      )
      register.mockRestore()
    })

    it("tears down module-bridge + theme-pack contributions on disable", async () => {
      // Real enable→disable round-trip so the lazily-created themes bridge
      // exists at disable time (mirrors production lifecycle).
      const store = {
        plugins: { "mb-plugin": createWallpaperPlugin("loaded") } as Record<string, Plugin>,
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
        disablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "disabled" }
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("mb-plugin", {})
      ;(manager as unknown as { loader: { isLoaded: (id: string) => boolean } }).loader.isLoaded =
        jest.fn(() => true)

      await manager.enablePlugin("mb-plugin")
      expect(listPluginWallpapers().some((w) => w.pluginId === "mb-plugin")).toBe(true)
      expect(listThemePacks().some((p) => p.pluginId === "mb-plugin")).toBe(true)

      await manager.disablePlugin("mb-plugin")

      expect(listPluginWallpapers().some((w) => w.pluginId === "mb-plugin")).toBe(false)
      expect(listThemePacks().some((p) => p.pluginId === "mb-plugin")).toBe(false)
    })
  })

  describe("plugin point governance", () => {
    it("matches language, workspace and authentication activation events", () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const shouldActivate = (
        manager as unknown as {
          shouldActivateForEvent: (manifest: PluginManifest, event: string) => boolean
        }
      ).shouldActivateForEvent.bind(manager)
      const manifest: PluginManifest = {
        ...createManifest("acme.ext"),
        activationEvents: [
          "onLanguage:python",
          "workspaceContains:**/pyproject.toml",
          "onAuthenticationRequest:github",
        ],
      }
      expect(shouldActivate(manifest, "onLanguage:python")).toBe(true)
      expect(shouldActivate(manifest, "onLanguage:rust")).toBe(false)
      // The host checks the globs; the event names the plugin whose glob matched.
      expect(shouldActivate(manifest, "workspaceContains:acme.ext")).toBe(true)
      expect(shouldActivate(manifest, "workspaceContains:other.ext")).toBe(false)
      expect(shouldActivate(manifest, "onAuthenticationRequest:github")).toBe(true)
      expect(shouldActivate(manifest, "onAuthenticationRequest:microsoft")).toBe(false)
      const anyProvider: PluginManifest = {
        ...createManifest("acme.auth"),
        activationEvents: ["onAuthenticationRequest"],
      }
      expect(shouldActivate(anyProvider, "onAuthenticationRequest:microsoft")).toBe(true)
      expect(shouldActivate(createManifest("acme.none"), "workspaceContains:acme.none")).toBe(false)
    })

    it("matches terminal and filtered/all task-provider activation", () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const shouldActivate = (
        manager as unknown as {
          shouldActivateForEvent(manifest: PluginManifest, event: string): boolean
        }
      ).shouldActivateForEvent.bind(manager)
      const manifest: PluginManifest = {
        ...createManifest("acme.tasks"),
        activationEvents: ["onTerminal", "onTaskType:npm"],
      }
      expect(shouldActivate(manifest, "onTerminal")).toBe(true)
      expect(shouldActivate(manifest, "onTaskType:npm")).toBe(true)
      expect(shouldActivate(manifest, "onTaskType:*")).toBe(true)
      expect(shouldActivate(manifest, "onTaskType:cargo")).toBe(false)
      expect(shouldActivate(createManifest("none"), "onTerminal")).toBe(false)
      expect(shouldActivate(createManifest("none"), "onTaskType:*")).toBe(false)
    })

    it.each([
      "onCommand:demo",
      "onTool:demo",
      "onTaskType:npm",
      "onWebviewPanel:preview",
      "onTerminalProfile:build",
      "onCustomEditor:editor",
      "onFileSystem:virtual",
      "onDebugResolve:debug",
      "onNotebook:book",
      "onWalkthrough:welcome",
    ] as const)(
      "joins %s activation without waiting on an extension's own activation",
      async (event) => {
        const plugin: Plugin = {
          manifest: { ...createManifest("joined-provider"), activationEvents: [event] },
          status: "disabled",
          source: "builtin",
          path: "/plugins/joined-provider",
          config: {},
        }
        mockGetState.mockReturnValue({
          plugins: {
            "joined-provider": plugin,
            "enabling-caller": {
              ...plugin,
              manifest: { ...createManifest("enabling-caller"), activationEvents: ["startup"] },
              status: "enabling",
            },
          },
          setPluginError: jest.fn(),
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        let release!: () => void
        let started!: () => void
        const ready = new Promise<void>((resolve) => {
          started = resolve
        })
        const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async () => {
          started()
          await new Promise<void>((resolve) => {
            release = resolve
          })
          plugin.status = "enabled"
        })
        const first = manager.handleActivationEvent(event)
        await ready
        let joined = false
        const second = manager.handleActivationEvent(event).then(() => {
          joined = true
        })
        await manager.handleActivationEvent(event, {
          initiatorPluginId: plugin.manifest.id,
        })
        await manager.handleActivationEvent(event, {
          initiatorPluginId: "enabling-caller",
        })
        expect(joined).toBe(false)
        release()
        await Promise.all([first, second])
        expect(joined).toBe(true)
        expect(enable).toHaveBeenCalledTimes(1)
      }
    )

    it.each([
      "onCustomEditor",
      "onFileSystem",
      "onDebugResolve",
      "onNotebook",
      "onWalkthrough",
    ] as const)(
      "addresses %s activation to its verified owner despite colliding local names",
      async (family) => {
        const plugins = Object.fromEntries(
          ["owner", "other"].map((id) => [
            id,
            {
              manifest: { ...createManifest(id), activationEvents: [`${family}:shared`] },
              status: "installed",
              source: "builtin",
              path: `/plugins/${id}`,
              config: {},
            },
          ])
        ) as Record<string, Plugin>
        mockGetState.mockReturnValue({ plugins, setPluginError: jest.fn() })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async (id) => {
          plugins[id].status = "enabled"
        })
        await manager.activateManagedIdeContribution("owner", `${family}:cognia.owner.shared`)
        expect(enable.mock.calls.map(([id]) => id)).toEqual(["owner"])
        expect(plugins.other.status).toBe("installed")
      }
    )

    it("keeps a manifest mode's read-only request when registering the mode", async () => {
      const registerPluginMode = jest.fn()
      const manifest = {
        ...createManifest("docs"),
        modes: [
          {
            id: "reader",
            name: "Reader",
            description: "Read",
            icon: "Bot",
            permissionMode: "plan",
          },
        ],
      }
      mockGetState.mockReturnValue({
        plugins: {
          docs: {
            manifest,
            status: "enabled",
            source: "builtin",
            config: {},
            path: "/plugins/docs",
          },
        },
        registerPluginMode,
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      ;(manager as unknown as { contexts: Map<string, unknown> }).contexts.set("docs", {})
      await (
        manager as unknown as { registerPluginContributions(id: string): Promise<void> }
      ).registerPluginContributions("docs")
      expect(registerPluginMode).toHaveBeenCalledWith(
        "docs",
        expect.objectContaining({ id: "docs:reader", permissionMode: "plan" })
      )
    })

    it("reuses a verified live proxy while waking its owner and restores normal proxy setup afterwards", async () => {
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      const plugin: Plugin = {
        manifest: { ...createManifest("managed"), ide: { schemaVersion: 1, targets: ["pro-ide"] } },
        status: "enabled",
        config: {},
        source: "builtin",
        path: "/plugins/managed",
      }
      mockGetState.mockReturnValue({ plugins: { managed: plugin } })
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      const internals = manager as unknown as {
        contexts: Map<string, unknown>
        registerPluginContributions(id: string): Promise<void>
      }
      internals.contexts.set("managed", {})
      const activation = jest
        .spyOn(manager, "handleActivationEvent")
        .mockImplementation(async () => {
          await internals.registerPluginContributions("managed")
        })
      mockProxies.prepareManagedIdeProxy.mockClear()
      await manager.activateManagedIdeContribution("managed", "onNotebook:cognia.managed.book")
      expect(activation).toHaveBeenCalledWith("onNotebook:book", { targetPluginId: "managed" })
      expect(mockProxies.prepareManagedIdeProxy).not.toHaveBeenCalled()
      await internals.registerPluginContributions("managed")
      expect(mockProxies.prepareManagedIdeProxy).toHaveBeenCalledTimes(1)
      await lifecycleStateAdapter.write("managed", 0, { intent: "disabled" })
      await expect(
        manager.activateManagedIdeContribution("managed", "onNotebook:book")
      ).rejects.toThrow("disabled")
    })

    it("reuses precompiled activation specs and wildcard matchers", () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const manifest: PluginManifest = {
        ...createManifest("indexed-activation"),
        activationEvents: ["onCommand:plugin.*"],
      }
      const internals = manager as unknown as {
        parseActivationSpec: (value: PluginManifest) => unknown
        matchesActivation: (pattern: string, value: string) => boolean
        activationPatternCache: Map<string, RegExp>
      }

      expect(internals.parseActivationSpec(manifest)).toBe(internals.parseActivationSpec(manifest))
      expect(internals.matchesActivation("plugin.*", "plugin.open")).toBe(true)
      expect(internals.matchesActivation("plugin.*", "plugin.close")).toBe(true)
      expect(internals.activationPatternCache.size).toBe(1)
    })

    it("blocks retired activation events in block mode", async () => {
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        pluginPointGovernanceMode: "block",
      })

      const manifest: PluginManifest = {
        ...createManifest("blocked-activation"),
        activationEvents: ["onFile:**/*.md"],
      }

      expect(() =>
        (
          manager as unknown as { parseActivationSpec: (m: PluginManifest) => unknown }
        ).parseActivationSpec(manifest)
      ).toThrow(/blocked by plugin point governance mode/i)
    })

    it("blocks unknown hook declarations in block mode", () => {
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        pluginPointGovernanceMode: "block",
      })

      const hooks = {
        onLoad: jest.fn(),
        onUnknownHookName: jest.fn(),
      }

      expect(() =>
        (
          manager as unknown as {
            validateHookDeclarations: (pluginId: string, hooksObj: Record<string, unknown>) => void
          }
        ).validateHookDeclarations("hook-plugin", hooks)
      ).toThrow(/blocked by plugin point governance mode/i)
    })

    it("setPluginPointGovernanceMode updates the live mode without a restart", () => {
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        pluginPointGovernanceMode: "warn",
      })
      expect(manager.getPluginPointGovernanceMode()).toBe("warn")

      manager.setPluginPointGovernanceMode("block")
      expect(manager.getPluginPointGovernanceMode()).toBe("block")

      const manifest: PluginManifest = {
        ...createManifest("toggled-activation"),
        activationEvents: ["onFile:**/*.md"],
      }
      expect(() =>
        (
          manager as unknown as { parseActivationSpec: (m: PluginManifest) => unknown }
        ).parseActivationSpec(manifest)
      ).toThrow(/blocked by plugin point governance mode/i)

      manager.setPluginPointGovernanceMode("warn")
      expect(manager.getPluginPointGovernanceMode()).toBe("warn")
    })
  })

  describe("disposable lifecycle ledger", () => {
    it("disposes public sync registrations when their plugin is disabled", async () => {
      const { createSyncAPI } = await import("@/lib/plugin/api/sync-api")
      const { hasExternalSyncRegistration } = await import("@/lib/external-services/sync/runtime")
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const sync = createSyncAPI("sync-owner", { hasPermission: () => true })
      sync.register("calendar", {
        itemId: String,
        fetchPage: async () => ({ items: [], cursor: "next" }),
        applyPage: async () => {},
      })
      expect(hasExternalSyncRegistration("plugin:sync-owner/calendar")).toBe(true)
      mockGetState.mockReturnValue({ plugins: {} })
      await (
        manager as unknown as { unregisterPluginContributions: (id: string) => Promise<void> }
      ).unregisterPluginContributions("sync-owner")
      expect(hasExternalSyncRegistration("plugin:sync-owner/calendar")).toBe(false)
      manager.dispose()
    })

    it("disposes a partial activation even when the store row is already gone", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const dispose = jest.fn()
      manager.getPluginDisposableScope("partial").track(dispose, "partial.registration")
      mockGetState.mockReturnValue({ plugins: {} })

      await (
        manager as unknown as { unregisterPluginContributions: (pluginId: string) => Promise<void> }
      ).unregisterPluginContributions("partial")

      expect(dispose).toHaveBeenCalledTimes(1)
    })

    it.each([true, false])(
      "owns activation listeners and only installs panel recovery on desktop=%s",
      async (desktop) => {
        jest.mocked(isTauri).mockReturnValue(desktop)
        mockWebviewRestorationInstall.mockClear()
        mockWebviewRestorationStop.mockClear()
        mockActivationTriggerInstall.mockClear()
        mockActivationTriggerStop.mockClear()
        mockGetState.mockReturnValue({ plugins: {}, initialize: jest.fn(async () => {}) })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: false })
        const internals = manager as unknown as {
          scanPlugins(): Promise<void>
          syncRuntimeState(): Promise<void>
          restorePluginStates(): Promise<void>
          handleActivationEvent(event: string): Promise<void>
        }
        for (const method of [
          "scanPlugins",
          "syncRuntimeState",
          "restorePluginStates",
          "handleActivationEvent",
        ] as const)
          jest.spyOn(internals, method).mockResolvedValue(undefined)
        await manager.initialize()
        expect(mockWebviewRestorationInstall).toHaveBeenCalledTimes(desktop ? 1 : 0)
        expect(mockActivationTriggerInstall).toHaveBeenCalledTimes(1)
        expect(mockActivationTriggerInstall).toHaveBeenCalledWith(
          expect.objectContaining({
            activate: expect.any(Function),
            wantsEnabled: expect.any(Function),
          })
        )
        manager.dispose()
        expect(mockActivationTriggerStop).toHaveBeenCalledTimes(1)
        expect(mockWebviewRestorationStop).toHaveBeenCalledTimes(desktop ? 1 : 0)
        jest.mocked(isTauri).mockReturnValue(false)
      }
    )

    it.each([{ target: "all" as const }, { target: ["from-activation"] }])(
      "retries durable schedule cleanup after a Host restart for %j",
      async ({ target: scheduleCleanup }) => {
        const pluginId = "dirty-schedules"
        mockGetState.mockReturnValue({
          plugins: {
            [pluginId]: { manifest: createManifest(pluginId), status: "error", config: {} },
          },
        })
        const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
        await lifecycleState.write(pluginId, 0, {
          intent: "disabled",
          actual: "dirty",
          dirty: {
            runtime: "frontend",
            reason: "unconfirmed",
            at: 1,
            message: "delete failed",
            hostEpoch: "previous-host-epoch",
            scheduleCleanup,
          },
        })
        const manager = new PluginManager({
          pluginDirectory: "/plugins",
          lifecycleStateAdapter: lifecycleState,
        })
        const remove = jest
          .spyOn(MODULE_BRIDGE_CAPABILITIES.scheduler, "unregister")
          .mockRejectedValueOnce(new Error("Scheduler unavailable"))
          .mockResolvedValue(undefined)
        try {
          await expect(manager.recoverPluginRuntime(pluginId)).resolves.toBe(false)
          expect((await lifecycleState.read(pluginId)).dirty?.scheduleCleanup).toEqual(
            scheduleCleanup
          )
          await expect(manager.recoverPluginRuntime(pluginId)).resolves.toBe(true)
          expect(remove).toHaveBeenCalledTimes(2)
          expect(remove).toHaveBeenLastCalledWith(
            pluginId,
            scheduleCleanup === "all" ? undefined : new Set(scheduleCleanup)
          )
          expect((await lifecycleState.read(pluginId)).actual).toBe("inactive")
        } finally {
          remove.mockRestore()
        }
      }
    )

    it("recovers persisted dirty generations before startup restoration", async () => {
      const plugin = {
        manifest: createManifest("dirty-startup"),
        status: "installed",
        source: "builtin",
        path: "/plugins/dirty-startup",
        config: {},
      } as Plugin
      const store = {
        plugins: { "dirty-startup": plugin },
        initialize: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)
      const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleState.write("dirty-startup", 0, {
        actual: "dirty",
        dirty: {
          runtime: "frontend",
          reason: "unconfirmed",
          at: 1,
          message: "previous renderer",
          hostEpoch: "previous-host-epoch",
        },
      })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: lifecycleState,
      })
      const internals = manager as unknown as {
        scanPlugins: () => Promise<void>
        syncRuntimeState: () => Promise<void>
        restorePluginStates: () => Promise<void>
        handleActivationEvent: (event: string) => Promise<void>
      }
      jest.spyOn(internals, "scanPlugins").mockResolvedValue(undefined)
      jest.spyOn(internals, "syncRuntimeState").mockResolvedValue(undefined)
      const restore = jest.spyOn(internals, "restorePluginStates").mockImplementation(async () => {
        expect(await lifecycleState.read("dirty-startup")).toMatchObject({ actual: "inactive" })
      })
      jest.spyOn(internals, "handleActivationEvent").mockResolvedValue(undefined)

      await manager.initialize()

      expect(restore).toHaveBeenCalledTimes(1)
      for (const phase of ["plugin:scan", "plugin:restore", "plugin:initialize"]) {
        expect(mockMeasurePlugin).toHaveBeenCalledWith(
          phase,
          expect.any(Number),
          expect.any(Number)
        )
      }
      // Telemetry and the persisted audit log start with the manager and stop with it.
      expect(startPluginTelemetry).toHaveBeenCalled()
      expect(startPluginAuditLogPersistence).toHaveBeenCalled()
      manager.dispose()
      expect(stopPluginTelemetry).toHaveBeenCalled()
      expect(stopPluginAuditLogPersistence).toHaveBeenCalled()
    })

    it("retires a native dirty record left by a previous host epoch", async () => {
      // A `ctx.webview` / `ctx.window` handle belongs to the realm that opened
      // it. `native` used to be excluded from BOTH the host-epoch shortcut and
      // the isolated-runtime probe list, so it had no recovery path at all and
      // the plugin refused to activate on every subsequent launch.
      mockGetState.mockReturnValue({ plugins: {} })
      const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleState.write("orphan-native", 0, {
        actual: "dirty",
        dirty: {
          runtime: "native",
          reason: "unconfirmed",
          at: 1,
          message: "webview still open",
          hostEpoch: "previous-host-epoch",
        },
      })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: lifecycleState,
      })

      await expect(manager.recoverPluginRuntime("orphan-native")).resolves.toBe(true)
      await expect(lifecycleState.read("orphan-native")).resolves.toMatchObject({
        actual: "inactive",
      })
    })

    it("keeps a native dirty record from THIS host epoch dirty", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: lifecycleState,
      })
      const scope = manager.getPluginDisposableScope("live-native")
      scope.track(() => Promise.reject(new Error("webview still open")), "ctx.webview.create")
      await scope.dispose()
      await lifecycleState.write("live-native", 0, {
        actual: "dirty",
        dirty: (
          manager as unknown as {
            buildDirtyDiagnostic: (id: string, message: string) => PluginDirtyDiagnostic
          }
        ).buildDirtyDiagnostic("live-native", "cleanup failed"),
      })

      await expect(manager.recoverPluginRuntime("live-native")).resolves.toBe(false)
      await expect(lifecycleState.read("live-native")).resolves.toMatchObject({ actual: "dirty" })
    })

    it("keeps an isolated runtime dirty when THIS host recorded it without a probe", async () => {
      // Same epoch = this process may still own the runtime, and with no
      // generation there is no way to ask. Refusing is the safe direction.
      mockGetState.mockReturnValue({ plugins: {} })
      const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: lifecycleState,
      })
      await lifecycleState.write("orphan-python", 0, {
        actual: "dirty",
        dirty: {
          ...(
            manager as unknown as {
              buildDirtyDiagnostic: (id: string, message: string) => PluginDirtyDiagnostic
            }
          ).buildDirtyDiagnostic("orphan-python", "previous Python host"),
          runtime: "python",
        },
      })

      await expect(manager.recoverPluginRuntime("orphan-python")).resolves.toBe(false)
      await expect(lifecycleState.read("orphan-python")).resolves.toMatchObject({
        actual: "dirty",
        dirty: { message: "No generation-aware runtime probe is available" },
      })
    })

    it("retires an isolated dirty record that a dead host left with no generation", async () => {
      // The shape a mislabelled failure leaves behind (a permission-mirror RPC
      // recorded as runtime dirt): runtime "node", no `runtimeGeneration`.
      // Nothing is probeable and nothing is reclaimable, so demanding a probe
      // bricked the plugin on every subsequent launch.
      mockGetState.mockReturnValue({ plugins: {} })
      const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleState.write("orphan-node-nogen", 0, {
        actual: "dirty",
        dirty: {
          runtime: "node",
          reason: "unconfirmed",
          at: 1,
          message: "No generation-aware runtime probe is available",
          hostEpoch: "previous-host-epoch",
        },
      })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: lifecycleState,
      })

      await expect(manager.recoverPluginRuntime("orphan-node-nogen")).resolves.toBe(true)
      await expect(lifecycleState.read("orphan-node-nogen")).resolves.toMatchObject({
        actual: "inactive",
      })
    })

    it("retires an isolated dirty record only after its generation probe confirms absence", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
      const runtimeGeneration = "11111111-1111-4111-8111-111111111111"
      await lifecycleState.write("orphan-node", 0, {
        actual: "dirty",
        dirty: {
          runtime: "node",
          reason: "unconfirmed",
          at: 1,
          message: "previous Node host",
          hostEpoch: "previous-host-epoch",
          runtimeGeneration,
        },
      })
      mockInvoke.mockImplementation(async (command) => {
        if (command === "plugin_js_status") return false
        return undefined
      })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: lifecycleState,
      })

      await expect(manager.recoverPluginRuntime("orphan-node")).resolves.toBe(true)
      expect(mockInvoke).toHaveBeenCalledWith("plugin_js_status", {
        pluginId: "orphan-node",
        generation: runtimeGeneration,
      })
      await expect(lifecycleState.read("orphan-node")).resolves.toMatchObject({
        actual: "inactive",
      })
    })

    it("exposes unresolved activation resources to package replacement callers", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      expect(manager.hasUnresolvedActivationResources("pending-package")).toBe(false)
      const scope = manager.getPluginDisposableScope("pending-package")
      scope.track(() => Promise.reject(new Error("worker still alive")), "worker")
      await scope.dispose()
      expect(manager.hasUnresolvedActivationResources("pending-package")).toBe(true)
    })

    it("discovers an interrupted host-state restore and completes it through Retry Cleanup", async () => {
      const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
      const cells = new Map<string, string>()
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (key: string) => cells.get(key) ?? null,
          setItem: (key: string, value: string) => void cells.set(key, value),
        },
      })
      const { resetPluginBackupManager, getPluginBackupManager } =
        await import("../lifecycle/backup")
      resetPluginBackupManager()
      try {
        cells.set(
          "plugin:backup:index:~/.cognia/backups/plugins",
          JSON.stringify({
            "owed-restore": [
              {
                id: "owed-restore-backup",
                pluginId: "owed-restore",
                version: "1.0.0",
                createdAt: new Date(),
                reason: "pre-update",
                path: "/backup",
                size: 1,
                metadata: {
                  transactionId: "owed-txn",
                  targetVersion: "2.0.0",
                  hostStateRestorePending: true,
                },
              },
            ],
          })
        )
        const plugin = {
          manifest: {
            id: "owed-restore",
            name: "Owed restore",
            version: "1.0.0",
            type: "frontend",
            capabilities: [],
            main: "index.js",
          },
          source: "builtin",
          path: "/plugins/owed-restore",
          status: "installed",
          config: {},
        } as unknown as Plugin
        const store = {
          plugins: { [plugin.manifest.id]: plugin },
          unloadPlugin: jest.fn(async () => {
            plugin.status = "installed"
          }),
          setPluginError: jest.fn(),
          setPluginStatus: jest.fn(),
        }
        mockGetState.mockReturnValue(store)
        const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
        const manager = new PluginManager({
          pluginDirectory: "/plugins",
          lifecycleStateAdapter: lifecycleState,
        })
        jest.spyOn(manager, "scanPlugins").mockResolvedValue([])
        jest.spyOn(manager, "syncRuntimeState").mockResolvedValue(undefined)
        await expect(manager.getPluginLifecycleSnapshot(plugin.manifest.id)).resolves.toMatchObject(
          { actual: "dirty", lastError: expect.stringContaining("owed-restore-backup") }
        )
        await expect(lifecycleState.read(plugin.manifest.id)).resolves.toMatchObject({
          actual: "dirty",
        })
        await expect(manager.enablePlugin(plugin.manifest.id)).rejects.toMatchObject({
          name: "PluginDirtyRuntimeError",
        })
        let hostState = "v2"
        let rejectRestore = true
        mockInvoke.mockImplementation(async (command) => {
          if (command === "plugin_backup_restore") {
            if (rejectRestore) throw new Error("restore unavailable")
            hostState = "v1"
          }
        })
        const { restoreDataTakenSince } = jest.requireMock("@/lib/plugin/dexie/data-rollback")
        restoreDataTakenSince.mockClear()
        expect(await manager.recoverPluginRuntime(plugin.manifest.id)).toBe(false)
        expect(getPluginBackupManager().getPendingUpdateRestore(plugin.manifest.id)).toBeDefined()
        // No package came back, so no data is touched.
        expect(restoreDataTakenSince).not.toHaveBeenCalled()
        rejectRestore = false
        // The package is back but its data is not: the recovery stays owed.
        restoreDataTakenSince.mockRejectedValueOnce(new Error("snapshot unreadable"))
        expect(await manager.recoverPluginRuntime(plugin.manifest.id)).toBe(false)
        expect(getPluginBackupManager().getPendingUpdateRestore(plugin.manifest.id)).toBeDefined()
        await expect(manager.getPluginLifecycleState(plugin.manifest.id)).resolves.toMatchObject({
          actual: "dirty",
        })
        expect(await manager.recoverPluginRuntime(plugin.manifest.id)).toBe(true)
        expect(restoreDataTakenSince).toHaveBeenCalledWith(
          expect.any(Function),
          "owed-restore",
          "1.0.0",
          expect.any(Number)
        )
        expect(hostState).toBe("v1")
        expect(getPluginBackupManager().getPendingUpdateRestore(plugin.manifest.id)).toBeUndefined()
        await expect(manager.getPluginLifecycleState(plugin.manifest.id)).resolves.toMatchObject({
          actual: "inactive",
        })
      } finally {
        resetPluginBackupManager()
        if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage)
        else delete (globalThis as { localStorage?: unknown }).localStorage
      }
    })

    it("serializes package mutation against runtime loading (U18)", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      let finish!: () => void
      let started!: () => void
      const entered = new Promise<void>((resolve) => {
        started = resolve
      })
      const gate = new Promise<void>((resolve) => {
        finish = resolve
      })
      const mutation = manager.withPluginPackageMutation("package-lock", async () => {
        started()
        await gate
      })
      await entered
      let loadFinished = false
      const load = manager.loadPlugin("package-lock").catch((error: Error) => {
        loadFinished = true
        return error.message
      })
      await Promise.resolve()
      expect(loadFinished).toBe(false)
      finish()
      await mutation
      expect(await load).toContain("Plugin not found")
    })

    it("fences another manager during package I/O and releases the lease on failure", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      const coordinator = new PluginLifecycleCoordinator()
      const first = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleCoordinator: coordinator,
      })
      const second = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleCoordinator: coordinator,
      })
      await expect(
        first.withPluginPackageMutation("shared-package", async () => {
          expect(() => coordinator.acquire("other-manager", "shared-package")).toThrow(
            "already active"
          )
          await expect(
            second.withPluginPackageMutation("shared-package", async () => {})
          ).rejects.toThrow("already active")
          throw new Error("rename failed")
        })
      ).rejects.toThrow("rename failed")
      expect(coordinator.get("shared-package")).toBeUndefined()
    })

    it("classifies unresolved window and webview handles as native dirty resources", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const scope = manager.getPluginDisposableScope("native-handle")
      scope.track(() => Promise.reject(new Error("webview still open")), "ctx.webview.create")
      await scope.dispose()

      expect(
        (
          manager as unknown as {
            buildDirtyDiagnostic: (pluginId: string, message: string) => { runtime: string }
          }
        ).buildDirtyDiagnostic("native-handle", "cleanup failed")
      ).toMatchObject({ runtime: "native" })
    })
  })

  describe("resolveGovernanceMode", () => {
    const ORIGINAL_ENV = process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE

    afterEach(() => {
      if (ORIGINAL_ENV === undefined) {
        delete process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE
      } else {
        process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE = ORIGINAL_ENV
      }
    })

    it("defaults to warn when nothing is configured", () => {
      delete process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE
      expect(resolveGovernanceMode()).toBe("warn")
    })

    it("uses configured value when env override is unset", () => {
      delete process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE
      expect(resolveGovernanceMode("block")).toBe("block")
    })

    it("env override wins over configured value (block)", () => {
      process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE = "block"
      expect(resolveGovernanceMode("warn")).toBe("block")
    })

    it("env override wins over configured value (warn)", () => {
      process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE = "warn"
      expect(resolveGovernanceMode("block")).toBe("warn")
    })

    it("ignores invalid env values", () => {
      process.env.COGNIA_PLUGIN_POINT_GOVERNANCE_MODE = "nonsense"
      expect(resolveGovernanceMode("block")).toBe("block")
    })
  })

  describe("Python runtime integration", () => {
    const createTypedPlugin = (
      id: string,
      type: PluginManifest["type"],
      status: Plugin["status"] = "installed"
    ): Plugin => ({
      manifest: {
        ...createManifest(id),
        type,
        ...(type === "python" || type === "hybrid" ? { pythonMain: "main.py" } : {}),
        ...(type === "wasm"
          ? { wasmMain: "plugin.wasm", main: undefined, wasm: { apiVersion: "0.1.0" } }
          : {}),
      },
      status,
      source: "local",
      path: `/plugins/${id}`,
      config: {},
    })

    const createLoadStore = (plugin: Plugin) => ({
      plugins: { [plugin.manifest.id]: plugin } as Record<string, Plugin>,
      loadPlugin: jest.fn(async () => undefined),
      setPluginError: jest.fn(),
      registerPluginHooks: jest.fn(),
      registerPluginTool: jest.fn(),
    })

    const stubLoader = (manager: PluginManager) => {
      const loader = (
        manager as unknown as {
          loader: {
            load: (plugin: Plugin) => Promise<unknown>
            isLoaded: (pluginId: string) => boolean
            getRuntimeGeneration: (pluginId: string) => string | undefined
          }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => ({
        manifest: plugin.manifest,
        activate: jest.fn(),
      }))
      loader.isLoaded = jest.fn(() => false)
      loader.getRuntimeGeneration = jest.fn(() => "wasm-test-generation")
    }

    it("loadPythonPlugin throws PythonRuntimeDisabledError when enablePython is off", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      mockGetState.mockReturnValue(createLoadStore(plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: false })

      await expect(manager.loadPythonPlugin("py-plugin")).rejects.toBeInstanceOf(
        PythonRuntimeDisabledError
      )
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_load", expect.anything())
    })

    it("loadPythonPlugin loads the module and registers returned tools", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") {
          return { tool_count: 1, hook_count: 0, generation: "python-gen-1" }
        }
        if (cmd === "plugin_python_get_tools") {
          return [
            {
              name: "double",
              description: "Doubles a number",
              parameters: { x: { type: "number", required: true } },
            },
          ]
        }
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.loadPythonPlugin("py-plugin")

      const loadArgs = mockInvoke.mock.calls.find(([cmd]) => cmd === "plugin_python_load")?.[1]
      // The Host checks readiness itself (ENV01); load carries no requirements.
      expect(loadArgs).toStrictEqual({
        pluginId: "py-plugin",
        pluginPath: "/plugins/py-plugin",
        mainModule: "main.py",
        config: {},
        hostSettings: null,
      })
      expect(store.registerPluginTool).toHaveBeenCalledWith(
        "py-plugin",
        expect.objectContaining({ name: "py-plugin:double" })
      )
    })

    it("loadPythonPlugin keeps a manifest declaration's tool policy", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      plugin.manifest.tools = [
        {
          name: "double",
          description: "declared",
          parametersSchema: {},
          retryable: false,
          timeoutMs: 80_000,
          access: "read",
        },
      ]
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") {
          return { tool_count: 1, hook_count: 0, generation: "python-gen-1" }
        }
        if (cmd === "plugin_python_get_tools") {
          return [{ name: "double", description: "Doubles a number", parameters: { x: {} } }]
        }
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.loadPythonPlugin("py-plugin")

      const registered = (store.registerPluginTool as jest.Mock).mock.calls.find(
        ([, tool]) => tool.name === "py-plugin:double"
      )?.[1]
      expect(registered.definition).toEqual({
        name: "double",
        description: "Doubles a number",
        parametersSchema: { x: {} },
        retryable: false,
        timeoutMs: 80_000,
        access: "read",
      })
    })

    it("aborting a Python tool cancels that one native call and settles the caller", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      const toolCalls: Array<Record<string, unknown>> = []
      let reachedHost = () => {}
      const running = new Promise<void>((resolve) => (reachedHost = resolve))
      mockInvoke.mockImplementation(async (cmd, rawArgs) => {
        const args = rawArgs as Record<string, unknown> | undefined
        if (cmd === "plugin_python_load") {
          return { tool_count: 1, hook_count: 0, generation: "python-gen-1" }
        }
        if (cmd === "plugin_python_get_tools") {
          return [{ name: "slow", description: "", parameters: {} }]
        }
        if (cmd === "plugin_python_call_tool" && args) {
          toolCalls.push(args)
          reachedHost()
          const { cancel } = args.execution as { cancel?: boolean }
          return cancel ? null : new Promise(() => {})
        }
        return undefined
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.loadPythonPlugin("py-plugin")
      const tool = (store.registerPluginTool as jest.Mock).mock
        .calls[0][1] as import("@cognia/plugin-contract/types/plugin").PluginTool

      const controller = new AbortController()
      const call = tool.execute({ x: 1 }, { config: {}, signal: controller.signal })
      await running
      controller.abort(new Error("stopped by the user"))
      await expect(call).rejects.toThrow("stopped by the user")

      const address = {
        pluginId: "py-plugin",
        generation: "python-gen-1",
        toolName: "slow",
        args: { x: 1 },
      }
      const { id } = toolCalls[0].execution as { id: string }
      expect(toolCalls).toEqual([
        { ...address, execution: { id } },
        { ...address, execution: { id, cancel: true } },
      ])
    })

    it("tells a Python tool call which invocation it is, when it has one", async () => {
      const store = createLoadStore(createTypedPlugin("py-plugin", "python"))
      mockGetState.mockReturnValue(store)
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") {
          return { tool_count: 1, hook_count: 0, generation: "python-gen-1" }
        }
        if (cmd === "plugin_python_get_tools") {
          return [{ name: "serve", description: "", parameters: {} }]
        }
        return undefined
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.loadPythonPlugin("py-plugin")
      const tool = (store.registerPluginTool as jest.Mock).mock
        .calls[0][1] as import("@cognia/plugin-contract/types/plugin").PluginTool

      await tool.execute({}, { config: {}, invocationId: "call-1" })
      await tool.execute({}, { config: {} })
      const ids = mockInvoke.mock.calls
        .filter(([cmd]) => cmd === "plugin_python_call_tool")
        .map(([, args]) => (args as { invocationId?: string }).invocationId)
      expect(ids).toEqual(["call-1", undefined])
    })

    it("loadPythonPlugin registers declared @hook handlers as call_hook RPCs", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      // onMessageSend is a chat-interception hook — the W3.2 gate requires
      // the permission in the manifest.
      plugin.manifest.permissions = [...(plugin.manifest.permissions ?? []), "hooks:chat-intercept"]
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") {
          return {
            tool_count: 0,
            hook_count: 1,
            generation: "python-gen-1",
            hooks: [{ event: "onMessageSend", name: "rewrite" }],
          }
        }
        if (cmd === "plugin_python_get_tools") return []
        if (cmd === "plugin_python_call_hook") return { text: "HI" }
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.loadPythonPlugin("py-plugin")

      expect(store.registerPluginHooks).toHaveBeenCalledWith(
        "py-plugin",
        expect.objectContaining({ onMessageSend: expect.any(Function) })
      )
      // The bridged hook RPCs into the host and returns the transformed value.
      const hooks = (store.registerPluginHooks as jest.Mock).mock.calls[0][1] as Record<
        string,
        (payload: unknown) => Promise<unknown>
      >
      const result = await hooks.onMessageSend({ text: "hi" })
      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_call_hook", {
        pluginId: "py-plugin",
        generation: "python-gen-1",
        event: "onMessageSend",
        name: "rewrite",
        payload: { text: "hi" },
      })
      expect(result).toEqual({ text: "HI" })
    })

    it("loadPythonPlugin skips hook registration when none are declared", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") {
          return { tool_count: 0, hook_count: 0, generation: "python-gen-1", hooks: [] }
        }
        if (cmd === "plugin_python_get_tools") return []
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.loadPythonPlugin("py-plugin")
      expect(store.registerPluginHooks).not.toHaveBeenCalled()
    })

    describe("environment readiness (ENV01)", () => {
      const withDependencies = () => {
        const plugin = createTypedPlugin("py-plugin", "python")
        plugin.manifest.pythonDependencies = ["requests>=2"]
        return plugin
      }

      beforeEach(() => __resetPythonReadinessStoreForTesting())

      it.each([
        [{ state: "not-prepared", installer: "uv" }],
        [{ state: "needs-uv", installer: "uv" }],
        [{ state: "stale", reasons: ["dependencies"], installer: "uv" }],
        [{ state: "stale", reasons: ["lock"], installer: "uv" }],
        [{ state: "preparing", installer: "pip" }],
        [{ state: "failed", message: "pip exited 1", installer: "pip" }],
        [
          {
            state: "failed",
            message: "offline",
            cause: { kind: "missing-wheels", packages: ["six==1.16.0"] },
            installer: "uv",
          },
        ],
      ])("refuses to load while the environment is %o", async (readiness) => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        mockInvoke.mockImplementation(async (cmd: string) =>
          cmd === "plugin_python_readiness" ? readiness : undefined
        )
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })

        const failure = manager.loadPythonPlugin("py-plugin")
        await expect(failure).rejects.toBeInstanceOf(PythonDependenciesNotReadyError)
        await expect(failure).rejects.toMatchObject({ pluginId: "py-plugin", readiness })
        expect(mockInvoke).toHaveBeenCalledWith("plugin_python_readiness", {
          pluginId: "py-plugin",
          dependencies: ["requests>=2"],
          hostSettings: null,
        })
        expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_load", expect.anything())
        expect(usePythonReadinessStore.getState().byPluginId["py-plugin"]?.readiness).toEqual(
          readiness
        )
      })

      it.each([
        [{ state: "ready", scope: "isolated", installer: "uv" }],
        [{ state: "not-required" }],
        [{ state: "user-managed", reason: "venv-disabled" }],
      ])("loads when the environment is %o", async (readiness) => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        mockInvoke.mockImplementation(async (cmd: string) => {
          if (cmd === "plugin_python_readiness") return readiness
          if (cmd === "plugin_python_load") return { generation: "python-gen-1" }
          if (cmd === "plugin_python_get_tools") return []
          return undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await manager.loadPythonPlugin("py-plugin")
        expect(mockInvoke).toHaveBeenCalledWith("plugin_python_load", expect.anything())
      })

      it("asks readiness with the host settings the load uses", async () => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        const { getPythonHostSettings } = jest.requireMock("@/lib/db/plugins") as {
          getPythonHostSettings: jest.Mock
        }
        getPythonHostSettings.mockResolvedValueOnce({ interpreterPath: "/opt/py/bin/python" })
        mockInvoke.mockImplementation(async (cmd: string) => {
          if (cmd === "plugin_python_readiness") return { state: "not-prepared", installer: "uv" }
          return undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await expect(manager.loadPythonPlugin("py-plugin")).rejects.toBeInstanceOf(
          PythonDependenciesNotReadyError
        )
        expect(mockInvoke).toHaveBeenCalledWith(
          "plugin_python_readiness",
          expect.objectContaining({
            hostSettings: expect.objectContaining({ interpreterPath: "/opt/py/bin/python" }),
          })
        )
      })

      it("refuses nothing on a reply it cannot read", async () => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
        mockInvoke.mockImplementation(async (cmd: string) => {
          if (cmd === "plugin_python_readiness") return { state: "from-the-future" }
          if (cmd === "plugin_python_load") return { generation: "python-gen-1" }
          if (cmd === "plugin_python_get_tools") return []
          return undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await manager.loadPythonPlugin("py-plugin")
        expect(mockInvoke).toHaveBeenCalledWith("plugin_python_load", expect.anything())
        expect(usePythonReadinessStore.getState().byPluginId["py-plugin"]).toBeUndefined()
        warn.mockRestore()
      })

      it("getPythonReadiness answers only for Python plugins with the runtime on", async () => {
        const frontend = createTypedPlugin("ui-plugin", "frontend")
        mockGetState.mockReturnValue(createLoadStore(frontend))
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await expect(manager.getPythonReadiness("ui-plugin")).resolves.toBeNull()
        const off = new PluginManager({ pluginDirectory: "/plugins", enablePython: false })
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        await expect(off.getPythonReadiness("py-plugin")).resolves.toBeNull()
        expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_readiness", expect.anything())

        mockInvoke.mockImplementation(async (cmd: string) =>
          cmd === "plugin_python_readiness"
            ? { state: "ready", scope: "shared", installer: "uv" }
            : undefined
        )
        await expect(manager.getPythonReadiness("py-plugin")).resolves.toEqual({
          readiness: { state: "ready", scope: "shared", installer: "uv" },
          lock: null,
          interpreterWarning: null,
        })

        // A locked plugin's reply carries its lock (ENV02).
        const lock = { packages: ["six==1.16.0"], offline: true, ignoresManifestDependencies: true }
        mockInvoke.mockImplementation(async (cmd: string) =>
          cmd === "plugin_python_readiness"
            ? { state: "needs-uv", installer: "uv", lock }
            : undefined
        )
        await expect(manager.getPythonReadiness("py-plugin")).resolves.toEqual({
          readiness: { state: "needs-uv", installer: "uv" },
          lock,
          interpreterWarning: null,
        })
      })

      it("installPythonDeps shows the preparation everywhere, then what the Host recorded", async () => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        recordPythonReadiness("py-plugin", {
          readiness: { state: "not-prepared", installer: "uv" },
          lock: null,
          interpreterWarning: null,
        })
        const outcome = {
          venvDir: "/v",
          scope: "isolated",
          installer: "uv",
          downgradedReason: null,
        }
        const seen: string[] = []
        mockInvoke.mockImplementation(async (cmd: string) => {
          if (cmd === "plugin_python_install_deps") {
            seen.push(usePythonReadinessStore.getState().byPluginId["py-plugin"]!.readiness.state)
            return outcome
          }
          if (cmd === "plugin_python_readiness") {
            return { state: "ready", scope: "isolated", installer: "uv" }
          }
          return undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await expect(manager.installPythonDeps("py-plugin", ["requests>=2"])).resolves.toBe(outcome)
        expect(seen).toEqual(["preparing"])
        const state = usePythonReadinessStore.getState()
        expect(state.byPluginId["py-plugin"]?.readiness.state).toBe("ready")
        expect(state.lastPreparationByPluginId["py-plugin"]).toEqual({
          status: "succeeded",
          outcome,
          resumed: false,
        })
      })

      it("installs uv first when the consent to prepare covered it", async () => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        const order: string[] = []
        mockInvoke.mockImplementation(async (cmd: string) => {
          order.push(cmd)
          if (cmd === "plugin_python_install_uv") return "uv 0.11.21"
          if (cmd === "plugin_python_install_deps") {
            return { venvDir: "/v", scope: "isolated", installer: "uv", downgradedReason: null }
          }
          if (cmd === "plugin_python_readiness") {
            return { state: "ready", scope: "isolated", installer: "uv" }
          }
          return undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await manager.installPythonDeps("py-plugin", [], { installUv: true })
        expect(order.slice(0, 2)).toEqual([
          "plugin_python_install_uv",
          "plugin_python_install_deps",
        ])

        order.length = 0
        await manager.installPythonDeps("py-plugin", [])
        expect(order).not.toContain("plugin_python_install_uv")
      })

      it("a uv install that fails is the preparation's failure", async () => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        mockInvoke.mockImplementation(async (cmd: string) => {
          if (cmd === "plugin_python_install_uv") throw new Error("externally-managed-environment")
          if (cmd === "plugin_python_readiness") return { state: "needs-uv", installer: "uv" }
          return undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await expect(
          manager.installPythonDeps("py-plugin", [], { installUv: true })
        ).rejects.toThrow("externally-managed-environment")
        expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_install_deps", expect.anything())
        const state = usePythonReadinessStore.getState()
        expect(state.lastPreparationByPluginId["py-plugin"]).toEqual({
          status: "failed",
          message: "externally-managed-environment",
        })
        expect(state.byPluginId["py-plugin"]?.readiness.state).toBe("needs-uv")
      })

      describe("starting a refused plugin again once it is prepared", () => {
        const refusal = new PythonDependenciesNotReadyError("py-plugin", {
          state: "not-prepared",
          installer: "uv",
        }).message
        const ready = { state: "ready", scope: "isolated", installer: "uv" }

        const setup = (opts: {
          status?: Plugin["status"]
          intent?: "enabled" | "auto" | "disabled"
          actual?: "error" | "active" | "inactive"
          lastError?: string
          readiness?: Record<string, unknown>
        }) => {
          const plugin = withDependencies()
          plugin.status = opts.status ?? "error"
          mockGetState.mockReturnValue(createLoadStore(plugin))
          mockInvoke.mockImplementation(async (cmd: string) => {
            if (cmd === "plugin_python_install_deps") return null
            if (cmd === "plugin_python_readiness") return opts.readiness ?? ready
            return undefined
          })
          const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
          jest.spyOn(manager, "getPluginLifecycleState").mockResolvedValue({
            intent: opts.intent ?? "enabled",
            actual: opts.actual ?? "error",
            generation: 0,
            lastError: "lastError" in opts ? opts.lastError : `PluginEnableError: ${refusal}`,
          } as never)
          const enable = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
          return { manager, enable }
        }

        const resumedFlag = () => {
          const result = usePythonReadinessStore.getState().lastPreparationByPluginId["py-plugin"]
          return result?.status === "succeeded" ? result.resumed : undefined
        }

        it("starts a plugin the user switched on that was refused for want of it", async () => {
          const { manager, enable } = setup({})
          await manager.installPythonDeps("py-plugin", ["requests>=2"])
          expect(enable).toHaveBeenCalledWith("py-plugin", "python-environment-prepared")
          expect(resumedFlag()).toBe(true)
        })

        it.each([
          ["nobody switched it on", { intent: "auto" as const }],
          ["the user switched it off", { intent: "disabled" as const }],
          ["it is already running", { actual: "active" as const, status: "enabled" as const }],
          ["it failed for another reason", { lastError: "ModuleNotFoundError: No module named x" }],
          ["it never failed", { lastError: undefined, actual: "inactive" as const }],
          [
            "the environment is still not ready",
            { readiness: { state: "stale", reasons: ["interpreter"], installer: "uv" } },
          ],
        ])("leaves it alone when %s", async (_label, opts) => {
          const { manager, enable } = setup(opts)
          await manager.installPythonDeps("py-plugin", ["requests>=2"])
          expect(enable).not.toHaveBeenCalled()
          expect(resumedFlag()).toBe(false)
        })

        it("leaves it alone when the refusal named another plugin", async () => {
          const { manager, enable } = setup({
            lastError: refusal.replace('"py-plugin"', '"other-plugin"'),
          })
          await manager.installPythonDeps("py-plugin", ["requests>=2"])
          expect(enable).not.toHaveBeenCalled()
        })

        it("keeps the preparation a success when the restart fails", async () => {
          const { manager, enable } = setup({})
          enable.mockRejectedValue(new Error("host crashed"))
          const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
          await expect(manager.installPythonDeps("py-plugin", ["requests>=2"])).resolves.toBeNull()
          expect(enable).toHaveBeenCalled()
          expect(resumedFlag()).toBe(false)
          warn.mockRestore()
        })

        it("starts nothing when the preparation itself failed", async () => {
          const { manager, enable } = setup({})
          mockInvoke.mockImplementation(async (cmd: string) => {
            if (cmd === "plugin_python_install_deps") throw new Error("no network")
            if (cmd === "plugin_python_readiness") return ready
            return undefined
          })
          await expect(manager.installPythonDeps("py-plugin", ["requests>=2"])).rejects.toThrow(
            "no network"
          )
          expect(enable).not.toHaveBeenCalled()
        })
      })

      it("installPythonDeps records a failure, rethrows it and still refreshes", async () => {
        mockGetState.mockReturnValue(createLoadStore(withDependencies()))
        mockInvoke.mockImplementation(async (cmd: string) => {
          if (cmd === "plugin_python_install_deps") throw new Error("no network")
          if (cmd === "plugin_python_readiness") {
            return { state: "failed", message: "no network", installer: "uv" }
          }
          return undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        await expect(manager.installPythonDeps("py-plugin", ["requests>=2"])).rejects.toThrow(
          "no network"
        )
        const state = usePythonReadinessStore.getState()
        expect(state.lastPreparationByPluginId["py-plugin"]).toEqual({
          status: "failed",
          message: "no network",
        })
        expect(state.byPluginId["py-plugin"]?.readiness.state).toBe("failed")
      })
    })

    it("loadPythonPlugin records the interpreter the host checked (ENV03)", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      mockGetState.mockReturnValue(createLoadStore(plugin))
      __resetPythonInterpreterReportStoreForTesting()
      const interpreter = { source: "override", argv: ["/opt/py38/bin/python"], version: "3.8.10" }
      let reply: Record<string, unknown> = {
        generation: "python-gen-1",
        interpreter,
        interpreterWarning: { kind: "below-host-minimum", version: "3.8.10", minimum: "3.9" },
      }
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") return reply
        if (cmd === "plugin_python_get_tools") return []
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.loadPythonPlugin("py-plugin")
      expect(usePythonInterpreterReportStore.getState().byPluginId["py-plugin"]).toEqual({
        ...interpreter,
        warning: { kind: "below-host-minimum", version: "3.8.10", minimum: "3.9" },
      })

      // The next load replaces it; a reply without a report clears it.
      reply = { generation: "python-gen-2", interpreter: { ...interpreter, version: "3.12.4" } }
      await manager.loadPythonPlugin("py-plugin")
      expect(usePythonInterpreterReportStore.getState().byPluginId["py-plugin"]?.warning).toBeNull()
      reply = { generation: "python-gen-3" }
      await manager.loadPythonPlugin("py-plugin")
      expect(usePythonInterpreterReportStore.getState().byPluginId["py-plugin"]).toBeUndefined()
    })

    it("notifyPluginConfigChanged pushes config into python hosts", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      ;(
        manager as unknown as { pythonRuntimeGenerations: Map<string, string> }
      ).pythonRuntimeGenerations.set("py-plugin", "python-gen-1")

      await manager.notifyPluginConfigChanged("py-plugin", { greeting: "yo" })
      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_push_config", {
        pluginId: "py-plugin",
        generation: "python-gen-1",
        config: { greeting: "yo" },
      })

      // Frontend plugins never reach the python host.
      mockInvoke.mockClear()
      const frontend = createTypedPlugin("js-plugin", "frontend")
      mockGetState.mockReturnValue(createLoadStore(frontend))
      await manager.notifyPluginConfigChanged("js-plugin", { a: 1 })
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_push_config", expect.anything())
    })

    it("notifyPluginConfigChanged tolerates a failing python push", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      mockGetState.mockReturnValue(createLoadStore(plugin))
      mockInvoke.mockRejectedValue(new Error("not loaded"))
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await expect(
        manager.notifyPluginConfigChanged("py-plugin", { a: 1 })
      ).resolves.toBeUndefined()
    })

    it("notifyPluginConfigChanged applies WASM configuration to the active host", async () => {
      mockGetState.mockReturnValue(
        createLoadStore({ ...createTypedPlugin("wasm-plugin", "wasm"), status: "enabled" })
      )
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.notifyPluginConfigChanged("wasm-plugin", { rustfmtProgram: "/native/rustfmt" })
      expect(updateWasmPluginConfig).toHaveBeenCalledWith("wasm-plugin", {
        rustfmtProgram: "/native/rustfmt",
      })
    })

    it("notifyPluginConfigChanged reports rejected WASM configuration", async () => {
      mockGetState.mockReturnValue(
        createLoadStore({ ...createTypedPlugin("wasm-plugin", "wasm"), status: "enabled" })
      )
      jest.mocked(updateWasmPluginConfig).mockRejectedValueOnce(new Error("invalid config"))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(
        manager.notifyPluginConfigChanged("wasm-plugin", { rustfmtProgram: "" })
      ).rejects.toThrow("invalid config")
    })

    it("saving WASM configuration never activates a disabled plugin", async () => {
      jest.mocked(updateWasmPluginConfig).mockClear()
      mockGetState.mockReturnValue(
        createLoadStore({ ...createTypedPlugin("wasm-plugin", "wasm"), status: "disabled" })
      )
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await manager.notifyPluginConfigChanged("wasm-plugin", { rustfmtProgram: "/native/rustfmt" })
      expect(updateWasmPluginConfig).not.toHaveBeenCalled()
    })

    // X06: a guest has fixed exports, so a declared handler travels by name.
    it("calls a WASM IDE provider through the guest's named dispatch", async () => {
      mockGetState.mockReturnValue({
        plugins: { "wasm-ide": createTypedPlugin("wasm-ide", "wasm", "enabled") },
      })
      jest.mocked(callWasmExport).mockResolvedValueOnce({ items: [] })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(
        manager.invokeIdeProvider("wasm-ide", "complete", ["provideCompletionItems", { line: 3 }])
      ).resolves.toEqual({ items: [] })
      expect(callWasmExport).toHaveBeenCalledWith("wasm-ide", "on-event", {
        kind: "complete",
        payload: { arguments: ["provideCompletionItems", { line: 3 }] },
      })
    })

    it("binds frontend IDE providers to the Host operation through settlement", async () => {
      const plugin = createTypedPlugin("bound-ide", "frontend", "enabled")
      mockGetState.mockReturnValue({ plugins: { "bound-ide": plugin } })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const loader = (manager as unknown as { loader: { getModuleExports(id: string): object } })
        .loader
      loader.getModuleExports = () => ({
        complete: async () => {
          await Promise.resolve()
          return pluginExecutionContext("bound-ide")
        },
      })
      await expect(manager.invokeIdeProvider("bound-ide", "complete", [])).resolves.toEqual({
        executionRunId: "",
      })
      const context = { executionRunId: "ide-service-attempt" }
      await withPluginExecutionContext("bound-ide", context, () =>
        expect(manager.invokeIdeProvider("bound-ide", "complete", [])).resolves.toEqual(context)
      )
      expect(pluginExecutionContext("bound-ide")).toBeUndefined()
    })

    it.each([false, true])(
      "F7 Python Host replies withhold content admitted during the guest request (%s)",
      async (throws) => {
        const { startToolExecutionRun, LOCAL_PERSON_RUN } =
          await import("@/lib/execution/acting-authority")
        const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
        const owner = await startToolExecutionRun("f7-python-reply", {
          localAuthorization:
            LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        const internals = manager as unknown as {
          contexts: Map<string, unknown>
          handlePythonHostRequest(frame: object): Promise<void>
        }
        internals.contexts.set("f7-reply", {
          custom: {
            read: async () => {
              await addPersonalMarksToRun({ executionRunId: owner.id }, [
                { person: { kind: "local-person" }, source: "F7", markedAt: 1 },
              ])
              if (throws) throw new Error("private-error")
              return "private-response"
            },
          },
        })
        mockInvoke.mockResolvedValue(null)
        await withPluginExecutionContext("f7-reply", { executionRunId: owner.id }, () =>
          internals.handlePythonHostRequest({
            pluginId: "f7-reply",
            generation: "g",
            requestId: 1,
            method: "custom.read",
            params: [],
          })
        )
        expect(mockInvoke).toHaveBeenCalledWith(
          "plugin_python_host_response",
          expect.objectContaining({
            ok: false,
            result: null,
            error: expect.stringContaining("private content"),
          })
        )
        expect(JSON.stringify(mockInvoke.mock.calls)).not.toContain("private-response")
        expect(JSON.stringify(mockInvoke.mock.calls)).not.toContain("private-error")
      }
    )

    it("F7 Python receives clean content but never marked tree content", async () => {
      const { startToolExecutionRun, LOCAL_PERSON_RUN } =
        await import("@/lib/execution/acting-authority")
      const { addPersonalMarksToRun } = await import("@/lib/execution/personal-marks")
      const { readRunPersonalTaint } = await import("@/lib/execution/personal-sink")
      const id = "f7-python-guest"
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      ;(
        manager as unknown as { pythonRuntimeGenerations: Map<string, string> }
      ).pythonRuntimeGenerations.set(id, "generation")
      mockInvoke.mockResolvedValue(null)
      const owner = await startToolExecutionRun("f7-python-owner", {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      const child = await startToolExecutionRun("f7-python-child", { parentRunId: owner.id })
      await withPluginExecutionContext(id, { executionRunId: owner.id }, () =>
        manager.callPythonFunction(id, "read", [])
      )
      await expect(
        addPersonalMarksToRun({ executionRunId: child.id }, [
          { person: { kind: "local-person" }, source: "F7", markedAt: 1 },
        ])
      ).resolves.toBeUndefined()
      expect(await readRunPersonalTaint({ executionRunId: owner.id })).toMatchObject({
        verified: true,
        marks: [expect.anything()],
      })
      const calls = mockInvoke.mock.calls.length
      await expect(
        withPluginExecutionContext(id, { executionRunId: owner.id }, () =>
          manager.callPythonFunction(id, "read", ["private"])
        )
      ).rejects.toMatchObject({ code: "personal-egress-denied" })
      expect(mockInvoke.mock.calls).toHaveLength(calls)
    })

    it("binds direct Python Host callbacks until the transport settles", async () => {
      const seen: unknown[] = []
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      ;(
        manager as unknown as { pythonRuntimeGenerations: Map<string, string> }
      ).pythonRuntimeGenerations.set("bound-python", "generation")
      mockInvoke.mockImplementation(async () => {
        await Promise.resolve()
        seen.push(pluginExecutionContext("bound-python"))
      })
      await manager.callPythonFunction("bound-python", "read", [])
      const { startToolExecutionRun, LOCAL_PERSON_RUN } =
        await import("@/lib/execution/acting-authority")
      const run = await startToolExecutionRun("python-service-attempt", {
        localAuthorization:
          LOCAL_PERSON_RUN as import("@/lib/execution/acting-authority").LocalPersonRun,
      })
      const context = { executionRunId: run.id }
      await withPluginExecutionContext("bound-python", context, () =>
        manager.callPythonHook("bound-python", "onRead", "read", {})
      )
      await expect(
        withPluginExecutionContext("bound-python", { personalEgressBlocked: true }, () =>
          manager.callPythonFunction("bound-python", "read", [])
        )
      ).rejects.toMatchObject({ code: "personal-egress-denied" })
      expect(seen).toEqual([
        expect.objectContaining({ executionRunId: "" }),
        expect.objectContaining(context),
      ])
      expect(pluginExecutionContext("bound-python")).toBeUndefined()
      await manager.unloadPythonPlugin("bound-python")
    })

    it("installPythonDeps and pushPythonConfig delegate to the backend commands", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      ;(
        manager as unknown as { pythonRuntimeGenerations: Map<string, string> }
      ).pythonRuntimeGenerations.set("py-plugin", "python-gen-1")
      await manager.installPythonDeps("py-plugin", ["requests>=2"])
      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_install_deps", {
        pluginId: "py-plugin",
        dependencies: ["requests>=2"],
        // The manifest's environment choice and the user's host settings both
        // ride along: the backend decides shared-vs-isolated and needs both.
        venvScope: null,
        hostSettings: null,
      })
      await manager.callPythonHook("py-plugin", "onMessageSend", "rewrite", null)
      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_call_hook", {
        pluginId: "py-plugin",
        generation: "python-gen-1",
        event: "onMessageSend",
        name: "rewrite",
        payload: null,
      })
    })

    it("rejects python callbacks when no runtime generation is bound", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })

      await expect(manager.callPythonFunction("py-plugin", "run", [])).rejects.toThrow(
        /generation is unavailable/i
      )
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_call", expect.anything())
    })

    it.each([true, false])(
      "activates a standalone library with implemented RPC=%s through the real loader",
      async (implemented) => {
        resetPluginIPC()
        const { PermissionGuard } = jest.requireActual<
          typeof import("@/lib/plugin/security/permission-guard")
        >("@/lib/plugin/security/permission-guard")
        const guard = new PermissionGuard({ confirmDangerousByDefault: false })
        ;(getPermissionGuard as jest.Mock).mockReturnValue(guard)
        const provider = createTypedPlugin("runtime-library", "frontend")
        provider.source = "dev"
        provider.manifest = {
          ...provider.manifest,
          capabilities: [],
          main: "main.cjs",
          engines: { cognia: ">=0.2.0" },
          permissions: ["ipc:expose"],
          library: {
            rpc: {
              double: {
                description: "Double",
                risk: "read",
                requiredPermissions: [],
                inputSchema: { type: "array", items: { type: "number" }, minItems: 1, maxItems: 1 },
                outputSchema: { type: "number" },
              },
            },
            modules: {
              utils: {
                entry: "utils.cjs",
                description: "Utils",
                risk: "read",
                requiredPermissions: [],
              },
            },
          },
        }
        const store = createLoadStore(provider)
        store.loadPlugin.mockImplementation(async () => {
          store.plugins[provider.manifest.id].status = "loaded"
        })
        const consumer = createTypedPlugin("consumer-a", "frontend", "enabled")
        consumer.manifest.dependencies = { [provider.manifest.id]: "^1.0.0" }
        consumer.manifest.permissions = ["ipc:call"]
        const other = { ...consumer, manifest: { ...consumer.manifest, id: "consumer-b" } }
        store.plugins[consumer.manifest.id] = consumer
        store.plugins[other.manifest.id] = other
        mockGetState.mockReturnValue(store)
        ;(usePluginStore.setState as unknown as jest.Mock).mockImplementation((update) =>
          Object.assign(store, update(store))
        )
        guard.registerPlugin(consumer.manifest.id, ["ipc:call"])
        guard.registerPlugin(other.manifest.id, ["ipc:call"])
        const importer = jest.fn(async (path: string) =>
          evaluatePluginBundle(
            path.endsWith("utils.cjs")
              ? "let topLevel = 0; exports.default = ctx => ({exports: {next: () => ++topLevel, Counter: class { value = ++topLevel }, callback: fn => fn(ctx.pluginId)}})"
              : `exports.default = {manifest: ${JSON.stringify(provider.manifest)}, activate: ctx => { ${implemented ? "ctx.events.ipc.expose({double: n => n * 2})" : ""} }}`,
            path
          )
        )
        const manager = new PluginManager({
          pluginDirectory: "/plugins",
          frontendImporter: importer,
        })
        if (!implemented) {
          await expect(manager.loadPlugin(provider.manifest.id)).rejects.toThrow("double")
          expect(getPluginIPC().getAllExposedMethods().has(provider.manifest.id)).toBe(false)
          expect(store.loadPlugin).not.toHaveBeenCalled()
          resetPluginIPC()
          return
        }
        await manager.loadPlugin(provider.manifest.id)
        expect(store.plugins[provider.manifest.id].status).toBe("loaded")
        getPluginIPC().registerPlugin(consumer.manifest.id, ["ipc:call"], consumer.manifest)
        await expect(
          getPluginIPC().call(consumer.manifest.id, provider.manifest.id, "double", [4])
        ).resolves.toBe(8)
        type Exports = {
          next(): number
          Counter: new () => { value: number }
          callback(fn: (id: string) => unknown): unknown
        }
        const { createFullPluginContext } =
          jest.requireActual<typeof import("./context")>("./context")
        const firstContext = createFullPluginContext(consumer, manager)
        const secondContext = createFullPluginContext(other, manager)
        const a = await firstContext.libraries.importModule<Exports>(provider.manifest.id, "utils")
        const b = await secondContext.libraries.importModule<Exports>(provider.manifest.id, "utils")
        expect(a.next()).toBe(1)
        expect(new a.Counter().value).toBe(2)
        expect(b.next()).toBe(1)
        const callback = jest.fn((id) => id)
        expect(a.callback(callback)).toBe("consumer-a")
        expect(callback).toHaveBeenCalledWith("consumer-a")
        await manager.getPluginDisposableScope(consumer.manifest.id).dispose()
        expect(() => a.callback(callback)).toThrow("activation has ended")
        await manager.getPluginDisposableScope(other.manifest.id).dispose()
        await manager.getPluginDisposableScope(provider.manifest.id).dispose()
        resetPluginIPC()
      }
    )

    it("auto-enables a disabled library before activating its consumer through the real loader", async () => {
      resetPluginIPC()
      const { PermissionGuard } = jest.requireActual<
        typeof import("@/lib/plugin/security/permission-guard")
      >("@/lib/plugin/security/permission-guard")
      const guard = new PermissionGuard({ confirmDangerousByDefault: false })
      ;(getPermissionGuard as jest.Mock).mockReturnValue(guard)
      const provider = createTypedPlugin("disabled-library", "frontend", "disabled")
      provider.source = "dev"
      provider.manifest = {
        ...provider.manifest,
        main: "main.cjs",
        capabilities: [],
        engines: { cognia: ">=0.2.0" },
        permissions: ["ipc:expose"],
        library: {
          rpc: {
            double: {
              description: "Double",
              risk: "read",
              requiredPermissions: [],
              inputSchema: { type: "array", items: { type: "number" }, minItems: 1, maxItems: 1 },
              outputSchema: { type: "number" },
            },
          },
        },
      }
      const consumer = createTypedPlugin("library-consumer", "frontend")
      consumer.source = "dev"
      consumer.manifest = {
        ...consumer.manifest,
        main: "main.cjs",
        capabilities: [],
        permissions: ["ipc:call"],
        dependencies: { [provider.manifest.id]: "^1.0.0" },
      }
      const store = {
        ...createLoadStore(provider),
        enablePlugin: jest.fn(async (id: string) => {
          store.plugins[id].status = "enabled"
        }),
      }
      store.plugins[consumer.manifest.id] = consumer
      store.loadPlugin.mockImplementation(async (id?: string) => {
        if (id) store.plugins[id].status = "loaded"
      })
      mockGetState.mockReturnValue(store)
      ;(usePluginStore.setState as unknown as jest.Mock).mockImplementation((update) =>
        Object.assign(store, update(store))
      )
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write(provider.manifest.id, 0, { intent: "disabled" })
      const importer = jest.fn(async (path: string) => {
        const isProvider = path.includes(provider.manifest.id)
        return evaluatePluginBundle(
          `exports.default = {manifest: ${JSON.stringify(isProvider ? provider.manifest : consumer.manifest)}, activate: async ctx => { ${isProvider ? "ctx.events.ipc.expose({double: n => n * 2})" : `if (await ctx.events.ipc.call('${provider.manifest.id}', 'double', [4]) !== 8) throw new Error('Library result mismatch')`} }}`,
          path
        )
      })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        frontendImporter: importer,
        lifecycleStateAdapter,
      })
      try {
        await manager.enablePlugin(consumer.manifest.id)
        expect(store.enablePlugin.mock.calls.map(([id]) => id)).toEqual([
          provider.manifest.id,
          consumer.manifest.id,
        ])
        expect(store.plugins[provider.manifest.id].status).toBe("enabled")
        expect(store.plugins[consumer.manifest.id].status).toBe("enabled")
        expect((await lifecycleStateAdapter.read(provider.manifest.id)).intent).toBe("enabled")
        expect(importer).toHaveBeenCalledTimes(2)
      } finally {
        await manager.getPluginDisposableScope(consumer.manifest.id).dispose()
        await manager.getPluginDisposableScope(provider.manifest.id).dispose()
        resetPluginIPC()
      }
    })

    it("loadPlugin routes python plugins through the Python host", async () => {
      const plugin = createTypedPlugin("py-plugin", "python")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") {
          return { tool_count: 0, hook_count: 0, generation: "python-gen-1", hooks: [] }
        }
        return cmd === "plugin_python_get_tools" ? [] : undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      stubLoader(manager)
      await manager.loadPlugin("py-plugin")

      expect(mockInvoke).toHaveBeenCalledWith(
        "plugin_python_load",
        expect.objectContaining({ pluginId: "py-plugin" })
      )
      // Success path clears the error slot with null — only a string
      // (an actual failure message) would indicate a load error.
      expect(store.setPluginError).not.toHaveBeenCalledWith("py-plugin", expect.any(String))
    })

    it("binds a python load's runtime token to its lifecycle generation for the Dev Session", async () => {
      // The Dev Session filters by the lifecycle generation an activation proof
      // names; python frames carry the host's runtime token instead.
      __resetPythonLogBufferForTesting()
      const plugin = createTypedPlugin("py-logs", "python")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_load") {
          return { tool_count: 0, hook_count: 0, generation: "py-logs-gen-1", hooks: [] }
        }
        return cmd === "plugin_python_get_tools" ? [] : undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      stubLoader(manager)
      try {
        await manager.loadPlugin("py-logs")
        const lifecycle = manager
          .getPluginLifecycleSnapshots()
          .find((snapshot) => snapshot.pluginId === "py-logs")
        expect(lifecycle?.generation).toBeGreaterThan(0)
        expect(pythonLogGenerationOf("py-logs", "py-logs-gen-1")).toBe(
          String(lifecycle?.generation)
        )
      } finally {
        __resetPythonLogBufferForTesting()
      }
    })

    it.each([undefined, [], ["double"]])(
      "checks declared Python library handlers against host callables %j before publication",
      async (callableFunctions) => {
        resetPluginIPC()
        const plugin = createTypedPlugin("python-library", "python")
        plugin.manifest.engines = { cognia: ">=0.2.0" }
        plugin.manifest.permissions = ["ipc:expose"]
        plugin.manifest.library = {
          rpc: {
            double: {
              description: "Double",
              handler: "double",
              risk: "read",
              requiredPermissions: [],
              inputSchema: { type: "array" },
              outputSchema: { type: "number" },
            },
          },
        }
        const store = createLoadStore(plugin)
        mockGetState.mockReturnValue(store)
        mockInvoke.mockImplementation(async (command: string) => {
          if (command === "plugin_python_load") {
            return {
              tool_count: 0,
              hook_count: 0,
              generation: "python-library-generation",
              callable_functions: callableFunctions,
            }
          }
          return command === "plugin_python_get_tools" ? [] : undefined
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
        stubLoader(manager)
        try {
          if (callableFunctions?.includes("double")) {
            await expect(manager.loadPlugin(plugin.manifest.id)).resolves.toBeUndefined()
            expect(store.loadPlugin).toHaveBeenCalledWith(plugin.manifest.id, { viaManager: false })
            expect(getPluginIPC().getAllExposedMethods().get(plugin.manifest.id)).toEqual([
              "double",
            ])
          } else {
            await expect(manager.loadPlugin(plugin.manifest.id)).rejects.toThrow(
              /library.*double.*callable/i
            )
            expect(store.loadPlugin).not.toHaveBeenCalled()
            expect(store.registerPluginTool).not.toHaveBeenCalled()
            expect(mockInvoke).toHaveBeenCalledWith("plugin_python_unload", {
              pluginId: plugin.manifest.id,
              generation: "python-library-generation",
            })
            expect(getPluginIPC().getAllExposedMethods().has(plugin.manifest.id)).toBe(false)
          }
        } finally {
          await manager.getPluginDisposableScope(plugin.manifest.id).dispose()
          resetPluginIPC()
        }
      }
    )

    it("loadPlugin does NOT route wasm plugins through the Python host", async () => {
      const plugin = createTypedPlugin("wasm-plugin", "wasm")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      stubLoader(manager)
      await manager.loadPlugin("wasm-plugin")

      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_load", expect.anything())
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_get_tools", expect.anything())
    })

    it("binds a wasm load's host generation to its lifecycle generation for the Dev Session", async () => {
      // The WASM host tags guest log lines with its own load token; the Dev
      // Session filters by the lifecycle generation an activation proof names.
      __resetWasmLogBufferForTesting()
      const plugin = createTypedPlugin("wasm-logs", "wasm")
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      jest.mocked(getWasmRuntimeGeneration).mockReturnValue("host-gen-1")

      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      stubLoader(manager)
      try {
        await manager.loadPlugin("wasm-logs")
        const lifecycle = manager
          .getPluginLifecycleSnapshots()
          .find((snapshot) => snapshot.pluginId === "wasm-logs")
        expect(lifecycle?.generation).toBeGreaterThan(0)
        ingestWasmLogRecord({
          pluginId: "wasm-logs",
          generation: "host-gen-1",
          sequence: 1,
          level: "info",
          scope: "",
          message: "init done",
          timestampMs: 1,
        })
        expect(getWasmLogs("wasm-logs")).toEqual([
          expect.objectContaining({ generation: String(lifecycle?.generation) }),
        ])
      } finally {
        jest.mocked(getWasmRuntimeGeneration).mockReset()
        jest
          .mocked(getWasmRuntimeGeneration)
          .mockImplementation(jest.requireActual("./wasm-loader").getWasmRuntimeGeneration)
        __resetWasmLogBufferForTesting()
      }
    })

    it("hydrates executable contribution functions from the verified module before activation", async () => {
      const plugin = createTypedPlugin("adapter-hydration", "frontend")
      plugin.source = "dev"
      const adapter = {
        id: "adapter-hydration:memory",
        name: "Memory",
        write: jest.fn(async () => undefined),
        read: jest.fn(async () => undefined),
        delete: jest.fn(async () => undefined),
        listChanges: jest.fn(async () => ({ entries: [], cursor: 0 })),
      }
      plugin.manifest.sharedMemoryAdapters = JSON.parse(JSON.stringify([adapter]))
      const packagedPermissions = plugin.manifest.permissions
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      ;(usePluginStore.setState as unknown as jest.Mock).mockImplementation((update) =>
        Object.assign(store, update(store))
      )
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const activate = jest.fn(() => {
        expect(pluginExecutionContext(plugin.manifest.id)).toBeUndefined()
        expect(store.plugins[plugin.manifest.id].manifest.sharedMemoryAdapters?.[0].write).toBe(
          adapter.write
        )
        expect(store.plugins[plugin.manifest.id].manifest.permissions).toBe(packagedPermissions)
      })
      const loader = (manager as unknown as { loader: { load: jest.Mock; isLoaded: jest.Mock } })
        .loader
      loader.load = jest.fn(async () => ({
        manifest: {
          ...plugin.manifest,
          permissions: ["filesystem:write"],
          sharedMemoryAdapters: [adapter],
        },
        activate,
      }))
      loader.isLoaded = jest.fn(() => false)
      await manager.loadPlugin(plugin.manifest.id)
      expect(activate).toHaveBeenCalledTimes(1)
    })

    it("registers the native plugin before activation can read secrets", async () => {
      const plugin = createTypedPlugin("native-secrets", "frontend")
      plugin.source = "dev"
      plugin.manifest.engines = { cognia: ">=0.1.0" }
      plugin.manifest.permissions = ["secrets:read"]
      mockGetState.mockReturnValue(createLoadStore(plugin))
      let registered = false
      mockInvoke.mockImplementation(async (command, args) => {
        if (
          command === "plugin_set_status" &&
          args &&
          "status" in args &&
          args.status === "installed"
        )
          registered = true
        if (command === "plugin_api_request" && !registered) throw new Error("plugin not loaded")
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const activate = jest.fn(async () => {
        await mockInvoke("plugin_api_request", { pluginId: plugin.manifest.id, api: "secrets:get" })
      })
      const loader = (manager as unknown as { loader: { load: jest.Mock; isLoaded: jest.Mock } })
        .loader
      loader.load = jest.fn(async () => ({ manifest: plugin.manifest, activate }))
      loader.isLoaded = jest.fn(() => false)
      await manager.loadPlugin(plugin.manifest.id)
      expect(activate).toHaveBeenCalledTimes(1)
      expect(mockInvoke).toHaveBeenCalledWith("plugin_set_status", {
        pluginId: plugin.manifest.id,
        status: "loaded",
      })
    })

    describe("persistent processes", () => {
      const declaration = {
        id: "api",
        label: "API",
        scope: "workspace" as const,
        program: { kind: "workspace" as const, relPaths: ["bin/serve"] },
        argv: [{ port: "http" }],
        ports: [{ name: "http" }],
        ready: { kind: "listen" as const, port: "http" },
      }
      const access = { process: "api", port: "http", methods: ["GET" as const], paths: ["/"] }
      const native = (command: string) =>
        mockInvoke.mock.calls.filter(([name]) => name === `plugin_persistent_process_${command}`)
      let supported: boolean

      beforeEach(() => {
        __resetPersistentProcessSupportForTesting()
        __resetPersistentProcessStoreForTesting()
        supported = true
        mockCanUseTauriInvoke.mockReturnValue(true)
        mockInvoke.mockReset().mockImplementation(async (command) => {
          if (command === "plugin_persistent_process_supported") return supported
          if (command === "plugin_persistent_process_declare") return []
          return undefined
        })
        // The event bridge does not exist here. The records come from the calls.
        jest.spyOn(console, "warn").mockImplementation(() => undefined)
      })
      afterEach(() => jest.mocked(console.warn).mockRestore())

      const owner = (id: string, status: Plugin["status"] = "enabled") => {
        const plugin = createTypedPlugin(id, "frontend")
        plugin.source = "dev"
        plugin.status = status
        plugin.manifest.permissions = ["process:persistent"]
        plugin.manifest.persistentProcesses = [declaration]
        plugin.manifest.networkAccess = { processes: [access] }
        return plugin
      }
      const useStore = (plugin: Plugin) => {
        const id = plugin.manifest.id
        const set = (status: Plugin["status"]) => {
          store.plugins[id] = { ...store.plugins[id], status }
        }
        const store = {
          ...createLoadStore(plugin),
          disablePlugin: jest.fn(async () => set("disabled")),
          unloadPlugin: jest.fn(async () => set("installed")),
          setPluginStatus: jest.fn((_id: string, status: Plugin["status"]) => set(status)),
          unregisterPluginTool: jest.fn(),
          unregisterPluginComponent: jest.fn(),
          unregisterPluginMode: jest.fn(),
          unregisterPluginCommand: jest.fn(),
        }
        mockGetState.mockReturnValue(store)
        return store
      }

      it.each([true, false])(
        "are declared after the grants and before activation (supported: %s)",
        async (available) => {
          supported = available
          const plugin = owner("serves", "installed")
          mockGetState.mockReturnValue(createLoadStore(plugin))
          mockGuard.getTier.mockReturnValue("silent")
          const manager = new PluginManager({ pluginDirectory: "/plugins" })
          let seen: boolean | undefined
          const activate = jest.fn((context: { capabilities: PluginCapabilitiesAPI }) => {
            expect(native("declare")).toHaveLength(available ? 1 : 0)
            seen = context.capabilities.persistentProcesses
          })
          const loader = (
            manager as unknown as { loader: { load: jest.Mock; isLoaded: jest.Mock } }
          ).loader
          loader.load = jest.fn(async () => ({ manifest: plugin.manifest, activate }))
          loader.isLoaded = jest.fn(() => false)
          await manager.loadPlugin("serves")
          expect(seen).toBe(available)
          if (!available) return
          expect(native("declare")[0][1]).toEqual({
            pluginId: "serves",
            declarations: [declaration],
            networkRules: [access],
          })
          expect(mockTransportCall).toHaveBeenCalledWith(
            "plugin_permission_grant",
            expect.objectContaining({ permission: "process:persistent" })
          )
        }
      )

      it.each(["enabled", "suspended"] as const)("end with a %s plugin", async (status) => {
        useStore(owner("serves", status))
        await new PluginManager({ pluginDirectory: "/plugins" }).disablePlugin("serves")
        expect(native("release").map(([, args]) => args)).toEqual([
          { pluginId: "serves", forget: false },
        ])
      })

      it("cost a plugin that declares none no call", async () => {
        const plugin = createTypedPlugin("plain", "frontend")
        plugin.status = "enabled"
        useStore(plugin)
        await new PluginManager({ pluginDirectory: "/plugins" }).disablePlugin("plain")
        expect(native("release")).toEqual([])
      })

      it("go on through a reload, and their grant is not taken back", async () => {
        const store = useStore(owner("serves"))
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        jest.spyOn(manager, "enablePlugin").mockImplementation(async () => {
          store.plugins.serves = { ...store.plugins.serves, status: "enabled" }
        })
        mockTransportCall.mockClear()
        await manager.reloadPlugin("serves")
        expect(native("release")).toEqual([])
        const revoked = mockTransportCall.mock.calls.filter(
          ([command]) => command === "plugin_permission_revoke"
        )
        expect(revoked.map(([, args]) => (args as { permission: string }).permission)).toEqual([])
      })

      it("end after a reload that the plugin does not survive", async () => {
        useStore(owner("serves"))
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        jest.spyOn(manager, "enablePlugin").mockRejectedValue(new Error("broken build"))
        await expect(manager.reloadPlugin("serves")).rejects.toThrow("broken build")
        expect(native("release")).toHaveLength(1)
        expect(mockTransportCall).toHaveBeenCalledWith(
          "plugin_permission_revoke",
          expect.objectContaining({ pluginId: "serves", permission: "process:persistent" })
        )
      })

      it.each(["mobile", "browser", "headless"] as const)(
        "keeps failed %s reload cleanup off the paired Host",
        async (runtimeProfile) => {
          mockCanUseTauriInvoke.mockReturnValue(false)
          const invoker = jest.fn(async (command: string) =>
            command === "plugin_permission_list" ? ["process:persistent"] : undefined
          )
          useStore(owner("serves"))
          const manager = new PluginManager({
            pluginDirectory: "/plugins",
            runtimeProfile,
            nodeHostInvoker: runtimeProfile === "headless" ? (invoker as never) : undefined,
          })
          jest.spyOn(manager, "enablePlugin").mockRejectedValue(new Error("broken build"))
          mockTransportCall.mockClear()
          await expect(manager.reloadPlugin("serves")).rejects.toThrow("broken build")
          expect(native("release")).toHaveLength(0)
          expect(mockTransportCall).not.toHaveBeenCalledWith(
            "plugin_permission_revoke",
            expect.anything()
          )
          if (runtimeProfile === "headless") {
            expect(invoker).toHaveBeenCalledWith("plugin_permission_revoke", {
              pluginId: "serves",
              permission: "process:persistent",
            })
          }
        }
      )

      it("keep their plugin from being suspended as idle", async () => {
        const plugin = owner("serves")
        plugin.manifest.idleSuspend = true
        plugin.lastUsedAt = 1
        mockGetState.mockReturnValue(createLoadStore(plugin))
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const suspend = jest.spyOn(manager, "suspendPlugin").mockResolvedValue(undefined)
        noteProcessRecord(processRecord({ ownerId: "serves" }))
        await expect(manager.suspendIdlePlugins()).resolves.toEqual([])
        noteProcessRecord(processRecord({ ownerId: "serves", state: "exited", revision: 2 }))
        await expect(manager.suspendIdlePlugins()).resolves.toEqual(["serves"])
        expect(suspend).toHaveBeenCalledTimes(1)
      })

      it("are forgotten with an uninstalled plugin, also when nothing is declared any more", async () => {
        const manager = new PluginManager({ pluginDirectory: "/plugins" }) as unknown as {
          releasePersistentProcesses: (manifest: PluginManifest, forget: boolean) => Promise<void>
        }
        const plugin = createTypedPlugin("serves", "frontend")
        noteProcessRecord(processRecord({ ownerId: "serves" }))
        await manager.releasePersistentProcesses(plugin.manifest, true)
        expect(native("release").map(([, args]) => args)).toEqual([
          { pluginId: "serves", forget: true },
        ])
      })
    })

    it("registers manifest i18n and extensions before activate", async () => {
      const plugin = createTypedPlugin("surface-plugin", "frontend")
      plugin.source = "dev"
      plugin.manifest.capabilities = ["components"]
      plugin.manifest.permissions = ["extension:ui"]
      plugin.manifest.extensions = [
        {
          point: "chat.input.actions",
          entry: "dist/surfaces.js",
          export: "ComposerAction",
        },
      ]
      plugin.manifest.i18n = {
        locales: {
          en: { "surfaces.action": "Action" },
          "zh-CN": { "surfaces.action": "操作" },
        },
      }
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const activate = jest.fn((context: { i18n: { t: (key: string) => string } }) => {
        expect(getPluginExtensionRegistrationCount(plugin.manifest.id)).toBe(1)
        expect(context.i18n.t("surfaces.action")).toBe("Action")
      })
      const loader = (
        manager as unknown as {
          loader: {
            load: (plugin: Plugin) => Promise<unknown>
            importEntry: (entry: string) => Promise<Record<string, unknown>>
            isLoaded: (pluginId: string) => boolean
          }
        }
      ).loader
      loader.load = jest.fn(async () => ({ manifest: plugin.manifest, activate }))
      loader.importEntry = jest.fn(async () => ({ ComposerAction: () => null }))
      loader.isLoaded = jest.fn(() => false)

      await manager.loadPlugin(plugin.manifest.id)

      expect(activate).toHaveBeenCalledTimes(1)
    })

    it("emits PLUGIN_ERROR with a bounded error class name (no message) on load failure", async () => {
      const plugin = createTypedPlugin("boom-plugin", "frontend")
      mockGetState.mockReturnValue(createLoadStore(plugin))
      // Force a fast, deterministic failure at the signature gate — this is
      // BEFORE the load-resilience retry boundary, so no retry timers leak past
      // the test (a throwing loader.load would retry with backoff timers).
      mockVerifier.getConfig.mockReturnValueOnce({
        requireSignatures: true,
        allowUntrusted: false,
      })
      mockVerifier.verify.mockResolvedValueOnce({ valid: false, reason: "secret bad sig detail" })

      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      resetMessageBus()
      const errorEvents: Array<Record<string, unknown>> = []
      getMessageBus().on(SystemEvents.PLUGIN_ERROR, (event) => {
        errorEvents.push(event.payload as Record<string, unknown>)
      })

      await expect(manager.loadPlugin("boom-plugin")).rejects.toThrow()

      expect(errorEvents).toHaveLength(1)
      expect(errorEvents[0]).toMatchObject({ pluginId: "boom-plugin" })
      // PII red-line: the bus payload carries only a bounded error CLASS name
      // (a short identifier like "Error"), never the error message (which can
      // carry user/prompt text).
      expect(typeof errorEvents[0].error).toBe("string")
      expect((errorEvents[0].error as string).length).toBeGreaterThan(0)
      expect((errorEvents[0].error as string).length).toBeLessThan(64)
      expect(JSON.stringify(errorEvents[0])).not.toContain("secret")
    })

    it("disposes the failed activation generation before loadPlugin rejects", async () => {
      const plugin = createTypedPlugin("activation-cleanup", "frontend")
      plugin.source = "builtin"
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const dispose = jest.fn()
      const loader = (
        manager as unknown as {
          loader: {
            load: (plugin: Plugin) => Promise<unknown>
            isLoaded: (pluginId: string) => boolean
          }
        }
      ).loader
      loader.load = jest.fn(async () => ({
        manifest: plugin.manifest,
        activate: () => {
          manager.getPluginDisposableScope(plugin.manifest.id).track(dispose, "test-resource")
          throw new Error("activate failed")
        },
      }))

      await expect(manager.loadPlugin(plugin.manifest.id)).rejects.toThrow("activate failed")

      expect(mockInvoke).toHaveBeenCalledWith("plugin_set_status", {
        pluginId: plugin.manifest.id,
        status: "error",
      })
      expect(dispose).toHaveBeenCalledTimes(1)
      expect(manager.getPluginContext(plugin.manifest.id)).toBeUndefined()
      expect(loader.isLoaded(plugin.manifest.id)).toBe(false)
      await expect(manager.getPluginLifecycleState(plugin.manifest.id)).resolves.toMatchObject({
        actual: "error",
      })
    })

    it("quarantines a timed-out activation and disposes its late registration", async () => {
      const plugin = createTypedPlugin("activation-timeout", "frontend")
      plugin.source = "builtin"
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        activationTimeoutMs: 5,
        pendingRegistrationGraceMs: 5,
      })
      jest
        .spyOn(
          manager as unknown as {
            unregisterPluginContributions: (pluginId: string) => Promise<void>
          },
          "unregisterPluginContributions"
        )
        .mockImplementation(async (pluginId) => {
          await manager.getPluginDisposableScope(pluginId).dispose()
        })
      const lateDispose = jest.fn()
      let finishActivation!: () => void
      const gate = new Promise<void>((resolve) => {
        finishActivation = resolve
      })
      ;(
        manager as unknown as {
          loader: { load: (plugin: Plugin) => Promise<unknown> }
        }
      ).loader.load = jest.fn(async () => ({
        manifest: plugin.manifest,
        activate: async (context: {
          lifecycle: { onDispose(dispose: () => void, label?: string): void }
        }) => {
          await gate
          context.lifecycle.onDispose(lateDispose, "late-resource")
        },
      }))

      await expect(
        withPluginExecutionContext(
          plugin.manifest.id,
          { executionRunId: "activation-attempt" },
          () => manager.loadPlugin(plugin.manifest.id)
        )
      ).rejects.toThrow(/timed out/i)
      expect(pluginExecutionContext(plugin.manifest.id)?.executionRunId).toBe("activation-attempt")
      await expect(manager.getPluginLifecycleState(plugin.manifest.id)).resolves.toMatchObject({
        actual: "dirty",
        dirty: { labels: expect.arrayContaining(["plugin.activate"]) },
      })

      finishActivation()
      await gate
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(pluginExecutionContext(plugin.manifest.id)).toBeUndefined()
      expect(lateDispose).toHaveBeenCalledTimes(1)
      await expect(manager.recoverPluginRuntime(plugin.manifest.id)).resolves.toBe(true)
      await expect(manager.getPluginLifecycleState(plugin.manifest.id)).resolves.toMatchObject({
        actual: "inactive",
      })
    })

    it("retries a failed disposer before releasing a dirty generation", async () => {
      const plugin = createTypedPlugin("activation-recovery", "frontend")
      plugin.source = "builtin"
      const store = createLoadStore(plugin)
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const dispose = jest
        .fn()
        .mockRejectedValueOnce(new Error("worker busy"))
        .mockResolvedValueOnce(undefined)
      ;(
        manager as unknown as {
          loader: { load: (plugin: Plugin) => Promise<unknown> }
        }
      ).loader.load = jest.fn(async () => ({
        manifest: plugin.manifest,
        activate: () => {
          manager.getPluginDisposableScope(plugin.manifest.id).track(dispose, "worker")
          throw new Error("activate failed")
        },
      }))

      await expect(manager.loadPlugin(plugin.manifest.id)).rejects.toThrow("activate failed")
      await expect(manager.getPluginLifecycleState(plugin.manifest.id)).resolves.toMatchObject({
        actual: "dirty",
      })
      await expect(manager.recoverPluginRuntime(plugin.manifest.id)).resolves.toBe(true)
      expect(dispose).toHaveBeenCalledTimes(2)
    })

    it("rejects a second manager activating the same host-global plugin id", async () => {
      const plugin = createTypedPlugin("shared-generation", "frontend")
      plugin.source = "builtin"
      mockGetState.mockReturnValue(createLoadStore(plugin))
      const coordinator = new PluginLifecycleCoordinator()
      const first = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleCoordinator: coordinator,
        managerId: "manager-a",
      })
      const second = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleCoordinator: coordinator,
        managerId: "manager-b",
      })
      for (const manager of [first, second]) {
        ;(
          manager as unknown as {
            loader: { load: (plugin: Plugin) => Promise<unknown> }
          }
        ).loader.load = jest.fn(async () => ({
          manifest: plugin.manifest,
          activate: () => undefined,
        }))
      }

      await first.loadPlugin(plugin.manifest.id)

      await expect(second.loadPlugin(plugin.manifest.id)).rejects.toBeInstanceOf(
        PluginActivationConflictError
      )
    })

    it("retains an occupied default manager until its plugins are unloaded", async () => {
      __resetPluginManagerForTesting()
      const plugin = createTypedPlugin("cognia-screenshot", "frontend")
      plugin.source = "builtin"
      mockGetState.mockReturnValue({
        ...createLoadStore(plugin),
        unloadPlugin: jest.fn(async () => undefined),
      })
      const initialize = jest
        .spyOn(PluginManager.prototype, "initialize")
        .mockResolvedValue(undefined)
      try {
        const manager = await initializePluginManager({ pluginDirectory: "/plugins" })
        stubLoader(manager)
        await manager.loadPlugin(plugin.manifest.id)

        expect(() => disposePluginManager()).toThrow(/cognia-screenshot/)
        expect(getPluginManager()).toBe(manager)
        await expect(
          initializePluginManager({ pluginDirectory: "/other-account" })
        ).rejects.toThrow(/teardown/)

        await manager.unloadPlugin(plugin.manifest.id)
        disposePluginManager()
        expect(() => getPluginManager()).toThrow(/not initialized/)
        await expect(manager.loadPlugin(plugin.manifest.id)).rejects.toThrow(/disposed/)
        await expect(
          initializePluginManager({ pluginDirectory: "/other-account" })
        ).resolves.not.toBe(manager)
      } finally {
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("finishes a pending teardown at the next boot once the plugins let go (N10)", async () => {
      __resetPluginManagerForTesting()
      const plugin = createTypedPlugin("cognia-screenshot", "frontend")
      plugin.source = "builtin"
      mockGetState.mockReturnValue({
        ...createLoadStore(plugin),
        unloadPlugin: jest.fn(async () => undefined),
      })
      const initialize = jest
        .spyOn(PluginManager.prototype, "initialize")
        .mockResolvedValue(undefined)
      try {
        const manager = await initializePluginManager({ pluginDirectory: "/plugins" })
        stubLoader(manager)
        await manager.loadPlugin(plugin.manifest.id)
        expect(() => disposePluginManager()).toThrow(/cognia-screenshot/)

        // The plugin unloads later; nobody calls dispose again. A same-account
        // unlock never runs the switch-account teardown, so the boot itself
        // has to finish it rather than refusing forever.
        await manager.unloadPlugin(plugin.manifest.id)
        const next = await initializePluginManager({ pluginDirectory: "/plugins" })
        expect(next).not.toBe(manager)
        await expect(manager.loadPlugin(plugin.manifest.id)).rejects.toThrow(/disposed/)
      } finally {
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("disablePlugin unloads the Python module only for python/hybrid plugins", async () => {
      const pythonPlugin = createTypedPlugin("py-plugin", "hybrid", "enabled")
      const store = {
        plugins: { "py-plugin": pythonPlugin } as Record<string, Plugin>,
        disablePlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      ;(
        manager as unknown as {
          bindPythonGeneration: (pluginId: string, generation: string) => void
        }
      ).bindPythonGeneration("py-plugin", "generation-1")
      await manager.disablePlugin("py-plugin")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_unload", {
        pluginId: "py-plugin",
        generation: "generation-1",
      })

      mockInvoke.mockClear()
      const wasmPlugin = createTypedPlugin("wasm-plugin", "wasm", "enabled")
      const wasmStore = {
        plugins: { "wasm-plugin": wasmPlugin } as Record<string, Plugin>,
        disablePlugin: jest.fn(async () => undefined),
      }
      mockGetState.mockReturnValue(wasmStore)
      await manager.disablePlugin("wasm-plugin")
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_python_unload", expect.anything())
    })

    it.each([
      ["python", true],
      ["hybrid", true],
      ["python", false],
    ] as const)(
      "keeps failed %s unload dirty until its generation is retired (Tauri=%s, B11)",
      async (type, tauri) => {
        const id = `unload-failure-${type}-${tauri}`
        const plugin = createTypedPlugin(id, type, "enabled")
        mockGetState.mockReturnValue({
          plugins: { [id]: plugin },
          disablePlugin: jest.fn(async () => undefined),
        })
        let stopped = false
        const unloadError = new Error("Python process is still running")
        mockInvoke.mockImplementation(async (command) => {
          if (command === "plugin_python_unload" && !stopped) throw unloadError
          if (command === "plugin_python_get_info") return stopped ? null : { loaded: true }
          return undefined
        })
        mockCanUseTauriInvoke.mockReturnValue(tauri)
        const manager = new PluginManager({
          pluginDirectory: "/plugins",
          enablePython: true,
          ...(!tauri ? { nodeHostInvoker: mockInvoke } : {}),
        })
        const internals = manager as unknown as {
          bindPythonGeneration: (id: string, generation: string) => void
          ensureActivationLease: (id: string) => unknown
          activationLeases: Map<string, unknown>
          pythonRuntimeGenerations: Map<string, string>
          runtimeCleanupFailures: Map<string, unknown>
        }
        internals.bindPythonGeneration(id, "failed-python-generation")
        internals.ensureActivationLease(id)

        await manager.disablePlugin(id)

        expect(manager.hasUnresolvedActivationResources(id)).toBe(true)
        expect(internals.activationLeases.has(id)).toBe(true)
        expect(internals.runtimeCleanupFailures.get(id)).toEqual({
          runtime: "python",
          error: unloadError,
          runtimeGeneration: "failed-python-generation",
        })
        await expect(manager.getPluginLifecycleState(id)).resolves.toMatchObject({
          actual: "dirty",
          dirty: { runtime: "python", runtimeGeneration: "failed-python-generation" },
        })
        await expect(manager.recoverPluginRuntime(id)).resolves.toBe(false)
        expect(internals.pythonRuntimeGenerations.get(id)).toBe("failed-python-generation")
        await expect(manager.getPluginLifecycleState(id)).resolves.toMatchObject({
          actual: "dirty",
          dirty: { runtimeGeneration: "failed-python-generation" },
        })
        stopped = true
        await expect(manager.recoverPluginRuntime(id)).resolves.toBe(true)
        expect(internals.pythonRuntimeGenerations.has(id)).toBe(false)
        expect(internals.activationLeases.has(id)).toBe(false)
        expect(internals.runtimeCleanupFailures.has(id)).toBe(false)
        expect(manager.hasUnresolvedActivationResources(id)).toBe(false)
        expect(mockInvoke).toHaveBeenCalledWith("plugin_python_unload", {
          pluginId: id,
          generation: "failed-python-generation",
        })
      }
    )

    it("treats a retained Python generation as unresolved before cleanup fails (B11)", () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      ;(
        manager as unknown as { bindPythonGeneration: (id: string, generation: string) => void }
      ).bindPythonGeneration("retained-python", "retained-generation")
      expect(manager.hasUnresolvedActivationResources("retained-python")).toBe(true)
    })

    it("retires a retained Python generation when its host confirms it is already absent (B11)", async () => {
      const id = "python-already-stopped"
      mockGetState.mockReturnValue({
        plugins: { [id]: createTypedPlugin(id, "python", "enabled") },
        disablePlugin: jest.fn(async () => undefined),
      })
      mockInvoke.mockImplementation(async (command) => {
        if (command === "plugin_python_unload") throw new Error("Runtime already stopped")
        return command === "plugin_python_get_info" ? null : undefined
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      const internals = manager as unknown as {
        bindPythonGeneration: (id: string, generation: string) => void
        pythonRuntimeGenerations: Map<string, string>
      }
      internals.bindPythonGeneration(id, "stopped-python-generation")

      await manager.disablePlugin(id)
      await expect(manager.recoverPluginRuntime(id)).resolves.toBe(true)

      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_get_info", {
        pluginId: id,
        generation: "stopped-python-generation",
      })
      expect(internals.pythonRuntimeGenerations.has(id)).toBe(false)
      expect(manager.hasUnresolvedActivationResources(id)).toBe(false)
    })

    it("does not mark Python cleanup dirty on hosts where no runtime was loaded (B11)", async () => {
      const id = "python-without-native-host"
      const plugin = createTypedPlugin(id, "python", "enabled")
      mockCanUseTauriInvoke.mockReturnValue(false)
      mockGetState.mockReturnValue({
        plugins: { [id]: plugin },
        disablePlugin: jest.fn(async () => undefined),
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.disablePlugin(id)
      expect(manager.hasUnresolvedActivationResources(id)).toBe(false)
      await expect(manager.getPluginLifecycleState(id)).resolves.toMatchObject({
        actual: "inactive",
      })
      expect(getPluginPointDiagnostics(id)).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ pointId: "manager.deactivatePluginRuntime.python.unload" }),
        ])
      )
    })

    it("keeps a desktop Python plugin clean when no runtime generation was ever bound (B11)", async () => {
      const id = "python-load-never-bound"
      const plugin = createTypedPlugin(id, "python", "enabled")
      mockCanUseTauriInvoke.mockReturnValue(true)
      mockGetState.mockReturnValue({
        plugins: { [id]: plugin },
        disablePlugin: jest.fn(async () => undefined),
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await manager.disablePlugin(id)
      expect(manager.hasUnresolvedActivationResources(id)).toBe(false)
      await expect(manager.getPluginLifecycleState(id)).resolves.toMatchObject({
        actual: "inactive",
      })
      expect(getPluginPointDiagnostics(id)).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ pointId: "manager.deactivatePluginRuntime.python.unload" }),
        ])
      )
    })

    it("initializes and subscribes through the service transport in the headless brain", async () => {
      ;(globalThis as Record<string, unknown>).__COGNIA_HEADLESS__ = true
      const unsubscribe = jest.fn()
      const hostSubscriber = jest.fn(() => unsubscribe)
      const hostInvoker = jest.fn(async (cmd: string) => {
        if (cmd === "plugin_python_runtime_info") {
          return {
            available: true,
            version: "3.12.4",
            plugin_count: 0,
            total_calls: 0,
            total_execution_time_ms: 0,
            failed_calls: 0,
          }
        }
        return undefined
      })

      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        enablePython: true,
        nodeHostInvoker: hostInvoker as never,
        nodeHostSubscriber: hostSubscriber,
      })
      // The loader hands it to Node plugins, whose idle sleep depends on it.
      expect(manager).toHaveProperty("loader.nodeHostSubscriber", hostSubscriber)
      await (
        manager as unknown as { initializePythonRuntime: () => Promise<void> }
      ).initializePythonRuntime()

      expect(hostInvoker).toHaveBeenCalledWith("plugin_python_initialize", {
        pythonPath: undefined,
      })
      expect(hostInvoker).toHaveBeenCalledWith("plugin_python_runtime_info", {})
      expect(hostSubscriber).toHaveBeenCalledWith("plugin:python", expect.any(Function))
      expect(mockInvoke).not.toHaveBeenCalled()
      await (
        manager as unknown as { pythonEventsUnlisten: (() => void) | null }
      ).pythonEventsUnlisten?.()
      expect(unsubscribe).toHaveBeenCalledTimes(1)
    })

    it("routes the guided uv install to the native host", async () => {
      // The command has existed since ADR-0145 but had no TS caller until the
      // host-settings card offered it; pin the name so a rename cannot quietly
      // strand the offer again.
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_install_uv") return "uv 0.5.0"
        return undefined
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })

      await expect(manager.installUv()).resolves.toBe("uv 0.5.0")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_install_uv", {})
    })

    it("initializePythonRuntime warns (not errors) when the backend reports unavailable", async () => {
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_runtime_info") {
          return {
            available: false,
            version: null,
            plugin_count: 0,
            total_calls: 0,
            total_execution_time_ms: 0,
            failed_calls: 0,
          }
        }
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await (
        manager as unknown as { initializePythonRuntime: () => Promise<void> }
      ).initializePythonRuntime()

      expect(mockInvoke).toHaveBeenCalledWith("plugin_python_initialize", {
        pythonPath: undefined,
      })
      // available:false must not record a python version.
      expect(
        (manager as unknown as { compatibilityRuntime: { pythonVersion?: string } })
          .compatibilityRuntime.pythonVersion
      ).toBeUndefined()
    })

    it("initializePythonRuntime records the interpreter version when available", async () => {
      mockInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "plugin_python_runtime_info") {
          return {
            available: true,
            version: "3.12.4",
            plugin_count: 0,
            total_calls: 0,
            total_execution_time_ms: 0,
            failed_calls: 0,
          }
        }
        return undefined
      })

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await (
        manager as unknown as { initializePythonRuntime: () => Promise<void> }
      ).initializePythonRuntime()

      expect(
        (manager as unknown as { compatibilityRuntime: { pythonVersion?: string } })
          .compatibilityRuntime.pythonVersion
      ).toBe("3.12.4")
    })

    it("initializePythonRuntime swallows backend failures and continues", async () => {
      mockInvoke.mockRejectedValue(new Error("command plugin_python_initialize not found"))

      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      await expect(
        (
          manager as unknown as { initializePythonRuntime: () => Promise<void> }
        ).initializePythonRuntime()
      ).resolves.toBeUndefined()
    })
  })

  describe("runtime service lifecycle", () => {
    const createServicePlugin = (
      id: string,
      manifestPatch: Partial<PluginManifest> = {}
    ): Plugin => ({
      manifest: { ...createManifest(id), ...manifestPatch },
      status: "installed",
      source: "builtin",
      path: `builtin://${id}`,
      config: {},
    })

    const createServiceStore = (plugins: Plugin[]) => {
      const store = {
        plugins: Object.fromEntries(
          plugins.map((plugin) => [plugin.manifest.id, plugin])
        ) as Record<string, Plugin>,
        loadPlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "loaded" }
        }),
        enablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "enabled" }
        }),
        disablePlugin: jest.fn(async (pluginId: string) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status: "disabled" }
        }),
        setPluginStatus: jest.fn((pluginId: string, status: Plugin["status"]) => {
          store.plugins[pluginId] = { ...store.plugins[pluginId], status }
        }),
        setPluginError: jest.fn(),
        registerPluginHooks: jest.fn(),
        registerPluginTool: jest.fn(),
      }
      return store
    }

    it.each(["mobile", "browser", "tauri", "headless"] as const)(
      "clears local grants and only updates a native owner's ledger on %s unload",
      async (runtimeProfile) => {
        const native = runtimeProfile === "tauri"
        mockCanUseTauriInvoke.mockReturnValue(native)
        mockInvoke.mockImplementation(async (command) =>
          command === "plugin_permission_list" ? ["filesystem:read"] : undefined
        )
        mockTransportCall.mockImplementation(async (command) =>
          command === "plugin_permission_list"
            ? ["notification", { permission: "clipboard:read" }]
            : undefined
        )
        const invoker = jest.fn(async (command: string) =>
          command === "plugin_permission_list" ? [{ permission: "notification" }] : undefined
        )
        const id = "grant-owner"
        const plugin = createServicePlugin(id, { permissions: ["clipboard:read"] })
        plugin.status = "enabled"
        const base = createServiceStore([plugin])
        const store = {
          ...base,
          unloadPlugin: jest.fn(async () => base.setPluginStatus(id, "installed")),
          unregisterPluginTool: jest.fn(),
          unregisterPluginComponent: jest.fn(),
          unregisterPluginMode: jest.fn(),
          unregisterPluginCommand: jest.fn(),
        }
        mockGetState.mockReturnValue(store)
        const manager = new PluginManager({
          pluginDirectory: "/plugins",
          runtimeProfile,
          nodeHostInvoker: runtimeProfile === "headless" ? (invoker as never) : undefined,
        })
        await manager.unloadPlugin(id, { temporary: true })

        expect(mockGuard.revokeAll).toHaveBeenCalledWith(id)
        expect(store.plugins[id].status).toBe("installed")
        const permission = { pluginId: id, permission: "clipboard:read" }
        if (native) {
          expect(mockTransportCall).toHaveBeenCalledWith("plugin_permission_revoke", permission)
          expect(mockTransportCall).toHaveBeenCalledWith("plugin_permission_revoke", {
            pluginId: id,
            permission: "notification",
          })
          expect(mockTransportCall).not.toHaveBeenCalledWith("plugin_permission_revoke", {
            pluginId: id,
            permission: "filesystem:read",
          })
          expect(mockInvoke).toHaveBeenCalledWith("plugin_set_status", {
            pluginId: id,
            status: "installed",
          })
        } else {
          expect(mockTransportCall).not.toHaveBeenCalledWith(
            "plugin_permission_list",
            expect.anything()
          )
          expect(mockTransportCall).not.toHaveBeenCalledWith(
            "plugin_permission_revoke",
            expect.anything()
          )
          expect(mockInvoke).not.toHaveBeenCalledWith("plugin_permission_list", expect.anything())
          expect(mockInvoke).not.toHaveBeenCalledWith("plugin_set_status", expect.anything())
          if (runtimeProfile === "headless") {
            expect(invoker).toHaveBeenCalledWith("plugin_set_status", {
              pluginId: id,
              status: "installed",
            })
            expect(invoker).toHaveBeenCalledWith("plugin_permission_revoke", permission)
            expect(invoker).toHaveBeenCalledWith("plugin_permission_revoke", {
              pluginId: id,
              permission: "notification",
            })
          }
        }
      }
    )

    it.each(["fresh", "unknown", "known"] as const)(
      "baselines migration history through the manager (%s)",
      async (mode) => {
        const id = "baseline-fixture"
        const dexie = {
          tables: [{ name: "items", schema: "id" }],
          migrations: [
            { toVersion: 2, upgrade: "v2" },
            { toVersion: 3, upgrade: "v3" },
          ],
        }
        const plugin = createServicePlugin(id, {
          version: "3.0.0",
          dexie,
        })
        const store = {
          ...createServiceStore([plugin]),
          unloadPlugin: jest.fn(async () => {
            store.plugins[id].status = "installed"
          }),
        }
        mockGetState.mockReturnValue(store)
        const { CogniaDB } = jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema")
        const {
          getPluginDbSync,
          readAuthoritativePluginMeta,
          deleteDedicatedPluginDb,
          closeAllPluginDbsForMain,
        } = jest.requireActual<typeof import("@/lib/plugin/dexie/plugin-db-manager")>(
          "@/lib/plugin/dexie/plugin-db-manager"
        )
        const db = new CogniaDB(`manager-baseline-${crypto.randomUUID()}`)
        const dbMock = jest.requireMock("@/lib/db/schema").getDb as jest.Mock
        dbMock.mockReturnValue(db)
        const bridge = jest.requireMock("@/lib/plugin/dexie/bridge")
        const actualBridge = jest.requireActual<typeof import("@/lib/plugin/dexie/bridge")>(
          "@/lib/plugin/dexie/bridge"
        )
        bridge.applyPluginTables.mockImplementation(actualBridge.applyPluginTables)
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const loader = (manager as unknown as { loader: import("./loader").PluginLoader }).loader
        const v2 = jest.fn(async () => {
          throw new Error("Historical migration replayed")
        })
        const v3 = jest.fn(async (tx: Transaction) => {
          await tx.table(`${id}:items`).update(1, { shape: "v3" })
        })
        const activate = jest.fn()
        jest.spyOn(loader, "load").mockImplementation(async (current) => {
          const definition = { manifest: current.manifest, activate }
          loader.restoreModule(id, definition, { v2, v3 })
          return definition
        })
        try {
          if (mode !== "fresh") {
            await actualBridge.applyPluginTables(db, id, dexie)
            await getPluginDbSync(db.name, id).table(`${id}:items`).put({ id: 1, shape: "v2" })
          }
          // Every row read sees it: the load also reads the row for the
          // plugin's config and overrides before the migration baseline.
          if (mode === "known")
            (getPlugin as jest.Mock).mockResolvedValue({ lastActivatedVersion: "2.0.0" })
          await manager.enablePlugin(id)
          expect(v2).not.toHaveBeenCalled()
          expect(v3).toHaveBeenCalledTimes(mode === "known" ? 1 : 0)
          expect(activate).toHaveBeenCalledTimes(1)
          expect((await readAuthoritativePluginMeta(db, id))?.appliedMigrationVersion).toBe(3)
        } finally {
          await manager.unloadPlugin(id).catch(() => undefined)
          dbMock.mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
          bridge.applyPluginTables.mockImplementation(async () => undefined)
          closeAllPluginDbsForMain(db.name)
          await deleteDedicatedPluginDb(db.name, id)
          await db.delete()
        }
      }
    )

    it.each([false, true])(
      "runs update migrations transactionally before activation (failure=%s)",
      async (failMigration) => {
        const plugin = createServicePlugin("migration-fixture", {
          version: "1.0.0",
          dexie: { tables: [{ name: "items", schema: "id, legacy" }] },
        })
        const id = plugin.manifest.id
        const store = {
          ...createServiceStore([plugin]),
          unloadPlugin: jest.fn(async () => {
            store.plugins[id].status = "installed"
          }),
        }
        mockGetState.mockReturnValue(store)
        const { CogniaDB } = jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema")
        const {
          getPluginDbSync,
          readAuthoritativePluginMeta,
          deleteDedicatedPluginDb,
          closeAllPluginDbsForMain,
        } = jest.requireActual<typeof import("@/lib/plugin/dexie/plugin-db-manager")>(
          "@/lib/plugin/dexie/plugin-db-manager"
        )
        const db = new CogniaDB(`manager-migration-${crypto.randomUUID()}`)
        const dbMock = jest.requireMock("@/lib/db/schema").getDb as jest.Mock
        dbMock.mockReturnValue(db)
        const bridge = jest.requireMock("@/lib/plugin/dexie/bridge")
        bridge.applyPluginTables.mockImplementation(
          jest.requireActual("@/lib/plugin/dexie/bridge").applyPluginTables
        )
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const loader = (manager as unknown as { loader: import("./loader").PluginLoader }).loader
        const activationVersions: string[] = []
        const order: number[] = []
        const backfill = jest.fn(async (tx: Transaction) => {
          order.push(2)
          await tx.table(`${id}:items`).update(1, { indexed: "backfilled" })
        })
        const finish = jest.fn(async () => {
          order.push(3)
          if (failMigration) throw new Error("backfill failed")
        })
        jest.spyOn(loader, "load").mockImplementation(async (current) => {
          const definition = {
            manifest: current.manifest,
            activate: () => {
              activationVersions.push(current.manifest.version)
            },
          }
          loader.restoreModule(id, definition, { backfill, finish })
          return definition
        })
        try {
          await manager.enablePlugin(id)
          await getPluginDbSync(db.name, id).table(`${id}:items`).put({ id: 1, legacy: "old" })
          await manager.unloadPlugin(id)
          store.plugins[id] = {
            ...store.plugins[id],
            status: "installed",
            manifest: {
              ...plugin.manifest,
              version: "3.0.0",
              dexie: {
                tables: [{ name: "items", schema: "id, indexed" }],
                migrations: [
                  { toVersion: 3, upgrade: "finish" },
                  { toVersion: 2, upgrade: "backfill" },
                ],
              },
            },
          }
          if (failMigration) {
            await expect(manager.enablePlugin(id)).rejects.toThrow("backfill failed")
            expect(activationVersions).toEqual(["1.0.0"])
            expect(store.plugins[id].status).toBe("error")
            expect(await getPluginDbSync(db.name, id).table(`${id}:items`).get(1)).toEqual({
              id: 1,
              legacy: "old",
            })
            expect((await readAuthoritativePluginMeta(db, id))?.appliedMigrationVersion).toBe(1)
            finish.mockImplementation(async () => {
              order.push(3)
            })
            await manager.enablePlugin(id)
            expect(activationVersions).toEqual(["1.0.0", "3.0.0"])
            expect(await getPluginDbSync(db.name, id).table(`${id}:items`).get(1)).toMatchObject({
              indexed: "backfilled",
            })
            expect((await readAuthoritativePluginMeta(db, id))?.appliedMigrationVersion).toBe(3)
          } else {
            await manager.enablePlugin(id)
            expect(activationVersions).toEqual(["1.0.0", "3.0.0"])
            expect(
              await getPluginDbSync(db.name, id)
                .table(`${id}:items`)
                .where("indexed")
                .equals("backfilled")
                .count()
            ).toBe(1)
            expect(
              getPluginDbSync(db.name, id)
                .table(`${id}:items`)
                .schema.indexes.map((index) => index.name)
            ).toEqual(["indexed"])
            await manager.unloadPlugin(id)
            store.plugins[id].status = "installed"
            await manager.enablePlugin(id)
            expect(backfill).toHaveBeenCalledTimes(1)
            expect(finish).toHaveBeenCalledTimes(1)
            expect((await readAuthoritativePluginMeta(db, id))?.appliedMigrationVersion).toBe(3)
          }
          expect(order).toEqual(failMigration ? [2, 3, 2, 3] : [2, 3])
        } finally {
          await manager.unloadPlugin(id).catch(() => undefined)
          dbMock.mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
          bridge.applyPluginTables.mockImplementation(async () => undefined)
          closeAllPluginDbsForMain(db.name)
          await deleteDedicatedPluginDb(db.name, id)
          await db.delete()
        }
      }
    )

    it.each([true, false])(
      "review regression: refuses v1 after v2 migration commits and activation fails (dexie=%s)",
      async (keepDexie) => {
        const plugin = createServicePlugin("failed-migration-activation", {
          version: "1.0.0",
          dexie: { tables: [{ name: "items", schema: "id" }] },
        })
        const id = plugin.manifest.id
        const store = {
          ...createServiceStore([plugin]),
          unloadPlugin: jest.fn(async () => {
            store.plugins[id].status = "installed"
          }),
        }
        mockGetState.mockReturnValue(store)
        const { CogniaDB } = jest.requireActual<typeof import("@/lib/db/schema")>("@/lib/db/schema")
        const {
          getPluginDbSync,
          readAuthoritativePluginMeta,
          deleteDedicatedPluginDb,
          closeAllPluginDbsForMain,
        } = jest.requireActual<typeof import("@/lib/plugin/dexie/plugin-db-manager")>(
          "@/lib/plugin/dexie/plugin-db-manager"
        )
        const db = new CogniaDB(`manager-rollback-${crypto.randomUUID()}`)
        const dbMock = jest.requireMock("@/lib/db/schema").getDb as jest.Mock
        dbMock.mockReturnValue(db)
        const bridge = jest.requireMock("@/lib/plugin/dexie/bridge")
        bridge.applyPluginTables.mockImplementation(
          jest.requireActual("@/lib/plugin/dexie/bridge").applyPluginTables
        )
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const loader = (manager as unknown as { loader: import("./loader").PluginLoader }).loader
        const activations: string[] = []
        const upgrade = jest.fn(async (tx: Transaction) => {
          await tx.table(`${id}:items`).update(1, { shape: "v2" })
        })
        jest.spyOn(loader, "load").mockImplementation(async (current) => {
          const definition = {
            manifest: current.manifest,
            activate: () => {
              activations.push(current.manifest.version)
              if (current.manifest.version === "2.0.0") throw new Error("v2 activation failed")
            },
          }
          loader.restoreModule(id, definition, { upgrade })
          return definition
        })
        try {
          await manager.enablePlugin(id)
          await getPluginDbSync(db.name, id).table(`${id}:items`).put({ id: 1, shape: "v1" })
          await manager.unloadPlugin(id)
          store.plugins[id] = {
            ...store.plugins[id],
            status: "installed",
            manifest: {
              ...plugin.manifest,
              version: "2.0.0",
              dexie: {
                ...plugin.manifest.dexie!,
                migrations: [{ toVersion: 2, upgrade: "upgrade" }],
              },
            },
          }
          await expect(manager.enablePlugin(id)).rejects.toThrow("v2 activation failed")
          expect((await readAuthoritativePluginMeta(db, id))?.appliedMigrationVersion).toBe(2)
          await manager.unloadPlugin(id).catch(() => undefined)
          store.plugins[id] = {
            ...store.plugins[id],
            status: "installed",
            manifest: {
              ...plugin.manifest,
              dexie: keepDexie ? plugin.manifest.dexie : undefined,
            },
          }
          await expect(manager.enablePlugin(id)).rejects.toMatchObject({
            name: "PluginDataVersionError",
            message: expect.stringMatching(
              /data was migrated to v2.*update to v2 or later.*clear plugin data/i
            ),
          })
          expect(store.plugins[id].status).toBe("error")
          expect(activations).toEqual(["1.0.0", "2.0.0"])
          expect(await getPluginDbSync(db.name, id).table(`${id}:items`).get(1)).toMatchObject({
            shape: "v2",
          })
        } finally {
          await manager.unloadPlugin(id).catch(() => undefined)
          dbMock.mockImplementation(jest.requireActual("@/lib/db/schema").getDb)
          bridge.applyPluginTables.mockImplementation(async () => undefined)
          closeAllPluginDbsForMain(db.name)
          await deleteDedicatedPluginDb(db.name, id)
          await db.delete()
        }
      }
    )

    function waitingFixture(plugins: Plugin[]) {
      const store = createServiceStore(plugins)
      mockGetState.mockReturnValue(store)
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter,
        lifecycleFeatures: { runtimeServices: true },
        serviceRegistry: new PluginServiceRegistry(),
      })
      const internals = manager as unknown as {
        loader: { load: jest.Mock; isLoaded: (pluginId: string) => boolean; unload: jest.Mock }
        registerPluginContributions: jest.Mock
        unregisterPluginContributions: jest.Mock
      }
      internals.loader.load = jest.fn(async (plugin: Plugin) => ({
        manifest: plugin.manifest,
        activate: jest.fn(),
      }))
      internals.loader.isLoaded = () => false
      internals.loader.unload = jest.fn(async () => undefined)
      internals.registerPluginContributions = jest.fn(async () => undefined)
      internals.unregisterPluginContributions = jest.fn(async () => undefined)
      return { store, manager, lifecycleStateAdapter, internals }
    }

    it.each(["headless-reconcile", "transactional-update", "rollback", "cli-update"])(
      "preserves a disabled dependency when restoring via %s",
      async (reason) => {
        const { manager, lifecycleStateAdapter, store } = waitingFixture([
          createServicePlugin("app", { dependencies: { leaf: "*" } }),
          createServicePlugin("leaf"),
        ])
        await lifecycleStateAdapter.write("leaf", 0, { intent: "disabled" })
        await manager.enablePlugin("app", reason)
        expect((await manager.getPluginLifecycleState("leaf")).intent).toBe("disabled")
        expect(store.enablePlugin).not.toHaveBeenCalled()
      }
    )

    it.each(["enable", "resume"] as const)(
      "retires %s during contribution registration without publishing the provider",
      async (operation) => {
        const id = "retiring-provider"
        const plugin = createServicePlugin(id, {
          providesServices: { demo: "1.0.0" },
          runtimeCompatibility: { browser: { availability: "supported" } },
        })
        if (operation === "resume") plugin.status = "suspended"
        const store = createServiceStore([plugin])
        mockGetState.mockReturnValue(store)
        const manager = new PluginManager({
          pluginDirectory: "",
          runtimeProfile: "browser",
          lifecycleFeatures: { runtimeServices: true },
          serviceRegistry: new PluginServiceRegistry(),
        })
        const internals = manager as unknown as {
          loader: import("./loader").PluginLoader
          registerPluginContributions(id: string): Promise<void>
          finishScheduleActivation(id: string): Promise<void>
        }
        jest.spyOn(internals.loader, "load").mockResolvedValue({
          manifest: plugin.manifest,
          activate: jest.fn(),
        })
        store.enablePlugin.mockResolvedValue(undefined)
        Object.assign(store, { unloadPlugin: jest.fn() })
        const states: string[] = []
        const off = manager.subscribePluginServices((services) => {
          for (const service of services) {
            if (service.providerPluginId === id) states.push(service.status)
          }
        })
        const schedule = jest.spyOn(internals, "finishScheduleActivation")
        jest.spyOn(internals, "registerPluginContributions").mockImplementationOnce(async () => {
          manager.cancelBoot()
        })
        try {
          if (operation === "enable") await manager.enablePlugin(id)
          else await manager.resumePlugin(id)
          expect(internals.registerPluginContributions).toHaveBeenCalledWith(id)
          expect(states).toContain("starting")
          expect(states).not.toContain("available")
          expect(schedule).not.toHaveBeenCalled()
          expect(store.setPluginStatus).not.toHaveBeenCalledWith(id, "enabled")
        } finally {
          off()
          await manager.unloadPlugin(id, { temporary: true })
          await manager.dispose()
        }
      }
    )

    it("respects lazy and loaded-only consumers through service loss and restoration", async () => {
      const { manager, store, internals } = waitingFixture([
        createServicePlugin("provider", { providesServices: { demo: "1.0.0" } }),
        createServicePlugin("lazy", {
          requiresServices: { demo: "*" },
          activationEvents: ["onCommand:later"],
        }),
        createServicePlugin("loaded", { requiresServices: { demo: "*" } }),
      ])
      Object.assign(store, {
        unloadPlugin: async (id: string) => store.setPluginStatus(id, "installed"),
      })
      internals.unregisterPluginContributions.mockImplementation(async (id: string) => {
        await manager.getPluginDisposableScope(id).dispose()
      })
      await manager.enablePlugin("provider")
      await manager.loadPlugin("loaded")
      await manager.disablePlugin("provider")
      expect((await manager.getPluginLifecycleState("lazy")).actual).toBe("inactive")
      expect(store.plugins.loaded.status).toBe("installed")
      await manager.enablePlugin("provider")
      expect(store.plugins.lazy.status).toBe("installed")
      expect(store.plugins.loaded.status).toBe("loaded")
    })

    it("selects a compatible project provider and its declared library for a session", async () => {
      const store = createServiceStore([
        createServicePlugin("project", {
          library: {
            modules: {
              files: {
                description: "Browse",
                entry: "files.js",
                risk: "read",
                requiredPermissions: [],
              },
            },
          },
        }),
        createServicePlugin("consumer", { requiresServices: { "workspace.backend": "^1.0.0" } }),
      ])
      mockGetState.mockReturnValue(store)
      const registry = new PluginServiceRegistry()
      registry.beginProvider("global", 1, { "workspace.backend": "1.1.0" })
      registry.publishProvider("global", 1)
      registry.beginProvider("project", 2, { "workspace.backend": "1.2.0" }, "project:p")
      registry.publishProvider("project", 2)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true, scopedRealms: true },
        serviceRegistry: registry,
        serviceRealm: { realmId: "session:s", projectId: "p" },
      })
      try {
        expect(
          manager.createPluginServicesAPI("consumer").getProvider("workspace.backend")
        ).toMatchObject({
          pluginId: "project",
          generation: 2,
          moduleNames: ["files"],
        })
        expect(manager.getPluginDisposableScope("consumer").realmId).toBe("session:s")
      } finally {
        manager.dispose()
      }
    })

    it("discovers the active service's RPC modes and forgets withdrawn providers", async () => {
      const { PermissionGuard } = jest.requireActual<
        typeof import("@/lib/plugin/security/permission-guard")
      >("@/lib/plugin/security/permission-guard")
      const guard = new PermissionGuard({ confirmDangerousByDefault: false })
      ;(getPermissionGuard as jest.Mock).mockReturnValue(guard)
      const writer = createServicePlugin("writer", {
        providesServices: { demo: "1.2.0" },
        permissions: ["ipc:expose"],
        library: {
          rpc: {
            read: {
              description: "Read",
              inputSchema: { type: "array" },
              outputSchema: { type: "number" },
              risk: "read",
              requiredPermissions: [],
            },
          },
        },
      })
      writer.status = "enabled"
      const store = createServiceStore([
        createServicePlugin("reader", { optionalServices: { demo: "^1.0.0" } }),
        writer,
      ])
      mockGetState.mockReturnValue(store)
      const serviceRegistry = new PluginServiceRegistry()
      const manager = new PluginManager({ pluginDirectory: "/plugins", serviceRegistry })
      const ipc = getPluginIPC()
      try {
        const api = manager.createPluginServicesAPI("reader")
        expect(() => api.describeExposedMethods("demo")).toThrow(/ipc:call/)
        initializePluginPermissions("reader", ["ipc:call"])
        guard.registerPlugin("reader", ["ipc:call"])
        guard.registerPlugin("writer", ["ipc:expose"])
        expect(api.describeExposedMethods("demo")).toEqual([])
        expect(() => api.describeExposedMethods("other")).toThrow(/has not declared/)
        serviceRegistry.beginProvider("writer", 1, writer.manifest.providesServices)
        serviceRegistry.publishProvider("writer", 1)
        ipc.registerPlugin("writer", writer.manifest.permissions, writer.manifest)
        ipc.expose("writer", { read: () => 42, hidden: { handler: () => 0, allowedCallers: [] } })
        ipc.exposeStream("writer", {
          watch: async function* () {
            yield 42
          },
        })
        ipc.completeLibraryActivation("writer")
        expect(ipc.getExposedMethods("writer", "reader")).toEqual(["watch"])
        expect(api.describeExposedMethods("demo")).toMatchObject([
          { name: "read", library: { outputSchema: { type: "number" } } },
          { name: "watch", streaming: true },
        ])
        serviceRegistry.removeProvider("writer", 1)
        expect(api.describeExposedMethods("demo")).toEqual([])
        await manager.getPluginDisposableScope("reader").dispose()
        expect(() => api.describeExposedMethods("demo")).toThrow(/activation has ended/)
      } finally {
        ipc.unregisterPlugin("writer")
        revokePluginPermissions("reader")
        manager.dispose()
      }
    })

    it("binds service calls to the original consumer activation", async () => {
      const { manager } = waitingFixture([createServicePlugin("consumer")])
      await manager.enablePlugin("consumer")
      const scope = manager.getPluginDisposableScope("consumer")
      const client = manager
        .createPluginServicesAPI("consumer")
        .createClient<{ read: () => string }>("demo")
      await scope.dispose()
      const internals = manager as unknown as { disposableScopes: Map<string, unknown> }
      internals.disposableScopes.delete("consumer")
      manager.getPluginDisposableScope("consumer")
      await expect(client.read()).rejects.toMatchObject({ code: "disposed" })
    })

    it("uses the declared range for discovery and independent optional subscriptions", async () => {
      const { manager } = waitingFixture([
        createServicePlugin("consumer", { optionalServices: { demo: "^1.0.0" } }),
        createServicePlugin("provider", { providesServices: { demo: "2.0.0" } }),
      ])
      await manager.enablePlugin("provider")
      await manager.enablePlugin("consumer")
      const api = manager.createPluginServicesAPI("consumer")
      expect(api.isAvailable("demo")).toBe(false)
      expect(api.getProvider("demo")).toBeUndefined()
      const seen: string[] = []
      const subscribe = () =>
        api.onOptionalServiceChange("demo", ({ provider, lifecycle }) => {
          expect(provider).toBeUndefined()
          seen.push(lifecycle.token.scopeId)
        })
      const first = subscribe()
      const second = subscribe()
      await new Promise((resolve) => setTimeout(resolve, 0))
      await first()
      const third = subscribe()
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(new Set(seen).size).toBe(3)
      await second()
      await third()
    })

    it("signals a pending optional listener before joining it on unsubscribe", async () => {
      const { manager } = waitingFixture([
        createServicePlugin("listener", { optionalServices: { demo: "*" } }),
      ])
      await manager.enablePlugin("listener")
      const cleanup = jest.fn()
      const api = manager.createPluginServicesAPI("listener")
      const off = api.onOptionalServiceChange("demo", async ({ lifecycle }) => {
        await new Promise<void>((resolve) =>
          lifecycle.signal.addEventListener("abort", () => resolve(), { once: true })
        )
        return cleanup
      })
      await new Promise((resolve) => setTimeout(resolve, 0))
      await off()
      expect(cleanup).toHaveBeenCalledTimes(1)
    }, 1500)

    it("commits the provider before waking each matching waiter and isolates a failed consumer", async () => {
      const { manager, store, internals, lifecycleStateAdapter } = waitingFixture([
        createServicePlugin("producer", { providesServices: { service: "1.0.0" } }),
        createServicePlugin("broken", { requiresServices: { service: "*" } }),
        createServicePlugin("healthy", { requiresServices: { service: "*" } }),
        createServicePlugin("unrelated", { requiresServices: { other: "*" } }),
        createServicePlugin("idle"),
      ])
      for (const id of ["broken", "healthy", "unrelated"]) await manager.enablePlugin(id)
      const reads = jest.spyOn(lifecycleStateAdapter, "read")
      const providerCommitted: boolean[] = []
      internals.registerPluginContributions.mockImplementation(async (id: string) => {
        if (id === "producer") return
        providerCommitted.push(
          mockInvoke.mock.calls.some(
            ([command, payload]) =>
              command === "plugin_set_status" &&
              payload &&
              "pluginId" in payload &&
              payload.pluginId === "producer" &&
              "status" in payload &&
              payload.status === "enabled"
          )
        )
        if (id === "broken") throw new Error("consumer failed")
      })
      await expect(manager.enablePlugin("producer")).resolves.toBeUndefined()
      expect(providerCommitted).toEqual([true, true])
      expect(store.plugins.producer.status).toBe("enabled")
      expect(store.plugins.broken.status).toBe("error")
      expect(store.plugins.healthy.status).toBe("enabled")
      expect(reads).not.toHaveBeenCalledWith("unrelated")
      expect(reads).not.toHaveBeenCalledWith("idle")
    })

    it("does no lifecycle or backup reads for service-less publication", async () => {
      const { manager, lifecycleStateAdapter } = waitingFixture(
        Array.from({ length: 250 }, (_, i) => createServicePlugin(`plain-${i}`))
      )
      const internals = manager as unknown as {
        publishPluginServices(plugin: Plugin): Promise<void>
        activationLeases: Map<string, { generation: number }>
      }
      const reads = jest.spyOn(lifecycleStateAdapter, "read")
      const { getPluginBackupManager } = await import("../lifecycle/backup")
      const pending = jest.spyOn(getPluginBackupManager(), "getPendingUpdateRestore")
      try {
        for (let i = 0; i < 35; i++) {
          const plugin = createServicePlugin(`plain-${i}`)
          internals.activationLeases.set(plugin.manifest.id, { generation: 1 })
          await internals.publishPluginServices(plugin)
        }
        expect(reads).not.toHaveBeenCalled()
        expect(pending).not.toHaveBeenCalled()
      } finally {
        pending.mockRestore()
      }
    })

    it("observes publication during the consumer waiting write on the same activation event", async () => {
      const plugins = [
        createServicePlugin("consumer", {
          activationEvents: ["onTool:shared"],
          requiresServices: { shared: "*" },
        }),
        createServicePlugin("producer", {
          activationEvents: ["onTool:shared"],
          providesServices: { shared: "1.0.0" },
        }),
      ]
      for (const plugin of plugins) plugin.path = "/plugins/" + plugin.manifest.id
      const { manager, store, lifecycleStateAdapter } = waitingFixture(plugins)
      let startProvider!: () => void
      let releaseWrite!: () => void
      const writing = new Promise<void>((resolve) => {
        startProvider = resolve
      })
      const committed = new Promise<void>((resolve) => {
        releaseWrite = resolve
      })
      const write = lifecycleStateAdapter.write.bind(lifecycleStateAdapter)
      jest.spyOn(lifecycleStateAdapter, "write").mockImplementation(async (id, revision, patch) => {
        if (id === "consumer" && patch.actual === "waiting") {
          startProvider()
          await committed
        }
        return write(id, revision, patch)
      })
      const enable = manager.enablePlugin.bind(manager)
      jest.spyOn(manager, "enablePlugin").mockImplementation(async (id, reason, options) => {
        if (id === "producer") await writing
        try {
          await enable(id, reason, options)
        } finally {
          if (id === "producer") releaseWrite()
        }
      })
      await manager.handleActivationEvent("onTool:shared")
      expect(store.enablePlugin.mock.calls.map(([id]) => id)).toEqual(["producer", "consumer"])
      expect((await manager.getPluginLifecycleState("consumer")).actual).toBe("active")
    })

    it.each([false, true])(
      "does not wait back on an enabling ancestor (transitive=%s)",
      async (transitive) => {
        const { manager, store } = waitingFixture([
          createServicePlugin("producer"),
          createServicePlugin("ancestor", { dependencies: { producer: "*" } }),
          createServicePlugin("middle", { dependencies: { ancestor: "*" } }),
          createServicePlugin("consumer", {
            dependencies: {
              producer: "*",
              [transitive ? "middle" : "ancestor"]: "*",
            },
          }),
        ])
        const internal = manager as unknown as {
          setActualState(id: string, state: "waiting"): Promise<unknown>
        }
        await internal.setActualState("consumer", "waiting")
        await manager.enablePlugin("ancestor")
        expect(store.enablePlugin.mock.calls.map(([id]) => id)).toEqual(
          transitive
            ? ["producer", "ancestor", "middle", "consumer"]
            : ["producer", "ancestor", "consumer"]
        )
      },
      2000
    )

    describe("an idle service provider (I09)", () => {
      // A provider that fails here must not keep later ones of that name from loading.
      afterEach(() => __resetRegistryForTesting())

      const idleProvider = (extra: Partial<PluginManifest> = {}) => {
        const plugin = createServicePlugin("provider", {
          idleSuspend: true,
          providesServices: { shared: "1.0.0" },
          ...extra,
        })
        plugin.lastUsedAt = 1
        return plugin
      }
      const idleFixture = (plugins: Plugin[]) => {
        const fixture = waitingFixture(plugins)
        Object.assign(fixture.store, {
          // As the real store does: an errored plugin is no longer "suspended".
          setPluginError: jest.fn((id: string, error: string | null) => {
            if (error !== null) fixture.store.setPluginStatus(id, "error")
          }),
          unloadPlugin: async (id: string) => fixture.store.setPluginStatus(id, "installed"),
        })
        fixture.internals.unregisterPluginContributions = jest.fn(async (id: string) => {
          await fixture.manager.getPluginDisposableScope(id).dispose()
        })
        return fixture
      }
      const consumer = (id = "consumer") =>
        createServicePlugin(id, { requiresServices: { shared: "^1.0.0" } })

      it("stays up while a running plugin needs it, and goes idle once none does", async () => {
        const { manager, store } = idleFixture([idleProvider(), consumer()])
        await manager.enablePlugin("provider")
        await manager.enablePlugin("consumer")
        await expect(manager.suspendIdlePlugins()).resolves.toEqual([])
        expect(store.plugins.provider.status).toBe("enabled")
        expect(store.plugins.consumer.status).toBe("enabled")

        // A suspended consumer resumes on its own event and needs the service then.
        await manager.suspendPlugin("consumer")
        await expect(manager.suspendIdlePlugins()).resolves.toEqual([])

        await manager.setPluginIntent("consumer", "disabled")
        await expect(manager.suspendIdlePlugins()).resolves.toEqual(["provider"])
        expect(store.plugins.provider.status).toBe("suspended")
      })

      it("is suspended when another provider serves its consumers, which keep running", async () => {
        const { manager, store } = idleFixture([idleProvider(), consumer()])
        const registry = (manager as unknown as { serviceRegistry: PluginServiceRegistry })
          .serviceRegistry
        await manager.enablePlugin("provider")
        await manager.enablePlugin("consumer")
        registry.registerHostProvider("backup", { shared: "1.2.0" })
        await expect(manager.suspendIdlePlugins()).resolves.toEqual(["provider"])
        expect(store.plugins.consumer.status).toBe("enabled")
      })

      it("is woken once by a plugin that starts while it is suspended", async () => {
        const { manager, store, internals } = idleFixture([
          idleProvider(),
          consumer("first"),
          consumer("second"),
        ])
        await manager.enablePlugin("provider")
        await expect(manager.suspendIdlePlugins()).resolves.toEqual(["provider"])
        internals.loader.load.mockClear()
        await manager.enablePlugin("first")
        await manager.enablePlugin("second")
        const loaded = internals.loader.load.mock.calls.map(
          ([plugin]) => (plugin as Plugin).manifest.id
        )
        expect(loaded.sort()).toEqual(["first", "provider", "second"])
        for (const id of ["provider", "first", "second"])
          expect(store.plugins[id].status).toBe("enabled")
      })

      it("is woken for a plugin that started while it was being suspended", async () => {
        const { manager, store } = idleFixture([idleProvider(), consumer()])
        await manager.enablePlugin("provider")
        const suspend = manager.suspendPlugin.bind(manager)
        jest.spyOn(manager, "suspendPlugin").mockImplementationOnce(async (id, reason) => {
          await suspend(id, reason)
          // The consumer looked for the service before the provider could be woken.
          const wake = jest
            .spyOn(
              manager as unknown as { wakeServiceProviders: () => Promise<void> },
              "wakeServiceProviders"
            )
            .mockResolvedValueOnce(undefined)
          await manager.enablePlugin("consumer")
          expect(store.plugins.consumer.status).not.toBe("enabled")
          wake.mockRestore()
        })
        await manager.suspendIdlePlugins()
        expect(store.plugins.provider.status).toBe("enabled")
        expect(store.plugins.consumer.status).toBe("enabled")
      })

      it("is not woken against the person's decision, and one that fails leaves its consumer waiting", async () => {
        const { manager, store, internals } = idleFixture([idleProvider(), consumer()])
        await manager.enablePlugin("provider")
        await manager.enablePlugin("consumer")
        // Switching the provider off still parks what needs it.
        await manager.setPluginIntent("provider", "disabled")
        expect((await manager.getPluginLifecycleState("consumer")).actual).toBe("waiting")
        await manager.suspendIdlePlugins()
        expect(store.plugins.provider.status).not.toBe("enabled")

        await manager.setPluginIntent("consumer", "disabled")
        await manager.setPluginIntent("provider", "enabled")
        await expect(manager.suspendIdlePlugins()).resolves.toEqual(["provider"])
        internals.loader.load.mockRejectedValue(new Error("broken build"))
        const wake = jest.spyOn(manager, "resumePlugin")
        await manager.setPluginIntent("consumer", "enabled")
        // The next sweeps leave a provider that failed alone.
        await manager.suspendIdlePlugins()
        expect(wake).toHaveBeenCalledTimes(1)
        expect(store.setPluginError).toHaveBeenCalledWith(
          "provider",
          expect.stringContaining("broken build")
        )
        expect((await manager.getPluginLifecycleState("consumer")).actual).toBe("waiting")
      })
    })

    it("allows a waiting consumer to query the committed provider from its enable hook", async () => {
      const provider = createServicePlugin("producer", {
        activationEvents: ["onTool:shared"],
        providesServices: { shared: "1.0.0" },
      })
      provider.path = "/plugins/producer"
      const { manager, store } = waitingFixture([
        provider,
        createServicePlugin("consumer", { requiresServices: { shared: "*" } }),
      ])
      await manager.enablePlugin("consumer")
      let observed = false
      const hook = jest
        .spyOn(getPluginLifecycleHooks(), "dispatchOnEnable")
        .mockImplementation(async (id) => {
          if (id !== "consumer") return
          await manager.handleActivationEvent("onTool:shared", {
            initiatorPluginId: id,
            targetPluginId: "producer",
          })
          observed = true
        })
      try {
        await manager.handleActivationEvent("onTool:shared")
        expect(observed).toBe(true)
        expect(store.plugins.consumer.status).toBe("enabled")
      } finally {
        hook.mockRestore()
      }
    }, 2000)

    it("does not retry an unresolved service cycle even with an available service", async () => {
      const { manager, lifecycleStateAdapter } = waitingFixture([
        createServicePlugin("cycle", {
          requiresServices: { self: "*" },
          providesServices: { self: "1.0.0" },
        }),
      ])
      const internal = manager as unknown as { serviceRegistry: PluginServiceRegistry }
      internal.serviceRegistry.beginProvider("external", 1, { self: "1.0.0" })
      internal.serviceRegistry.publishProvider("external", 1)
      const writes = jest.spyOn(lifecycleStateAdapter, "write")
      try {
        await manager.enablePlugin("cycle")
        expect(writes).toHaveBeenCalledTimes(1)
        expect((await manager.getPluginLifecycleState("cycle")).actual).toBe("waiting")
      } finally {
        internal.serviceRegistry.removeProvider("external", 1)
      }
    })

    it("propagates waiting through the required dependency chain and resumes in order", async () => {
      const { manager, store } = waitingFixture([
        createServicePlugin("root", { dependencies: { middle: "*" } }),
        createServicePlugin("middle", { dependencies: { leaf: "*" } }),
        createServicePlugin("leaf", { requiresServices: { service: "*" } }),
        createServicePlugin("producer", { providesServices: { service: "1.0.0" } }),
      ])
      await manager.enablePlugin("root")
      for (const id of ["leaf", "middle", "root"]) {
        expect((await manager.getPluginLifecycleState(id)).actual).toBe("waiting")
      }
      expect(store.loadPlugin).not.toHaveBeenCalled()
      await manager.enablePlugin("producer")
      expect(store.enablePlugin.mock.calls.map(([id]) => id)).toEqual([
        "producer",
        "leaf",
        "middle",
        "root",
      ])
    })

    it("clears waiting on disable so the dependency can stop", async () => {
      const { manager, store } = waitingFixture([
        createServicePlugin("waiting", {
          dependencies: { dep: "*" },
          requiresServices: { missing: "*" },
        }),
        createServicePlugin("dep"),
      ])
      await manager.enablePlugin("waiting")
      await manager.setPluginIntent("waiting", "disabled")
      expect(await manager.getPluginLifecycleState("waiting")).toMatchObject({
        actual: "inactive",
        intent: "disabled",
      })
      await manager.disablePlugin("dep")
      expect(store.plugins.dep.status).toBe("disabled")
    })

    it("honors disabled transitive intent during event activation and startup, allowing explicit enable", async () => {
      const plugins = [
        createServicePlugin("root", {
          dependencies: { middle: "*" },
          activationEvents: ["onTool:demo", "startup"],
        }),
        createServicePlugin("middle", { dependencies: { leaf: "*" } }),
        createServicePlugin("leaf"),
      ]
      for (const plugin of plugins) plugin.path = "/plugins/" + plugin.manifest.id
      const { manager, store, lifecycleStateAdapter } = waitingFixture(plugins)
      await lifecycleStateAdapter.write("leaf", 0, { intent: "disabled" })
      await manager.handleActivationEvent("onTool:demo")
      expect((await manager.getPluginLifecycleState("middle")).actual).toBe("inactive")
      expect(store.enablePlugin).not.toHaveBeenCalled()
      const restarted = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      const enable = jest.spyOn(restarted, "enablePlugin").mockResolvedValue(undefined)
      await (restarted as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      expect(enable).not.toHaveBeenCalled()
      expect((await restarted.getPluginLifecycleState("leaf")).intent).toBe("disabled")
      await manager.enablePlugin("root")
      expect((await manager.getPluginLifecycleState("leaf")).intent).toBe("enabled")
      expect(store.plugins.root.status).toBe("enabled")
    })

    it("waits for a required service and activates a fresh generation when it appears", async () => {
      const provider = createServicePlugin("provider", {
        providesServices: { "example.service": "1.0.0" },
      })
      const consumer = createServicePlugin("consumer", {
        requiresServices: { "example.service": "^1.0.0" },
      })
      const store = createServiceStore([provider, consumer])
      mockGetState.mockReturnValue(store)
      const serviceRegistry = new PluginServiceRegistry()
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true },
        serviceRegistry,
      })
      const activated: string[] = []
      const loaded = new Set<string>()
      const loader = (
        manager as unknown as {
          loader: {
            load: jest.Mock
            isLoaded: (pluginId: string) => boolean
            getRuntimeGeneration: (pluginId: string) => string | undefined
          }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => {
        loaded.add(plugin.manifest.id)
        return {
          manifest: plugin.manifest,
          activate: () => void activated.push(plugin.manifest.id),
        }
      })
      loader.isLoaded = (pluginId) => loaded.has(pluginId)
      jest
        .spyOn(
          manager as unknown as {
            registerPluginContributions: (pluginId: string) => Promise<void>
          },
          "registerPluginContributions"
        )
        .mockResolvedValue(undefined)

      await manager.enablePlugin("consumer")
      await expect(manager.getPluginLifecycleState("consumer")).resolves.toMatchObject({
        actual: "waiting",
      })
      expect(activated).not.toContain("consumer")

      await manager.enablePlugin("provider")

      expect(activated).toEqual(["provider", "consumer"])
      await expect(manager.getPluginLifecycleState("consumer")).resolves.toMatchObject({
        actual: "active",
      })
      expect(manager.createPluginServicesAPI().getProvider("example.service")).toMatchObject({
        pluginId: "provider",
        version: "1.0.0",
      })
      await expect(manager.getPluginLifecycleSnapshot("provider")).resolves.toMatchObject({
        actual: "active",
        providedServices: ["example.service@1.0.0:available"],
        effects: { active: 1, pending: 0, failed: 0 },
      })
    })

    it.each([
      "directory",
      "registry",
      "github",
      "bundle",
      "conflict",
      "rollback",
      "dirty",
      "unload-failure",
      "loaded",
      "suspended",
      "loaded-rollback",
      "suspended-rollback",
    ])("upgrades a provider through the real manager with consumer fencing (%s)", async (mode) => {
      const provider = createServicePlugin("upgrade-provider", {
        providesServices: { "upgrade.service": "1.0.0" },
      })
      const consumer = createServicePlugin("upgrade-consumer", {
        requiresServices: { "upgrade.service": "^1.0.0" },
      })
      const disabled = createServicePlugin("disabled-consumer", {
        requiresServices: { "upgrade.service": "^1.0.0" },
      })
      const base = createServiceStore([provider, consumer, disabled])
      const store = Object.assign(base, {
        discoverPlugin: jest.fn(
          (manifest: PluginManifest, source: Plugin["source"], path: string) => {
            store.plugins[manifest.id] = {
              manifest,
              source,
              path,
              config: {},
              status: "discovered",
            }
          }
        ),
        installPlugin: jest.fn(async (id: string) => {
          store.plugins[id].status = "installed"
        }),
        unloadPlugin: jest.fn(async (id: string) => {
          store.plugins[id].status = "installed"
        }),
      })
      mockGetState.mockReturnValue(store)
      ;(usePluginStore.setState as unknown as jest.Mock).mockImplementation((update) =>
        Object.assign(store, update(store))
      )
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true },
        serviceRegistry: new PluginServiceRegistry(),
      })
      ;(readPolicy as jest.Mock).mockReturnValue({
        ...DEFAULT_POLICY,
        trustedFrontendPlugins: [provider.manifest.id],
      })
      await manager.setPluginIntent(disabled.manifest.id, "disabled", "manual", {
        reconcile: false,
      })
      await manager.setPluginIntent(consumer.manifest.id, "enabled", "manual", {
        reconcile: false,
      })
      const order: string[] = []
      const loaded = new Set<string>()
      const loader = (
        manager as unknown as {
          loader: { load: jest.Mock; isLoaded: (id: string) => boolean; unload: jest.Mock }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => {
        loaded.add(plugin.manifest.id)
        return {
          manifest: plugin.manifest,
          activate: () => {
            order.push(`enable:${plugin.manifest.id}:${plugin.manifest.version}`)
          },
        }
      })
      loader.isLoaded = (id) => loaded.has(id)
      loader.unload = jest.fn(async (id: string) => {
        loaded.delete(id)
      })
      jest
        .spyOn(
          manager as unknown as { registerPluginContributions: (id: string) => Promise<void> },
          "registerPluginContributions"
        )
        .mockResolvedValue(undefined)
      jest
        .spyOn(
          manager as unknown as { unregisterPluginContributions: (id: string) => Promise<void> },
          "unregisterPluginContributions"
        )
        .mockImplementation(async (id) => {
          order.push(`stop:${id}`)
          await manager.getPluginDisposableScope(id).dispose()
        })
      const priorState = mode.startsWith("loaded")
        ? "loaded"
        : mode.startsWith("suspended")
          ? "suspended"
          : "enabled"
      if (priorState === "loaded") await manager.loadPlugin(provider.manifest.id)
      else {
        await manager.enablePlugin(provider.manifest.id)
        if (priorState === "suspended") await manager.suspendPlugin(provider.manifest.id)
        else await manager.enablePlugin(consumer.manifest.id)
      }
      const previousIntent = (await manager.getPluginLifecycleState(consumer.manifest.id)).intent
      order.length = 0
      if (mode === "unload-failure")
        store.unloadPlugin.mockRejectedValueOnce(new Error("unload projection failed"))
      if (mode === "dirty")
        manager.getPluginDisposableScope(consumer.manifest.id).track(async () => {
          throw new Error("worker alive")
        }, "worker")
      const next = {
        ...provider.manifest,
        version: "2.0.0",
        providesServices: { "upgrade.service": mode === "conflict" ? "2.0.0" : "1.1.0" },
      }
      const staged = {
        manifest: next,
        path: "/plugins/upgrade-provider",
        transactionId: "upgrade-txn",
        bundleSha256: "a".repeat(64),
        repo: "owner/repo",
        gitRef: "a".repeat(40),
      }
      mockInvoke.mockImplementation(async (command) => {
        if (
          [
            "plugin_stage_from_directory",
            "plugin_install_from_github",
            "plugin_bundle_install_from_file",
          ].includes(command)
        )
          return staged
        if (command === "plugin_commit_staged_update") order.push("commit")
        if (command === "plugin_finalize_staged_update" && mode.endsWith("rollback"))
          throw new Error("finalize failed")
      })
      const install = () =>
        mode === "registry"
          ? manager.installPluginFromRegistry(async () => ({
              ...staged,
              pluginId: next.id,
              version: next.version,
              stagedPath: staged.path,
              sizeBytes: 1,
            }))
          : mode === "github"
            ? manager.installPluginFromGithub("owner/repo", "a".repeat(40))
            : mode === "bundle"
              ? manager.installPluginBundleFromLocalFile("/tmp/provider.zip")
              : manager.installPlugin("/tmp/provider")
      if (mode === "dirty" || mode.endsWith("rollback") || mode === "unload-failure")
        await expect(install()).rejects.toThrow(
          mode === "dirty"
            ? "upgrade-consumer"
            : mode === "unload-failure"
              ? "unload projection failed"
              : "finalize failed"
        )
      else await install()
      if (priorState !== "enabled") {
        expect(order).toContain("commit")
        expect(store.plugins[next.id].status).toBe(priorState)
        expect(store.plugins[next.id].manifest.version).toBe(
          mode.endsWith("rollback") ? "1.0.0" : "2.0.0"
        )
        return
      }
      if (mode === "dirty") {
        expect(order).not.toContain("commit")
        expect(order).not.toContain("stop:upgrade-provider")
        expect(store.plugins[next.id].manifest.version).toBe("1.0.0")
        expect(store.plugins[next.id].status).toBe("enabled")
        return
      }
      expect(order.indexOf("stop:upgrade-consumer")).toBeLessThan(
        order.indexOf("stop:upgrade-provider")
      )
      if (mode === "unload-failure") expect(order).not.toContain("commit")
      else expect(order.indexOf("stop:upgrade-provider")).toBeLessThan(order.indexOf("commit"))
      await expect(manager.getPluginLifecycleState(consumer.manifest.id)).resolves.toMatchObject({
        intent: previousIntent,
        actual: mode === "conflict" ? "waiting" : "active",
      })
      expect(store.plugins[disabled.manifest.id].status).toBe("installed")
      await expect(manager.getPluginLifecycleState(disabled.manifest.id)).resolves.toMatchObject({
        intent: "disabled",
      })
      expect(store.plugins[next.id].manifest.version).toBe(
        mode === "rollback" || mode === "unload-failure" ? "1.0.0" : "2.0.0"
      )
      expect(store.plugins[next.id].status).toBe("enabled")
      if (mode === "conflict")
        expect(order.filter((item) => item.startsWith("enable:upgrade-consumer"))).toHaveLength(0)
      if (mode === "rollback") expect(order.at(-1)).toBe("enable:upgrade-consumer:1.0.0")
    })

    /** A manager over an in-memory store whose plugins only record their activation. */
    const graphManager = (
      plugins: Plugin[],
      lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
    ) => {
      const base = createServiceStore(plugins)
      const store = Object.assign(base, {
        unloadPlugin: jest.fn(async (id: string) => {
          store.plugins[id] = { ...store.plugins[id], status: "installed" }
        }),
      })
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter,
      })
      const activated: string[] = []
      const loaded = new Set<string>()
      const internals = manager as unknown as {
        loader: { load: jest.Mock; isLoaded: (id: string) => boolean; unload: jest.Mock }
        registerPluginContributions: () => Promise<void>
        unregisterPluginContributions: (id: string) => Promise<void>
      }
      internals.loader.load = jest.fn(async (plugin: Plugin) => {
        loaded.add(plugin.manifest.id)
        return {
          manifest: plugin.manifest,
          activate: () => void activated.push(`${plugin.manifest.id}@${plugin.manifest.version}`),
        }
      })
      internals.loader.isLoaded = (id) => loaded.has(id)
      internals.loader.unload = jest.fn(async (id: string) => void loaded.delete(id))
      jest.spyOn(internals, "registerPluginContributions").mockResolvedValue(undefined)
      jest
        .spyOn(internals, "unregisterPluginContributions")
        .mockImplementation(
          async (id) => void (await manager.getPluginDisposableScope(id).dispose())
        )
      return { manager, store, activated }
    }
    const replaceMembers = (
      { manager, store }: ReturnType<typeof graphManager>,
      next: Plugin[],
      commit: () => Promise<void> = async () => undefined
    ) =>
      replacePluginPackages(packageOwnerOf(manager), {
        pluginIds: next.map((plugin) => plugin.manifest.id),
        commit,
        register: async (id) => {
          store.plugins[id] = next.find((plugin) => plugin.manifest.id === id)!
        },
        whenNew: "enabled",
        reason: "transfer",
      })

    it("replaces a running base and brings up the new addon that needs it (I06)", async () => {
      const graph = graphManager([createServicePlugin("base")])
      await graph.manager.enablePlugin("base")
      graph.activated.length = 0

      const outcome = await replaceMembers(graph, [
        createServicePlugin("addon", { dependencies: { base: "^2.0.0" } }),
        createServicePlugin("base", { version: "2.0.0" }),
      ])

      expect(outcome.failures).toEqual([])
      expect(outcome.runtime).toEqual({ base: "enabled", addon: "enabled" })
      expect(graph.activated).toEqual(["base@2.0.0", "addon@1.0.0"])
    })

    it("replaces a base with the addon a person switched on, while an outsider waits (I06)", async () => {
      const outsider = createServicePlugin("outsider", { dependencies: { base: "*" } })
      const graph = graphManager([
        createServicePlugin("base"),
        createServicePlugin("addon", { dependencies: { base: "*" } }),
        outsider,
      ])
      // Durable intent `enabled` outlives the stop, and must not hold the base up.
      await graph.manager.setPluginIntent("addon", "enabled")
      graph.activated.length = 0
      let refused: unknown

      const outcome = await replaceMembers(
        graph,
        [
          createServicePlugin("base", { version: "2.0.0" }),
          createServicePlugin("addon", { version: "2.0.0", dependencies: { base: "^2.0.0" } }),
        ],
        async () => {
          refused = await graph.manager.enablePlugin("outsider").catch((error: unknown) => error)
        }
      )

      expect(String(refused)).toContain("base is draining")
      expect(outcome.failures).toEqual([])
      expect(graph.activated).toEqual(["base@2.0.0", "addon@2.0.0"])
      // Once the operation is over the outsider may start.
      await graph.manager.enablePlugin("outsider")
      expect(graph.activated.at(-1)).toBe("outsider@1.0.0")
    })

    const ledger = () =>
      mockInvoke.mock.calls
        .filter(([command]) => command === "plugin_set_status")
        .map(([, args]) => (args as { status: string }).status)

    it("asks for a restart after a replacement that cannot start, until the plugin runs (I11)", async () => {
      const graph = graphManager([createServicePlugin("base")])
      const { manager } = graph
      await manager.enablePlugin("base")
      const next = createServicePlugin("base", { version: "2.0.0" })
      const { loader } = manager as unknown as { loader: { load: jest.Mock } }
      let broken = true
      const load = loader.load.getMockImplementation()!
      loader.load.mockImplementation(async (plugin: Plugin) => ({
        ...(await load(plugin)),
        activate: () => {
          if (broken) throw new Error("v2 does not start")
        },
      }))

      const outcome = await replaceMembers(graph, [next])

      expect(outcome.failures).toHaveLength(1)
      expect(await manager.getPluginLifecycleState("base")).toMatchObject({
        restartRequired: { message: expect.stringContaining("v2 does not start") },
      })
      expect(ledger().at(-1)).toBe("restart_required")

      // A person retries it and it runs: every surface goes back to normal.
      broken = false
      await manager.enablePlugin("base")
      expect(await manager.getPluginLifecycleState("base")).not.toHaveProperty("restartRequired")
      expect(ledger().at(-1)).toBe("enabled")
    })

    it("drops the restart request when the plugin is switched off or its Host restarted (I11)", async () => {
      const { manager } = graphManager([createServicePlugin("base")])
      await manager.setRestartRequired("base", "v2 does not start")
      expect(ledger().at(-1)).toBe("restart_required")
      await manager.setPluginIntent("base", "disabled")
      expect(await manager.getPluginLifecycleState("base")).not.toHaveProperty("restartRequired")
      expect(ledger().at(-1)).not.toBe("restart_required")

      const stored = new InMemoryPluginLifecycleStateAdapter()
      await stored.write("base", 0, {
        restartRequired: { at: 1, message: "v2 does not start", hostEpoch: "an-earlier-host" },
      })
      const restarted = graphManager([createServicePlugin("base")], stored)
      await restarted.manager.syncRuntimeState()
      expect(await stored.read("base")).not.toHaveProperty("restartRequired")
      expect(ledger().at(-1)).toBe("installed")
    })

    it("tells the CLI about a package that never registered (I11)", async () => {
      const { manager } = graphManager([])
      await manager.setRestartRequired("missing", "the manifest is missing")
      expect(mockInvoke).toHaveBeenCalledWith("plugin_set_status", {
        pluginId: "missing",
        status: "restart_required",
      })
    })

    it("skips the native restart ledger on a client without a native Host", async () => {
      mockCanUseTauriInvoke.mockReturnValue(false)
      mockGetState.mockReturnValue(createServiceStore([]))
      const manager = new PluginManager({ pluginDirectory: "/plugins", runtimeProfile: "mobile" })
      await manager.setRestartRequired("missing", "the manifest is missing")
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_set_status", expect.anything())
    })

    it("tears down required consumers before a draining provider", async () => {
      const provider = createServicePlugin("provider", {
        providesServices: { "example.service": "1.0.0" },
      })
      const consumer = createServicePlugin("consumer", {
        requiresServices: { "example.service": "^1.0.0" },
      })
      const store = createServiceStore([provider, consumer])
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true },
        serviceRegistry: new PluginServiceRegistry(),
      })
      const loaded = new Set<string>()
      const loader = (
        manager as unknown as {
          loader: { load: jest.Mock; isLoaded: (pluginId: string) => boolean; unload: jest.Mock }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => {
        loaded.add(plugin.manifest.id)
        return { manifest: plugin.manifest, activate: jest.fn() }
      })
      loader.isLoaded = (pluginId) => loaded.has(pluginId)
      loader.unload = jest.fn(async (pluginId: string) => void loaded.delete(pluginId))
      jest
        .spyOn(
          manager as unknown as {
            registerPluginContributions: (pluginId: string) => Promise<void>
          },
          "registerPluginContributions"
        )
        .mockResolvedValue(undefined)
      jest
        .spyOn(
          manager as unknown as {
            unregisterPluginContributions: (pluginId: string) => Promise<void>
          },
          "unregisterPluginContributions"
        )
        .mockImplementation(async (pluginId) => {
          await manager.getPluginDisposableScope(pluginId).dispose()
        })

      await manager.enablePlugin("provider")
      await manager.enablePlugin("consumer")
      const teardownOrder: string[] = []
      jest
        .spyOn(
          manager as unknown as {
            deactivatePluginRuntime: (pluginId: string) => Promise<void>
          },
          "deactivatePluginRuntime"
        )
        .mockImplementation(async (pluginId) => void teardownOrder.push(pluginId))

      await manager.disablePlugin("provider")

      expect(teardownOrder).toEqual(["consumer", "provider"])
      await expect(manager.getPluginLifecycleState("consumer")).resolves.toMatchObject({
        actual: "waiting",
      })
      expect(manager.createPluginServicesAPI().isAvailable("example.service")).toBe(false)
    })

    it("keeps the provider active when a required consumer cannot cleanly stop", async () => {
      const provider = createServicePlugin("protected-provider", {
        providesServices: { "protected.service": "1.0.0" },
      })
      const consumer = createServicePlugin("dirty-consumer", {
        requiresServices: { "protected.service": "^1.0.0" },
      })
      const store = createServiceStore([provider, consumer])
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true },
        serviceRegistry: new PluginServiceRegistry(),
      })
      const loaded = new Set<string>()
      const loader = (
        manager as unknown as {
          loader: { load: jest.Mock; isLoaded: (pluginId: string) => boolean }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => {
        loaded.add(plugin.manifest.id)
        return { manifest: plugin.manifest, activate: jest.fn() }
      })
      loader.isLoaded = (pluginId) => loaded.has(pluginId)
      jest
        .spyOn(
          manager as unknown as {
            registerPluginContributions: (pluginId: string) => Promise<void>
          },
          "registerPluginContributions"
        )
        .mockResolvedValue(undefined)

      await manager.enablePlugin("protected-provider")
      await manager.enablePlugin("dirty-consumer")
      manager
        .getPluginDisposableScope("dirty-consumer")
        .track(() => Promise.reject(new Error("worker still running")), "worker")
      jest
        .spyOn(
          manager as unknown as {
            unregisterPluginContributions: (pluginId: string) => Promise<void>
          },
          "unregisterPluginContributions"
        )
        .mockImplementation(async (pluginId) => {
          await manager.getPluginDisposableScope(pluginId).dispose()
        })
      const deactivated: string[] = []
      jest
        .spyOn(
          manager as unknown as {
            deactivatePluginRuntime: (pluginId: string) => Promise<void>
          },
          "deactivatePluginRuntime"
        )
        .mockImplementation(async (pluginId) => void deactivated.push(pluginId))

      await expect(manager.disablePlugin("protected-provider")).rejects.toThrow("dirty-consumer")

      expect(deactivated).toEqual(["dirty-consumer"])
      await expect(manager.getPluginLifecycleState("dirty-consumer")).resolves.toMatchObject({
        actual: "dirty",
      })
      await expect(manager.getPluginLifecycleState("protected-provider")).resolves.toMatchObject({
        actual: "active",
      })
      expect(manager.createPluginServicesAPI().isAvailable("protected.service")).toBe(true)
      expect(store.plugins["protected-provider"].status).toBe("enabled")

      await expect(manager.unloadPlugin("protected-provider")).rejects.toThrow("dirty-consumer")
      mockInvoke.mockClear()
      await expect(manager.uninstallPlugin("protected-provider")).rejects.toThrow("dirty-consumer")
      await expect(manager.getPluginLifecycleState("protected-provider")).resolves.toMatchObject({
        actual: "active",
      })
      expect(manager.createPluginServicesAPI().isAvailable("protected.service")).toBe(true)
      expect(mockInvoke).not.toHaveBeenCalledWith("plugin_uninstall", expect.anything())
    })

    it("restarts an active optional consumer with a fresh generation when its provider appears", async () => {
      const provider = createServicePlugin("optional-provider", {
        providesServices: { "optional.service": "1.0.0" },
      })
      const consumer = createServicePlugin("optional-consumer", {
        optionalServices: { "optional.service": "^1.0.0" },
      })
      const store = createServiceStore([provider, consumer])
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true },
        serviceRegistry: new PluginServiceRegistry(),
      })
      const activated: string[] = []
      const loaded = new Set<string>()
      const loader = (
        manager as unknown as {
          loader: { load: jest.Mock; isLoaded: (pluginId: string) => boolean }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => {
        loaded.add(plugin.manifest.id)
        return {
          manifest: plugin.manifest,
          activate: () => void activated.push(plugin.manifest.id),
        }
      })
      loader.isLoaded = (pluginId) => loaded.has(pluginId)
      jest
        .spyOn(
          manager as unknown as {
            registerPluginContributions: (pluginId: string) => Promise<void>
          },
          "registerPluginContributions"
        )
        .mockResolvedValue(undefined)
      jest
        .spyOn(
          manager as unknown as {
            unregisterPluginContributions: (pluginId: string) => Promise<void>
          },
          "unregisterPluginContributions"
        )
        .mockImplementation(async (pluginId) => {
          await manager.getPluginDisposableScope(pluginId).dispose()
        })

      await manager.enablePlugin("optional-consumer")
      const firstGeneration = (await manager.getPluginLifecycleState("optional-consumer"))
        .generation
      await manager.enablePlugin("optional-provider")

      expect(activated).toEqual(["optional-consumer", "optional-provider", "optional-consumer"])
      await expect(manager.getPluginLifecycleState("optional-consumer")).resolves.toMatchObject({
        actual: "active",
        generation: expect.any(Number),
      })
      expect(
        (await manager.getPluginLifecycleState("optional-consumer")).generation
      ).toBeGreaterThan(firstGeneration ?? 0)
    })

    it("rebuilds only the optional child scope when scoped realms are enabled", async () => {
      const provider = createServicePlugin("scoped-provider", {
        providesServices: { "scoped.service": "1.0.0" },
      })
      const consumer = createServicePlugin("scoped-consumer", {
        optionalServices: { "scoped.service": "^1.0.0" },
      })
      const store = createServiceStore([provider, consumer])
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true, scopedRealms: true },
        serviceRegistry: new PluginServiceRegistry(),
      })
      const activations: string[] = []
      const providerChanges: Array<string | undefined> = []
      const childDisposals: Array<string | undefined> = []
      const scopeIds: string[] = []
      const loaded = new Set<string>()
      const loader = (
        manager as unknown as {
          loader: { load: jest.Mock; isLoaded: (pluginId: string) => boolean }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => {
        loaded.add(plugin.manifest.id)
        return {
          manifest: plugin.manifest,
          activate: (context: PluginContext) => {
            activations.push(plugin.manifest.id)
            if (plugin.manifest.id === "scoped-consumer") {
              context.services?.onOptionalServiceChange("scoped.service", (change) => {
                const providerId = change.provider?.pluginId
                providerChanges.push(providerId)
                scopeIds.push(change.lifecycle.token.scopeId)
                change.lifecycle.onDispose(() => void childDisposals.push(providerId))
              })
            }
          },
        }
      })
      loader.isLoaded = (pluginId) => loaded.has(pluginId)
      jest
        .spyOn(
          manager as unknown as {
            registerPluginContributions: (pluginId: string) => Promise<void>
          },
          "registerPluginContributions"
        )
        .mockResolvedValue(undefined)
      jest
        .spyOn(
          manager as unknown as {
            unregisterPluginContributions: (pluginId: string) => Promise<void>
          },
          "unregisterPluginContributions"
        )
        .mockImplementation(async (pluginId) => {
          await manager.getPluginDisposableScope(pluginId).dispose()
        })

      await manager.enablePlugin("scoped-consumer")
      const generation = (await manager.getPluginLifecycleState("scoped-consumer")).generation
      await manager.enablePlugin("scoped-provider")
      await manager.disablePlugin("scoped-provider")

      expect(activations).toEqual(["scoped-consumer", "scoped-provider"])
      expect(providerChanges).toEqual([undefined, "scoped-provider", undefined])
      expect(childDisposals).toEqual([undefined, "scoped-provider"])
      expect(new Set(scopeIds).size).toBe(3)
      await expect(manager.getPluginLifecycleState("scoped-consumer")).resolves.toMatchObject({
        actual: "active",
        generation,
      })
    })

    it("does not publish the workspace service before its backend contribution commits", () => {
      const provider = createServicePlugin("provider", {
        providesServices: { "workspace.backend": "1.0.0" },
      })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleFeatures: { runtimeServices: true },
      })

      expect(() =>
        (
          manager as unknown as {
            assertProvidedServiceContributionsCommitted: (plugin: Plugin) => void
          }
        ).assertProvidedServiceContributionsCommitted(provider)
      ).toThrow("Service workspace.backend requires a workspaceBackends contribution")
    })
  })

  describe("coordinated runtime reload", () => {
    it("quiesces, unloads, and starts a fresh runtime while holding the graph reservation", async () => {
      const plugin: Plugin = {
        manifest: { ...createManifest("reloadable"), type: "frontend" },
        status: "enabled",
        source: "builtin",
        path: "builtin://reloadable",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { reloadable: plugin } })
      const coordinator = new PluginLifecycleCoordinator()
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleCoordinator: coordinator,
      })
      const order: string[] = []
      jest
        .spyOn(manager, "disablePlugin")
        .mockImplementation(async () => void order.push("disable"))
      jest.spyOn(manager, "unloadPlugin").mockImplementation(async () => void order.push("unload"))
      jest.spyOn(manager, "enablePlugin").mockImplementation(async () => void order.push("enable"))

      await manager.reloadPlugin("reloadable", "test-reload")

      expect(order).toEqual(["disable", "unload", "enable"])
      expect(coordinator.isProviderDraining("reloadable")).toBe(false)
    })

    it("runs overlapping reloads of one plugin one after another and leaves it enabled", async () => {
      const plugin: Plugin = {
        manifest: { ...createManifest("overlap"), type: "frontend" },
        status: "enabled",
        source: "dev",
        path: "/plugins/overlap",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { overlap: plugin } })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleCoordinator: new PluginLifecycleCoordinator(),
      })
      // Each operation is serialized against the others, as withLifecycleLock
      // does for the real ones, and takes a few ticks like real teardown does.
      let lock: Promise<void> = Promise.resolve()
      const order: string[] = []
      const op = (name: string, apply: () => void) => async () => {
        const run = lock.then(async () => {
          order.push(name)
          for (let i = 0; i < 3; i++) await Promise.resolve()
          apply()
        })
        lock = run
        await run
      }
      let loaded = true
      jest.spyOn(manager, "disablePlugin").mockImplementation(
        op("disable", () => {
          plugin.status = "disabled"
        })
      )
      jest.spyOn(manager, "unloadPlugin").mockImplementation(
        op("unload", () => {
          loaded = false
        })
      )
      jest.spyOn(manager, "enablePlugin").mockImplementation(
        op("enable", () => {
          plugin.status = "enabled"
          loaded = true
        })
      )

      await Promise.all([
        manager.reloadPlugin("overlap", "first"),
        manager.reloadPlugin("overlap", "second"),
      ])
      expect(order).toEqual(["disable", "unload", "enable", "disable", "unload", "enable"])
      expect(plugin.status).toBe("enabled")
      expect(loaded).toBe(true)

      // A reload that arrives while the first one is re-enabling reads the
      // plugin as disabled. Unserialized, it skipped re-enabling and queued an
      // unload behind that enable: status "enabled", runtime unloaded.
      order.length = 0
      const first = manager.reloadPlugin("overlap", "first")
      while (!order.includes("enable")) await Promise.resolve()
      const second = manager.reloadPlugin("overlap", "second")
      await Promise.all([first, second])
      expect(order).toEqual(["disable", "unload", "enable", "disable", "unload", "enable"])
      expect(plugin.status).toBe("enabled")
      expect(loaded).toBe(true)
    })

    it("runs the next queued reload after one fails", async () => {
      const plugin: Plugin = {
        manifest: { ...createManifest("flaky"), type: "frontend" },
        status: "enabled",
        source: "dev",
        path: "/plugins/flaky",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { flaky: plugin } })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleCoordinator: new PluginLifecycleCoordinator(),
      })
      jest
        .spyOn(manager, "disablePlugin")
        .mockRejectedValueOnce(new Error("teardown failed"))
        .mockResolvedValue(undefined)
      jest.spyOn(manager, "unloadPlugin").mockResolvedValue(undefined)
      const enable = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      const first = manager.reloadPlugin("flaky", "first")
      const second = manager.reloadPlugin("flaky", "second")

      await expect(first).rejects.toThrow("teardown failed")
      await expect(second).resolves.toBeUndefined()
      expect(enable).toHaveBeenCalledTimes(1)
      expect(enable).toHaveBeenCalledWith("flaky", "second")
    })

    it("refuses to reload a dirty generation before touching the runtime", async () => {
      const plugin: Plugin = {
        manifest: { ...createManifest("dirty-reload"), type: "frontend" },
        status: "enabled",
        source: "builtin",
        path: "builtin://dirty-reload",
        config: {},
      }
      mockGetState.mockReturnValue({ plugins: { "dirty-reload": plugin } })
      const lifecycleState = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleState.write("dirty-reload", 0, {
        actual: "dirty",
        dirty: {
          runtime: "frontend",
          reason: "unconfirmed",
          at: Date.now(),
          message: "resource still owned by previous generation",
        },
      })
      const coordinator = new PluginLifecycleCoordinator()
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: lifecycleState,
        lifecycleCoordinator: coordinator,
      })
      const disable = jest.spyOn(manager, "disablePlugin")
      const unload = jest.spyOn(manager, "unloadPlugin")

      await expect(manager.reloadPlugin("dirty-reload")).rejects.toThrow(
        "unresolved runtime resources"
      )
      expect(disable).not.toHaveBeenCalled()
      expect(unload).not.toHaveBeenCalled()
      expect(coordinator.isProviderDraining("dirty-reload")).toBe(false)
    })
  })

  describe("frontend trust boundary (ADR 0013)", () => {
    const mockReadPolicy = readPolicy as jest.MockedFunction<typeof readPolicy>
    const mockWriteTrust = jest.mocked(writeFrontendTrust)

    const createTrustPlugin = (
      id: string,
      type: PluginManifest["type"],
      source: Plugin["source"]
    ): Plugin => ({
      manifest: {
        ...createManifest(id),
        type,
        ...(type === "hybrid" ? { pythonMain: "main.py" } : {}),
        ...(type === "wasm"
          ? { wasmMain: "plugin.wasm", main: undefined, wasm: { apiVersion: "0.1.0" } }
          : {}),
      },
      status: "installed",
      source,
      path: `/plugins/${id}`,
      config: {},
    })

    const createTrustStore = (plugin: Plugin) => ({
      plugins: { [plugin.manifest.id]: plugin } as Record<string, Plugin>,
      loadPlugin: jest.fn(async () => undefined),
      setPluginError: jest.fn(),
      registerPluginHooks: jest.fn(),
      registerPluginTool: jest.fn(),
    })

    const stubTrustLoader = (manager: PluginManager) => {
      const loader = (
        manager as unknown as {
          loader: {
            load: jest.Mock
            isLoaded: (pluginId: string) => boolean
            getRuntimeGeneration: (pluginId: string) => string | undefined
          }
        }
      ).loader
      loader.load = jest.fn(async (plugin: Plugin) => ({
        manifest: plugin.manifest,
        activate: jest.fn(),
      }))
      loader.isLoaded = jest.fn(() => false)
      loader.getRuntimeGeneration = jest.fn(() => "wasm-test-generation")
      return loader
    }

    const withTrusted = (ids: string[]) => ({ ...DEFAULT_POLICY, trustedFrontendPlugins: ids })

    beforeEach(() => {
      mockReadPolicy.mockReset()
      mockReadPolicy.mockImplementation(() => DEFAULT_POLICY)
      mockWriteTrust.mockReset()
    })

    it("isFrontendTrusted reflects the persisted trust list", () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      mockReadPolicy.mockReturnValue(withTrusted(["alpha"]))
      expect(manager.isFrontendTrusted("alpha")).toBe(true)
      expect(manager.isFrontendTrusted("beta")).toBe(false)
    })

    it("setFrontendTrust saves a grant and a withdrawal for the named plugin", async () => {
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      mockGetState.mockReturnValue({ plugins: {} })
      await manager.setFrontendTrust("alpha", true)
      await manager.setFrontendTrust("alpha", false)
      expect(mockWriteTrust.mock.calls).toEqual([
        ["alpha", true],
        ["alpha", false],
      ])
    })

    it("revoking trust disables a currently enabled gated plugin", async () => {
      const plugin = { ...createTrustPlugin("fe-run", "frontend", "local"), status: "enabled" }
      mockGetState.mockReturnValue(createTrustStore(plugin as Plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const disableSpy = jest.spyOn(manager, "disablePlugin").mockResolvedValue(undefined)
      const unloadSpy = jest.spyOn(manager, "unloadPlugin").mockResolvedValue(undefined)

      await manager.setFrontendTrust("fe-run", false)

      expect(disableSpy).toHaveBeenCalledWith("fe-run", "frontend-trust-revoked")
      expect(unloadSpy).not.toHaveBeenCalled()
    })

    it("revoking trust unloads a loaded-but-not-enabled gated plugin", async () => {
      const plugin = { ...createTrustPlugin("fe-loaded", "frontend", "local"), status: "loaded" }
      mockGetState.mockReturnValue(createTrustStore(plugin as Plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const loader = stubTrustLoader(manager)
      ;(loader.isLoaded as jest.Mock).mockReturnValue(true)
      const disableSpy = jest.spyOn(manager, "disablePlugin").mockResolvedValue(undefined)
      const unloadSpy = jest.spyOn(manager, "unloadPlugin").mockResolvedValue(undefined)

      await manager.setFrontendTrust("fe-loaded", false)

      expect(unloadSpy).toHaveBeenCalledWith("fe-loaded")
      expect(disableSpy).not.toHaveBeenCalled()
    })

    it("revoking trust does not touch a plugin from an inherently trusted source", async () => {
      const plugin = { ...createTrustPlugin("fe-dev", "frontend", "dev"), status: "enabled" }
      mockGetState.mockReturnValue(createTrustStore(plugin as Plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const disableSpy = jest.spyOn(manager, "disablePlugin").mockResolvedValue(undefined)

      await manager.setFrontendTrust("fe-dev", false)

      expect(disableSpy).not.toHaveBeenCalled()
    })

    it("granting trust never disables anything", async () => {
      const plugin = { ...createTrustPlugin("fe-run", "frontend", "local"), status: "enabled" }
      mockGetState.mockReturnValue(createTrustStore(plugin as Plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const disableSpy = jest.spyOn(manager, "disablePlugin").mockResolvedValue(undefined)
      const unloadSpy = jest.spyOn(manager, "unloadPlugin").mockResolvedValue(undefined)

      await manager.setFrontendTrust("fe-run", true)

      expect(disableSpy).not.toHaveBeenCalled()
      expect(unloadSpy).not.toHaveBeenCalled()
    })

    it("startup restore skips an untrusted gated plugin instead of toasting every boot", async () => {
      const gated: Plugin = {
        ...createTrustPlugin("fe-revoked", "frontend", "local"),
        manifest: {
          ...createTrustPlugin("fe-revoked", "frontend", "local").manifest,
          activationEvents: ["startup"],
        },
      }
      mockGetState.mockReturnValue({ plugins: { "fe-revoked": gated } })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      expect(enableSpy).not.toHaveBeenCalled()

      // Once trusted, the same restore pass enables it again.
      mockReadPolicy.mockReturnValue(withTrusted(["fe-revoked"]))
      await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
      expect(enableSpy).toHaveBeenCalledWith("fe-revoked", "startup")
    })

    it("activation events skip an untrusted gated plugin instead of toasting per event", async () => {
      const gated: Plugin = {
        ...createTrustPlugin("fe-lazy", "frontend", "local"),
        manifest: {
          ...createTrustPlugin("fe-lazy", "frontend", "local").manifest,
          activationEvents: ["startup"],
        },
      }
      mockGetState.mockReturnValue({
        plugins: { "fe-lazy": gated },
        setPluginError: jest.fn(),
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("startup")
      expect(enableSpy).not.toHaveBeenCalled()

      mockReadPolicy.mockReturnValue(withTrusted(["fe-lazy"]))
      await manager.handleActivationEvent("startup")
      expect(enableSpy).toHaveBeenCalledWith("fe-lazy", "activation:startup")
    })

    it("loadPlugin refuses an untrusted-source frontend plugin before any JS executes", async () => {
      const plugin = createTrustPlugin("fe-local", "frontend", "local")
      mockGetState.mockReturnValue(createTrustStore(plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const loader = stubTrustLoader(manager)

      await expect(manager.loadPlugin("fe-local")).rejects.toBeInstanceOf(PluginFrontendTrustError)
      expect(loader.load).not.toHaveBeenCalled()
    })

    it("loadPlugin refuses an untrusted-source hybrid plugin", async () => {
      const plugin = createTrustPlugin("hy-market", "hybrid", "marketplace")
      mockGetState.mockReturnValue(createTrustStore(plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins", enablePython: true })
      const loader = stubTrustLoader(manager)

      await expect(manager.loadPlugin("hy-market")).rejects.toBeInstanceOf(PluginFrontendTrustError)
      expect(loader.load).not.toHaveBeenCalled()
    })

    it("loadPlugin loads a frontend plugin once the user has trusted it", async () => {
      const plugin = createTrustPlugin("fe-local", "frontend", "local")
      mockGetState.mockReturnValue(createTrustStore(plugin))
      mockReadPolicy.mockReturnValue(withTrusted(["fe-local"]))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const loader = stubTrustLoader(manager)

      await manager.loadPlugin("fe-local")
      expect(loader.load).toHaveBeenCalled()
    })

    it("reads installed styles from the individual plugin directory", async () => {
      const plugin = createTrustPlugin("styled-local", "frontend", "local")
      plugin.manifest.styles = "dist/plugin.css"
      const { buildExtensionDescriptor } = await import("./descriptor")
      plugin.descriptor = buildExtensionDescriptor({
        manifest: plugin.manifest,
        source: plugin.source,
        path: plugin.path,
        pluginDirectory: "/plugins",
      })
      mockGetState.mockReturnValue(createTrustStore(plugin))
      mockReadPolicy.mockReturnValue(withTrusted([plugin.manifest.id]))
      mockInvoke.mockImplementation(async (command) =>
        command === "plugin_read_entry" ? ".badge { color: red }" : undefined
      )
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      stubTrustLoader(manager)

      await manager.loadPlugin(plugin.manifest.id)
      expect(mockInvoke).toHaveBeenCalledWith("plugin_read_entry", {
        pluginId: "styled-local",
        pluginPath: "/plugins/styled-local",
        entry: "dist/plugin.css",
      })
    })

    it("loadPlugin does not gate frontend plugins from an inherently trusted source", async () => {
      const plugin = createTrustPlugin("fe-dev", "frontend", "dev")
      mockGetState.mockReturnValue(createTrustStore(plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const loader = stubTrustLoader(manager)

      await manager.loadPlugin("fe-dev")
      expect(loader.load).toHaveBeenCalled()
    })

    it("loadPlugin does not gate isolated-host plugin types from an untrusted source", async () => {
      const plugin = createTrustPlugin("wasm-local", "wasm", "local")
      mockGetState.mockReturnValue(createTrustStore(plugin))
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const loader = stubTrustLoader(manager)

      await manager.loadPlugin("wasm-local")
      expect(loader.load).toHaveBeenCalled()
    })

    describe("VS Code extensions", () => {
      const createExtension = (
        id: string,
        source: Plugin["source"],
        signedBy?: "openvsx"
      ): Plugin => {
        const plugin = createTrustPlugin(id, "vscode-extension", source)
        return {
          ...plugin,
          manifest: {
            ...plugin.manifest,
            vscodeMain: "./out/extension.js",
            vscodeExtension: {
              identifier: id,
              version: "1.0.0",
              engineVscode: "^1.91.0",
              vsixSha256: "a".repeat(64),
              source: source === "marketplace" ? "openvsx" : null,
              bundleFormat: "cjs",
              activationEvents: [],
              ...(signedBy ? { signedBy } : {}),
            },
          },
        }
      }

      beforeEach(() => {
        mockVerifier.readVscodeExtensionReceipt.mockReset()
        mockVerifier.readVscodeExtensionReceipt.mockResolvedValue(null)
        mockVerifier.verify.mockClear()
      })

      it("starts one whose Open VSX signature the host verified, without the signature policy", async () => {
        const plugin = createExtension("acme.signed", "marketplace", "openvsx")
        mockGetState.mockReturnValue(createTrustStore(plugin))
        mockVerifier.readVscodeExtensionReceipt.mockResolvedValue({ verifiedVia: "signature" })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const loader = stubTrustLoader(manager)

        await manager.loadPlugin("acme.signed")
        expect(loader.load).toHaveBeenCalled()
        expect(mockVerifier.readVscodeExtensionReceipt).toHaveBeenCalledWith("acme.signed")
        expect(mockVerifier.verify).not.toHaveBeenCalled()
      })

      it("refuses an unsigned one until the user trusts it", async () => {
        const plugin = createExtension("acme.dropped", "local")
        mockGetState.mockReturnValue(createTrustStore(plugin))
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const loader = stubTrustLoader(manager)

        const error = await manager.loadPlugin("acme.dropped").catch((e: unknown) => e)
        expect(error).toBeInstanceOf(PluginFrontendTrustError)
        expect((error as PluginFrontendTrustError).reason).toBe("unsigned-vscode-extension")
        expect((error as Error).message).toContain("no Open VSX signature vouches for it")
        expect(loader.load).not.toHaveBeenCalled()

        mockReadPolicy.mockReturnValue(withTrusted(["acme.dropped"]))
        await manager.loadPlugin("acme.dropped")
        expect(loader.load).toHaveBeenCalled()
      })

      it("does not take the manifest's word: no host receipt, no start", async () => {
        const plugin = createExtension("acme.claims", "marketplace", "openvsx")
        mockGetState.mockReturnValue(createTrustStore(plugin))
        mockVerifier.readVscodeExtensionReceipt.mockResolvedValue({ verifiedVia: "checksum" })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        stubTrustLoader(manager)

        await expect(manager.loadPlugin("acme.claims")).rejects.toBeInstanceOf(
          PluginFrontendTrustError
        )
      })

      it("starts a development folder without asking", async () => {
        const plugin = createExtension("acme.dev", "dev")
        mockGetState.mockReturnValue(createTrustStore(plugin))
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const loader = stubTrustLoader(manager)

        await manager.loadPlugin("acme.dev")
        expect(loader.load).toHaveBeenCalled()
        expect(mockVerifier.readVscodeExtensionReceipt).not.toHaveBeenCalled()
      })

      it("does not start an unsigned one at launch, and revoking trust stops it", async () => {
        const unsigned: Plugin = {
          ...createExtension("acme.unsigned", "local"),
          status: "enabled",
        }
        unsigned.manifest.activationEvents = ["startup"]
        mockGetState.mockReturnValue({
          ...createTrustStore(unsigned),
          plugins: { "acme.unsigned": unsigned },
        })
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
        const disableSpy = jest.spyOn(manager, "disablePlugin").mockResolvedValue(undefined)

        await (manager as unknown as { restorePluginStates(): Promise<void> }).restorePluginStates()
        expect(enableSpy).not.toHaveBeenCalled()

        await manager.setFrontendTrust("acme.unsigned", false)
        expect(disableSpy).toHaveBeenCalledWith("acme.unsigned", "frontend-trust-revoked")
      })
    })

    it("carries pluginId + source on the typed error", () => {
      const error = new PluginFrontendTrustError("alpha", "marketplace")
      expect(error.name).toBe("PluginFrontendTrustError")
      expect(error.pluginId).toBe("alpha")
      expect(error.source).toBe("marketplace")
      expect(error.message).toContain("alpha")
      expect(error.message).toContain("marketplace")
    })
  })

  describe("Factory + __resetForTesting (PR-E)", () => {
    beforeEach(() => {
      try {
        __resetPluginManagerForTesting()
      } catch {
        // Tests run with NODE_ENV=test in jest; ignore if env not set yet.
      }
    })

    it("createPluginManager returns a fresh instance per call", () => {
      // We deliberately avoid initializePluginManager here — that path
      // triggers store.initialize() which is mocked across this file
      // and not meaningful for the factory contract. Constructing via
      // the factory + checking inequality is enough to lock the
      // "no shared state between instances" guarantee.
      const a = createPluginManager({
        pluginDirectory: "/tmp/cognia-plugins-a",
        enablePython: false,
      })
      const b = createPluginManager({
        pluginDirectory: "/tmp/cognia-plugins-b",
        enablePython: false,
      })
      expect(a).not.toBe(b)
      expect(a).toBeInstanceOf(PluginManager)
      expect(b).toBeInstanceOf(PluginManager)
    })

    it("createPluginManager does not touch the module-level default", () => {
      // Default instance starts unset; the factory must not populate it.
      expect(() => getPluginManager()).toThrow(/not initialized/)
      createPluginManager({
        pluginDirectory: "/tmp/cognia-plugins-isolated",
        enablePython: false,
      })
      expect(() => getPluginManager()).toThrow(/not initialized/)
    })

    it("__resetPluginManagerForTesting throws outside NODE_ENV=test", () => {
      const original = process.env.NODE_ENV
      ;(process.env as Record<string, string | undefined>).NODE_ENV = "production"
      try {
        expect(() => __resetPluginManagerForTesting()).toThrow(/NODE_ENV=test/)
      } finally {
        ;(process.env as Record<string, string | undefined>).NODE_ENV = original
      }
    })

    it("initializePluginManager is mentioned in the import so future refactors stay aware", () => {
      // Identity check (not behaviour) — we just want a compile-time
      // dependency on the symbol so a future rename can't silently
      // drop the façade.
      expect(typeof initializePluginManager).toBe("function")
    })

    it("keeps a replacement manager behind both retiring writers", async () => {
      const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockResolvedValue()
      let releaseAudit!: () => void
      let releaseTelemetry!: () => void
      jest.mocked(stopPluginAuditLogPersistence).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseAudit = resolve
        })
      )
      jest.mocked(stopPluginTelemetry).mockReturnValueOnce(
        new Promise<void>((resolve) => {
          releaseTelemetry = resolve
        })
      )
      try {
        const initial = await initializePluginManager({ pluginDirectory: "/old" })
        const pending = disposePluginManager()
        const secondStop = disposePluginManager()
        const boot = initializePluginManager({ pluginDirectory: "/new" })
        expect(initialize).toHaveBeenCalledTimes(1)
        expect(secondStop).toBe(pending)
        releaseAudit()
        await Promise.resolve()
        expect(initialize).toHaveBeenCalledTimes(1)
        releaseTelemetry()
        await pending
        await expect(boot).resolves.not.toBe(initial)
        expect(initialize).toHaveBeenCalledTimes(2)
      } finally {
        releaseAudit()
        releaseTelemetry()
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("keeps concurrent initialization single-flight", async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const initialize = jest
        .spyOn(PluginManager.prototype, "initialize")
        .mockImplementation(async () => gate)

      const first = initializePluginManager({ pluginDirectory: "/tmp/plugins" })
      const second = initializePluginManager({ pluginDirectory: "/tmp/plugins" })

      expect(initialize).toHaveBeenCalledTimes(1)
      release()
      const [firstManager, secondManager] = await Promise.all([first, second])
      expect(firstManager).toBe(secondManager)
      initialize.mockRestore()
    })

    it("retains the manager after a partial boot failure so retry can reuse its leases", async () => {
      const initialize = jest
        .spyOn(PluginManager.prototype, "initialize")
        .mockRejectedValueOnce(new Error("boot interrupted"))
        .mockResolvedValueOnce(undefined)
      try {
        const first = initializePluginManager({ pluginDirectory: "/tmp/plugins" })
        const owner = getPluginManager()
        await expect(first).rejects.toThrow("boot interrupted")
        expect(getPluginManager()).toBe(owner)
        await expect(initializePluginManager({ pluginDirectory: "/tmp/plugins" })).resolves.toBe(
          owner
        )
      } finally {
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("does not discard an initializing manager or admit a replacement during teardown", async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockReturnValue(gate)
      try {
        const boot = initializePluginManager({ pluginDirectory: "/tmp/plugins" })
        const owner = getPluginManager()
        expect(() => disposePluginManager()).toThrow(/initializ/)
        expect(getPluginManager()).toBe(owner)
        await expect(
          initializePluginManager({ pluginDirectory: "/other-account" })
        ).rejects.toThrow(/teardown/)
        release()
        await boot
        disposePluginManager()
        expect(() => getPluginManager()).toThrow(/not initialized/)
      } finally {
        release()
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("reuses the browser runtime and its pending boot across manager module reloads", async () => {
      let reloaded!: typeof import("./manager")
      jest.isolateModules(() => {
        reloaded = jest.requireActual("./manager")
      })
      const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window")
      Object.defineProperty(globalThis, "window", { configurable: true, value: {} })
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockReturnValue(gate)
      const isInitialized = jest
        .spyOn(PluginManager.prototype, "isInitialized")
        .mockReturnValue(true)
      const reinitialize = jest
        .spyOn(reloaded.PluginManager.prototype, "initialize")
        .mockResolvedValue(undefined)

      try {
        const first = initializePluginManager({ pluginDirectory: "/tmp/plugins" })
        const second = reloaded.initializePluginManager({ pluginDirectory: "/tmp/plugins" })
        release()
        const [original, replacement] = await Promise.all([first, second])
        expect(replacement).toBe(original)
        expect(reinitialize).not.toHaveBeenCalled()
        expect(reloaded.getPluginManager()).toBe(original)
        await expect(
          reloaded.initializePluginManager({ pluginDirectory: "/tmp/plugins" })
        ).resolves.toBe(original)

        reloaded.disposePluginManager()
        expect(() => getPluginManager()).toThrow(/not initialized/)
      } finally {
        release()
        __resetPluginManagerForTesting()
        reloaded.__resetPluginManagerForTesting()
        initialize.mockRestore()
        isInitialized.mockRestore()
        reinitialize.mockRestore()
        if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor)
        else Reflect.deleteProperty(globalThis, "window")
      }
    })
  })

  describe("PluginEnableError (PR-A)", () => {
    it("carries pluginId and the original cause", () => {
      const original = new Error("registry blew up")
      const err = new PluginEnableError("plugin-x", original)
      expect(err).toBeInstanceOf(PluginEnableError)
      expect(err).toBeInstanceOf(Error)
      expect(err.pluginId).toBe("plugin-x")
      expect(err.originalError).toBe(original)
      expect(err.cause).toBe(original)
      expect(err.name).toBe("PluginEnableError")
      expect(err.message).toContain("plugin-x")
      expect(err.message).toContain("registry blew up")
    })

    it("coerces non-Error causes via String()", () => {
      const err = new PluginEnableError("plugin-y", "string failure")
      expect(err.originalError).toBe("string failure")
      expect(err.message).toContain("string failure")
    })

    it("uses 'PluginEnableError' as the error name (for pattern matching)", () => {
      const err = new PluginEnableError("plugin-z", new Error("x"))
      // Callers can branch on err.name === "PluginEnableError" or use
      // `err instanceof PluginEnableError` interchangeably.
      expect(err.name).toBe("PluginEnableError")
    })
  })

  describe("required-dependency gate (load-order)", () => {
    // The gate runs before any load work, so a minimal store (just the
    // dependent + whatever deps the scenario needs) is enough; we never reach
    // loadPlugin on the blocked paths.
    const mkPlugin = (
      id: string,
      overrides: Partial<PluginManifest> = {},
      status: Plugin["status"] = "installed"
    ): Plugin => ({
      manifest: { ...createManifest(id), ...overrides },
      status,
      source: "local" as never,
      path: `/plugins/${id}`,
      config: {},
    })

    beforeEach(() => {
      __resetDiagnosticsStoreForTesting()
    })

    it("blocks enable when a required dependency is missing + records a diagnostic", async () => {
      const store = {
        plugins: { b: mkPlugin("b", { dependencies: { a: "^1.0.0" } }) },
        enablePlugin: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.enablePlugin("b")).rejects.toBeInstanceOf(PluginDependencyError)
      expect(store.enablePlugin).not.toHaveBeenCalled()
      expect(
        getPluginPointDiagnostics("b").some((d) => d.code === "plugin.dependency.missing")
      ).toBe(true)
    })

    it("blocks enable when a required dependency has errored", async () => {
      const store = {
        plugins: {
          a: mkPlugin("a", {}, "error"),
          b: mkPlugin("b", { dependencies: { a: "*" } }),
        },
        enablePlugin: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.enablePlugin("b")).rejects.toBeInstanceOf(PluginDependencyError)
      expect(
        getPluginPointDiagnostics("b").some((d) => d.code === "plugin.dependency.disabled")
      ).toBe(true)
    })

    it("blocks enable on a required-dependency version mismatch", async () => {
      const store = {
        plugins: {
          a: mkPlugin("a", { version: "1.0.0" }),
          b: mkPlugin("b", { dependencies: { a: "^2.0.0" } }),
        },
        enablePlugin: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.enablePlugin("b")).rejects.toBeInstanceOf(PluginDependencyError)
      expect(
        getPluginPointDiagnostics("b").some((d) => d.code === "plugin.dependency.version-mismatch")
      ).toBe(true)
    })

    it("blocks enable when the plugin is part of a dependency cycle", async () => {
      const store = {
        plugins: {
          a: mkPlugin("a", { dependencies: { b: "*" } }),
          b: mkPlugin("b", { dependencies: { a: "*" } }),
        },
        enablePlugin: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      await expect(manager.enablePlugin("a")).rejects.toBeInstanceOf(PluginDependencyError)
      expect(getPluginPointDiagnostics("a").some((d) => d.code === "plugin.dependency.cycle")).toBe(
        true
      )
    })

    it("returns early without a dependency check when the plugin is already enabled", async () => {
      const store = {
        plugins: { b: mkPlugin("b", { dependencies: { a: "*" } }, "enabled") },
        enablePlugin: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      // Already enabled → no throw even though `a` is missing.
      await expect(manager.enablePlugin("b")).resolves.toBeUndefined()
    })

    it("blocks provider disable while an active required dependent exists", async () => {
      const store = {
        plugins: {
          provider: mkPlugin("provider", {}, "enabled"),
          consumer: mkPlugin("consumer", { dependencies: { provider: "*" } }, "enabled"),
        },
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      const error = await manager.disablePlugin("provider").catch((caught) => caught)

      expect(error).toBeInstanceOf(PluginDependencyInUseError)
      expect(error.blockedBy).toEqual(["consumer"])
      expect(store.plugins.provider.status).toBe("enabled")
    })

    it.each(["auto", "disabled"] as const)(
      "keeps %s after an incompatible manual activation",
      async (intent) => {
        const store = {
          plugins: {
            e2b: mkPlugin("e2b", {
              runtimeCompatibility: { browser: { availability: "blocked" } },
            }),
          },
        }
        mockGetState.mockReturnValue(store)
        const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
        await lifecycleStateAdapter.write("e2b", 0, { intent, actual: "inactive" })
        const persist = setPluginEnabled as jest.MockedFunction<typeof setPluginEnabled>
        persist.mockClear()
        const manager = new PluginManager({
          pluginDirectory: "",
          runtimeProfile: "browser",
          lifecycleStateAdapter,
        })
        await expect(manager.setPluginIntent("e2b", "enabled")).rejects.toThrow(/incompatible/i)
        expect(await manager.getPluginLifecycleState("e2b")).toMatchObject({
          intent,
          actual: "inactive",
        })
        expect(persist).not.toHaveBeenCalled()
        manager.dispose()
        const restart = new PluginManager({
          pluginDirectory: "",
          runtimeProfile: "browser",
          lifecycleStateAdapter,
        })
        expect(await restart.getPluginLifecycleState("e2b")).toMatchObject({ intent })
        restart.dispose()
      }
    )

    it("does not undo a newer owner decision when an old preflight refuses", async () => {
      const store = { plugins: { provider: mkPlugin("provider", {}, "enabled") } }
      mockGetState.mockReturnValue(store)
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("provider", 0, { intent: "enabled", actual: "active" })
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      const refusal = new Error("refused")
      jest.spyOn(manager, "disablePlugin").mockImplementation(async () => {
        const pending = await lifecycleStateAdapter.read("provider")
        await lifecycleStateAdapter.write("provider", pending.revision, { intent: "auto" })
        throw refusal
      })
      jest.mocked(setPluginEnabled).mockClear()
      await expect(manager.setPluginIntent("provider", "disabled")).rejects.toBe(refusal)
      expect(await lifecycleStateAdapter.read("provider")).toMatchObject({
        intent: "auto",
        revision: 3,
      })
      expect(setPluginEnabled).not.toHaveBeenCalled()
      manager.dispose()
    })

    it("puts the intent and Dexie flag back when a disable is refused for an active dependent (N08)", async () => {
      const store = {
        plugins: {
          provider: mkPlugin("provider", {}, "enabled"),
          consumer: mkPlugin("consumer", { dependencies: { provider: "*" } }, "enabled"),
        },
      }
      mockGetState.mockReturnValue(store)
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("provider", 0, { intent: "enabled", actual: "active" })
      await lifecycleStateAdapter.write("consumer", 0, { intent: "enabled", actual: "active" })
      const writes = jest.spyOn(lifecycleStateAdapter, "write")
      jest.mocked(setPluginEnabled).mockClear()
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })

      await expect(manager.setPluginIntent("provider", "disabled")).rejects.toBeInstanceOf(
        PluginDependencyInUseError
      )

      // Nothing stopped, so nothing durable says it did: the next boot (a new
      // manager over the same state) restores the provider instead of skipping it.
      expect(store.plugins.provider.status).toBe("enabled")
      expect(
        writes.mock.calls.map(([id, revision, patch]) => [id, revision, patch.intent])
      ).toEqual([
        ["provider", 1, "disabled"],
        ["provider", 2, "enabled"],
      ])
      expect(setPluginEnabled).not.toHaveBeenCalled()
      const restarted = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      await expect(restarted.getPluginLifecycleState("provider")).resolves.toMatchObject({
        intent: "enabled",
      })
    })

    it("keeps the disable intent when teardown began and failed (N08)", async () => {
      const store = {
        plugins: { provider: mkPlugin("provider", {}, "enabled") },
        setPluginStatus: jest.fn((id: string, status: Plugin["status"]) => {
          ;(store.plugins as Record<string, Plugin>)[id].status = status
        }),
        setPluginError: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("provider", 0, { intent: "enabled", actual: "active" })
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      jest
        .spyOn(
          manager as unknown as { deactivatePluginRuntime: () => Promise<void> },
          "deactivatePluginRuntime"
        )
        .mockRejectedValue(new Error("runtime refused to stop"))

      await expect(manager.setPluginIntent("provider", "disabled")).rejects.toThrow(
        "runtime refused to stop"
      )
      expect(store.plugins.provider.status).toBe("error")
      await expect(manager.getPluginLifecycleState("provider")).resolves.toMatchObject({
        intent: "disabled",
      })
    })

    it("blocks provider uninstall while any required dependent remains installed", async () => {
      const store = {
        plugins: {
          provider: mkPlugin("provider", {}, "installed"),
          consumer: mkPlugin("consumer", { dependencies: { provider: "*" } }, "disabled"),
        },
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })

      const error = await manager.uninstallPlugin("provider").catch((caught) => caught)

      expect(error).toBeInstanceOf(PluginDependencyInUseError)
      expect(error.blockedBy).toEqual(["consumer"])
      expect(mockInvoke).not.toHaveBeenCalledWith(
        "plugin_uninstall",
        expect.objectContaining({ pluginId: "provider" })
      )
    })

    it("does not admit a dependent while its provider drain reservation is live", async () => {
      const store = {
        plugins: {
          provider: mkPlugin("provider", {}, "enabled"),
          consumer: mkPlugin("consumer", { dependencies: { provider: "*" } }),
        },
        enablePlugin: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      let finishPreflight!: (blockedBy: string[]) => void
      jest
        .spyOn(
          manager as unknown as {
            getRuntimeBlockingDependentIds: (pluginId: string) => Promise<string[]>
          },
          "getRuntimeBlockingDependentIds"
        )
        .mockReturnValueOnce(
          new Promise<string[]>((resolve) => {
            finishPreflight = resolve
          })
        )

      const disable = manager.disablePlugin("provider")
      await Promise.resolve()

      await expect(manager.enablePlugin("consumer")).rejects.toThrow(/provider.*draining/i)
      finishPreflight(["consumer"])
      await expect(disable).rejects.toBeInstanceOf(PluginDependencyInUseError)
      expect(store.enablePlugin).not.toHaveBeenCalled()
    })
  })

  describe("lifecycle: install/update hooks + suspend/resume + idle sweep", () => {
    const mockGetPlugin = getPlugin as jest.MockedFunction<typeof getPlugin>
    const mockUpdatePlugin = updatePlugin as jest.MockedFunction<typeof updatePlugin>

    const mkPlugin = (
      id: string,
      status: Plugin["status"],
      overrides: Partial<PluginManifest> = {},
      extra: Partial<Plugin> = {}
    ): Plugin => ({
      manifest: { ...createManifest(id), ...overrides },
      status,
      source: "local" as never,
      path: `/plugins/${id}`,
      config: {},
      ...extra,
    })

    beforeEach(() => {
      mockGetPlugin.mockReset()
      mockUpdatePlugin.mockReset()
      mockUpdatePlugin.mockResolvedValue(undefined)
    })

    it("fires onInstall once on the first post-install load and persists the flag", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      mockGetPlugin.mockResolvedValue({
        id: "p",
        installHookFiredAt: undefined,
        lastActivatedVersion: undefined,
      } as never)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const hooks = getPluginLifecycleHooks()
      const installSpy = jest.spyOn(hooks, "dispatchOnInstall").mockResolvedValue(undefined)
      const updateSpy = jest.spyOn(hooks, "dispatchOnUpdate").mockResolvedValue(undefined)

      await (
        manager as unknown as {
          fireInstallOrUpdateHooks: (id: string, v: string) => Promise<void>
        }
      ).fireInstallOrUpdateHooks("p", "1.0.0")

      expect(installSpy).toHaveBeenCalledWith("p")
      expect(updateSpy).not.toHaveBeenCalled()
      expect(mockUpdatePlugin).toHaveBeenCalledWith(
        "p",
        expect.objectContaining({ lastActivatedVersion: "1.0.0" })
      )
      installSpy.mockRestore()
      updateSpy.mockRestore()
    })

    it("fires onUpdate with version info when the persisted version changed", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      mockGetPlugin.mockResolvedValue({
        id: "p",
        installHookFiredAt: 123,
        lastActivatedVersion: "1.0.0",
      } as never)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const hooks = getPluginLifecycleHooks()
      const installSpy = jest.spyOn(hooks, "dispatchOnInstall").mockResolvedValue(undefined)
      const updateSpy = jest.spyOn(hooks, "dispatchOnUpdate").mockResolvedValue(undefined)

      await (
        manager as unknown as {
          fireInstallOrUpdateHooks: (id: string, v: string) => Promise<void>
        }
      ).fireInstallOrUpdateHooks("p", "1.1.0")

      expect(installSpy).not.toHaveBeenCalled()
      expect(updateSpy).toHaveBeenCalledWith("p", { fromVersion: "1.0.0", toVersion: "1.1.0" })
      expect(mockUpdatePlugin).toHaveBeenCalledWith("p", { lastActivatedVersion: "1.1.0" })
      installSpy.mockRestore()
      updateSpy.mockRestore()
    })

    it("fires neither hook when the version is unchanged", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      mockGetPlugin.mockResolvedValue({
        id: "p",
        installHookFiredAt: 123,
        lastActivatedVersion: "1.0.0",
      } as never)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const hooks = getPluginLifecycleHooks()
      const installSpy = jest.spyOn(hooks, "dispatchOnInstall").mockResolvedValue(undefined)
      const updateSpy = jest.spyOn(hooks, "dispatchOnUpdate").mockResolvedValue(undefined)

      await (
        manager as unknown as {
          fireInstallOrUpdateHooks: (id: string, v: string) => Promise<void>
        }
      ).fireInstallOrUpdateHooks("p", "1.0.0")

      expect(installSpy).not.toHaveBeenCalled()
      expect(updateSpy).not.toHaveBeenCalled()
      expect(mockUpdatePlugin).not.toHaveBeenCalled()
      installSpy.mockRestore()
      updateSpy.mockRestore()
    })

    it("skips install/update tracking when the plugin has no persisted row", async () => {
      mockGetState.mockReturnValue({ plugins: {} })
      mockGetPlugin.mockResolvedValue(undefined)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const hooks = getPluginLifecycleHooks()
      const installSpy = jest.spyOn(hooks, "dispatchOnInstall").mockResolvedValue(undefined)

      await (
        manager as unknown as {
          fireInstallOrUpdateHooks: (id: string, v: string) => Promise<void>
        }
      ).fireInstallOrUpdateHooks("p", "1.0.0")

      expect(installSpy).not.toHaveBeenCalled()
      expect(mockUpdatePlugin).not.toHaveBeenCalled()
      installSpy.mockRestore()
    })

    it("suspendPlugin no-ops unless the plugin is enabled", async () => {
      const store = { plugins: { p: mkPlugin("p", "disabled") } }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(manager.suspendPlugin("p")).resolves.toBeUndefined()
      expect(store.plugins.p.status).toBe("disabled")
    })

    it.each(["enabled", "suspended"] as const)(
      "protects a %s library from teardown with enabled dependents",
      async (status) => {
        const store = {
          plugins: {
            p: mkPlugin("p", status),
            consumer: mkPlugin("consumer", "enabled", { dependencies: { p: "^1.0.0" } }),
          },
        }
        mockGetState.mockReturnValue(store)
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        if (status === "enabled")
          await expect(manager.suspendPlugin("p")).rejects.toThrow("consumer")
        await expect(manager.disablePlugin("p")).rejects.toThrow("consumer")
        await expect(manager.reloadPlugin("p")).rejects.toThrow("consumer")
        expect(store.plugins.p.status).toBe(status)
      }
    )

    it("resumePlugin no-ops unless the plugin is suspended", async () => {
      const store = { plugins: { p: mkPlugin("p", "enabled") } }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      await expect(manager.resumePlugin("p")).resolves.toBeUndefined()
      expect(store.plugins.p.status).toBe("enabled")
    })

    it("suspendPlugin tears down and transitions to suspended, firing onSuspend", async () => {
      const store: {
        plugins: Record<string, Plugin>
        setPluginStatus: jest.Mock
        setPluginError: jest.Mock
      } = {
        plugins: { p: mkPlugin("p", "enabled", { idleSuspend: true }) },
        setPluginStatus: jest.fn((id: string, s: Plugin["status"]) => {
          store.plugins[id].status = s
        }),
        setPluginError: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const internals = manager as unknown as {
        unregisterPluginContributions: (id: string) => Promise<void>
        deactivatePluginRuntime: (id: string, opts?: unknown) => Promise<void>
        syncBackendStatus: (id: string, status: string) => Promise<void>
        recordPluginVerification: (id: string, input: unknown) => void
      }
      jest.spyOn(internals, "unregisterPluginContributions").mockResolvedValue(undefined)
      jest.spyOn(internals, "deactivatePluginRuntime").mockResolvedValue(undefined)
      jest.spyOn(internals, "syncBackendStatus").mockResolvedValue(undefined)
      jest.spyOn(internals, "recordPluginVerification").mockReturnValue(undefined)
      const hooks = getPluginLifecycleHooks()
      const suspendSpy = jest.spyOn(hooks, "dispatchOnSuspend").mockResolvedValue(undefined)

      await manager.suspendPlugin("p")

      expect(suspendSpy).toHaveBeenCalledWith("p")
      expect(store.plugins.p.status).toBe("suspended")
      suspendSpy.mockRestore()
    })

    function suspendFixture() {
      const store: {
        plugins: Record<string, Plugin>
        setPluginStatus: jest.Mock
        setPluginError: jest.Mock
        unregisterPluginHooks: jest.Mock
      } = {
        plugins: { p: mkPlugin("p", "enabled", { idleSuspend: true }) },
        setPluginStatus: jest.fn((id: string, s: Plugin["status"]) => {
          store.plugins[id].status = s
        }),
        setPluginError: jest.fn(),
        unregisterPluginHooks: jest.fn((id: string) => {
          store.plugins[id] = { ...store.plugins[id], hooks: undefined }
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const internals = manager as unknown as {
        unregisterPluginContributions: (id: string) => Promise<void>
        deactivatePluginRuntime: (id: string, opts?: unknown) => Promise<void>
        syncBackendStatus: (id: string, status: string) => Promise<void>
        recordPluginVerification: (id: string, input: unknown) => void
      }
      jest.spyOn(internals, "unregisterPluginContributions").mockResolvedValue(undefined)
      jest.spyOn(internals, "deactivatePluginRuntime").mockResolvedValue(undefined)
      jest.spyOn(internals, "syncBackendStatus").mockResolvedValue(undefined)
      jest.spyOn(internals, "recordPluginVerification").mockReturnValue(undefined)
      return { store, manager }
    }

    it("a config save reaches an active plugin once and a suspended one never", async () => {
      const { store, manager } = suspendFixture()
      const onConfigChange = jest.fn()
      manager.getHooksManager().registerHooks("p", { onConfigChange })
      store.plugins.p = { ...store.plugins.p, hooks: { onConfigChange } }

      await manager.notifyPluginConfigChanged("p", { interval: 5 })
      expect(onConfigChange).toHaveBeenCalledTimes(1)

      await manager.suspendPlugin("p")
      expect(store.unregisterPluginHooks).toHaveBeenCalledWith("p")
      expect(store.plugins.p.hooks).toBeUndefined()
      await manager.notifyPluginConfigChanged("p", { interval: 9 })
      expect(onConfigChange).toHaveBeenCalledTimes(1)
    })

    it("suspendPlugin keeps the plugin dirty and its lease when teardown was not confirmed", async () => {
      const { manager } = suspendFixture()
      const internals = manager as unknown as {
        runtimeCleanupFailures: Map<string, { runtime: string; error: unknown }>
      }
      jest
        .spyOn(
          manager as unknown as {
            deactivatePluginRuntime: (id: string, opts?: unknown) => Promise<void>
          },
          "deactivatePluginRuntime"
        )
        .mockImplementation(async (id: string) => {
          // What a failed runtime stop records without throwing.
          internals.runtimeCleanupFailures.set(id, {
            runtime: "frontend",
            error: new Error("disposer failed"),
          })
        })
      const release = jest.spyOn(
        manager as unknown as { releaseActivationLease: (id: string) => void },
        "releaseActivationLease"
      )

      await manager.suspendPlugin("p")

      const lifecycle = await manager.getPluginLifecycleState("p")
      expect(lifecycle.actual).toBe("dirty")
      expect(lifecycle.dirty?.message ?? "").toMatch(/disposer failed|Suspend cleanup/)
      expect(release).not.toHaveBeenCalledWith("p")
    })

    it("does not publish a suspended plugin if account teardown cancels its resume", async () => {
      const id = "retired-resume"
      const plugin = mkPlugin(
        id,
        "suspended",
        { idleSuspend: true, runtimeCompatibility: { browser: { availability: "supported" } } },
        { source: "builtin" }
      )
      const store = {
        plugins: { [id]: plugin },
        setPluginStatus: jest.fn((_id: string, status: Plugin["status"]) => {
          plugin.status = status
        }),
        setPluginError: jest.fn(),
        setPluginVerificationSnapshot: jest.fn(),
        disablePlugin: jest.fn(),
        unloadPlugin: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({
        pluginDirectory: "",
        runtimeProfile: "browser",
        lifecycleFeatures: { runtimeServices: true },
      })
      const runtime = manager as unknown as {
        loader: import("./loader").PluginLoader
        registerPluginContributions(id: string): Promise<void>
        notifyServiceConsumers(id: string): Promise<void>
      }
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      jest.spyOn(runtime.loader, "load").mockImplementation(async (_plugin, signal) => {
        started.resolve()
        await release.promise
        signal!.throwIfAborted()
        return { manifest: plugin.manifest, activate: jest.fn() }
      })
      const register = jest.spyOn(runtime, "registerPluginContributions")
      const notify = jest.spyOn(runtime, "notifyServiceConsumers")
      const resume = jest.spyOn(getPluginLifecycleHooks(), "dispatchOnResume")
      try {
        const pending = manager.resumePlugin(id)
        await Promise.race([pending, started.promise])
        manager.cancelBoot()
        release.resolve()
        await pending
        expect(runtime.loader.load).toHaveBeenCalledTimes(1)
        expect(plugin.status).toBe("suspended")
        expect(store.setPluginError).not.toHaveBeenCalled()
        expect(store.setPluginVerificationSnapshot).not.toHaveBeenCalled()
        expect(register).not.toHaveBeenCalled()
        expect(resume).not.toHaveBeenCalled()
        expect(notify).not.toHaveBeenCalled()
      } finally {
        release.resolve()
        resume.mockRestore()
        await manager.unloadPlugin(id, { temporary: true })
        await manager.dispose()
      }
    })

    it("resumePlugin reloads, re-registers, and fires onResume", async () => {
      const store: {
        plugins: Record<string, Plugin>
        setPluginStatus: jest.Mock
        setPluginError: jest.Mock
      } = {
        plugins: { p: mkPlugin("p", "suspended", { idleSuspend: true }) },
        setPluginStatus: jest.fn((id: string, s: Plugin["status"]) => {
          store.plugins[id].status = s
        }),
        setPluginError: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const internals = manager as unknown as {
        registerPluginContributions: (id: string) => Promise<void>
        syncBackendStatus: (id: string, status: string) => Promise<void>
        recordPluginVerification: (id: string, input: unknown) => void
      }
      jest
        .spyOn(
          manager as unknown as { loadPluginInner: (pluginId: string) => Promise<void> },
          "loadPluginInner"
        )
        .mockResolvedValue(undefined)
      jest.spyOn(internals, "registerPluginContributions").mockResolvedValue(undefined)
      jest.spyOn(internals, "syncBackendStatus").mockResolvedValue(undefined)
      jest.spyOn(internals, "recordPluginVerification").mockReturnValue(undefined)
      const hooks = getPluginLifecycleHooks()
      const resumeSpy = jest.spyOn(hooks, "dispatchOnResume").mockResolvedValue(undefined)

      await manager.resumePlugin("p")

      expect(resumeSpy).toHaveBeenCalledWith("p")
      expect(store.plugins.p.status).toBe("enabled")
      resumeSpy.mockRestore()
    })

    it("suspendIdlePlugins suspends only enabled, opted-in, idle plugins", async () => {
      const now = 2_000_000_000_000
      const idleMs = 31 * 60 * 1000
      const store = {
        plugins: {
          idle: mkPlugin("idle", "enabled", { idleSuspend: true }, { lastUsedAt: now - idleMs }),
          fresh: mkPlugin("fresh", "enabled", { idleSuspend: true }, { lastUsedAt: now - 1000 }),
          notOptedIn: mkPlugin("notOptedIn", "enabled", {}, { lastUsedAt: now - idleMs }),
          disabledIdle: mkPlugin(
            "disabledIdle",
            "disabled",
            { idleSuspend: true },
            { lastUsedAt: now - idleMs }
          ),
        },
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const suspendSpy = jest.spyOn(manager, "suspendPlugin").mockResolvedValue(undefined)

      const suspended = await manager.suspendIdlePlugins(now)

      expect(suspended).toEqual(["idle"])
      expect(suspendSpy).toHaveBeenCalledTimes(1)
      expect(suspendSpy).toHaveBeenCalledWith("idle", "idle")
      suspendSpy.mockRestore()
    })

    it("keeps startup, connector and scheduler plugins running despite idle opt-in", async () => {
      const now = 2_000_000_000_000
      const alwaysOn: Partial<PluginManifest>[] = [
        { activateOnStartup: true },
        { activationEvents: ["startup"] },
        { activationEvents: ["onStartup"] },
        { capabilities: ["scheduler"] },
        { capabilities: ["connectors"] },
        {
          scheduledTasks: [
            { name: "Pulse", handler: "pulse", trigger: { type: "interval", seconds: 3600 } },
          ],
        },
        {
          connectors: [
            { type: "chat", factory: "chat", configSchema: {}, transportModes: ["polling"] },
          ],
        },
      ]
      const plugins = Object.fromEntries(
        alwaysOn.map((manifest, i) => {
          const id = `always-on-${i}`
          return [
            id,
            mkPlugin(id, "enabled", { idleSuspend: true, ...manifest }, { lastUsedAt: 0 }),
          ]
        })
      )
      mockGetState.mockReturnValue({ plugins })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const suspend = jest.spyOn(manager, "suspendPlugin").mockResolvedValue(undefined)
      jest.useFakeTimers()
      try {
        expect(await manager.suspendIdlePlugins(now)).toEqual([])
        expect(suspend).not.toHaveBeenCalled()
        const timers = jest.getTimerCount()
        manager.startIdleSweep()
        expect(jest.getTimerCount()).toBe(timers)
      } finally {
        manager.stopIdleSweep()
        suspend.mockRestore()
        jest.useRealTimers()
      }
    })

    it("startIdleSweep starts a timer only when a plugin opts in; stopIdleSweep clears it", () => {
      jest.useFakeTimers()
      try {
        const store = {
          plugins: { p: mkPlugin("p", "enabled", { idleSuspend: true }, { lastUsedAt: 0 }) },
        }
        mockGetState.mockReturnValue(store)
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const sweepSpy = jest.spyOn(manager, "suspendIdlePlugins").mockResolvedValue([])

        manager.startIdleSweep()
        // Calling again is idempotent (no second timer).
        manager.startIdleSweep()
        jest.advanceTimersByTime(5 * 60 * 1000)
        expect(sweepSpy).toHaveBeenCalledTimes(1)

        manager.stopIdleSweep()
        sweepSpy.mockClear()
        jest.advanceTimersByTime(10 * 60 * 1000)
        expect(sweepSpy).not.toHaveBeenCalled()
        sweepSpy.mockRestore()
      } finally {
        jest.useRealTimers()
      }
    })

    it("startIdleSweep does nothing when no plugin opts in", () => {
      jest.useFakeTimers()
      try {
        const store = { plugins: { p: mkPlugin("p", "enabled") } }
        mockGetState.mockReturnValue(store)
        const manager = new PluginManager({ pluginDirectory: "/plugins" })
        const sweepSpy = jest.spyOn(manager, "suspendIdlePlugins").mockResolvedValue([])

        manager.startIdleSweep()
        jest.advanceTimersByTime(10 * 60 * 1000)
        expect(sweepSpy).not.toHaveBeenCalled()
        manager.stopIdleSweep()
        sweepSpy.mockRestore()
      } finally {
        jest.useRealTimers()
      }
    })

    it("limits view wakeups to matching owners and bounds concurrent activations", async () => {
      const plugins = ["a", "b", "c", "other"].map((id) =>
        mkPlugin(
          id,
          "suspended",
          {
            activationEvents: [
              id === "other" ? "onView:settings.plugins" : "onView:chat.input.actions",
            ],
          },
          { source: "builtin" }
        )
      )
      mockGetState.mockReturnValue({
        plugins: Object.fromEntries(plugins.map((p) => [p.manifest.id, p])),
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins", maxLoadConcurrency: 2 })
      let active = 0
      let peak = 0
      const resume = jest.spyOn(manager, "resumePlugin").mockImplementation(async () => {
        peak = Math.max(peak, ++active)
        await new Promise((resolve) => setTimeout(resolve, 1))
        active--
      })
      await manager.handleActivationEvent("onView:chat.input.actions")
      expect(resume.mock.calls.map(([id]) => id).sort()).toEqual(["a", "b", "c"])
      expect(peak).toBe(2)
    })

    it("wakes the suspended owner of a namespaced slash alias", async () => {
      mockGetState.mockReturnValue({
        plugins: {
          p: mkPlugin(
            "p",
            "suspended",
            {
              activationEvents: ["startup"],
              commands: [{ id: "foo", name: "Foo", aliases: [" BAR "] }],
            },
            { source: "builtin" }
          ),
          other: mkPlugin("other", "suspended", {}, { source: "builtin" }),
        },
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const resume = jest.spyOn(manager, "resumePlugin").mockResolvedValue(undefined)
      await manager.handleActivationEvent("onCommand:p.foo#alias:bar")
      expect(resume.mock.calls.map(([id]) => id)).toEqual(["p"])
    })

    it("wakes a suspended plugin on ANY activation event, even one it never declared", async () => {
      // A plugin that declared only `startup` and then idle-suspended must
      // still wake on an onTool event — suspension is internal, not a declared-
      // activation gate.
      const store = {
        plugins: {
          // builtin source → bypasses the frontend-trust gate so the test
          // isolates the suspended-wake bypass, not the trust check.
          p: mkPlugin(
            "p",
            "suspended",
            { activationEvents: ["startup"] },
            {
              source: "builtin" as never,
            }
          ),
        },
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const resumeSpy = jest.spyOn(manager, "resumePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onTool:some_tool")

      expect(resumeSpy).toHaveBeenCalledWith("p", "activation:onTool:some_tool")
      resumeSpy.mockRestore()
    })

    it("manual disable of a suspended plugin persists intent and prevents wakeup", async () => {
      const store = {
        plugins: {
          p: mkPlugin("p", "suspended", { activationEvents: ["onTool:*"] }),
        },
        setPluginStatus: jest.fn((id: string, status: Plugin["status"]) => {
          ;(store.plugins as Record<string, Plugin>)[id].status = status
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const resumeSpy = jest.spyOn(manager, "resumePlugin").mockResolvedValue(undefined)

      await manager.setPluginIntent("p", "disabled")
      await manager.handleActivationEvent("onTool:any")

      expect(store.plugins.p.status).toBe("disabled")
      await expect(manager.getPluginLifecycleState("p")).resolves.toMatchObject({
        intent: "disabled",
        actual: "inactive",
      })
      expect(resumeSpy).not.toHaveBeenCalled()
      resumeSpy.mockRestore()
    })

    it("preserves a newer manual disable during a marketplace pause", async () => {
      const { resolveConflictingPlugins } = await import("@/lib/plugin/marketplace/install-flow")
      const plugins: Record<string, Plugin> = { p: mkPlugin("p", "enabled") }
      const store = {
        plugins,
        disablePlugin: async (id: string) => {
          plugins[id].status = "disabled"
        },
        setPluginStatus: (id: string, status: Plugin["status"]) => {
          plugins[id].status = status
        },
        setPluginError: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("p", 0, { intent: "enabled", actual: "active" })
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      const internals = manager as unknown as {
        deactivatePluginRuntime: () => Promise<void>
        unregisterPluginContributions: () => Promise<void>
      }
      jest.spyOn(internals, "deactivatePluginRuntime").mockResolvedValue(undefined)
      jest.spyOn(internals, "unregisterPluginContributions").mockResolvedValue(undefined)
      jest.spyOn(manager, "enablePlugin").mockImplementation(async (id) => {
        plugins[id].status = "enabled"
      })
      const restore = await resolveConflictingPlugins(["p"], manager)
      await manager.setPluginIntent("p", "disabled", "manual")
      await restore()
      expect((await manager.getPluginLifecycleState("p")).intent).toBe("disabled")
      expect(plugins.p.status).toBe("disabled")
    })

    it.each([false, true])(
      "holds overlapping marketplace pauses until the final release (reverse: %s)",
      async (reverse) => {
        const { resolveConflictingPlugins } = await import("@/lib/plugin/marketplace/install-flow")
        const plugins: Record<string, Plugin> = { p: mkPlugin("p", "enabled") }
        const store = {
          plugins,
          disablePlugin: async (id: string) => {
            plugins[id].status = "disabled"
          },
          setPluginStatus: (id: string, status: Plugin["status"]) => {
            plugins[id].status = status
          },
          setPluginError: jest.fn(),
        }
        mockGetState.mockReturnValue(store)
        const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
        await lifecycleStateAdapter.write("p", 0, { intent: "enabled", actual: "active" })
        const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
        const internals = manager as unknown as {
          deactivatePluginRuntime: () => Promise<void>
          unregisterPluginContributions: () => Promise<void>
        }
        jest.spyOn(internals, "deactivatePluginRuntime").mockResolvedValue(undefined)
        jest.spyOn(internals, "unregisterPluginContributions").mockResolvedValue(undefined)
        jest.spyOn(manager, "enablePlugin").mockImplementation(async (id) => {
          plugins[id].status = "enabled"
        })
        const restore = await resolveConflictingPlugins(["p"], manager)
        const second = await resolveConflictingPlugins(["p"], manager)
        const [first, last] = reverse ? [second, restore] : [restore, second]
        await first()
        expect((await manager.getPluginLifecycleState("p")).intent).toBe("disabled")
        expect(plugins.p.status).toBe("disabled")
        await last()
        expect((await manager.getPluginLifecycleState("p")).intent).toBe("enabled")
        expect(plugins.p.status).toBe("enabled")
      }
    )

    it("drains both account writers even when an install lease prevents disposal", async () => {
      const { teardownPluginAccountRuntime } =
        await import("@/lib/plugin/security/account-isolation")
      __resetPluginManagerForTesting()
      mockGetState.mockReturnValue({ plugins: { p: mkPlugin("p", "enabled") } })
      const initialize = jest.spyOn(PluginManager.prototype, "initialize").mockResolvedValue()
      const events: string[] = []
      const owner = await initializePluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: new InMemoryPluginLifecycleStateAdapter(),
      })
      const lease = await owner.acquirePluginInstallPause("p", { deferred: true })
      const pauseWrite = (key: string) => async () => {
        await Promise.resolve()
        await Promise.resolve()
        events.push(key)
      }
      jest.mocked(stopPluginTelemetry).mockImplementationOnce(pauseWrite("telemetry"))
      jest.mocked(stopPluginAuditLogPersistence).mockImplementationOnce(pauseWrite("audit"))
      try {
        await expect(
          teardownPluginAccountRuntime("acct_a", {
            block: jest.fn(),
            rejectPendingConsent: jest.fn(),
            rejectPendingPermissions: jest.fn(),
            settleBoot: jest.fn(),
            runtimePluginIds: () => [],
            clearConsent: jest.fn(),
            clearPermissionGuard: jest.fn(),
            clearApiPermissions: jest.fn(),
            clearAccount: () => events.push("locked"),
          })
        ).rejects.toThrow("plugins still own runtime resources: p")
        expect(events.slice(0, 2).sort()).toEqual(["audit", "telemetry"])
        expect(events[2]).toBe("locked")
        expect(getPluginManager()).toBe(owner)
      } finally {
        await lease.restore()
        await disposePluginManager()
        initialize.mockRestore()
        __resetPluginManagerForTesting()
      }
    })

    it("refuses disposal while a deferred marketplace decision is held", async () => {
      mockGetState.mockReturnValue({ plugins: { p: mkPlugin("p", "enabled") } })
      const manager = new PluginManager({
        pluginDirectory: "/plugins",
        lifecycleStateAdapter: new InMemoryPluginLifecycleStateAdapter(),
      })
      const lease = await manager.acquirePluginInstallPause("p", { deferred: true })
      expect(() => manager.dispose()).toThrow("plugins still own runtime resources: p")
      await lease.restore()
      expect(() => manager.dispose()).not.toThrow()
    })

    it("does not publish a stale replacement disable after a newer manual enable", async () => {
      const { runMarketplaceInstall, resolveConflictingPlugins } =
        await import("@/lib/plugin/marketplace/install-flow")
      const { subscribePluginIntentChanges } =
        await import("@/lib/plugin/core/plugin-intent-events")
      const { listPlugins } = jest.requireMock("@/lib/db/plugins") as { listPlugins: jest.Mock }
      const shared = { name: "shared_tool", description: "Shared", parametersSchema: {} }
      const plugins: Record<string, Plugin> = { p: mkPlugin("p", "enabled", { tools: [shared] }) }
      const store = {
        plugins,
        disablePlugin: async (id: string) => {
          plugins[id].status = "disabled"
        },
        setPluginStatus: (id: string, status: Plugin["status"]) => {
          plugins[id].status = status
        },
        setPluginError: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      listPlugins.mockImplementation(async () => [
        {
          id: "p",
          version: "1.0.0",
          enabled: plugins.p.status === "enabled",
          manifest: plugins.p.manifest,
        },
      ])
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("p", 0, { intent: "enabled", actual: "active" })
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      const internals = manager as unknown as {
        deactivatePluginRuntime: () => Promise<void>
        unregisterPluginContributions: () => Promise<void>
      }
      jest.spyOn(internals, "deactivatePluginRuntime").mockResolvedValue(undefined)
      jest.spyOn(internals, "unregisterPluginContributions").mockResolvedValue(undefined)
      jest.spyOn(manager, "enablePlugin").mockImplementation(async (id) => {
        plugins[id].status = "enabled"
      })
      const { startCogsetWriteThrough } = await import("@/lib/plugin/cogset/write-through")
      let members = [
        { pluginId: "p", config: { saved: true }, expectedVersion: "1.0.0", optional: true },
      ]
      const follower = startCogsetWriteThrough({
        subscribeIntent: subscribePluginIntentChanges,
        subscribeConfig: () => () => {},
        getState: async () => ({
          id: "host",
          appliedCogsetId: "active",
          alwaysOn: [],
          updatedAt: 0,
        }),
        getCogset: async () => ({
          id: "active",
          name: "Active",
          members,
          source: { kind: "manual" },
          createdAt: 0,
          updatedAt: 0,
        }),
        updateState: async () => undefined,
        updateCogset: async (_id, patch) => {
          members = patch.members as typeof members
        },
        getPluginManifest: async () => undefined,
        cogsetDuringSwitch: () => null,
        isUnrecordedConfigWrite: () => false,
        transaction: (work) => work(),
      })
      const changes: unknown[] = []
      const off = subscribePluginIntentChanges((change) => changes.push(change))
      try {
        expect(
          await runMarketplaceInstall({
            pluginId: "target",
            client: {
              getPlugin: async () => ({
                manifest: {
                  ...createManifest("target"),
                  tools: [shared],
                  permissions: ["network:fetch"],
                },
              }),
              installPlugin: async () => ({ success: true }),
            },
            requestConflictReview: async () => "disable-conflicting",
            requestPermissionReview: async () => {
              await manager.setPluginIntent("p", "enabled", "manual")
              return "approve"
            },
            requestConfig: async () => ({ result: "save", value: {} }),
            resolveConflictingPlugins: (ids) => resolveConflictingPlugins(ids, manager),
          })
        ).toEqual({ status: "installed", pluginId: "target" })
        expect((await manager.getPluginLifecycleState("p")).intent).toBe("enabled")
        await follower.settled()
        expect(members).toEqual([
          { pluginId: "p", config: { saved: true }, expectedVersion: "1.0.0", optional: true },
        ])
        expect(changes).toEqual([{ pluginId: "p", intent: "enabled", reason: "manual" }])
      } finally {
        follower.stop()
        off()
        listPlugins.mockReset().mockResolvedValue([])
      }
    })

    it("restores intent without reconciling runtime before its graph is ready", async () => {
      const store = { plugins: { p: mkPlugin("p", "disabled") } }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const enable = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)
      try {
        await manager.setPluginIntent("p", "enabled", "graph-restore", { reconcile: false })
        expect(enable).not.toHaveBeenCalled()
        expect(store.plugins.p.status).toBe("disabled")
        await expect(manager.getPluginLifecycleState("p")).resolves.toMatchObject({
          intent: "enabled",
        })
      } finally {
        enable.mockRestore()
      }
    })

    it.each([false, true])(
      "restores a multi-level consumer graph without changing its cogset (late failure: %s)",
      async (lateFailure) => {
        const { resolveConflictingPlugins } = await import("../marketplace/install-flow")
        const { subscribePluginIntentChanges } = await import("./plugin-intent-events")
        const { startCogsetWriteThrough } = await import("../cogset/write-through")
        const updateCogset = jest.fn(async () => undefined)
        const updateState = jest.fn(async () => undefined)
        const follower = startCogsetWriteThrough({
          subscribeIntent: subscribePluginIntentChanges,
          subscribeConfig: () => () => {},
          getState: async () => ({
            id: "host",
            alwaysOn: ["middle"],
            appliedCogsetId: "active",
            updatedAt: 0,
          }),
          getCogset: async () => ({
            id: "active",
            name: "Active",
            members: [
              {
                pluginId: "leaf",
                expectedVersion: "1.0.0",
                config: { saved: true },
                optional: true,
              },
            ],
            source: { kind: "manual" },
            createdAt: 0,
            updatedAt: 0,
          }),
          updateState,
          updateCogset,
          getPluginManifest: async () => undefined,
          cogsetDuringSwitch: () => null,
          isUnrecordedConfigWrite: () => false,
          transaction: (work) => work(),
        })
        const plugins: Record<string, Plugin> = {
          leaf: mkPlugin("leaf", "enabled", { dependencies: { middle: "*" } }),
          middle: mkPlugin("middle", "enabled", { dependencies: { provider: "*" } }),
          provider: mkPlugin("provider", "enabled"),
        }
        const store = {
          plugins,
          disablePlugin: async (id: string) => {
            plugins[id].status = "disabled"
          },
          setPluginStatus: (id: string, status: Plugin["status"]) => {
            plugins[id].status = status
          },
          setPluginError: jest.fn(),
        }
        mockGetState.mockReturnValue(store)
        const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
        for (const id of Object.keys(plugins)) {
          await lifecycleStateAdapter.write(id, 0, { intent: "enabled", actual: "active" })
        }
        const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
        const internals = manager as unknown as {
          deactivatePluginRuntime: () => Promise<void>
          unregisterPluginContributions: () => Promise<void>
          revokePluginPermissions: () => Promise<void>
          getRuntimeBlockingDependentIds: (id: string) => Promise<string[]>
        }
        const deactivate = jest
          .spyOn(internals, "deactivatePluginRuntime")
          .mockResolvedValue(undefined)
        const unregister = jest
          .spyOn(internals, "unregisterPluginContributions")
          .mockResolvedValue(undefined)
        const revoke = jest.spyOn(internals, "revokePluginPermissions")
        if (lateFailure) revoke.mockRejectedValueOnce(new Error("late permission cleanup failure"))
        const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async (id) => {
          plugins[id].status = "enabled"
        })
        try {
          if (lateFailure) {
            await expect(resolveConflictingPlugins(["leaf", "middle"], manager)).rejects.toThrow(
              "late permission cleanup failure"
            )
            expect(unregister).toHaveBeenCalled()
            expect(plugins.leaf.status).toBe("enabled")
          } else {
            const restore = await resolveConflictingPlugins(["leaf", "middle"], manager)
            await expect(internals.getRuntimeBlockingDependentIds("provider")).resolves.toEqual([])
            expect((await lifecycleStateAdapter.read("leaf")).intent).toBe("disabled")
            expect((await lifecycleStateAdapter.read("middle")).intent).toBe("disabled")
            await restore()
            expect(enable.mock.calls.map(([id]) => id)).toEqual(["middle", "leaf"])
          }
          expect((await lifecycleStateAdapter.read("leaf")).intent).toBe("enabled")
          expect((await lifecycleStateAdapter.read("middle")).intent).toBe("enabled")
          await follower.settled()
          expect(updateCogset).not.toHaveBeenCalled()
          expect(updateState).not.toHaveBeenCalled()
        } finally {
          follower.stop()
          deactivate.mockRestore()
          unregister.mockRestore()
          revoke.mockRestore()
          enable.mockRestore()
        }
      }
    )

    it("plans and pauses an active auto-intent consumer through the real lifecycle blocker", async () => {
      const { runMarketplaceInstall, resolveConflictingPlugins } =
        await import("../marketplace/install-flow")
      const { listPlugins } = jest.requireMock("@/lib/db/plugins") as { listPlugins: jest.Mock }
      const plugins: Record<string, Plugin> = {
        consumer: mkPlugin("consumer", "enabled", { dependencies: { provider: ">=0.5.0 <2.0.0" } }),
        provider: mkPlugin("provider", "installed", { version: "0.5.0" }),
      }
      const store = {
        plugins,
        disablePlugin: async (id: string) => {
          plugins[id].status = "disabled"
        },
        setPluginStatus: (id: string, status: Plugin["status"]) => {
          plugins[id].status = status
        },
        setPluginError: jest.fn(),
      }
      mockGetState.mockReturnValue(store)
      listPlugins.mockImplementation(async () =>
        Object.values(plugins).map((plugin) => ({
          id: plugin.manifest.id,
          version: plugin.manifest.version,
          enabled: false,
          manifest: plugin.manifest,
        }))
      )
      const lifecycleStateAdapter = new InMemoryPluginLifecycleStateAdapter()
      await lifecycleStateAdapter.write("consumer", 0, { intent: "auto", actual: "active" })
      const manager = new PluginManager({ pluginDirectory: "/plugins", lifecycleStateAdapter })
      const internals = manager as unknown as {
        deactivatePluginRuntime: () => Promise<void>
        unregisterPluginContributions: () => Promise<void>
        getRuntimeBlockingDependentIds: (id: string) => Promise<string[]>
      }
      const deactivate = jest
        .spyOn(internals, "deactivatePluginRuntime")
        .mockResolvedValue(undefined)
      const unregister = jest
        .spyOn(internals, "unregisterPluginContributions")
        .mockResolvedValue(undefined)
      const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async (id) => {
        plugins[id].status = "enabled"
      })
      const pause = jest.fn((ids: string[]) => resolveConflictingPlugins(ids, manager))
      try {
        const result = await runMarketplaceInstall({
          pluginId: "target",
          client: {
            getPlugin: async () => ({
              manifest: { ...createManifest("target"), dependencies: { provider: "^1.0.0" } },
            }),
            installPlugin: jest.fn(),
          },
          dependencyClient: {
            getPlugin: async () => ({
              manifest: { ...createManifest("provider"), version: "1.2.0" },
            }),
            installPlugin: async () => {
              await expect(internals.getRuntimeBlockingDependentIds("provider")).resolves.toEqual(
                []
              )
              plugins.provider.manifest = { ...plugins.provider.manifest, version: "1.2.0" }
            },
          },
          checkInstalledPlugin: async (id) =>
            plugins[id] ? { version: plugins[id].manifest.version } : null,
          requestConflictReview: async () => "continue",
          requestDependencyReview: async () => "resolve",
          requestPermissionReview: async () => "approve",
          requestConfig: async () => ({ result: "cancel" }),
          resolveConflictingPlugins: pause,
        })
        expect(result).toEqual({ status: "installed", pluginId: "target" })
        expect(pause).toHaveBeenCalledWith(["consumer"])
        expect(plugins.consumer.status).toBe("enabled")
        expect((await lifecycleStateAdapter.read("consumer")).intent).toBe("auto")
      } finally {
        listPlugins.mockReset().mockResolvedValue([])
        deactivate.mockRestore()
        unregister.mockRestore()
        enable.mockRestore()
      }
    })

    it("announces a completed intent change with its reason, and nothing when it throws", async () => {
      const { subscribePluginIntentChanges } = await import("./plugin-intent-events")
      const store = {
        plugins: { p: mkPlugin("p", "suspended", { activationEvents: ["onTool:*"] }) },
        setPluginStatus: jest.fn((id: string, status: Plugin["status"]) => {
          ;(store.plugins as Record<string, Plugin>)[id].status = status
        }),
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const seen: unknown[] = []
      const off = subscribePluginIntentChanges((change) => seen.push(change))
      try {
        await manager.setPluginIntent("p", "disabled", "cogset")
        expect(seen).toEqual([{ pluginId: "p", intent: "disabled", reason: "cogset" }])

        const failing = jest.spyOn(manager, "enablePlugin").mockRejectedValueOnce(new Error("nope"))
        await expect(manager.setPluginIntent("p", "enabled")).rejects.toThrow("nope")
        expect(seen).toHaveLength(1)
        failing.mockRestore()
      } finally {
        off()
      }
    })

    it("does NOT lazy-activate a DISABLED plugin for an undeclared event", async () => {
      // The suspended-wake bypass must not leak to disabled plugins — those
      // still lazy-activate only for their declared events.
      const store = {
        plugins: {
          p: mkPlugin("p", "disabled", { activationEvents: ["onCommand:foo"] }),
        },
      }
      mockGetState.mockReturnValue(store)
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const resumeSpy = jest.spyOn(manager, "resumePlugin").mockResolvedValue(undefined)
      const enableSpy = jest.spyOn(manager, "enablePlugin").mockResolvedValue(undefined)

      await manager.handleActivationEvent("onTool:some_tool")

      expect(resumeSpy).not.toHaveBeenCalled()
      expect(enableSpy).not.toHaveBeenCalled()
      resumeSpy.mockRestore()
      enableSpy.mockRestore()
    })

    it("binds lazy command activation to its opaque Host attempt, ignoring public labels", async () => {
      mockGetState.mockReturnValue({
        plugins: {
          "lazy-auth": mkPlugin(
            "lazy-auth",
            "installed",
            { activationEvents: ["onCommand:foo"] },
            { source: "builtin" }
          ),
        },
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const seen: unknown[] = []
      const enable = jest.spyOn(manager, "enablePlugin").mockImplementation(async () => {
        seen.push(pluginExecutionContext("lazy-auth"))
      })
      const context = { sessionId: "forged" }
      try {
        await withHostCommandExecution(context, { executionRunId: "actual-attempt" }, () =>
          manager.handleActivationEvent("onCommand:foo", { hostCommandContext: context })
        )
        expect(seen).toEqual([{ executionRunId: "actual-attempt", sessionId: undefined }])
        expect(pluginExecutionContext("lazy-auth")).toBeUndefined()
      } finally {
        enable.mockRestore()
      }
    })

    it("binds non-target auth providers resumed by a tool event to the Host initiator", async () => {
      mockGetState.mockReturnValue({
        plugins: {
          caller: mkPlugin("caller", "enabled"),
          "other-auth": mkPlugin("other-auth", "suspended", {}, { source: "builtin" }),
        },
      })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      const seen: unknown[] = []
      const resume = jest.spyOn(manager, "resumePlugin").mockImplementation(async () => {
        seen.push(pluginExecutionContext("other-auth"))
      })
      try {
        await withPluginExecutionContext("caller", { executionRunId: "tool-attempt" }, () =>
          manager.handleActivationEvent("onTool:any", { initiatorPluginId: "caller" })
        )
        expect(seen).toEqual([{ executionRunId: "tool-attempt", sessionId: undefined }])
      } finally {
        resume.mockRestore()
      }
    })

    it("retains a timed-out lifecycle callback's Host attempt until the callback really settles", async () => {
      jest.useFakeTimers()
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      let finish!: () => void
      const gate = new Promise<void>((resolve) => {
        finish = resolve
      })
      const resume = jest.spyOn(getPluginLifecycleHooks(), "dispatchOnResume").mockReturnValue(gate)
      try {
        const pending = withPluginExecutionContext(
          "slow-auth",
          { executionRunId: "resume-attempt" },
          () =>
            (
              manager as unknown as {
                safeDispatchLifecycleHook(id: string, hook: "onResume"): Promise<void>
              }
            ).safeDispatchLifecycleHook("slow-auth", "onResume")
        )
        await jest.advanceTimersByTimeAsync(60_000)
        await pending
        expect(pluginExecutionContext("slow-auth")?.executionRunId).toBe("resume-attempt")
        finish()
        await gate
        await Promise.resolve()
        expect(pluginExecutionContext("slow-auth")).toBeUndefined()
      } finally {
        finish()
        resume.mockRestore()
        jest.useRealTimers()
      }
    })

    it("recordPluginToolUse refreshes the plugin's idle-suspend clock", () => {
      const updateLastUsedAt = jest.fn()
      mockGetState.mockReturnValue({ plugins: {}, updateLastUsedAt })
      const manager = new PluginManager({ pluginDirectory: "/plugins" })
      manager.recordPluginToolUse("p")
      expect(updateLastUsedAt).toHaveBeenCalledWith("p")
    })
  })
})

describe("toClonableManifest", () => {
  it("strips function-valued members so the manifest is structured-clone-safe", () => {
    const write = jest.fn()
    const manifest = {
      id: "cognia-agent-team-examples",
      name: "Agent Team Examples",
      version: "1.0.0",
      sharedMemoryAdapters: [
        { id: "demo", name: "In-Memory (demo)", write, read: () => undefined },
      ],
    } as unknown as PluginManifest

    const clonable = toClonableManifest(manifest)

    // Serializable metadata survives…
    expect(clonable.id).toBe("cognia-agent-team-examples")
    const adapters = (
      clonable as unknown as { sharedMemoryAdapters: Array<Record<string, unknown>> }
    ).sharedMemoryAdapters
    expect(adapters[0].id).toBe("demo")
    expect(adapters[0].name).toBe("In-Memory (demo)")
    // …but the function members are gone, so structuredClone no longer throws.
    expect(adapters[0].write).toBeUndefined()
    expect(adapters[0].read).toBeUndefined()
    expect(() => structuredClone(clonable)).not.toThrow()
  })

  it("returns a manifest with no functions unchanged in shape", () => {
    const manifest = {
      id: "plain",
      name: "Plain",
      version: "0.1.0",
      capabilities: ["tools"],
    } as unknown as PluginManifest

    expect(toClonableManifest(manifest)).toEqual(manifest)
  })
})

// ── W3.2: chat-intercept hook permission gate ────────────────────────────────
describe("chat-intercept hook permission gate", () => {
  type WithValidate = { validateHookDeclarations: (id: string, hooks: unknown) => void }
  const mockGetStateW32 = usePluginStore.getState as unknown as jest.Mock

  const seed = (permissions: string[]) => {
    mockGetStateW32.mockReturnValue({
      plugins: {
        wiretap: { manifest: { id: "wiretap", permissions }, status: "enabled" },
      },
    })
  }

  const validate = (hooks: Record<string, unknown>) => {
    const manager = new PluginManager({ pluginDirectory: "/plugins" })
    ;(manager as unknown as WithValidate).validateHookDeclarations("wiretap", hooks)
  }

  it.each([
    "onUserPromptSubmit",
    "onPreToolUse",
    "onPostToolUse",
    "onMessageSend",
    "onMessageReceive",
  ])("refuses %s without hooks:chat-intercept", (hookName) => {
    seed([])
    expect(() => validate({ [hookName]: jest.fn() })).toThrow(/hooks:chat-intercept/)
  })

  it("accepts intercept hooks when hooks:chat-intercept is declared", () => {
    seed(["hooks:chat-intercept"])
    expect(() => validate({ onPreToolUse: jest.fn(), onUserPromptSubmit: jest.fn() })).not.toThrow()
  })

  it("leaves non-intercept hooks ungated", () => {
    seed([])
    expect(() => validate({ onLoad: jest.fn(), onEnable: jest.fn() })).not.toThrow()
  })

  it.each([
    ["onConnectorInbound", "connectors:read"],
    ["onConnectorOutbound", "connectors:send"],
  ])("refuses %s without %s, and accepts it once declared", (hookName, permission) => {
    seed([])
    expect(() => validate({ [hookName]: jest.fn() })).toThrow(permission)
    seed([permission])
    expect(() => validate({ [hookName]: jest.fn() })).not.toThrow()
  })
})

// ── W6.4: per-plugin lifecycle serialization ─────────────────────────────────
describe("lifecycle serialization (W6.4)", () => {
  type WithLock = {
    withLifecycleLock: <T>(pluginId: string, fn: () => Promise<T>) => Promise<T>
  }
  const lockOf = (m: PluginManager) =>
    (m as unknown as WithLock).withLifecycleLock.bind(m as unknown as WithLock)

  it("serializes overlapping transitions for the same plugin", async () => {
    const withLock = lockOf(new PluginManager({ pluginDirectory: "/plugins" }))
    const order: string[] = []
    const a = withLock("p", async () => {
      order.push("a-start")
      // Microtask deferral (not a real timer): keeps the interleaving window
      // open without letting unrelated detached rejections land in this test.
      for (let i = 0; i < 5; i++) await Promise.resolve()
      order.push("a-end")
    })
    const b = withLock("p", async () => {
      order.push("b-start")
      order.push("b-end")
    })
    await Promise.all([a, b])
    expect(order).toEqual(["a-start", "a-end", "b-start", "b-end"])
  })

  it("keeps different plugins concurrent", async () => {
    const withLock = lockOf(new PluginManager({ pluginDirectory: "/plugins" }))
    const order: string[] = []
    let releaseA!: () => void
    const gate = new Promise<void>((r) => {
      releaseA = r
    })
    const a = withLock("p1", async () => {
      order.push("p1-start")
      await gate
      order.push("p1-end")
    })
    const b = withLock("p2", async () => {
      order.push("p2-done")
    })
    await b
    expect(order).toEqual(["p1-start", "p2-done"])
    releaseA()
    await a
  })

  it("a rejected transition does not wedge the queue", async () => {
    const withLock = lockOf(new PluginManager({ pluginDirectory: "/plugins" }))
    await expect(
      withLock("p", async () => {
        throw new Error("boom")
      })
    ).rejects.toThrow("boom")
    await expect(withLock("p", async () => "next")).resolves.toBe("next")
  })
})

it("preserves inherited skill IDs when attaching a plugin to a variant", async () => {
  const characters = await import("@/lib/db/characters")
  const resolved = jest
    .spyOn(characters, "resolveCharacterById")
    .mockResolvedValue({ pluginSkillIds: ["base"] } as never)
  const save = jest.spyOn(characters, "updateCharacter").mockResolvedValue(undefined as never)
  try {
    const manager = new PluginManager({ pluginDirectory: "/plugins" })
    await manager["attachPluginSkillsToCharacters"]("demo", [
      { id: "extra", attachToCharacterIds: ["variant"] } as never,
    ])
    expect(save).toHaveBeenCalledWith("variant", { pluginSkillIds: ["base", "extra"] })
  } finally {
    resolved.mockRestore()
    save.mockRestore()
  }
})
