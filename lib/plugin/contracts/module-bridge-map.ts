/**
 * Codified registry: which `PluginManifest` contribution fields are wired
 * through an ASYNC module-loading bridge on plugin enable/disable.
 *
 * This is the async sibling of `capability-bridge-map.ts`
 * (`OVERLAY_REGISTRY_CAPABILITIES`). The overlay map handles capabilities
 * whose entries are plain inline defs registered synchronously. The
 * capabilities here are different in two ways the overlay shape can't express:
 *
 *   1. They are ASYNC — each bridge dynamic-imports a lazy-factory `entry`
 *      module (or, for connectors, reads the plugin's already-loaded exports)
 *      before it can register anything.
 *   2. Their bridge signatures differ (`(manifest, installRoot, { importer })`
 *      for the import-based ones; `(pluginId, manifest, exports)` for
 *      connectors; `({ pluginId, pluginRoot, …, resolveAsset })` for the
 *      asset-based font/wallpaper bridges).
 *
 * Each descriptor normalizes its bridge behind a single uniform
 * `register(ctx) => Promise<void>` / `unregister(pluginId) => void` pair, so
 * `PluginManager.registerPluginContributions` /
 * `unregisterPluginContributions` can drive all of them with one `await`
 * loop — exactly mirroring the overlay dispatch. Adding a future async-bridge
 * capability is one map entry away from being picked up.
 *
 * BACKGROUND: this table started as the missing manager wiring for the
 * ADR-0016 / ADR-0026 module bridges. It now remains the canonical dispatch
 * point for every field-driven async or asset-backed contribution.
 *
 * A CI-gated test (`module-bridge-map.test.ts`) walks the map and asserts each
 * entry's `manifestField` is a real `PluginManifest` key and both functions
 * are present, so a future refactor that drops a bridge export fails loudly.
 */

