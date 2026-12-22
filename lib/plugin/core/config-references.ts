/**
 * What a plugin's saved config holds, and what the plugin reads.
 *
 * A saved config value is one of three things:
 *
 *   - a literal, read as it is;
 *   - `$KEYCHAIN` on a `secret: true` field: the secret lives in the OS
 *     keychain (desktop), keyed by account, plugin and field. The saved config,
 *     and everything that copies it (the Dexie row, sync, backups, cogsets,
 *     cogpacks, the runtime store's localStorage snapshot), only ever holds
 *     the stand-in;
 *   - `$ENV:NAME`: an environment variable of the desktop process. It resolves
 *     only where the person typed it (the path and name are recorded in
 *     `PluginRow.userOverrides.envReferences` by the settings save), never
 *     from a manifest default, a value the plugin wrote itself or an imported
 *     config, so a plugin cannot pick which variables it reads. Anywhere else
 *     the string stays a literal.
 *
 * The plugin reads the resolved form (`resolvePluginRuntimeConfig`), which is
 * built synchronously from two in-memory caches: keychain values and
 * environment values. Neither is persisted. The manager fills both before a
 * plugin activates (`primePluginConfigReferences`), and every save through
 * `applyPluginConfig` keeps the keychain cache current
 * (`stagePluginConfigSecrets`).
 *
 * Builds without a keychain (web, mobile, the CLI) keep secrets in the saved
 * config as before, and report `getPluginSecretStorage() === "config"` so the
 * settings UI can say so. Environment references resolve on the desktop and in
 * the CLI, never in a browser, on a phone or on a headless multi-user Host,
 * whose environment belongs to the operator.
 */

import { invoke } from "@tauri-apps/api/core"

import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import { clearSecret, getSecret, setSecret } from "@/lib/keyring"
import { isCliHost, isTauri } from "@/lib/platform/detect"

import { PLUGIN_CONFIG_KEYCHAIN_REFERENCE, parsePluginConfigEnvReference } from "./basic-validation"
import { computeConfigDefaults } from "./config-defaults"
import { listSecretConfigFields } from "./config-secrets"
import { loggers } from "./logger"
import { PluginSettingsError } from "./plugin-settings-error"
import { getCachedPluginUserOverrides } from "./plugin-user-overrides"

export { PLUGIN_CONFIG_KEYCHAIN_REFERENCE, parsePluginConfigEnvReference }

// =============================================================================
// Where secrets live
// =============================================================================

/** Where this runtime keeps `secret: true` config values. */
export type PluginSecretStorage = "keychain" | "config"

/** `keychain` on the desktop; `config` (the saved config itself) everywhere else. */
export function getPluginSecretStorage(): PluginSecretStorage {
  return isTauri() ? "keychain" : "config"
}

/** Whether this runtime can resolve `$ENV:NAME` references at all. */
export function canResolvePluginConfigEnvironment(): boolean {
  return envReader.supported()
}

// =============================================================================
// Paths
// =============================================================================

/** Keys from the top level down. A plain string names one top-level key. */
export type PluginConfigPath = readonly string[]

/**
 * Normalize a path argument, or null when it names nothing. A string is a
 * single top-level key and is never split: VS Code-style configs use dotted
 * top-level keys (`server.url`).
 */
export function toPluginConfigPath(path: string | PluginConfigPath): string[] | null {
  const keys = typeof path === "string" ? [path] : [...path]
  if (keys.length === 0) return null
  return keys.every((key) => typeof key === "string" && key.length > 0) ? keys : null
}

