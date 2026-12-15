/**
 * Credential + config writers for `cognia-agent auth` / `config`.
 *
 * Secrets land in `~/.cognia/credentials.json` with 0600 perms so a shared
 * `config.json` never has to carry an API key. All filesystem effects go
 * through an injectable {@link CredentialsFs} so the writers unit-test without
 * touching real disk.
 */

import { withFileLockSync } from "../plugin/file-lock"
import { randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import {
  CLI_SEARCH_PROVIDER_IDS,
  DEFAULT_PROVIDER_ACCOUNT,
  credentialsFileSchema,
  providerAccountNameSchema,
  type CliSearchProviderId,
  type CredentialsFile,
} from "./schema"
import { credentialsPath } from "./load"
import { storedAccounts, type StoredAccount, type StoredProviderEntry } from "./provider-accounts"

export interface CredentialsFs {
  read: (absPath: string) => string | null
  write: (absPath: string, content: string, mode: number, beforePublish?: () => void) => void
  mkdirp: (dir: string) => void
  dirname: (absPath: string) => string
  /** Optional cross-process lock around read-modify-write mutations (F22). */
  withLock?: <T>(lockPath: string, task: (assertHeld?: () => void) => T) => T
}

const CREDENTIALS_LOCK_WAIT_MS = 5_000
const CREDENTIALS_LOCK_STALE_MS = 30_000

function withCredentialsLock<T>(lockPath: string, task: (assertHeld?: () => void) => T): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  return withFileLockSync(lockPath, task, {
    waitMs: CREDENTIALS_LOCK_WAIT_MS,
    staleMs: CREDENTIALS_LOCK_STALE_MS,
    retryMs: 20,
  })
}