import {
  registerIssueSyncProvidersForPlugin,
  unregisterIssueSyncProvidersForPlugin,
} from "@/lib/plugin/bridge/issue-sync-providers-bridge"
import {
  registerBackupDestinationsForPlugin,
  unregisterBackupDestinationsForPlugin,
} from "@/lib/plugin/bridge/backup-destinations-bridge"
import {
  registerDocsProvidersForPlugin,
  unregisterDocsProvidersForPlugin,
} from "@/lib/plugin/bridge/docs-providers-bridge"
import type { PluginContext, PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginTool } from "@cognia/plugin-contract/types/plugin/plugin"
import type { PluginAssetResolver } from "@/lib/plugin/core/plugin-asset-resolver"
import {
  registerAiProvidersForPlugin,
  unregisterAiProvidersForPlugin,
} from "@/lib/plugin/bridge/ai-providers-bridge"
import {
  registerOcrProvidersForPlugin,
  unregisterOcrProvidersForPlugin,
} from "@/lib/plugin/bridge/ocr-providers-bridge"
import {
  registerDecisionProvidersForPlugin,
  unregisterDecisionProvidersForPlugin,
} from "@/lib/plugin/bridge/decision-providers-bridge"
import {
  registerWorkspaceBackendsForPlugin,
  unregisterWorkspaceBackendsForPlugin,
} from "@/lib/plugin/bridge/workspace-backend-bridge"
import {
  registerMessageRenderersForPlugin,
  unregisterMessageRenderersForPlugin,
} from "@/lib/plugin/bridge/message-renderer-bridge"
import {
  registerToolRenderersForPlugin,
  unregisterToolRenderersForPlugin,
} from "@/lib/plugin/bridge/tool-renderer-bridge"
import { registerViewsForPlugin, unregisterViewsForPlugin } from "@/lib/plugin/bridge/view-bridge"
import {
  registerWebviewsForPlugin,
  unregisterWebviewsForPlugin,
} from "@/lib/plugin/bridge/plugin-webview-bridge"
import { registerBotsForPlugin, unregisterBotsForPlugin } from "@/lib/plugin/bridge/bots-bridge"
import { moduleBridge } from "@/lib/plugin/core/module-plugin-api"
import { applyPluginFonts, revertPluginFonts } from "@/lib/plugin/bridge/font-bridge"
import { applyPluginWallpapers, revertPluginWallpapers } from "@/lib/plugin/bridge/wallpaper-bridge"
import {
  applyPluginComposerDecorations,
  revertPluginComposerDecorations,
} from "@/lib/appearance/composer-decoration-registry"
import {
  applyPluginAmbientEffects,
  revertPluginAmbientEffects,
} from "@/lib/appearance/ambient-effect-registry"
import { pluginImageMimeType } from "@/lib/plugin/core/plugin-asset-resolver"
import type { ScheduleActivation, SuspendedSchedules } from "@/lib/plugin/core/lifecycle-state"
import {
  registerScheduledTasksForPlugin,
  commitScheduledTasksForPlugin,
  unregisterScheduledTasksForPlugin,
} from "@/lib/plugin/bridge/scheduled-task-bridge"
import {
  registerModalMountsForPlugin,
  unregisterModalMountsForPlugin,
} from "@/lib/plugin/bridge/modal-mount-bridge"
import {
  registerChatMiddlewaresForPlugin,
  unregisterChatMiddlewaresForPlugin,
} from "@/lib/plugin/bridge/chat-middleware-bridge"
import {
  registerCommandsForPlugin,
  unregisterCommandsForPlugin,
} from "@/lib/plugin/bridge/commands-bridge"
import { getPluginHookContribution } from "@/lib/plugin/registries/hook-registry"
import {
  registerTerminalCompletionProvidersForPlugin,
  unregisterTerminalCompletionProvidersForPlugin,
} from "@/lib/plugin/bridge/terminal-completion-bridge"
import {
  registerDensityPresetsForPlugin,
  unregisterDensityPresetsByPlugin,
} from "@/lib/appearance/density-preset-registry"
import {
  registerRoutingStrategiesForPlugin,
  unregisterRoutingStrategiesForPlugin,
} from "@/lib/plugin/bridge/routing-strategies-bridge"
import {
  registerDeploymentFiltersForPlugin,
  unregisterDeploymentFiltersForPlugin,
} from "@/lib/plugin/bridge/deployment-filters-bridge"
import {
  registerProtocolAdaptersForPlugin,
  unregisterProtocolAdaptersForPlugin,
} from "@/lib/plugin/bridge/protocol-adapters-bridge"
import {
  registerExternalAgentAdaptersForPlugin,
  unregisterExternalAgentAdaptersForPlugin,
} from "@/lib/plugin/bridge/external-agent-adapters-bridge"
import {
  registerSessionImportersForPlugin,
  unregisterSessionImportersForPlugin,
} from "@/lib/plugin/bridge/session-importers-bridge"
import {
  registerDiscoverySourcesForPlugin,
  unregisterDiscoverySourcesForPlugin,
} from "@/lib/plugin/bridge/discovery-sources-bridge"
import {
  registerToolRoutesForPlugin,
  unregisterToolRoutesForPlugin,
} from "@/lib/plugin/bridge/tool-routes-bridge"
import {
  registerContextProvidersForPlugin,
  unregisterContextProvidersForPlugin,
} from "@/lib/plugin/bridge/context-providers-bridge"
import {
  registerContextPanelsForPlugin,
  unregisterContextPanelsForPlugin,
} from "@/lib/plugin/bridge/context-panels-bridge"
import {
  registerIntegrationsForPlugin,
  unregisterIntegrationsForPlugin,
} from "@/lib/plugin/bridge/integrations-bridge"
import {
  registerLinkMatchersForPlugin,
  unregisterLinkMatchersForPlugin,
} from "@/lib/plugin/bridge/link-matcher-bridge"

/**
 * Everything a module-bridge descriptor may need to register a plugin's
 * contributions. The manager builds one per enable. `importer`/`moduleExports`
 * are used by the JS-entry bridges; `resolveAsset` by the asset bridges.
 */
export interface ModuleBridgeContext {
  pluginId: string
  manifest: PluginManifest
  /** Absolute (Tauri) or served (web) plugin install root — `plugin.path`. */
  installRoot: string
  /** Resolve & import a plugin entry module by absolute path. */
  importer: (entry: string) => Promise<Record<string, unknown>>
  /** Contained relative-asset → loadable-URL resolver (fonts/wallpapers). */
  resolveAsset: PluginAssetResolver
  /** The plugin's already-loaded main-module exports (connectors factories). */
  moduleExports: Record<string, unknown>
  /** The plugin's own `ctx`, for factories that take it. */
  pluginContext: PluginContext | undefined
  /** Live permission resolver; reflects revocation without re-enabling. */
  hasPermission: (permission: string) => boolean
  /** Host-owned tool registration used by semantic provider projections. */
  registerAgentTool: (tool: PluginTool) => () => void
  onScheduleCreated?: (taskId: string) => void
  scheduleActivation?: ScheduleActivation
  onSchedulesSuspended?: (snapshot: SuspendedSchedules) => Promise<void>
  suspendedSchedules?: SuspendedSchedules
}

