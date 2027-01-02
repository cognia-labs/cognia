/**
 * Plugin Context - Runtime context provided to plugins
 */

import { markPluginSynchronousCallback } from "./invocation-identity"
import { withLogEgressSource } from "@cognia/logging/context"
import { withPluginPersonalReads } from "./personal-read-projection"
import { PERSONAL_EGRESS_DENIAL } from "@cognia/plugin-contract/types/execution/personal-egress"
import {
  personalLogEgressSource,
  installPersonalLogEgressPolicy,
  runPersonalEgressOperation,
} from "@/lib/execution/personal-egress"
import { invoke } from "@tauri-apps/api/core"
import { listen } from "@tauri-apps/api/event"
import { nanoid } from "nanoid"
import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { saveExport } from "@/lib/files/save-export"
import { decodeBase64, encodeBase64 } from "@cognia/plugin-contract/lib/share/encoding"
import { safeUnlisten } from "@/lib/tauri/safe-unlisten"
import type { PluginContextMenuEntry } from "@/lib/plugin/context-menu/registry"
import { isPluginShortcutAvailable } from "@/lib/plugin/shortcuts/plugin-shortcut-bridge"
import {
  bindPluginCallbacks,
  bindPluginContextCallbacks,
  HOST_BACKGROUND,
  withPluginContentDispatch,
  beginPluginEgressInstance,
  pluginEgressContextResolver,
} from "./invocation-identity"
import { toast } from "sonner"
import { createPluginSystemLogger, loggers } from "./logger"
import { usePluginModalStore } from "@/stores/plugin-runtime/plugin-modal-store"
import { useSettingsStore } from "@/stores/settings/settings-store"
import dynamic from "next/dynamic"
import { getPluginRateLimiter } from "@/lib/plugin/security/rate-limiter"
import {
  assertNetworkRequestAllowed,
  reachesOwnProcess,
  hostFromUrl,
  matchHost,
  type NetworkHttpMethod,
} from "@/lib/plugin/security/network-allowlist"
import { sanitizePluginNetworkEgress } from "@/lib/plugin/api/plugin-pii-gate"
import { resolvePluginRuntimeConfig } from "./config-references"
import { effectivePluginNetworkAccess } from "./plugin-user-overrides"
import { createEndpointsAPI, ENDPOINT_PERMISSIONS } from "@/lib/plugin/endpoints/api"
import { createPersistentProcessesAPI } from "@/lib/plugin/persistent-processes/api"
import { processRecordsOf } from "@/lib/plugin/persistent-processes/store"
import { resolveNetworkCredentials } from "@/lib/plugin/api/network-credentials"
import { getActivePluginDbSync } from "@/lib/plugin/dexie/plugin-db-manager"
import { proxyFetch, readBrowserResponseBytes } from "@/lib/network/proxy-fetch"
import { getPermissionGuard } from "@/lib/plugin/security/permission-guard"
import { getPluginSecurityPosture } from "@/lib/plugin/security/security-posture"
import type {
  Plugin,
  PluginManifest,
  PluginBaseContext,
  PluginContext,
  PluginPermission,
  PluginCapability,
  PluginLogger,
  PluginStorage,
  PluginEventEmitter,
  PluginUIAPI,
  PluginAgentAPI,
  PluginSettingsAPI,
  PluginPythonAPI,
  PluginNetworkAPI,
  PluginFileSystemAPI,
  PluginClipboardAPI,
  PluginEndpointsAPI,
  PluginPersistentProcessesAPI,
  PluginShellAPI,
  PluginDatabaseAPI,
  PluginShortcutsAPI,
  PluginContextMenuAPI,
  PluginWindowAPI,
  PluginSecretsAPI,
  PluginNotification,
  PluginDialog,
  PluginInputDialog,
  PluginConfirmDialog,
  PluginToolRegistration,
  NetworkRequestOptions,
  NetworkResponse,
  DownloadOptions,
  DownloadResult,
  UploadOptions,
  FileEntry,
  FileStat,
  FileWatchEvent,
  ShellOptions,
  ShellResult,
  SpawnOptions,
  ChildProcess,
  DatabaseResult,
  DatabaseTransaction,
  TableSchema,
  ShortcutOptions,
  ShortcutRegistration,
  ContextMenuItem,
  ContextMenuClickContext,
  WindowOptions,
  PluginWindow,
  PluginWorkflowAPI,
  PluginMcpServerPresetDef,
  PluginNativeAnthropicToolDef,
  PluginSkillDef,
  PluginExternalAgentPresetDef,
  PluginGuardrail,
  PluginSubagentDef,
  PluginDispatchSubagentOptions,
  PluginRunTeamOptions,
  PluginCreateSessionOptions,
  PluginContextProvider,
  PluginSharedMemoryReadOptions,
  PluginTwinMemoryQueryOptions,
} from "@cognia/plugin-contract/types/plugin/index"
import {
  isAuthorCallableHostTool,
  PLUGIN_HOST_TOOL_PERMISSIONS,
  type PluginHostToolFailure,
  type PluginInvocationOptions,
} from "@cognia/plugin-contract/types/plugin/plugin-host-tools"
import { resolvePluginHostRuntime } from "@/lib/plugin/runtime/host-runtime"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type {
  PluginNodeContext,
  PluginNodeDef,
  PluginTriggerDef,
  PluginTriggerEmitOptions,
  PluginTriggerEmitResult,
} from "@cognia/plugin-contract/types/plugin/plugin-workflow"
import {
  getExecutor,
  registerNodeExecutor,
  unregisterNodeExecutor,
  type NodeExecutorRegistration,
} from "@/lib/workflow/nodes/registry"
import { pluginParamsSchemaProblems } from "@/lib/workflow/nodes/plugin-params"
import { runTriggerPassthrough } from "@/lib/workflow/nodes/triggers/passthrough"
import { runFolder } from "@/lib/workflow/nodes/files/root"
import { stepOperationId } from "@/lib/workflow/runtime/step-repeat"
import {
  isWorkflowNodeKind,
  type StepExecutionContext,
  type WorkflowNodeKind,
} from "@cognia/plugin-contract/types/workflow/visual"
import { registerMcpServerPreset } from "@/lib/plugin/registries/mcp-server-preset-registry"
import { registerNativeAnthropicTool } from "@/lib/plugin/registries/native-anthropic-tool-registry"
import { registerSkill } from "@/lib/plugin/registries/skill-registry"
import { refreshAllPackWarnings } from "@/lib/plugin/registries/character-pack-registry"
import {
  registerGuardrail,
  unregisterGuardrailById,
  listGuardrailIds,
  listGuardrailEntries,
} from "@/lib/plugin/registries/guardrail-registry"
import { registerPreset as registerExternalAgentPresetOverlay } from "@/lib/ai/agent/external/config/presets"
import {
  registerPluginProtocolAdapter,
  type ProtocolAdapterFactory,
} from "@/lib/ai/agent/external/protocol-adapter"
import { addPluginCatalogEntry, removePluginCatalogEntry } from "@/lib/workflow/nodes/catalog"
import { registerPluginTrigger, unregisterPluginTrigger } from "@/lib/workflow/triggers/registry"
import type { AgentModeConfig } from "@cognia/plugin-contract/types/agent/agent-mode"
import { usePluginStore } from "@/stores/plugin-runtime"
import type { PluginManager } from "./manager"
import type {
  IntrospectablePluginPermission,
  PluginContextAPI,
} from "@cognia/plugin-contract/types/plugin/plugin"
import {
  createSessionAPI,
  createProjectAPI,
  createVectorAPI,
  createExportAPI,
  createImportAPI,
  createConfigAPI,
  createSecretsAPI,
  createI18nAPI,
  createCanvasAPI,
  createArtifactAPI,
  createNotificationCenterAPI,
  createAIProviderAPI,
  createExtensionAPI,
  createPermissionAPI,
  createMediaAPI,
  createStorageAPI,
  createFilesAPI,
  revokePluginFileHandles,
  createSkillsAPI,
  createContextPanelAPI,
  createTemplatesAPI,
} from "../api"
import { createCommandsAPI } from "../api/commands-api"
import { readPluginSettings, writePluginSettings } from "../api/storage-api"
import { createNodeRuntimeAPI } from "../api/node-runtime-api"
import { createEditorAPI } from "../api/editor-api"
import { createMessagePartAPI } from "../api/message-part-api"
import { createToolResultAPI } from "../api/tool-result-api"
import { createDexieAPI } from "../api/dexie-api"
import { createOcrAPI } from "../api/ocr-api"
import { createDecisionsAPI } from "../api/decisions-api"
import { createDocsProvidersAPI } from "../api/docs-providers-api"
import { createSyncAPI } from "../api/sync-api"
import { createPromptsAPI } from "../api/prompts-api"
import { createAgentConfigAPI } from "../api/agent-config-api"
import { acquireRunWorkspace, createWorkspaceAPI } from "../api/workspace-api"
import { createModalAPI } from "../api/modal-api"
import { createWebviewAPI } from "../api/webview-api"
import { pluginChildRunOrigin, pluginExecutionContext } from "./invocation-identity"
import { captureInvocationRoot, openInvocationRoot } from "./invocation-root"
import { createAuthAPI, getHostPkceTokenRequestExemptKeys } from "../api/auth-api"
import { createUriAPI } from "../api/uri-api"
import { createRemoteDesktopAPI } from "../api/remote-desktop-api"
import { createChatAPI } from "../api/chat-api"
import { createCapabilitiesAPI } from "../api/capabilities-api"
import { spawnPluginProcess } from "./shell-process"
import { createGitAPI } from "../api/git-api"
import { createGoalAPI } from "../api/goal-api"
import { createHooksAPI } from "../api/hooks-api"
import { createPlanAPI } from "../api/plan-api"
import { createIssuesAPI } from "../api/issues-api"
import { createExecutionRootsAPI } from "../api/execution-roots-api"
import { createDeliveryDecisionsAPI } from "../api/delivery-decisions-api"
import { createMemoryAPI } from "../api/memory-api"
import { createExternalAgentsAPI } from "../api/external-agents-api"
import { createTeamAPI } from "../api/team-api"
import { createSubscriptionAPI } from "../api/subscription-api"
import { createTerminalAPI } from "../api/terminal-api"
import { createPerfAPI } from "../api/perf-api"
import { createLogsAPI } from "../api/logs-api"
import { buildModulePluginNamespace, modulePluginApiHostOf } from "./module-plugin-api"
import { createIntegrationsAPI } from "../api/integrations-api"
import { createBotsAPI } from "../api/bots-api"
import { createShareAPI } from "../api/share-api"
import { createBackupAPI } from "../api/backup-api"
import { createAutomationAPI } from "../api/automation-api"
import {
  createBrowserAPI,
  isFirstPartyBrowserPlugin,
  type PluginBrowserAPI,
} from "../api/browser-api"
import { createCharacterPacksAPI } from "../api/character-packs-api"
import { createSandboxAPI } from "../api/sandbox-api"
import { createRecorderAPI } from "../api/recorder-api"
import { createSecurityScansAPI } from "../api/security-scans-api"
import { createEvalAPI } from "../api/eval-api"
import { createUserSchedulerAPI } from "../api/scheduler-tasks"
import { createCompanionAPI } from "../api/companion-api"
import { createPetAPI } from "../api/pet-api"
import { createResourcesAPI } from "../api/resources-api"
import { createSitesAPI } from "../api/sites"
import { canStageRemoteWorkflowProposal, createWorkflowAuthorAPI } from "../api/workflow-author-api"
import { getPluginConsentBroker } from "@/lib/plugin/security/consent-broker"
import { getTemplateRuntime } from "@/lib/templates/runtime"
import { createIPCAPI, getPluginIPC } from "../messaging/ipc"
import { createEventAPI } from "../messaging/message-bus"
import { getPluginDebugger } from "../devtools/debugger"
import {
  invokePluginApi,
  PluginGatewayError,
  grantPluginPermission,
  isPluginGatewayAvailable,
} from "./transport"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { isTauri } from "@/lib/native/utils"
import { recordSilentFailure } from "../contracts/diagnostics-store"
import { createTrayAPI } from "@/lib/plugin/api/tray-api"
import { createGlanceAPI } from "@/lib/plugin/api/glance-api"
import { createQuickActionsAPI } from "@/lib/plugin/api/quick-actions-api"
import { requestPluginNavigation } from "@/lib/plugin/api/navigation-request"
import { openPluginExternalUrl } from "@/lib/plugin/api/open-external-url"
import { createViewContainerAPI } from "@/lib/plugin/api/view-container-api"
import { prefixPluginKind } from "../bridge/kind-prefix"
import { dispatchPluginTrigger } from "../bridge/plugin-trigger-dispatch"
import { pluginHasApiPermission } from "@/lib/plugin/api/permission-api"
import {
  runPluginAgent,
  runPluginAgentStreamed,
  dispatchSubagentAsChildRun,
  getSubagentRun,
  resolveSubagentExternalTarget,
  runTeam,
  createPluginAgentSession,
  resumePluginAgentSession,
  endPluginAgentSession,
  readSharedMemory,
  queryTwinMemory,
} from "@/lib/plugin/agent-sdk"
import {
  registerContextProvider,
  unregisterContextProviderById,
  listContextProviderIds,
  listContextProviderEntries,
} from "@/lib/plugin/registries/context-provider-registry"
import { invokePluginTool } from "@/lib/plugin/core/invoke-plugin-tool"
import { satisfiesConstraint } from "../package/dependency-resolver"
import type {
  PluginAgentRun,
  PluginAgentRunOptions,
  PluginAgentRunResult,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import type { PluginContext as PublicPluginContext } from "@cognia/plugin-sdk/context"
import { PluginDisposableScope, withPluginDisposableScope } from "./disposable-scope"
import { PluginLibraryError, resolveLibraryServiceProvider } from "../library/access"
import { PLUGIN_RESOURCE_EFFECTS } from "./resource-effects"
import { resolvePluginApiPlatform, withGovernedPluginContext } from "../contracts/governed-context"
import { pluginApiRuntimeForType } from "../contracts/interface-catalog"

interface PluginContextOptions {
  enableDebug?: boolean
  generation?: number
  shellSpawn?: boolean
  /** The desktop Host took the plugin's `persistentProcesses` over. */
  persistentProcesses?: boolean
}

// =============================================================================
// Create Plugin Context
// =============================================================================

export function createPluginContext(
  plugin: Plugin,
  manager: PluginManager,
  options?: PluginContextOptions,
  lifetime?: AbortSignal
): PluginBaseContext {
  const pluginId = plugin.manifest.id
  const signalForCall = (signal?: AbortSignal) =>
    lifetime && signal ? AbortSignal.any([lifetime, signal]) : (lifetime ?? signal)
  beginPluginEgressInstance(pluginId)

  const baseContext: PluginBaseContext = {
    pluginId,
    pluginPath: plugin.path,
    config: plugin.config,
    services: manager.createPluginServicesAPI(pluginId),
    logger: createLogger(pluginId),
    // The initial context uses the local storage implementation. Manager
    // construction then supplies the public author-context storage API through
    // the final object spread, so every activated plugin sees one `storage`
    // field with the complete runtime contract.
    storage: createStorage(pluginId),
    events: createEventEmitter(pluginId),
    ui: createUIAPI(pluginId, plugin.manifest.allowedExternalSchemes),
    a2ui: buildModulePluginNamespace("a2ui", pluginId, modulePluginApiHostOf(manager)),
    agent: createAgentAPI(pluginId, manager),
    settings: guardNativeApi(pluginId, createSettingsAPI(pluginId), SETTINGS_GUARD_MAP, {
      consentExempt: ["get", "set", "onChange"],
    }),
    python:
      plugin.manifest.type !== "frontend"
        ? guardNativeApi(pluginId, createPythonAPI(pluginId, manager), PYTHON_GUARD_MAP)
        : undefined,
    network: guardNativeApi(
      pluginId,
      createNetworkAPI(
        pluginId,
        () => effectivePluginNetworkAccess(pluginId, plugin.manifest.networkAccess),
        plugin.source === "builtin",
        signalForCall
      ),
      NETWORK_GUARD_MAP,
      {
        getSignal: (method, args) => {
          const index = method === "get" || method === "delete" || method === "fetch" ? 1 : 2
          return signalForCall((args[index] as NetworkRequestOptions | undefined)?.signal)
        },
      }
    ),
    fs: guardNativeApi(pluginId, createFileSystemAPI(pluginId), FS_GUARD_MAP, {
      unguarded: ["getDataDir", "getCacheDir", "getTempDir"],
    }),
    clipboard: guardNativeApi(pluginId, createClipboardAPI(pluginId), CLIPBOARD_GUARD_MAP, {
      getSignal: (_, args) =>
        signalForCall((args.at(-1) as { signal?: AbortSignal } | undefined)?.signal),
    }),
    shell: guardNativeApi(
      pluginId,
      createShellAPI(pluginId, options?.shellSpawn === true),
      SHELL_GUARD_MAP,
      { consentExempt: ["spawn"] }
    ),
    // `start` asks with its own dialog, so no call needs the generic prompt.
    persistentProcesses: guardNativeApi(
      pluginId,
      createPersistentProcessesAPI({
        id: pluginId,
        manifest: plugin.manifest,
        path: plugin.path,
      }),
      PERSISTENT_PROCESSES_GUARD_MAP,
      {
        consentExempt: Object.keys(PERSISTENT_PROCESSES_GUARD_MAP) as Array<
          keyof PluginPersistentProcessesAPI
        >,
      }
    ),
    // The user has already picked every target in the Host's dialog, so a call
    // needs no prompt. `list` and `request` cover all three permissions and
    // check the one that the declaration needs themselves.
    endpoints: guardNativeApi(
      pluginId,
      createEndpointsAPI({ id: pluginId, manifest: plugin.manifest }),
      ENDPOINTS_GUARD_MAP,
      {
        unguarded: ["list", "request"],
        consentExempt: Object.keys(ENDPOINTS_GUARD_MAP) as Array<keyof PluginEndpointsAPI>,
      }
    ),
    db: guardNativeApi(pluginId, createDatabaseAPI(pluginId), DB_GUARD_MAP),
    shortcuts: createShortcutsAPI(pluginId),
    contextMenu: createContextMenuAPI(pluginId),
    tray: createTrayAPI({
      pluginId,
      capabilities: plugin.manifest.capabilities ?? [],
    }),
    quickActions: createQuickActionsAPI({
      pluginId,
      capabilities: plugin.manifest.capabilities ?? [],
    }),
    glance: createGlanceAPI({
      pluginId,
      capabilities: plugin.manifest.capabilities ?? [],
      // Resolved per registration, not here: the manager hands out a fresh
      // scope for each activation, and this context may outlive the first.
      track: manager.getPluginDisposableScope
        ? (dispose, label) => manager.getPluginDisposableScope(pluginId).track(dispose, label)
        : undefined,
    }),
    window: guardNativeApi(pluginId, createWindowAPI(pluginId, manager), WINDOW_GUARD_MAP, {
      consentExempt: ["getMain", "getAll", "focus"],
    }),
    secrets: guardNativeApi(pluginId, createSecretsAPI(pluginId), SECRETS_GUARD_MAP, {
      unguarded: ["onDidChange"],
    }),
    scheduler: createSchedulerAPI(pluginId, plugin.manifest.capabilities ?? [], (taskId) =>
      manager.recordCreatedSchedule?.(pluginId, taskId)
    ),
    workflow: createWorkflowAPI(pluginId),
    dexie: plugin.manifest.dexie
      ? createDexieAPI(() => getActivePluginDbSync(pluginId), pluginId)
      : undefined,
  }

  // If debug mode is enabled, wrap the context with debug instrumentation
  if (options?.enableDebug) {
    const debugger_ = getPluginDebugger()
    debugger_.startSession(pluginId, options.generation ?? 0)
    return debugger_.createDebugContext(pluginId, bindPluginContextCallbacks(pluginId, baseContext))
  }

  return bindPluginContextCallbacks(pluginId, baseContext)
}

/**
 * Create a full plugin context with every host-mounted API.
 */
export function createFullPluginContext(
  plugin: Plugin,
  manager: PluginManager,
  options?: PluginContextOptions
): PluginContext {
  const pluginId = plugin.manifest.id

  // Resolved before the feature APIs are built, not after: `ctx.commands`
  // registers into a process-global registry and needs the plugin's own
  // lifecycle ledger to hand its disposers to.
  const scope = manager.getPluginDisposableScope?.(pluginId) ?? new PluginDisposableScope(pluginId)
  const baseContext = createPluginContext(plugin, manager, options, scope.signal)

  const permissionsAPI = createPermissionAPI(
    pluginId,
    plugin.manifest.permissions || [],
    plugin.manifest.optionalPermissions || []
  )
  const templateRuntime = getTemplateRuntime()
  let lifecycleDisposerSequence = 0

  // Deferred reference populated after wrapping so library/service methods see the final guarded context.
  const scopedContextRef: { current?: PluginContext } = {}
  const getBoundScopedContext = (): PluginContext => {
    if (!scopedContextRef.current) {
      throw new Error(`Plugin context for "${pluginId}" accessed before initialization`)
    }
    return scopedContextRef.current
  }

  // Create feature APIs
  const contextAPI: PluginContextAPI = {
    libraries: {
      importModule: async <T extends Record<string, unknown>>(
        providerId: string,
        moduleName: string
      ) => {
        if (scope.signal.aborted)
          throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
        return manager.importLibraryModule<T>(
          pluginId,
          providerId,
          moduleName,
          getBoundScopedContext()
        )
      },
      tryImportModule: async <T extends Record<string, unknown>>(
        providerId: string,
        moduleName: string
      ) => {
        if (scope.signal.aborted)
          throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
        if (typeof manager.tryImportLibraryModule === "function") {
          return manager.tryImportLibraryModule<T>(
            pluginId,
            providerId,
            moduleName,
            getBoundScopedContext(),
            {
              allowOptional: true,
            }
          )
        }
        try {
          return await manager.importLibraryModule<T>(
            pluginId,
            providerId,
            moduleName,
            getBoundScopedContext(),
            { allowOptional: true }
          )
        } catch (error) {
          if (error instanceof PluginLibraryError && error.code === "unavailable") {
            return undefined
          }
          throw error
        }
      },
      call: async <T = unknown>(
        providerId: string,
        method: string,
        args: unknown[] = [],
        callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ) => {
        if (scope.signal.aborted)
          throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
        if (!pluginHasApiPermission(pluginId, "ipc:call")) {
          throw new Error(
            'libraries.call requires the "ipc:call" permission — declare it in the plugin manifest.'
          )
        }
        const signals = [scope.signal, callOptions?.signal].filter((sig): sig is AbortSignal =>
          Boolean(sig)
        )
        return getPluginIPC().call<T>(pluginId, providerId, method, args, {
          ...callOptions,
          ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
        })
      },
      tryCall: async <T = unknown>(
        providerId: string,
        method: string,
        args: unknown[] = [],
        callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ) => {
        if (scope.signal.aborted)
          throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
        if (!pluginHasApiPermission(pluginId, "ipc:call")) {
          throw new Error(
            'libraries.tryCall requires the "ipc:call" permission — declare it in the plugin manifest.'
          )
        }
        const signals = [scope.signal, callOptions?.signal].filter((sig): sig is AbortSignal =>
          Boolean(sig)
        )
        try {
          const value = await getPluginIPC().call<T>(
            pluginId,
            providerId,
            method,
            args,
            {
              ...callOptions,
              ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
            },
            { allowOptional: true }
          )
          return { available: true as const, value }
        } catch (error) {
          if (error instanceof PluginLibraryError && error.code === "unavailable") {
            return { available: false as const }
          }
          throw error
        }
      },
      callStream: <T = unknown>(
        providerId: string,
        method: string,
        args: unknown[] = [],
        callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ) => {
        if (scope.signal.aborted)
          throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
        if (!pluginHasApiPermission(pluginId, "ipc:call")) {
          throw new Error(
            'libraries.callStream requires the "ipc:call" permission — declare it in the plugin manifest.'
          )
        }
        const signals = [scope.signal, callOptions?.signal].filter((sig): sig is AbortSignal =>
          Boolean(sig)
        )
        return getPluginIPC().callStream<T>(pluginId, providerId, method, args, {
          ...callOptions,
          ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
        })
      },
      createClient: <
        TMethods extends Record<string, (...args: never[]) => unknown> = Record<
          string,
          (...args: unknown[]) => unknown
        >,
      >(
        providerId: string,
        callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ) => {
        if (!pluginHasApiPermission(pluginId, "ipc:call")) {
          throw new Error(
            'libraries.createClient requires the "ipc:call" permission — declare it in the plugin manifest.'
          )
        }
        return new Proxy(
          {} as import("@cognia/plugin-contract/types/plugin/plugin-library").PluginLibraryClient<TMethods>,
          {
            get: (_target, prop) => {
              if (typeof prop !== "string" || prop === "then") return undefined
              return (...args: unknown[]) =>
                contextAPI.libraries.call(providerId, prop, args, callOptions)
            },
          }
        )
      },
    },
    session: createSessionAPI(pluginId),
    project: createProjectAPI(pluginId, {
      getReadingSettings: () => useSettingsStore.getState().settings?.knowledgeReading,
    }),
    vector: createVectorAPI(pluginId),
    theme: buildModulePluginNamespace("theme", pluginId, modulePluginApiHostOf(manager)),
    export: createExportAPI(pluginId),
    import: createImportAPI(pluginId),
    configuration: createConfigAPI(pluginId, manager),
    i18n: createI18nAPI(pluginId),
    canvas: createCanvasAPI(pluginId),
    artifact: createArtifactAPI(pluginId),
    files: createFilesAPI(pluginId),
    nodeRuntime: createNodeRuntimeAPI(pluginId, plugin.manifest.nodeRuntime),
    skills: createSkillsAPI(pluginId, plugin.manifest.builtInSkills),
    media: createMediaAPI(pluginId, manager),
    notifications: createNotificationCenterAPI(pluginId),
    storage: createStorageAPI(pluginId),
    ai: createAIProviderAPI(pluginId),
    extensions: createExtensionAPI(pluginId, {
      governanceMode: manager.getPluginPointGovernanceMode(),
      hasPermission: (permission) => permissionsAPI.hasPermission(permission as never),
    }),
    contextPanels: createContextPanelAPI(pluginId, (permission) =>
      permissionsAPI.hasPermission(permission as never)
    ),
    editor: createEditorAPI(pluginId, (permission) =>
      permissionsAPI.hasPermission(permission as never)
    ),
    permissions: permissionsAPI,
    templates: createTemplatesAPI(pluginId, {
      catalog: templateRuntime.catalog,
      service: templateRuntime.service,
      // The templates API resolves a definition's declared *capabilities* into
      // permission ids, and an unrecognised capability falls through as its own
      // raw string — so what arrives here is `string`, not a known permission.
      // The cast is safe because `hasPermission` is a set-membership check:
      // a string that is not a real permission is simply denied.
      hasPermission: (permission) =>
        permissionsAPI.hasPermission(permission as IntrospectablePluginPermission),
      confirm: ({ action, definitionId }) =>
        getPluginConsentBroker().request({
          pluginId,
          permission:
            action === "instantiate" ? "templates:instantiate" : "templates:library:write",
          reason: `${action}:${definitionId}`,
        }),
    }),
    commands: createCommandsAPI(pluginId, {
      track: (dispose, label) => scope.track(dispose, label),
    }),
    messagePart: createMessagePartAPI(pluginId),
    toolResult: createToolResultAPI(pluginId),
  }

  // Add new communication and utility APIs to base context
  const ipcAPI = createIPCAPI(pluginId, scope.signal)
  const eventAPI = createEventAPI(pluginId)
  // Merge IPC and events into the base context events
  const enhancedEvents = {
    ...baseContext.events,
    ipc: ipcAPI,
    bus: eventAPI,
  }

  // Combine base and feature API contexts with enhanced APIs + ADR-0026
  // v2 namespaces (`ocr`, `workspace`). Both are stateless wrappers; the
  // underlying registries already auto-clean on disable through the
  // bridge layer's `clear*ForPlugin(pluginId)` hooks.
  const fullContext = {
    ...baseContext,
    ...contextAPI,
    services: ((): import("@cognia/plugin-contract/types/plugin/index").PluginServicesAPI => {
      const base =
        manager.createPluginServicesAPI?.(pluginId, () => getBoundScopedContext()) ??
        baseContext.services
      const mergeSignal = (
        callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ): import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions => {
        const signals = [scope.signal, callOptions?.signal].filter((sig): sig is AbortSignal =>
          Boolean(sig)
        )
        return {
          ...callOptions,
          ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
        }
      }
      const requireServiceIpc = (op: string): void => {
        if (!pluginHasApiPermission(pluginId, "ipc:call")) {
          throw new Error(
            `services.${op} requires the "ipc:call" permission — declare it in the plugin manifest.`
          )
        }
      }
      const fallbackCall = async <T = unknown>(
        serviceId: string,
        method: string,
        args: unknown[] = [],
        callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
      ): Promise<T> => {
        if (scope.signal.aborted)
          throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
        requireServiceIpc("call")
        const resolved = resolveLibraryServiceProvider(pluginId, serviceId)!
        return getPluginIPC().call<T>(
          pluginId,
          resolved.providerId,
          method,
          args,
          mergeSignal(callOptions),
          { serviceId }
        )
      }
      return {
        ...base,
        describeExposedMethods:
          base?.describeExposedMethods ??
          ((serviceId: string) => {
            if (scope.signal.aborted)
              throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
            requireServiceIpc("describeExposedMethods")
            const provider = resolveLibraryServiceProvider(pluginId, serviceId, {
              allowMissing: true,
            })
            return provider
              ? getPluginIPC().describeExposedMethods(provider.providerId, pluginId, { serviceId })
              : []
          }),
        call: base?.call ?? fallbackCall,
        tryCall:
          base?.tryCall ??
          (async <T = unknown>(
            serviceId: string,
            method: string,
            args: unknown[] = [],
            callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
          ) => {
            if (scope.signal.aborted)
              throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
            requireServiceIpc("tryCall")
            const resolved = resolveLibraryServiceProvider(pluginId, serviceId, {
              allowMissing: true,
            })
            if (!resolved) return { available: false as const }
            try {
              const value = await getPluginIPC().call<T>(
                pluginId,
                resolved.providerId,
                method,
                args,
                mergeSignal(callOptions),
                { serviceId }
              )
              return { available: true as const, value }
            } catch (error) {
              if (error instanceof PluginLibraryError && error.code === "unavailable") {
                return { available: false as const }
              }
              throw error
            }
          }),
        callStream:
          base?.callStream ??
          (<T = unknown>(
            serviceId: string,
            method: string,
            args: unknown[] = [],
            callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
          ) => {
            if (scope.signal.aborted)
              throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
            requireServiceIpc("callStream")
            const resolved = resolveLibraryServiceProvider(pluginId, serviceId)!
            return getPluginIPC().callStream<T>(
              pluginId,
              resolved.providerId,
              method,
              args,
              mergeSignal(callOptions),
              { serviceId }
            )
          }),
        importModule:
          base?.importModule ??
          (async <T extends Record<string, unknown>>(serviceId: string, moduleName: string) => {
            if (scope.signal.aborted)
              throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
            const resolved = resolveLibraryServiceProvider(pluginId, serviceId)!
            return manager.importLibraryModule<T>(
              pluginId,
              resolved.providerId,
              moduleName,
              getBoundScopedContext(),
              { serviceId }
            )
          }),
        tryImportModule:
          base?.tryImportModule ??
          (async <T extends Record<string, unknown>>(serviceId: string, moduleName: string) => {
            if (scope.signal.aborted)
              throw new PluginLibraryError("disposed", "Calling plugin activation has ended")
            const resolved = resolveLibraryServiceProvider(pluginId, serviceId, {
              allowMissing: true,
            })
            if (!resolved) return undefined
            return contextAPI.libraries.tryImportModule<T>(resolved.providerId, moduleName)
          }),
        createClient:
          base?.createClient ??
          (<
            TMethods extends Record<string, (...args: never[]) => unknown> = Record<
              string,
              (...args: unknown[]) => unknown
            >,
          >(
            serviceId: string,
            callOptions?: import("@cognia/plugin-contract/types/plugin/plugin-messaging").PluginIPCCallOptions
          ) =>
            new Proxy(
              {} as import("@cognia/plugin-contract/types/plugin/plugin-library").PluginLibraryClient<TMethods>,
              {
                get: (_target, prop) => {
                  if (typeof prop !== "string" || prop === "then") return undefined
                  return (...args: unknown[]) => fallbackCall(serviceId, prop, args, callOptions)
                },
              }
            )),
      }
    })(),
    lifecycle: {
      signal: scope.signal,
      onDispose: (dispose: () => void | Promise<void>, label?: string) => {
        lifecycleDisposerSequence += 1
        return scope.track(dispose, label ?? `ctx.lifecycle.onDispose#${lifecycleDisposerSequence}`)
      },
    },
    events: enhancedEvents,
    i18n: contextAPI.i18n,
    ocr: createOcrAPI(pluginId, undefined, plugin.source),
    decisions: createDecisionsAPI(pluginId),
    docsProviders: createDocsProvidersAPI(pluginId, plugin.manifest),
    sync: createSyncAPI(pluginId, {
      signal: scope.signal,
    }),
    prompts: createPromptsAPI(pluginId),
    agentConfig: createAgentConfigAPI(pluginId),
    workspace: createWorkspaceAPI(pluginId, plugin.manifest),
    modal: createModalAPI(pluginId),
    webview: createWebviewAPI(pluginId, () =>
      effectivePluginNetworkAccess(pluginId, plugin.manifest.networkAccess)
    ),
    auth: createAuthAPI(pluginId, {
      hasPermission: (permission) =>
        permissionsAPI.hasPermission(permission as IntrospectablePluginPermission),
      network: { fetch: (url, options) => authNetworkFetch(url, options) },
    }),
    uri: createUriAPI(pluginId),
    remoteDesktop: createRemoteDesktopAPI(pluginId, {
      hasPermission: (p) => permissionsAPI.hasPermission(p as IntrospectablePluginPermission),
      firstParty: plugin.source === "builtin",
    }),
    chat: createChatAPI(pluginId, (permission) =>
      permissionsAPI.hasPermission(permission as never)
    ),
    capabilities: createCapabilitiesAPI({
      shellSpawn: options?.shellSpawn,
      persistentProcesses: options?.persistentProcesses,
    }),
    git: createGitAPI(pluginId),
    goals: createGoalAPI(pluginId),
    hooks: createHooksAPI(pluginId),
    plans: createPlanAPI(pluginId),
    issues: createIssuesAPI(pluginId, plugin.manifest),
    executionRoots: createExecutionRootsAPI(pluginId),
    deliveryDecisions: createDeliveryDecisionsAPI(pluginId),
    changesets: buildModulePluginNamespace("changesets", pluginId, modulePluginApiHostOf(manager)),
    sourceControl: buildModulePluginNamespace(
      "sourceControl",
      pluginId,
      modulePluginApiHostOf(manager)
    ),
    memory: createMemoryAPI(pluginId),
    externalAgents: createExternalAgentsAPI(pluginId),
    team: createTeamAPI(pluginId),
    subscription: createSubscriptionAPI(pluginId),
    terminal: createTerminalAPI(pluginId),
    perf: createPerfAPI(pluginId),
    logs: createLogsAPI(pluginId),
    connectors: buildModulePluginNamespace("connectors", pluginId, modulePluginApiHostOf(manager)),
    integrations: createIntegrationsAPI(pluginId, (permission) =>
      permissionsAPI.hasPermission(permission as never)
    ),
    bots: createBotsAPI(
      pluginId,
      (permission) => permissionsAPI.hasPermission(permission as never),
      plugin.manifest.bots
    ),
    share: createShareAPI(pluginId),
    backup: createBackupAPI(pluginId, plugin.manifest),
    automation: createAutomationAPI(pluginId),
    browser: createGuardedBrowserAPI(pluginId, plugin.source),
    characterPacks: createCharacterPacksAPI(pluginId),
    sandbox: createSandboxAPI(pluginId),
    recorder: createRecorderAPI(pluginId),
    securityScans: createSecurityScansAPI(pluginId),
    eval: createEvalAPI(pluginId),
    userScheduler: createUserSchedulerAPI(pluginId),
    companion: createCompanionAPI(pluginId),
    pet: createPetAPI({
      pluginId,
      pluginName: plugin.manifest.name,
      capabilities: plugin.manifest.capabilities ?? [],
    }),
    resources: createResourcesAPI(pluginId),
    sites: createSitesAPI(),
  } satisfies PublicPluginContext
  // `config` was the object the context was built with, and the store replaces
  // (never mutates) a plugin's config on every settings change — so a plugin
  // reading `ctx.config` saw its activation-time values forever: privacy mode
  // turned on in Settings kept capturing until a restart. Read it live.
  Object.defineProperty(fullContext, "config", {
    enumerable: true,
    configurable: true,
    get: () => {
      const live = usePluginStore.getState().plugins[pluginId]
      return resolvePluginRuntimeConfig(
        pluginId,
        live?.manifest ?? plugin.manifest,
        live?.config ?? plugin.config
      )
    },
  })
  const governedContext = withGovernedPluginContext(
    withPluginPersonalReads(fullContext, () => pluginExecutionContext(pluginId) ?? {}),
    {
      pluginId,
      platform: resolvePluginApiPlatform(),
      // Classify by manifest type rather than defaulting to "frontend": a python
      // plugin's calls were being audited as a runtime it does not run in, which
      // meant the catalog's per-runtime gate could never fire for it. Enforcement
      // is still per-namespace `shadow`, so this changes what is recorded, not
      // what is allowed.
      runtime: pluginApiRuntimeForType(plugin.manifest.type),
      canStageWorkflowProposal: () =>
        plugin.source === "builtin" && canStageRemoteWorkflowProposal(pluginId),
      hasPermission: (permission) => permissionsAPI.hasPermission(permission),
    }
  )
  scope.track(() => revokePluginFileHandles(pluginId), "ctx.files.handles")
  const scopedContext: PluginContext = bindPluginContextCallbacks(
    pluginId,
    withPluginDisposableScope(
      scope,
      "ctx",
      governedContext,
      manager.isPluginLedgerV2Enabled?.() === false ? {} : PLUGIN_RESOURCE_EFFECTS
    ) as PluginContext
  )
  // Capture every host guard before publishing the mutable plugin context.
  // Re-reading ctx.network would let a plugin intercept and replay genuine
  // PKCE provenance by replacing fetch (or the entire namespace).
  scopedContextRef.current = scopedContext
  const authNetworkFetch: PluginNetworkAPI["fetch"] = scopedContext.network.fetch
  return scopedContext
}

/**
 * Check if a context is a full plugin context
 */
export function isFullPluginContext(
  context: PluginBaseContext | PluginContext
): context is PluginContext {
  return "session" in context && "project" in context && "vector" in context
}

// =============================================================================
// Logger
// =============================================================================

function createLogger(pluginId: string): PluginLogger {
  const egressContext = pluginEgressContextResolver(pluginId)
  // Tagged at the source, so `/logs`'s `plugin` facet sees every line a plugin
  // writes rather than only the ones a debug session happened to be recording.
  //
  // `getLogSource()` in `components/logging/log-panel.tsx` keys off the entry's
  // `origin`/`runtime`, which the bare plugin child logger never set, so a
  // plugin's own output was filed as ordinary `frontend` noise and the detail
  // pane's Logs deep link (`src=plugin`) matched none of it. Routing that
  // through the devtools ring instead would only have covered plugins running
  // with `enableDebug`, which is developer mode AND non-builtin, so in a
  // default install it covered nothing at all. `withContext` merges into every
  // entry's data and the two keys are hoisted to the entry itself.
  installPersonalLogEgressPolicy()
  const logger = createPluginSystemLogger(pluginId).withContext({
    runtime: "plugin",
    origin: "plugin",
    pluginId,
  })
  const wrap = (target: object): PluginLogger =>
    new Proxy(target, {
      get(object, property, receiver) {
        const method: unknown = Reflect.get(object, property, receiver)
        if (typeof method !== "function") return method
        return (...args: unknown[]) => {
          if (property === "child" || property === "withContext")
            return wrap(Reflect.apply(method, object, args))
          return withLogEgressSource(personalLogEgressSource(egressContext()), () =>
            Reflect.apply(method, object, args)
          )
        }
      },
    }) as PluginLogger
  return wrap(logger)
}

// =============================================================================
// Storage
// =============================================================================

function createStorage(pluginId: string): PluginStorage {
  const storageKey = `cognia-plugin-storage:${pluginId}`

  const getStorageData = (): Record<string, unknown> => {
    try {
      const data = localStorage.getItem(storageKey)
      return data ? JSON.parse(data) : {}
    } catch {
      return {}
    }
  }

  const setStorageData = (data: Record<string, unknown>): void => {
    localStorage.setItem(storageKey, JSON.stringify(data))
  }

  return {
    get: async <T>(key: string): Promise<T | undefined> => {
      const data = getStorageData()
      return Object.hasOwn(data, key) ? (data[key] as T) : undefined
    },

    set: async <T>(key: string, value: T): Promise<void> => {
      const data = getStorageData()
      Object.defineProperty(data, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
      setStorageData(data)
    },

    delete: async (key: string): Promise<void> => {
      const data = getStorageData()
      delete data[key]
      setStorageData(data)
    },

    keys: async (): Promise<string[]> => {
      const data = getStorageData()
      return Object.keys(data)
    },

    clear: async (): Promise<void> => {
      localStorage.removeItem(storageKey)
    },
  }
}

// =============================================================================
// Event Emitter
// =============================================================================

function createEventEmitter(pluginId: string): PluginEventEmitter {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
  const eventPrefix = `plugin:${pluginId}:`

  return {
    on: (event: string, handler: (...args: unknown[]) => void) => {
      const key = eventPrefix + event
      if (!listeners.has(key)) {
        listeners.set(key, new Set())
      }
      listeners.get(key)!.add(handler)

      // Return unsubscribe function
      return () => {
        const eventListeners = listeners.get(key)
        if (eventListeners) {
          eventListeners.delete(handler)
        }
      }
    },

    off: (event: string, handler: (...args: unknown[]) => void) => {
      const key = eventPrefix + event
      const eventListeners = listeners.get(key)
      if (eventListeners) {
        eventListeners.delete(handler)
      }
    },

    emit: (event: string, ...args: unknown[]) => {
      const key = eventPrefix + event
      const eventListeners = listeners.get(key)
      if (eventListeners) {
        eventListeners.forEach((handler) => {
          try {
            handler(...args)
          } catch (error) {
            createLogger(pluginId).error(`Error in plugin event handler for ${event}:`, error)
          }
        })
      }
    },

    once: (event: string, handler: (...args: unknown[]) => void) => {
      const wrappedHandler = (...args: unknown[]) => {
        handler(...args)
        const key = eventPrefix + event
        listeners.get(key)?.delete(wrappedHandler)
      }

      const key = eventPrefix + event
      if (!listeners.has(key)) {
        listeners.set(key, new Set())
      }
      listeners.get(key)!.add(wrappedHandler)

      return () => {
        listeners.get(key)?.delete(wrappedHandler)
      }
    },
  }
}

// =============================================================================
// UI API
// =============================================================================

const PluginDataDialog = dynamic(() =>
  import("@/components/plugins/dialogs/plugin-data-dialog").then(
    (module) => module.PluginDataDialog
  )
)

function createUIAPI(pluginId: string, allowedExternalSchemes?: readonly string[]): PluginUIAPI {
  // Push a data-driven dialog onto the plugin modal stack and resolve when the
  // user acts (or with the dismiss default if they close it). Routes through
  // the WIRED `<PluginModalRoot />` instead of `window.prompt`/`confirm`, which
  // are unreliable in the Tauri / Capacitor shells.
  const openDataDialog = <T>(
    args:
      | { kind: "dialog"; options: PluginDialog }
      | { kind: "input"; options: PluginInputDialog }
      | { kind: "confirm"; options: PluginConfirmDialog },
    dismiss: T
  ): Promise<T> => {
    return new Promise<T>((resolve) => {
      let settled = false
      let unsubscribe: (() => void) | undefined
      const settle = (value: unknown): void => {
        if (settled) return
        settled = true
        unsubscribe?.()
        resolve(value as T)
      }
      try {
        const modalId = usePluginModalStore.getState().open({
          pluginId,
          component: PluginDataDialog,
          args: { ...args, settle },
        })
        // Closing while the lazy component is still loading must also settle
        // the API call; its unmount cleanup has not been installed yet.
        const settleIfClosed = () => {
          if (!usePluginModalStore.getState().stack.some((entry) => entry.modalId === modalId)) {
            settle(dismiss)
          }
        }
        unsubscribe = usePluginModalStore.subscribe(settleIfClosed)
        settleIfClosed()
      } catch (error) {
        recordSilentFailure(
          pluginId,
          { site: "ui.showDialog", message: "Failed to open plugin dialog", expected: false },
          error
        )
        settle(dismiss)
      }
    })
  }

  // Guarded by `extension:ui` and scoped to this plugin's own containers.
  const viewContainers = createViewContainerAPI(pluginId)
  const requireUiPermission = (method: string) => {
    getPermissionGuard().require(pluginId, "extension:ui", `ui.${method}`)
  }
  const requireNotificationPermission = () => {
    const guard = getPermissionGuard()
    if (
      guard.check(pluginId, "notification", "ui.showNotification") ||
      guard.check(pluginId, "extension:ui", "ui.showNotification")
    ) {
      return
    }
    guard.require(pluginId, "notification", "ui.showNotification")
  }

  return {
    navigate: (href: string) => {
      requireUiPermission("navigate")
      return requestPluginNavigation(pluginId, href)
    },
    openViewContainer: (containerId: string) => viewContainers.openViewContainer(containerId),
    openExternalUrl: (url: string) =>
      openPluginExternalUrl(url, { pluginId, allowedSchemes: allowedExternalSchemes }),
    showNotification: async (options: PluginNotification) => {
      requireNotificationPermission()
      const body = options.body ?? options.message ?? ""
      if (!isTauri()) {
        try {
          if (typeof Notification !== "undefined" && Notification.permission === "granted") {
            new Notification(options.title, { body, icon: options.icon })
            return
          }
          toast.info(body ? `${options.title}: ${body}` : options.title)
        } catch (error) {
          recordSilentFailure(
            pluginId,
            {
              site: "ui.showNotification",
              message: "Failed to show browser notification",
              expected: false,
            },
            error
          )
        }
        return
      }
      try {
        // `plugin_show_notification(app, args: ShowNotificationArgs)` takes a
        // single struct parameter, so Tauri deserializes it from the `args`
        // key — a flat payload leaves `args` absent and the required `title`
        // unresolvable, which fails before the notification is ever built.
        await invoke("plugin_show_notification", {
          args: {
            title: options.title,
            body,
            icon: options.icon,
          },
        })
      } catch (error) {
        recordSilentFailure(
          pluginId,
          {
            site: "ui.showNotification",
            message: "Failed to show notification",
            expected: false,
          },
          error
        )
      }
    },

    showToast: (message: string, type: "info" | "success" | "warning" | "error" = "info") => {
      // Route to the sonner `<Toaster />` already mounted in `app/layout.tsx`.
      switch (type) {
        case "success":
          toast.success(message)
          break
        case "warning":
          toast.warning(message)
          break
        case "error":
          toast.error(message)
          break
        default:
          toast.info(message)
      }
    },

    showDialog: (options: PluginDialog): Promise<unknown> => {
      requireUiPermission("showDialog")
      return openDataDialog<unknown>({ kind: "dialog", options }, undefined)
    },

    showInputDialog: (options: PluginInputDialog): Promise<string | null> => {
      requireUiPermission("showInputDialog")
      if (options.validate) markPluginSynchronousCallback(options.validate, PERSONAL_EGRESS_DENIAL)
      return openDataDialog<string | null>({ kind: "input", options }, null)
    },

    showConfirmDialog: (options: PluginConfirmDialog): Promise<boolean> => {
      requireUiPermission("showConfirmDialog")
      return openDataDialog<boolean>({ kind: "confirm", options }, false)
    },
  }
}

// =============================================================================
// Agent API
// =============================================================================

/**
 * Gate an agent run behind the plugin's declared permissions. Tool-enabled
 * runs reach the host's full tool surface and require `agent:control`; text-
 * only runs consume the user's LLM quota and require either `ai:chat` or
 * `agent:control`. Throws synchronously so both `run` (async) and `runStreamed`
 * (sync) can call it.
 */
function gateToolEnabledRun(pluginId: string, toolsEnabled: boolean | undefined): void {
  if (toolsEnabled === true) {
    if (!pluginHasApiPermission(pluginId, "agent:control")) {
      throw new Error(
        'agent run: tool-enabled runs require the "agent:control" permission — declare it in the plugin manifest.'
      )
    }
    return
  }
  if (
    !pluginHasApiPermission(pluginId, "ai:chat") &&
    !pluginHasApiPermission(pluginId, "agent:control")
  ) {
    throw new Error(
      'agent run: text-only runs require the "ai:chat" or "agent:control" permission — declare it in the plugin manifest.'
    )
  }
}

/**
 * Apply the plugin's `networkAccess` egress clamp to a promoted host tool whose
 * target the plugin supplies.
 *
 * Returns a structured {@link PluginHostToolFailure} rather than throwing: the
 * author-callable contract is that an expected refusal arrives as a coded
 * result, and `"blocked"` is the code reserved for a guard saying no. A plugin
 * with no `networkAccess` declaration is denied, matching `ctx.network` — the
 * host tool must not be the softer door into the same network.
 *
 * Scope is ONLY the manifest domain clamp. The SSRF target policy
 * (scheme, private/loopback/link-local hosts) belongs to `runWebBuiltinTool`,
 * which is the layer that knows the user's `webTools.allowPrivateHosts`
 * opt-in; running `evaluateEgress` here re-decided it with the default policy,
 * so a user who had opted in still got a refusal — reported, wrongly, as the
 * plugin's manifest denying its own `["*"]`.
 */
function deniedHostToolEgress(
  pluginId: string,
  manager: PluginManager,
  name: string,
  args: Record<string, unknown> | undefined
): PluginHostToolFailure | null {
  // `web_fetch` and `web_clone` reach a target the PLUGIN picks; `web_search`
  // only reaches the user's configured providers.
  if (name !== "web_fetch" && name !== "web_clone") return null
  const job = args?.job as { url?: unknown } | undefined
  const url = name === "web_clone" ? job?.url : args?.url
  if (typeof url !== "string" || !url) return null
  const host = hostFromUrl(url)
  // Unparseable target: not a domain question. `runWebBuiltinTool`'s guard
  // rejects it with the accurate reason.
  if (!host) return null
  const networkAccess = effectivePluginNetworkAccess(
    pluginId,
    manager.getPlugin(pluginId)?.manifest.networkAccess
  )
  const domains = networkAccess?.allowedDomains ?? networkAccess?.rules?.map((rule) => rule.domain)
  if (domains && matchHost(host, domains)) return null
  return {
    ok: false,
    code: "blocked",
    error: domains
      ? `${name} to ${host} is outside plugin ${pluginId}'s networkAccess.allowedDomains.`
      : `${name} is refused: plugin ${pluginId} declares no networkAccess.`,
  }
}

function createAgentAPI(pluginId: string, manager: PluginManager): PluginAgentAPI {
  return {
    registerTool: (tool: PluginToolRegistration) => {
      const ownedTool = { ...tool, pluginId }
      manager.getRegistry().registerTool(pluginId, ownedTool)
      if (manager.getRegistry().getTool(tool.name) !== ownedTool) {
        throw new Error(`Tool ${tool.name} is already owned by another plugin`)
      }
      usePluginStore.getState().registerPluginTool(pluginId, ownedTool)
      let registered = true
      return () => {
        if (!registered) return
        registered = false
        const current = manager.getRegistry().getTool(tool.name)
        if (current === ownedTool) {
          manager.getRegistry().unregisterTool(tool.name)
          usePluginStore.getState().unregisterPluginTool(pluginId, tool.name)
        }
      }
    },

    unregisterTool: (name: string) => {
      const current = manager.getRegistry().getTool(name)
      if (current?.pluginId !== pluginId) {
        throw new Error(`plugin ${pluginId} does not own tool ${name}`)
      }
      manager.getRegistry().unregisterTool(name)
      usePluginStore.getState().unregisterPluginTool(pluginId, name)
    },

    registerMode: (mode: AgentModeConfig) => {
      const prefixedMode = {
        ...mode,
        id: `${pluginId}:${mode.id}`,
      }
      manager.getRegistry().registerMode(pluginId, prefixedMode)
      usePluginStore.getState().registerPluginMode(pluginId, prefixedMode)
      let registered = true
      return () => {
        if (!registered) return
        registered = false
        manager.getRegistry().unregisterMode(prefixedMode.id)
        usePluginStore.getState().unregisterPluginMode(pluginId, prefixedMode.id)
      }
    },

    unregisterMode: (id: string) => {
      const prefixedId = `${pluginId}:${id}`
      manager.getRegistry().unregisterMode(prefixedId)
      usePluginStore.getState().unregisterPluginMode(pluginId, prefixedId)
    },

    run: async (
      prompt: string,
      options: PluginAgentRunOptions = {}
    ): Promise<PluginAgentRunResult> => {
      gateToolEnabledRun(pluginId, options.toolsEnabled)
      return runPluginAgent(prompt, options, { pluginId })
    },

    runCharacterTurn: async (request) => {
      if (!pluginHasApiPermission(pluginId, "agent:control")) {
        throw new Error(
          'agent.runCharacterTurn requires the "agent:control" permission — declare it in the plugin manifest.'
        )
      }
      // Capture Host invocation lineage synchronously before any dynamic import.
      const hostParent = pluginChildRunOrigin(pluginId, request.signal)
      const [{ runPluginAgentTurn }, { authorityParentRunId }, { personalOperationSources }] =
        await Promise.all([
          import("../api/agent-turn"),
          import("@/lib/execution/acting-authority"),
          import("@/lib/execution/personal-operation"),
        ])
      const parentRunId = await authorityParentRunId(hostParent)
      if (
        hostParent &&
        (hostParent.personalEgressBlocked ||
          (!parentRunId && personalOperationSources(hostParent)?.length))
      ) {
        const { assertPersonalEgress } = await import("@/lib/execution/personal-egress")
        await assertPersonalEgress(hostParent)
      }
      return runPluginAgentTurn(request, {
        grantSource: { kind: "plugin", id: pluginId },
        ...(parentRunId ? { parentRunId } : {}),
      })
    },

    runStreamed: (prompt: string, options: PluginAgentRunOptions = {}): PluginAgentRun => {
      gateToolEnabledRun(pluginId, options.toolsEnabled)
      return runPluginAgentStreamed(prompt, options, { pluginId })
    },

    invokeTool: (async (
      name: string,
      args: Record<string, unknown>,
      opts?: PluginInvocationOptions
    ) => {
      if (typeof name !== "string" || !name) {
        throw new Error("agent.invokeTool requires a tool name")
      }
      // A promoted host tool carries its own requirement (`web_clone` needs
      // network + filesystem write, not agent control); everything else —
      // the plugin's own tools — needs `agent:control`.
      const required = isAuthorCallableHostTool(name)
        ? PLUGIN_HOST_TOOL_PERMISSIONS[name]
        : (["agent:control"] as const)
      // `network:fetch` has no runtime grant (egress is enforced by the
      // manifest's networkAccess allowlist, checked below), so it counts as
      // held when the manifest declares it; every other permission must be
      // granted at runtime.
      const declared = (): readonly string[] =>
        manager.getPlugin(pluginId)?.manifest.permissions ?? []
      const missing = required.filter((permission) =>
        permission === "network:fetch"
          ? !declared().includes(permission)
          : !pluginHasApiPermission(
              pluginId,
              permission as Parameters<typeof pluginHasApiPermission>[1]
            )
      )
      if (missing.length > 0) {
        throw new Error(
          `agent.invokeTool("${name}") requires the ${missing.map((p) => `"${p}"`).join(", ")} ` +
            "permission — declare it in the plugin manifest."
        )
      }
      // ── 1. Author-callable host tools ─────────────────────────────────────
      // Resolved FIRST so a plugin cannot shadow a promoted host tool by
      // registering the same name — the host's search/fetch policy (providers,
      // cache, source verification, PII, SSRF, rate limit) must be the one that
      // runs. Only the names on the allowlist reach here; every other host tool
      // stays private to the agent loop.
      if (isAuthorCallableHostTool(name)) {
        const invocation = pluginExecutionContext(pluginId)
        if (invocation) {
          const { assertPersonalToolEgress } = await import("@/lib/execution/personal-egress")
          await assertPersonalToolEgress(name, invocation)
        }
        // Running host-side reuses the host's SSRF guard and rate limiter, but
        // NOT the plugin's own egress clamp — `runWebBuiltinTool` has never
        // heard of a manifest. `web_fetch` is the one promoted tool whose
        // target the PLUGIN chooses, so it stays inside
        // `networkAccess.allowedDomains` exactly like `ctx.network` would.
        // (`web_search` reaches only the user's configured search providers,
        // which the plugin does not pick, so the allowlist does not apply.)
        const egressDenial = deniedHostToolEgress(pluginId, manager, name, args)
        if (egressDenial) return egressDenial
        const runtime = resolvePluginHostRuntime({
          pluginId,
          ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(opts?.messageId ? { messageId: opts.messageId } : {}),
        })
        return runtime.runHostTool(name, args ?? {}, {
          ...(opts?.signal ? { signal: opts.signal } : {}),
        })
      }
      // ── 2. The calling plugin's own tools ─────────────────────────────────
      // Cross-plugin calls are NOT reachable from here: `invokePluginTool`
      // enforces ownership, and a plugin that means to call another plugin's
      // tool must declare the dependency and use `invokeDependencyTool`.
      const { result } = await invokePluginTool(pluginId, name, args ?? {}, {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.messageId ? { messageId: opts.messageId } : {}),
        ...pluginExecutionContext(pluginId),
        callerPluginId: pluginId,
        reason: `plugin ${pluginId} invoked tool ${name}`,
      })
      return result
    }) as PluginAgentAPI["invokeTool"],

    invokeDependencyTool: async (dependencyId, name, args, opts) => {
      if (!pluginHasApiPermission(pluginId, "agent:control")) {
        throw new Error(
          'agent.invokeDependencyTool requires the "agent:control" permission — declare it in the plugin manifest.'
        )
      }
      const caller = manager.getPlugin(pluginId)
      const declaredDependencies = caller?.manifest.dependencies
      const range =
        declaredDependencies && Object.hasOwn(declaredDependencies, dependencyId)
          ? declaredDependencies[dependencyId]
          : undefined
      if (!range) {
        throw new Error(`plugin ${pluginId} has not declared dependency ${dependencyId}`)
      }
      const target = manager.getPlugin(dependencyId)
      if (target && !satisfiesConstraint(target.manifest.version, range)) {
        throw new Error(
          `dependency ${dependencyId}@${target.manifest.version} does not satisfy declared range "${range}" for plugin ${pluginId}`
        )
      }
      if (!name) throw new Error("agent.invokeDependencyTool requires a tool name")
      const { result } = await invokePluginTool(dependencyId, name, args ?? {}, {
        ...(opts?.signal ? { signal: opts.signal } : {}),
        ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
        ...(opts?.messageId ? { messageId: opts.messageId } : {}),
        ...pluginExecutionContext(pluginId),
        callerPluginId: pluginId,
        reason: `plugin ${pluginId} invoked dependency tool ${dependencyId}/${name}`,
      })
      return result
    },

    runExternalAgent: async (presetOrAgentId, prompt, options) => {
      const { runPluginExternalAgent } = await import("@/lib/plugin/api/external-agent-api")
      return runPluginExternalAgent(pluginId, presetOrAgentId, prompt, options)
    },

    cancelAgent: (agentId: string) => {
      if (!pluginHasApiPermission(pluginId, "agent:control")) {
        throw new Error(
          'agent.cancelAgent requires the "agent:control" permission — declare it in the plugin manifest.'
        )
      }
      void Promise.all([
        import("@/lib/ai/agent/background-agent-manager"),
        import("@/lib/ai/agent/execution/delegation/cancel-subagent"),
      ])
        .then(async ([{ getBackgroundAgentManager }, { cancelChildRun }]) => {
          // Only an agent the Job Center tracks, as before: the one stop below
          // also reaches subagent runs, which a plugin's id never named.
          const tracked = getBackgroundAgentManager()
            .list()
            .some((entry) => entry.id === agentId)
          // Through the one stop: the agent's run and every run under it.
          const cancelled = tracked && (await cancelChildRun(agentId))
          if (!cancelled) {
            createLogger(pluginId).warn(`No active background agent to cancel: ${agentId}`)
          }
        })
        .catch((error) =>
          recordSilentFailure(
            pluginId,
            {
              site: "agent.cancelAgent",
              message: `Failed to cancel agent ${agentId}`,
              expected: false,
            },
            error
          )
        )
    },

    // M1·T5 — Plugin-first Computer Use capability registration.
    // Each method writes into the matching §A-3 overlay registry. The plugin
    // manager calls `unregister*ByPlugin(pluginId)` during disable, so plugins
    // don't have to track ids individually — bulk cleanup is automatic.
    registerMcpServerPreset: (def: PluginMcpServerPresetDef) => {
      registerMcpServerPreset(def.id, def, { pluginId })
      refreshAllPackWarnings()
    },

    registerNativeAnthropicTool: (def: PluginNativeAnthropicToolDef) => {
      registerNativeAnthropicTool(def.id, def, { pluginId })
      refreshAllPackWarnings()
    },

    registerSkill: (def: PluginSkillDef) => {
      registerSkill(def.id, def, { pluginId })
      refreshAllPackWarnings()
    },

    registerExternalAgentPreset: (def: PluginExternalAgentPresetDef) => {
      const { id, ...config } = def
      registerExternalAgentPresetOverlay(id, config, { pluginId })
    },

    registerExternalAgentAdapter: (id: string, factory: ProtocolAdapterFactory) => {
      registerPluginProtocolAdapter(`${pluginId}:${id}`, factory, { pluginId })
    },

    // Package B — input/output guardrails. Registration is ungated (a plugin's
    // own validators); guardrails only take effect on runs the plugin starts.
    guardrails: {
      register: (guardrail: PluginGuardrail) => {
        registerGuardrail(guardrail.id, guardrail, { pluginId })
      },
      unregister: (id: string) => {
        const entry = listGuardrailEntries().find((candidate) => candidate.id === id)
        if (!entry) return
        if (entry.pluginId !== pluginId) {
          throw new Error(`plugin ${pluginId} does not own guardrail ${id}`)
        }
        unregisterGuardrailById(id)
      },
      list: () => listGuardrailIds(),
    },

    // Package C — programmatic dispatch. Both reach the host's agent fan-out
    // surface, so they require the `agent:dispatch` permission.
    dispatchSubagent: async (
      idOrDef: string | PluginSubagentDef,
      prompt: string,
      options?: PluginDispatchSubagentOptions
    ) => {
      if (!pluginHasApiPermission(pluginId, "agent:dispatch")) {
        throw new Error(
          'agent.dispatchSubagent requires the "agent:dispatch" permission — declare it in the plugin manifest.'
        )
      }
      // A subagent that runs on an external agent spawns an outside coding
      // process, exactly what `runExternalAgent` gates (ADR-0216 decision 3).
      if (
        (await resolveSubagentExternalTarget(idOrDef, options)) &&
        !pluginHasApiPermission(pluginId, "agent:dispatch-external")
      ) {
        throw new Error(
          'agent.dispatchSubagent to an external agent also requires the "agent:dispatch-external" permission — declare it in the plugin manifest.'
        )
      }
      // Public plugin arguments cannot manufacture a trusted workflow identity.
      const { _knowledgeAccess: ignoredKnowledgeAccess, ...publicOptions } = options ?? {}
      void ignoredKnowledgeAccess
      // Only the Host invocation may parent a child run (ADR-0252 §3).
      const origin = pluginChildRunOrigin(pluginId, options?.abortSignal)
      return dispatchSubagentAsChildRun(idOrDef, prompt, options ? publicOptions : undefined, {
        surface: "plugin",
        pluginId,
        ...(origin?.executionRunId ? { parentRunId: origin.executionRunId } : {}),
        ...(origin?.sessionId ? { sessionId: origin.sessionId } : {}),
      })
    },

    getSubagentRun: async (runId: string) => {
      if (!pluginHasApiPermission(pluginId, "agent:dispatch")) {
        throw new Error(
          'agent.getSubagentRun requires the "agent:dispatch" permission — declare it in the plugin manifest.'
        )
      }
      return getSubagentRun(pluginId, runId)
    },

    runTeam: async (teamOrConfig: string | AgentTeam, options?: PluginRunTeamOptions) => {
      if (!pluginHasApiPermission(pluginId, "agent:dispatch")) {
        throw new Error(
          'agent.runTeam requires the "agent:dispatch" permission — declare it in the plugin manifest.'
        )
      }
      // Only the Host invocation may parent a child run, and it is read before
      // any import: another call of this plugin may be open by then.
      const origin = pluginChildRunOrigin(pluginId, options?.abortSignal)
      const { authorityParentRunId } = await import("@/lib/execution/acting-authority")
      const parentRunId = await authorityParentRunId(origin)
      return runTeam(teamOrConfig, options, parentRunId ? { parentRunId } : undefined)
    },

    // Package D — durable multi-turn sessions. Creating/resuming a session
    // reaches the chat-session store, so it requires the session permissions.
    sessions: {
      create: async (options?: PluginCreateSessionOptions) => {
        if (!pluginHasApiPermission(pluginId, "session:write")) {
          throw new Error(
            'agent.sessions.create requires the "session:write" permission — declare it in the plugin manifest.'
          )
        }
        return createPluginAgentSession(options, pluginId)
      },
      resume: async (sessionId: string) => {
        if (!pluginHasApiPermission(pluginId, "session:read")) {
          throw new Error(
            'agent.sessions.resume requires the "session:read" permission — declare it in the plugin manifest.'
          )
        }
        return resumePluginAgentSession(sessionId, pluginId)
      },
      send: async (sessionId, prompt, options) => {
        if (!pluginHasApiPermission(pluginId, "session:write")) {
          throw new Error(
            'agent.sessions.send requires the "session:write" permission — declare it in the plugin manifest.'
          )
        }
        return (await resumePluginAgentSession(sessionId, pluginId)).send(prompt, options)
      },
      history: async (sessionId) => {
        if (!pluginHasApiPermission(pluginId, "session:read")) {
          throw new Error(
            'agent.sessions.history requires the "session:read" permission — declare it in the plugin manifest.'
          )
        }
        return (await resumePluginAgentSession(sessionId, pluginId)).history()
      },
      end: async (sessionId) => {
        if (!pluginHasApiPermission(pluginId, "session:write")) {
          throw new Error(
            'agent.sessions.end requires the "session:write" permission — declare it in the plugin manifest.'
          )
        }
        await endPluginAgentSession(sessionId)
      },
    },

    // Package E — context/memory providers + guarded reads. Provider
    // registration is ungated (a plugin's own ambient context); the reads reach
    // new sensitive data domains so each needs its own permission.
    context: {
      registerProvider: (provider: PluginContextProvider) => {
        registerContextProvider(provider.id, provider, { pluginId })
      },
      unregisterProvider: (id: string) => {
        const entry = listContextProviderEntries().find((candidate) => candidate.id === id)
        if (!entry) return
        if (entry.pluginId !== pluginId) {
          throw new Error(`plugin ${pluginId} does not own context provider ${id}`)
        }
        unregisterContextProviderById(id)
      },
      listProviders: () => listContextProviderIds(),
      readSharedMemory: async (teamId: string, opts?: PluginSharedMemoryReadOptions) => {
        if (!pluginHasApiPermission(pluginId, "agent:shared-memory:read")) {
          throw new Error(
            'agent.context.readSharedMemory requires the "agent:shared-memory:read" permission — declare it in the plugin manifest.'
          )
        }
        return readSharedMemory(teamId, opts, pluginExecutionContext(pluginId))
      },
      queryTwinMemory: async (
        characterId: string,
        query: string,
        opts?: PluginTwinMemoryQueryOptions
      ) => {
        if (!pluginHasApiPermission(pluginId, "twin:read")) {
          throw new Error(
            'agent.context.queryTwinMemory requires the "twin:read" permission — declare it in the plugin manifest.'
          )
        }
        return queryTwinMemory(characterId, query, opts, pluginExecutionContext(pluginId))
      },
    },
  }
}

// =============================================================================
// Settings API
// =============================================================================

/**
 * @deprecated Prefer `ctx.configuration`, which validates against `manifest.configSchema`
 * and integrates with the Host settings panel. Retained for API compatibility; storage is
 * scoped per active account and gated by `settings:read` / `settings:write`.
 */
function createSettingsAPI(pluginId: string): PluginSettingsAPI {
  const listeners = new Map<string, Set<(value: unknown) => void>>()

  return {
    get: <T>(key: string): T | undefined => {
      const data = readPluginSettings(getActiveAccountId(), pluginId)
      return Object.hasOwn(data, key) ? (data[key] as T) : undefined
    },

    set: <T>(key: string, value: T) => {
      const accountId = getActiveAccountId()
      const data = readPluginSettings(accountId, pluginId)
      Object.defineProperty(data, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
      // Throws when storage refuses the write, before any listener hears of it.
      writePluginSettings(accountId, pluginId, data)

      // Notify same-context listeners synchronously on a real write.
      const keyListeners = listeners.get(key)
      if (keyListeners) {
        keyListeners.forEach((listener) => {
          try {
            listener(value)
          } catch (error) {
            createLogger(pluginId).error(
              `Plugin ${pluginId} settings onChange handler for ${key} threw:`,
              error
            )
          }
        })
      }
    },

    onChange: (key: string, handler: (value: unknown) => void) => {
      if (!listeners.has(key)) {
        listeners.set(key, new Set())
      }
      listeners.get(key)!.add(handler)

      return () => {
        listeners.get(key)?.delete(handler)
      }
    },
  }
}

// =============================================================================
// Python API
// =============================================================================

function createPythonAPI(pluginId: string, manager: PluginManager): PluginPythonAPI {
  const rateLimiter = getPluginRateLimiter()
  return {
    call: async <T>(functionName: string, ...args: unknown[]): Promise<T> => {
      rateLimiter.check(pluginId, "python:call")
      return manager.callPythonFunction<T>(pluginId, functionName, args)
    },

    eval: async <T>(code: string, locals?: Record<string, unknown>): Promise<T> => {
      rateLimiter.check(pluginId, "python:eval")
      return manager.evalPython<T>(pluginId, code, locals)
    },

    import: async (moduleName: string) => {
      rateLimiter.check(pluginId, "python:import")
      try {
        await manager.importPythonModule(pluginId, moduleName)
      } catch (error) {
        recordSilentFailure(
          pluginId,
          {
            site: "python.import",
            message: `Failed to import Python module: ${moduleName}`,
            expected: false,
          },
          error
        )
        throw error
      }

      return {
        call: async <T>(functionName: string, ...args: unknown[]): Promise<T> => {
          rateLimiter.check(pluginId, "python:call")
          return manager.callPythonModule<T>(pluginId, moduleName, functionName, args)
        },

        getattr: async <T>(name: string): Promise<T> => {
          rateLimiter.check(pluginId, "python:call")
          return manager.getPythonModuleAttribute<T>(pluginId, moduleName, name)
        },
      }
    },
  }
}

// =============================================================================
// Browser API (ADR-0201)
// =============================================================================

/**
 * `ctx.browser` drives a real browser with the user's sessions in it, so every
 * method needs `agent:control` (`saveAnnotation` also `session:read`, as the
 * contract catalog declares). The synchronous router / consent / pane reads
 * skip the async consent overlay so they stay synchronous; they still require
 * the granted permission. Only the bundled Browser Tools plugin receives the
 * full engine; every other plugin gets the facade without the credential,
 * storage-value, request-body and cookie methods.
 */
const BROWSER_GUARD_MAP: Record<keyof PluginBrowserAPI, PluginPermission | PluginPermission[]> = {
  routeEngine: "agent:control",
  isDomainAuthorized: "agent:control",
  primeDomainGrants: "agent:control",
  saveAnnotation: ["agent:control", "session:read"],
  primeLocalRouting: "agent:control",
  ensureLocalEngine: "agent:control",
  openPane: "agent:control",
  openTab: "agent:control",
  listTabs: "agent:control",
  showTab: "agent:control",
  closeTab: "agent:control",
  onTabClosed: "agent:control",
  attachDownload: "agent:control",
  isSurfaceVisible: "agent:control",
}

const BROWSER_SYNC_METHODS: ReadonlyArray<keyof PluginBrowserAPI> = [
  "routeEngine",
  "isDomainAuthorized",
  "openPane",
  "onTabClosed",
  "attachDownload",
  "isSurfaceVisible",
]

export function createGuardedBrowserAPI(
  pluginId: string,
  source: Plugin["source"] | undefined
): PluginBrowserAPI {
  return createGuardedAPI(
    pluginId,
    createBrowserAPI({ firstParty: isFirstPartyBrowserPlugin(pluginId, source), pluginId }),
    BROWSER_GUARD_MAP,
    { consentExempt: BROWSER_SYNC_METHODS }
  )
}

// =============================================================================
// Network API
// =============================================================================

/**
 * Persist a ledger grant once the user consents to a "confirm"-tier native
 * call. The native fs/secrets/clipboard/network namespaces route through the
 * `plugin_api_invoke` gateway, which the Rust host re-gates against its own
 * ledger — so after a renderer consent we must mirror the grant to the host or
 * the very next gateway call is denied. No-op in the browser (no Rust ledger).
 */
function persistHostConsentGrant(pluginId: string, permission: string): void {
  if (!isPluginGatewayAvailable()) return
  void grantPluginPermission(pluginId, permission, "user").catch(() => undefined)
}

/**
 * Wrap a native gateway namespace so every method (a) requires its declared
 * permission and (b) routes dangerous-tier actions through the per-call consent
 * overlay before running — closing the gap where these namespaces previously
 * only rate-limited. Pure helpers go in `unguarded`.
 */
function decodeBinaryGatewayResponse(
  payload: number[] | { encoding: "base64"; data: string }
): Uint8Array {
  if (
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload.encoding === "base64"
  ) {
    return decodeBase64(payload.data)
  }
  return Uint8Array.from(payload as number[])
}

function createAbortError(signal?: AbortSignal): Error {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError")
}

/**
 * Subscribe to a host-emitted event over Tauri's IPC channel (when running on
 * desktop) and the DOM `CustomEvent` channel (fallback / test environments),
 * guarding early disposal with `safeUnlisten` against Tauri 2.11's unlisten race.
 */
function subscribeTauriOrDomEvent<T>(
  eventName: string,
  handler: (payload: T | undefined) => void,
  options: { dom?: boolean } = {}
): () => void {
  let disposed = false
  let unlistenTauri: (() => void | Promise<void>) | null = null
  const useDom = options.dom !== false

  const domHandler = (event: Event) => {
    if (!disposed) handler((event as CustomEvent<T>).detail)
  }
  if (useDom && typeof window !== "undefined") {
    window.addEventListener(eventName, domHandler as EventListener)
  }
  if (isTauri()) {
    void listen<T>(eventName, (event) => {
      if (!disposed) handler(event.payload)
    }).then(
      (unlisten) => {
        if (disposed) safeUnlisten(unlisten)
        else unlistenTauri = unlisten
      },
      () => {
        // Non-Tauri / mocked test environment fallback.
      }
    )
  }

  return () => {
    if (disposed) return
    disposed = true
    if (useDom && typeof window !== "undefined") {
      window.removeEventListener(eventName, domHandler as EventListener)
    }
    safeUnlisten(unlistenTauri)
    unlistenTauri = null
  }
}

function guardNativeApi<T extends object>(
  pluginId: string,
  api: T,
  permissionMap: Partial<Record<keyof T, PluginPermission | PluginPermission[]>>,
  options: {
    unguarded?: ReadonlyArray<keyof T>
    consentExempt?: ReadonlyArray<keyof T>
    getSignal?: (method: keyof T, args: unknown[]) => AbortSignal | undefined
  } = {}
): T {
  return createGuardedAPI(pluginId, api, permissionMap, {
    ...options,
    onConsentGranted: (permission) => persistHostConsentGrant(pluginId, permission),
  })
}

const SETTINGS_GUARD_MAP: Partial<Record<keyof PluginSettingsAPI, PluginPermission>> = {
  get: "settings:read",
  onChange: "settings:read",
  set: "settings:write",
}

const PYTHON_GUARD_MAP: Partial<Record<keyof PluginPythonAPI, PluginPermission>> = {
  call: "python:execute",
  eval: "python:execute",
  import: "python:execute",
}

const SHELL_GUARD_MAP: Partial<Record<keyof PluginShellAPI, PluginPermission>> = {
  execute: "shell:execute",
  open: "shell:execute",
  showInFolder: "shell:execute",
  spawn: "process:spawn",
}

const PERSISTENT_PROCESSES_GUARD_MAP: Record<keyof PluginPersistentProcessesAPI, PluginPermission> =
  {
    start: "process:persistent",
    waitUntilReady: "process:persistent",
    get: "process:persistent",
    list: "process:persistent",
    stop: "process:persistent",
    readOutput: "process:persistent",
    write: "process:persistent",
    onChange: "process:persistent",
    openPreview: "process:persistent",
    getPreview: "process:persistent",
    closePreview: "process:persistent",
  }

const ENDPOINTS_GUARD_MAP: Partial<Record<keyof PluginEndpointsAPI, PluginPermission>> = {
  run: ENDPOINT_PERMISSIONS.program,
  fetch: ENDPOINT_PERMISSIONS.http,
  callTool: ENDPOINT_PERMISSIONS.mcp,
}

const WINDOW_GUARD_MAP: Partial<Record<keyof PluginWindowAPI, PluginPermission>> = {
  create: "extension:ui",
  getMain: "extension:ui",
  getAll: "extension:ui",
  focus: "extension:ui",
}

const NETWORK_GUARD_MAP: Partial<Record<keyof PluginNetworkAPI, PluginPermission>> = {
  get: "network:fetch",
  post: "network:fetch",
  put: "network:fetch",
  delete: "network:fetch",
  patch: "network:fetch",
  fetch: "network:fetch",
  download: "network:fetch",
  upload: "network:upload",
}

const NETWORK_HTTP_METHODS = new Set<NetworkHttpMethod>([
  "GET",
  "POST",
  "PUT",
  "DELETE",
  "PATCH",
  "HEAD",
  "OPTIONS",
])

const FS_GUARD_MAP: Partial<Record<keyof PluginFileSystemAPI, PluginPermission>> = {
  readText: "filesystem:read",
  readBinary: "filesystem:read",
  readJson: "filesystem:read",
  exists: "filesystem:read",
  readDir: "filesystem:read",
  stat: "filesystem:read",
  watch: "filesystem:read",
  resolvePath: "filesystem:read",
  writeText: "filesystem:write",
  writeBinary: "filesystem:write",
  writeJson: "filesystem:write",
  appendText: "filesystem:write",
  mkdir: "filesystem:write",
  remove: "filesystem:write",
  copy: "filesystem:write",
  move: "filesystem:write",
}

const CLIPBOARD_GUARD_MAP: Partial<Record<keyof PluginClipboardAPI, PluginPermission>> = {
  readText: "clipboard:read",
  readImage: "clipboard:read",
  hasText: "clipboard:read",
  hasImage: "clipboard:read",
  writeText: "clipboard:write",
  writeImage: "clipboard:write",
  clear: "clipboard:write",
}

const SECRETS_GUARD_MAP: Partial<Record<keyof PluginSecretsAPI, PluginPermission>> = {
  get: "secrets:read",
  has: "secrets:read",
  keys: "secrets:read",
  store: "secrets:write",
  delete: "secrets:write",
}

const DB_GUARD_MAP: Partial<Record<keyof PluginDatabaseAPI, PluginPermission>> = {
  query: "database:read",
  tableExists: "database:read",
  execute: "database:write",
  createTable: "database:write",
  dropTable: "database:write",
  transaction: "database:write",
}

const warnedLiteralCredentialFields = new Set<string>()
// Mirror the native plugin gateway. The browser cannot recheck a redirect
// destination before dispatch, so only the manifest-approved hop is allowed.
const PLUGIN_BROWSER_REQUEST = { redirect: "error", credentials: "omit" } as const
const MAX_PLUGIN_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_PLUGIN_DOWNLOAD_BYTES = 20 * 1024 * 1024

export function __resetLiteralCredentialWarningsForTesting(): void {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("__resetLiteralCredentialWarningsForTesting is only callable in NODE_ENV=test")
  }
  warnedLiteralCredentialFields.clear()
}

function createNetworkAPI(
  pluginId: string,
  /** Read per request: the person may edit the allowlist while the plugin runs. */
  readNetworkAccess: () => PluginManifest["networkAccess"],
  isBuiltin: boolean,
  signalForCall: (signal?: AbortSignal) => AbortSignal | undefined
): PluginNetworkAPI {
  const rateLimiter = getPluginRateLimiter()
  const secrets = createSecretsAPI(pluginId)
  const egressContext = pluginEgressContextResolver(pluginId)
  const prepareEgress = async (
    url: string,
    method: NetworkHttpMethod,
    options?: NetworkRequestOptions,
    fileContentPolicy?: UploadOptions["fileContentPolicy"]
  ) => {
    const signal = signalForCall(options?.signal)
    const literals = new Set<string>()
    const networkAccess = readNetworkAccess()
    const egress = sanitizePluginNetworkEgress(
      pluginId,
      {
        url,
        headers: options?.headers,
        query: options?.query,
        body: options?.body,
        piiPolicy: options?.piiPolicy,
      },
      {
        oauthTokenKeys: getHostPkceTokenRequestExemptKeys(options, url),
        isBuiltin,
        literalCredentials: networkAccess?.literalCredentials,
        onLiteralCredential: (position, name) => literals.add(`${position}:${name}`),
      }
    )
    if (!reachesOwnProcess(egress.url, method, networkAccess, processRecordsOf(pluginId))) {
      assertNetworkRequestAllowed(
        pluginId,
        egress.url,
        method,
        networkAccess,
        getPluginSecurityPosture()
      )
    }
    if (fileContentPolicy) {
      if (fileContentPolicy !== "allow") {
        throw new Error("network:upload file content is blocked; set fileContentPolicy to allow")
      }
      if (!options?.dataClassification) {
        throw new Error(
          "network:upload requires dataClassification when fileContentPolicy is allow"
        )
      }
    }
    // Only the unresolved/sanitized request is ever used for audit and warnings.
    auditEgress(egress.url, method, options, fileContentPolicy)
    for (const field of literals) {
      getPermissionGuard().recordUsage(
        pluginId,
        fileContentPolicy ? "network:upload" : "network:fetch",
        `literal-credential ${field}`
      )
      const warningKey = JSON.stringify([pluginId, field.toLowerCase()])
      if (!warnedLiteralCredentialFields.has(warningKey)) {
        warnedLiteralCredentialFields.add(warningKey)
        createLogger(pluginId).warn(
          `Literal network credential ${field}: use secretRef for stored secrets; literal fields will be inspected in the next release.`
        )
      }
    }
    const target = new URL(egress.url)
    const guardedSecrets = createGuardedAPI(pluginId, secrets, SECRETS_GUARD_MAP, {
      getSignal: () => signal,
      context: `Network credential for ${method} ${target.origin}${target.pathname}`,
      // Keep the existing confirm-tier consent and ledger mirror, but give the
      // user the sanitized network destination rather than an opaque get call.
      onConsentGranted: async (permission) => {
        if (isPluginGatewayAvailable()) {
          await grantPluginPermission(pluginId, permission, "user")
        }
      },
    })
    const resolved = await resolveNetworkCredentials(egress, (key) => guardedSecrets.get(key))
    return { ...resolved, signal, personalContext: egressContext() }
  }
  const auditEgress = (
    url: string,
    method: NetworkHttpMethod,
    options?: Pick<NetworkRequestOptions, "dataClassification" | "piiPolicy">,
    fileContentPolicy?: UploadOptions["fileContentPolicy"]
  ): void => {
    const target = new URL(url)
    getPermissionGuard().recordUsage(
      pluginId,
      fileContentPolicy ? "network:upload" : "network:fetch",
      `egress ${method} ${target.origin}${target.pathname} ` +
        `classification=${options?.dataClassification ?? "unspecified"} ` +
        (fileContentPolicy
          ? `metadataPii=${options?.piiPolicy ?? "redact"} fileContent=${fileContentPolicy}/raw`
          : `pii=${options?.piiPolicy ?? "redact"}`)
    )
  }
  const parseBrowserResponse = async <T>(
    response: Response,
    responseType?: NetworkRequestOptions["responseType"]
  ): Promise<NetworkResponse<T>> => {
    const resolvedType = responseType || "json"
    let data: unknown

    if (resolvedType === "text") {
      data = await response.text()
    } else if (resolvedType === "blob") {
      data = await response.blob()
    } else if (resolvedType === "arraybuffer") {
      data = await response.arrayBuffer()
    } else {
      const contentType = response.headers.get("content-type") || ""
      data = contentType.includes("application/json")
        ? await response.json()
        : await response.text()
    }

    return {
      ok: response.ok,
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
      data: data as T,
    }
  }

  const makeRequest = async <T>(
    url: string,
    options?: NetworkRequestOptions
  ): Promise<NetworkResponse<T>> => {
    rateLimiter.check(pluginId, "network:fetch")
    const method = (options?.method ?? "GET").toUpperCase() as NetworkHttpMethod
    if (!NETWORK_HTTP_METHODS.has(method)) {
      throw new Error(`network policy denied unsupported HTTP method: ${String(options?.method)}`)
    }
    const egress = await prepareEgress(url, method, options)
    const requestOptions = {
      ...options,
      signal: egress.signal,
      method,
      headers: egress.headers,
      body: egress.body,
    }
    delete requestOptions.dataClassification
    delete requestOptions.piiPolicy
    delete requestOptions.query
    return runPersonalEgressOperation(egress.personalContext, () =>
      egress.dispatch(async () => {
        if (!isPluginGatewayAvailable()) {
          const headers = { ...(requestOptions.headers ?? {}) }
          const body =
            requestOptions.body === undefined || typeof requestOptions.body === "string"
              ? requestOptions.body
              : JSON.stringify(requestOptions.body)
          if (body !== undefined && typeof requestOptions.body !== "string") {
            const hasContentType = Object.keys(headers).some(
              (header) => header.toLowerCase() === "content-type"
            )
            if (!hasContentType) headers["content-type"] = "application/json"
          }
          const response = await proxyFetch(egress.url, {
            ...PLUGIN_BROWSER_REQUEST,
            method,
            headers,
            body,
            signal: requestOptions.signal,
            timeout: requestOptions.timeout,
            maxResponseBytes: MAX_PLUGIN_RESPONSE_BYTES,
          })
          return parseBrowserResponse<T>(response, options?.responseType)
        }

        const signal = requestOptions.signal
        if (signal?.aborted) {
          throw createAbortError(signal)
        }

        const ipcOptions = { ...requestOptions }
        delete ipcOptions.signal

        const runIpc = async (): Promise<NetworkResponse<T>> => {
          const raw = await invokePluginApi<NetworkResponse<unknown> & { bodyEncoding?: string }>(
            pluginId,
            "network:fetch",
            {
              url: egress.url,
              options: ipcOptions,
            }
          )
          if (raw.bodyEncoding === "base64" && typeof raw.data === "string") {
            const bytes = decodeBase64(raw.data)
            const contentType =
              Object.entries(raw.headers ?? {}).find(
                ([k]) => k.toLowerCase() === "content-type"
              )?.[1] ?? ""
            const decoded =
              options?.responseType === "blob"
                ? new Blob([bytes as Uint8Array<ArrayBuffer>], { type: contentType })
                : bytes.buffer
            return {
              ok: raw.ok,
              status: raw.status,
              statusText: raw.statusText,
              headers: raw.headers,
              data: decoded as T,
            }
          }
          return raw as NetworkResponse<T>
        }

        if (!signal) {
          return runIpc()
        }

        return new Promise<NetworkResponse<T>>((resolve, reject) => {
          const onAbort = () => reject(createAbortError(signal))
          signal.addEventListener("abort", onAbort, { once: true })
          runIpc().then(
            (res) => {
              signal.removeEventListener("abort", onAbort)
              resolve(res)
            },
            (err) => {
              signal.removeEventListener("abort", onAbort)
              reject(err)
            }
          )
        })
      })
    )
  }

  return {
    get: <T>(url: string, options?: NetworkRequestOptions) =>
      makeRequest<T>(url, { ...options, method: "GET" }),

    post: <T>(url: string, body?: unknown, options?: NetworkRequestOptions) =>
      makeRequest<T>(url, { ...options, method: "POST", body }),

    put: <T>(url: string, body?: unknown, options?: NetworkRequestOptions) =>
      makeRequest<T>(url, { ...options, method: "PUT", body }),

    delete: <T>(url: string, options?: NetworkRequestOptions) =>
      makeRequest<T>(url, { ...options, method: "DELETE" }),

    patch: <T>(url: string, body?: unknown, options?: NetworkRequestOptions) =>
      makeRequest<T>(url, { ...options, method: "PATCH", body }),

    fetch: makeRequest,

    download: async (
      url: string,
      destPath: string,
      options?: DownloadOptions
    ): Promise<DownloadResult> => {
      rateLimiter.check(pluginId, "network:download")
      const egress = await prepareEgress(url, "GET", options)
      const { signal } = egress
      return runPersonalEgressOperation(egress.personalContext, () =>
        egress.dispatch(async () => {
          if (signal?.aborted) throw createAbortError(signal)
          if (!isPluginGatewayAvailable()) {
            const response = await fetch(egress.url, {
              ...PLUGIN_BROWSER_REQUEST,
              headers: egress.headers,
              ...(signal && { signal }),
            })
            if (!response.ok) {
              await response.body?.cancel().catch(() => {})
              throw new PluginGatewayError({
                code: "NOT_SUPPORTED",
                message: `Failed to download from ${new URL(egress.url).origin}: ${response.status}`,
                requestId: `browser-network-download-${pluginId}`,
                api: "network:download",
                pluginId,
              })
            }

            const bytes = await readBrowserResponseBytes(response, MAX_PLUGIN_DOWNLOAD_BYTES)
            const contentType = response.headers.get("content-type") ?? "application/octet-stream"
            const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], {
              type: contentType,
            })
            const filename = destPath.split(/[\\/]/).pop() || "download.bin"
            const outcome = await saveExport({
              filename,
              mimeType: contentType,
              data: blob,
              shouldContinue: () => !signal?.aborted,
            })
            if (outcome.kind === "error") throw new Error(outcome.message)
            if (outcome.kind === "cancelled") throw createAbortError(signal)

            return {
              path: outcome.filename,
              confirmation: outcome.confirmation ?? "written",
              size: blob.size,
              contentType: blob.type || undefined,
            }
          }

          const callId = nanoid()
          const cancel = () => {
            void invokePluginApi(pluginId, "network:cancelDownload", { callId }).catch((error) =>
              recordSilentFailure(
                pluginId,
                {
                  site: "network.cancelDownload",
                  message: "The Host could not acknowledge download cancellation",
                  expected: false,
                },
                error
              )
            )
          }
          signal?.addEventListener("abort", cancel, { once: true })
          try {
            return await invokePluginApi<DownloadResult>(pluginId, "network:download", {
              callId,
              url: egress.url,
              destPath,
              headers: egress.headers,
            })
          } catch (error) {
            if (error instanceof PluginGatewayError && error.code === "CANCELLED")
              throw createAbortError(signal)
            throw error
          } finally {
            signal?.removeEventListener("abort", cancel)
          }
        })
      )
    },

    upload: async (
      url: string,
      filePath: string,
      options?: UploadOptions
    ): Promise<NetworkResponse<unknown>> => {
      rateLimiter.check(pluginId, "network:upload")
      const fileContentPolicy = options?.fileContentPolicy ?? "block"
      const egress = await prepareEgress(url, "POST", options, fileContentPolicy)
      return runPersonalEgressOperation(egress.personalContext, () =>
        egress.dispatch(() => {
          egress.signal?.throwIfAborted()
          return invokePluginApi<NetworkResponse<unknown>>(pluginId, "network:upload", {
            url: egress.url,
            filePath,
            headers: egress.headers,
            // When set, the host sends multipart/form-data with this field name;
            // otherwise the file bytes are the raw request body.
            fieldName: options?.fieldName,
            fileContentPolicy,
            dataClassification: options?.dataClassification,
          })
        })
      )
    },
  }
}

