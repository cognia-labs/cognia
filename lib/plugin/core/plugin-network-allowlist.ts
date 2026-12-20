/**
 * The person's view of, and edits to, a plugin's network allowlist.
 *
 * `declared` is what the manifest asks for. The person can take declared
 * domains away (`removed`) and grant domains the manifest does not ask for
 * (`added`, an explicit grant). Both are kept in `userOverrides.network` on
 * the plugin row, and every gate enforces the same merged list
 * (`effectivePluginNetworkAccess` → `applyNetworkAllowlistOverrides`, then
 * `applySecurityPostureToNetworkAccess`): `ctx.network` and promoted host
 * tools read it on every request, and the Rust egress allowlist of a running
 * plugin is re-pushed by the manager as soon as the edit lands or the posture
 * changes. Under `strict` a `*` entry admits nothing; the view reports it in
 * `withheldByPosture` so the editor can say why.
 *
 * Two surfaces fix their list when they start: a webview's CSP is written
 * into its document, and a Node-target plugin's permission scope is given to
 * its process. An edit reaches them at the plugin's next load, and
 * `updatePluginNetworkAllowlist` reports `reloadRequired` when the running
 * plugin has either, so the settings page can offer the reload.
 */

import { getPlugin } from "@/lib/db/plugins"
import { getWebviewSnapshot } from "@/lib/plugin/registries/webview-registry"
import {
  applyNetworkAllowlistOverrides,
  applySecurityPostureToNetworkAccess,
  declaredNetworkDomains,
  effectiveNetworkDomains,
  normalizeAllowlistDomain,
  type NetworkAllowlist,
} from "@/lib/plugin/security/network-allowlist"
import { getPluginSecurityPosture } from "@/lib/plugin/security/security-posture"
import type { PluginManifest } from "@cognia/plugin-contract/types/plugin/index"

import { isNodeTargetFrontend } from "./loader"
import { isMirroredPluginClient } from "./mirrored-client"
import { PluginSettingsError } from "./plugin-settings-error"
import {
  getCachedPluginUserOverrides,
  loadPluginUserOverrides,
  writePluginUserOverrides,
} from "./plugin-user-overrides"

export interface PluginNetworkAllowlistView {
  /** Domains the manifest declares, normalized. */
  declared: string[]
  /** Domains the person granted beyond the declaration. */
  added: string[]
  /** Declared domains the person took away. */
  removed: string[]
  /** What the gates enforce: declared − removed + added, under the active posture. */
  effective: string[]
  /**
   * Entries the edits leave that the active posture admits nothing through:
   * `*` under `strict`, empty under `balanced`.
   */
  withheldByPosture: string[]
}

export interface PluginNetworkAllowlistUpdate extends PluginNetworkAllowlistView {
  /**
   * The plugin is running with a surface that fixed its list at load (a
   * webview CSP, a Node process scope); those keep the previous list until
   * the plugin reloads.
   */
  reloadRequired: boolean
}

async function readPlugin(pluginId: string) {
  const row = await getPlugin(pluginId)
  if (!row) {
    throw new PluginSettingsError("not-installed", pluginId, `Plugin ${pluginId} is not installed`)
  }
  return row
}

function viewOf(
  networkAccess: NetworkAllowlist | undefined,
  overrides: { added: string[]; removed: string[] } | undefined
): PluginNetworkAllowlistView {
  const added = overrides?.added ?? []
  const removed = overrides?.removed ?? []
  const edited = applyNetworkAllowlistOverrides(networkAccess, { added, removed })
  const editedDomains = effectiveNetworkDomains(edited)
  const effective = effectiveNetworkDomains(
    applySecurityPostureToNetworkAccess(edited, getPluginSecurityPosture())
  )
  return {
    declared: declaredNetworkDomains(networkAccess),
    added: [...added],
    removed: [...removed],
    effective,
    withheldByPosture: editedDomains.filter((domain) => !effective.includes(domain)),
  }
}