export interface ModuleBridgeCapabilityDescriptor {
  /** Capability tag used by the contract catalog and SDK helper map. */
  key: string
  /** The `PluginManifest` array field whose presence gates this bridge. */
  manifestField: keyof PluginManifest
  /**
   * The contribution exists only on a screen: a component, a look, a completion
   * in a terminal view. The manager then leaves its entry module unloaded on a
   * Host without one, where nothing could show it and it may not even import.
   */
  needsScreen: boolean
  /** Register every contribution for the plugin. Throws are caught by the loop. */
  register: (ctx: ModuleBridgeContext) => Promise<void>
  commit?: (pluginId: string, activation: ScheduleActivation) => Promise<void>
  /**
   * Idempotently drop every contribution the named plugin made. May be async
   * (e.g. the scheduler bridge deletes persisted Dexie rows); the manager
   * awaits it.
   */
  unregister: (pluginId: string) => void | Promise<void>
}

/**
 * The async module-bridge capabilities. Keyed by capability tag and dispatched
 * by manifest field presence (`manifest[manifestField]?.length`) so bridge
 * registration stays compatible with declarative contribution arrays.
 */
export const MODULE_BRIDGE_CAPABILITIES = {
  "backup-destination": {
    key: "backup-destination",
    needsScreen: false,
    manifestField: "backupDestinations",
    register: async (ctx) => {
      registerBackupDestinationsForPlugin(ctx.manifest)
    },
    unregister: unregisterBackupDestinationsForPlugin,
  },
  "issue-sync-provider": {
    key: "issue-sync-provider",
    needsScreen: false,
    manifestField: "issueSyncProviders",
    register: async (ctx) => {
      registerIssueSyncProvidersForPlugin(ctx.manifest)
    },
    unregister: unregisterIssueSyncProvidersForPlugin,
  },
  "docs-provider": {
    key: "docs-provider",
    needsScreen: false,
    manifestField: "docsProviders",
    register: async (ctx) => {
      registerDocsProvidersForPlugin(ctx.manifest)
    },
    unregister: unregisterDocsProvidersForPlugin,
  },
  "link-matcher": {
    key: "link-matcher",
    needsScreen: true,
    manifestField: "linkMatchers",
    register: async (ctx) => {
      await registerLinkMatchersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
        hasPermission: ctx.hasPermission,
      })
    },
    // The registry also contains ctx.chat.registerLinkMatcher registrations.
    unregister: unregisterLinkMatchersForPlugin,
  },
  "ai-provider": {
    key: "ai-provider",
    needsScreen: false,
    manifestField: "aiProviders",
    register: async (ctx) => {
      await registerAiProvidersForPlugin(ctx.manifest, ctx.installRoot, { importer: ctx.importer })
    },
    unregister: unregisterAiProvidersForPlugin,
  },
  media: {
    // OCR providers are the media-capability contribution surface.
    key: "media",
    needsScreen: false,
    manifestField: "ocrProviders",
    register: async (ctx) => {
      await registerOcrProvidersForPlugin(ctx.manifest, ctx.installRoot, { importer: ctx.importer })
    },
    unregister: unregisterOcrProvidersForPlugin,
  },
  "decision-provider": {
    // ADR-0194: System-1 decision providers; python-backed entries resolve
    // through the described-contribution seam.
    key: "decision-provider",
    needsScreen: false,
    manifestField: "decisionProviders",
    register: async (ctx) => {
      await registerDecisionProvidersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
        hasPermission: ctx.hasPermission,
      })
    },
    unregister: unregisterDecisionProvidersForPlugin,
  },
  "workspace-backend": {
    // Canonical field-driven capability. A plugin declaring
    // `workspaceBackends` is wired through the workspace backend registry.
    key: "workspace-backend",
    needsScreen: false,
    manifestField: "workspaceBackends",
    register: async (ctx) => {
      await registerWorkspaceBackendsForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: unregisterWorkspaceBackendsForPlugin,
  },
  "message-renderer": {
    // Canonical field-driven capability. Resolves the historical asymmetry:
    // the manager already
    // tore renderers down on disable (purgeMessagePartRenderersForPlugin) but
    // never registered them on enable. Both paths call
    // `clearMessagePartRenderersForPlugin`, so routing unregister here is
    // behaviour-identical.
    key: "message-renderer",
    needsScreen: true,
    manifestField: "messageRenderers",
    register: async (ctx) => {
      await registerMessageRenderersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: unregisterMessageRenderersForPlugin,
  },
  "tool-renderer": {
    // Companion to `message-renderer`. Tool parts never reach the message-part
    // registry (the host claims `tool-*` / `dynamic-tool` before it is
    // consulted), so a plugin shipping an MCP tool needs this separate seam to
    // render its own result richly.
    key: "tool-renderer",
    needsScreen: true,
    manifestField: "toolRenderers",
    register: async (ctx) => {
      await registerToolRenderersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: unregisterToolRenderersForPlugin,
  },
  connectors: {
    // The connectors module answers it (`pluginApi.bridges`): it needs the
    // plugin's loaded exports (factory lookup by name) rather than a per-entry
    // importer. The manager supplies `moduleExports` from the loader's cache.
    key: "connectors",
    needsScreen: false,
    manifestField: "connectors",
    register: async (ctx) => {
      const bridge = await moduleBridge("connectors")
      if (!bridge) throw new Error("no module answers the connectors module bridge")
      await bridge.register(ctx)
    },
    unregister: async (pluginId) => {
      await (await moduleBridge("connectors"))?.unregister(pluginId)
    },
  },
  integrations: {
    key: "integrations",
    needsScreen: false,
    manifestField: "integrations",
    register: async (ctx) => {
      await registerIntegrationsForPlugin(
        ctx.pluginId,
        ctx.manifest,
        ctx.moduleExports,
        ctx.registerAgentTool
      )
    },
    unregister: unregisterIntegrationsForPlugin,
  },
  fonts: {
    key: "fonts",
    needsScreen: true,
    manifestField: "fonts",
    register: async (ctx) => {
      await applyPluginFonts({
        pluginId: ctx.pluginId,
        pluginRoot: ctx.installRoot,
        fonts: ctx.manifest.fonts ?? [],
        resolveAsset: ctx.resolveAsset,
      })
    },
    unregister: (pluginId) => {
      revertPluginFonts(pluginId)
    },
  },
  wallpapers: {
    key: "wallpapers",
    needsScreen: true,
    manifestField: "wallpapers",
    register: async (ctx) => {
      const resolved = new Map<string, string>()
      for (const wallpaper of ctx.manifest.wallpapers ?? []) {
        if (wallpaper.source.kind === "image") {
          resolved.set(
            wallpaper.source.relPath,
            await ctx.resolveAsset(ctx.installRoot, wallpaper.source.relPath, wallpaper.source.mime)
          )
        }
      }
      applyPluginWallpapers({
        pluginId: ctx.pluginId,
        pluginRoot: ctx.installRoot,
        wallpapers: ctx.manifest.wallpapers ?? [],
        resolveAsset: (_root, relPath) => {
          const url = resolved.get(relPath)
          if (!url) throw new Error(`wallpaper asset was not resolved: ${relPath}`)
          return url
        },
      })
    },
    unregister: (pluginId) => {
      revertPluginWallpapers(pluginId)
    },
  },
  "composer-decoration": {
    key: "composer-decoration",
    needsScreen: true,
    manifestField: "composerDecorations",
    register: async (ctx) => {
      const resolved = new Map<string, string>()
      const resolveRel = async (candidate: string | undefined) => {
        const trimmed = candidate?.trim()
        if (!trimmed || trimmed.startsWith("data:") || resolved.has(trimmed)) return
        resolved.set(
          trimmed,
          await ctx.resolveAsset(ctx.installRoot, trimmed, pluginImageMimeType(trimmed))
        )
      }
      // Isolate asset-resolution failures per contribution so one missing file
      // or unsupported extension never aborts valid sibling decorations.
      for (const dec of ctx.manifest.composerDecorations ?? []) {
        try {
          await resolveRel(dec.corners?.topRight?.light)
          await resolveRel(dec.corners?.topRight?.dark)
          await resolveRel(dec.corners?.bottomLeft?.light)
          await resolveRel(dec.corners?.bottomLeft?.dark)
          await resolveRel(dec.topRimCap?.light)
          await resolveRel(dec.topRimCap?.dark)
        } catch {
          // Recorded as rejected during `applyPluginComposerDecorations` below
          // when the unresolved path is looked up.
        }
      }
      applyPluginComposerDecorations({
        pluginId: ctx.pluginId,
        pluginRoot: ctx.installRoot,
        decorations: ctx.manifest.composerDecorations ?? [],
        resolveAsset: (_root, relPath) => {
          const url = resolved.get(relPath)
          if (!url) throw new Error(`composer decoration asset was not resolved: ${relPath}`)
          return url
        },
      })
    },
    unregister: (pluginId) => {
      revertPluginComposerDecorations(pluginId)
    },
  },
  "ambient-effect": {
    key: "ambient-effect",
    needsScreen: true,
    manifestField: "ambientEffects",
    register: async (ctx) => {
      applyPluginAmbientEffects({
        pluginId: ctx.pluginId,
        effects: ctx.manifest.ambientEffects ?? [],
      })
    },
    unregister: (pluginId) => {
      revertPluginAmbientEffects(pluginId)
    },
  },
  "density-preset": {
    // Pure in-memory registry (no async/import) — registered so theme packs
    // (and `applyDensityPresetVars`) can resolve presets by name.
    key: "density-preset",
    needsScreen: true,
    manifestField: "densityPresets",
    register: async (ctx) => {
      registerDensityPresetsForPlugin(ctx.pluginId, ctx.manifest.densityPresets ?? [])
    },
    unregister: (pluginId) => {
      unregisterDensityPresetsByPlugin(pluginId)
    },
  },
  "chat-middleware": {
    // Canonical field-driven capability. Declarative
    // `manifest.chatMiddlewares[]` → the
    // chat-middleware registry. Registration always happens; EXECUTION is
    // gated behind a default-off flag at the send call-site
    // (lib/plugin/messaging/chat-middleware/feature-flag.ts), so wiring this never
    // changes default chat behaviour.
    key: "chat-middleware",
    needsScreen: false,
    manifestField: "chatMiddlewares",
    register: async (ctx) => {
      await registerChatMiddlewaresForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterChatMiddlewaresForPlugin(pluginId)
    },
  },
  commands: {
    // Declarative `manifest.commands[]`, python half. The manager still turns
    // every entry into a palette + slash registration (JS or python alike),
    // this records which plugins answer those commands from python so
    // `dispatchOnCommand` hands their `@hook("onCommand")` one structured
    // invocation instead of a positional list. Python hooks are bridged
    // before the module bridges run, so the hook lookup here is decisive.
    key: "commands",
    needsScreen: false,
    manifestField: "commands",
    register: async (ctx) => {
      registerCommandsForPlugin(ctx.manifest, {
        hasCommandHook: (pluginId) =>
          getPluginHookContribution(pluginId)?.hooks.onCommand !== undefined,
      })
    },
    unregister: (pluginId) => {
      unregisterCommandsForPlugin(pluginId)
    },
  },
  "modal-mount": {
    // Canonical field-driven capability. Declarative `manifest.modalMounts[]`
    // → the modal store's lazy declared-modal registry. The component is not
    // imported until the modal is actually opened.
    key: "modal-mount",
    needsScreen: true,
    manifestField: "modalMounts",
    register: async (ctx) => {
      await registerModalMountsForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterModalMountsForPlugin(pluginId)
    },
  },
  "terminal-completion": {
    // Canonical field-driven capability. Declarative
    // `manifest.terminalCompletionProviders[]` → the terminal completion
    // registry (ADR-0039). Lazy-factory entries are imported on enable;
    // providers feed the integrated terminal's inline ghost text. Permission
    // gate: `terminal:completion`.
    key: "terminal-completion",
    needsScreen: true,
    manifestField: "terminalCompletionProviders",
    register: async (ctx) => {
      await registerTerminalCompletionProvidersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterTerminalCompletionProvidersForPlugin(pluginId)
    },
  },
  "routing-strategy": {
    // Canonical field-driven capability. Declarative
    // `manifest.routingStrategies[]` (ADR-0026 lazy factories) → the routing
    // strategy registry under `${pluginId}:${id}`. The engine try-catches
    // every selector call, so a broken custom strategy degrades to chain order
    // instead of breaking dispatch.
    key: "routing-strategy",
    needsScreen: false,
    manifestField: "routingStrategies",
    register: async (ctx) => {
      await registerRoutingStrategiesForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterRoutingStrategiesForPlugin(pluginId)
    },
  },
  "deployment-filter": {
    // Canonical field-driven capability. Declarative
    // `manifest.deploymentFilters[]` (ADR-0026 lazy factories) → the
    // deployment-filter registry under `${pluginId}:${id}`. The chain runner
    // try-catches every filter call, so a broken custom filter is skipped
    // instead of breaking dispatch; users opt filters into the chain via
    // `RoutingConfig.filterChain`.
    key: "deployment-filter",
    needsScreen: false,
    manifestField: "deploymentFilters",
    register: async (ctx) => {
      await registerDeploymentFiltersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterDeploymentFiltersForPlugin(pluginId)
    },
  },
  "protocol-adapter": {
    // Canonical field-driven capability. Declarative
    // `manifest.protocolAdapters[]`
    // (openai-compatible-variant specs — pure DATA, no dynamic import) →
    // the renderer protocol-adapter registry under `${pluginId}:${id}`.
    // build-options forwards the spec to the sidecar per-send; the sidecar
    // executes it without ever loading plugin code.
    key: "protocol-adapter",
    needsScreen: false,
    manifestField: "protocolAdapters",
    register: async (ctx) => {
      await registerProtocolAdaptersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterProtocolAdaptersForPlugin(pluginId)
    },
  },
  "external-agent-adapter": {
    // Declarative `manifest.externalAgentAdapters[]` (ADR-0026 lazy factories)
    // → the external-agent `protocolAdapterRegistry` under `${pluginId}:${id}`.
    // Lets a plugin contribute a brand-new external-agent protocol (the
    // targeted-behaviour twin of the preset overlay). The manager's addAgent
    // resolves the adapter via `protocolAdapterRegistry.create(protocol)`, so a
    // contributed adapter is indistinguishable from a built-in once registered.
    key: "external-agent-adapter",
    needsScreen: false,
    manifestField: "externalAgentAdapters",
    register: async (ctx) => {
      await registerExternalAgentAdaptersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    // Async: disable also tears down the live agents (and their spawned
    // processes) this plugin's protocols back — see the bridge.
    unregister: async (pluginId) => {
      await unregisterExternalAgentAdaptersForPlugin(pluginId)
    },
  },
  "session-importer": {
    // Declarative `manifest.sessionImporters[]` (ADR-0062 lazy factories) → the
    // session-source registry under `${pluginId}:${id}`. Lets a plugin add a new
    // agent's on-disk session-history importer with no host change. Stateless —
    // disable is a plain registry removal (no live agents to tear down).
    key: "session-importer",
    needsScreen: false,
    manifestField: "sessionImporters",
    register: async (ctx) => {
      await registerSessionImportersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterSessionImportersForPlugin(pluginId)
    },
  },
  "discovery-source": {
    // `manifest.discoverySources[]` (ADR-0279): what another tool on this Host
    // already knows, for the device page and the worktree list.
    key: "discovery-source",
    needsScreen: false,
    manifestField: "discoverySources",
    register: async (ctx) => {
      await registerDiscoverySourcesForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
        context: ctx.pluginContext,
      })
    },
    unregister: unregisterDiscoverySourcesForPlugin,
  },
  "tool-route": {
    // Canonical field-driven capability. Declarative `manifest.toolRoutes[]`
    // (semantic routing utterances) → persisted Dexie `toolRoutes` rows
    // (source "manifest"). Data rows rather than lazy factories; disable
    // deletes them — hence the async unregister.
    key: "tool-route",
    needsScreen: false,
    manifestField: "toolRoutes",
    register: async (ctx) => {
      await registerToolRoutesForPlugin(ctx.manifest, ctx.installRoot)
    },
    unregister: async (pluginId) => {
      await unregisterToolRoutesForPlugin(pluginId)
    },
  },
  "context-provider": {
    // Canonical field-driven capability. Declarative
    // `manifest.contextProviders[]` lazy factories → registered into the
    // context-provider registry under `${pluginId}:${id}` and consumed by
    // `resolveContextContributions` (agent-sdk).
    key: "context-provider",
    needsScreen: false,
    manifestField: "contextProviders",
    register: async (ctx) => {
      await registerContextProvidersForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
      })
    },
    unregister: (pluginId) => {
      unregisterContextProvidersForPlugin(pluginId)
    },
  },
  "context-panel": {
    key: "context-panel",
    needsScreen: true,
    manifestField: "contextPanels",
    register: async (ctx) => {
      await registerContextPanelsForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
        hasPermission: ctx.hasPermission,
      })
    },
    unregister: unregisterContextPanelsForPlugin,
  },
  scheduler: {
    // Creates real, firing `ScheduledTask` rows (type "plugin") in the Dexie
    // scheduler store, idempotent across restarts. Disable deletes them — hence
    // the async unregister.
    key: "scheduler",
    needsScreen: false,
    manifestField: "scheduledTasks",
    commit: (pluginId, activation) => commitScheduledTasksForPlugin(pluginId, { activation }),
    register: async (ctx) => {
      const { errors } = await registerScheduledTasksForPlugin(ctx.manifest, {
        activation: ctx.scheduleActivation,
        onCreated: ctx.onScheduleCreated,
        onSuspend: ctx.onSchedulesSuspended,
        resume: ctx.suspendedSchedules,
      })
      if (errors.length) throw new Error(errors.map((error) => error.message).join(", "))
    },
    unregister: async (
      pluginId,
      onlyTaskIds?: ReadonlySet<string>,
      onSuspend?: (snapshot: SuspendedSchedules) => Promise<void>,
      activation?: ScheduleActivation
    ) => {
      await unregisterScheduledTasksForPlugin(pluginId, { onlyTaskIds, onSuspend, activation })
    },
  },
  view: {
    // B2. Tree data providers + custom React views. The bridge dynamic-imports
    // each `manifest.views[]` entry and registers a resolved view into the
    // tree-view registry; the container panel renders them.
    key: "view",
    needsScreen: true,
    manifestField: "views",
    register: async (ctx) => {
      await registerViewsForPlugin(ctx.manifest, ctx.installRoot, { importer: ctx.importer })
    },
    unregister: (pluginId) => {
      unregisterViewsForPlugin(pluginId)
    },
  },
  webview: {
    // B3. Sandboxed HTML webviews. The bridge resolves each `manifest.webviews[]`
    // body (inline or imported), wraps it with a CSP from networkAccess, and
    // registers the srcDoc; the container panel renders it in a sandboxed iframe.
    key: "webview",
    needsScreen: true,
    manifestField: "webviews",
    register: async (ctx) => {
      // `hasPermission` is forwarded for the editor RPC server the bridge
      // attaches to `editor`-capability webviews — it must see live grants, not
      // a snapshot taken at enable.
      await registerWebviewsForPlugin(ctx.manifest, ctx.installRoot, {
        importer: ctx.importer,
        hasPermission: ctx.hasPermission,
      })
    },
    unregister: (pluginId) => {
      unregisterWebviewsForPlugin(pluginId)
    },
  },
  bot: {
    // Installable Bots. Three executors are pure data, so the bridge only
    // imports for `executor: "handler"`; a python plugin gets a synthesized
    // handler through the shared python-backed seam instead.
    key: "bot",
    needsScreen: false,
    manifestField: "bots",
    register: async (ctx) => {
      await registerBotsForPlugin(ctx.manifest, ctx.installRoot, { importer: ctx.importer })
    },
    unregister: (pluginId) => {
      unregisterBotsForPlugin(pluginId)
    },
  },
} as const satisfies Record<string, ModuleBridgeCapabilityDescriptor>

export type ModuleBridgeCapability = keyof typeof MODULE_BRIDGE_CAPABILITIES

/**
 * List the manager's dispatch loop iterates, derived from the map keys so a
 * future addition automatically widens the loop.
 */
export const MODULE_BRIDGE_CAPABILITY_KEYS: ReadonlyArray<ModuleBridgeCapability> = Object.keys(
  MODULE_BRIDGE_CAPABILITIES
) as ReadonlyArray<ModuleBridgeCapability>