// =============================================================================
// File System API
// =============================================================================

function createFileSystemAPI(pluginId: string): PluginFileSystemAPI {
  const rateLimiter = getPluginRateLimiter()
  const dataDir = `plugins_runtime/${pluginId}/data`
  const cacheDir = `plugins_runtime/${pluginId}/cache`
  const tempDir = `plugins_runtime/${pluginId}/temp`
  const notSupported = (api: string): Promise<never> => {
    return Promise.reject(
      new PluginGatewayError({
        code: "NOT_SUPPORTED",
        message: `${api} requires the Cognia desktop app in browser runtime.`,
        requestId: `browser-${api}-${pluginId}`,
        api,
        pluginId,
      })
    )
  }

  return {
    readText: (path: string) => {
      rateLimiter.check(pluginId, "fs:read")
      if (!isPluginGatewayAvailable()) return notSupported("fs:readText")
      return invokePluginApi<string>(pluginId, "fs:readText", { path })
    },

    readBinary: (path: string) => {
      rateLimiter.check(pluginId, "fs:read")
      if (!isPluginGatewayAvailable()) return notSupported("fs:readBinary")
      return invokePluginApi<number[] | { encoding: "base64"; data: string }>(
        pluginId,
        "fs:readBinary",
        { path, encoding: "base64" }
      ).then(decodeBinaryGatewayResponse)
    },

    readJson: async <T>(path: string) => {
      rateLimiter.check(pluginId, "fs:read")
      if (!isPluginGatewayAvailable()) return notSupported("fs:readText")
      const raw = await invokePluginApi<string>(pluginId, "fs:readText", { path })
      return JSON.parse(raw) as T
    },

    writeText: (path: string, content: string) => {
      rateLimiter.check(pluginId, "fs:write")
      if (!isPluginGatewayAvailable()) return notSupported("fs:writeText")
      return invokePluginApi<void>(pluginId, "fs:writeText", { path, content })
    },

    writeBinary: (path: string, content: Uint8Array) => {
      rateLimiter.check(pluginId, "fs:write")
      if (!isPluginGatewayAvailable()) return notSupported("fs:writeBinary")
      return invokePluginApi<void>(pluginId, "fs:writeBinary", {
        path,
        contentBase64: encodeBase64(content),
      })
    },

    writeJson: async (path: string, data: unknown, pretty = true) => {
      rateLimiter.check(pluginId, "fs:write")
      if (!isPluginGatewayAvailable()) return notSupported("fs:writeText")
      const content = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)
      await invokePluginApi<void>(pluginId, "fs:writeText", { path, content })
    },

    appendText: async (path: string, content: string) => {
      rateLimiter.check(pluginId, "fs:write")
      if (!isPluginGatewayAvailable()) return notSupported("fs:appendText")
      await invokePluginApi<void>(pluginId, "fs:appendText", { path, content })
    },

    exists: (path: string) => {
      rateLimiter.check(pluginId, "fs:read")
      if (!isPluginGatewayAvailable()) return notSupported("fs:exists")
      return invokePluginApi<boolean>(pluginId, "fs:exists", { path })
    },

    mkdir: (path: string, recursive = true) => {
      rateLimiter.check(pluginId, "fs:write")
      if (!isPluginGatewayAvailable()) return notSupported("fs:mkdir")
      return invokePluginApi<void>(pluginId, "fs:mkdir", { path, recursive })
    },

    remove: (path: string, recursive = false) => {
      rateLimiter.check(pluginId, "fs:delete")
      if (!isPluginGatewayAvailable()) return notSupported("fs:remove")
      return invokePluginApi<void>(pluginId, "fs:remove", { path, recursive })
    },

    copy: (src: string, dest: string) => {
      rateLimiter.check(pluginId, "fs:write")
      if (!isPluginGatewayAvailable()) return notSupported("fs:copy")
      return invokePluginApi<void>(pluginId, "fs:copy", { src, dest })
    },

    move: (src: string, dest: string) => {
      rateLimiter.check(pluginId, "fs:write")
      if (!isPluginGatewayAvailable()) return notSupported("fs:move")
      return invokePluginApi<void>(pluginId, "fs:move", { src, dest })
    },

    readDir: (path: string) => {
      rateLimiter.check(pluginId, "fs:read")
      if (!isPluginGatewayAvailable()) return notSupported("fs:readDir")
      return invokePluginApi<FileEntry[]>(pluginId, "fs:readDir", { path })
    },

    stat: (path: string) => {
      rateLimiter.check(pluginId, "fs:read")
      if (!isPluginGatewayAvailable()) return notSupported("fs:stat")
      return invokePluginApi<FileStat>(pluginId, "fs:stat", { path })
    },

    watch: (path: string, callback: (event: FileWatchEvent) => void) => {
      const watchId = `${pluginId}:${path}:${nanoid()}`
      const eventName = `plugin-fs-watch:${watchId}`
      const normalizedTarget = path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
      let disposed = false

      const unsub = subscribeTauriOrDomEvent<FileWatchEvent>(eventName, (detail) => {
        if (!detail || typeof detail.path !== "string") return
        const candidate = detail.path.replace(/\\/g, "/").replace(/^\.\//, "")
        if (
          normalizedTarget === "" ||
          normalizedTarget === "." ||
          candidate === normalizedTarget ||
          candidate.startsWith(`${normalizedTarget}/`) ||
          candidate.endsWith(`/${normalizedTarget}`) ||
          candidate.includes(`/${normalizedTarget}/`)
        ) {
          callback(detail)
        }
      })

      invoke("plugin_fs_watch", { pluginId, path, watchId }).catch((error) =>
        recordSilentFailure(
          pluginId,
          {
            site: "fs.watch",
            message: `Failed to watch path: ${path}`,
            expected: false,
          },
          error
        )
      )

      return () => {
        if (disposed) return
        disposed = true
        unsub()
        invoke("plugin_fs_unwatch", { pluginId, watchId }).catch((error) =>
          recordSilentFailure(
            pluginId,
            {
              site: "fs.unwatch",
              message: `Failed to unwatch path: ${path}`,
              expected: false,
            },
            error
          )
        )
      }
    },

    resolvePath: (path: string) => {
      rateLimiter.check(pluginId, "fs:read")
      if (!isPluginGatewayAvailable()) return notSupported("fs:resolvePath")
      return invokePluginApi<string>(pluginId, "fs:resolvePath", { path })
    },

    getDataDir: () => dataDir,
    getCacheDir: () => cacheDir,
    getTempDir: () => tempDir,
  }
}

