/**
 * Projects discovered MCP resources and prompts into interactive chat surfaces.
 *
 * Registers MCP resources as `@mention` DocsProviders and MCP prompts as
 * `/mcp__<server>__<prompt>` slash commands, resolving current server rows
 * and secrets dynamically through the MCP runtime gateway.
 */

import type { McpCapabilityCacheRow, McpServer } from "@cognia/agent-config-types"

import {
  DocsProviderError,
  getDocsProvider,
  registerDocsProvider,
  unregisterDocsProvider,
  type DocsProvider,
  type RemoteDocContent,
} from "@/lib/docs-providers"
import {
  getAccountEpoch,
  isCurrentAccountEpoch,
  registerAccountTeardownHook,
} from "@/lib/accounts/switch-barrier"
import { getDb } from "@/lib/db/schema"
import {
  filterActiveMcpConnections,
  getActiveManagedMcpConnection,
} from "@/lib/db/external-services"
import { getMcpServer } from "@/lib/db/mcp-servers"
import type { PersonalCredentialContext } from "@/lib/execution/personal-credential"
import { resolveMcpRuntimeCredential } from "@/lib/mcp/credential-resolver"
import { defaultMcpRuntimeGateway } from "@/lib/mcp/runtime-gateway"
import {
  canRunMcpServer,
  mcpChatTokenPart,
  mcpResourceMentionPrefix,
} from "@/lib/mcp/server-definition"
import {
  registerSlashCommand,
  slashCommandCredentialContext,
  unregisterSlashCommand,
} from "@/lib/slash-commands/registry"

type Discovery = Pick<McpCapabilityCacheRow, "resources" | "prompts">

interface RegisteredMcpChatSurface {
  pluginId: string
  docsProviderId: string
  commandIds: string[]
}

const registrations = new Map<string, RegisteredMcpChatSurface>()

/**
 * The server as the Registry holds it NOW, its sign-in attached. These entry
 * points outlive the discovery that registered them, so the snapshot captured
 * then may since have been disabled, blocked or deleted; the gateway's policy
 * check can only judge the row it is given.
 *
 * `credentialContext` says whose personal OAuth token may be attached: the
 * Host's direct UI action, or the run a command was dispatched under. A
 * refusal propagates. Sending the request without the token instead would
 * turn every refused (or merely unattributed) call into a silent 401 and hide
 * why.
 */
async function resolvedServer(
  registered: McpServer,
  credentialContext: PersonalCredentialContext | undefined
): Promise<{
  server: McpServer
  refreshAuth?: () => Promise<{ server?: McpServer }>
}> {
  const server = await getMcpServer(registered.id)
  if (!server) throw new Error(`MCP server ${registered.name} is no longer configured`)
  return resolveMcpRuntimeCredential(server, { credentialContext })
}

function textFromPromptContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!content || typeof content !== "object") return JSON.stringify(content)
  const record = content as Record<string, unknown>
  if (record.type === "text" && typeof record.text === "string") return record.text
  if (record.type === "resource" && record.resource && typeof record.resource === "object") {
    const resource = record.resource as Record<string, unknown>
    if (typeof resource.text === "string") return resource.text
  }
  return JSON.stringify(content)
}

function parsePromptArguments(
  raw: string,
  definitions: NonNullable<McpCapabilityCacheRow["prompts"][number]["arguments"]>
): Record<string, string> {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("MCP prompt arguments must be a JSON object")
    }
    const values = Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).map(([key, value]) => [key, String(value)])
    )
    const known = new Set(definitions.map((definition) => definition.name))
    const unknown = Object.keys(values).find((key) => !known.has(key))
    if (unknown) throw new Error(`Unknown MCP prompt argument: ${unknown}`)
    return values
  }
  if (definitions.length === 1) return { [definitions[0].name]: trimmed }
  throw new Error("Use a JSON object for MCP prompts with multiple arguments")
}

function validateRequiredPromptArguments(
  values: Record<string, string>,
  definitions: NonNullable<McpCapabilityCacheRow["prompts"][number]["arguments"]>
): void {
  const missing = definitions.find((definition) => definition.required && !values[definition.name])
  if (missing) throw new Error(`Missing required MCP prompt argument: ${missing.name}`)
}

