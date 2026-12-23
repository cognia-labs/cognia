import { getActiveAccountId } from "@/lib/accounts/active-account-id"
import type { KeyringStore } from "@/lib/credentials/keyring-store"
import { createKeyringStore } from "@/lib/credentials/keyring-store"
import { isHeadlessHost } from "@/lib/platform/detect"
import {
  createWebProviderSecretStore,
  deleteWebSecretsByPrefix,
} from "@/lib/settings/web-provider-secret-store"
import { isCapacitor, isTauri } from "@/lib/tauri"
import type { McpSecretRef, McpServer } from "@cognia/agent-config-types"

const MCP_CREDENTIAL_NAMESPACE = "mcp-credentials/v1"
/*
 * Each pattern also matches any name ENDING in `api[_-]?key`, case-blind.
 * Vendors prefix their key names — `modelApiKey`, `browserbaseApiKey`,
 * `--model-api-key` — and the segment-bounded alternatives alone let a
 * camelCase prefix through, which left the value persisted in plaintext.
 */
const SENSITIVE_NAME =
  /(?:^|[_-])(token|secret|password|passwd|api[_-]?key|authorization|credential)(?:$|[_-])|api[_-]?key$/i
const SENSITIVE_ARG =
  /^--?(?:token|secret|password|passwd|bearer|api[_-]?key|authorization|credential|[a-z0-9_-]*api[_-]?key|(?:access|oauth|refresh|id|auth|bearer|session|bot|pat|personal[_-]?access|api|mcp|ms365|github|gitlab|slack|google)[_-]?token|(?:client|app|webhook|signing|api|shared|jwt|oauth)[_-]?secret|(?:db|database|admin|user|proxy|smtp|ldap|redis|postgres|mysql|auth|basic)[_-]?pass(?:word|wd))(?:=|$)/i
const SENSITIVE_QUERY = /^(?:access_token|token|api[_-]?key|key|secret|password)$|api[_-]?key$/i

function sensitiveArgumentValueIndexes(args: unknown[]): Set<number> {
  const indexes = new Set<number>()
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]
    if (typeof value !== "string" || !SENSITIVE_ARG.test(value)) continue
    if (value.includes("=")) {
      indexes.add(index)
      continue
    }
    const next = args[index + 1]
    if (isMcpSecretRef(next) || (typeof next === "string" && !next.startsWith("-"))) {
      indexes.add(index + 1)
    }
  }
  return indexes
}

function createWebMcpCredentialStore(accountId?: string): KeyringStore {
  if (typeof indexedDB !== "undefined" && Boolean(globalThis.crypto?.subtle)) {
    const localAccountId = () => accountId ?? getActiveAccountId()
    const scopedName = (keyId: string) => `mcp-account:${localAccountId()}:${keyId}`
    const backing = createWebProviderSecretStore(undefined, {
      vaultPrefix: `keyring:${MCP_CREDENTIAL_NAMESPACE}:`,
      accountIdForName: (name) => {
        const prefix = "mcp-account:"
        if (!name.startsWith(prefix)) return undefined
        const rest = name.slice(prefix.length)
        const sep = rest.indexOf(":")
        return sep === -1 ? undefined : rest.slice(0, sep)
      },
    })
    return {
      save: (keyId, value) => backing.save(scopedName(keyId), value),
      load: (keyId) => backing.load(scopedName(keyId)),
      delete: (keyId) => backing.delete(scopedName(keyId)),
      isPersistent: () => true,
    }
  }
  return createKeyringStore(MCP_CREDENTIAL_NAMESPACE)
}

/** The account whose credentials an MCP server saved now belongs to. */
export const activeMcpCredentialAccount = (): string => getActiveAccountId()

/**
 * Remove every Web-persisted MCP credential belonging to `localAccountId`.
 * No-op on desktop/mobile/headless runtimes that store MCP secrets in OS
 * keyrings instead of the Web device-wrapped IndexedDB store.
 */
export async function purgeWebMcpCredentialsForAccount(localAccountId: string): Promise<number> {
  if (
    !localAccountId ||
    isTauri() ||
    isHeadlessHost() ||
    (typeof isCapacitor === "function" && isCapacitor())
  ) {
    return 0
  }
  if (typeof indexedDB === "undefined" || !globalThis.crypto?.subtle) return 0
  return deleteWebSecretsByPrefix(`mcp-account:${localAccountId}:`, {
    vaultPrefix: `keyring:${MCP_CREDENTIAL_NAMESPACE}:`,
    localAccountId,
  })
}

/**
 * The store behind MCP credentials. `accountId` pins the Web store to one
 * account; without it every call follows whichever account is active then, so
 * work that outlives an await must pass the account it started with.
 */
export function createMcpCredentialStore(accountId?: string): KeyringStore {
  if (isTauri() || isHeadlessHost() || (typeof isCapacitor === "function" && isCapacitor())) {
    return createKeyringStore(MCP_CREDENTIAL_NAMESPACE)
  }
  return createWebMcpCredentialStore(accountId)
}

