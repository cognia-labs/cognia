/**
 * What a Dify workflow uses of its own workspace, and what stands in for it
 * here: models, tools and knowledge bases.
 *
 * Dify names a model provider by its plugin (`langgenius/openai/openai`) and a
 * knowledge base by an id of its own, so most of them need a choice. The
 * import dialog collects the choices and hands them in through
 * `resolverWithChoices`.
 */

import { getModelConfig } from "@cognia/provider-types/provider"
import { getDb } from "@/lib/db/schema"
import type {
  DifyImportBinding,
  DifyImportResolver,
  DifyModelTarget,
  DifyToolBinding,
} from "@/types/workflow/dify-import"
import type { DifySourceNode } from "./dify-references"

type JsonRecord = Record<string, unknown>
type WithoutUse<T> = T extends unknown ? Omit<T, "key" | "nodes"> : never

/** Choices by binding key. */
export interface DifyImportChoices {
  models: Record<string, DifyModelTarget>
  tools: Record<string, DifyToolBinding>
  knowledge: Record<string, string>
}

export interface DifyBindings {
  list: DifyImportBinding[]
  model(request: DifyModelTarget): DifyModelTarget | undefined
  tool(data: JsonRecord): DifyToolBinding | undefined
  knowledge(datasetId: string): string | undefined
  /** Whether a plugin only serves models or tools that are bound here anyway. */
  covers(pluginId: string): boolean
}

const MODEL_NODES = new Set(["llm", "question-classifier", "parameter-extractor"])

/** Provider names of Dify's official plugins that differ from Cognia's. */
const PROVIDER_NAMES: Record<string, string> = {
  mistralai: "mistral",
  opencode_go: "opencode-go",
  x: "xai",
  zhipuai: "zhipu",
}

const asRecord = (value: unknown): JsonRecord | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as JsonRecord) : undefined

const stringValue = (value: unknown): string => (typeof value === "string" ? value : "")

const modelKey = ({ provider, model }: DifyModelTarget) => `model:${provider}/${model}`
const toolKey = (providerId: string, toolName: string) => `tool:${providerId}/${toolName}`
const knowledgeKey = (datasetId: string) => `knowledge:${datasetId}`

export function requestedModel(data: JsonRecord): DifyModelTarget {
  const model = asRecord(data.model)
  return { provider: stringValue(model?.provider), model: stringValue(model?.name) }
}

export const requestedTool = (data: JsonRecord) => ({
  providerId: stringValue(data.provider_id),
  toolName: stringValue(data.tool_name),
})

export const requestedDatasets = (data: JsonRecord): string[] =>
  Array.isArray(data.dataset_ids)
    ? data.dataset_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
    : []

/** `langgenius/openai/openai` belongs to the plugin `langgenius/openai`. */
const pluginOf = (providerId: string): string => providerId.split("/").slice(0, 2).join("/")

export async function resolveDifyBindings(
  nodes: ReadonlyMap<string, DifySourceNode>,
  resolver: DifyImportResolver
): Promise<DifyBindings> {
  const bindings = new Map<string, DifyImportBinding>()
  const plugins = new Set<string>()

  /** Notes one more use, resolving the target on the first. */
  async function note(
    key: string,
    node: DifySourceNode,
    resolve: () => Promise<WithoutUse<DifyImportBinding>>
  ): Promise<void> {
    const title = stringValue(node.data.title) || node.type
    const known = bindings.get(key)
    if (!known) bindings.set(key, { ...(await resolve()), key, nodes: [title] })
    else if (!known.nodes.includes(title)) known.nodes.push(title)
  }

  for (const node of nodes.values()) {
    const { data, type } = node
    if (MODEL_NODES.has(type)) {
      const request = requestedModel(data)
      plugins.add(pluginOf(request.provider))
      if (!request.provider || !request.model) continue
      await note(modelKey(request), node, async () => ({
        kind: "model",
        ...request,
        target: await resolver.resolveModel(request),
      }))
    } else if (type === "tool") {
      const request = requestedTool(data)
      plugins.add(stringValue(data.plugin_id) || pluginOf(request.providerId))
      await note(toolKey(request.providerId, request.toolName), node, async () => ({
        kind: "tool",
        ...request,
        target: await resolver.resolveTool(request),
      }))
    } else if (type === "knowledge-retrieval") {
      // The model Dify picks a knowledge base with; Cognia searches all of them.
      plugins.add(pluginOf(requestedModel(asRecord(data.single_retrieval_config) ?? {}).provider))
      for (const datasetId of requestedDatasets(data)) {
        await note(knowledgeKey(datasetId), node, async () => ({
          kind: "knowledge",
          datasetId,
          target: await resolver.resolveKnowledge(datasetId),
        }))
      }
    }
  }

  return {
    list: [...bindings.values()],
    model: (request) => {
      const binding = bindings.get(modelKey(request))
      return binding?.kind === "model" ? binding.target : undefined
    },
    tool: (data) => {
      const { providerId, toolName } = requestedTool(data)
      const binding = bindings.get(toolKey(providerId, toolName))
      return binding?.kind === "tool" ? binding.target : undefined
    },
    knowledge: (datasetId) => {
      const binding = bindings.get(knowledgeKey(datasetId))
      return binding?.kind === "knowledge" ? binding.target : undefined
    },
    covers: (pluginId) => plugins.has(pluginId),
  }
}

