/**
 * Settings-row half of provider secret externalization (ADR-0256).
 *
 * Applies the provider-row split of `@cognia/provider-types/provider-secrets`
 * to the settings singleton: the built-in provider map, the custom provider
 * list, the search provider map (`apiKey` and `apiKeys`), and the legacy
 * top-level `apiKey`. Pure: no storage, no platform.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import {
  joinProviderSecrets,
  splitProviderSecrets,
  type ProviderRowSecrets,
  type ProviderSecretEntry,
} from "@cognia/provider-types/provider-secrets"

/** Credentials carried by one `searchProviders[id]` entry. */
export interface SearchProviderSecrets {
  apiKey?: string
  apiKeys?: string[]
}

/** Every credential of one settings row, keyed by provider. */
export interface SettingsSecretSet {
  /** The legacy top-level `AppSettings.apiKey`. */
  apiKey?: string
  /** Built-in providers, keyed like `AppSettings.providerSettings`. */
  providerSettings: Record<string, ProviderRowSecrets>
  /** Custom providers, keyed by their `id` (`#<index>` for a row without one). */
  customProviders: Record<string, ProviderRowSecrets>
  /** Search providers, keyed like `AppSettings.searchProviders`. */
  searchProviders?: Record<string, SearchProviderSecrets>
  /** Skills marketplace authentication token (`AppSettings.skillsShToken`). */
  skillsShToken?: string
}

type ProviderFields = Pick<
  AppSettings,
  "apiKey" | "providerSettings" | "customProviders" | "searchProviders" | "skillsShToken"
>

export function emptySecretSet(): SettingsSecretSet {
  return { providerSettings: {}, customProviders: {}, searchProviders: {} }
}

export function isEmptySecretSet(set: SettingsSecretSet | null | undefined): boolean {
  if (!set) return true
  return (
    set.apiKey === undefined &&
    set.skillsShToken === undefined &&
    Object.keys(set.providerSettings).length === 0 &&
    Object.keys(set.customProviders).length === 0 &&
    Object.keys(set.searchProviders ?? {}).length === 0
  )
}

function customProviderKey(row: unknown, index: number): string {
  const id = (row as { id?: unknown } | null)?.id
  return typeof id === "string" && id.length > 0 ? id : `#${index}`
}

function splitSearchProviderRow(row: unknown): {
  publicRow: unknown
  secrets: SearchProviderSecrets | null
} {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return { publicRow: row, secrets: null }
  }
  const source = row as Record<string, unknown>
  const out: Record<string, unknown> = { ...source }
  const secrets: SearchProviderSecrets = {}
  let found = false

  if (typeof source.apiKey === "string" && source.apiKey.length > 0) {
    secrets.apiKey = source.apiKey
    out.apiKey = ""
    found = true
  }

  if (Array.isArray(source.apiKeys)) {
    const keys = source.apiKeys.filter((item): item is string => typeof item === "string")
    if (keys.some((item) => item.length > 0)) {
      secrets.apiKeys = [...keys]
      delete out.apiKeys
      found = true
    }
  }

  return { publicRow: out, secrets: found ? secrets : null }
}

function joinSearchProviderRow(row: unknown, secrets: SearchProviderSecrets | undefined): unknown {
  if (!secrets || !row || typeof row !== "object" || Array.isArray(row)) return row
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) }
  if (secrets.apiKey !== undefined) out.apiKey = secrets.apiKey
  if (secrets.apiKeys !== undefined) out.apiKeys = [...secrets.apiKeys]
  return out
}

/**
 * Split a settings row into the row that may be persisted and its credentials.
 * Never mutates the input.
 */
export function splitSettingsSecrets<T extends Partial<ProviderFields>>(
  row: T
): { publicRow: T; secrets: SettingsSecretSet } {
  const secrets = emptySecretSet()
  const out: Record<string, unknown> = { ...row }

  if ("apiKey" in out) {
    if (typeof out.apiKey === "string") secrets.apiKey = out.apiKey
    delete out.apiKey
  }

  if ("skillsShToken" in out) {
    if (typeof out.skillsShToken === "string" && out.skillsShToken.length > 0) {
      secrets.skillsShToken = out.skillsShToken
    }
    delete out.skillsShToken
  }

  const providerSettings = row.providerSettings
  if (providerSettings && typeof providerSettings === "object") {
    const next: Record<string, unknown> = {}
    for (const [id, providerRow] of Object.entries(providerSettings)) {
      const split = splitProviderSecrets(providerRow)
      next[id] = split.publicRow
      if (split.secrets.length > 0) secrets.providerSettings[id] = split.secrets
    }
    out.providerSettings = next
  }

  const customProviders = row.customProviders
  if (Array.isArray(customProviders)) {
    out.customProviders = customProviders.map((providerRow, index) => {
      const split = splitProviderSecrets(providerRow)
      if (split.secrets.length > 0) {
        secrets.customProviders[customProviderKey(providerRow, index)] = split.secrets
      }
      return split.publicRow
    })
  }

  const searchProviders = row.searchProviders
  if (searchProviders && typeof searchProviders === "object") {
    const next: Record<string, unknown> = {}
    const searchSecrets: Record<string, SearchProviderSecrets> = {}
    for (const [id, providerRow] of Object.entries(searchProviders)) {
      const split = splitSearchProviderRow(providerRow)
      next[id] = split.publicRow
      if (split.secrets) searchSecrets[id] = split.secrets
    }
    out.searchProviders = next
    secrets.searchProviders = searchSecrets
  }

  return { publicRow: out as T, secrets }
}