function createResourceProvider(server: McpServer, discovery: Discovery): DocsProvider {
  const resources = new Map(discovery.resources.map((resource) => [resource.uri, resource]))
  const providerId = `mcp:${server.id}`
  return {
    id: providerId,
    mentionPrefix: mcpResourceMentionPrefix(server),
    kinds: ["resource"],
    hosts: ["tauri", "web", "headless"],
    async listAccounts() {
      const current = await getMcpServer(server.id).catch(() => server)
      if (!current || !canRunMcpServer(current)) return []
      return [{ id: current.id, label: current.displayName || current.name }]
    },
    matchRef(input) {
      const uri = input.trim()
      const resource = resources.get(uri)
      return resource
        ? {
            kind: "resource",
            id: uri,
            url: uri,
            sublabel: resource.description,
          }
        : null
    },
    async search(query, options) {
      const needle = query.trim().toLowerCase()
      return [...resources.values()]
        .filter((resource) =>
          [resource.name, resource.description, resource.uri].some((value) =>
            value?.toLowerCase().includes(needle)
          )
        )
        .slice(0, options.limit)
        .map((resource) => ({
          providerId,
          kind: "resource" as const,
          id: resource.uri,
          title: resource.name || resource.uri,
          url: resource.uri,
          sublabel: resource.description,
        }))
    },
    async fetch(ref, options): Promise<RemoteDocContent> {
      if (options.accountId !== server.id || !resources.has(ref.id)) {
        throw new DocsProviderError("invalidRef")
      }
      const scopeId = `chat-resource:${server.id}`
      // The Host caller says who this read is for (the composer's own pick
      // passes the local person's direct-UI proof); nothing here invents one.
      const prepared = await resolvedServer(server, options.credentialContext)
      const result = await defaultMcpRuntimeGateway.readResource({
        scopeId,
        server: prepared.server,
        uri: ref.id,
        signal: options.signal,
        surface: "chat",
        interactive: true,
        refreshAuth: prepared.refreshAuth,
      })
      const text = result.contents
        .map((content) => content.text)
        .filter((value): value is string => typeof value === "string")
        .join("\n\n")
      if (!text) throw new DocsProviderError("unsupportedType")
      const resource = resources.get(ref.id)
      return {
        ref,
        title: resource?.name || ref.title || ref.id,
        text,
        format: resource?.mimeType === "text/markdown" ? "markdown" : "text",
      }
    },
  }
}

/**
 * Project discovered MCP `resources` (as `@mention` DocsProvider) and `prompts`
 * (as `/mcp__<server>__<prompt>` slash commands) into chat for ANY enabled MCP
 * server — both plugin-managed and ordinary user-configured servers.
 */
export function syncMcpChatSurfaces(server: McpServer, discovery: Discovery): void {
  unregisterMcpChatSurfaces(server.id)
  // The same rule the gateway enforces at call time: a pending-review or
  // blocked server offers no entry point that would only be refused.
  if (!canRunMcpServer(server)) return
  if (discovery.resources.length === 0 && discovery.prompts.length === 0) return

  const managed = server.managedBy
  const pluginId = managed?.pluginId ?? `mcp-server:${server.id}`
  let docsProviderId = ""
  if (discovery.resources.length > 0) {
    const docsProvider = createResourceProvider(server, discovery)
    if (getDocsProvider(docsProvider.id)) unregisterDocsProvider(docsProvider.id)
    registerDocsProvider(docsProvider)
    docsProviderId = docsProvider.id
  }

  const commandIds = discovery.prompts.map((prompt) => {
    const commandId = `external-mcp:${server.id}:${prompt.name}`
    const token = `mcp__${mcpChatTokenPart(server.name) || "server"}__${mcpChatTokenPart(prompt.name) || "prompt"}`
    registerSlashCommand({
      id: commandId,
      name: token,
      description: prompt.description,
      shortcut: prompt.arguments?.map((argument) => argument.name).join(", ") || null,
      source: managed ? "plugin" : "builtin",
      ...(managed ? { pluginId: managed.pluginId } : {}),
      category: "plugins",
      async handler(raw, context) {
        const definitions = prompt.arguments ?? []
        const values = parsePromptArguments(raw, definitions)
        validateRequiredPromptArguments(values, definitions)
        const scopeId = context?.sessionId || `chat-prompt:${server.id}`
        const prepared = await resolvedServer(
          server,
          slashCommandCredentialContext(context, commandId)
        )
        const result = await defaultMcpRuntimeGateway.getPrompt({
          scopeId,
          server: prepared.server,
          promptName: prompt.name,
          arguments: values,
          surface: "chat",
          interactive: true,
          refreshAuth: prepared.refreshAuth,
        })
        const body = result.messages
          .map((message) => `### ${message.role}\n${textFromPromptContent(message.content)}`)
          .join("\n\n")
        return {
          message: `<mcp_prompt server="${server.name}" prompt="${prompt.name}">\n${body}\n</mcp_prompt>`,
        }
      },
    })
    return commandId
  })

  registrations.set(server.id, {
    pluginId,
    docsProviderId,
    commandIds,
  })
}

