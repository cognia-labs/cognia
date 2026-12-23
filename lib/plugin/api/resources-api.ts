import { listAdapterInstances, stripAdapterInstanceSecrets } from "@/lib/db/adapter-instances"
import { listCharacters, listCharactersByIds } from "@/lib/db/characters"
import { listMcpServers } from "@/lib/db/mcp-servers"
import { listPlugins } from "@/lib/db/plugins"
import { listSkills } from "@/lib/db/skills"
import { listTeams } from "@/lib/db/teams"
import { listTwins } from "@/lib/db/twins"
import { createGuardedAPI } from "@/lib/plugin/security/permission-guard"
import { stripSecretConfig } from "@/lib/plugin/core/config-secrets"
import type { PluginResourcesAPI } from "@cognia/plugin-contract/lib/plugin/api/resources-api"
export type { PluginResourcesAPI } from "@cognia/plugin-contract/lib/plugin/api/resources-api"

function sanitizeMcpServerRow<T extends { config?: unknown }>(row: T): T {
  if (!row || typeof row !== "object") return row
  const config = row.config
  if (!config || typeof config !== "object") return row
  const sanitizedConfig: Record<string, unknown> = { ...(config as Record<string, unknown>) }
  delete sanitizedConfig.env
  delete sanitizedConfig.headers
  delete sanitizedConfig.oauth
  delete sanitizedConfig.auth
  delete sanitizedConfig.secretRefs
  return {
    ...row,
    config: sanitizedConfig,
  }
}

/**
 * Index-level access to resources plugins may reference.
 *
 * Every reader returns sanitized plugin-safe projections:
 * - `listCharacters` resolves through `listCharactersByIds` (applying the
 *   ADR-0199 variant overlay instead of returning raw Dexie rows).
 * - `listAdapterInstances` strips `credentialsRef` and `outboundRecipients`
 *   (matching `ctx.connectors` boundary redaction).
 * - `listMcpServers` strips `env`, `headers`, and auth/secret fields from
 *   each server config so credentials never cross the plugin boundary.
 * - `listPlugins` drops every plugin's `secret: true` config fields and what
 *   the Host keeps on the row for itself (`PluginCatalogEntry`).
 */
export function createResourcesAPI(pluginId: string): PluginResourcesAPI {
  const api: PluginResourcesAPI = {
    listCharacters: async () => {
      const raw = await listCharacters()
      if (raw.length === 0) return []
      return listCharactersByIds(raw.map((character) => character.id))
    },
    listTeams,
    listTwins,
    listSkills,
    listAdapterInstances: async () => {
      const rows = await listAdapterInstances()
      return rows.map((row) =>
        stripAdapterInstanceSecrets(row as unknown as Record<string, unknown>)
      ) as unknown as typeof rows
    },
    listMcpServers: async () => {
      const rows = await listMcpServers()
      return rows.map((row) => sanitizeMcpServerRow(row))
    },
    // Another plugin's secret config fields stay with it: on builds without
    // a keychain they are still plaintext in the row, and the keychain
    // stand-in is nobody else's business either.
    listPlugins: async () => {
      const rows = await listPlugins()
      return rows.map(
        ({
          storage: _storage,
          pythonHostSettings: _python,
          readme: _readme,
          licenseText: _license,
          ...row
        }) => (row.config ? { ...row, config: stripSecretConfig(row.config, row.manifest) } : row)
      )
    },
  }

  return createGuardedAPI(pluginId, api, {
    listCharacters: "database:read",
    listTeams: "database:read",
    listTwins: "database:read",
    listSkills: "database:read",
    listAdapterInstances: "database:read",
    listMcpServers: "database:read",
    listPlugins: "database:read",
  })
}