// =============================================================================
// Clipboard API
// =============================================================================

function createClipboardAPI(_pluginId: string): PluginClipboardAPI {
  const rateLimiter = getPluginRateLimiter()
  const readBrowserText = async () => {
    if (!navigator.clipboard?.readText) {
      throw new PluginGatewayError({
        code: "NOT_SUPPORTED",
        message: "Browser clipboard text read is unavailable in this environment.",
        requestId: `browser-clipboard-read-${_pluginId}`,
        api: "clipboard:readText",
        pluginId: _pluginId,
      })
    }
    return navigator.clipboard.readText()
  }
  const readBrowserItems = async () => {
    if (!navigator.clipboard?.read) {
      throw new PluginGatewayError({
        code: "NOT_SUPPORTED",
        message: "Browser clipboard image read is unavailable in this environment.",
        requestId: `browser-clipboard-read-image-${_pluginId}`,
        api: "clipboard:readImage",
        pluginId: _pluginId,
      })
    }
    return navigator.clipboard.read()
  }
  return {
    readText: () => {
      rateLimiter.check(_pluginId, "clipboard:read")
      if (!isPluginGatewayAvailable()) {
        return readBrowserText()
      }
      return invokePluginApi<string>(_pluginId, "clipboard:readText", {})
    },
    writeText: (text: string) => {
      rateLimiter.check(_pluginId, "clipboard:write")
      if (!isPluginGatewayAvailable()) {
        if (!navigator.clipboard?.writeText) {
          throw new PluginGatewayError({
            code: "NOT_SUPPORTED",
            message: "Browser clipboard text write is unavailable in this environment.",
            requestId: `browser-clipboard-write-${_pluginId}`,
            api: "clipboard:writeText",
            pluginId: _pluginId,
          })
        }
        return navigator.clipboard.writeText(text)
      }
      return invokePluginApi<void>(_pluginId, "clipboard:writeText", { text })
    },
    readImage: async () => {
      rateLimiter.check(_pluginId, "clipboard:read")
      if (!isPluginGatewayAvailable()) {
        const items = await readBrowserItems()
        for (const item of items) {
          const imageType = item.types.find((t) => t.startsWith("image/"))
          if (imageType) {
            const blob = await item.getType(imageType)
            return new Uint8Array(await blob.arrayBuffer())
          }
        }
        return null
      }
      const value = await invokePluginApi<number[] | { encoding: "base64"; data: string } | null>(
        _pluginId,
        "clipboard:readImage",
        { encoding: "base64" }
      )
      return value ? decodeBinaryGatewayResponse(value) : null
    },
    writeImage: async (data: Uint8Array, format?: "png" | "jpeg") => {
      rateLimiter.check(_pluginId, "clipboard:write")
      if (!isPluginGatewayAvailable()) {
        if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
          throw new PluginGatewayError({
            code: "NOT_SUPPORTED",
            message: "Browser clipboard image write is unavailable in this environment.",
            requestId: `browser-clipboard-write-image-${_pluginId}`,
            api: "clipboard:writeImage",
            pluginId: _pluginId,
          })
        }
        const mimeType = format === "jpeg" ? "image/jpeg" : "image/png"
        const blob = new Blob([data as Uint8Array<ArrayBuffer>], { type: mimeType })
        await navigator.clipboard.write([new ClipboardItem({ [mimeType]: blob })])
        return
      }
      await invokePluginApi<void>(_pluginId, "clipboard:writeImage", {
        data: encodeBase64(data),
        format,
      })
    },
    hasText: async () => {
      rateLimiter.check(_pluginId, "clipboard:read")
      if (!isPluginGatewayAvailable()) return (await readBrowserText()).length > 0
      return invokePluginApi<boolean>(_pluginId, "clipboard:hasText", {})
    },
    hasImage: async () => {
      rateLimiter.check(_pluginId, "clipboard:read")
      if (!isPluginGatewayAvailable()) {
        const items = await readBrowserItems()
        return items.some((item) => item.types.some((type) => type.startsWith("image/")))
      }
      return invokePluginApi<boolean>(_pluginId, "clipboard:hasImage", {})
    },
    clear: () => {
      rateLimiter.check(_pluginId, "clipboard:write")
      if (!isPluginGatewayAvailable()) {
        if (!navigator.clipboard?.writeText) {
          throw new PluginGatewayError({
            code: "NOT_SUPPORTED",
            message: "Browser clipboard clear is unavailable in this environment.",
            requestId: `browser-clipboard-clear-${_pluginId}`,
            api: "clipboard:clear",
            pluginId: _pluginId,
          })
        }
        return navigator.clipboard.writeText("")
      }
      return invokePluginApi<void>(_pluginId, "clipboard:clear", {})
    },
  }
}

