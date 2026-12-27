/**
 * Desktop → CLI credentials push (WS2).
 *
 * Projects the desktop's configured provider secrets into the cognia CLI's
 * `~/.cognia/credentials.json` (shape `{ providers: { [id]: { apiKey?,
 * baseURL?, headers?, authToken?, accounts? } }, searchProviders? }`, written
 * 0600) so the standalone `cognia-agent` CLI runs with the same portable auth.
 *
 * A key travels with the address it was entered for and that row's headers, so
 * the CLI cannot send it to another server: not to the provider's own when the
 * row is a relay's, and not to the relay of a CLI config when it is not.
 *
 * Desktop push merges into the existing file rather than overwriting it (F24):
 * CLI-owned named accounts (`providers[id].accounts`), CLI-only providers, and
 * `searchProviders` are always preserved. A non-secret manifest
 * (`desktop-managed-providers.json`) records which default-slot fields were
 * pushed by the desktop so deleting a desktop key (including the last one)
 * removes only the desktop-managed slot instead of leaving stale copies or
 * deleting CLI-owned credentials.
 */

import type { AppSettings } from "@cognia/agent-config-types"
import { readTextFile } from "@/lib/file/host-file-commands"
import { isTauri } from "@/lib/tauri"
import { activeCcswitchRelay, type RelaySettings } from "@/lib/ai/providers/ccswitch-relay-env"
import { getActiveCredential, isValidHttpUrl } from "@cognia/provider-core/providers/completeness"
import { getBuiltInProviderDefaultBaseURL } from "@cognia/provider-types/built-in-provider-catalog"
import { getAccount, getActiveAccount } from "@/lib/subscription/core/transport"
import {
  resolveCodexVaultCredential,
  type CodexVaultCredential,
} from "@/lib/subscription/codex/chat-bridge"

import {
  isCliHomeFileChanged,
  resolveCliHome,
  writeCliHomeFile,
  type CliHomeFileExpectation,
} from "./home"

export const CREDENTIALS_FILE_NAME = "credentials.json"
export const MANAGED_PROVIDERS_FILE_NAME = "desktop-managed-providers.json"

export type DesktopManagedSlot = "apiKey" | "authToken" | "apiKeys" | "cx"
export type DesktopManagedManifest = Record<string, DesktopManagedSlot[]>

const SEARCH_MANAGED_PREFIX = "search:"
const VALID_LLM_SLOTS = new Set<DesktopManagedSlot>(["apiKey", "authToken"])
const VALID_SEARCH_SLOTS = new Set<DesktopManagedSlot>(["apiKey", "apiKeys", "cx"])

export interface CliProviderSecret {
  apiKey?: string
  /** The address `apiKey` belongs to: `null` for the provider's own, absent when the CLI saved none. */
  baseURL?: string | null
  headers?: Record<string, string>
  authToken?: string
  accounts?: Record<string, { apiKey?: string; authToken?: string }>
}

export interface CliSearchProviderSecret {
  apiKey?: string
  apiKeys?: string[]
  cx?: string
}

export interface CliCredentialsFile {
  providers?: Record<string, CliProviderSecret>
  searchProviders?: Record<string, CliSearchProviderSecret>
}

/**
 * Pure: assemble a `credentials.json` body from gathered secrets, trimming
 * blanks and dropping any provider left without a usable secret. Returns
 * `null` when there is nothing to write.
 */
export function buildCredentialsFile(
  secrets: Record<string, CliProviderSecret>
): { providers: Record<string, Omit<CliProviderSecret, "accounts">> } | null {
  const providers: Record<string, Omit<CliProviderSecret, "accounts">> = {}
  for (const [id, entry] of Object.entries(secrets)) {
    const clean: Omit<CliProviderSecret, "accounts"> = {}
    if (entry.apiKey?.trim()) Object.assign(clean, keyOf(entry), { apiKey: entry.apiKey.trim() })
    if (entry.authToken?.trim()) clean.authToken = entry.authToken.trim()
    if (clean.apiKey || clean.authToken) providers[id] = clean
  }
  if (Object.keys(providers).length === 0) return null
  return { providers }
}

/** An entry's API key with the address and headers that belong to it. */
function keyOf(
  entry: CliProviderSecret
): Pick<CliProviderSecret, "apiKey" | "baseURL" | "headers"> {
  return {
    ...(entry.apiKey !== undefined ? { apiKey: entry.apiKey } : {}),
    ...(entry.baseURL !== undefined ? { baseURL: entry.baseURL } : {}),
    ...(entry.headers ? { headers: { ...entry.headers } } : {}),
  }
}

