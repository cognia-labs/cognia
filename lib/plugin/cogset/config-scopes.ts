/**
 * A plugin's configuration in its two scopes (ADR-0209), for the settings
 * page's Configure tab. Nothing here renders.
 *
 * - **Global** is the plugin's own saved config (the Dexie row). While a
 *   cogset the plugin belongs to is applied, a global save is also recorded
 *   on that cogset by the write-through (ADR-0209 §3), as any other config
 *   change is; `writesThroughTo` names it so the UI can say so.
 * - **Workspace** is the member config of the cogset bound to the active
 *   workspace (`Project.pluginCogsetId`): what the plugin gets whenever that
 *   cogset is applied. Saving it edits the cogset; when that cogset is the
 *   applied one the plugin gets the new config at once.
 *
 * Secret fields have no workspace value. They live once, in the global config
 * (the OS keychain on the desktop), whichever scope the form saved them from.
 *
 * `$ENV:NAME` references resolve only where the person typed them. A save
 * records each reference that is new at its path; a reference that was
 * already there and never typed (a plugin's own write, an imported cogset)
 * stays literal until the person approves it explicitly
 * (`approvePluginConfigEnvReference`). Approvals nothing references any more
 * are dropped with every write.
 *
 * A save touches up to three places (the plugin's row, a cogset, the
 * keychain). The first two change in one database transaction and the keychain
 * is put back when that fails, so a rejected save changed nothing.
 */

import { getPlugin, pluginSettingsTransaction } from "@/lib/db/plugins"
import { getCogset, getCogsetState, listCogsets, updateCogset } from "@/lib/db/plugin-cogsets"
import { preparePluginConfig, writePluginConfig } from "@/lib/plugin/core/apply-plugin-config"
import { validatePluginConfig } from "@/lib/plugin/core/basic-validation"
import {
  canResolvePluginConfigEnvironment,
  collectPluginConfigEnvReferences,
  getManifestConfigDefaultAt,
  getPluginConfigValueAt,
  getPluginSecretStorage,
  isPluginConfigEnvReferenceApproved,
  parsePluginConfigEnvReference,
  refreshPluginConfigEnvironment,
  setPluginConfigValueAt,
  toPluginConfigPath,
  type PluginConfigEnvReference,
  type PluginConfigPath,
  type PluginSecretStorage,
} from "@/lib/plugin/core/config-references"
import {
  listSecretConfigFields,
  mergeKeepingSecrets,
  stripSecretConfig,
} from "@/lib/plugin/core/config-secrets"
import { isMirroredPluginClient } from "@/lib/plugin/core/mirrored-client"
import { PluginSettingsError } from "@/lib/plugin/core/plugin-settings-error"
import { storePluginUserOverrides } from "@/lib/plugin/core/plugin-user-overrides"
import { usePluginStore } from "@/stores/plugin-runtime"
import { useProjectStore } from "@/stores/project/project-store"
import type { PluginConfigSchema, PluginManifest } from "@cognia/plugin-contract/types/plugin/index"
import type { CogsetMember, CogsetRow } from "@cognia/plugin-contract/types/plugin/plugin-cogset"

export type PluginConfigScope = "global" | "workspace"

export interface PluginGlobalConfigScope {
  /**
   * The saved config: secret fields hold `$KEYCHAIN` where the keychain keeps
   * them, `$ENV:` references are as typed. Never a resolved value.
   */
  config: Record<string, unknown>
  /** The applied cogset this plugin is a member of; a save here is recorded on it too. */
  writesThroughTo?: string
  /** False on a client that mirrors a host: the host's own settings are what runs. */
  editable: boolean
}

export interface PluginWorkspaceBoundScope {
  projectId: string
  cogsetId: string
  cogsetName: string
  /**
   * Non-secret config the cogset applies. When `inherited`, the cogset has
   * none of its own and leaves the plugin's config alone, so this is the
   * global config it would keep.
   */
  config: Record<string, unknown>
  inherited: boolean
  /** False when the cogset does not include this plugin; saving is refused. */
  member: boolean
  /** The cogset is the one running now; a save reaches the plugin at once. */
  applied: boolean
  /** False on a client that mirrors a host: cogsets are edited on the host. */
  editable: boolean
}