/**
 * Put credentials back into a public settings row. Credentials are joined only
 * into providers the row lists; a record for a provider the row no longer has
 * is ignored (and dropped by the next persist). Never mutates the input.
 */
export function joinSettingsSecrets<T extends Partial<ProviderFields>>(
  row: T,
  secrets: SettingsSecretSet | null | undefined
): T {
  if (!secrets || isEmptySecretSet(secrets)) return row
  const out: Record<string, unknown> = { ...row }

  if (secrets.apiKey !== undefined) out.apiKey = secrets.apiKey
  if (secrets.skillsShToken !== undefined) out.skillsShToken = secrets.skillsShToken

  const providerSettings = row.providerSettings
  if (providerSettings && typeof providerSettings === "object") {
    const next: Record<string, unknown> = {}
    for (const [id, providerRow] of Object.entries(providerSettings)) {
      next[id] = joinProviderSecrets(providerRow, secrets.providerSettings[id])
    }
    out.providerSettings = next
  }

  const customProviders = row.customProviders
  if (Array.isArray(customProviders)) {
    out.customProviders = customProviders.map((providerRow, index) =>
      joinProviderSecrets(
        providerRow,
        secrets.customProviders[customProviderKey(providerRow, index)]
      )
    )
  }

  const searchProviders = row.searchProviders
  if (searchProviders && typeof searchProviders === "object") {
    const searchSecrets = secrets.searchProviders ?? {}
    const next: Record<string, unknown> = {}
    for (const [id, providerRow] of Object.entries(searchProviders)) {
      next[id] = joinSearchProviderRow(providerRow, searchSecrets[id])
    }
    out.searchProviders = next
  }

  return out as T
}

function pathKey(entry: ProviderSecretEntry): string {
  return JSON.stringify(entry.path)
}

function overlayEntries(
  base: ProviderRowSecrets | undefined,
  override: ProviderRowSecrets | undefined
): ProviderRowSecrets {
  if (!override || override.length === 0) return base ?? []
  if (!base || base.length === 0) return override
  const overridden = new Set(override.map(pathKey))
  return [...base.filter((entry) => !overridden.has(pathKey(entry))), ...override]
}

function overlayMap(
  base: Record<string, ProviderRowSecrets>,
  override: Record<string, ProviderRowSecrets>
): Record<string, ProviderRowSecrets> {
  const out: Record<string, ProviderRowSecrets> = { ...base }
  for (const [id, entries] of Object.entries(override)) out[id] = overlayEntries(base[id], entries)
  return out
}

function overlaySearchMap(
  base: Record<string, SearchProviderSecrets> | undefined,
  override: Record<string, SearchProviderSecrets> | undefined
): Record<string, SearchProviderSecrets> {
  const out: Record<string, SearchProviderSecrets> = {}
  for (const [id, entry] of Object.entries(base ?? {})) {
    out[id] = {
      ...(entry.apiKey !== undefined ? { apiKey: entry.apiKey } : {}),
      ...(entry.apiKeys !== undefined ? { apiKeys: [...entry.apiKeys] } : {}),
    }
  }
  for (const [id, entry] of Object.entries(override ?? {})) {
    const existing = out[id] ?? {}
    out[id] = {
      ...existing,
      ...(entry.apiKey !== undefined ? { apiKey: entry.apiKey } : {}),
      ...(entry.apiKeys !== undefined ? { apiKeys: [...entry.apiKeys] } : {}),
    }
  }
  return out
}

/**
 * Overlay `override` on `base`, field by field: a credential `override` holds
 * replaces the same credential in `base`; the rest of `base` is kept.
 */
export function overlaySecretSets(
  base: SettingsSecretSet | null | undefined,
  override: SettingsSecretSet | null | undefined
): SettingsSecretSet {
  const b = base ?? emptySecretSet()
  if (!override) return b
  const out: SettingsSecretSet = {
    providerSettings: overlayMap(b.providerSettings, override.providerSettings),
    customProviders: overlayMap(b.customProviders, override.customProviders),
    searchProviders: overlaySearchMap(b.searchProviders, override.searchProviders),
  }
  const apiKey = override.apiKey ?? b.apiKey
  if (apiKey !== undefined) out.apiKey = apiKey
  const skillsShToken = override.skillsShToken ?? b.skillsShToken
  if (skillsShToken !== undefined) out.skillsShToken = skillsShToken
  return out
}

function normalizeSecretSetForCompare(
  set: SettingsSecretSet | null | undefined
): SettingsSecretSet {
  const base = set ?? emptySecretSet()
  return {
    ...(base.apiKey !== undefined ? { apiKey: base.apiKey } : {}),
    ...(base.skillsShToken !== undefined ? { skillsShToken: base.skillsShToken } : {}),
    providerSettings: base.providerSettings ?? {},
    customProviders: base.customProviders ?? {},
    searchProviders: base.searchProviders ?? {},
  }
}

function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, val: unknown) => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      return Object.fromEntries(
        Object.entries(val as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
      )
    }
    return val
  })
}

/** Content equality, independent of key order. */
export function secretSetsEqual(
  a: SettingsSecretSet | null | undefined,
  b: SettingsSecretSet | null | undefined
): boolean {
  return (
    stableStringify(normalizeSecretSetForCompare(a)) ===
    stableStringify(normalizeSecretSetForCompare(b))
  )
}
