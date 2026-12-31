/**
 * Canonical personal data source presets and MCP provisioning helpers (`F7`).
 *
 * Bridges built-in Lark CLI capabilities (`lark.calendar.*`, `lark.task.*`) and
 * standard stdio MCP servers for Gmail, Google Calendar, and Microsoft 365 /
 * Outlook behind one guided setup contract:
 *  - Secrets are persisted exclusively through `createMcpServer` /
 *    `updateMcpServer` -> `externalizeMcpSecrets` into the OS keyring
 *    (`mcp/<serverId>/env/<KEY>`), never stored as plaintext in Dexie.
 *  - Outbound write tools (`send_email`, `send_mail`, `reply_email`,
 *    `forward_email`, `send_calendar_invite`) are registered in
 *    `lib/policy/risk/outbound-tools.ts` so ADR-0239 recipient enforcement (`F2`)
 *    governs them automatically.
 */

import type { McpConfigValue, McpServer } from "@cognia/agent-config-types"
import { hasNoLeakingPii, normalizeForRedaction } from "@cognia/redact"
import type { KeyringStore } from "@/lib/credentials/keyring-store"
import { createMcpCredentialStore } from "@/lib/mcp/credentials"
import {
  createMcpServer,
  listMcpServers,
  reviewMcpServer,
  updateMcpServer,
} from "@/lib/db/mcp-servers"
import { captureDatabaseScope, type DatabaseScopeSnapshot } from "@/lib/db/schema"
import { externalizeMcpSecrets, isMcpSecretRef } from "@/lib/mcp/credentials"
import { normalizeMcpNamespace } from "@/lib/mcp/server-definition"

export type PersonalDataSourceId = "lark" | "gmail" | "google-calendar" | "outlook"

export interface PersonalDataSourcePreset {
  id: PersonalDataSourceId
  kind: "builtin-cli" | "mcp-stdio"
  mcpServerName?: string
  defaultCommand: string
  defaultArgs: readonly string[]
  /** Interactive CLI sign-in / OAuth command required by the upstream server. */
  authCommandHint?: string
  /** Non-secret file path env var read by the upstream MCP server (e.g. OAuth keys JSON). */
  configEnvKey?: string
  /** Secret token env var externalized into OS keyring (`externalizeMcpSecrets`). */
  secretEnvKey?: string
  readCapabilities: readonly string[]
  /** Minimum read-only tools/capabilities that must verify before reporting `ready`. */
  requiredReadCapabilities: readonly string[]
  /** Acceptable alternative tool names for a required read capability. */
  requiredReadCapabilityAlternatives?: Readonly<Record<string, readonly string[]>>
  outboundWriteTools: readonly string[]
  docsUrl: string
}

/**
 * Canonical tool-name normalization shared between health probing and
 * Radar signal collection, unifying hyphen/underscore variants.
 */
export function normalizePersonalToolName(name: string): string {
  const trimmed = name.trim().toLowerCase()
  const bare = trimmed.includes("__") ? trimmed.slice(trimmed.lastIndexOf("__") + 2) : trimmed
  return bare.replace(/[-_]+/g, "_")
}

/**
 * Legacy env keys written by earlier preset revisions that upstream MCP servers
 * never read. Stripped automatically on save so historical rows cannot stay
 * stuck in `reauth_required` or leak obsolete secrets into child processes (B2).
 */
export const LEGACY_OBSOLETE_SECRET_KEYS: readonly string[] = [
  "GMAIL_CLIENT_SECRET",
  "GOOGLE_CALENDAR_CLIENT_SECRET",
  "MS365_CLIENT_SECRET",
]

export type PersonalSourcePathErrorCode = "multiline" | "json_or_secret" | "pii"

export class PersonalSourcePathError extends Error {
  readonly code: PersonalSourcePathErrorCode
  constructor(code: PersonalSourcePathErrorCode, message: string) {
    super(message)
    this.name = "PersonalSourcePathError"
    this.code = code
  }
}