// =============================================================================
// Shell API
// =============================================================================

function createShellAPI(pluginId: string, supported: boolean): PluginShellAPI {
  const egressContext = pluginEgressContextResolver(pluginId)
  const rateLimiter = getPluginRateLimiter()
  return {
    execute: (command: string, options?: ShellOptions) => {
      rateLimiter.check(pluginId, "shell:execute")
      return runPersonalEgressOperation(egressContext(), () =>
        invokePluginApi<ShellResult>(pluginId, "shell:execute", { command, options })
      )
    },

    spawn: (command: string, args?: string[], options?: SpawnOptions): ChildProcess => {
      if (supported) {
        rateLimiter.check(pluginId, "process:spawn")
        return spawnPluginProcess(pluginId, command, args, options)
      }
      throw new PluginGatewayError({
        code: "NOT_SUPPORTED",
        message: "ctx.shell.spawn is not supported: the host has no process backend",
        requestId: `${pluginId}:shell:spawn`,
        api: "shell:spawn",
        pluginId,
      })
    },

    open: (path: string) => {
      rateLimiter.check(pluginId, "shell:execute")
      return runPersonalEgressOperation(egressContext(), () =>
        invokePluginApi<void>(pluginId, "shell:open", { path })
      )
    },
    showInFolder: (path: string) => {
      rateLimiter.check(pluginId, "shell:execute")
      return runPersonalEgressOperation(egressContext(), () =>
        invokePluginApi<void>(pluginId, "shell:showInFolder", { path })
      )
    },
  }
}