/** Unregister all chat DocsProvider and slash command entries previously projected for `serverId`. */
export function unregisterMcpChatSurfaces(serverId: string): boolean {
  const registration = registrations.get(serverId)
  if (!registration) return false
  if (registration.docsProviderId) unregisterDocsProvider(registration.docsProviderId)
  registration.commandIds.forEach(unregisterSlashCommand)
  registrations.delete(serverId)
  return true
}

/** Sync chat surfaces only when `server` is managed by an external service plugin. */
export function syncManagedMcpChatSurfaces(server: McpServer, discovery: Discovery): void {
  if (!server.managedBy) return
  syncMcpChatSurfaces(server, discovery)
}

/** Unregister all managed MCP chat surfaces belonging to `pluginId` and return the count removed. */
export function unregisterManagedMcpChatSurfacesByPlugin(pluginId: string): number {
  const serverIds = [...registrations.entries()]
    .filter(([, registration]) => registration.pluginId === pluginId)
    .map(([serverId]) => serverId)
  serverIds.forEach(unregisterMcpChatSurfaces)
  return serverIds.length
}

/**
 * Rehydrate `@resource` & `/mcp__*` chat surfaces for a single server from cache,
 * and the service catalog with them when a plugin manages the server.
 */
export async function hydrateMcpChatSurfacesForServer(serverId: string): Promise<boolean> {
  const epoch = getAccountEpoch()
  const db = getDb()
  const server = await db.mcpServers.get(serverId)
  if (!isCurrentAccountEpoch(epoch)) return false
  if (!server || !canRunMcpServer(server)) {
    unregisterMcpChatSurfaces(serverId)
    return false
  }
  const rows = await db.mcpCapabilityCache.where("serverId").equals(serverId).toArray()
  const connection = await getActiveManagedMcpConnection(server)
  const { projectManagedMcpCapabilities } = await import("./mcp")
  // The profile was locked or switched while this read ran: its rows must not
  // reappear in the next profile's slash menu and `@` providers.
  if (!isCurrentAccountEpoch(epoch)) return false
  if (server.managedBy && !connection) {
    unregisterMcpChatSurfaces(serverId)
    return false
  }
  if (rows.length === 0) return false
  const latest = rows.reduce((best, row) => (row.updatedAt >= best.updatedAt ? row : best))
  if (connection) projectManagedMcpCapabilities(server, latest, connection.enabledSurfaces)
  if (latest.resources.length === 0 && latest.prompts.length === 0) return false
  syncMcpChatSurfaces(server, latest)
  return true
}

/**
 * Rehydrate `@resource` providers and `/mcp__*` slash commands from the
 * persisted `mcpCapabilityCache` on startup so previously discovered MCP
 * resources and prompts remain usable across app restarts.
 */
export async function hydrateMcpChatSurfaces(): Promise<number> {
  const epoch = getAccountEpoch()
  const db = getDb()
  const [servers, cacheRows] = await Promise.all([
    db.mcpServers.toArray(),
    db.mcpCapabilityCache.toArray(),
  ])
  if (!isCurrentAccountEpoch(epoch)) return 0
  const latestByServer = new Map<string, McpCapabilityCacheRow>()
  for (const row of cacheRows) {
    const prev = latestByServer.get(row.serverId)
    if (!prev || row.updatedAt >= prev.updatedAt) {
      latestByServer.set(row.serverId, row)
    }
  }
  const active = await filterActiveMcpConnections(servers.filter(canRunMcpServer))
  if (!isCurrentAccountEpoch(epoch)) return 0
  let hydrated = 0
  for (const server of active) {
    const row = latestByServer.get(server.id)
    if (!row || (row.resources.length === 0 && row.prompts.length === 0)) continue
    syncMcpChatSurfaces(server, row)
    hydrated += 1
  }
  return hydrated
}

/** Unregister every projected `@resource` provider and `/mcp__*` command; returns the server count. */
export function unregisterAllMcpChatSurfaces(): number {
  const serverIds = [...registrations.keys()]
  serverIds.forEach(unregisterMcpChatSurfaces)
  return serverIds.length
}

// The registrations are module-global and name servers of the unlocked
// profile. Locking or switching profiles must take them down with it, or the
// next profile's slash menu and `@` picker list the previous one's servers.
// The next profile's surfaces come back from its own cache when the runtime
// mounts again (`McpLogProvider` → `hydrateMcpChatSurfaces`).
registerAccountTeardownHook("mcp-chat-surfaces", () => {
  unregisterAllMcpChatSurfaces()
})

/** Unregister all tracked MCP chat surface registrations in unit tests. */
export function __resetManagedMcpChatSurfacesForTesting(): void {
  unregisterAllMcpChatSurfaces()
}