const SECRET_LIKE_PATH_VALUE_RE =
  /(?:^|[\s"'=:,;([{\/\\`])(?:GOCSPX-[A-Za-z0-9_-]+|ya29\.[A-Za-z0-9._-]+|1\/\/[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|Bearer\s+\S+|-----BEGIN\b)/i

const JSON_CREDENTIAL_FRAGMENT_RE =
  /["']?(?:client[_-]?secret|clientSecret|private[_-]?key|privateKey|refresh[_-]?token|refreshToken|access[_-]?token|accessToken|id[_-]?token|idToken|app[_-]?secret|appSecret|api[_-]?key|apiKey|secret|token|password)["']?\s*[:=]/i

// Explicitly scoped to country-code phones and CN mobile (contiguous or dash/space separated)
// so legitimate 10-digit timestamps, build dates, and GCP Project Numbers are never rejected.
const PHONE_PII_PATH_RE =
  /(?:^|[^\d])(?:\+\d{1,3}[\s-]?(?:\d[\s-]?){7,13}\d|1[3-9]\d[\s-]?\d{4}[\s-]?\d{4})(?:[^\d]|$)/

/**
 * Validate a plain file-path env value (`GMAIL_OAUTH_PATH`,
 * `GOOGLE_OAUTH_CREDENTIALS`) so pasted OAuth JSON blobs, single-line JSON/env
 * secret fragments, tokens, or PII are rejected before ever reaching
 * unencrypted `db.mcpServers` (B1).
 */
export function validatePersonalSourcePathValue(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  if (/[\r\n]/.test(trimmed)) {
    throw new PersonalSourcePathError(
      "multiline",
      "OAuth credentials path must be a single-line file path, not file contents."
    )
  }
  const normalized = normalizeForRedaction(trimmed)
  if (
    normalized.includes("{") ||
    normalized.includes("}") ||
    SECRET_LIKE_PATH_VALUE_RE.test(normalized) ||
    JSON_CREDENTIAL_FRAGMENT_RE.test(normalized)
  ) {
    throw new PersonalSourcePathError(
      "json_or_secret",
      "Enter the local file path to gcp-oauth.keys.json, not raw JSON or secret tokens."
    )
  }
  if (!hasNoLeakingPii(normalized) || PHONE_PII_PATH_RE.test(normalized)) {
    throw new PersonalSourcePathError(
      "pii",
      "OAuth credentials path appears to contain a secret or personal identifier."
    )
  }
  return normalized
}

export const PERSONAL_DATA_SOURCE_PRESETS: readonly PersonalDataSourcePreset[] = [
  {
    id: "lark",
    kind: "builtin-cli",
    defaultCommand: "lark-cli",
    defaultArgs: ["auth", "login"],
    authCommandHint: "lark-cli auth login",
    readCapabilities: [
      "lark.calendar.agenda_today",
      "lark.calendar.list_events",
      "lark.task.list_my_tasks",
    ],
    requiredReadCapabilities: ["lark.calendar.agenda_today", "lark.task.list_my_tasks"],
    outboundWriteTools: [
      "lark_calendar_create_event",
      "lark_calendar_update_event",
      "lark_calendar_rsvp",
      "lark_calendar_delete_event",
      "lark_calendar_book_room",
      "lark_task_assign",
      "lark_task_create",
      "lark_task_add_to_tasklist",
      "lark_task_create",
    ],
    docsUrl: "https://open.feishu.cn/document/home/index",
  },
  {
    id: "gmail",
    kind: "mcp-stdio",
    mcpServerName: "personal-gmail",
    defaultCommand: "npx",
    defaultArgs: ["-y", "@gongrzhe/server-gmail-autoauth-mcp"],
    authCommandHint: "npx -y @gongrzhe/server-gmail-autoauth-mcp auth",
    configEnvKey: "GMAIL_OAUTH_PATH",
    readCapabilities: ["search_emails", "read_email", "list_email_labels"],
    requiredReadCapabilities: ["search_emails", "read_email"],
    outboundWriteTools: ["send_email", "mcp__personal-gmail__create_filter"],
    docsUrl: "https://github.com/GongRzhe/Gmail-MCP-Server",
  },
  {
    id: "google-calendar",
    kind: "mcp-stdio",
    mcpServerName: "personal-google-calendar",
    defaultCommand: "npx",
    defaultArgs: ["-y", "@cocal/google-calendar-mcp"],
    authCommandHint: "npx -y @cocal/google-calendar-mcp auth",
    configEnvKey: "GOOGLE_OAUTH_CREDENTIALS",
    readCapabilities: ["list-calendars", "list-events", "get-freebusy"],
    requiredReadCapabilities: ["list-events"],
    outboundWriteTools: [
      "mcp__personal-google-calendar__create-event",
      "mcp__personal-google-calendar__create-events",
      "mcp__personal-google-calendar__update-event",
      "mcp__personal-google-calendar__delete-event",
      "mcp__personal-google-calendar__respond-to-event",
    ],
    docsUrl: "https://github.com/nspady/google-calendar-mcp",
  },
  {
    id: "outlook",
    kind: "mcp-stdio",
    mcpServerName: "personal-outlook",
    defaultCommand: "npx",
    defaultArgs: ["-y", "@softeria/ms-365-mcp-server"],
    authCommandHint: "npx -y @softeria/ms-365-mcp-server --login",
    secretEnvKey: "MS365_MCP_OAUTH_TOKEN",
    readCapabilities: [
      "list-mail-messages",
      "get-calendar-view",
      "list-calendar-events",
      "list-todo-task-lists",
      "list-todo-tasks",
    ],
    requiredReadCapabilities: [
      "list-mail-messages",
      "get-calendar-view",
      "list-todo-task-lists",
      "list-todo-tasks",
    ],
    requiredReadCapabilityAlternatives: {
      "get-calendar-view": ["list-calendar-events"],
    },
    outboundWriteTools: [
      "send-mail",
      "reply-mail-message",
      "reply-all-mail-message",
      "forward-mail-message",
      "send-draft-message",
      "create-mail-rule",
      "update-mail-rule",
      "create-calendar-event",
      "create-specific-calendar-event",
      "update-calendar-event",
      "update-specific-calendar-event",
      "forward-calendar-event",
      "cancel-calendar-event",
      "delete-calendar-event",
      "delete-specific-calendar-event",
      "accept-calendar-event",
      "decline-calendar-event",
      "tentatively-accept-calendar-event",
      "create-my-calendar-permission",
      "update-my-calendar-permission",
      "graph-batch",
      "share-drive-item",
      "create-drive-item-share-link",
      "mcp__personal-outlook__create-subscription",
    ],
    docsUrl: "https://github.com/Softeria/ms-365-mcp-server",
  },
]

export function getPersonalDataSourcePreset(id: PersonalDataSourceId): PersonalDataSourcePreset {
  const found = PERSONAL_DATA_SOURCE_PRESETS.find((preset) => preset.id === id)
  if (!found) {
    throw new Error(`Unknown personal data source preset: ${id}`)
  }
  return found
}

/** Arguments typed on one line. Quotes keep one together; a backslash is a path's own. */
export function parseCommandArgsLine(raw: string): string[] {
  return [...raw.matchAll(/(?:"[^"]*"|'[^']*'|[^\s])+/g)].map(([part]) =>
    part.replace(/"([^"]*)"|'([^']*)'/g, (_, double?: string, single?: string) =>
      String(double ?? single)
    )
  )
}

/** The line {@link parseCommandArgsLine} reads back as the same arguments. */
export function formatCommandArgsLine(args: readonly string[]): string {
  return args
    .map((arg) =>
      arg !== "" && !/[\s"']/.test(arg)
        ? arg
        : arg.includes('"')
          ? `'${arg.split("'").join(`'"'"'`)}'`
          : `"${arg}"`
    )
    .join(" ")
}

/** The server a source goes through, among the ones that are set up. */
export function serverOfSource(
  servers: readonly McpServer[],
  sourceId: PersonalDataSourceId
): McpServer | undefined {
  const { mcpServerName } = getPersonalDataSourcePreset(sourceId)
  if (!mcpServerName) return undefined
  const targetNs = normalizeMcpNamespace(mcpServerName)
  return servers.find((row) => normalizeMcpNamespace(row.name) === targetNs)
}

export async function findPersonalSourceMcpServer(
  sourceId: PersonalDataSourceId
): Promise<McpServer | undefined> {
  if (!getPersonalDataSourcePreset(sourceId).mcpServerName) return undefined
  return serverOfSource(await listMcpServers(), sourceId)
}

/** Switched on, and reviewed by the person. */
export function isUsableMcpServer(server: McpServer | undefined): server is McpServer {
  if (!server?.enabled) return false
  const trustState = server.trust?.state ?? "legacy"
  return trustState === "trusted" || trustState === "legacy"
}

export interface UpsertPersonalSourceMcpInput {
  sourceId: Exclude<PersonalDataSourceId, "lark">
  displayName?: string
  command?: string
  args?: readonly McpConfigValue[]
  /** Plain path value persisted under `preset.configEnvKey` (e.g. OAuth keys JSON path). */
  configEnvValue?: string
  /** Secret value externalized to OS keyring under `preset.secretEnvKey`. */
  secretValue?: string
  /** Explicitly delete any stored keyring secret under `preset.secretEnvKey` (B2). */
  clearSecret?: boolean
  enabled?: boolean
  credentialStore?: KeyringStore
  /** The account the person saved it in; the one that is active now unless given. */
  scope?: DatabaseScopeSnapshot
}

/**
 * Create or update the canonical MCP server row for a personal data source.
 * Any provided `secretValue` is externalized to the keyring store before
 * persisting, leaving only `{ secretRef }` in IndexedDB. An account switch
 * before it is done ends it with `DatabaseScopeChangedError`, and the other
 * account gets nothing.
 */
export async function upsertPersonalSourceMcpServer(
  input: UpsertPersonalSourceMcpInput
): Promise<McpServer> {
  const preset = getPersonalDataSourcePreset(input.sourceId)
  if (preset.kind !== "mcp-stdio" || !preset.mcpServerName) {
    throw new Error(`Preset ${input.sourceId} does not use an MCP stdio server`)
  }
  const scope = input.scope ?? captureDatabaseScope()
  scope.assertActive()

  const existing = await findPersonalSourceMcpServer(input.sourceId)
  scope.assertActive()
  const existingCfg =
    existing?.config && typeof existing.config === "object"
      ? (existing.config as Record<string, unknown>)
      : {}
  const existingArgs = Array.isArray(existingCfg.args)
    ? (existingCfg.args as McpConfigValue[])
    : undefined

  const command = input.command?.trim() || preset.defaultCommand
  const args: McpConfigValue[] =
    input.args !== undefined
      ? [...input.args]
      : existingArgs !== undefined
        ? [...existingArgs]
        : [...preset.defaultArgs]
  const enabled = input.enabled ?? true

  const existingEnv =
    existingCfg.env && typeof existingCfg.env === "object"
      ? (existingCfg.env as Record<string, McpConfigValue>)
      : {}

  const env: Record<string, McpConfigValue> = { ...existingEnv }
  const secretRefsToDelete: string[] = []
  for (const legacyKey of LEGACY_OBSOLETE_SECRET_KEYS) {
    if (legacyKey in env) {
      const prevVal = env[legacyKey]
      if (isMcpSecretRef(prevVal)) secretRefsToDelete.push(prevVal.secretRef)
      delete env[legacyKey]
    }
  }

  if (preset.configEnvKey && input.configEnvValue !== undefined) {
    const validatedPath = validatePersonalSourcePathValue(input.configEnvValue)
    if (validatedPath) {
      env[preset.configEnvKey] = validatedPath
    } else {
      delete env[preset.configEnvKey]
    }
  }

  let rotatedSecret = false
  if (preset.secretEnvKey) {
    const trimmedSecret = input.secretValue?.trim()
    if (input.clearSecret) {
      const prevVal = env[preset.secretEnvKey]
      if (isMcpSecretRef(prevVal)) secretRefsToDelete.push(prevVal.secretRef)
      delete env[preset.secretEnvKey]
      rotatedSecret = true
    } else if (trimmedSecret) {
      env[preset.secretEnvKey] = trimmedSecret
      rotatedSecret = true
    } else if (
      existingEnv[preset.secretEnvKey] &&
      isMcpSecretRef(existingEnv[preset.secretEnvKey])
    ) {
      env[preset.secretEnvKey] = existingEnv[preset.secretEnvKey]
    }
  }

  // Preserve non-managed fields on existing stdio config (e.g. `cwd`, B6).
  const preservedFields: Record<string, unknown> = {}
  if (typeof existingCfg.cwd === "string" && existingCfg.cwd.trim()) {
    preservedFields.cwd = existingCfg.cwd
  }
  const baseConfig = {
    ...preservedFields,
    command,
    args,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  }

  const cleanupStore = input.credentialStore ?? createMcpCredentialStore()
  const deleteOrphanSecrets = async () => {
    for (const refKey of secretRefsToDelete) {
      await cleanupStore.delete(refKey).catch(() => undefined)
    }
  }

  if (!existing) {
    let created = await createMcpServer({
      name: preset.mcpServerName,
      displayName: input.displayName?.trim() || preset.mcpServerName,
      transport: "stdio",
      config: input.credentialStore ? { ...preservedFields, command, args } : baseConfig,
      enabled,
    })
    if (input.credentialStore && Object.keys(env).length > 0) {
      const migrated = await externalizeMcpSecrets(
        { ...created, config: baseConfig },
        input.credentialStore
      )
      scope.assertActive()
      await updateMcpServer(created.id, {
        config: migrated.server.config,
      })
    }
    scope.assertActive()
    await reviewMcpServer(created.id, true)
    scope.assertActive()
    await updateMcpServer(created.id, { enabled })
    await deleteOrphanSecrets()
    scope.assertActive()
    created = (await findPersonalSourceMcpServer(input.sourceId)) ?? created
    return created
  }

  const migrated = input.credentialStore
    ? await externalizeMcpSecrets({ ...existing, config: baseConfig }, input.credentialStore)
    : undefined
  const configForUpdate = migrated ? migrated.server.config : baseConfig
  const nextCredentialVersion = rotatedSecret
    ? Math.max((existing.credentialVersion ?? 0) + 1, migrated?.server.credentialVersion ?? 0)
    : undefined

  scope.assertActive()
  await updateMcpServer(existing.id, {
    ...(input.displayName?.trim() ? { displayName: input.displayName.trim() } : {}),
    config: configForUpdate,
    ...(nextCredentialVersion !== undefined ? { credentialVersion: nextCredentialVersion } : {}),
  })
  scope.assertActive()
  await reviewMcpServer(existing.id, true)
  scope.assertActive()
  await updateMcpServer(existing.id, { enabled })
  await deleteOrphanSecrets()
  scope.assertActive()
  return (await findPersonalSourceMcpServer(input.sourceId))!
}

export async function setPersonalSourceEnabled(
  sourceId: Exclude<PersonalDataSourceId, "lark">,
  enabled: boolean,
  scope: DatabaseScopeSnapshot = captureDatabaseScope()
): Promise<boolean> {
  scope.assertActive()
  const existing = await findPersonalSourceMcpServer(sourceId)
  scope.assertActive()
  if (!existing) return false
  if (enabled && existing.trust?.state !== "trusted" && existing.trust?.state !== "legacy") {
    await reviewMcpServer(existing.id, true)
    scope.assertActive()
  }
  await updateMcpServer(existing.id, { enabled })
  return true
}