export interface PluginWorkspaceUnboundScope {
  projectId: string
  unbound: true
}

export type PluginWorkspaceConfigScope = PluginWorkspaceBoundScope | PluginWorkspaceUnboundScope

export interface PluginConfigScopes {
  global: PluginGlobalConfigScope
  /** Null when no workspace is active. */
  workspace: PluginWorkspaceConfigScope | null
  /** Top-level fields the manifest declares secret; never part of a workspace config. */
  secretFields: string[]
  /** Where secret fields are kept on this runtime. */
  secretStorage: PluginSecretStorage
  /** Whether `$ENV:NAME` references can resolve on this runtime. */
  environmentReferences: boolean
}

/** True for a workspace scope that names a cogset. */
export function isBoundWorkspaceScope(
  scope: PluginWorkspaceConfigScope | null
): scope is PluginWorkspaceBoundScope {
  return !!scope && !("unbound" in scope)
}

// =============================================================================
// Reading
// =============================================================================

async function requireManifest(pluginId: string): Promise<PluginManifest> {
  const live = usePluginStore.getState().plugins?.[pluginId]?.manifest
  const manifest = live ?? (await getPlugin(pluginId))?.manifest
  if (!manifest) {
    throw new PluginSettingsError("not-installed", pluginId, `Plugin ${pluginId} is not installed`)
  }
  return manifest as PluginManifest
}

interface WorkspaceBinding {
  projectId: string
  cogset: CogsetRow | undefined
}

async function activeWorkspaceBinding(): Promise<WorkspaceBinding | null> {
  const { activeProjectId, projects } = useProjectStore.getState()
  if (!activeProjectId) return null
  const cogsetId = projects.find((project) => project.id === activeProjectId)?.pluginCogsetId
  return { projectId: activeProjectId, cogset: cogsetId ? await getCogset(cogsetId) : undefined }
}

function memberOf(cogset: CogsetRow, pluginId: string): CogsetMember | undefined {
  return cogset.members.find((member) => member.pluginId === pluginId)
}

async function readScopes(
  pluginId: string,
  manifest: PluginManifest,
  global: Record<string, unknown>
): Promise<PluginConfigScopes> {
  const state = await getCogsetState()
  const applied = state.appliedCogsetId ? await getCogset(state.appliedCogsetId) : undefined
  const binding = await activeWorkspaceBinding()
  let workspace: PluginWorkspaceConfigScope | null = null
  if (binding && !binding.cogset) workspace = { projectId: binding.projectId, unbound: true }
  if (binding?.cogset) {
    const member = memberOf(binding.cogset, pluginId)
    workspace = {
      projectId: binding.projectId,
      cogsetId: binding.cogset.id,
      cogsetName: binding.cogset.name,
      config: member?.config
        ? stripSecretConfig(member.config, manifest)
        : stripSecretConfig(global, manifest),
      inherited: !member?.config,
      member: !!member,
      applied: state.appliedCogsetId === binding.cogset.id,
      editable: !isMirroredPluginClient(),
    }
  }
  return {
    global: {
      config: global,
      ...(applied && memberOf(applied, pluginId) ? { writesThroughTo: applied.id } : {}),
      editable: !isMirroredPluginClient(),
    },
    workspace,
    secretFields: listSecretConfigFields(manifest),
    secretStorage: getPluginSecretStorage(),
    environmentReferences: canResolvePluginConfigEnvironment(),
  }
}

/**
 * Both scopes of `pluginId`'s config, as saved. Also makes the global config
 * ready (moves secrets an older build left in clear into the keychain, fills
 * the caches `describeConfigValue` reads). Throws `not-installed`.
 */
export async function getPluginConfigScopes(pluginId: string): Promise<PluginConfigScopes> {
  const manifest = await requireManifest(pluginId)
  const global = await preparePluginConfig(pluginId, manifest)
  return readScopes(pluginId, manifest, global)
}

// =============================================================================
// Environment reference approvals
// =============================================================================

function referenceKey(reference: PluginConfigEnvReference): string {
  return JSON.stringify([reference.path, reference.name])
}

/**
 * References in `next` the person typed now: new at their path compared with
 * what the form showed (`shown`), and not approved yet.
 */