/** `acme/tools:1.0.0@digest` is version 1.0.0 of `acme/tools`. */
export function pluginIdentity(uniqueIdentifier: string): { id: string; version?: string } {
  const withoutDigest = uniqueIdentifier.split("@")[0]
  const separator = withoutDigest.lastIndexOf(":")
  if (separator <= 0) return { id: withoutDigest }
  return { id: withoutDigest.slice(0, separator), version: withoutDigest.slice(separator + 1) }
}

/** The tools a plugin's manifest declares. */
export function pluginToolNames(manifest: unknown): string[] {
  const tools = asRecord(manifest)?.tools
  return Array.isArray(tools)
    ? tools.map((tool) => stringValue(asRecord(tool)?.name)).filter(Boolean)
    : []
}

/** Matches by name: an installed plugin, a model of the catalog, a row's id. */
export const defaultDifyImportResolver: DifyImportResolver = {
  async resolvePlugin({ uniqueIdentifier, currentIdentifier }) {
    const candidates = [currentIdentifier, uniqueIdentifier].filter(
      (value): value is string => typeof value === "string" && value.length > 0
    )
    for (const candidate of candidates) {
      const identity = pluginIdentity(candidate)
      const plugin = await getDb().plugins.get(identity.id)
      if (
        plugin?.enabled &&
        (!identity.version || identity.version === plugin.version) &&
        plugin.status === "enabled"
      ) {
        return plugin.id
      }
    }
    return undefined
  },
  async resolveModel({ provider, model }) {
    const name = provider.split("/").at(-1) ?? provider
    const cached = await getDb().modelsDevCatalog.get("singleton")
    const candidates = [provider, PROVIDER_NAMES[name] ?? name]
    const found = candidates.find(
      (candidate) =>
        getModelConfig(candidate, model) ||
        cached?.providers[candidate]?.models.some((entry) => entry.id === model)
    )
    return found ? { provider: found, model } : undefined
  },
  async resolveTool({ providerId, toolName }) {
    const plugin = await getDb().plugins.get(providerId)
    if (
      plugin?.enabled &&
      plugin.status === "enabled" &&
      pluginToolNames(plugin.manifest).includes(toolName)
    ) {
      return { kind: "plugin", pluginId: plugin.id, toolName }
    }
    const server = await getDb().mcpServers.get(providerId)
    return server?.enabled ? { kind: "mcp", serverId: server.id, toolName } : undefined
  },
  async resolveKnowledge(datasetId) {
    return (await getDb().knowledgeBases.get(datasetId))?.id
  },
}

/** The choices made in the dialog, and the match by name for everything else. */
export function resolverWithChoices(
  choices: DifyImportChoices,
  fallback: DifyImportResolver = defaultDifyImportResolver
): DifyImportResolver {
  return {
    resolvePlugin: (input) => fallback.resolvePlugin(input),
    resolveModel: async (input) => choices.models[modelKey(input)] ?? fallback.resolveModel(input),
    resolveTool: async (input) =>
      choices.tools[toolKey(input.providerId, input.toolName)] ?? fallback.resolveTool(input),
    resolveKnowledge: async (datasetId) =>
      choices.knowledge[knowledgeKey(datasetId)] ?? fallback.resolveKnowledge(datasetId),
  }
}