// =============================================================================
// Database API
// =============================================================================

/** A BLOB on the wire, in parameters and in rows (`BLOB_KEY` in `plugin_db.rs`). */
interface DatabaseBlob {
  $blob: string
}

function isDatabaseBlob(value: unknown): value is DatabaseBlob {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<DatabaseBlob>).$blob === "string" &&
    Object.keys(value).length === 1
  )
}

function encodeDatabaseValue(value: unknown): unknown {
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    return { $blob: encodeBase64(bytes) } satisfies DatabaseBlob
  }
  // By tag: a plugin's buffer may come from another realm.
  if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
    return encodeDatabaseValue(new Uint8Array(value as ArrayBuffer))
  }
  // Objects are stored as JSON text. One the plugin wrote in the wire form of
  // a BLOB is no different, so it goes out as that text.
  return isDatabaseBlob(value) ? JSON.stringify(value) : value
}

async function invokeDatabaseQuery<T>(
  pluginId: string,
  api: "db:query" | "db:txQuery",
  payload: { txId?: string; sql: string; params?: unknown[] }
): Promise<T[]> {
  const rows = await invokePluginApi<Record<string, unknown>[]>(pluginId, api, payload)
  for (const row of rows) {
    for (const [column, value] of Object.entries(row)) {
      if (isDatabaseBlob(value)) row[column] = decodeBase64(value.$blob)
    }
  }
  return rows as T[]
}