function typedEnvReferences(
  pluginId: string,
  manifest: PluginManifest,
  next: Record<string, unknown>,
  shown: Record<string, unknown>
): PluginConfigEnvReference[] {
  if (!canResolvePluginConfigEnvironment()) return []
  return collectPluginConfigEnvReferences(next, manifest).filter(
    (reference) =>
      getPluginConfigValueAt(shown, reference.path) !== `$ENV:${reference.name}` &&
      !isPluginConfigEnvReferenceApproved(pluginId, reference.path, reference.name)
  )
}

/**
 * Within the transaction of a save: record `typed` as the person's and drop
 * approvals no config of this plugin references any more, neither the global
 * one nor any cogset's member config. Resolves to what makes the change
 * visible once the transaction committed.
 */
async function storeEnvApprovals(
  pluginId: string,
  manifest: PluginManifest,
  typed: readonly PluginConfigEnvReference[]
): Promise<() => void> {
  const row = await getPlugin(pluginId)
  const approved = row?.userOverrides?.envReferences ?? []
  if (approved.length === 0 && typed.length === 0) return () => undefined
  const configs = [
    row?.config,
    ...(await listCogsets()).map((cogset) => memberOf(cogset, pluginId)?.config),
  ]
  const referenced = new Set(
    configs
      .flatMap((config) => collectPluginConfigEnvReferences(config, manifest))
      .map(referenceKey)
  )
  const next = [...approved, ...typed].filter((reference) =>
    referenced.has(referenceKey(reference))
  )
  if (typed.length === 0 && next.length === approved.length) return () => undefined
  const { publish } = await storePluginUserOverrides(pluginId, (current) => ({
    ...current,
    envReferences: next,
  }))
  return publish
}

// =============================================================================
// Writing
// =============================================================================

function assertValid(
  pluginId: string,
  manifest: PluginManifest,
  config: Record<string, unknown>
): void {
  const result = validatePluginConfig(config, manifest.configSchema as PluginConfigSchema)
  if (result.valid) return
  const fields = [...new Set(result.errors.map((error) => error.field))]
  throw new PluginSettingsError(
    "invalid-config",
    pluginId,
    `Config for ${pluginId} is invalid: ${fields.join(", ")}`,
    { details: { fields, errors: result.errors } }
  )
}

/**
 * Refuse a client that mirrors a host. Its rows are pulled copies: a write
 * here would never reach the plugin that runs, and the next sync undoes it.
 */
function requireHost(pluginId: string): void {
  if (isMirroredPluginClient()) {
    throw new PluginSettingsError(
      "mirrored-client",
      pluginId,
      "Plugin settings are edited on the host this client mirrors"
    )
  }
}

/**
 * Which config a write changes. `cogsetId` is the cogset the caller's form
 * shows; without it the active workspace's cogset is meant.
 */
export type PluginConfigTarget = PluginConfigScope | { scope: "workspace"; cogsetId: string }

interface BoundMember {
  cogsetId: string
  /** What the workspace form shows: the member's config, or the inherited global one. */
  shown: Record<string, unknown>
  applied: boolean
}

function notAMember(cogsetId: string, pluginId: string): PluginSettingsError {
  return new PluginSettingsError(
    "not-a-member",
    pluginId,
    `Cogset ${cogsetId} does not include ${pluginId}`
  )
}

async function requireBoundMember(
  pluginId: string,
  manifest: PluginManifest,
  global: Record<string, unknown>,
  target: Exclude<PluginConfigTarget, "global">
): Promise<BoundMember> {
  const cogset =
    target === "workspace"
      ? (await activeWorkspaceBinding())?.cogset
      : await getCogset(target.cogsetId)
  if (!cogset) {
    throw new PluginSettingsError(
      "workspace-unavailable",
      pluginId,
      target === "workspace"
        ? "No workspace with a cogset is active"
        : `Cogset ${target.cogsetId} no longer exists`
    )
  }
  const member = memberOf(cogset, pluginId)
  if (!member) throw notAMember(cogset.id, pluginId)
  const state = await getCogsetState()
  return {
    cogsetId: cogset.id,
    shown: stripSecretConfig(member.config ?? global, manifest),
    applied: state.appliedCogsetId === cogset.id,
  }
}

