import {
  markPluginSynchronousRenderer,
  markPluginSynchronousCallback,
} from "@/lib/plugin/core/invocation-identity"
import type { ComponentType } from "react"
import { assertPluginComponent } from "@cognia/plugin-contract/lib/plugin/core/plugin-component"
import { contextPanelRegistry } from "@/lib/context-workbench/panel-registry"
import { resolveContextPanelIcon } from "@/lib/context-workbench/panel-icons"
import { recordPluginPointDiagnostic } from "@/lib/plugin/contracts/diagnostics-store"
import { createDeclaredHandles } from "@/lib/plugin/bridge/_shared/declared-handles"
import { loggers } from "@/lib/plugin/core/logger"
import { resolvePluginPath } from "@/lib/plugin/core/plugin-path"
import {
  CONTEXT_RESOURCE_READ_PERMISSIONS,
  type ContextPanelDefinition,
  type ContextPanelRenderProps,
} from "@cognia/plugin-contract/types/context-workbench"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/plugin"

export interface ContextPanelBridgeError {
  pluginId: string
  panelId: string
  message: string
}

export interface ContextPanelBridgeResult {
  registered: number
  errors: ContextPanelBridgeError[]
}

export interface ContextPanelBridgeOptions {
  importer?: (entry: string) => Promise<Record<string, unknown>>
  hasPermission: (permission: string) => boolean
}

const DEFAULT_IMPORTER: NonNullable<ContextPanelBridgeOptions["importer"]> = (entry) =>
  import(/* @vite-ignore */ /* webpackIgnore: true */ entry)

/**
 * The declared panels and what they hold outside of the registry: the RPC
 * servers of webview-backed panels, so that a disabled plugin's frames stop
 * reaching the context-panel API, and the badge listeners of process panels.
 */
const declared = createDeclaredHandles("context-panels-bridge")

function requiredPermissions(manifest: PluginManifest, index: number): string[] {
  const panel = manifest.contextPanels?.[index]
  if (!panel) return []
  return [
    "extension:ui",
    ...panel.resourceKinds.map((kind) => CONTEXT_RESOURCE_READ_PERMISSIONS[kind]),
  ].filter(
    (permission, permissionIndex, permissions) =>
      permissions.indexOf(permission) === permissionIndex
  )
}

