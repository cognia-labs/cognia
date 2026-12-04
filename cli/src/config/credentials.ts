/**
 * Credential + config writers for `cognia-agent auth` / `config`.
 *
 * Secrets land in `~/.cognia/credentials.json` with 0600 perms so a shared
 * `config.json` never has to carry an API key. All filesystem effects go
 * through an injectable {@link CredentialsFs} so the writers unit-test without
 * touching real disk.
 */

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
  write: (absPath: string, content: string, mode: number) => void
  mkdirp: (dir: string) => void
  dirname: (absPath: string) => string
  /** Optional cross-process lock around read-modify-write mutations (F22). */
  withLock?: <T>(lockPath: string, task: () => T) => T
}

const CREDENTIALS_LOCK_WAIT_MS = 5_000
const CREDENTIALS_LOCK_STALE_MS = 30_000

interface LockRecord {
  pid: number
  at: number
  token: string
}

function processGone(pid: number): boolean {
  if (process.platform === "win32") return false
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}

function lockIsStale(raw: Buffer, modifiedMs: number): boolean {
  let record: LockRecord | null = null
  try {
    const value = JSON.parse(raw.toString("utf8")) as Partial<LockRecord>
    if (
      Number.isSafeInteger(value.pid) &&
      typeof value.at === "number" &&
      typeof value.token === "string"
    ) {
      record = value as LockRecord
    }
  } catch {
    record = null
  }
  if (!record) return Date.now() - modifiedMs > CREDENTIALS_LOCK_STALE_MS
  return processGone(record.pid) || Date.now() - record.at > CREDENTIALS_LOCK_STALE_MS
}

function reapStaleLock(lock: string, judged: Buffer): void {
  const aside = `${lock}.stale.${randomBytes(16).toString("hex")}`
  try {
    fs.renameSync(lock, aside)
  } catch {
    return
  }
  let moved: Buffer | null = null
  try {
    moved = fs.readFileSync(aside)
  } catch {
    moved = null
  }
  if (!moved || !moved.equals(judged)) {
    try {
      fs.linkSync(aside, lock)
    } catch {
      // Another writer took the lock meanwhile.
    }
  }
  fs.rmSync(aside, { force: true })
}

function tryCreateLock(lock: string, token: string): boolean {
  const temporary = `${lock}.${process.pid}.${token}.tmp`
  try {
    fs.writeFileSync(
      temporary,
      JSON.stringify({ pid: process.pid, at: Date.now(), token } satisfies LockRecord),
      { mode: 0o600, flag: "wx" }
    )
    try {
      fs.linkSync(temporary, lock)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
      throw error
    }
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    const until = Date.now() + ms
    while (Date.now() < until) {
      // Fallback spin if SharedArrayBuffer is disabled.
    }
  }
}

function withCredentialsLock<T>(lockPath: string, task: () => T): T {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })
  const token = randomBytes(16).toString("hex")
  const deadline = Date.now() + CREDENTIALS_LOCK_WAIT_MS
  let acquired = false
  while (!acquired) {
    if (tryCreateLock(lockPath, token)) {
      acquired = true
      break
    }
    try {
      const stat = fs.statSync(lockPath)
      const raw = fs.readFileSync(lockPath)
      if (lockIsStale(raw, stat.mtimeMs)) {
        reapStaleLock(lockPath, raw)
        continue
      }
    } catch {
      // Lock disappeared between EEXIST and stat/read; retry immediately.
      continue
    }
    if (Date.now() >= deadline) {
      throw new Error("credentials.json is busy: timed out waiting for file lock")
    }
    sleepSync(20)
  }
  try {
    return task()
  } finally {
    try {
      const current = JSON.parse(fs.readFileSync(lockPath, "utf8")) as Partial<LockRecord>
      if (current.token === token) fs.rmSync(lockPath, { force: true })
    } catch {
      // Already removed or replaced.
    }
  }
}

/** Write atomically via a private sibling temp file (0600 from creation) + fsync + rename (F22). */
function writeAtomicFile(target: string, content: string, mode: number): void {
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
  write: (p, content, mode) => {
    writeAtomicFile(p, content, mode)
  },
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

function withLockedCredentials<T>(home: string, fsx: CredentialsFs, task: () => T): T {
  const lockPath = `${credentialsPath(home)}.lock`
  if (fsx.withLock) return fsx.withLock(lockPath, task)
  return task()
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
  return withLockedCredentials(home, fsx, () => {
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
  return withLockedCredentials(home, fsx, () => {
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
  return withLockedCredentials(home, fsx, () => {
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
  withLockedCredentials(home, fsx, () => {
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