/** Write atomically via a private sibling temp file (0600 from creation) + fsync + rename (F22). */
export function writeAtomicFile(
  target: string,
  content: string,
  mode: number,
  beforePublish?: () => void
): void {
  const tmp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`
  let fd: number | null = null
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, mode)
    fs.writeFileSync(fd, content, "utf8")
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    if (process.platform !== "win32") {
      fs.chmodSync(tmp, mode)
    }
    beforePublish?.()
    fs.renameSync(tmp, target)
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      // Ignore cleanup errors.
    }
    throw error
  }
}

/** Real-fs implementation. */
export const realCredentialsFs: CredentialsFs = {
  read: (p) => {
    try {
      return fs.readFileSync(p, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null
      throw err
    }
  },
  write: writeAtomicFile,
  mkdirp: (dir) => {
    fs.mkdirSync(dir, { recursive: true })
  },
  dirname: (p) => path.dirname(p),
  withLock: withCredentialsLock,
}

/** Owner read/write only. */
export const CREDENTIALS_MODE = 0o600

/**
 * Format a JSON syntax or Zod validation failure for a credential/config file
 * without quoting raw file text, secret fragments, or invalid values (F23).
 */
export function formatSafeCredentialsParseError(
  label: string,
  kind: "json" | "schema",
  err?: unknown
): string {
  if (kind === "json") {
    return `${label}: invalid JSON syntax — fix or remove the file and re-run cognia-agent auth login`
  }
  const issues = (
    err as { issues?: Array<{ path?: Array<string | number>; code?: string }> } | null
  )?.issues
  if (Array.isArray(issues) && issues.length > 0) {
    const locations = [
      ...new Set(
        issues.slice(0, 5).map((issue) => {
          const loc =
            Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join(".") : "<root>"
          return issue.code ? `${loc} (${issue.code})` : loc
        })
      ),
    ]
    return `${label}: invalid schema at ${locations.join(", ")}`
  }
  return `${label}: invalid credential file structure`
}

function readCredentials(home: string, fsx: CredentialsFs): CredentialsFile {
  const raw = fsx.read(credentialsPath(home))
  if (raw === null) return {}
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    // Never include V8's SyntaxError.message, which echoes raw text around the
    // error and can expose API keys into CLI diagnostics (F23).
    throw new Error(formatSafeCredentialsParseError("credentials.json", "json"))
  }
  const parsed = credentialsFileSchema.safeParse(json)
  if (!parsed.success) {
    throw new Error(formatSafeCredentialsParseError("credentials.json", "schema", parsed.error))
  }
  return parsed.data
}

/** Which secret a credential carries — a metered API key or a subscription token. */
export type CredentialKind = "apiKey" | "authToken"

function accountName(account: string | undefined): string {
  const name = account ?? DEFAULT_PROVIDER_ACCOUNT
  const parsed = providerAccountNameSchema.safeParse(name)
  if (!parsed.success)
    throw new Error(`invalid account name "${name}": ${parsed.error.issues[0]?.message}`)
  return name
}

function writeCredentials(home: string, next: CredentialsFile, fsx: CredentialsFs): string {
  const target = credentialsPath(home)
  fsx.mkdirp(fsx.dirname(target))
  fsx.write(target, JSON.stringify(next, null, 2) + "\n", CREDENTIALS_MODE)
  return target
}

function withLockedCredentials<T>(
  home: string,
  fsx: CredentialsFs,
  task: (locked: CredentialsFs) => T
): T {
  if (!fsx.withLock) return task(fsx)
  const file = credentialsPath(home)
  return fsx.withLock(file + ".lock", (assertHeld) => {
    if (!assertHeld) return task(fsx)
    const previous = fsx.read(file)
    return task({
      ...fsx,
      read: () => previous,
      write: (target, content, mode) =>
        fsx.write(target, content, mode, () => {
          if (fsx.read(file) !== previous) throw new Error("credentials.json changed during update")
          assertHeld()
        }),
    })
  })
}

/**
 * Store (or replace) a secret for one of `providerId`'s accounts (`default`,
 * its unnamed slot, unless `account` names another), preserving every other
 * provider, every other account, AND the account's other secret kind (so
 * saving a subscription token never wipes an existing API key, and vice
 * versa). Returns the absolute path written.
 */
export function setCredential(
  home: string,
  providerId: string,
  secret: string,
  fsx: CredentialsFs = realCredentialsFs,
  opts: { kind?: CredentialKind; account?: string } = {}
): string {
  const kind = opts.kind ?? "apiKey"
  if (!secret.trim()) throw new Error(`${kind} must not be empty`)
  const account = accountName(opts.account)
  return withLockedCredentials(home, fsx, (fsx) => {
    const current = readCredentials(home, fsx)
    const existing: StoredProviderEntry = current.providers?.[providerId] ?? {}
    const entry: StoredProviderEntry =
      account === DEFAULT_PROVIDER_ACCOUNT
        ? { ...existing, [kind]: secret }
        : {
            ...existing,
            accounts: {
              ...(existing.accounts ?? {}),
              [account]: { ...(existing.accounts?.[account] ?? {}), [kind]: secret },
            },
          }
    return writeCredentials(
      home,
      { ...current, providers: { ...(current.providers ?? {}), [providerId]: entry } },
      fsx
    )
  })
}

/** What {@link deleteCredential} removed. */
export type DeleteCredentialResult =
  | { removed: string[] }
  /** The named account is not stored; `stored` lists the ones that are. */
  | { removed: []; missing: string; stored: string[] }

/**
 * Remove one stored account of `providerId` (`default` unless `account` names
 * another), or every account with `all`. Removing what is not stored changes
 * nothing and says what is.
 */
export function deleteCredential(
  home: string,
  providerId: string,
  fsx: CredentialsFs = realCredentialsFs,
  opts: { account?: string; all?: boolean } = {}
): DeleteCredentialResult {
  const account = opts.all ? DEFAULT_PROVIDER_ACCOUNT : accountName(opts.account)
  return withLockedCredentials(home, fsx, (fsx) => {
    const current = readCredentials(home, fsx)
    const entry = current.providers?.[providerId]
    const stored = storedAccounts(entry).map((stored) => stored.name)
    const providers = { ...(current.providers ?? {}) }
    if (opts.all) {
      if (!entry) return { removed: [] }
      delete providers[providerId]
      writeCredentials(home, { ...current, providers }, fsx)
      return { removed: stored }
    }
    if (!stored.includes(account)) return { removed: [], missing: account, stored }
    let next: StoredProviderEntry
    if (account === DEFAULT_PROVIDER_ACCOUNT) {
      const { apiKey: _apiKey, authToken: _authToken, ...rest } = entry!
      next = rest
    } else {
      const accounts = { ...(entry!.accounts ?? {}) }
      delete accounts[account]
      next = { ...entry!, accounts }
      if (Object.keys(accounts).length === 0) delete next.accounts
    }
    if (next.apiKey || next.authToken || Object.keys(next.accounts ?? {}).length > 0)
      providers[providerId] = next
    else delete providers[providerId]
    writeCredentials(home, { ...current, providers }, fsx)
    return { removed: [account] }
  })
}

/** List provider ids that currently have a stored credential. */
export function listCredentialProviders(
  home: string,
  fsx: CredentialsFs = realCredentialsFs
): string[] {
  const current = readCredentials(home, fsx)
  return Object.keys(current.providers ?? {}).sort()
}

/** Every stored account per provider id, `default` first. Secrets are not returned. */
export function listStoredAccounts(
  home: string,
  fsx: CredentialsFs = realCredentialsFs
): Record<string, Array<Pick<StoredAccount, "name"> & { kinds: CredentialKind[] }>> {
  const current = readCredentials(home, fsx)
  const out: ReturnType<typeof listStoredAccounts> = {}
  for (const id of Object.keys(current.providers ?? {}).sort()) {
    out[id] = storedAccounts(current.providers![id]).map((account) => ({
      name: account.name,
      kinds: [
        ...(account.apiKey ? (["apiKey"] as const) : []),
        ...(account.authToken ? (["authToken"] as const) : []),
      ],
    }))
  }
  return out
}

/** Store a search-provider API key (and optional Google CX) in credentials.json. */
export function setSearchCredential(
  home: string,
  providerId: CliSearchProviderId,
  apiKey: string,
  fsx: CredentialsFs = realCredentialsFs,
  options: { cx?: string } = {}
): string {
  if (!(CLI_SEARCH_PROVIDER_IDS as readonly string[]).includes(providerId)) {
    throw new Error(`unsupported search provider: ${providerId}`)
  }
  if (!apiKey.trim()) throw new Error("apiKey must not be empty")
  return withLockedCredentials(home, fsx, (fsx) => {
    const current = readCredentials(home, fsx)
    const existing = current.searchProviders?.[providerId] ?? {}
    const next: CredentialsFile = {
      ...current,
      searchProviders: {
        ...(current.searchProviders ?? {}),
        [providerId]: {
          ...existing,
          apiKey,
          ...(options.cx?.trim() ? { cx: options.cx.trim() } : {}),
        },
      },
    }
    return writeCredentials(home, next, fsx)
  })
}

/** Remove one search-provider credential without touching model credentials. */
export function deleteSearchCredential(
  home: string,
  providerId: CliSearchProviderId,
  fsx: CredentialsFs = realCredentialsFs
): void {
  withLockedCredentials(home, fsx, (fsx) => {
    const current = readCredentials(home, fsx)
    if (!current.searchProviders?.[providerId]) return
    const searchProviders = { ...current.searchProviders }
    delete searchProviders[providerId]
    writeCredentials(home, { ...current, searchProviders }, fsx)
  })
}

/** List search-provider ids that currently have stored credentials. */
export function listSearchCredentialProviders(
  home: string,
  fsx: CredentialsFs = realCredentialsFs
): string[] {
  const current = readCredentials(home, fsx)
  return Object.keys(current.searchProviders ?? {}).sort()
}