function encodeTableSchema(schema: TableSchema): TableSchema {
  // The host says what is wrong with a schema that has no columns.
  if (!Array.isArray(schema?.columns)) return schema
  return {
    ...schema,
    columns: schema.columns.map((column) => ({
      ...column,
      default: encodeDatabaseValue(column.default),
    })),
  }
}

function createDatabaseAPI(pluginId: string): PluginDatabaseAPI {
  const rateLimiter = getPluginRateLimiter()
  return {
    query: <T>(sql: string, params?: unknown[]) => {
      rateLimiter.check(pluginId, "db:query")
      const payload = { sql, params: params?.map(encodeDatabaseValue) }
      return invokeDatabaseQuery<T>(pluginId, "db:query", payload)
    },

    execute: (sql: string, params?: unknown[]) => {
      rateLimiter.check(pluginId, "db:execute")
      const payload = { sql, params: params?.map(encodeDatabaseValue) }
      return invokePluginApi<DatabaseResult>(pluginId, "db:execute", payload)
    },

    transaction: async <T>(fn: (tx: DatabaseTransaction) => Promise<T>): Promise<T> => {
      rateLimiter.check(pluginId, "db:execute")
      const txId = `${pluginId}:${nanoid()}`
      await invokePluginApi<void>(pluginId, "db:beginTransaction", { txId })

      try {
        const tx: DatabaseTransaction = {
          query: <R>(sql: string, params?: unknown[]) => {
            rateLimiter.check(pluginId, "db:query")
            const payload = { txId, sql, params: params?.map(encodeDatabaseValue) }
            return invokeDatabaseQuery<R>(pluginId, "db:txQuery", payload)
          },
          execute: (sql: string, params?: unknown[]) => {
            rateLimiter.check(pluginId, "db:execute")
            const payload = { txId, sql, params: params?.map(encodeDatabaseValue) }
            return invokePluginApi<DatabaseResult>(pluginId, "db:txExecute", payload)
          },
        }

        const result = await fn(tx)
        // Ending a transaction is never rate limited: a commit refused here
        // would throw away statements that were already counted.
        await invokePluginApi<void>(pluginId, "db:commit", { txId })
        return result
      } catch (error) {
        try {
          await invokePluginApi<void>(pluginId, "db:rollback", { txId })
        } catch (rollbackError) {
          recordSilentFailure(
            pluginId,
            {
              site: "db.rollback",
              message: `Failed to rollback database transaction ${txId}`,
              expected: false,
            },
            rollbackError
          )
        }
        throw error
      }
    },

    createTable: (name: string, schema: TableSchema) => {
      rateLimiter.check(pluginId, "db:execute")
      return invokePluginApi<void>(pluginId, "db:createTable", {
        name,
        schema: encodeTableSchema(schema),
      })
    },

    dropTable: (name: string) => {
      rateLimiter.check(pluginId, "db:execute")
      return invokePluginApi<void>(pluginId, "db:dropTable", { name })
    },

    tableExists: (name: string) => {
      rateLimiter.check(pluginId, "db:query")
      return invokePluginApi<boolean>(pluginId, "db:tableExists", { name })
    },
  }
}

// =============================================================================
// Shortcuts API
// =============================================================================

function createShortcutsAPI(pluginId: string): PluginShortcutsAPI {
  const registeredShortcuts = new Set<string>()

  const api: PluginShortcutsAPI = {
    register: (shortcut: string, callback: () => void, options?: ShortcutOptions) => {
      markPluginSynchronousCallback(callback, undefined)
      registeredShortcuts.add(shortcut)

      // Route onto the live shortcut rail (Rust ShortcutRegistry on
      // desktop, the shared keydown fallback in the browser) via the
      // plugin shortcut bridge. The bind is async (conflict check + IPC);
      // the sync disposer contract is kept with a deferred handle.
      let dispose: (() => void) | null = null
      let disposed = false
      import("@/lib/plugin/shortcuts/plugin-shortcut-bridge")
        .then(({ bindPluginShortcut }) =>
          bindPluginShortcut({ pluginId, chord: shortcut, run: callback, options })
        )
        .then((d) => {
          if (disposed) d()
          else dispose = d
        })
        .catch((error) =>
          recordSilentFailure(
            pluginId,
            {
              site: "shortcut.register",
              message: `Failed to register shortcut: ${shortcut}`,
              expected: false,
            },
            error
          )
        )

      return () => {
        disposed = true
        registeredShortcuts.delete(shortcut)
        dispose?.()
        dispose = null
      }
    },

    registerMany: (shortcuts: ShortcutRegistration[]) => {
      const unsubscribes = shortcuts.map(({ shortcut, callback, options }) =>
        api.register(shortcut, callback, options)
      )

      return () => unsubscribes.forEach((unsub) => unsub())
    },

    isAvailable: (shortcut: string) =>
      !registeredShortcuts.has(shortcut) && isPluginShortcutAvailable(shortcut),
    getRegistered: () => Array.from(registeredShortcuts),
  }

  return api
}

// =============================================================================
// Context Menu API
// =============================================================================

function createContextMenuAPI(pluginId: string): PluginContextMenuAPI {
  const api: PluginContextMenuAPI = {
    register: (item: ContextMenuItem) => {
      const id = `${pluginId}:${item.id}`
      markPluginSynchronousCallback(item.onClick, undefined)
      if (typeof item.disabled === "function") markPluginSynchronousCallback(item.disabled, true)

      // Renderer registry — the consumer half. UI surfaces (chat message
      // menu, workflow canvas menu, …) read items per zone via
      // `usePluginContextMenuItems` and dispatch the CustomEvent below.
      let unregisterRenderer: (() => void) | null = null
      const entry: PluginContextMenuEntry = { id, pluginId, item: { ...item, id } }
      let registered = (): PluginContextMenuEntry | undefined => entry
      let disposed = false
      import("@/lib/plugin/context-menu/registry")
        .then(({ registerContextMenuItem, getContextMenuItem }) => {
          if (disposed) return
          unregisterRenderer = registerContextMenuItem(entry)
          registered = () => getContextMenuItem(id)
        })
        .catch((error) =>
          recordSilentFailure(
            pluginId,
            {
              site: "contextMenu.register",
              message: `Failed to register context menu in renderer registry: ${item.id}`,
              expected: false,
            },
            error
          )
        )

      // Rust mirror — persistence of the registration intent (desktop only).
      if (isTauri()) {
        invoke("plugin_context_menu_register", {
          pluginId,
          item: entry.item,
        }).catch((error) =>
          recordSilentFailure(
            pluginId,
            {
              site: "contextMenu.register",
              message: `Failed to register context menu: ${item.id}`,
              expected: false,
            },
            error
          )
        )
      }

      // The event names the id, and an id that is registered again has a
      // listener per registration. Only the one the menu shows answers.
      const handler = ((e: CustomEvent<ContextMenuClickContext>) => {
        if (registered() === entry) item.onClick(e.detail)
      }) as EventListener

      window.addEventListener(`plugin-context-menu:${id}`, handler)

      return () => {
        if (disposed) return
        disposed = true
        window.removeEventListener(`plugin-context-menu:${id}`, handler)
        unregisterRenderer?.()
        unregisterRenderer = null
        if (isTauri() && (registered() ?? entry) === entry) {
          invoke("plugin_context_menu_unregister", { pluginId, itemId: id }).catch((error) =>
            recordSilentFailure(
              pluginId,
              {
                site: "contextMenu.unregister",
                message: `Failed to unregister context menu: ${item.id}`,
                expected: false,
              },
              error
            )
          )
        }
      }
    },

    registerMany: (items: ContextMenuItem[]) => {
      const unsubscribes = items.map((item) => api.register(item))

      return () => unsubscribes.forEach((unsub) => unsub())
    },
  }

  return api
}

// =============================================================================
// Window API
// =============================================================================

function createWindowAPI(pluginId: string, manager?: PluginManager): PluginWindowAPI {
  const windows = new Map<string, PluginWindow>()
  const activeCloseListeners = new Set<() => void>()
  let cleanupTracked = false

  const cleanupAllWindows = () => {
    cleanupTracked = false
    for (const unsub of activeCloseListeners) {
      try {
        unsub()
      } catch {
        // Ignore teardown listener errors.
      }
    }
    activeCloseListeners.clear()
    for (const [windowId] of windows) {
      invokePluginApi<void>(pluginId, "window:close", { windowId }).catch(() => {})
    }
    windows.clear()
  }

  const ensureCleanupTracked = () => {
    if (cleanupTracked) return
    cleanupTracked = true
    manager?.getPluginDisposableScope?.(pluginId).track(cleanupAllWindows, "ctx.window.cleanup")
  }

  const forbidMainMutation = (id: string, op: string) => {
    if (id === "main") {
      throw new Error(`Plugin "${pluginId}" cannot invoke window.${op}() on the host main window`)
    }
  }

  const createPluginWindow = (id: string, title: string): PluginWindow => ({
    id,
    title,
    setTitle: (newTitle: string) => {
      forbidMainMutation(id, "setTitle")
      invokePluginApi<void>(pluginId, "window:setTitle", { windowId: id, title: newTitle }).catch(
        (error) =>
          recordSilentFailure(
            pluginId,
            {
              site: "window.setTitle",
              message: `Failed to set window title (windowId=${id})`,
              expected: false,
            },
            error
          )
      )
    },
    close: async () => {
      forbidMainMutation(id, "close")
      try {
        await invokePluginApi<void>(pluginId, "window:close", { windowId: id })
      } finally {
        windows.delete(id)
      }
    },
    minimize: () => invokePluginApi<void>(pluginId, "window:minimize", { windowId: id }),
    maximize: () => invokePluginApi<void>(pluginId, "window:maximize", { windowId: id }),
    unmaximize: () => invokePluginApi<void>(pluginId, "window:unmaximize", { windowId: id }),
    isMaximized: () => invokePluginApi<boolean>(pluginId, "window:isMaximized", { windowId: id }),
    setSize: (width: number, height: number) =>
      invokePluginApi<void>(pluginId, "window:setSize", { windowId: id, width, height }),
    getSize: () =>
      invokePluginApi<{ width: number; height: number }>(pluginId, "window:getSize", {
        windowId: id,
      }),
    setPosition: (x: number, y: number) =>
      invokePluginApi<void>(pluginId, "window:setPosition", { windowId: id, x, y }),
    getPosition: () =>
      invokePluginApi<{ x: number; y: number }>(pluginId, "window:getPosition", { windowId: id }),
    center: () => invokePluginApi<void>(pluginId, "window:center", { windowId: id }),
    setAlwaysOnTop: (flag: boolean) =>
      invokePluginApi<void>(pluginId, "window:setAlwaysOnTop", { windowId: id, flag }),
    show: () => invokePluginApi<void>(pluginId, "window:show", { windowId: id }),
    hide: () => {
      forbidMainMutation(id, "hide")
      return invokePluginApi<void>(pluginId, "window:hide", { windowId: id })
    },
    onClose: (callback: () => void) => {
      let fired = false
      const unsub = subscribeTauriOrDomEvent(`plugin-window-close:${id}`, () => {
        if (fired) return
        fired = true
        windows.delete(id)
        callback()
      })
      const dispose = () => {
        activeCloseListeners.delete(dispose)
        unsub()
      }
      ensureCleanupTracked()
      activeCloseListeners.add(dispose)
      return dispose
    },
  })

  return {
    create: async (options: WindowOptions): Promise<PluginWindow> => {
      const windowId = await invokePluginApi<string>(pluginId, "window:create", { options })
      const win = createPluginWindow(windowId, options.title)
      ensureCleanupTracked()
      windows.set(windowId, win)
      if (isTauri()) {
        const unsub = subscribeTauriOrDomEvent(
          `plugin-window-close:${windowId}`,
          () => {
            windows.delete(windowId)
            stop()
          },
          { dom: false }
        )
        const stop = () => {
          activeCloseListeners.delete(stop)
          unsub()
        }
        activeCloseListeners.add(stop)
      }
      return win
    },

    getMain: () => createPluginWindow("main", "Cognia"),
    getAll: () => Array.from(windows.values()),
    focus: (windowId: string) => {
      invokePluginApi<void>(pluginId, "window:focus", { windowId }).catch((error) =>
        recordSilentFailure(
          pluginId,
          {
            site: "window.focus",
            message: `Failed to focus window (windowId=${windowId})`,
            expected: false,
          },
          error
        )
      )
    },
  }
}

// =============================================================================
// Scheduler API
// =============================================================================
//
// `ctx.scheduler` owns the tasks a plugin creates for ITSELF: ordinary
// `type: "plugin"` scheduler rows (ADR-0079) whose payload names a handler the
// plugin registers with `registerHandler`. Every task-scoped method goes
// through `loadOwnedTask`, so a plugin can neither read nor touch the user's
// schedule or another plugin's tasks from here (`ctx.userScheduler` is the
// policy-gated surface for the user's schedule).
//
// It talks to the LOCAL scheduler engine and the local scheduler database on
// purpose, never to a paired host's: the handlers that run these tasks are
// functions registered in this process, and a remote host has nothing to call.

import type {
  PluginSchedulerAPI,
  PluginTaskHandler,
  CreatePluginTaskInput,
  UpdatePluginTaskInput,
  PluginTaskFilter,
  PluginScheduledTask,
  PluginTaskExecution,
  PluginTaskExecutionEvent,
  PluginTaskExecutionOptions,
  PluginTaskExecutionPhase,
  PluginTaskExecutionStatus,
  PluginTaskResult,
  PluginTaskRetryConfig,
  PluginTaskStatus,
  PluginTaskTrigger,
} from "@cognia/plugin-contract/types/plugin/plugin-scheduler"
import {
  PLUGIN_TASK_HANDLER_LOG_KIND,
  PLUGIN_TASK_METRICS_LOG_KIND,
} from "@cognia/plugin-contract/types/plugin/plugin-scheduler"
import {
  registerPluginTaskHandler,
  getPluginTaskHandler,
} from "../scheduler/scheduler-plugin-executor"
import { schedulerDb } from "@/lib/scheduler/scheduler-db"
import { withLocalScheduler } from "@/lib/scheduler/local-scheduler"
import { requestRunReceipt } from "@/lib/scheduler/run-snapshot"
import {
  taskActionTarget,
  taskOccurrenceTarget,
  sameTaskDefinition,
} from "@/lib/scheduler/task-revision"
import { createTrackedPluginTask } from "../bridge/scheduled-task-bridge"
import {
  TASK_EVENT_OUTCOMES,
  type ScheduledTask,
  type TaskExecution,
  type TaskExecutionConfig,
  type TaskOverlapPolicy,
  type TaskTrigger,
  type UpdateScheduledTaskInput,
} from "@/types/scheduler"

/** The payload every plugin task row carries (`lib/scheduler/executors/plugin-executor.ts`). */
interface PluginTaskRowPayload {
  pluginId?: unknown
  handler?: unknown
  args?: unknown
  metadata?: unknown
  /** `IntervalTrigger.startImmediately`, kept so it reads back as it was set. */
  startImmediately?: unknown
}

const OVERLAP_POLICIES: ReadonlySet<string> = new Set<TaskOverlapPolicy>([
  "allow",
  "skip",
  "queue-one",
  "queue-all",
  "cancel-previous",
])

/** Upper bound on `previewTrigger`'s `count`, matching the panel's per-task cap. */
const MAX_TRIGGER_PREVIEW = 100

/** Most recent runs `getStatistics` averages durations over. */
const STATISTICS_DURATION_WINDOW = 100

/** Recent rows read when looking for a task's last settled result. */
const LAST_RESULT_LOOKBACK = 20

/**
 * Whether `task` is one of `pluginId`'s own plugin tasks.
 *
 * Three facts, all required: the row is a `plugin` task (a chat task whose
 * payload happened to carry a `pluginId` key is not one), the payload names
 * this plugin (that is what the executor dispatches on), and, when the row
 * records a creator plugin, it is this one. The creator is only checked when
 * present: rows the manifest bridge wrote before it attributed them carry the
 * scheduler's default `{ kind: "user" }`, and refusing those would orphan
 * every existing manifest task.
 */
function isPluginTaskOwnedBy(task: ScheduledTask, pluginId: string): boolean {
  if (task.type !== "plugin") return false
  const payload = task.payload as PluginTaskRowPayload | undefined
  if (payload?.pluginId !== pluginId) return false
  const creatorPluginId = task.createdBy?.pluginId
  return creatorPluginId === undefined || creatorPluginId === pluginId
}

function schedulerInputError(message: string): Error {
  return new Error(`ctx.scheduler: ${message}`)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw schedulerInputError(`${field} must be a non-empty string`)
  }
  return value
}

function requireNumber(
  value: unknown,
  field: string,
  rule: { min: number; integer?: boolean; exclusiveMin?: boolean }
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw schedulerInputError(`${field} must be a finite number`)
  }
  if (rule.integer && !Number.isInteger(value)) {
    throw schedulerInputError(`${field} must be an integer`)
  }
  if (rule.exclusiveMin ? value <= rule.min : value < rule.min) {
    throw schedulerInputError(
      `${field} must be ${rule.exclusiveMin ? "greater than" : "at least"} ${rule.min}`
    )
  }
  return value
}

function requireDate(value: unknown, field: string): Date {
  const date =
    value instanceof Date ? value : typeof value === "string" ? new Date(value) : undefined
  if (!date || Number.isNaN(date.getTime())) {
    throw schedulerInputError(`${field} must be a Date or an ISO date string`)
  }
  return date
}

/**
 * Project a plugin trigger into the scheduler's vocabulary, rejecting a
 * malformed one.
 *
 * This used to copy whatever fields were present into a trigger object and
 * let the scheduler cope, so `{ type: "interval" }` with no `seconds` reached
 * the normalizer as `intervalMs: NaN` and an unknown type became a row the
 * output mapping then reported as a one-hour interval it never was. Every
 * shape is checked here, with an error that names the field. Semantic checks
 * (cron syntax, time zone, a `once` instant in the past) stay with the
 * scheduler's normalizer, which every write path shares.
 */
