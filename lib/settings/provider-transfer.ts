/**
 * Provider rows in a file: what an export writes, and what an import changes.
 *
 * Every field of a row travels, including fields this build does not know. Left
 * out on purpose:
 *   - without "include API keys", every credential and what the row says about
 *     it (`stripProviderSecrets` lists them);
 *   - in the `.env` format, everything but a provider's key and address;
 *   - on import, the link to a stored account (`subscription`): the account is
 *     in this device's vault, and the file would point its key at the file's
 *     address. A row already linked here stays linked at the same address;
 *   - on import, a new address for OpenCode, whose key comes from the account
 *     signed in on this device.
 *
 * A key is used only with the address it was entered for. An imported row with
 * another scheme, host or port therefore replaces the stored one and takes over
 * none of its credentials, whatever the user chose for conflicts.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { isOpencodeChatProviderId } from "@cognia/plugin-contract/types/subscription/index"
import { resolveEffectiveBaseURL } from "@cognia/provider-core/providers/completeness"
import {
  getAllProviders,
  type CustomProviderSettings,
  type UserProviderSettings,
} from "@cognia/provider-types/provider"
import {
  CREDENTIAL_STATE_FIELDS,
  joinProviderSecrets,
  splitProviderSecrets,
  stripProviderSecrets,
  type ProviderRowSecrets,
} from "@cognia/provider-types/provider-secrets"

import {
  patchCustomProvider,
  patchProvider,
  putCustomProvider,
  putProvider,
  type SettingsEdit,
} from "./provider-mutations"

type ProviderRows = Pick<AppSettings, "providerSettings" | "customProviders">
type Row = Record<string, unknown>

/** The JSON file. Rows are untrusted until {@link readProviderImport} accepted them. */
export interface ProviderExportData {
  version: number
  exportedAt: string
  providerSettings: Record<string, Row>
  customProviders: Record<string, Row>
}

export type ImportResolution = "skip" | "overwrite" | "merge"

export interface ImportConflict {
  id: string
  name: string
  type: "builtin" | "custom"
  conflictType: "exists" | "different_settings"
  /** The difference worth showing. An absent side is the provider's own address. */
  change?: { kind: "address" | "key"; from?: string; to?: string }
  /** The file names another scheme, host or port: stored credentials are not kept. */
  destinationChanged?: boolean
}

export type ProviderImportReading =
  { data: ProviderExportData } | { errorKey: string; errorValues?: Record<string, string | number> }

function isRecord(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Whether a value says anything: an off switch and an empty field do not. */
function isSet(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === "") return false
  if (Array.isArray(value)) return value.length > 0
  return typeof value !== "object" || Object.keys(value).length > 0
}

function isConfigured(row: object | undefined): boolean {
  return Object.entries(row ?? {}).some(([key, value]) => key !== "providerId" && isSet(value))
}

// ---- Export ----------------------------------------------------------------

export interface ExportableProvider {
  id: string
  name: string
  modelsCount: number
}

/** Every provider with a configured row, whichever kind of credential it uses. */
export function listExportableProviders(rows: ProviderRows): ExportableProvider[] {
  const catalog = getAllProviders()
  return [
    ...Object.entries(rows.providerSettings ?? {})
      .filter(([, row]) => isConfigured(row))
      .map(([id]) => ({
        id,
        name: catalog[id]?.name || id,
        modelsCount: catalog[id]?.models?.length ?? 0,
      })),
    ...(rows.customProviders ?? []).map((row) => ({
      id: row.id,
      name: row.customName || row.id,
      modelsCount: row.customModels?.length ?? 0,
    })),
  ]
}

export function exportProviders(
  rows: ProviderRows,
  ids: readonly string[],
  options: { includeKeys: boolean; exportedAt: string }
): ProviderExportData {
  const wanted = new Set(ids)
  const portable = (row: object): Row =>
    ({ ...(options.includeKeys ? row : stripProviderSecrets(row)) }) as Row
  return {
    version: 1,
    exportedAt: options.exportedAt,
    providerSettings: Object.fromEntries(
      Object.entries(rows.providerSettings ?? {})
        .filter(([id]) => wanted.has(id))
        .map(([id, row]) => [id, portable(row)])
    ),
    customProviders: Object.fromEntries(
      (rows.customProviders ?? [])
        .filter(({ id }) => wanted.has(id))
        .map((row) => [row.id, portable(row)])
    ),
  }
}

/** A provider id as a shell variable name. */
function envName(id: string, suffix: string): string {
  const name = id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")
  return `${/^\d/.test(name) ? "_" : ""}${name}_${suffix}`
}