/** Store `plain` as the member's config; empty means the cogset leaves config alone. */
async function writeMemberConfig(
  cogsetId: string,
  pluginId: string,
  plain: Record<string, unknown>
): Promise<void> {
  // Read again inside the save's transaction: other members may have changed.
  const cogset = await getCogset(cogsetId)
  if (!cogset || !memberOf(cogset, pluginId)) throw notAMember(cogsetId, pluginId)
  await updateCogset(cogsetId, {
    members: cogset.members.map((member) => {
      if (member.pluginId !== pluginId) return member
      const { config: _previous, ...rest } = member
      return Object.keys(plain).length > 0 ? { ...rest, config: plain } : rest
    }),
  })
}

interface ConfigChange {
  /** The plugin's new saved config; absent leaves it (and the running plugin) alone. */
  config?: Record<string, unknown>
  member?: { cogsetId: string; config: Record<string, unknown> }
  /** `$ENV:` references the person typed or approved now. */
  typed?: readonly PluginConfigEnvReference[]
}

/** Store a whole save, or nothing of it. Resolves to the saved global config. */
async function commitConfigChange(
  pluginId: string,
  manifest: PluginManifest,
  global: Record<string, unknown>,
  { config, member, typed = [] }: ConfigChange
): Promise<Record<string, unknown>> {
  let publishApprovals: () => void = () => undefined
  const alongside = async () => {
    if (member) await writeMemberConfig(member.cogsetId, pluginId, member.config)
    publishApprovals = await storeEnvApprovals(pluginId, manifest, typed)
  }
  const committed = async () => {
    publishApprovals()
    await refreshPluginConfigEnvironment(
      typed.map((reference) => reference.name),
      { force: true }
    )
  }
  if (config) return writePluginConfig(pluginId, config, { alongside, committed })
  await pluginSettingsTransaction(alongside)
  await committed()
  return global
}

function pickSecrets(
  config: Record<string, unknown>,
  secrets: readonly string[]
): Record<string, unknown> {
  return Object.fromEntries(
    secrets.filter((key) => Object.hasOwn(config, key)).map((key) => [key, config[key]])
  )
}

function sameValues(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return Object.keys(a).every((key) => a[key] === b[key])
}

/**
 * Save `config` as `pluginId`'s config in `target`, and resolve to both scopes
 * as saved. A rejected save changed nothing.
 *
 * Global: replaces the saved config, secrets included (`$KEYCHAIN` keeps the
 * stored secret, an empty string or an absent field clears it).
 *
 * Workspace: replaces the cogset member's non-secret config. Secret fields
 * present in `config` are saved to the global config (absent ones are left as
 * they are), since a secret has no workspace value. When that cogset is
 * applied, the plugin gets the new config now.
 *
 * Throws `mirrored-client`, `not-installed`, `invalid-config`,
 * `secret-store-unavailable`, and for a workspace `workspace-unavailable` or
 * `not-a-member`.
 */
export async function savePluginConfig(
  pluginId: string,
  target: PluginConfigTarget,
  config: Record<string, unknown>
): Promise<PluginConfigScopes> {
  requireHost(pluginId)
  const manifest = await requireManifest(pluginId)
  const global = await preparePluginConfig(pluginId, manifest)

  if (target === "global") {
    assertValid(pluginId, manifest, config)
    const saved = await commitConfigChange(pluginId, manifest, global, {
      config,
      typed: typedEnvReferences(pluginId, manifest, config, global),
    })
    return readScopes(pluginId, manifest, saved)
  }

  const bound = await requireBoundMember(pluginId, manifest, global, target)
  const secretPatch = pickSecrets(config, listSecretConfigFields(manifest))
  const globalNext = { ...global, ...secretPatch }
  const plain = stripSecretConfig(config, manifest)
  const applied = mergeKeepingSecrets(plain, globalNext, manifest)
  assertValid(pluginId, manifest, applied)
  let globalChange: Record<string, unknown> | undefined
  if (bound.applied && Object.keys(plain).length > 0) globalChange = applied
  else if (!sameValues(secretPatch, global)) globalChange = globalNext
  const saved = await commitConfigChange(pluginId, manifest, global, {
    config: globalChange,
    member: { cogsetId: bound.cogsetId, config: plain },
    // The form shows secrets from the global config, everything else from the member.
    typed: [
      ...typedEnvReferences(pluginId, manifest, plain, bound.shown),
      ...typedEnvReferences(pluginId, manifest, secretPatch, global),
    ],
  })
  return readScopes(pluginId, manifest, saved)
}