export function isMcpSecretRef(value: unknown): value is McpSecretRef {
  return Boolean(
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    typeof (value as { secretRef?: unknown }).secretRef === "string"
  )
}

export function hasMcpSecretRefs(value: unknown): boolean {
  if (isMcpSecretRef(value)) return true
  if (Array.isArray(value)) return value.some(hasMcpSecretRefs)
  return Boolean(
    value &&
    typeof value === "object" &&
    Object.values(value as Record<string, unknown>).some(hasMcpSecretRefs)
  )
}

function urlContainsCredential(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.username || url.password) return true
    return [...url.searchParams.keys()].some((key) => SENSITIVE_QUERY.test(key))
  } catch {
    return false
  }
}

/** The keyring namespace that holds one server's own credentials. */
function serverSecretPrefix(serverId: string): string {
  return `mcp/${serverId}/`
}

function ref(serverId: string, path: string): McpSecretRef {
  return { secretRef: `${serverSecretPrefix(serverId)}${path}` }
}

/** Whether `reference` lives in `serverId`'s own keyring namespace. */
export function isOwnMcpSecretRef(serverId: string, reference: McpSecretRef): boolean {
  return reference.secretRef.startsWith(serverSecretPrefix(serverId))
}

async function persistVerified(
  store: KeyringStore,
  verifyStore: KeyringStore,
  target: McpSecretRef,
  value: string
): Promise<void> {
  await store.save(target.secretRef, value)
  if ((await verifyStore.load(target.secretRef)) !== value) {
    throw new Error(`MCP credential verification failed for ${target.secretRef}`)
  }
}

export interface McpSecretMigrationResult {
  server: McpServer
  migrated: number
  references: string[]
}

export interface McpExportRedactionResult {
  server: McpServer
  references: string[]
}

/** Build a portable definition plus a manifest of credentials the restore must supply. */
export function redactMcpServerForExport(server: McpServer): McpExportRedactionResult {
  const config = structuredClone(server.config) as Record<string, unknown>
  const references = new Set<string>()
  const redact = (path: string, value: unknown): McpSecretRef | unknown => {
    if (isMcpSecretRef(value)) {
      references.add(value.secretRef)
      return value
    }
    if (typeof value !== "string") return value
    const target = ref(server.id, path)
    references.add(target.secretRef)
    return target
  }

  for (const mapKey of ["env", "headers"] as const) {
    const map = config[mapKey]
    if (!map || typeof map !== "object" || Array.isArray(map)) continue
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      if (isMcpSecretRef(value) || (typeof value === "string" && SENSITIVE_NAME.test(key))) {
        ;(map as Record<string, unknown>)[key] = redact(
          `${mapKey}/${encodeURIComponent(key)}`,
          value
        )
      }
    }
  }
  if (Array.isArray(config.args)) {
    const sensitiveIndexes = sensitiveArgumentValueIndexes(config.args)
    config.args = config.args.map((value, index) =>
      isMcpSecretRef(value) || sensitiveIndexes.has(index) ? redact(`args/${index}`, value) : value
    )
  }
  if (
    isMcpSecretRef(config.url) ||
    (typeof config.url === "string" && urlContainsCredential(config.url))
  ) {
    config.url = redact("url", config.url)
  }
  return {
    server: { ...server, config: config as never },
    references: [...references].sort(),
  }
}

/**
 * Move sensitive values out of a server definition. The returned row is safe
 * to persist only after every keyring write has been read back successfully.
 */
export async function externalizeMcpSecrets(
  server: McpServer,
  store?: KeyringStore,
  options: { ignoredPaths?: ReadonlySet<string> } = {}
): Promise<McpSecretMigrationResult> {
  const writerStore = store ?? createMcpCredentialStore()
  // When using the default store, verify readback through an independent
  // instance so a per-instance memory trap cannot pass verification.
  const verifyStore = store ?? createMcpCredentialStore()
  const config = structuredClone(server.config) as Record<string, unknown>
  const references: string[] = []

  const move = async (path: string, value: string): Promise<McpSecretRef> => {
    const target = ref(server.id, path)
    await persistVerified(writerStore, verifyStore, target, value)
    references.push(target.secretRef)
    return target
  }

  for (const mapKey of ["env", "headers"] as const) {
    const map = config[mapKey]
    if (!map || typeof map !== "object" || Array.isArray(map)) continue
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      if (
        typeof value === "string" &&
        SENSITIVE_NAME.test(key) &&
        !options.ignoredPaths?.has(`${mapKey}/${key}`)
      ) {
        ;(map as Record<string, unknown>)[key] = await move(
          `${mapKey}/${encodeURIComponent(key)}`,
          value
        )
      }
    }
  }

  if (Array.isArray(config.args)) {
    const sensitiveIndexes = sensitiveArgumentValueIndexes(config.args)
    for (let index = 0; index < config.args.length; index += 1) {
      const value = config.args[index]
      if (
        typeof value === "string" &&
        sensitiveIndexes.has(index) &&
        !options.ignoredPaths?.has(`args/${index}`)
      ) {
        config.args[index] = await move(`args/${index}`, value)
      }
    }
  }

  if (
    typeof config.url === "string" &&
    urlContainsCredential(config.url) &&
    !options.ignoredPaths?.has("url")
  ) {
    config.url = await move("url", config.url)
  }

  if (references.length === 0) return { server, migrated: 0, references }
  const now = Date.now()
  return {
    server: {
      ...server,
      config: config as never,
      credentialVersion: (server.credentialVersion ?? 0) + 1,
      updatedAt: now,
    },
    migrated: references.length,
    references,
  }
}