/** Take a key off an entry; its address and headers mean nothing without it. */
function dropKey(entry: CliProviderSecret): void {
  delete entry.apiKey
  delete entry.baseURL
  delete entry.headers
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function parseManagedManifest(raw: string | null): DesktopManagedManifest {
  if (!raw || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isPlainRecord(parsed)) return {}
    const out: DesktopManagedManifest = {}
    for (const [id, slots] of Object.entries(parsed)) {
      if (!Array.isArray(slots)) continue
      const allowed = id.startsWith(SEARCH_MANAGED_PREFIX) ? VALID_SEARCH_SLOTS : VALID_LLM_SLOTS
      const valid = slots.filter(
        (slot): slot is DesktopManagedSlot =>
          typeof slot === "string" && allowed.has(slot as DesktopManagedSlot)
      )
      if (valid.length > 0) out[id] = [...new Set(valid)]
    }
    return out
  } catch {
    return {}
  }
}

function parseExistingCredentials(raw: string | null): CliCredentialsFile {
  if (raw === null || !raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    // Never quote raw file content in error text (F23/F24).
    throw new Error("credentials.json: invalid JSON syntax — refusing to overwrite CLI credentials")
  }
  if (!isPlainRecord(parsed)) {
    throw new Error("credentials.json: invalid format — refusing to overwrite CLI credentials")
  }
  const out: CliCredentialsFile = {}
  if (isPlainRecord(parsed.providers)) {
    const providers: Record<string, CliProviderSecret> = {}
    for (const [id, entry] of Object.entries(parsed.providers)) {
      if (!isPlainRecord(entry)) continue
      const copy: CliProviderSecret = {}
      if (typeof entry.apiKey === "string") copy.apiKey = entry.apiKey
      if (typeof entry.baseURL === "string" || entry.baseURL === null) copy.baseURL = entry.baseURL
      if (isPlainRecord(entry.headers)) copy.headers = entry.headers as Record<string, string>
      if (typeof entry.authToken === "string") copy.authToken = entry.authToken
      if (isPlainRecord(entry.accounts)) {
        const accounts: Record<string, { apiKey?: string; authToken?: string }> = {}
        for (const [acctName, acctVal] of Object.entries(entry.accounts)) {
          if (!isPlainRecord(acctVal)) continue
          const acctCopy: { apiKey?: string; authToken?: string } = {}
          if (typeof acctVal.apiKey === "string") acctCopy.apiKey = acctVal.apiKey
          if (typeof acctVal.authToken === "string") acctCopy.authToken = acctVal.authToken
          if (acctCopy.apiKey || acctCopy.authToken) accounts[acctName] = acctCopy
        }
        if (Object.keys(accounts).length > 0) copy.accounts = accounts
      }
      providers[id] = copy
    }
    out.providers = providers
  }
  if (isPlainRecord(parsed.searchProviders)) {
    const searchProviders: Record<string, CliSearchProviderSecret> = {}
    for (const [id, entry] of Object.entries(parsed.searchProviders)) {
      if (!isPlainRecord(entry)) continue
      const apiKey =
        typeof entry.apiKey === "string" && entry.apiKey.trim() ? entry.apiKey : undefined
      const apiKeys = Array.isArray(entry.apiKeys)
        ? entry.apiKeys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
        : []
      const cx = typeof entry.cx === "string" && entry.cx.trim() ? entry.cx : undefined
      if (!apiKey && apiKeys.length === 0 && !cx) continue
      searchProviders[id] = {
        ...(apiKey ? { apiKey } : {}),
        ...(apiKeys.length > 0 ? { apiKeys } : {}),
        ...(cx ? { cx } : {}),
      }
    }
    if (Object.keys(searchProviders).length > 0) out.searchProviders = searchProviders
  }
  return out
}

/**
 * Pure: merge desktop-managed default slots into an existing CLI credentials
 * file while preserving CLI named accounts, CLI-only providers, and search
 * credentials, and clearing previously desktop-managed slots that were removed
 * on the desktop (F24). The `apiKey` slot covers the key's address and headers.
 */