function requireField(
  pluginId: string,
  manifest: PluginManifest,
  path: string | PluginConfigPath
): string[] {
  const keys = toPluginConfigPath(path)
  const properties = manifest.configSchema?.properties
  if (!keys || (properties && !Object.hasOwn(properties, keys[0]))) {
    throw new PluginSettingsError(
      "invalid-path",
      pluginId,
      `${JSON.stringify(path)} names no config field of ${pluginId}`
    )
  }
  return keys
}

/**
 * Put one field of `scope` back to the manifest's default (or remove it when
 * the manifest has none), and resolve to both scopes as saved. A secret
 * field is always reset globally, which removes its keychain entry. An
 * approval for a reference the field held goes once nothing else uses it.
 * Throws as {@link savePluginConfig} does, and `invalid-path`.
 */
export async function resetPluginConfigField(
  pluginId: string,
  target: PluginConfigTarget,
  path: string | PluginConfigPath
): Promise<PluginConfigScopes> {
  requireHost(pluginId)
  const manifest = await requireManifest(pluginId)
  const keys = requireField(pluginId, manifest, path)
  const global = await preparePluginConfig(pluginId, manifest)
  const fallback = getManifestConfigDefaultAt(manifest, keys)
  const value = fallback.found ? fallback.value : undefined
  const secret = keys.length === 1 && listSecretConfigFields(manifest).includes(keys[0])

  let change: ConfigChange
  if (target === "global" || secret) {
    change = { config: setPluginConfigValueAt(global, keys, value) }
  } else {
    const bound = await requireBoundMember(pluginId, manifest, global, target)
    const plain = setPluginConfigValueAt(bound.shown, keys, value)
    change = {
      member: { cogsetId: bound.cogsetId, config: plain },
      ...(bound.applied && Object.keys(plain).length > 0
        ? { config: mergeKeepingSecrets(plain, global, manifest) }
        : {}),
    }
  }
  const saved = await commitConfigChange(pluginId, manifest, global, change)
  return readScopes(pluginId, manifest, saved)
}

/**
 * Let the `$ENV:` reference saved at `path` in `scope` resolve: the person
 * confirms a reference they did not type themselves (a plugin wrote it, an
 * imported cogset carried it). Reads the variable and tells the running
 * plugin. Throws `invalid-path` when that value is not a reference (or is the
 * manifest's own default, which never resolves), and
 * `environment-unsupported` where references cannot resolve.
 */
export async function approvePluginConfigEnvReference(
  pluginId: string,
  target: PluginConfigTarget,
  path: string | PluginConfigPath
): Promise<PluginConfigScopes> {
  requireHost(pluginId)
  const manifest = await requireManifest(pluginId)
  const keys = requireField(pluginId, manifest, path)
  if (!canResolvePluginConfigEnvironment()) {
    throw new PluginSettingsError(
      "environment-unsupported",
      pluginId,
      "This runtime cannot read environment variables"
    )
  }
  const global = await preparePluginConfig(pluginId, manifest)
  const source =
    target === "global"
      ? global
      : (await requireBoundMember(pluginId, manifest, global, target)).shown
  const value = getPluginConfigValueAt(source, keys)
  const name = parsePluginConfigEnvReference(value)
  const fallback = getManifestConfigDefaultAt(manifest, keys)
  if (name === null || (fallback.found && fallback.value === value)) {
    throw new PluginSettingsError(
      "invalid-path",
      pluginId,
      `${JSON.stringify(path)} holds no environment reference the person can approve`
    )
  }
  const saved = await commitConfigChange(pluginId, manifest, global, {
    // The running plugin reads the variable from now on when its config holds it.
    ...(getPluginConfigValueAt(global, keys) === value ? { config: global } : {}),
    typed: [{ path: keys, name }],
  })
  return readScopes(pluginId, manifest, saved)
}