/**
 * Give a server its own copy of every credential its definition borrows from
 * another server's namespace.
 *
 * A duplicated server, or a definition edited in JSON, can carry a SecretRef
 * that still points at `mcp/<other id>/…`. Left in place, the two rows share
 * one keyring entry: deleting either would erase the other's credential, and
 * rotating one would silently change the other. Each borrowed value is copied
 * to the same path under this server's id and the reference rewritten, so
 * every stored row only ever references its own namespace. A borrowed
 * reference whose value is gone fails here, the same way connecting with it
 * would, instead of being persisted as a dangling reference.
 */
export async function adoptForeignMcpSecretRefs(
  server: McpServer,
  store?: KeyringStore
): Promise<McpSecretMigrationResult> {
  const writerStore = store ?? createMcpCredentialStore()
  const verifyStore = store ?? createMcpCredentialStore()
  const config = structuredClone(server.config) as Record<string, unknown>
  const references: string[] = []

  const adopt = async (path: string, value: unknown): Promise<unknown> => {
    if (!isMcpSecretRef(value) || isOwnMcpSecretRef(server.id, value)) return value
    const secret = await writerStore.load(value.secretRef)
    if (secret === null) {
      throw new Error(`MCP credential is unavailable: ${value.secretRef}`)
    }
    const target = ref(server.id, path)
    await persistVerified(writerStore, verifyStore, target, secret)
    references.push(target.secretRef)
    return target
  }

  for (const mapKey of ["env", "headers"] as const) {
    const map = config[mapKey]
    if (!map || typeof map !== "object" || Array.isArray(map)) continue
    for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
      ;(map as Record<string, unknown>)[key] = await adopt(
        `${mapKey}/${encodeURIComponent(key)}`,
        value
      )
    }
  }
  if (Array.isArray(config.args)) {
    for (let index = 0; index < config.args.length; index += 1) {
      config.args[index] = await adopt(`args/${index}`, config.args[index])
    }
  }
  if (config.url !== undefined) config.url = await adopt("url", config.url)

  if (references.length === 0) return { server, migrated: 0, references }
  return {
    server: {
      ...server,
      config: config as never,
      credentialVersion: (server.credentialVersion ?? 0) + 1,
      updatedAt: Date.now(),
    },
    migrated: references.length,
    references,
  }
}

async function resolveValue(value: unknown, store: KeyringStore): Promise<unknown> {
  if (isMcpSecretRef(value)) {
    const secret = await store.load(value.secretRef)
    if (secret === null) {
      throw new Error(`MCP credential is unavailable: ${value.secretRef}`)
    }
    return secret
  }
  if (Array.isArray(value)) return Promise.all(value.map((entry) => resolveValue(entry, store)))
  if (value && typeof value === "object") {
    const entries = await Promise.all(
      Object.entries(value as Record<string, unknown>).map(async ([key, entry]) => [
        key,
        await resolveValue(entry, store),
      ])
    )
    return Object.fromEntries(entries)
  }
  return value
}

/** Resolve references at the trusted host immediately before connecting/projecting. */
export async function resolveMcpSecrets(
  config: McpServer["config"],
  store: KeyringStore = createMcpCredentialStore()
): Promise<Record<string, unknown>> {
  return (await resolveValue(config, store)) as Record<string, unknown>
}

/**
 * The keyring entries a server owns.
 *
 * Only references under the server's own `mcp/<id>/` namespace count: a
 * reference into another server's namespace (a row stored before
 * {@link adoptForeignMcpSecretRefs} existed) belongs to that server, and
 * deleting this row must never take its credential with it.
 */
export function ownMcpSecretRefs(server: McpServer): string[] {
  return redactMcpServerForExport(server).references.filter((reference) =>
    isOwnMcpSecretRef(server.id, { secretRef: reference })
  )
}

/** Erase the keyring values a server owns ({@link ownMcpSecretRefs}). */
export async function deleteMcpCredentials(
  server: McpServer,
  store: KeyringStore = createMcpCredentialStore()
): Promise<number> {
  const references = ownMcpSecretRefs(server)
  await Promise.all(references.map((reference) => store.delete(reference)))
  return references.length
}
