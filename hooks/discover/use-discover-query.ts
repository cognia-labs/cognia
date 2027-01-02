"use client"

/**
 * Unified Dexie subscription for the discover page.
 *
 * Each implemented category gets exactly one `useLiveRows` subscription;
 * inactive categories read nothing, so the hook order stays stable (React hook
 * rules) without paying a real database subscription cost.
 * Synchronous categories (workflow templates / connectors / OCR providers —
 * driven by in-memory registries, not Dexie) skip the subscription entirely
 * and resolve in a single `useMemo`.
 *
 * Sort + filter are URL-driven (see `useDiscoverRouteState`). The hook
 * accepts them as the optional third argument so the caller doesn't have to
 * branch by category — the dispatcher below applies them where they make
 * semantic sense and ignores them elsewhere.
 */

import { isPluginSwitchOn } from "@/lib/plugin/core/lifecycle-state"
import { useDocsProvidersRevision } from "@/hooks/chat/use-docs-providers"
import { localizePluginText } from "@/hooks/plugins/use-localized-plugin-text"
import { useMemo, useSyncExternalStore } from "react"
import { useLocale, useTranslations } from "next-intl"

import type { Character, McpServer, Skill, Team } from "@cognia/agent-config-types"
import { FAVORITES_CATEGORY, type DiscoverView } from "@/lib/discover/categories"
import { favoriteKey } from "@/hooks/discover/use-discover-favorites"
import type { PluginRow } from "@/lib/db/plugin-types"
import type { OcrProvider } from "@cognia/plugin-contract/types/ocr/index"
import type { TwinDraft, TwinSource } from "@cognia/plugin-contract/types/twin/index"
import type { ConnectorMeta } from "@/lib/connectors/adapter-metadata"
import type { DocsProvider } from "@/lib/docs-providers"
import type { ServiceView } from "@/lib/external-services/service-view"
import type { IntegrationAuthKind } from "@cognia/plugin-contract/types/plugin/plugin-integration"
import type { WorkflowCopilotTemplate } from "@/lib/workflow/copilot-templates"
import type { DiscoverFilter, DiscoverSort } from "@/hooks/discover/use-discover-route-state"
import { listCharacters } from "@/lib/db/characters"
import { listMcpServers } from "@/lib/db/mcp-servers"
import { listPlugins } from "@/lib/db/plugins"
import { listSkills } from "@/lib/db/skills"
import { listTeams } from "@/lib/db/teams"
import { getDb } from "@/lib/db/schema"
import { listConnectorMetadata } from "@/lib/connectors/adapter-metadata"
import { listDocsProviders } from "@/lib/docs-providers/registry"
import { useServiceViews } from "@/hooks/external-services/use-service-views"
import {
  getIntegrationRegistryRevision,
  listRegisteredIntegrationEntries,
  subscribeIntegrationRegistry,
} from "@/lib/integrations/registry"
import { useLiveRows } from "@/hooks/data/use-live-rows"
import { usePortState } from "@/hooks/modules/use-port"
import { listCopilotTemplates } from "@/lib/workflow/copilot-templates"
import type { McpPreset } from "@/lib/mcp/presets"
import {
  getExternalServiceCatalogRevision,
  listExternalServices,
  subscribeExternalServiceCatalog,
} from "@/lib/external-services/catalog"
import { listMcpPresetCatalog } from "@/lib/mcp/preset-catalog"
import {
  getMcpServerPresetsRevision,
  subscribeMcpServerPresets,
} from "@/lib/plugin/registries/mcp-server-preset-registry"
import type { SlashCommandDefinition } from "@/lib/slash-commands/registry"
import {
  getSlashCommandsVersion,
  listSlashCommands,
  subscribeSlashCommands,
} from "@/lib/slash-commands/registry"
import type { PluginSubagentDef } from "@cognia/plugin-contract/types/plugin/plugin-subagent"
import { BUILT_IN_TEAM_TEMPLATES } from "@cognia/plugin-contract/types/agent/agent-team"
import { listAgentTeamTemplateEntries } from "@/lib/plugin/registries/agent-team-template-registry"
import { getAvailablePresets, getPresetDisplayInfo } from "@/lib/ai/agent/external/config/presets"
import { resolveDispatchableSubagents } from "@/lib/agent/builtin-catalog/projection"
import { useTemplateCatalog } from "@/hooks/use-template-catalog"
import type { TemplateDefinitionEnvelope } from "@/lib/templates/contracts"