export function mergeCredentialsFile(
  existing: CliCredentialsFile,
  incoming: Record<string, CliProviderSecret>,
  previouslyManaged: DesktopManagedManifest,
  incomingSearch: Record<string, CliSearchProviderSecret> = {}
): {
  file: CliCredentialsFile
  nextManaged: DesktopManagedManifest
  pushedCount: number
  shouldWrite: boolean
} {
  const normalized = buildCredentialsFile(incoming)?.providers ?? {}
  const providers: Record<string, CliProviderSecret> = {}
  for (const [id, entry] of Object.entries(existing.providers ?? {})) {
    providers[id] = {
      ...keyOf(entry),
      ...(entry.authToken !== undefined ? { authToken: entry.authToken } : {}),
      ...(entry.accounts ? { accounts: structuredClone(entry.accounts) } : {}),
    }
  }

  let removedAnyManaged = false
  for (const [id, prevSlots] of Object.entries(previouslyManaged)) {
    if (id.startsWith(SEARCH_MANAGED_PREFIX)) continue
    const incomingEntry = normalized[id]
    const current = providers[id]
    if (!current) continue
    for (const slot of prevSlots) {
      if (slot !== "apiKey" && slot !== "authToken") continue
      if (!incomingEntry?.[slot] && current[slot] !== undefined) {
        if (slot === "apiKey") dropKey(current)
        else delete current.authToken
        removedAnyManaged = true
      }
    }
    if (!current.apiKey && !current.authToken && !Object.keys(current.accounts ?? {}).length) {
      delete providers[id]
    }
  }

  const nextManaged: DesktopManagedManifest = {}
  for (const [id, entry] of Object.entries(normalized)) {
    const slots: DesktopManagedSlot[] = []
    const current = providers[id] ?? {}
    if (entry.apiKey) {
      dropKey(current)
      Object.assign(current, keyOf(entry))
      slots.push("apiKey")
    }
    if (entry.authToken) {
      current.authToken = entry.authToken
      slots.push("authToken")
    }
    providers[id] = current
    if (slots.length > 0) nextManaged[id] = slots
  }

  const normalizedSearch: Record<string, CliSearchProviderSecret> = {}
  for (const [id, entry] of Object.entries(incomingSearch)) {
    const apiKey = entry.apiKey?.trim() || undefined
    const apiKeys = (entry.apiKeys ?? []).map((k) => k.trim()).filter(Boolean)
    const cx = entry.cx?.trim() || undefined
    if (!apiKey && apiKeys.length === 0 && !cx) continue
    normalizedSearch[id] = {
      ...(apiKey ? { apiKey } : {}),
      ...(apiKeys.length > 0 ? { apiKeys } : {}),
      ...(cx ? { cx } : {}),
    }
  }

  const mergedSearchProviders: Record<string, CliSearchProviderSecret> = {}
  for (const [id, entry] of Object.entries(existing.searchProviders ?? {})) {
    mergedSearchProviders[id] = {
      ...(entry.apiKey ? { apiKey: entry.apiKey } : {}),
      ...(entry.apiKeys?.length ? { apiKeys: [...entry.apiKeys] } : {}),
      ...(entry.cx ? { cx: entry.cx } : {}),
    }
  }

  for (const [manifestKey, prevSlots] of Object.entries(previouslyManaged)) {
    if (!manifestKey.startsWith(SEARCH_MANAGED_PREFIX)) continue
    const id = manifestKey.slice(SEARCH_MANAGED_PREFIX.length)
    const incomingEntry = normalizedSearch[id]
    const current = mergedSearchProviders[id]
    if (!current) continue
    for (const slot of prevSlots) {
      if (slot === "apiKey" && !incomingEntry?.apiKey && current.apiKey !== undefined) {
        delete current.apiKey
        removedAnyManaged = true
      } else if (
        slot === "apiKeys" &&
        !incomingEntry?.apiKeys?.length &&
        current.apiKeys !== undefined
      ) {
        delete current.apiKeys
        removedAnyManaged = true
      } else if (slot === "cx" && !incomingEntry?.cx && current.cx !== undefined) {
        delete current.cx
        removedAnyManaged = true
      }
    }
    if (!current.apiKey && !current.apiKeys?.length && !current.cx) {
      delete mergedSearchProviders[id]
    }
  }

  let pushedSearchCount = 0
  for (const [id, entry] of Object.entries(normalizedSearch)) {
    const slots: DesktopManagedSlot[] = []
    const current = mergedSearchProviders[id] ?? {}
    if (entry.apiKey) {
      current.apiKey = entry.apiKey
      slots.push("apiKey")
    }
    if (entry.apiKeys?.length) {
      current.apiKeys = [...entry.apiKeys]
      slots.push("apiKeys")
    }
    if (entry.cx) {
      current.cx = entry.cx
      slots.push("cx")
    }
    mergedSearchProviders[id] = current
    if (slots.length > 0) {
      nextManaged[`${SEARCH_MANAGED_PREFIX}${id}`] = slots
      pushedSearchCount += 1
    }
  }

  const file: CliCredentialsFile = {}
  if (Object.keys(providers).length > 0) file.providers = providers
  if (Object.keys(mergedSearchProviders).length > 0) {
    file.searchProviders = mergedSearchProviders
  }

  const pushedCount = Object.keys(normalized).length + pushedSearchCount
  const hadPreviousManaged = Object.keys(previouslyManaged).length > 0
  const shouldWrite = pushedCount > 0 || removedAnyManaged || hadPreviousManaged

  return { file, nextManaged, pushedCount, shouldWrite }
}