function pathKey(path: PluginConfigPath): string {
  return JSON.stringify(path)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** The value at `path`, or undefined when a step is missing or not an object. */
export function getPluginConfigValueAt(
  config: Record<string, unknown> | undefined,
  path: PluginConfigPath
): unknown {
  let value: unknown = config
  for (const key of path) {
    if (!isPlainObject(value) || !Object.hasOwn(value, key)) return undefined
    value = value[key]
  }
  return value
}

/**
 * A copy of `config` with `path` set to `value`, or removed when `value` is
 * undefined. Missing intermediate objects are created on a set; removing a
 * key leaves its now-empty parent in place, as an explicit `{}`.
 */
export function setPluginConfigValueAt(
  config: Record<string, unknown> | undefined,
  path: PluginConfigPath,
  value: unknown
): Record<string, unknown> {
  const [head, ...rest] = path
  const base: Record<string, unknown> = { ...(config ?? {}) }
  if (rest.length === 0) {
    if (value === undefined) delete base[head]
    else base[head] = value
    return base
  }
  const child = base[head]
  if (!isPlainObject(child)) {
    if (value === undefined) return base
    base[head] = setPluginConfigValueAt({}, rest, value)
    return base
  }
  base[head] = setPluginConfigValueAt(child, rest, value)
  return base
}

/**
 * The manifest's default at `path`: `defaultConfig` first, then the schema's
 * `default`, the same precedence the enable-time seeding uses, including a
 * nested property's own `default`.
 */
export function getManifestConfigDefaultAt(
  manifest: unknown,
  path: PluginConfigPath
): { found: true; value: unknown } | { found: false } {
  const record = isPlainObject(manifest) ? manifest : {}
  const schema = isPlainObject(record.configSchema) ? record.configSchema : undefined
  const seeded: Record<string, unknown> = {
    ...computeConfigDefaults(schema as never),
    ...(isPlainObject(record.defaultConfig) ? record.defaultConfig : {}),
  }
  let value: unknown = seeded
  let found = true
  for (const key of path) {
    if (!isPlainObject(value) || !Object.hasOwn(value, key)) {
      found = false
      break
    }
    value = value[key]
  }
  if (found) return { found: true, value }
  let property: unknown = isPlainObject(schema?.properties) ? schema.properties[path[0]] : undefined
  for (const key of path.slice(1)) {
    property =
      isPlainObject(property) && isPlainObject(property.properties)
        ? property.properties[key]
        : undefined
  }
  if (isPlainObject(property) && Object.hasOwn(property, "default")) {
    return { found: true, value: property.default }
  }
  return { found: false }
}

// =============================================================================
// Environment references
// =============================================================================

/** One `$ENV:NAME` reference at a config path. */
export interface PluginConfigEnvReference {
  path: string[]
  name: string
}

/**
 * Every `$ENV:NAME` string in `config` at an object path (arrays are values,
 * not containers of references), except one that equals the manifest's own
 * default at that path: a plugin must not get to read a variable by shipping
 * it as a default, even when the person saves the form unchanged.
 */
export function collectPluginConfigEnvReferences(
  config: Record<string, unknown> | undefined,
  manifest: unknown
): PluginConfigEnvReference[] {
  const out: PluginConfigEnvReference[] = []
  const walk = (value: unknown, path: string[]) => {
    if (typeof value === "string") {
      const name = parsePluginConfigEnvReference(value)
      if (name === null) return
      const fallback = getManifestConfigDefaultAt(manifest, path)
      if (fallback.found && fallback.value === value) return
      out.push({ path, name })
      return
    }
    if (!isPlainObject(value)) return
    for (const [key, child] of Object.entries(value)) walk(child, [...path, key])
  }
  if (config) for (const [key, value] of Object.entries(config)) walk(value, [key])
  return out
}

/**
 * Did the person type `$ENV:name` at `path` in this plugin's settings? A path
 * can hold several approved names (the global config and a workspace's
 * cogset may reference different variables there).
 */
export function isPluginConfigEnvReferenceApproved(
  pluginId: string,
  path: PluginConfigPath,
  name: string
): boolean {
  const key = pathKey(path)
  return (
    getCachedPluginUserOverrides(pluginId).envReferences?.some(
      (reference) => reference.name === name && pathKey(reference.path) === key
    ) ?? false
  )
}

/** Reads the desktop process's environment. Injectable for tests. */
export interface PluginConfigEnvReader {
  /** Whether this runtime may read the desktop environment at all. */
  supported(): boolean
  /** Each name's value, or null when unset. Throws when the read failed. */
  read(names: readonly string[]): Promise<Record<string, string | null>>
}

/**
 * The desktop command that reads environment variables of the app process.
 * Input `{ names: string[] }`, output `{ [name]: string | null }`.
 */
export const PLUGIN_CONFIG_ENV_COMMAND = "plugin_config_read_env"

const defaultEnvReader: PluginConfigEnvReader = {
  supported: () => isTauri() || isCliHost(),
  read: async (names) => {
    if (isCliHost()) {
      return Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]))
    }
    if (isTauri()) {
      const result = await invoke<Record<string, string | null>>(PLUGIN_CONFIG_ENV_COMMAND, {
        names: [...names],
      })
      return Object.fromEntries(
        names.map((name) => {
          const value = result?.[name]
          return [name, typeof value === "string" ? value : null]
        })
      )
    }
    throw new Error("This runtime cannot read the desktop environment")
  },
}

