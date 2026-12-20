/**
 * `ctx.webview` — imperative sandboxed-webview API (B3).
 *
 * A plugin can create an ad-hoc webview (rendered in a view container's panel)
 * and exchange postMessage traffic with it. HTML is wrapped with a CSP derived
 * from the plugin's `networkAccess` allowlist (same clamp as `ctx.network`),
 * served into an `<iframe sandbox="allow-scripts">` (no `allow-same-origin`).
 *
 * Declarative `manifest.webviews[]` cover the static case; this API is for
 * webviews a plugin opens at runtime. Both share the webview registry, so the
 * container panel renders either identically.
 */

import { nanoid } from "nanoid"
import type {
  PluginWebviewMessage,
  ResolvedPluginWebview,
} from "@cognia/plugin-contract/types/plugin/plugin-webview"
import { wrapWebviewHtml } from "@/lib/plugin/security/webview-csp"
import {
  registerWebview,
  postMessageToWebview,
  onWebviewMessage,
} from "@/lib/plugin/registries/webview-registry"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import type { PluginWebviewAPI } from "@cognia/plugin-contract/lib/plugin/api/webview-api"
export type {
  CreateWebviewInput,
  PluginWebviewAPI,
} from "@cognia/plugin-contract/lib/plugin/api/webview-api"

/** `manifest.networkAccess` subset the CSP builder needs. */
interface NetworkAccess {
  allowedDomains?: string[]
}

/**
 * `readNetworkAccess` is read at each `create`, so a webview made after the
 * person edited the plugin's allowlist gets the edited list in its CSP. A
 * webview already open keeps the CSP it was created with until the plugin
 * reloads (the settings API reports that as `reloadRequired`).
 */
export function createWebviewAPI(
  pluginId: string,
  readNetworkAccess: () => NetworkAccess | undefined
): PluginWebviewAPI {
  const api: PluginWebviewAPI = {
    create(input) {
      const viewId = input.id ?? `wv-${nanoid(8)}`
      const fullId = `${pluginId}:${viewId}`
      const resolved: ResolvedPluginWebview = {
        pluginId,
        viewId,
        containerId: `${pluginId}:${input.containerId}`,
        title: input.title,
        when: input.when,
        surface: "panel",
        srcDoc: wrapWebviewHtml(input.html, {
          allowedDomains: readNetworkAccess()?.allowedDomains,
        }),
      }
      const dispose = registerWebview(resolved)
      return {
        id: fullId,
        postMessage: (data: unknown) => postMessageToWebview(fullId, data),
        onMessage: (listener: (m: PluginWebviewMessage) => void) =>
          onWebviewMessage(fullId, listener),
        dispose,
      }
    },
  }

  return createGuardedAPI(pluginId, api, { create: "extension:ui" }, { consentExempt: ["create"] })
}