export async function registerContextPanelsForPlugin(
  manifest: PluginManifest,
  installRoot: string,
  options: ContextPanelBridgeOptions
): Promise<ContextPanelBridgeResult> {
  const defs = manifest.contextPanels ?? []
  if (defs.length === 0) return { registered: 0, errors: [] }

  declared.endAll(manifest.id)
  const importer = options.importer ?? DEFAULT_IMPORTER
  const errors: ContextPanelBridgeError[] = []
  let registered = 0

  for (const [index, def] of defs.entries()) {
    try {
      const denied = requiredPermissions(manifest, index).find(
        (permission) => !options.hasPermission(permission)
      )
      if (denied) throw new Error(`Permission denied: ${denied} is required`)

      let exported: ComponentType<ContextPanelRenderProps>
      let onFirstActivate: ContextPanelDefinition["onFirstActivate"]
      let onRestore: ContextPanelDefinition["onRestore"]
      let getBadge: ContextPanelDefinition["getBadge"]
      if (def.kind === "a2ui") {
        const { createA2UIContextPanelRenderer, declarativeFirstActivate } =
          await import("@/components/plugins/plugin-declarative-context-panel")
        // Declarative: nothing to import. The body is a surface the plugin
        // pushes with `ctx.a2ui.*`, and `activateTool` is what tells it to.
        exported = createA2UIContextPanelRenderer(manifest.id, def)
        onFirstActivate = declarativeFirstActivate(manifest.id, def)
      } else if (def.kind === "chat") {
        const { createChatContextPanelRenderer } =
          await import("@/components/plugins/plugin-declarative-context-panel")
        exported = createChatContextPanelRenderer(manifest.id, def)
      } else if (def.kind === "process") {
        const [{ conversationOfResource, createProcessContextPanelRenderer }, processes] =
          await Promise.all([
            import("@/components/plugins/processes/process-context-panel"),
            import("@/lib/plugin/persistent-processes/conversations"),
          ])
        exported = createProcessContextPanelRenderer(manifest.id, def)
        getBadge = (resource) => {
          const sessionId = conversationOfResource(resource)
          return sessionId ? processes.processBadge(sessionId, manifest.id, def.process) : undefined
        }
        declared.add(
          manifest.id,
          processes.onProcessBadgeChange(() => contextPanelRegistry.refresh())
        )
      } else if (def.webview) {
        const [{ createContextPanelWebviewRenderer }, { attachContextPanelWebviewRpc }] =
          await Promise.all([
            import("@/components/plugins/plugin-context-panel-webview"),
            import("@/lib/plugin/bridge/context-panel-webview-rpc"),
          ])
        // Webview-backed: no module to import — the body is the referenced
        // webview's iframe, resolved lazily from the registry at render time
        // (the webview bridge runs AFTER this one in the module-bridge map).
        exported = createContextPanelWebviewRenderer(manifest.id, def.webview, def.label)
        const release = attachContextPanelWebviewRpc(manifest.id, def.webview, {
          hasPermission: options.hasPermission,
        })
        declared.add(manifest.id, release)
      } else {
        if (!def.entry || !def.export) {
          throw new Error("React context panels require both entry and export")
        }
        const entry = resolvePluginPath(installRoot, def.entry)
        const importedModule = await importer(entry)
        const moduleExport = importedModule[def.export]
        assertPluginComponent(moduleExport, `entry "${def.entry}" export "${def.export}"`)
        exported = moduleExport as ComponentType<ContextPanelRenderProps>
        // A named export that is declared but missing is a manifest bug, not a
        // reason to drop the whole panel — but it must not be swallowed either,
        // or the author sees a panel that silently never fires its hook.
        const optionalExport = (name: string | undefined, field: string) => {
          if (!name) return undefined
          const value = importedModule[name]
          if (typeof value !== "function") {
            throw new Error(`entry "${def.entry}" has no "${field}" export named "${name}"`)
          }
          return value
        }
        onFirstActivate = optionalExport(def.onFirstActivateExport, "onFirstActivate") as
          ContextPanelDefinition["onFirstActivate"] | undefined
        onRestore = optionalExport(def.onRestoreExport, "onRestore") as
          ContextPanelDefinition["onRestore"] | undefined
        getBadge = optionalExport(def.getBadgeExport, "getBadge") as
          ContextPanelDefinition["getBadge"] | undefined
      }
      const permissions = requiredPermissions(manifest, index)
      if (getBadge) markPluginSynchronousCallback(getBadge, undefined)
      if (onRestore) markPluginSynchronousCallback(onRestore, undefined)
      const unregister = contextPanelRegistry.register({
        id: `${manifest.id}:${def.id}`,
        activity: def.activity,
        labelKey: def.labelKey,
        label: def.label,
        icon: resolveContextPanelIcon(def.icon),
        order: def.order,
        appliesTo: (resource) => def.resourceKinds.includes(resource.kind),
        requiredCapabilities: def.requiredCapabilities,
        // Declared for diagnostics; the gate is the closure below, which is the
        // only form that can see *this* plugin's grants.
        requiredPermissions: permissions,
        hasRequiredPermissions: () =>
          permissions.every((permission) => options.hasPermission(permission)),
        getBadge,
        // A chat panel renders a conversation, so the scope is not the
        // author's to decline: without it the panel mounts with no session and
        // renders an empty pane. Every other kind keeps the manifest's answer.
        requiresChatScope: def.kind === "chat" ? true : def.requiresChatScope,
        // The process belongs to the conversation. An artifact in front of it
        // changes nothing.
        scope: def.kind === "process" ? "session" : undefined,
        preferredMode: def.preferredMode,
        retention: def.retention ?? "stateful",
        renderer: markPluginSynchronousRenderer(manifest.id, exported),
        onFirstActivate,
        onRestore,
        pluginId: manifest.id,
      })
      declared.add(manifest.id, unregister)
      registered += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push({ pluginId: manifest.id, panelId: def.id, message })
      recordPluginPointDiagnostic(manifest.id, {
        code: "plugin.silent-failure",
        severity: "error",
        pointKind: "runtime",
        pointId: `context-panel:${def.id}`,
        message: `Context panel "${def.id}" was not registered: ${message}`,
        hint: "Check the panel declaration, export, and resource permissions.",
      })
      loggers.manager.error(
        `[context-panels-bridge] failed to register ${manifest.id} panel "${def.id}"`,
        error
      )
    }
  }

  return { registered, errors }
}

export function unregisterContextPanelsForPlugin(pluginId: string): void {
  declared.endAll(pluginId)
  contextPanelRegistry.unregisterPlugin(pluginId)
}