/**
 * Normalized team-template shape shared by the built-in `BUILT_IN_TEAM_TEMPLATES`
 * and plugin-contributed `PluginAgentTeamTemplateDef` entries so the card /
 * inspector render one shape regardless of source.
 */
export interface DiscoverTeamTemplate {
  id: string
  name: string
  description: string
  teammateCount: number
  category?: string
  isBuiltIn: boolean
  /** Set for plugin-contributed templates — enables `getTemplateWarnings`. */
  pluginId?: string
}

/**
 * Normalized marketplace-integration shape.
 *
 * `PluginIntegrationDef` carries JSON schemas and handler names the browser
 * has no use for. What a browsing user wants is what it connects to, how it
 * authenticates, and how much it can do.
 */
export interface DiscoverIntegration {
  /** `${pluginId}:${definition.id}` */
  id: string
  pluginId: string
  integrationId: string
  label: string
  description?: string
  category?: string
  icon?: string
  actionCount: number
  eventCount: number
  /** Distinct auth kinds this integration accepts, for the "how" badge. */
  authKinds: IntegrationAuthKind[]
}

/** Normalized external-agent preset shape (from `getPresetDisplayInfo`). */
export interface DiscoverExternalAgentPreset {
  id: string
  name: string
  description: string
  tags: string[]
  setupHint?: string
  docsUrl?: string
}

export type DiscoverItem =
  | { kind: "character"; id: string; data: Character }
  | { kind: "team"; id: string; data: Team }
  | { kind: "skill"; id: string; data: Skill }
  | { kind: "plugin"; id: string; data: PluginRow }
  | { kind: "mcpServer"; id: string; data: McpServer }
  | { kind: "connector"; id: string; data: ConnectorMeta }
  | { kind: "docsProvider"; id: string; data: DocsProvider }
  | { kind: "externalService"; id: string; data: ServiceView }
  | { kind: "integration"; id: string; data: DiscoverIntegration }
  | { kind: "ocrProvider"; id: string; data: OcrProvider }
  | { kind: "workflowTemplate"; id: string; data: WorkflowCopilotTemplate }
  | { kind: "twinSource"; id: string; data: TwinSource }
  | { kind: "twinDraft"; id: string; data: TwinDraft }
  | { kind: "slashCommand"; id: string; data: SlashCommandDefinition }
  | { kind: "mcpPreset"; id: string; data: McpPreset }
  | { kind: "teamTemplate"; id: string; data: DiscoverTeamTemplate }
  | { kind: "externalAgentPreset"; id: string; data: DiscoverExternalAgentPreset }
  | { kind: "subagent"; id: string; data: PluginSubagentDef }

export interface DiscoverQueryOptions {
  sort?: DiscoverSort
  filter?: DiscoverFilter
  /**
   * Favorite keys (`${kind}:${id}`) from `useDiscoverFavorites`. Required for
   * the favorites pseudo-category (which aggregates every favorited item) and
   * for the `favorites` filter; defaults to empty.
   */
  favoriteKeys?: ReadonlySet<string>
  installedPlugins?: readonly PluginRow[]
}

const EMPTY_KEYS: ReadonlySet<string> = new Set()

export interface DiscoverQueryResult {
  installedPluginIds?: ReadonlySet<string>
  installedPlugins?: readonly PluginRow[]
  items: DiscoverItem[]
  /** True while the active category's first read is still in flight. */
  loading: boolean
}

/** One category's answer for a view that keeps going when another one fails. */
export interface DiscoverCategoryRead extends DiscoverQueryResult {
  /** What stopped the category from being read, or `null`. `items` is then empty. */
  error: unknown
}

const EMPTY: readonly never[] = []

function matchesQuery(text: unknown, trimmed: string): boolean {
  return !trimmed || (typeof text === "string" && text.toLowerCase().includes(trimmed))
}

function compareByRecent(aTs: number, bTs: number): number {
  // Most recent first.
  return bTs - aTs
}

/**
 * Normalize built-in + plugin-contributed agent-team templates into one list.
 * Synchronous — reads the static `BUILT_IN_TEAM_TEMPLATES` array and the
 * in-memory plugin overlay (`listAgentTeamTemplateEntries`).
 */