function mapPluginTaskTrigger(trigger: unknown): TaskTrigger {
  if (!isPlainRecord(trigger) || typeof trigger.type !== "string") {
    throw schedulerInputError(
      "trigger must be an object whose type is cron, interval, once or event"
    )
  }
  switch (trigger.type) {
    case "cron": {
      const expression = requireNonEmptyString(trigger.expression, "trigger.expression").trim()
      if (trigger.timezone !== undefined && typeof trigger.timezone !== "string") {
        throw schedulerInputError("trigger.timezone must be an IANA time zone name")
      }
      return {
        type: "cron",
        cronExpression: expression,
        ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
      }
    }
    case "interval": {
      const seconds = requireNumber(trigger.seconds, "trigger.seconds", {
        min: 0,
        exclusiveMin: true,
      })
      const intervalMs = Math.round(seconds * 1000)
      // Enforce a 5-second floor so plugins cannot spin the host scheduler at
      // sub-second frequencies.
      if (intervalMs < 5_000) {
        throw schedulerInputError("trigger.seconds must be at least 5")
      }
      if (trigger.startImmediately !== undefined && typeof trigger.startImmediately !== "boolean") {
        throw schedulerInputError("trigger.startImmediately must be a boolean")
      }
      return { type: "interval", intervalMs }
    }
    case "once":
      return { type: "once", runAt: requireDate(trigger.runAt, "trigger.runAt") }
    case "event": {
      const eventType = requireNonEmptyString(trigger.eventType, "trigger.eventType").trim()
      if (trigger.eventSource !== undefined && typeof trigger.eventSource !== "string") {
        throw schedulerInputError("trigger.eventSource must be a string")
      }
      const { outcomes } = trigger
      if (
        outcomes !== undefined &&
        (!Array.isArray(outcomes) ||
          outcomes.length === 0 ||
          outcomes.some((outcome) => !TASK_EVENT_OUTCOMES.includes(outcome)))
      ) {
        throw schedulerInputError(
          `trigger.outcomes must list one or more of ${TASK_EVENT_OUTCOMES.join(", ")}`
        )
      }
      return {
        type: "event",
        eventType,
        ...(trigger.eventSource ? { eventSource: trigger.eventSource } : {}),
        ...(outcomes ? { outcomes: [...outcomes] } : {}),
      }
    }
    default:
      throw schedulerInputError(
        `unknown trigger type "${trigger.type}"; expected cron, interval, once or event`
      )
  }
}

function startsImmediately(trigger: PluginTaskTrigger | undefined): boolean {
  return trigger?.type === "interval" && trigger.startImmediately === true
}

/**
 * The scheduler-config half of a create or update, in the scheduler's units.
 * Only the fields the input sets: an update must not reset what it omits.
 */
function mapExecutionConfig(
  input: PluginTaskExecutionOptions & { retry?: PluginTaskRetryConfig; timeout?: number }
): Partial<TaskExecutionConfig> {
  const config: Partial<TaskExecutionConfig> = {}
  if (input.timeout !== undefined) {
    config.timeout = requireNumber(input.timeout, "timeout", { min: 0, exclusiveMin: true }) * 1000
  }
  let fixedDelay = false
  if (input.retry !== undefined) {
    if (!isPlainRecord(input.retry)) throw schedulerInputError("retry must be an object")
    const retry = input.retry as unknown as Record<string, unknown>
    config.maxRetries = requireNumber(retry.maxAttempts, "retry.maxAttempts", {
      min: 0,
      integer: true,
    })
    config.retryDelay = requireNumber(retry.delaySeconds, "retry.delaySeconds", { min: 0 }) * 1000
    const multiplier = retry.backoffMultiplier
    if (multiplier !== undefined && multiplier !== 1 && multiplier !== 2) {
      throw schedulerInputError(
        "retry.backoffMultiplier must be 2 (exponential, the default) or 1 (a fixed delay); the scheduler has no other retry curve"
      )
    }
    if (multiplier === 1) {
      // `delay = min(base * 2^n + jitter, cap)`: with the cap at the base delay
      // every retry waits exactly `delaySeconds`, which is what a multiplier of
      // 1 means.
      fixedDelay = true
      config.maxRetryDelay = config.retryDelay
    }
  }
  if (input.maxRetryDelaySeconds !== undefined) {
    if (fixedDelay) {
      throw schedulerInputError(
        "maxRetryDelaySeconds cannot be combined with retry.backoffMultiplier 1, which fixes every delay at retry.delaySeconds"
      )
    }
    config.maxRetryDelay =
      requireNumber(input.maxRetryDelaySeconds, "maxRetryDelaySeconds", {
        min: 0,
        exclusiveMin: true,
      }) * 1000
  }
  if (input.overlapPolicy !== undefined) {
    if (typeof input.overlapPolicy !== "string" || !OVERLAP_POLICIES.has(input.overlapPolicy)) {
      throw schedulerInputError(
        "overlapPolicy must be one of allow, skip, queue-one, queue-all, cancel-previous"
      )
    }
    config.overlapPolicy = input.overlapPolicy
  }
  if (input.maxQueueSize !== undefined) {
    config.maxQueueSize = requireNumber(input.maxQueueSize, "maxQueueSize", {
      min: 1,
      integer: true,
    })
  }
  if (input.maxRuns !== undefined) {
    config.maxRuns = requireNumber(input.maxRuns, "maxRuns", { min: 1, integer: true })
  }
  if (input.pauseAfterConsecutiveFailures !== undefined) {
    config.pauseAfterConsecutiveFailures = requireNumber(
      input.pauseAfterConsecutiveFailures,
      "pauseAfterConsecutiveFailures",
      { min: 1, integer: true }
    )
  }
  if (input.catchupWindowSeconds !== undefined) {
    config.catchupWindowMs =
      requireNumber(input.catchupWindowSeconds, "catchupWindowSeconds", { min: 0 }) * 1000
  }
  if (input.runMissedOnStartup !== undefined) {
    if (typeof input.runMissedOnStartup !== "boolean") {
      throw schedulerInputError("runMissedOnStartup must be a boolean")
    }
    config.runMissedOnStartup = input.runMissedOnStartup
  }
  if (input.maxMissedRuns !== undefined) {
    config.maxMissedRuns = requireNumber(input.maxMissedRuns, "maxMissedRuns", {
      min: 0,
      integer: true,
    })
  }
  return config
}

/**
 * `jitterSeconds` as the trigger's `jitterMs`. The scheduler only jitters
 * cron and interval fires (an event has no armed instant, and a `once` slot is
 * a promise to the minute), so asking for it on any other trigger is refused
 * rather than stored and ignored.
 */
function mapJitterMs(jitterSeconds: unknown, triggerType: TaskTrigger["type"]): number {
  const seconds = requireNumber(jitterSeconds, "jitterSeconds", { min: 0 })
  if (seconds > 0 && triggerType !== "cron" && triggerType !== "interval") {
    throw schedulerInputError(`jitterSeconds only applies to cron and interval triggers`)
  }
  return Math.round(seconds * 1000)
}

/**
 * A stored trigger, as the plugin wrote it.
 *
 * The scheduler's normalizer guarantees each type's field on every write path,
 * so a row missing one is corrupt. It is reported with the empty value it
 * actually holds: this used to fall back to "every hour", a schedule the task
 * never had and the scheduler never ran.
 */
function mapStoredTrigger(task: ScheduledTask): PluginTaskTrigger {
  const trigger = task.trigger
  const payload = task.payload as PluginTaskRowPayload | undefined
  switch (trigger.type) {
    case "cron":
      return {
        type: "cron",
        expression: trigger.cronExpression ?? "",
        ...(trigger.timezone ? { timezone: trigger.timezone } : {}),
      }
    case "interval":
      return {
        type: "interval",
        seconds: (trigger.intervalMs ?? 0) / 1000,
        ...(payload?.startImmediately === true ? { startImmediately: true } : {}),
      }
    case "once":
      return { type: "once", runAt: trigger.runAt ?? "" }
    case "event":
      return {
        type: "event",
        eventType: trigger.eventType ?? "",
        ...(trigger.eventSource ? { eventSource: trigger.eventSource } : {}),
        ...(trigger.outcomes ? { outcomes: trigger.outcomes } : {}),
      }
    default:
      throw new Error(
        `Scheduled task ${task.id} has an unknown trigger type "${String((trigger as TaskTrigger).type)}"`
      )
  }
}

/** Whether the task's last terminal run failed and nothing has succeeded since. */
function taskHasErrors(task: ScheduledTask): boolean {
  return (task.consecutiveFailures ?? 0) > 0 || Boolean(task.lastError)
}

/**
 * The plugin-facing status of a row. See `PluginTaskStatus` for the meaning
 * of each member; this is the one place they are decided.
 */
function derivePluginTaskStatus(task: ScheduledTask): PluginTaskStatus {
  switch (task.status) {
    case "paused":
      return "paused"
    case "disabled":
      return "disabled"
    case "expired": {
      const finished =
        task.lastTerminalReason === "max-runs-reached" ||
        (task.trigger.type === "once" && task.runCount > 0)
      return finished ? "completed" : "expired"
    }
    case "active":
    default:
      // `consecutiveFailures` is the scheduler's own "this is failing" signal:
      // only a terminal failure raises it, so a run still being retried is not
      // an error yet. A legacy row without the counter falls back to
      // `lastError`, which the scheduler clears on success.
      return (task.consecutiveFailures ?? (task.lastError ? 1 : 0)) > 0 ? "error" : "active"
  }
}

function mapExecutionStatus(execution: TaskExecution): PluginTaskExecutionStatus {
  if (execution.status === "failed" && execution.terminalReason === "execution-timeout") {
    return "timeout"
  }
  return execution.status
}

/** The handler's metrics, read back from the executor's tagged log entry. */
function readExecutionMetrics(execution: TaskExecution): Record<string, unknown> | undefined {
  for (let index = execution.logs.length - 1; index >= 0; index -= 1) {
    const data = execution.logs[index].data
    if (isPlainRecord(data) && data.kind === PLUGIN_TASK_METRICS_LOG_KIND) {
      return isPlainRecord(data.metrics) ? data.metrics : undefined
    }
  }
  return undefined
}

/** The result of a settled run; undefined for one that has not run to an outcome. */
function mapExecutionResult(execution: TaskExecution): PluginTaskResult | undefined {
  if (
    execution.status !== "completed" &&
    execution.status !== "failed" &&
    execution.status !== "cancelled"
  ) {
    return undefined
  }
  const metrics = readExecutionMetrics(execution)
  const hasMetrics = metrics !== undefined || execution.duration !== undefined
  return {
    success: execution.status === "completed",
    ...(execution.output !== undefined ? { output: execution.output } : {}),
    ...(execution.error !== undefined ? { error: execution.error } : {}),
    ...(hasMetrics
      ? {
          metrics: {
            ...(metrics ?? {}),
            ...(execution.duration !== undefined ? { duration: execution.duration } : {}),
          },
        }
      : {}),
  }
}

function mapToPluginExecution(execution: TaskExecution, pluginId: string): PluginTaskExecution {
  const result = mapExecutionResult(execution)
  return {
    id: execution.id,
    taskId: execution.taskId,
    pluginId,
    status: mapExecutionStatus(execution),
    // The slot the run was due at. A run that was not slot-bound (run-now, an
    // event, a retry) has no slot, and its start is the honest answer.
    scheduledAt: execution.scheduledFor ?? execution.startedAt,
    ...(execution.triggerSource ? { triggerSource: execution.triggerSource } : {}),
    ...(execution.terminalReason ? { terminalReason: execution.terminalReason } : {}),
    startedAt: execution.startedAt,
    completedAt: execution.completedAt,
    duration: execution.duration,
    ...(result ? { result } : {}),
    attemptNumber: execution.retryAttempt + 1,
    error: execution.error ? { message: execution.error } : undefined,
    logs: execution.logs.map((entry) => {
      // A handler's own line carries its `data` inside the executor's tag,
      // and is handed back as the handler wrote it.
      const raw = entry.data
      const data =
        isPlainRecord(raw) && raw.kind === PLUGIN_TASK_HANDLER_LOG_KIND
          ? isPlainRecord(raw.data)
            ? raw.data
            : undefined
          : isPlainRecord(raw)
            ? raw
            : undefined
      return {
        timestamp: entry.timestamp,
        level: entry.level,
        message: entry.message,
        ...(data ? { data } : {}),
      }
    }),
  }
}