/** The plugin's declared, added, removed and effective domains. */
export async function getPluginNetworkAllowlist(
  pluginId: string
): Promise<PluginNetworkAllowlistView> {
  const row = await readPlugin(pluginId)
  const overrides = await loadPluginUserOverrides(pluginId)
  return viewOf((row.manifest as unknown as PluginManifest).networkAccess, overrides.network)
}

/**
 * Replace the person's edits. `added` entries are normalized
 * (`normalizeAllowlistDomain`: a host name, a URL's host, or `*`); one that
 * is already declared and not removed is dropped as redundant. `removed`
 * entries must be declared domains (compared case-insensitively). Anything else is refused with
 * `invalid-domain`, `details.invalid` / `details.undeclared` naming the
 * entries, and nothing is saved. Host-only.
 */
export async function updatePluginNetworkAllowlist(
  pluginId: string,
  edits: { added: readonly string[]; removed: readonly string[] }
): Promise<PluginNetworkAllowlistUpdate> {
  if (isMirroredPluginClient()) {
    throw new PluginSettingsError(
      "mirrored-client",
      pluginId,
      "Plugin settings are changed on the host this client mirrors"
    )
  }
  const row = await readPlugin(pluginId)
  const manifest = row.manifest as unknown as PluginManifest
  const declared = declaredNetworkDomains(manifest.networkAccess)

  const invalid: string[] = []
  const removed: string[] = []
  const undeclared: string[] = []
  for (const entry of edits.removed) {
    // Compared the way the declaration was normalized, so any declared entry
    // can be taken away, even one a person could not type as an addition.
    const domain = entry.trim() === "*" ? "*" : entry.trim().replace(/^\.+/, "").toLowerCase()
    if (!domain) invalid.push(entry)
    else if (!declared.includes(domain)) undeclared.push(entry)
    else if (!removed.includes(domain)) removed.push(domain)
  }
  const added: string[] = []
  for (const entry of edits.added) {
    const domain = normalizeAllowlistDomain(entry)
    if (domain === null) invalid.push(entry)
    else if (declared.includes(domain) && !removed.includes(domain)) continue
    else if (!added.includes(domain)) added.push(domain)
  }
  if (invalid.length > 0 || undeclared.length > 0) {
    throw new PluginSettingsError(
      "invalid-domain",
      pluginId,
      `Rejected allowlist entries for ${pluginId}`,
      { details: { invalid, undeclared } }
    )
  }
  // A declared domain both taken away and granted is simply left declared.
  const both = new Set(removed.filter((domain) => added.includes(domain)))
  const overrides = await writePluginUserOverrides(pluginId, (current) => ({
    ...current,
    network: {
      added: added.filter((domain) => !both.has(domain)),
      removed: removed.filter((domain) => !both.has(domain)),
    },
  }))

  return {
    ...viewOf(manifest.networkAccess, overrides.network),
    reloadRequired: row.enabled && hasFixedNetworkSurface(pluginId, manifest),
  }
}

/**
 * Whether the plugin has a surface that fixed its allowlist at load: a Node
 * process given its permission scope, or a registered webview whose CSP was
 * written into its document.
 */
export function hasFixedNetworkSurface(pluginId: string, manifest: PluginManifest): boolean {
  return (
    isNodeTargetFrontend(manifest) ||
    getWebviewSnapshot().some((webview) => webview.pluginId === pluginId)
  )
}

/**
 * Whether a posture change leaves this running plugin's fixed surfaces on a
 * stale list, so it should be offered a reload: it has such a surface, and
 * its `allowedDomains` with the person's edits hold a `*` entry, the one
 * thing the posture changes (the webview CSP and the Node scope read
 * `allowedDomains` only). Its native egress allowlist and `ctx.network`
 * follow without a reload.
 */
export function postureChangesFixedNetworkSurface(
  pluginId: string,
  manifest: PluginManifest
): boolean {
  const edited = applyNetworkAllowlistOverrides(
    manifest.networkAccess,
    getCachedPluginUserOverrides(pluginId).network
  )
  const wildcard = edited?.allowedDomains?.some((domain) => domain.trim() === "*") ?? false
  return wildcard && hasFixedNetworkSurface(pluginId, manifest)
}