function buildTeamTemplates(
  catalogDefinitions: readonly TemplateDefinitionEnvelope[]
): DiscoverTeamTemplate[] {
  if (catalogDefinitions.length > 0) {
    return catalogDefinitions.map((definition) => {
      const payload =
        definition.payload &&
        typeof definition.payload === "object" &&
        !Array.isArray(definition.payload)
          ? definition.payload
          : {}
      const teammates = Array.isArray(payload.teammates) ? payload.teammates : []
      return {
        id: `${definition.id}@${definition.version ?? `draft:${definition.revision}`}`,
        name: definition.metadata.name,
        description: definition.metadata.description ?? "",
        teammateCount: teammates.length,
        category: definition.metadata.category,
        isBuiltIn: definition.provenance.source === "built-in",
        pluginId: definition.provenance.pluginId,
      }
    })
  }
  const builtIns = BUILT_IN_TEAM_TEMPLATES.map<DiscoverTeamTemplate>((tpl) => ({
    id: tpl.id,
    name: tpl.name,
    description: tpl.description,
    teammateCount: tpl.teammates.length,
    category: tpl.category,
    isBuiltIn: true,
  }))
  const plugins = listAgentTeamTemplateEntries().map<DiscoverTeamTemplate>((e) => ({
    id: e.id,
    name: e.entry.name,
    description: e.entry.description,
    teammateCount: e.entry.teammates?.length ?? 0,
    category: e.entry.category,
    isBuiltIn: false,
    pluginId: e.pluginId,
  }))
  return [...builtIns, ...plugins]
}

/**
 * Project every available external-agent preset (static + plugin overlay) into
 * its display shape. Skips ids with no resolvable display info.
 */
function buildExternalAgentPresets(): DiscoverExternalAgentPreset[] {
  const out: DiscoverExternalAgentPreset[] = []
  for (const id of getAvailablePresets()) {
    const info = getPresetDisplayInfo(id)
    if (!info) continue
    out.push({
      id,
      name: info.name,
      description: info.description,
      tags: info.tags ?? [],
      setupHint: info.setupHint,
      docsUrl: info.docsUrl,
    })
  }
  return out
}

/** Project the integration registry into its browse shape. */
function buildIntegrations(): DiscoverIntegration[] {
  return listRegisteredIntegrationEntries().map(({ pluginId, definition }) => ({
    id: `${pluginId}:${definition.id}`,
    pluginId,
    integrationId: definition.id,
    label: definition.label,
    description: definition.description,
    category: definition.category,
    icon: definition.icon,
    actionCount: definition.actions.length,
    eventCount: definition.eventTypes.length,
    authKinds: [...new Set(definition.authStrategies.map((strategy) => strategy.type))],
  }))
}

/** The dispatchable subagents (host built-ins + plugin overlay + user templates). */
function buildSubagents(): Array<{ id: string; def: PluginSubagentDef }> {
  // `hidden` subagents stay dispatchable but out of the Discover browser.
  return resolveDispatchableSubagents().filter(({ def }) => !def.hidden)
}

/**
 * One category, or the favorites. A category that cannot be read throws, so the
 * route's error boundary says so instead of the page showing an empty list.
 */
export function useDiscoverQuery(
  category: DiscoverView,
  query: string,
  opts: DiscoverQueryOptions = {}
): DiscoverQueryResult {
  const read = useDiscoverCategoryRead(category, query, opts)
  if (read.error !== null) throw read.error
  return read
}