function mapToPluginTask(
  task: ScheduledTask,
  pluginId: string,
  lastResult?: PluginTaskResult
): PluginScheduledTask {
  const payload = task.payload as PluginTaskRowPayload | undefined
  const config = task.config
  const overlapPolicy: PluginTaskExecutionOptions["overlapPolicy"] = config?.overlapPolicy
    ? config.overlapPolicy
    : config?.allowConcurrent === true
      ? "allow"
      : "skip"
  return {
    id: task.id,
    pluginId,
    name: task.name,
    description: task.description,
    trigger: mapStoredTrigger(task),
    handler: typeof payload?.handler === "string" ? payload.handler : "",
    handlerArgs: isPlainRecord(payload?.args) ? payload.args : undefined,
    metadata: isPlainRecord(payload?.metadata) ? payload.metadata : undefined,
    status: derivePluginTaskStatus(task),
    lastRunAt: task.lastRunAt,
    nextRunAt: task.nextRunAt,
    runCount: task.runCount,
    ...(lastResult ? { lastResult } : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    retry: config
      ? {
          maxAttempts: config.maxRetries,
          delaySeconds: config.retryDelay / 1000,
          backoffMultiplier:
            config.maxRetryDelay !== undefined && config.maxRetryDelay === config.retryDelay
              ? 1
              : 2,
        }
      : undefined,
    timeout: config?.timeout ? config.timeout / 1000 : undefined,
    tags: task.tags,
    endAt: task.endAt,
    consecutiveFailures: task.consecutiveFailures ?? 0,
    ...(task.lastError ? { lastError: task.lastError } : {}),
    ...(task.lastTerminalReason ? { lastTerminalReason: task.lastTerminalReason } : {}),
    overlapPolicy,
    ...(config?.maxQueueSize !== undefined ? { maxQueueSize: config.maxQueueSize } : {}),
    ...(config?.maxRuns !== undefined ? { maxRuns: config.maxRuns } : {}),
    ...(config?.pauseAfterConsecutiveFailures !== undefined
      ? { pauseAfterConsecutiveFailures: config.pauseAfterConsecutiveFailures }
      : {}),
    ...(task.trigger.jitterMs !== undefined ? { jitterSeconds: task.trigger.jitterMs / 1000 } : {}),
    ...(config?.catchupWindowMs !== undefined
      ? { catchupWindowSeconds: config.catchupWindowMs / 1000 }
      : {}),
    ...(config?.runMissedOnStartup !== undefined
      ? { runMissedOnStartup: config.runMissedOnStartup }
      : {}),
    ...(config?.maxMissedRuns !== undefined ? { maxMissedRuns: config.maxMissedRuns } : {}),
    ...(config?.maxRetryDelay !== undefined
      ? { maxRetryDelaySeconds: config.maxRetryDelay / 1000 }
      : {}),
  }
}

/** The lifecycle phase an execution event announces, or null for one that is not announced. */
function executionPhase(execution: TaskExecution): PluginTaskExecutionPhase | null {
  switch (execution.status) {
    case "running":
      return "started"
    case "completed":
      return "completed"
    case "failed":
      return "failed"
    case "cancelled":
      return "cancelled"
    case "skipped":
      return "skipped"
    default:
      return null
  }
}

const SCHEDULER_SYNC_METHODS = new Set([
  "registerHandler",
  "unregisterHandler",
  "hasHandler",
  "getHandlers",
  "onExecution",
])

function deniedSchedulerAPI(pluginId: string): PluginSchedulerAPI {
  return new Proxy({} as PluginSchedulerAPI, {
    get: (_target, property) => {
      const error = new Error(
        "Plugin '" +
          pluginId +
          "' must declare the 'scheduler' capability before using ctx.scheduler"
      )
      if (SCHEDULER_SYNC_METHODS.has(String(property))) {
        return () => {
          throw error
        }
      }
      return () => Promise.reject(error)
    },
  })
}

function createSchedulerAPI(
  pluginId: string,
  capabilities: readonly PluginCapability[],
  onCreated: (taskId: string) => void
): PluginSchedulerAPI {
  if (!capabilities.includes("scheduler")) {
    return deniedSchedulerAPI(pluginId)
  }
  // Local handler registry for this plugin
  const handlers = new Map<string, () => void>()

  /** The task, when it exists and is this plugin's own; null otherwise. */
  const loadOwnedTask = async (
    taskId: string,
    home: typeof schedulerDb
  ): Promise<ScheduledTask | null> => {
    if (typeof taskId !== "string" || taskId.length === 0) return null
    const task = await home.getTask(taskId)
    return task && isPluginTaskOwnedBy(task, pluginId) ? task : null
  }

  const readHistory = async <T>(
    read: (home: typeof schedulerDb) => Promise<T>,
    home = schedulerDb.pinned()
  ): Promise<T> => {
    const result = await home.readTaskHistory(() => read(home))
    if (!home.isActive()) throw new Error("The scheduler account changed")
    return result
  }

  const controlTask = async (
    taskId: string,
    operation: "deleteTask" | "pauseTask" | "resumeTask"
  ): Promise<boolean> => {
    const home = schedulerDb.pinned()
    const task = await loadOwnedTask(taskId, home)
    if (!task) return false
    return withLocalScheduler(
      (scheduler) => scheduler[operation](taskId, taskActionTarget(task)),
      home
    )
  }

  /** The most recent settled run's result, for `lastResult`. */
  const loadLastResult = async (
    task: ScheduledTask,
    home: typeof schedulerDb
  ): Promise<PluginTaskResult | undefined> => {
    if (!task.lastRunAt) return undefined
    const recent = await home.getTaskExecutions(task.id, LAST_RESULT_LOOKBACK)
    for (const execution of recent) {
      const result = mapExecutionResult(execution)
      if (result) return result
    }
    return undefined
  }

  const describeTask = async (
    task: ScheduledTask,
    home: typeof schedulerDb
  ): Promise<PluginScheduledTask> =>
    mapToPluginTask(task, pluginId, await loadLastResult(task, home))

  return {
    // Task Management
    createTask: async (input: CreatePluginTaskInput): Promise<PluginScheduledTask> => {
      if (!isPlainRecord(input as unknown))
        throw schedulerInputError("createTask needs an input object")
      const name = requireNonEmptyString(input.name, "name")
      const handler = requireNonEmptyString(input.handler, "handler")
      if (input.handlerArgs !== undefined && !isPlainRecord(input.handlerArgs)) {
        throw schedulerInputError("handlerArgs must be an object")
      }
      if (input.metadata !== undefined && !isPlainRecord(input.metadata)) {
        throw schedulerInputError("metadata must be an object")
      }
      const trigger = mapPluginTaskTrigger(input.trigger)
      if (input.jitterSeconds !== undefined) {
        trigger.jitterMs = mapJitterMs(input.jitterSeconds, trigger.type)
      }
      const config = mapExecutionConfig(input)
      const endAt = input.endAt !== undefined ? requireDate(input.endAt, "endAt") : undefined

      // The same gate every non-user write passes. For a plugin source it
      // applies the host check and the per-source quota, and it refuses when
      // the user put `plugin` on the confirmation list, because this API has
      // no way to ask them.
      const home = schedulerDb.pinned()
      const { assertTaskWriteAllowed } = await import("@/lib/scheduler/write-authority")
      await assertTaskWriteAllowed({ taskType: "plugin", source: "plugin", pluginId })

      return withLocalScheduler(async (scheduler) => {
        const task = await createTrackedPluginTask(
          scheduler,
          {
            name,
            description: input.description,
            type: "plugin",
            status: input.enabled === false ? "paused" : "active",
            trigger,
            payload: {
              pluginId,
              handler,
              args: input.handlerArgs ?? {},
              ...(input.metadata ? { metadata: input.metadata } : {}),
              ...(startsImmediately(input.trigger) ? { startImmediately: true } : {}),
            },
            config: {
              timeout: 300_000,
              maxRetries: 0,
              retryDelay: 60_000,
              runMissedOnStartup: false,
              maxMissedRuns: 0,
              allowConcurrent: false,
              ...config,
            },
            notification: {
              onStart: false,
              onComplete: false,
              onError: true,
              onProgress: false,
              channels: ["toast"],
            },
            // Recorded so the per-source quota counts this row and the ownership
            // check can read the owner off it, not only off the payload.
            createdBy: { kind: "plugin", pluginId },
            tags: input.tags,
            ...(endAt ? { endAt } : {}),
          },
          (id) => {
            if (home.isActive()) onCreated(id)
          },
          { quota: "plugin" }
        )
        return mapToPluginTask(task, pluginId)
      }, home)
    },

    updateTask: async (
      taskId: string,
      input: UpdatePluginTaskInput
    ): Promise<PluginScheduledTask | null> => {
      const home = schedulerDb.pinned()
      const existingTask = await loadOwnedTask(taskId, home)
      if (!existingTask) return null
      if (!isPlainRecord(input as unknown))
        throw schedulerInputError("updateTask needs an input object")

      const update: UpdateScheduledTaskInput = {}
      if (input.name !== undefined) update.name = requireNonEmptyString(input.name, "name")
      if (input.description !== undefined) update.description = input.description

      let trigger: Partial<TaskTrigger> | undefined
      if (input.trigger !== undefined) trigger = mapPluginTaskTrigger(input.trigger)
      if (input.jitterSeconds !== undefined) {
        const triggerType = trigger?.type ?? existingTask.trigger.type
        trigger = { ...(trigger ?? {}), jitterMs: mapJitterMs(input.jitterSeconds, triggerType) }
      }
      if (trigger) update.trigger = trigger

      if (input.handler !== undefined) requireNonEmptyString(input.handler, "handler")
      if (input.handlerArgs !== undefined && !isPlainRecord(input.handlerArgs)) {
        throw schedulerInputError("handlerArgs must be an object")
      }
      if (input.metadata !== undefined && !isPlainRecord(input.metadata)) {
        throw schedulerInputError("metadata must be an object")
      }
      if (
        input.handler !== undefined ||
        input.handlerArgs !== undefined ||
        input.metadata !== undefined ||
        input.trigger !== undefined
      ) {
        update.payload = {
          ...(existingTask.payload as Record<string, unknown>),
          ...(input.handler !== undefined && { handler: input.handler }),
          ...(input.handlerArgs !== undefined && { args: input.handlerArgs }),
          ...(input.metadata !== undefined && { metadata: input.metadata }),
          // A replaced trigger replaces the flag too. It fires nothing here:
          // `startImmediately` is a creation-time instruction (see the type).
          ...(input.trigger !== undefined && {
            startImmediately: startsImmediately(input.trigger),
          }),
        }
      }

      const config = mapExecutionConfig(input)
      if (Object.keys(config).length > 0) update.config = config
      if (input.tags !== undefined) update.tags = input.tags
      if (input.endAt !== undefined) {
        update.endAt = input.endAt === null ? null : requireDate(input.endAt, "endAt")
      }

      const updatedTask = await withLocalScheduler(
        (scheduler) =>
          scheduler.updateTask(taskId, update, {
            ...taskActionTarget(existingTask),
            source: "plugin",
          }),
        home
      )
      if (!updatedTask) return null
      return readHistory(async (db) => {
        const current = await loadOwnedTask(taskId, db)
        return current && sameTaskDefinition(current, updatedTask)
          ? describeTask(current, db)
          : null
      }, home)
    },

    deleteTask: (taskId) => controlTask(taskId, "deleteTask"),

    getTask: (taskId) =>
      readHistory(async (home) => {
        const task = await loadOwnedTask(taskId, home)
        return task ? describeTask(task, home) : null
      }),

    listTasks: (filter?: PluginTaskFilter) =>
      readHistory(async (home) => {
        const statuses = filter?.status
          ? new Set(Array.isArray(filter.status) ? filter.status : [filter.status])
          : undefined
        const offset =
          filter?.offset !== undefined
            ? requireNumber(filter.offset, "filter.offset", { min: 0, integer: true })
            : 0
        const limit =
          filter?.limit !== undefined
            ? requireNumber(filter.limit, "filter.limit", { min: 0, integer: true })
            : undefined

        // No status pre-filter at the database: the plugin statuses are DERIVED
        // (`error`, `completed` and `expired` are not stored values), so the
        // filter runs on the mapped status below. Filtering the stored column
        // instead is how a request for `error` tasks used to return every task.
        const rows = await home.getFilteredTasks({
          types: ["plugin"],
          tags: filter?.tags,
          search: filter?.name,
        })

        const matching = rows.filter((task) => {
          if (!isPluginTaskOwnedBy(task, pluginId)) return false
          if (statuses && !statuses.has(derivePluginTaskStatus(task))) return false
          if (
            filter?.handler !== undefined &&
            (task.payload as PluginTaskRowPayload | undefined)?.handler !== filter.handler
          ) {
            return false
          }
          if (filter?.hasErrors !== undefined && taskHasErrors(task) !== filter.hasErrors) {
            return false
          }
          return true
        })

        const page = matching.slice(offset, limit !== undefined ? offset + limit : undefined)
        return Promise.all(page.map((task) => describeTask(task, home)))
      }),

    // Task Control
    pauseTask: (taskId) => controlTask(taskId, "pauseTask"),

    resumeTask: (taskId) => controlTask(taskId, "resumeTask"),

    runTaskNow: async (taskId: string, args?: Record<string, unknown>): Promise<string> => {
      const home = schedulerDb.pinned()
      const task = await loadOwnedTask(taskId, home)
      if (!task) throw new Error(`Task not found: ${taskId}`)
      if (args !== undefined && !isPlainRecord(args)) {
        throw schedulerInputError("runTaskNow args must be an object")
      }

      // This used to write a `pending` row of its own, fire the engine
      // separately, and return the hand-made row's id: an id no run ever
      // updated, for a run that had ignored `args`. The engine now makes the
      // only row, and the id returned is that row's.
      const existingArgs = isPlainRecord((task.payload as PluginTaskRowPayload)?.args)
        ? ((task.payload as PluginTaskRowPayload).args as Record<string, unknown>)
        : {}
      const execution = await withLocalScheduler(
        (scheduler) =>
          requestRunReceipt(
            (onAccepted) =>
              scheduler.runTaskNow(taskId, {
                ...taskOccurrenceTarget(task),
                triggerSource: "run-now",
                ...(args ? { payload: { args: { ...existingArgs, ...args } } } : {}),
                onAccepted,
              }),
            (error) =>
              recordSilentFailure(
                pluginId,
                {
                  site: "scheduler.runTaskNow",
                  message: `Run of task ${taskId} failed after it started`,
                  expected: false,
                },
                error
              )
          ),
        home
      )
      if (!execution) {
        throw new Error(`Task ${taskId} could not be started: the scheduler no longer has it`)
      }
      return execution.id
    },

    cancelExecution: async (executionId: string): Promise<boolean> => {
      if (typeof executionId !== "string" || executionId.length === 0) return false
      const home = schedulerDb.pinned()
      return withLocalScheduler(async (scheduler) => {
        const target = await home.readTaskHistory(async () => {
          const execution = await home.getExecution(executionId, { includePendingStarts: true })
          if (execution && execution.status !== "running" && execution.status !== "pending") {
            return null
          }
          const start = execution ?? scheduler.getQueuedStartTarget(executionId)
          return start && (await loadOwnedTask(start.taskId, home)) ? start : null
        })
        if (!target || !home.isActive()) return false
        const { taskId } = target
        const runRevision = target.runRevision ?? null
        const outcome = await scheduler.cancelExecution(executionId, taskId, runRevision)
        if (outcome.cancelled || outcome.reason === "requested") return true
        if (outcome.reason !== "not-owned-here") return false

        const { cancelPluginTaskExecution } =
          await import("@/lib/scheduler/executors/plugin-executor")
        return (
          home.isActive() &&
          cancelPluginTaskExecution(executionId, { taskId, pluginId, runRevision })
        )
      }, home)
    },

    emitEvent: async (eventType: string, payload?: Record<string, unknown>): Promise<number> => {
      const type = requireNonEmptyString(eventType, "eventType").trim()
      if (payload !== undefined && !isPlainRecord(payload)) {
        throw schedulerInputError("emitEvent payload must be an object")
      }
      return withLocalScheduler((scheduler) =>
        scheduler.fireEventTasks(type, `plugin:${pluginId}`, payload, {
          filter: (task) => isPluginTaskOwnedBy(task, pluginId),
        })
      )
    },

    // Execution History
    getExecutions: (taskId, limit = 50) =>
      readHistory(async (home) => {
        if (!(await loadOwnedTask(taskId, home))) return []
        const pageSize = requireNumber(limit, "limit", { min: 1, integer: true })
        const executions = await home.getTaskExecutions(taskId, pageSize)
        return executions.map((e) => mapToPluginExecution(e, pluginId))
      }),

    getExecution: (executionId) =>
      readHistory(async (home) => {
        if (typeof executionId !== "string" || executionId.length === 0) return null
        const execution = await home.getExecution(executionId)
        if (!execution) return null
        if (!(await loadOwnedTask(execution.taskId, home))) return null
        return mapToPluginExecution(execution, pluginId)
      }),

    getLatestExecution: (taskId) =>
      readHistory(async (home) => {
        if (!(await loadOwnedTask(taskId, home))) return null
        const executions = await home.getTaskExecutions(taskId, 1)
        return executions.length > 0 ? mapToPluginExecution(executions[0], pluginId) : null
      }),

    getStatistics: (taskId) =>
      readHistory(async (home) => {
        const task = await loadOwnedTask(taskId, home)
        if (!task) return null
        const settled = task.successCount + task.failureCount
        // Duration is not kept on the task row, so it is averaged over recent
        // runs. Rows that never ran (skipped, buffered) have no meaningful
        // duration and are left out.
        const recent = await home.getTaskExecutions(taskId, STATISTICS_DURATION_WINDOW)
        const durations = recent
          .filter(
            (execution) =>
              (execution.status === "completed" || execution.status === "failed") &&
              typeof execution.duration === "number"
          )
          .map((execution) => execution.duration as number)
        return {
          runCount: task.runCount,
          successCount: task.successCount,
          failureCount: task.failureCount,
          successRate: settled > 0 ? task.successCount / settled : null,
          averageDurationMs:
            durations.length > 0
              ? durations.reduce((sum, value) => sum + value, 0) / durations.length
              : null,
          consecutiveFailures: task.consecutiveFailures ?? 0,
          lastRunAt: task.lastRunAt ?? null,
          nextRunAt: task.nextRunAt ?? null,
          lastError: task.lastError ?? null,
        }
      }),

    onExecution: (listener: (event: PluginTaskExecutionEvent) => void): (() => void) => {
      if (typeof listener !== "function") {
        throw schedulerInputError("onExecution needs a listener function")
      }
      let disposed = false
      let unsubscribe: (() => void) | undefined
      // The engine is loaded lazily, like every other scheduler call here, so
      // a plugin that only observes does not pull it into the boot graph. A
      // disposer called before the import settles still wins.
      void import("@/lib/scheduler/task-scheduler")
        .then(({ subscribeToTaskExecutions }) => {
          if (disposed) return
          unsubscribe = subscribeToTaskExecutions(async ({ task, execution }) => {
            if (!isPluginTaskOwnedBy(task, pluginId)) return
            const phase = executionPhase(execution)
            if (!phase) return
            const payload = task.payload as PluginTaskRowPayload | undefined
            try {
              await listener({
                phase,
                taskId: task.id,
                taskName: task.name,
                handler: typeof payload?.handler === "string" ? payload.handler : "",
                execution: mapToPluginExecution(execution, pluginId),
              })
            } catch (error) {
              recordSilentFailure(
                pluginId,
                {
                  site: "scheduler.onExecution",
                  message: "An execution listener failed",
                  expected: false,
                },
                error
              )
            }
          })
        })
        .catch((error: unknown) =>
          recordSilentFailure(
            pluginId,
            {
              site: "scheduler.onExecution",
              message: "Failed to load task-scheduler module",
              expected: false,
            },
            error
          )
        )
      return () => {
        disposed = true
        unsubscribe?.()
        unsubscribe = undefined
      }
    },

    previewTrigger: async (trigger: PluginTaskTrigger, count: number = 5): Promise<Date[]> => {
      const mapped = mapPluginTaskTrigger(trigger)
      const wanted = requireNumber(count, "count", { min: 1, integer: true })
      if (wanted > MAX_TRIGGER_PREVIEW) {
        throw schedulerInputError(`count must be at most ${MAX_TRIGGER_PREVIEW}`)
      }
      // The scheduler's own normalizer, so a preview fails exactly where
      // `createTask` would: invalid cron syntax, an unknown time zone, a past
      // `once` instant.
      const { normalizeTaskTrigger } = await import("@/lib/scheduler/trigger-normalizer")
      const { projectTriggerFireTimes } = await import("@/lib/scheduler/upcoming-occurrences")
      const now = new Date()
      const normalized = normalizeTaskTrigger(mapped, { now })
      if (startsImmediately(trigger) && normalized.intervalMs) {
        return [
          now,
          ...projectTriggerFireTimes(normalized, wanted - 1, {
            from: now,
            nextRunAt: new Date(now.getTime() + normalized.intervalMs),
          }),
        ]
      }
      return projectTriggerFireTimes(normalized, wanted, { from: now })
    },

    // Handler Registration
    registerHandler: (name: string, handler: PluginTaskHandler): (() => void) => {
      const unregister = registerPluginTaskHandler(`${pluginId}:${name}`, handler)
      const dispose = () => {
        if (handlers.get(name) === dispose) handlers.delete(name)
        unregister()
      }
      handlers.set(name, dispose)
      return dispose
    },

    unregisterHandler: (name: string): void => {
      handlers.get(name)?.()
    },

    hasHandler: (name: string): boolean => {
      const fullName = `${pluginId}:${name}`
      return !!getPluginTaskHandler(fullName)
    },

    getHandlers: (): string[] => Array.from(handlers.keys()),
  }
}

// =============================================================================
// Workflow API — plugin-contributed node executors and trigger sources.
// (ADR 0017)
// =============================================================================

/**
 * What each plugin has registered, keyed `node|trigger:<kind>@<typeVersion>`,
 * with the function that removes exactly that version. Module-level rather than
 * on the PluginContext, which is recreated on activate/deactivate, so a
 * manager-driven force-disable still finds everything to clean up.
 */
const pluginWorkflowRegistrations = new Map<string, Map<string, () => Promise<void>>>()

/** Remember a registration; the returned disposer never removes its replacement. */
function trackWorkflowRegistration(
  pluginId: string,
  key: string,
  remove: () => Promise<void>
): () => void {
  const row = pluginWorkflowRegistrations.get(pluginId) ?? new Map<string, () => Promise<void>>()
  pluginWorkflowRegistrations.set(pluginId, row)
  row.set(key, remove)
  return () => {
    if (row.get(key) !== remove) return
    row.delete(key)
    void remove()
  }
}

/** The namespaced kind, refused here because a workflow with a malformed one cannot be saved. */
function contributedKind(pluginId: string, rawKind: string): WorkflowNodeKind {
  const kind = prefixPluginKind(pluginId, rawKind)
  if (!isWorkflowNodeKind(kind)) {
    throw new Error(
      `Workflow kind "${rawKind}" is malformed: use dotted segments of letters, digits, "-" and "_"`
    )
  }
  return kind
}

/** Tell the plugin author what the params contract does not do for them. */
function reviewParamsSchema(
  pluginId: string,
  kind: string,
  typeVersion: number,
  schema: Record<string, unknown> = {}
): void {
  for (const problem of pluginParamsSchemaProblems(schema)) {
    recordSilentFailure(
      pluginId,
      {
        site: "workflow.paramsSchema",
        message: `The paramsSchema of ${kind}@${typeVersion} has a problem`,
        expected: false,
      },
      new Error(problem)
    )
  }
}

/**
 * Call into a plugin for one workflow step. The call is an invocation like a
 * tool call: APIs that ask where a call works get the run's directory and
 * conversation, not what is on screen.
 */
async function callPluginNode<T>(
  pluginId: string,
  ctx: StepExecutionContext,
  call: (ctx: PluginNodeContext) => T | Promise<T>
): Promise<T> {
  const invocationId = nanoid()
  const executionRunId = `execution:workflow:${ctx.runId}`
  const operationId = await stepOperationId(ctx)
  const close = openInvocationRoot(
    invocationId,
    captureInvocationRoot({ workspaceRoot: ctx.origin?.workspaceRoot ?? null }),
    { executionRunId, sessionId: ctx.origin?.sessionId }
  )
  try {
    const identity = { executionRunId, invocationId }
    return await withPluginContentDispatch(pluginId, identity, () =>
      call({
        ...ctx,
        invocationId,
        operationId,
        acquireRunWorkspace: () =>
          acquireRunWorkspace(pluginId, ctx, () => runFolder(ctx, "workflow")),
      })
    )
  } finally {
    close()
  }
}

export function createWorkflowAPI(pluginId: string): PluginWorkflowAPI {
  return {
    ...createWorkflowAuthorAPI(pluginId),
    registerNode(def: PluginNodeDef): () => void {
      const kind = contributedKind(pluginId, def.kind)
      const { target, findOutcome } = def
      const executor: NodeExecutorRegistration = {
        kind,
        typeVersion: def.typeVersion,
        execute: (ctx) => callPluginNode(pluginId, ctx, (call) => def.execute(call)),
        ...(target
          ? { target: (ctx) => callPluginNode(pluginId, ctx, (call) => target.call(def, call)) }
          : {}),
        retryable: def.retryable,
        ...(findOutcome
          ? {
              findOutcome: (ctx) =>
                callPluginNode(pluginId, ctx, (call) => findOutcome.call(def, call)),
            }
          : {}),
        timeoutMs: def.timeoutMs,
        // Tag the owner so the registry's first-wins-cross-plugin policy can
        // protect built-ins and reject a second plugin claiming the same kind.
        pluginId,
      }
      registerNodeExecutor(executor)
      if (getExecutor(kind, def.typeVersion) !== executor) {
        throw new Error(
          `Workflow node "${kind}" version ${def.typeVersion} is already provided by another plugin`
        )
      }
      reviewParamsSchema(pluginId, kind, def.typeVersion, def.paramsSchema)
      addPluginCatalogEntry({
        kind,
        typeVersion: def.typeVersion,
        category: def.category,
        label: def.label,
        description: def.description,
        iconName: def.iconName,
        keywords: def.keywords ?? [],
        desktopOnly: def.desktopOnly,
        requires: def.requires,
        pluginId,
        // Surfacing the JSON Schema lets the inspector render a SchemaForm
        // instead of falling back to a raw-JSON editor.
        paramsSchema: def.paramsSchema,
        defaultParams: def.defaultParams,
        workflowRef: def.workflowRef,
      })
      return trackWorkflowRegistration(pluginId, `node:${kind}@${def.typeVersion}`, async () => {
        unregisterNodeExecutor(kind, def.typeVersion)
        removePluginCatalogEntry(kind, def.typeVersion)
      })
    },

    registerTrigger(def: PluginTriggerDef): () => void {
      if (!def.kind.startsWith("trigger.")) {
        throw new Error(`Workflow trigger kind "${def.kind}" must start with "trigger."`)
      }
      const kind = contributedKind(pluginId, def.kind)
      // The root of a run is a step like any other. A trigger's step hands its
      // event on, so the host provides it: a plugin only supplies the source.
      const executor: NodeExecutorRegistration = {
        kind,
        typeVersion: def.typeVersion,
        execute: runTriggerPassthrough,
        pluginId,
      }
      registerNodeExecutor(executor)
      if (getExecutor(kind, def.typeVersion) !== executor) {
        throw new Error(
          `Workflow trigger "${kind}" version ${def.typeVersion} is already provided by another plugin`
        )
      }
      reviewParamsSchema(pluginId, kind, def.typeVersion, def.paramsSchema)
      registerPluginTrigger({
        kind,
        typeVersion: def.typeVersion,
        pluginId,
        def: bindPluginCallbacks(pluginId, def, () => HOST_BACKGROUND),
        instances: new Map(),
      })
      // Plugin triggers also surface as a sidebar entry under the trigger
      // category so authors can drag them onto canvases.
      addPluginCatalogEntry({
        kind,
        typeVersion: def.typeVersion,
        category: "trigger",
        label: def.label,
        description: def.description,
        iconName: def.iconName,
        keywords: [],
        desktopOnly: def.desktopOnly,
        pluginId,
        paramsSchema: def.paramsSchema,
        defaultParams: def.defaultParams,
        workflowRef: def.workflowRef,
      })
      return trackWorkflowRegistration(pluginId, `trigger:${kind}@${def.typeVersion}`, async () => {
        unregisterNodeExecutor(kind, def.typeVersion)
        removePluginCatalogEntry(kind, def.typeVersion)
        await unregisterPluginTrigger(kind, def.typeVersion)
      })
    },

    async emitTriggerEvent(
      workflowId: string,
      kind: string,
      payload: unknown,
      triggerId?: string,
      options?: PluginTriggerEmitOptions
    ): Promise<PluginTriggerEmitResult> {
      const logSource = personalLogEgressSource(pluginExecutionContext(pluginId))
      const result = await dispatchPluginTrigger({
        pluginId,
        workflowId,
        kind,
        payload,
        triggerId,
        eventId: options?.eventId,
      })
      withLogEgressSource(logSource, () =>
        loggers.manager.debug("plugin emitTriggerEvent", { pluginId, workflowId, kind, ...result })
      )
      return result
    },
  }
}

/**
 * Tear down every workflow registration owned by `pluginId`. Called by the
 * plugin manager during deactivate / unload so the editor + runtime stop
 * surfacing the plugin's contributions immediately. Idempotent.
 */
export async function teardownPluginWorkflowRegistrations(pluginId: string): Promise<void> {
  const row = pluginWorkflowRegistrations.get(pluginId)
  if (!row) return
  pluginWorkflowRegistrations.delete(pluginId)
  const removals = [...row.values()]
  row.clear()
  for (const remove of removals) await remove()
}
