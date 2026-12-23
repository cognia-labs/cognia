/**
 * The plugin contract's share of `lib/plugin/api/resources-api.ts`, which re-exports these.
 */
import type {
  Character,
  McpServer,
  Skill,
  Team,
} from "@cognia/plugin-contract/types/agent-config/index"
import type { Twin } from "../../../types/twin"
import type { AdapterInstanceRow } from "../../db/connector-types"
import type { PluginRow } from "../../db/plugin-types"

/**
 * An installed plugin as other plugins see it. What it stored, how the Host
 * runs its Python side (which can hold environment secrets) and the texts of
 * its detail page stay with the Host.
 */
export type PluginCatalogEntry = Omit<
  PluginRow,
  "storage" | "pythonHostSettings" | "readme" | "licenseText"
>

export interface PluginResourcesAPI {
  listCharacters: () => Promise<Character[]>
  listTeams: () => Promise<Team[]>
  listTwins: (opts?: { includeArchived?: boolean }) => Promise<Twin[]>
  listSkills: () => Promise<Skill[]>
  listAdapterInstances: () => Promise<AdapterInstanceRow[]>
  listMcpServers: () => Promise<McpServer[]>
  listPlugins: () => Promise<PluginCatalogEntry[]>
}