function envValue(value: string): string {
  return /^[\w./:@%+=,-]*$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`
}

/** Shell variables for tools that read `.env` files. This format is not imported. */
export function exportProvidersEnv(
  rows: ProviderRows,
  ids: readonly string[],
  options: { includeKeys: boolean; exportedAt: string }
): string {
  const lines = ids.flatMap((id) => {
    const row =
      rows.customProviders?.find((provider) => provider.id === id) ?? rows.providerSettings?.[id]
    const apiKey = row?.apiKey?.trim() || row?.apiKeys?.find((key) => key.trim())
    return [
      ...(options.includeKeys && apiKey
        ? [`${envName(id, "API_KEY")}=${envValue(apiKey.trim())}`]
        : []),
      ...(row?.baseURL?.trim()
        ? [`${envName(id, "BASE_URL")}=${envValue(row.baseURL.trim())}`]
        : []),
    ]
  })
  return `# Cognia Provider Settings\n# Exported: ${options.exportedAt}\n\n${lines
    .map((line) => `${line}\n`)
    .join("")}`
}

// ---- Reading a file --------------------------------------------------------

function addressProblem(value: unknown): "invalid" | "protocol" | null {
  if (typeof value !== "string" || !value.trim()) return null
  try {
    return ["http:", "https:"].includes(new URL(value).protocol) ? null : "protocol"
  } catch {
    return "invalid"
  }
}

const isText = (value: unknown) => typeof value === "string"
const isSwitch = (value: unknown) => typeof value === "boolean"
const isTextList = (value: unknown) => Array.isArray(value) && value.every(isText)

/** What a field must hold to be taken over; a field not named here travels as it is. */
const FIELD_CHECKS: Partial<Record<keyof CustomProviderSettings, (value: unknown) => boolean>> = {
  apiKey: isText,
  baseURL: isText,
  defaultModel: isText,
  oauthRefreshToken: isText,
  enabled: isSwitch,
  allModelsDisabled: isSwitch,
  apiKeyRotationEnabled: isSwitch,
  apiKeys: isTextList,
  enabledModels: isTextList,
  autoExcludedModels: isTextList,
  customModels: isTextList,
  models: isTextList,
  customHeaders: (value) => isRecord(value) && Object.values(value).every(isText),
  discoveredModels: (value) =>
    Array.isArray(value) && value.every((entry) => isRecord(entry) && isText(entry.id)),
  apiFlavor: (value) => value === "auto" || value === "chat" || value === "responses",
  bedrock: isRecord,
  inferenceDefaults: isRecord,
  customModelMetadata: isRecord,
  connectionParams: isRecord,
  advancedParams: isRecord,
  providerSpecificParams: isRecord,
  openRouterSettings: isRecord,
}

function readRow(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row).filter(([field, value]) => {
      const check = FIELD_CHECKS[field as keyof CustomProviderSettings]
      return !check || check(value)
    })
  )
}

/** Check a file's structure. A field of the wrong kind is dropped, a broken row refused. */
export function readProviderImport(raw: unknown): ProviderImportReading {
  if (!isRecord(raw)) return { errorKey: "importErrors.invalidPayloadObject" }
  const { version, exportedAt } = raw
  if (typeof version !== "number" || !Number.isFinite(version)) {
    return { errorKey: "importErrors.missingVersion" }
  }
  if (typeof exportedAt !== "string" || !exportedAt.trim()) {
    return { errorKey: "importErrors.missingExportedAt" }
  }
  if (!isRecord(raw.providerSettings) && !isRecord(raw.customProviders)) {
    return { errorKey: "importErrors.missingProviders" }
  }

  const providerSettings: Record<string, Row> = {}
  for (const [providerId, row] of Object.entries(raw.providerSettings ?? {})) {
    const refuse = (problem: string) => ({
      errorKey: `importErrors.${problem}`,
      errorValues: { providerId },
    })
    if (!isRecord(row)) return refuse("invalidProviderSettings")
    const problem = addressProblem(row.baseURL)
    if (problem === "protocol") return refuse("invalidProviderBaseUrlProtocol")
    if (problem) return refuse("invalidProviderBaseUrl")
    providerSettings[providerId] = readRow(row)
  }

  const customProviders: Record<string, Row> = {}
  for (const [providerId, row] of Object.entries(raw.customProviders ?? {})) {
    const refuse = (problem: string) => ({
      errorKey: `importErrors.${problem}`,
      errorValues: { providerId },
    })
    // A custom row under a built-in provider's id would answer for it.
    if (!isRecord(row) || Object.hasOwn(getAllProviders(), providerId)) {
      return refuse("invalidCustomProviderPayload")
    }
    if (typeof row.customName !== "string" || !row.customName.trim()) {
      return refuse("customProviderMissingName")
    }
    if (typeof row.baseURL !== "string" || !row.baseURL.trim()) {
      return refuse("customProviderMissingBaseUrl")
    }
    const problem = addressProblem(row.baseURL)
    if (problem === "protocol") return refuse("invalidCustomProviderBaseUrlProtocol")
    if (problem) return refuse("invalidCustomProviderBaseUrl")
    customProviders[providerId] = readRow(row)
  }

  return { data: { version, exportedAt, providerSettings, customProviders } }
}

// ---- Conflicts -------------------------------------------------------------

function origin(address: string | undefined): string {
  const trimmed = address?.trim() ?? ""
  try {
    return new URL(trimmed).origin
  } catch {
    return trimmed.toLowerCase()
  }
}

/** Whether two rows of one provider send their credentials to the same places. */
function sameDestination(id: string, a: object, b: object): boolean {
  const destinations = (row: Partial<UserProviderSettings>) =>
    [resolveEffectiveBaseURL(id, row), row.bedrock?.baseURL].map(origin).join(" ")
  return destinations(a) === destinations(b)
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  return `{${Object.entries(value)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`)
    .join(",")}}`
}

function changedFields(id: string, stored: object, incoming: Row): string[] {
  const fields = Object.entries(incoming)
    .filter(
      ([field, value]) =>
        field !== "providerId" &&
        field !== "baseURL" &&
        stableJson((stored as Row)[field]) !== stableJson(value)
    )
    .map(([field]) => field)
  // A row without an address uses the provider's own, which may not be the stored one.
  const addressChanged =
    resolveEffectiveBaseURL(id, stored) !== resolveEffectiveBaseURL(id, incoming)
  return addressChanged ? ["baseURL", ...fields] : fields
}

/** The rows of a file that would change a provider already configured here. */
export function detectProviderImportConflicts(
  data: Pick<ProviderExportData, "providerSettings" | "customProviders">,
  rows: ProviderRows
): ImportConflict[] {
  const conflicts: ImportConflict[] = []
  const text = (value: unknown) => (typeof value === "string" && value ? value : undefined)

  for (const [id, incoming] of Object.entries(data.providerSettings)) {
    const stored = rows.providerSettings?.[id]
    if (!stored || !isConfigured(stored)) continue
    const changed = changedFields(id, stored, incoming)
    if (changed.length === 0) continue
    const [fromKey, toKey] = [text(stored.apiKey), text(incoming.apiKey)]
    conflicts.push({
      id,
      name: getAllProviders()[id]?.name || id,
      type: "builtin",
      conflictType: "different_settings",
      ...(changed.includes("baseURL")
        ? {
            change: { kind: "address", from: text(stored.baseURL), to: text(incoming.baseURL) },
          }
        : changed.includes("apiKey") && fromKey && toKey
          ? { change: { kind: "key", from: fromKey.slice(-4), to: toKey.slice(-4) } }
          : {}),
      ...(sameDestination(id, stored, incoming) ? {} : { destinationChanged: true }),
    })
  }

  for (const [id, incoming] of Object.entries(data.customProviders)) {
    const stored = rows.customProviders?.find((provider) => provider.id === id)
    if (!stored) continue
    conflicts.push({
      id,
      name: stored.customName || text(incoming.customName) || id,
      type: "custom",
      conflictType: "exists",
      change: { kind: "address", from: stored.baseURL, to: text(incoming.baseURL) },
      ...(sameDestination(id, stored, incoming) ? {} : { destinationChanged: true }),
    })
  }
  return conflicts
}

// ---- Applying --------------------------------------------------------------

/** The key, its pool and the pool's statistics are one credential; any other secret is its own. */
function credentialGroup([field, ...rest]: ProviderRowSecrets[number]["path"]): string {
  return field === "apiKey" || field === "apiKeys" || field === "apiKeyUsageStats"
    ? "key"
    : JSON.stringify([field, ...rest]).toLowerCase()
}

function credentialsOf(row: object): ProviderRowSecrets {
  return splitProviderSecrets(row).secrets.filter(({ value }) => isSet(value))
}

/** `row` with credentials put back, each only into a block the row still has. */
function withCredentials<T extends object>(row: T, secrets: ProviderRowSecrets): T {
  return joinProviderSecrets(
    row,
    secrets.filter(
      ({ path }) =>
        path.length === 1 || path[0] === "customHeaders" || isRecord((row as Row)[path[0]!])
    )
  )
}

/** The stored block with the file's entries over it. A header's name has no case. */
function mergedBlock(field: string, stored: Row, imported: Row): Row {
  if (field !== "customHeaders") return { ...stored, ...imported }
  const named = new Set(Object.keys(imported).map((name) => name.toLowerCase()))
  return {
    ...Object.fromEntries(
      Object.entries(stored).filter(([name]) => !named.has(name.toLowerCase()))
    ),
    ...imported,
  }
}

/** The fields to write for one imported row over the stored one, at the same address. */
function overSameAddress(stored: object, imported: Row, resolution: ImportResolution): Row {
  const [mine, theirs] = [credentialsOf(stored), credentialsOf(imported)]
  if (resolution === "merge") {
    const held = new Set(mine.map(({ path }) => credentialGroup(path)))
    // A patch replaces a block as a whole, so each one starts from the stored
    // one, credentials included.
    const fields = Object.fromEntries(
      Object.entries(stripProviderSecrets(imported)).map(([field, value]) => {
        const block = (stored as Row)[field]
        return [
          field,
          isRecord(value) && isRecord(block) ? mergedBlock(field, block, value) : value,
        ]
      })
    )
    return withCredentials(
      fields,
      theirs.filter(({ path }) => !held.has(credentialGroup(path)))
    )
  }
  // A file without keys says nothing about them; one with keys replaces them.
  if (theirs.length > 0) return imported
  const state = Object.fromEntries(
    [...CREDENTIAL_STATE_FIELDS, "subscription"]
      .filter((field) => field in stored)
      .map((field) => [field, (stored as Row)[field]])
  )
  return withCredentials({ ...stripProviderSecrets(imported), ...state }, mine)
}

function importBuiltIn(
  current: AppSettings,
  id: string,
  imported: Row,
  resolution: ImportResolution
): SettingsEdit | null {
  const stored = current.providerSettings?.[id]
  let row = imported
  if (isOpencodeChatProviderId(id) && !sameDestination(id, stored ?? {}, imported)) {
    row = { ...imported, baseURL: stored?.baseURL }
  }
  if (!stored || !isConfigured(stored)) return putProvider(current, id, row)
  if (changedFields(id, stored, row).length === 0) return null
  if (resolution === "skip") return null
  if (!sameDestination(id, stored, row)) return putProvider(current, id, row)
  const fields = overSameAddress(stored, row, resolution)
  return resolution === "merge"
    ? patchProvider(current, id, fields)
    : putProvider(current, id, fields)
}

function importCustom(
  current: AppSettings,
  id: string,
  imported: Row,
  resolution: ImportResolution
): SettingsEdit | null {
  const stored = current.customProviders?.find((provider) => provider.id === id)
  const complete = (row: Row): CustomProviderSettings => {
    const customModels = (row.customModels ?? row.models ?? []) as string[]
    return {
      enabled: true,
      apiProtocol: "openai",
      defaultModel: "",
      ...row,
      id,
      providerId: id,
      isCustom: true,
      customModels,
      models: customModels,
      name: row.customName,
    } as CustomProviderSettings
  }
  if (!stored) return putCustomProvider(current, complete(imported))
  if (resolution === "skip") return null
  if (!sameDestination(id, stored, imported)) {
    return putCustomProvider(current, complete(imported))
  }
  const fields = overSameAddress(stored, imported, resolution)
  return resolution === "merge"
    ? patchCustomProvider(current, id, fields)
    : putCustomProvider(current, complete(fields))
}

/** What importing a file writes to the row as it is now, or null for nothing. */
export function importProviders(
  current: AppSettings,
  data: Pick<ProviderExportData, "providerSettings" | "customProviders">,
  resolution: ImportResolution
): SettingsEdit | null {
  let edit: SettingsEdit | null = null
  const apply = (step: (settings: AppSettings) => SettingsEdit | null) => {
    const changes = step({ ...current, ...edit })
    if (changes) edit = { ...edit, ...changes }
  }
  const unlinked = ({ subscription: _accountLink, ...row }: Row): Row => row
  for (const [id, row] of Object.entries(data.providerSettings)) {
    apply((settings) => importBuiltIn(settings, id, unlinked(row), resolution))
  }
  for (const [id, row] of Object.entries(data.customProviders)) {
    apply((settings) => importCustom(settings, id, unlinked(row), resolution))
  }
  return edit
}