let envReader: PluginConfigEnvReader = defaultEnvReader

type EnvEntry = { state: "set"; value: string } | { state: "unset" } | { state: "unavailable" }

const envCache = new Map<string, EnvEntry>()

/**
 * Read `names` into the environment cache. A variable set to the empty string
 * counts as unset: an empty credential or endpoint is not a value. A failed
 * read marks the names unavailable (reported, and retried on the next call).
 */
export async function refreshPluginConfigEnvironment(
  names: readonly string[],
  options: { force?: boolean } = {}
): Promise<void> {
  if (!envReader.supported()) return
  const wanted = [...new Set(names)].filter(
    (name) => options.force || envCache.get(name)?.state !== "set"
  )
  if (wanted.length === 0) return
  let values: Record<string, string | null>
  try {
    values = await envReader.read(wanted)
  } catch (error) {
    loggers.manager.warn("[plugin-config] environment read failed", {
      names: wanted,
      error: error instanceof Error ? error.message : String(error),
    })
    for (const name of wanted) envCache.set(name, { state: "unavailable" })
    bump()
    return
  }
  for (const name of wanted) {
    const value = values[name]
    envCache.set(name, value ? { state: "set", value } : { state: "unset" })
  }
  bump()
}

// =============================================================================
// Keychain secrets
// =============================================================================

/** Where one secret config field lives in the keychain. */
export interface PluginConfigSecretRef {
  accountId: string
  pluginId: string
  field: string
}

/** The keychain operations secret fields need. Injectable for tests. */
export interface PluginConfigSecretBackend {
  read(ref: PluginConfigSecretRef): Promise<string | null>
  write(ref: PluginConfigSecretRef, value: string): Promise<void>
  remove(ref: PluginConfigSecretRef): Promise<void>
}

export const PLUGIN_CONFIG_KEYCHAIN_NAMESPACE = "plugin-config"

function keyringRef(ref: PluginConfigSecretRef) {
  // Plugin and account ids contain no ':', so the field (which may) is
  // recovered unambiguously after the second separator.
  return {
    namespace: PLUGIN_CONFIG_KEYCHAIN_NAMESPACE,
    key: `${ref.accountId}:${ref.pluginId}:${ref.field}`,
  }
}

const keyringBackend: PluginConfigSecretBackend = {
  read: (ref) => getSecret(keyringRef(ref), { strict: true }),
  write: (ref, value) => setSecret(keyringRef(ref), value),
  remove: (ref) => clearSecret(keyringRef(ref), { strict: true }),
}

let secretBackend: PluginConfigSecretBackend = keyringBackend

type SecretEntry = { state: "set"; value: string } | { state: "missing" } | { state: "unavailable" }

const secretCache = new Map<string, SecretEntry>()

function secretRef(pluginId: string, field: string): PluginConfigSecretRef {
  return { accountId: getActiveAccountId(), pluginId, field }
}

function secretCacheKey(ref: PluginConfigSecretRef): string {
  return `${ref.accountId}\u0000${ref.pluginId}\u0000${ref.field}`
}

async function readSecretInto(ref: PluginConfigSecretRef): Promise<SecretEntry> {
  let entry: SecretEntry
  try {
    const value = await secretBackend.read(ref)
    entry = value ? { state: "set", value } : { state: "missing" }
  } catch (error) {
    loggers.manager.warn(`[plugin:${ref.pluginId}] keychain read failed for "${ref.field}"`, {
      error: error instanceof Error ? error.message : String(error),
    })
    entry = { state: "unavailable" }
  }
  secretCache.set(secretCacheKey(ref), entry)
  return entry
}

function storeUnavailable(pluginId: string, field: string, cause: unknown): PluginSettingsError {
  return new PluginSettingsError(
    "secret-store-unavailable",
    pluginId,
    `The keychain could not store the secret "${field}" of plugin ${pluginId}`,
    { details: { field }, cause }
  )
}