/** Gather desktop search-provider secrets (`apiKey`, `apiKeys`, `cx`) for active providers. */
export function gatherSearchCredentials(
  settings: Pick<AppSettings, "searchProviders">
): Record<string, CliSearchProviderSecret> {
  const out: Record<string, CliSearchProviderSecret> = {}
  for (const [id, row] of Object.entries(settings.searchProviders ?? {})) {
    if (!row || id === "bing") continue
    const apiKey = row.apiKey?.trim() || undefined
    const apiKeys = (row.apiKeys ?? []).map((k) => k.trim()).filter(Boolean)
    const cx = row.cx?.trim() || undefined
    if (!apiKey && apiKeys.length === 0 && !cx) continue
    out[id] = {
      ...(apiKey ? { apiKey } : {}),
      ...(apiKeys.length > 0 ? { apiKeys } : {}),
      ...(cx ? { cx } : {}),
    }
  }
  return out
}

export interface GatherCredentialsDeps {
  /** Override the Anthropic bearer lookup (for tests). */
  readAnthropicAuthToken?: () => Promise<string | null>
  /** Override the Codex API-key vault lookup (for tests). */
  readCodexVaultCredential?: () => Promise<CodexVaultCredential | null>
}

/**
 * A key with its address and headers, or null when the address is not one a
 * request can go to: the key alone would go to the provider's own.
 */
function portableKey(
  providerId: string,
  apiKey: string,
  address: string | undefined,
  headers?: Record<string, string>
): CliProviderSecret | null {
  const own = address?.trim()
  const shipped = getBuiltInProviderDefaultBaseURL(providerId)
  const baseURL = own && own.replace(/\/+$/, "") !== shipped?.replace(/\/+$/, "") ? own : null
  if (baseURL !== null && !isValidHttpUrl(baseURL)) return null
  return {
    apiKey,
    baseURL,
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
  }
}

/**
 * Gather every desktop provider secret that maps to CLI credentials.json: the
 * key a direct call would use, of each provider that is switched on. Never
 * throws on missing subscription accounts — a broken vault just omits the
 * Anthropic bearer rather than aborting the API-key push.
 */
export async function gatherCredentials(
  settings: RelaySettings,
  deps: GatherCredentialsDeps = {}
): Promise<Record<string, CliProviderSecret>> {
  const out: Record<string, CliProviderSecret> = {}
  for (const [id, row] of Object.entries(settings.providerSettings ?? {})) {
    const apiKey = row?.enabled === false ? "" : getActiveCredential(row)
    const entry = apiKey && portableKey(id, apiKey, row?.baseURL, row?.customHeaders)
    if (entry) out[id] = entry
  }
  // The order of a chat turn: an active CC Switch relay, the account, the row's
  // key. An entry has one address, so a relay's key stays out beside the token.
  const readToken = deps.readAnthropicAuthToken ?? defaultReadAnthropicAuthToken
  const authToken = activeCcswitchRelay(settings) ? null : await readToken()
  if (authToken) out.anthropic = { ...(out.anthropic?.baseURL ? {} : out.anthropic), authToken }

  if (!out.codex?.apiKey) {
    const readCodexCredential =
      deps.readCodexVaultCredential ?? (() => resolveCodexVaultCredential("codex"))
    const credential = await readCodexCredential()
    // ChatGPT-login credentials require account-scoped headers and refresh
    // semantics that credentials.json cannot represent. Only the portable
    // standard API-key mode (identified by the absence of those headers) is
    // projected into the standalone CLI.
    const codexApiKey = credential && !credential.headers ? credential.apiKey.trim() : ""
    const entry = codexApiKey && portableKey("codex", codexApiKey, credential?.baseURL)
    if (entry) out.codex = entry
  }
  return out
}

/** Default Anthropic-bearer reader: the active subscription account's token. */
async function defaultReadAnthropicAuthToken(): Promise<string | null> {
  if (!isTauri()) return null
  try {
    const snap = await getActiveAccount("anthropic")
    const id = snap.activeAccountId
    if (!id) return null
    const account = await getAccount("anthropic", id)
    const cred = account?.credential as { accessToken?: unknown } | undefined
    return cred && typeof cred.accessToken === "string" && cred.accessToken
      ? cred.accessToken
      : null
  } catch {
    return null
  }
}