/** `useDiscoverQuery` that hands back the failure. The result is memoized. */
export function useDiscoverCategoryRead(
  category: DiscoverView,
  query: string,
  opts: DiscoverQueryOptions = {}
): DiscoverCategoryRead {
  const t = useTranslations("discover")
  const tDocs = useTranslations("docsProviders")
  const locale = useLocale()
  const trimmed = query.trim().toLowerCase()
  const sort: DiscoverSort = opts.sort ?? "name"
  const filter: DiscoverFilter = opts.filter ?? "all"
  const favoriteKeys = opts.favoriteKeys ?? EMPTY_KEYS
  const { definitions: catalogTeamTemplates } = useTemplateCatalog({ domain: "agentTeam" })
  // The favorites pseudo-category aggregates every kind, so its Dexie reads
  // must be live whenever it (not just the matching real category) is active.
  const isFavoritesView = category === FAVORITES_CATEGORY

  // Slash commands live in an in-memory registry (not Dexie). Subscribe to its
  // version counter so newly (un)registered plugin commands re-derive the list.
  // The value is unused directly — it is the change signal for the memo below.
  const docsRevision = useDocsProvidersRevision()
  const slashVersion = useSyncExternalStore(
    subscribeSlashCommands,
    getSlashCommandsVersion,
    getSlashCommandsVersion
  )

  const integrationVersion = useSyncExternalStore(
    subscribeIntegrationRegistry,
    getIntegrationRegistryRevision,
    () => 0
  )

  // Same again for the MCP-preset overlay: plugin presets land in a
  // module-level registry at enable time, and `listMcpPresetCatalog` is a
  // snapshot — without the revision dep a plugin enabled after first paint
  // would never show up in the mcpPresets category.
  const mcpPresetRevision = useSyncExternalStore(
    subscribeMcpServerPresets,
    getMcpServerPresetsRevision,
    getMcpServerPresetsRevision
  )
  // A plugin's services register after its presets, and they say which presets
  // Cognia already runs.
  const serviceCatalogRevision = useSyncExternalStore(
    subscribeExternalServiceCatalog,
    getExternalServiceCatalogRevision,
    getExternalServiceCatalogRevision
  )

  // Every call site is unconditional so React hook order stays the same on
  // every render. An inactive category reads nothing from Dexie, so it installs
  // no table subscription.
  const charactersRead = useLiveRows<Character>(
    category === "characters" || isFavoritesView,
    listCharacters
  )
  const teamsRead = useLiveRows<Team>(category === "teams" || isFavoritesView, listTeams)
  const skillsRead = useLiveRows<Skill>(category === "skills" || isFavoritesView, listSkills)
  const includePlugins = category === "plugins" || isFavoritesView
  const sharedPlugins = isFavoritesView ? opts.installedPlugins : undefined
  const pluginsRead = useLiveRows<PluginRow>(
    includePlugins && sharedPlugins === undefined,
    listPlugins
  )
  const mcpServersRead = useLiveRows<McpServer>(
    category === "mcpTools" || isFavoritesView,
    listMcpServers
  )
  // External services are the one connection plane whose browse row needs a
  // Dexie read: the catalog says what EXISTS, the connection rows say what the
  // user has actually set up, and a card that cannot tell those apart is the
  // defect this category is here to avoid.
  const serviceConnectionsRead = useServiceViews(category === "externalServices" || isFavoritesView)
  // `importedAt` / `createdAt` are not Dexie indexes (see lib/db/schema.ts);
  // `sortBy()` sorts in memory, and the reverse puts the newest first.
  const twinSourcesRead = useLiveRows<TwinSource>(
    category === "twinIngest" || isFavoritesView,
    async () => (await getDb().twinSources.toCollection().sortBy("importedAt")).reverse()
  )
  const twinDraftsRead = useLiveRows<TwinDraft>(
    category === "twinDrafts" || isFavoritesView,
    async () => (await getDb().twinDrafts.toCollection().sortBy("createdAt")).reverse()
  )
  const readError =
    [
      charactersRead,
      teamsRead,
      skillsRead,
      pluginsRead,
      mcpServersRead,
      serviceConnectionsRead,
      twinSourcesRead,
      twinDraftsRead,
    ].find((read) => read !== undefined && read.error !== null)?.error ?? null

  const charactersRaw = charactersRead?.rows
  const teamsRaw = teamsRead?.rows
  const skillsRaw = skillsRead?.rows
  const pluginsRaw = sharedPlugins ?? pluginsRead?.rows
  const mcpServersRaw = mcpServersRead?.rows
  const { serviceViews, loading: serviceViewsLoading } = serviceConnectionsRead
  const twinSourcesRaw = twinSourcesRead?.rows
  const twinDraftsRaw = twinDraftsRead?.rows

  // The OCR providers come from the `ocr` port (ADR-0250 §14): `undefined`
  // while it loads, `null` where no module provides OCR.
  const { port: ocrPort, error: ocrError } = usePortState("ocr")

  const built = useMemo<{ items: DiscoverItem[]; error: unknown }>(() => {
    // Not dead code: `listSlashCommands()` below reads a mutable registry, so
    // this version counter must participate in the memo to force
    // re-derivation when the registry bumps.
    void docsRevision
    void slashVersion
    const build = (): DiscoverItem[] => {
      switch (category) {
        case "characters": {
          let arr = [...(charactersRaw ?? EMPTY)].filter(
            (c) =>
              matchesQuery(c.name, trimmed) || matchesQuery(c.description ?? undefined, trimmed)
          )
          if (filter === "builtin") arr = arr.filter((c) => c.isBuiltIn === true)
          arr.sort((a, b) => a.name.localeCompare(b.name))
          return arr.map<DiscoverItem>((data) => ({ kind: "character", id: data.id, data }))
        }
        case "teams": {
          let arr = [...(teamsRaw ?? EMPTY)].filter(
            (t) =>
              matchesQuery(t.name, trimmed) || matchesQuery(t.description ?? undefined, trimmed)
          )
          if (filter === "builtin") arr = arr.filter((t) => t.isBuiltIn === true)
          if (sort === "recent") {
            arr.sort((a, b) =>
              compareByRecent(a.updatedAt ?? a.createdAt ?? 0, b.updatedAt ?? b.createdAt ?? 0)
            )
          } else {
            arr.sort((a, b) => a.name.localeCompare(b.name))
          }
          return arr.map<DiscoverItem>((data) => ({ kind: "team", id: data.id, data }))
        }
        case "skills": {
          let arr = [...(skillsRaw ?? EMPTY)].filter(
            (s) =>
              matchesQuery(s.name, trimmed) || matchesQuery(s.description ?? undefined, trimmed)
          )
          if (filter === "builtin") arr = arr.filter((s) => s.isBuiltIn === true)
          if (filter === "enabled") arr = arr.filter((s) => s.status !== "disabled")
          arr.sort((a, b) => a.name.localeCompare(b.name))
          return arr.map<DiscoverItem>((data) => ({ kind: "skill", id: data.id, data }))
        }
        case "plugins": {
          let arr = (pluginsRaw ?? EMPTY)
            .map((data) => {
              const { name, description } = localizePluginText(data, locale)
              return { data, name: name.trim() || data.id, description }
            })
            .filter(
              ({ data, name, description }) =>
                matchesQuery(name, trimmed) ||
                matchesQuery(description, trimmed) ||
                matchesQuery(data.name, trimmed) ||
                matchesQuery(data.id, trimmed) ||
                matchesQuery(data.manifest?.name, trimmed) ||
                matchesQuery(data.manifest?.description, trimmed)
            )
          // `installed` is a no-op (every PluginRow is installed by definition); we
          // accept it so the same chip can target plugins + connectors uniformly.
          if (filter === "enabled") arr = arr.filter(({ data }) => isPluginSwitchOn(data))
          if (filter === "builtin") arr = arr.filter(({ data }) => data.source === "builtin")
          if (sort === "recent") {
            arr.sort((a, b) => compareByRecent(a.data.updatedAt, b.data.updatedAt))
          } else {
            arr.sort((a, b) => a.name.localeCompare(b.name, locale))
          }
          return arr.map<DiscoverItem>(({ data }) => ({ kind: "plugin", id: data.id, data }))
        }
        case "mcpTools": {
          let arr = [...(mcpServersRaw ?? EMPTY)].filter(
            (s) => matchesQuery(s.name, trimmed) || matchesQuery(s.transport, trimmed)
          )
          if (filter === "enabled") arr = arr.filter((s) => s.enabled === true)
          if (filter === "builtin") arr = arr.filter((s) => !s.pluginId)
          if (sort === "recent") {
            // McpServer has no updatedAt index — fall back to name sort.
            arr.sort((a, b) => a.name.localeCompare(b.name))
          } else {
            arr.sort((a, b) => a.name.localeCompare(b.name))
          }
          return arr.map<DiscoverItem>((data) => ({ kind: "mcpServer", id: data.id, data }))
        }
        case "connectors": {
          // Synchronous registry — no Dexie subscription needed.
          // The card shows a translated name and description, so those are
          // what a person types.
          let arr = listConnectorMetadata().filter(
            (m) =>
              matchesQuery(m.type, trimmed) ||
              matchesQuery(m.status, trimmed) ||
              matchesQuery(t(`connectorLabels.${m.type}`), trimmed) ||
              matchesQuery(t(`connectorDescriptions.${m.type}`), trimmed)
          )
          if (filter === "installed") arr = arr.filter((m) => m.status === "stable")
          if (filter === "builtin") arr = arr.filter((m) => m.status !== "planned")
          return arr.map<DiscoverItem>((data) => ({ kind: "connector", id: data.type, data }))
        }
        case "docsProviders": {
          // Synchronous registry. Deliberately NOT the host-filtered read:
          // both built-ins are desktop-only, so filtering by host would empty
          // this category on every phone and browser rather than showing what
          // the product can connect to. The inspector states where each one
          // runs.
          const arr = listDocsProviders().filter(
            (provider) =>
              matchesQuery(provider.id, trimmed) ||
              matchesQuery(
                provider.label ?? tDocs(`name.${provider.id}` as "name.lark"),
                trimmed
              ) ||
              matchesQuery(provider.mentionPrefix, trimmed) ||
              provider.kinds.some((kind) => matchesQuery(kind, trimmed))
          )
          return arr.map<DiscoverItem>((data) => ({ kind: "docsProvider", id: data.id, data }))
        }
        case "externalServices": {
          let arr = serviceViews.filter(
            (view) =>
              matchesQuery(view.label, trimmed) ||
              matchesQuery(view.description, trimmed) ||
              matchesQuery(view.serviceId, trimmed)
          )
          if (filter === "installed")
            arr = arr.filter((view) => view.providers.some((provider) => provider.connection))
          arr.sort((a, b) => a.label.localeCompare(b.label))
          return arr.map<DiscoverItem>((data) => ({ kind: "externalService", id: data.key, data }))
        }
        case "integrations": {
          void integrationVersion
          const arr = buildIntegrations().filter(
            (integration) =>
              matchesQuery(integration.label, trimmed) ||
              matchesQuery(integration.description, trimmed) ||
              matchesQuery(integration.category, trimmed) ||
              matchesQuery(integration.integrationId, trimmed)
          )
          arr.sort((a, b) => a.label.localeCompare(b.label))
          return arr.map<DiscoverItem>((data) => ({ kind: "integration", id: data.id, data }))
        }
        case "ocrProviders": {
          let arr = (ocrPort?.providers() ?? []).filter(
            (p) => matchesQuery(p.label, trimmed) || matchesQuery(p.category, trimmed)
          )
          if (filter === "builtin") arr = arr.filter((p) => p.category === "local")
          arr.sort((a, b) => a.label.localeCompare(b.label))
          return arr.map<DiscoverItem>((data) => ({ kind: "ocrProvider", id: data.id, data }))
        }
        case "workflowTemplates": {
          const arr = listCopilotTemplates().filter((t) => {
            const labelEn = t.label.en
            const labelZh = t.label["zh-CN"]
            const descEn = t.description.en
            const descZh = t.description["zh-CN"]
            const tagHit = (t.tags ?? []).some((tag) => matchesQuery(tag, trimmed))
            return (
              matchesQuery(labelEn, trimmed) ||
              matchesQuery(labelZh, trimmed) ||
              matchesQuery(descEn, trimmed) ||
              matchesQuery(descZh, trimmed) ||
              tagHit ||
              matchesQuery(t.id, trimmed)
            )
          })
          return arr.map<DiscoverItem>((data) => ({ kind: "workflowTemplate", id: data.id, data }))
        }
        case "twinIngest":
          return [...(twinSourcesRaw ?? EMPTY)]
            .filter((s) => matchesQuery(s.title, trimmed) || matchesQuery(s.kind, trimmed))
            .map<DiscoverItem>((data) => ({ kind: "twinSource", id: data.id, data }))
        case "twinDrafts":
          return [...(twinDraftsRaw ?? EMPTY)]
            .filter((d) => {
              // TwinDraft has no top-level name; the display label lives in
              // payload.data.name (Partial<Character | Skill>). Fall back to
              // the draft kind and id so empty payloads still match search.
              const payloadName =
                typeof d.payload?.data?.name === "string"
                  ? (d.payload.data.name as string)
                  : undefined
              return (
                matchesQuery(payloadName, trimmed) ||
                matchesQuery(d.kind, trimmed) ||
                matchesQuery(d.id, trimmed)
              )
            })
            .map<DiscoverItem>((data) => ({ kind: "twinDraft", id: data.id, data }))
        case "slashCommands": {
          // `slashVersion` (memo dep) drives re-derivation; read fresh here.
          let arr = listSlashCommands().filter(
            (c) =>
              matchesQuery(c.name, trimmed) ||
              matchesQuery(c.description, trimmed) ||
              matchesQuery(c.id, trimmed)
          )
          if (filter === "builtin") arr = arr.filter((c) => c.source === "builtin")
          arr.sort((a, b) => a.name.localeCompare(b.name))
          return arr.map<DiscoverItem>((data) => ({ kind: "slashCommand", id: data.id, data }))
        }
        case "mcpPresets": {
          // Not dead code: `listMcpPresetCatalog()` reads mutable
          // registries, so their revision counters must participate in the memo.
          void mcpPresetRevision
          void serviceCatalogRevision
          const arr = listMcpPresetCatalog(listExternalServices()).filter(
            (p) =>
              matchesQuery(p.name, trimmed) ||
              matchesQuery(p.description, trimmed) ||
              (p.tags ?? []).some((tag) => matchesQuery(tag, trimmed))
          )
          return arr.map<DiscoverItem>((data) => ({ kind: "mcpPreset", id: data.id, data }))
        }
        case "teamTemplates": {
          let arr = buildTeamTemplates(catalogTeamTemplates).filter(
            (tpl) => matchesQuery(tpl.name, trimmed) || matchesQuery(tpl.description, trimmed)
          )
          if (filter === "builtin") arr = arr.filter((tpl) => tpl.isBuiltIn)
          arr.sort((a, b) => a.name.localeCompare(b.name))
          return arr.map<DiscoverItem>((data) => ({ kind: "teamTemplate", id: data.id, data }))
        }
        case "agentPresets": {
          // Two kinds share this browse gallery: external-agent presets (Codex /
          // Claude Code / Cursor / …) and dispatchable subagents. `builtin`/etc.
          // filters don't map cleanly onto a browse-all gallery, so they no-op
          // here (the `favorites` filter still applies globally below).
          const presets = buildExternalAgentPresets()
            .filter(
              (p) =>
                matchesQuery(p.name, trimmed) ||
                matchesQuery(p.description, trimmed) ||
                p.tags.some((tag) => matchesQuery(tag, trimmed))
            )
            .map<DiscoverItem>((data) => ({ kind: "externalAgentPreset", id: data.id, data }))
          const subs = buildSubagents()
            .filter(
              (s) =>
                matchesQuery(s.def.name, trimmed) ||
                matchesQuery(s.def.description, trimmed) ||
                matchesQuery(s.id, trimmed)
            )
            .map<DiscoverItem>((s) => ({ kind: "subagent", id: s.id, data: s.def }))
          return [...presets, ...subs]
        }
        case FAVORITES_CATEGORY: {
          // Aggregate every kind, then keep only favorited items. The favorites
          // view is a curated short list, so the search box does not narrow it.
          const all: DiscoverItem[] = [
            ...[...(charactersRaw ?? EMPTY)].map<DiscoverItem>((data) => ({
              kind: "character",
              id: data.id,
              data,
            })),
            ...[...(teamsRaw ?? EMPTY)].map<DiscoverItem>((data) => ({
              kind: "team",
              id: data.id,
              data,
            })),
            ...[...(skillsRaw ?? EMPTY)].map<DiscoverItem>((data) => ({
              kind: "skill",
              id: data.id,
              data,
            })),
            ...[...(pluginsRaw ?? EMPTY)].map<DiscoverItem>((data) => ({
              kind: "plugin",
              id: data.id,
              data,
            })),
            ...[...(mcpServersRaw ?? EMPTY)].map<DiscoverItem>((data) => ({
              kind: "mcpServer",
              id: data.id,
              data,
            })),
            ...listConnectorMetadata().map<DiscoverItem>((data) => ({
              kind: "connector",
              id: data.type,
              data,
            })),
            ...listDocsProviders().map<DiscoverItem>((data) => ({
              kind: "docsProvider",
              id: data.id,
              data,
            })),
            ...serviceViews.map<DiscoverItem>((data) => ({
              kind: "externalService",
              id: data.key,
              data,
            })),
            ...buildIntegrations().map<DiscoverItem>((data) => ({
              kind: "integration",
              id: data.id,
              data,
            })),
            ...(ocrPort?.providers() ?? []).map<DiscoverItem>((data) => ({
              kind: "ocrProvider",
              id: data.id,
              data,
            })),
            ...listCopilotTemplates().map<DiscoverItem>((data) => ({
              kind: "workflowTemplate",
              id: data.id,
              data,
            })),
            ...[...(twinSourcesRaw ?? EMPTY)].map<DiscoverItem>((data) => ({
              kind: "twinSource",
              id: data.id,
              data,
            })),
            ...[...(twinDraftsRaw ?? EMPTY)].map<DiscoverItem>((data) => ({
              kind: "twinDraft",
              id: data.id,
              data,
            })),
            ...listSlashCommands().map<DiscoverItem>((data) => ({
              kind: "slashCommand",
              id: data.id,
              data,
            })),
            ...listMcpPresetCatalog(listExternalServices()).map<DiscoverItem>((data) => ({
              kind: "mcpPreset",
              id: data.id,
              data,
            })),
            ...buildTeamTemplates(catalogTeamTemplates).map<DiscoverItem>((data) => ({
              kind: "teamTemplate",
              id: data.id,
              data,
            })),
            ...buildExternalAgentPresets().map<DiscoverItem>((data) => ({
              kind: "externalAgentPreset",
              id: data.id,
              data,
            })),
            ...buildSubagents().map<DiscoverItem>((s) => ({
              kind: "subagent",
              id: s.id,
              data: s.def,
            })),
          ]
          return all.filter((i) => favoriteKeys.has(favoriteKey(i.kind, i.id)))
        }
        default:
          return []
      }
    }

    try {
      const items = build()
      // The `favorites` filter narrows ANY category to starred items. (On the
      // favorites pseudo-category it is a redundant no-op.)
      return {
        items:
          filter === "favorites"
            ? items.filter((i) => favoriteKeys.has(favoriteKey(i.kind, i.id)))
            : items,
        error: null,
      }
    } catch (error) {
      // The synchronous registries hold what plugins registered; one malformed
      // entry must not take the other categories down with it.
      return { items: [], error }
    }
  }, [
    category,
    locale,
    charactersRaw,
    teamsRaw,
    skillsRaw,
    pluginsRaw,
    mcpServersRaw,
    twinSourcesRaw,
    twinDraftsRaw,
    slashVersion,
    docsRevision,
    integrationVersion,
    mcpPresetRevision,
    serviceCatalogRevision,
    serviceViews,
    trimmed,
    sort,
    filter,
    favoriteKeys,
    catalogTeamTemplates,
    ocrPort,
    t,
    tDocs,
  ])

  // `useLiveRows` returns `undefined` until the current read resolves; the
  // relevant one being undefined is "loading".
  const loading = ((): boolean => {
    switch (category) {
      case "characters":
        return charactersRaw === undefined
      case "teams":
        return teamsRaw === undefined
      case "skills":
        return skillsRaw === undefined
      case "plugins":
        return pluginsRaw === undefined
      case "mcpTools":
        return mcpServersRaw === undefined
      case "ocrProviders":
        return ocrPort === undefined
      case "externalServices":
        return serviceViewsLoading
      case "twinIngest":
        return twinSourcesRaw === undefined
      case "twinDrafts":
        return twinDraftsRaw === undefined
      case FAVORITES_CATEGORY:
        // The favorites view depends on every Dexie-backed kind; it is loading
        // until each has resolved its first read.
        return (
          charactersRaw === undefined ||
          teamsRaw === undefined ||
          skillsRaw === undefined ||
          pluginsRaw === undefined ||
          mcpServersRaw === undefined ||
          serviceViewsLoading ||
          twinSourcesRaw === undefined ||
          twinDraftsRaw === undefined ||
          ocrPort === undefined
        )
      // Synchronous in-memory registries.
      case "connectors":
      case "docsProviders":
      case "integrations":
      case "workflowTemplates":
      default:
        return false
    }
  })()

  // Favorites keep waiting on a port that failed, as they always have: the other
  // kinds are listed meanwhile.
  const portError = category === "ocrProviders" ? ocrError : null
  const error = readError ?? portError ?? built.error
  const installedPluginIds = useMemo(
    () => (category === "plugins" && pluginsRaw ? new Set(pluginsRaw.map((p) => p.id)) : undefined),
    [category, pluginsRaw]
  )
  return useMemo(
    () => ({
      ...(installedPluginIds ? { installedPluginIds } : {}),
      ...(includePlugins && pluginsRaw ? { installedPlugins: pluginsRaw } : {}),
      items: error === null ? built.items : [],
      loading: error === null && loading,
      error,
    }),
    [built, loading, error, installedPluginIds, includePlugins, pluginsRaw]
  )
}