/** Keychain changes made for one config save that has not landed yet. */
export interface StagedPluginConfigSecrets {
  /** The config to save: `$KEYCHAIN` in place of every secret it now holds. */
  config: Record<string, unknown>
  /** The config was saved: the plugin's reads resolve to the new secrets from here on. */
  commit(): void
  /** The save failed: put the previous secrets back in the keychain. */
  rollback(): Promise<void>
}

/**
 * The write half of `applyPluginConfig`: move each secret field's value into
 * the keychain and return the config to save, which holds `$KEYCHAIN` in its
 * place. A `$KEYCHAIN` value means "keep what is stored". An `$ENV:` reference,
 * an empty string or an absent field removes the keychain copy (an empty
 * string is also dropped from the config), so no secret is ever stored twice.
 *
 * The keychain cannot join the database transaction the config lands in, so
 * each entry's previous value is read first and the caller settles the change
 * with `commit` or `rollback`. A keychain that refuses any step undoes the
 * earlier ones and throws `secret-store-unavailable`. Until `commit` the
 * running plugin keeps reading the previous secrets. Identity where secrets
 * stay in the config.
 */
export async function stagePluginConfigSecrets(
  pluginId: string,
  manifest: unknown,
  config: Record<string, unknown>
): Promise<StagedPluginConfigSecrets> {
  const fields = getPluginSecretStorage() === "keychain" ? listSecretConfigFields(manifest) : []
  const next: Record<string, unknown> = { ...config }
  const changes: Array<{
    ref: PluginConfigSecretRef
    value: string | null
    previous: string | null
  }> = []
  let changed = false

  const rollback = async () => {
    for (const { ref, previous } of changes.splice(0).reverse()) {
      try {
        if (previous === null) await secretBackend.remove(ref)
        else await secretBackend.write(ref, previous)
      } catch (error) {
        // What the entry holds is unknown now, so a cached value must not
        // stand in for it: the next read asks the keychain again.
        secretCache.delete(secretCacheKey(ref))
        loggers.manager.error(`[plugin:${pluginId}] keychain rollback of "${ref.field}" failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  for (const field of fields) {
    const value = config[field]
    if (value === PLUGIN_CONFIG_KEYCHAIN_REFERENCE) continue
    if (value !== undefined && typeof value !== "string") continue
    const ref = secretRef(pluginId, field)
    const secret = value && !parsePluginConfigEnvReference(value) ? value : null
    if (secret !== null) next[field] = PLUGIN_CONFIG_KEYCHAIN_REFERENCE
    else if (value === "") delete next[field]
    if (secret !== null || value === "") changed = true
    if (secret === null && secretCache.get(secretCacheKey(ref))?.state === "missing") continue
    try {
      const previous = (await secretBackend.read(ref)) || null
      // Recorded before the call: a write that reports failure may have landed.
      changes.push({ ref, value: secret, previous })
      if (secret === null) await secretBackend.remove(ref)
      else await secretBackend.write(ref, secret)
    } catch (error) {
      await rollback()
      throw storeUnavailable(pluginId, field, error)
    }
  }

  return {
    config: changed ? next : config,
    commit: () => {
      if (changes.length === 0) return
      for (const { ref, value } of changes.splice(0)) {
        secretCache.set(
          secretCacheKey(ref),
          value === null ? { state: "missing" } : { state: "set", value }
        )
      }
      bump()
    },
    rollback,
  }
}

/** {@link stagePluginConfigSecrets} for a config whose save is not awaited here. */
export async function externalizePluginConfigSecrets(
  pluginId: string,
  manifest: unknown,
  config: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const staged = await stagePluginConfigSecrets(pluginId, manifest, config)
  staged.commit()
  return staged.config
}

/**
 * Move secrets an older build (or a path that bypassed `applyPluginConfig`)
 * left in the saved config into the keychain, and bring back the value of a
 * field a plugin update stopped declaring secret. Returns the config to save
 * and whether it changed; a keychain failure leaves that field as it was, to
 * be retried next time, rather than losing it.
 */
export async function migratePluginConfigSecrets(
  pluginId: string,
  manifest: unknown,
  stored: Record<string, unknown> | undefined
): Promise<{ config: Record<string, unknown>; changed: boolean }> {
  const config: Record<string, unknown> = { ...(stored ?? {}) }
  if (getPluginSecretStorage() !== "keychain") return { config, changed: false }
  const secrets = new Set(listSecretConfigFields(manifest))
  let changed = false
  for (const [field, value] of Object.entries(config)) {
    const ref = secretRef(pluginId, field)
    if (secrets.has(field)) {
      if (
        typeof value !== "string" ||
        value.length === 0 ||
        value === PLUGIN_CONFIG_KEYCHAIN_REFERENCE ||
        parsePluginConfigEnvReference(value)
      ) {
        continue
      }
      try {
        await secretBackend.write(ref, value)
      } catch (error) {
        loggers.manager.warn(`[plugin:${pluginId}] keychain migration of "${field}" failed`, {
          error: error instanceof Error ? error.message : String(error),
        })
        continue
      }
      secretCache.set(secretCacheKey(ref), { state: "set", value })
      config[field] = PLUGIN_CONFIG_KEYCHAIN_REFERENCE
      changed = true
      continue
    }
    if (value !== PLUGIN_CONFIG_KEYCHAIN_REFERENCE) continue
    const entry = await readSecretInto(ref)
    if (entry.state !== "set") continue
    try {
      await secretBackend.remove(ref)
    } catch (error) {
      loggers.manager.warn(`[plugin:${pluginId}] keychain cleanup of "${field}" failed`, {
        error: error instanceof Error ? error.message : String(error),
      })
      continue
    }
    secretCache.set(secretCacheKey(ref), { state: "missing" })
    config[field] = entry.value
    changed = true
  }
  if (changed) bump()
  return { config, changed }
}

/**
 * The row could not take the config {@link migratePluginConfigSecrets} built:
 * put back the keychain entries it emptied, since `before` still points there.
 */
export async function undoPluginConfigMigration(
  pluginId: string,
  before: Record<string, unknown>,
  after: Record<string, unknown>
): Promise<void> {
  for (const [field, value] of Object.entries(after)) {
    if (before[field] !== PLUGIN_CONFIG_KEYCHAIN_REFERENCE || typeof value !== "string") continue
    if (value === PLUGIN_CONFIG_KEYCHAIN_REFERENCE) continue
    const ref = secretRef(pluginId, field)
    await secretBackend.write(ref, value)
    secretCache.set(secretCacheKey(ref), { state: "set", value })
  }
}

/**
 * Fill the caches a plugin's config resolves from: the keychain value of each
 * secret field that holds `$KEYCHAIN`, and every environment variable the
 * person referenced in this plugin's config (all of them, not only those in
 * the current config, since a workspace switch can apply another set).
 * Call after the plugin's overrides are loaded.
 */
export async function primePluginConfigReferences(
  pluginId: string,
  manifest: unknown,
  stored: Record<string, unknown> | undefined
): Promise<void> {
  if (getPluginSecretStorage() === "keychain") {
    for (const field of listSecretConfigFields(manifest)) {
      if (stored?.[field] === PLUGIN_CONFIG_KEYCHAIN_REFERENCE) {
        await readSecretInto(secretRef(pluginId, field))
      }
    }
  }
  const names = (getCachedPluginUserOverrides(pluginId).envReferences ?? []).map(
    (reference) => reference.name
  )
  await refreshPluginConfigEnvironment(names)
  bump()
}

/**
 * Delete every keychain entry the plugin's config owns (uninstall). Covers the
 * manifest's secret fields and any other field this process saw stored.
 * Best effort per field; failures are reported.
 */
export async function clearPluginConfigSecrets(pluginId: string, manifest: unknown): Promise<void> {
  const accountId = getActiveAccountId()
  const fields = new Set(listSecretConfigFields(manifest))
  for (const key of secretCache.keys()) {
    const [account, plugin, field] = key.split("\u0000")
    if (account === accountId && plugin === pluginId) fields.add(field)
  }
  for (const field of fields) {
    const ref = { accountId, pluginId, field }
    try {
      await secretBackend.remove(ref)
    } catch (error) {
      loggers.manager.warn(`[plugin:${pluginId}] keychain purge of "${field}" failed`, {
        error: error instanceof Error ? error.message : String(error),
      })
    }
    secretCache.delete(secretCacheKey(ref))
  }
  bump()
}

/**
 * The real value of a secret field for a check the person asked for (the
 * config test), read from the cache or, failing that, the keychain.
 * Null when nothing is stored or the keychain is unavailable.
 */
export async function readPluginConfigSecret(
  pluginId: string,
  field: string
): Promise<string | null> {
  const ref = secretRef(pluginId, field)
  const cached = secretCache.get(secretCacheKey(ref))
  const entry = cached?.state === "set" ? cached : await readSecretInto(ref)
  return entry.state === "set" ? entry.value : null
}

/**
 * Resolve an UNSAVED config for a check the person asked for (the config
 * test). Secrets left as `$KEYCHAIN` are read back from the keychain. An
 * `$ENV:` reference resolves when the person already typed it there (it is
 * approved) or typed it now (it differs from the saved value at that path);
 * one equal to the manifest default never does, and an unchanged one a
 * plugin wrote stays literal. Paths that should have resolved but could not
 * are listed in `unresolved`, and left out of the config.
 */
export async function resolvePluginConfigCandidate(
  pluginId: string,
  manifest: unknown,
  candidate: Record<string, unknown>,
  saved: Record<string, unknown> | undefined
): Promise<{ config: Record<string, unknown>; unresolved: string[][] }> {
  let config: Record<string, unknown> = { ...candidate }
  const unresolved: string[][] = []
  for (const field of listSecretConfigFields(manifest)) {
    if (config[field] !== PLUGIN_CONFIG_KEYCHAIN_REFERENCE) continue
    const value =
      getPluginSecretStorage() === "keychain" ? await readPluginConfigSecret(pluginId, field) : null
    if (value === null) {
      delete config[field]
      unresolved.push([field])
    } else {
      config[field] = value
    }
  }
  const references = collectPluginConfigEnvReferences(candidate, manifest).filter(
    (reference) =>
      isPluginConfigEnvReferenceApproved(pluginId, reference.path, reference.name) ||
      getPluginConfigValueAt(saved, reference.path) !== `$ENV:${reference.name}`
  )
  await refreshPluginConfigEnvironment(references.map((reference) => reference.name))
  for (const reference of references) {
    const entry = envReader.supported() ? envCache.get(reference.name) : undefined
    if (entry?.state === "set") {
      config = setPluginConfigValueAt(config, reference.path, entry.value)
    } else {
      config = setPluginConfigValueAt(config, reference.path, undefined)
      unresolved.push(reference.path)
    }
  }
  return { config, unresolved }
}

// =============================================================================
// Resolution
// =============================================================================

const OMIT = Symbol("omit")

interface ResolveContext {
  pluginId: string
  accountId: string
  secrets: Set<string>
  keychain: boolean
}

function resolveValue(value: unknown, path: string[], ctx: ResolveContext): unknown {
  if (typeof value === "string") {
    if (
      path.length === 1 &&
      ctx.secrets.has(path[0]) &&
      value === PLUGIN_CONFIG_KEYCHAIN_REFERENCE
    ) {
      if (!ctx.keychain) return OMIT
      const entry = secretCache.get(
        secretCacheKey({ accountId: ctx.accountId, pluginId: ctx.pluginId, field: path[0] })
      )
      return entry?.state === "set" ? entry.value : OMIT
    }
    const name = parsePluginConfigEnvReference(value)
    if (name === null || !isPluginConfigEnvReferenceApproved(ctx.pluginId, path, name)) return value
    const entry = envReader.supported() ? envCache.get(name) : undefined
    return entry?.state === "set" ? entry.value : OMIT
  }
  if (!isPlainObject(value)) return value
  let copy: Record<string, unknown> | undefined
  for (const [key, child] of Object.entries(value)) {
    const resolved = resolveValue(child, [...path, key], ctx)
    if (resolved === child) continue
    copy ??= { ...value }
    if (resolved === OMIT) delete copy[key]
    else copy[key] = resolved
  }
  return copy ?? value
}

/**
 * The config the plugin reads: keychain stand-ins replaced by their secrets,
 * the person's `$ENV:` references by their values. A reference that cannot
 * resolve (nothing in the keychain, an unset variable, a runtime that cannot
 * read either) leaves the field out, so the plugin sees "not configured"
 * rather than a stand-in it might send as a credential. Returns the stored
 * object itself when nothing needed resolving. Synchronous, from the caches.
 */
export function resolvePluginRuntimeConfig(
  pluginId: string,
  manifest: unknown,
  stored: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!stored) return {}
  const ctx: ResolveContext = {
    pluginId,
    accountId: getActiveAccountId(),
    secrets: new Set(listSecretConfigFields(manifest)),
    keychain: getPluginSecretStorage() === "keychain",
  }
  const resolved = resolveValue(stored, [], ctx)
  return resolved as Record<string, unknown>
}

// =============================================================================
// Describing a value for the settings UI
// =============================================================================

/** Why a reference did not resolve. */
export type PluginConfigUnresolvedReason =
  /** Not read yet; the plugin has not loaded since the app started. */
  | "pending"
  /** The keychain holds nothing for this field. */
  | "missing"
  /** The keychain or the environment could not be read. */
  | "unavailable"
  /** The variable is not set (or is empty). */
  | "unset"
  /** This runtime cannot read environment variables (web, mobile, Host). */
  | "unsupported"
  /** The reference was not typed by the person (a default or a plugin write). */
  | "not-approved"

export interface PluginConfigValueDescription {
  kind: "literal" | "env" | "keychain"
  /** The variable name, for `kind: "env"`. */
  envName?: string
  /** Whether the plugin currently reads a real value here. */
  resolved: boolean
  /** Set when `resolved` is false. */
  reason?: PluginConfigUnresolvedReason
}

/**
 * What a saved value at `at.path` stands for, without ever returning a secret
 * or an environment value. `kind: "keychain"` is reported for the stand-in
 * (it only occurs on secret fields).
 */
export function describeConfigValue(
  value: unknown,
  at: { pluginId: string; path: string | PluginConfigPath }
): PluginConfigValueDescription {
  const path = toPluginConfigPath(at.path) ?? []
  if (value === PLUGIN_CONFIG_KEYCHAIN_REFERENCE && path.length === 1) {
    if (getPluginSecretStorage() !== "keychain") {
      return { kind: "keychain", resolved: false, reason: "unavailable" }
    }
    const entry = secretCache.get(secretCacheKey(secretRef(at.pluginId, path[0])))
    if (entry?.state === "set") return { kind: "keychain", resolved: true }
    return { kind: "keychain", resolved: false, reason: entry ? entry.state : "pending" }
  }
  const envName = parsePluginConfigEnvReference(value)
  if (envName === null) return { kind: "literal", resolved: true }
  if (!envReader.supported()) {
    return { kind: "env", envName, resolved: false, reason: "unsupported" }
  }
  if (!isPluginConfigEnvReferenceApproved(at.pluginId, path, envName)) {
    return { kind: "env", envName, resolved: false, reason: "not-approved" }
  }
  const entry = envCache.get(envName)
  if (entry?.state === "set") return { kind: "env", envName, resolved: true }
  return { kind: "env", envName, resolved: false, reason: entry ? entry.state : "pending" }
}

// =============================================================================
// Change notification (UI)
// =============================================================================

let version = 0
const listeners = new Set<() => void>()

function bump(): void {
  version += 1
  for (const listener of listeners) {
    try {
      listener()
    } catch (error) {
      console.warn("plugin config reference listener threw", error)
    }
  }
}

/** Hear any change to what references resolve to. Returns the unsubscribe. */
export function subscribePluginConfigReferences(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Increments on every change; a `useSyncExternalStore` snapshot. */
export function getPluginConfigReferencesVersion(): number {
  return version
}

// =============================================================================
// Test seams
// =============================================================================

/** Test-only: swap the keychain and environment backends (null restores). */
export function __setPluginConfigReferenceBackendsForTesting(backends: {
  secrets?: PluginConfigSecretBackend | null
  env?: PluginConfigEnvReader | null
}): void {
  if (backends.secrets !== undefined) secretBackend = backends.secrets ?? keyringBackend
  if (backends.env !== undefined) envReader = backends.env ?? defaultEnvReader
}

/** Test-only: drop both caches and every listener. */
export function __resetPluginConfigReferencesForTesting(): void {
  secretCache.clear()
  envCache.clear()
  listeners.clear()
  version = 0
  secretBackend = keyringBackend
  envReader = defaultEnvReader
}