function defaultJoin(home: string, file: string): string {
  return `${home.replace(/[/\\]+$/, "")}/${file}`
}

/** How many times a push reads and merges again after the file changed under it. */
export const PUSH_CREDENTIALS_MAX_ATTEMPTS = 3

interface FileSnapshot {
  /** What was read, or `null` when no file was read. */
  content: string | null
  /** Why the read failed; `content` is then `null` whether or not the file exists. */
  readError?: string
}

async function readSnapshot(
  read: ((absPath: string) => Promise<string | null>) | undefined,
  absPath: string | null
): Promise<FileSnapshot> {
  if (!read || !absPath) return { content: null }
  try {
    return { content: await read(absPath) }
  } catch (err) {
    // Absent or unreadable: the read cannot tell which without parsing the
    // error text. The write is checked against "no file" either way, so an
    // existing file that could not be read is never replaced.
    return { content: null, readError: err instanceof Error ? err.message : String(err) }
  }
}

export interface PushCredentialsDeps extends GatherCredentialsDeps {
  resolveHome?: () => Promise<string | null>
  read?: (absPath: string) => Promise<string | null>
  join?: (home: string, file: string) => string
  write?: (
    fileName: string,
    content: string,
    secret: boolean,
    expected?: CliHomeFileExpectation
  ) => Promise<void>
}

/**
 * Merge desktop-managed provider secrets into `<cli-home>/credentials.json`
 * (0600) while preserving CLI-owned accounts and search credentials, and
 * clearing any previously pushed desktop keys that were deleted (F24).
 * Returns the number of desktop providers pushed, or 0 when none remain.
 *
 * Each write is checked against what was read: the CLI changes
 * `credentials.json` under the same lock, so a file that changed between this
 * read and this write is read and merged again (up to
 * {@link PUSH_CREDENTIALS_MAX_ATTEMPTS} times) instead of being overwritten
 * with a stale merge. A file that exists but could not be read is never
 * replaced: the push fails with the read error.
 */
export async function pushCredentialsToCli(
  settings: RelaySettings & Pick<AppSettings, "searchProviders">,
  deps: PushCredentialsDeps = {}
): Promise<number> {
  const secrets = await gatherCredentials(settings, deps)
  const searchSecrets = gatherSearchCredentials(settings)
  const home = await (deps.resolveHome ?? resolveCliHome)()
  const join = deps.join ?? defaultJoin
  const read = deps.read ?? (home ? readTextFile : undefined)
  const write = deps.write ?? writeCliHomeFile
  const credentialsPath = home ? join(home, CREDENTIALS_FILE_NAME) : null
  const managedPath = home ? join(home, MANAGED_PROVIDERS_FILE_NAME) : null

  for (let attempt = 1; ; attempt++) {
    const credentials = await readSnapshot(read, credentialsPath)
    const managed = await readSnapshot(read, managedPath)

    const existing = parseExistingCredentials(credentials.content)
    const previouslyManaged = parseManagedManifest(managed.content)
    const { file, nextManaged, pushedCount, shouldWrite } = mergeCredentialsFile(
      existing,
      secrets,
      previouslyManaged,
      searchSecrets
    )
    if (!shouldWrite) return 0

    // credentials.json first: if the manifest write then fails, the manifest
    // under-reports desktop slots (a later removal leaves a stale copy), which
    // never deletes a CLI-owned key the way an over-reporting one could.
    let pending: FileSnapshot = credentials
    try {
      await write(CREDENTIALS_FILE_NAME, JSON.stringify(file, null, 2) + "\n", true, {
        content: credentials.content,
      })
      pending = managed
      await write(MANAGED_PROVIDERS_FILE_NAME, JSON.stringify(nextManaged, null, 2) + "\n", false, {
        content: managed.content,
      })
      return pushedCount
    } catch (err) {
      if (!isCliHomeFileChanged(err)) throw err
      const fileName = pending === credentials ? CREDENTIALS_FILE_NAME : MANAGED_PROVIDERS_FILE_NAME
      if (pending.readError !== undefined) {
        throw new Error(
          `${fileName}: could not be read (${pending.readError}) — refusing to overwrite CLI credentials`
        )
      }
      if (attempt >= PUSH_CREDENTIALS_MAX_ATTEMPTS) {
        throw new Error(
          `${fileName}: kept changing while the desktop pushed credentials — try again`
        )
      }
    }
  }
}
