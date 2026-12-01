// Cross-provider deferred tool discovery for the AI SDK dispatch path.
//
// Tiered, cache-preserving architecture (Q4/Q5):
//   1. Native direct Anthropic (`strategy: "native-anthropic"`): tags deferred
//      tools with `providerOptions.anthropic.deferLoading = true` and exposes
//      Anthropic's native BM25 tool search tool — zero `activeTools` churn.
//   2. Native direct OpenAI Responses (`strategy: "native-openai"`): tags
//      deferred tools with `providerOptions.openai.deferLoading = true` and
//      exposes OpenAI's native `tool_search` — zero `activeTools` churn.
//   3. Static-proxy mode (`strategy: "static-proxy"`, default for all other
//      AI SDK providers and capped providers): keeps the top-level `activeTools`
//      array 100% STATIC (`[...resident, ToolSearch, call_deferred_tool]`).
//      `ToolSearch` returns matched tools' full JSON Schema + description in
//      the conversation tail; `call_deferred_tool` executes the real deferred
//      tool through its validator, permission gate, hooks, and multimodal
//      `toModelOutput`. Provider KV prompt caches stay warm across every
//      discovery without ever overflowing tool caps or triggering LRU thrash.
//   4. Legacy `active-tools` mode (`strategy: "active-tools"`): retained only
//      for explicit opt-in callers.

import { asSchema, tool } from "ai"
import type { Tool, ToolSet } from "ai"
import { z } from "zod"
import { modelToolName, restoreToolName } from "../../policy/tool-catalog/model-names.ts"
import type { ConversationMessage } from "../../shared/wire/conversation.ts"

export const AI_SDK_TOOL_SEARCH_NAME = "ToolSearch"
export const AI_SDK_CALL_DEFERRED_TOOL_NAME = "call_deferred_tool"

/** Auto-deferral thresholds when `toolSearchMode === "auto"`. */
export const AUTO_DEFER_TOOL_COUNT_THRESHOLD = 30
/** ~10,000 estimated tokens at ~4 chars/token. */
export const AUTO_DEFER_SCHEMA_CHAR_THRESHOLD = 40_000

export type AiSdkToolSearchStrategy =
  "static-proxy" | "native-anthropic" | "native-openai" | "active-tools"

/** Where one AI SDK tool came from, for deciding whether it stays resident. */
export interface AiSdkToolSource {
  serverName?: string | undefined
  alwaysLoad?: boolean | undefined
}

/** The send options the controller reads. */
export interface ToolSearchSendOptions {
  toolSearchMode?: unknown
  toolSearchEnabled?: unknown
  alwaysLoadServers?: unknown
  alwaysLoadTools?: unknown
}

export interface AiSdkToolSearchController {
  /** Active deferral strategy for this session. */
  strategy: AiSdkToolSearchStrategy
  /** Every tool plus discovery helpers, in sorted-key order. */
  tools: ToolSet
  /** Active top-level tools sent on each model step (static in static-proxy & native modes). */
  activeToolNames(): string[]
  /** Optional `prepareStep` hook (undefined for native provider deferral). */
  prepareStep?: (() => { activeTools: string[] }) | undefined
  /** Tools that start deferred (not resident), sorted; discoverable by ToolSearch. */
  deferredToolNames(): string[]
  /** Model-facing instructions naming the deferred tools, or null when none are. */
  deferredToolsPrompt(): string | null
  /** The cap on active tools (ToolSearch included), or null when uncapped. */
  maxActiveTools(): number | null
  /** Tighten the cap, demoting resident tools (and unloading discoveries in active-tools mode). */
  setMaxActiveTools(limit: number): void
  /** Restore successful discoveries without executing tools or reviving denied tools. */
  restoreConversation(messages: ConversationMessage[]): void
  /**
   * Hot-refresh a server's deferred tools in memory (e.g. on MCP
   * `notifications/tools/list_changed`) without mutating the static top-level
   * `activeTools` prefix.
   */
  updateDeferredServerTools(serverName: string, nextServerTools: ToolSet): void
}

const TOOL_SOURCE = new WeakMap<object, AiSdkToolSource>()

/** Attach non-serializing discovery metadata to one AI SDK tool object. */
export function markAiSdkToolSource<T>(aiTool: T, source: AiSdkToolSource): T {
  if (aiTool && (typeof aiTool === "object" || typeof aiTool === "function")) {
    TOOL_SOURCE.set(aiTool, { ...source })
  }
  return aiTool
}

/** Read attached discovery metadata, if any. */
export function getAiSdkToolSource(aiTool: unknown): AiSdkToolSource | undefined {
  if (aiTool && (typeof aiTool === "object" || typeof aiTool === "function")) {
    return TOOL_SOURCE.get(aiTool)
  }
  return undefined
}

function inferredServerName(toolName: string): string | undefined {
  const match = /^mcp__(.+?)__/.exec(toolName)
  return match?.[1]
}

function configuredToolMatches(
  configured: ReadonlySet<string>,
  name: string,
  source: AiSdkToolSource | undefined
): boolean {
  if (configured.has(name)) return true
  return source?.serverName ? configured.has(`mcp__${source.serverName}__${name}`) : false
}

const CJK_RUN_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu

function tokenizeQueryTerms(normalized: string): string[] {
  const tokens = new Set<string>()
  for (const word of normalized.split(/[^\p{L}\p{N}_:-]+/u)) {
    if (!word) continue
    const cjkRuns = [...word.matchAll(CJK_RUN_PATTERN)].map((match) => match[0])
    if (cjkRuns.length === 0) {
      tokens.add(word)
      continue
    }
    // Keep non-CJK sub-segments (e.g. "v2订单" -> "v2" + CJK n-grams) and emit
    // character bigrams for unspaced CJK text (or single char for 1-char runs).
    for (const nonCjk of word.split(CJK_RUN_PATTERN)) {
      if (nonCjk) tokens.add(nonCjk)
    }
    for (const run of cjkRuns) {
      const chars = [...run]
      if (chars.length === 1) {
        tokens.add(chars[0]!)
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.add(`${chars[i]!}${chars[i + 1]!}`)
        }
      }
    }
  }
  return [...tokens]
}

function scoreCandidate(name: string, description: unknown, query: string): number {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return 0
  const lowerName = name.toLowerCase()
  const lowerDesc = String(description ?? "").toLowerCase()
  const haystack = `${lowerName} ${lowerDesc}`
  if (lowerName === normalized) return 1_000
  if (lowerName.includes(normalized)) return 500

  const phraseBonus = lowerDesc.includes(normalized) ? 150 : 0
  const terms = tokenizeQueryTerms(normalized)
  const hits = terms.filter((term) => haystack.includes(term))
  if (hits.length === 0) return phraseBonus
  const nameHits = hits.filter((term) => lowerName.includes(term)).length
  return phraseBonus + hits.length * 20 + nameHits * 10 + (hits.length === terms.length ? 100 : 0)
}

/**
 * Discovery slots kept free under a cap, so a session whose resident tools
 * alone would fill it can still load a tool on demand.
 */
function discoveryHeadroom(cap: number): number {
  return Math.min(8, Math.floor((cap - 1) / 2))
}

function searchCandidates(
  tools: ToolSet,
  query: string,
  limit: number
): { name: string; description: string; score: number }[] {
  return Object.entries(tools)
    .filter(([name]) => name !== AI_SDK_TOOL_SEARCH_NAME && name !== AI_SDK_CALL_DEFERRED_TOOL_NAME)
    .map(([name, value]) => ({
      name,
      description: String(value?.description ?? ""),
      score: scoreCandidate(name, value?.description, query),
    }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
}

async function resolveJsonSchema(value: unknown): Promise<Record<string, unknown>> {
  const definition = value as { inputSchema?: unknown } | undefined
  if (definition?.inputSchema === undefined) return { type: "object", properties: {} }
  try {
    const resolved = await asSchema(definition.inputSchema as Parameters<typeof asSchema>[0])
      .jsonSchema
    return resolved && typeof resolved === "object"
      ? (resolved as Record<string, unknown>)
      : { type: "object", properties: {} }
  } catch {
    return { type: "object", properties: {} }
  }
}

/**
 * Serialized size of one tool definition the way a provider request carries
 * it (name, description, JSON Schema), or null when its schema cannot be
 * rendered.
 */
async function definitionSize(name: string, value: unknown): Promise<number | null> {
  const definition = value as { description?: unknown; inputSchema?: unknown } | undefined
  try {
    const schema =
      definition?.inputSchema === undefined
        ? {}
        : await asSchema(definition.inputSchema as Parameters<typeof asSchema>[0]).jsonSchema
    return JSON.stringify({
      name,
      description: String(definition?.description ?? ""),
      input_schema: schema,
    }).length
  } catch {
    return null
  }
}

/**
 * Whether `"auto"` mode should activate deferred loading for this tool map:
 * true when tool count exceeds 30 OR total serialized tool schema size exceeds
 * ~10,000 estimated tokens (40,000 chars).
 */
export async function shouldAutoDeferTools(tools: ToolSet | null | undefined): Promise<boolean> {
  if (!tools) return false
  const entries = Object.entries(tools)
  if (entries.length > AUTO_DEFER_TOOL_COUNT_THRESHOLD) return true
  let totalChars = 0
  for (const [name, value] of entries) {
    const size = await definitionSize(name, value)
    if (size !== null) {
      totalChars += size
      if (totalChars > AUTO_DEFER_SCHEMA_CHAR_THRESHOLD) return true
    }
  }
  return false
}

/**
 * Whether deferring the controller's tools makes each request smaller (T04).
 * Deferral removes the deferred tools' definitions and adds ToolSearch's own
 * definition (and `call_deferred_tool` in static-proxy mode) plus the system
 * message naming every deferred tool, so a small catalog of small schemas costs
 * more deferred than inline.
 */
export async function deferralPaysOff(controller: AiSdkToolSearchController): Promise<boolean> {
  const deferred = controller.deferredToolNames()
  if (deferred.length === 0) return false
  let overhead =
    ((await definitionSize(AI_SDK_TOOL_SEARCH_NAME, controller.tools[AI_SDK_TOOL_SEARCH_NAME])) ??
      0) + (controller.deferredToolsPrompt()?.length ?? 0)
  if (controller.tools[AI_SDK_CALL_DEFERRED_TOOL_NAME]) {
    overhead +=
      (await definitionSize(
        AI_SDK_CALL_DEFERRED_TOOL_NAME,
        controller.tools[AI_SDK_CALL_DEFERRED_TOOL_NAME]
      )) ?? 0
  }
  let saved = 0
  for (const name of deferred) {
    const size = await definitionSize(name, controller.tools[name])
    if (size === null) return true
    saved += size
    if (saved > overhead) return true
  }
  return false
}

/** Whether a restored conversation already holds a ToolSearch or call_deferred_tool result. */
export function conversationUsedToolSearch(messages: readonly ConversationMessage[]): boolean {
  return messages.some(
    (message) =>
      message.role === "tool" &&
      Array.isArray(message.content) &&
      message.content.some(
        (part) =>
          part.type === "tool-result" &&
          (part.toolName === AI_SDK_TOOL_SEARCH_NAME ||
            part.toolName === AI_SDK_CALL_DEFERRED_TOOL_NAME)
      )
  )
}

interface DeferredProxyEnvelope {
  __cogniaDeferredProxyResult: true
  targetToolName: string
  output: unknown
}

function isDeferredProxyEnvelope(value: unknown): value is DeferredProxyEnvelope {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    (value as { __cogniaDeferredProxyResult?: unknown }).__cogniaDeferredProxyResult === true
  )
}

/**
 * Build one session-scoped ToolSearch controller, or null when the send has
 * not enabled deferred tool loading and `force` is not set.
 */
export function createAiSdkToolSearchController({
  tools,
  sendOptions = {},
  toolNameAliases = undefined,
  force = false,
  maxActiveTools = null,
  residentTools = [],
  strategy = "static-proxy",
  nativeToolSearch = undefined,
}: {
  tools?: ToolSet | null | undefined
  sendOptions?: ToolSearchSendOptions
  /** Model-facing name → cognia name, for tools renamed for the provider. */
  toolNameAliases?: ReadonlyMap<string, string> | null | undefined
  /** Build even though the send did not explicitly set `toolSearchEnabled: true`. */
  force?: boolean
  /** Most tools one request may carry, ToolSearch included; null for no cap. */
  maxActiveTools?: number | null
  /**
   * Tools to keep resident after the always-load ones, in priority order. A
   * cap that cannot hold every resident tool drops the end of this list first.
   */
  residentTools?: Iterable<string>
  /** Deferral strategy: defaults to cache-preserving `"static-proxy"`. */
  strategy?: AiSdkToolSearchStrategy
  /** Provider-native toolSearch tool instance when using `"native-anthropic"` or `"native-openai"`. */
  nativeToolSearch?: Tool | undefined
}): AiSdkToolSearchController | null {
  if (sendOptions.toolSearchEnabled !== true && !force) return null
  // Native strategies require the caller to supply the provider-native tool;
  // fall back safely to static-proxy if absent.
  const effectiveStrategy: AiSdkToolSearchStrategy =
    (strategy === "native-anthropic" || strategy === "native-openai") && !nativeToolSearch
      ? "static-proxy"
      : strategy

  const aliases: ReadonlyMap<string, string> =
    toolNameAliases instanceof Map ? toolNameAliases : new Map()

  const available: ToolSet = { ...(tools ?? {}) }
  delete available[AI_SDK_TOOL_SEARCH_NAME]
  delete available[AI_SDK_CALL_DEFERRED_TOOL_NAME]

  const alwaysLoadServers = new Set<string>(
    Array.isArray(sendOptions.alwaysLoadServers) ? sendOptions.alwaysLoadServers : []
  )
  const alwaysLoadTools = new Set<string>(
    Array.isArray(sendOptions.alwaysLoadTools) ? sendOptions.alwaysLoadTools : []
  )

  // Resident candidates in priority order: always-load tools first, then the
  // caller's resident list. Under a cap only a prefix of this stays resident.
  const residentOrder: string[] = []
  for (const name of Object.keys(available).sort()) {
    const value = available[name]!
    const restored = restoreToolName(aliases, name)
    const source = TOOL_SOURCE.get(value) ?? {
      serverName: inferredServerName(restored) ?? inferredServerName(name),
    }
    if (
      source.alwaysLoad === true ||
      (source.serverName && alwaysLoadServers.has(source.serverName)) ||
      configuredToolMatches(alwaysLoadTools, name, source) ||
      configuredToolMatches(alwaysLoadTools, restored, source)
    ) {
      residentOrder.push(name)
    }
  }
  const extraResident = new Set<string>()
  for (const requested of residentTools) {
    const name = Object.hasOwn(available, requested) ? requested : modelToolName(aliases, requested)
    if (Object.hasOwn(available, name) && !residentOrder.includes(name)) extraResident.add(name)
  }
  residentOrder.push(...extraResident)

  let cap: number | null = null
  let resident = new Set<string>(residentOrder)
  // Tracked discoveries (used for `active-tools` mode and introspection).
  const discovered: string[] = []

  const helperSlotCount = () => {
    if (effectiveStrategy === "static-proxy") {
      return Object.keys(available).some((name) => !resident.has(name)) ? 2 : 1
    }
    return 1
  }

  const applyCap = (): string[] => {
    if (cap === null) return []
    const helpers = helperSlotCount()
    if (effectiveStrategy === "static-proxy") {
      const residentCap = cap <= helpers ? 0 : Math.max(0, cap - helpers)
      if (resident.size > residentCap) resident = new Set(residentOrder.slice(0, residentCap))
      return []
    }
    const residentCap = cap <= 1 ? 0 : Math.max(0, cap - 1 - discoveryHeadroom(cap))
    if (resident.size > residentCap) resident = new Set(residentOrder.slice(0, residentCap))
    const unloaded: string[] = []
    const maxDiscovered = cap === 1 ? 1 : Math.max(0, cap - 1 - resident.size)
    while (discovered.length > maxDiscovered) {
      unloaded.push(discovered.shift()!)
    }
    return unloaded
  }
  const setCap = (limit: number | null) => {
    if (limit === null) return
    const next = Math.max(1, Math.floor(limit))
    cap = cap === null ? next : Math.min(cap, next)
    applyCap()
  }
  setCap(maxActiveTools)

  const deferredToolNames = () =>
    Object.keys(available)
      .sort()
      .filter((name) => !resident.has(name))

  // ── Tier 1 & 2: Native Provider Deferral (`@ai-sdk/anthropic` / `@ai-sdk/openai`) ──
  if (effectiveStrategy === "native-anthropic" || effectiveStrategy === "native-openai") {
    const providerKey = effectiveStrategy === "native-anthropic" ? "anthropic" : "openai"
    const nativeTools: ToolSet = {}
    for (const name of Object.keys(available).sort()) {
      const base = available[name]!
      if (resident.has(name)) {
        nativeTools[name] = base
      } else {
        const existingOpts =
          (base as { providerOptions?: Record<string, Record<string, unknown>> }).providerOptions ??
          {}
        nativeTools[name] = {
          ...base,
          providerOptions: {
            ...existingOpts,
            [providerKey]: {
              ...(existingOpts[providerKey] ?? {}),
              deferLoading: true,
            },
          },
        } as Tool
      }
    }
    const searchName = effectiveStrategy === "native-anthropic" ? "tool_search" : "tool_search"
    const sortedNative = Object.fromEntries(
      [[searchName, nativeToolSearch!], ...Object.entries(nativeTools)].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0
      )
    )
    return {
      strategy: effectiveStrategy,
      tools: sortedNative,
      activeToolNames: () => Object.keys(sortedNative),
      prepareStep: undefined,
      deferredToolNames,
      deferredToolsPrompt: () => null,
      maxActiveTools: () => cap,
      setMaxActiveTools: (limit) => setCap(limit),
      restoreConversation: () => {},
      updateDeferredServerTools: () => {},
    }
  }

  // ── Tier 3 (default): Static-Proxy Mode & Legacy Active-Tools Mode ────────
  const searchTool = tool({
    description:
      effectiveStrategy === "static-proxy"
        ? `Search tools that are available to this Agent session but deferred from the top-level tool list. Returns each matching tool's description and full JSON inputSchema. Use "select:<tool_name>[,<tool_name>]" for exact lookup or a short capability query, then invoke any deferred tool via ${AI_SDK_CALL_DEFERRED_TOOL_NAME}.`
        : "Search tools that are available to this Agent session but deferred from the current prompt. Calling ToolSearch activates the returned tools for later steps in this session. Use select:<tool_name>[,<tool_name>] for exact activation, or a short capability query for ranked discovery.",
    inputSchema: z.object({
      query: z
        .string()
        .min(1)
        .describe('Capability query or exact selector such as "select:write,git_commit".'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(8)
        .optional()
        .describe("Maximum matches to return (default 5, max 8)."),
    }),
    execute: async ({ query, limit = 5 }) => {
      const exact = /^select\s*:/i.test(query)
      let rawMatches: { name: string; description: string }[]
      let missing: string[] = []
      if (exact) {
        const requested = [
          ...new Set(
            query
              .replace(/^select\s*:/i, "")
              .split(/[\s,]+/)
              .map((name) => name.trim())
              .filter(Boolean)
              .map((name) => (Object.hasOwn(available, name) ? name : modelToolName(aliases, name)))
          ),
        ]
        rawMatches = requested
          .filter((name) => Object.hasOwn(available, name))
          .sort()
          .slice(0, limit)
          .map((name) => ({ name, description: String(available[name]?.description ?? "") }))
        missing = requested.filter((name) => !Object.hasOwn(available, name)).sort()
      } else {
        rawMatches = searchCandidates(available, query, limit).map(
          ({ score: _score, ...entry }) => entry
        )
      }

      const matches =
        effectiveStrategy === "static-proxy"
          ? await Promise.all(
              rawMatches.map(async (entry) => ({
                ...entry,
                inputSchema: await resolveJsonSchema(available[entry.name]),
              }))
            )
          : rawMatches

      const requested = matches.map((entry) => entry.name)
      const previouslyActive = new Set(discovered)
      for (const name of [...requested].reverse()) {
        if (resident.has(name)) continue
        const at = discovered.indexOf(name)
        if (at >= 0) discovered.splice(at, 1)
        discovered.push(name)
      }
      const evicted = applyCap()
      const unloaded = evicted.filter((name) => previouslyActive.has(name))
      const activated =
        effectiveStrategy === "static-proxy"
          ? requested
          : requested.filter((name) => resident.has(name) || discovered.includes(name))
      return JSON.stringify({
        query,
        matches,
        activated,
        ...(effectiveStrategy === "static-proxy"
          ? { invokeVia: AI_SDK_CALL_DEFERRED_TOOL_NAME }
          : {}),
        ...(missing.length ? { missing } : {}),
        ...(unloaded.length ? { unloaded: unloaded.sort() } : {}),
      })
    },
  })

  const callDeferredTool =
    effectiveStrategy === "static-proxy"
      ? tool({
          description: `Invoke a deferred tool discovered via ${AI_SDK_TOOL_SEARCH_NAME}. Pass the exact tool_name and its JSON arguments object matching the inputSchema returned by ${AI_SDK_TOOL_SEARCH_NAME}.`,
          inputSchema: z.object({
            tool_name: z.string().min(1).describe("Exact name of the deferred tool to invoke."),
            arguments: z
              .record(z.string(), z.unknown())
              .default({})
              .describe("Arguments object matching the target tool's inputSchema."),
          }),
          execute: async ({ tool_name, arguments: args }, options) => {
            const resolvedName = Object.hasOwn(available, tool_name)
              ? tool_name
              : modelToolName(aliases, tool_name)
            const target = Object.hasOwn(available, resolvedName)
              ? available[resolvedName]
              : undefined
            if (!target || typeof target.execute !== "function") {
              throw new Error(
                `Deferred tool "${tool_name}" is not available in this session. Call ${AI_SDK_TOOL_SEARCH_NAME} to inspect permitted tools.`
              )
            }
            const output = await target.execute(args ?? {}, options)
            if (typeof target.toModelOutput === "function") {
              const envelope: DeferredProxyEnvelope = {
                __cogniaDeferredProxyResult: true,
                targetToolName: resolvedName,
                output,
              }
              return envelope
            }
            return output
          },
          toModelOutput: ({ toolCallId, input, output }) => {
            if (isDeferredProxyEnvelope(output)) {
              const target = available[output.targetToolName]
              if (target && typeof target.toModelOutput === "function") {
                return target.toModelOutput({
                  toolCallId,
                  input: (input as { arguments?: unknown } | undefined)?.arguments ?? {},
                  output: output.output,
                } as never)
              }
              return {
                type: "text" as const,
                value:
                  typeof output.output === "string"
                    ? output.output
                    : JSON.stringify(output.output ?? null),
              }
            }
            return {
              type: "text" as const,
              value: typeof output === "string" ? output : JSON.stringify(output ?? null),
            }
          },
        })
      : undefined

  const allTools: ToolSet = Object.fromEntries(
    [
      [AI_SDK_TOOL_SEARCH_NAME, searchTool],
      ...(callDeferredTool ? [[AI_SDK_CALL_DEFERRED_TOOL_NAME, callDeferredTool]] : []),
      ...Object.entries(available),
    ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  )

  const activeToolNames = () => {
    if (effectiveStrategy === "static-proxy") {
      const hasDeferred = deferredToolNames().length > 0
      const includeProxy = hasDeferred && (cap === null || cap >= 2)
      const keepToolSearch = cap !== 1 || resident.size === 0
      return Object.keys(allTools).filter(
        (name) =>
          (name === AI_SDK_TOOL_SEARCH_NAME && keepToolSearch) ||
          (name === AI_SDK_CALL_DEFERRED_TOOL_NAME && includeProxy) ||
          resident.has(name)
      )
    }
    const keepToolSearch = cap !== 1 || (resident.size === 0 && discovered.length === 0)
    return Object.keys(allTools).filter(
      (name) =>
        (name === AI_SDK_TOOL_SEARCH_NAME && keepToolSearch) ||
        resident.has(name) ||
        discovered.includes(name)
    )
  }

  return {
    strategy: effectiveStrategy,
    tools: allTools,
    restoreConversation(messages) {
      discovered.length = 0
      for (const message of messages) {
        if (message.role !== "tool" || !Array.isArray(message.content)) continue
        for (const part of message.content) {
          if (part.type !== "tool-result" || part.toolName !== AI_SDK_TOOL_SEARCH_NAME) continue
          if (part.output.type !== "text") continue
          let result: { activated?: unknown; unloaded?: unknown }
          try {
            result = JSON.parse(part.output.value)
          } catch {
            continue
          }
          if (!result || !Array.isArray(result.activated)) continue
          for (const requested of result.activated) {
            if (typeof requested !== "string") continue
            const name = Object.hasOwn(available, requested)
              ? requested
              : modelToolName(aliases, requested)
            if (!Object.hasOwn(available, name) || resident.has(name)) continue
            const at = discovered.indexOf(name)
            if (at >= 0) discovered.splice(at, 1)
            discovered.push(name)
          }
          if (Array.isArray(result.unloaded)) {
            for (const name of result.unloaded) {
              const at = discovered.indexOf(name)
              if (at >= 0) discovered.splice(at, 1)
            }
          }
          applyCap()
        }
      }
    },
    activeToolNames,
    prepareStep: () => ({ activeTools: activeToolNames() }),
    deferredToolNames,
    deferredToolsPrompt: () => {
      const names = deferredToolNames()
      if (names.length === 0) return null
      const why =
        cap === null
          ? "Some tools are not loaded into this conversation up front."
          : `This provider accepts at most ${cap} tool definitions per request, so some tools are not loaded up front.`
      const how =
        effectiveStrategy === "static-proxy"
          ? `Before calling one of them, inspect its schema with ${AI_SDK_TOOL_SEARCH_NAME} using "select:<name>[,<name>]" or a short capability query, then invoke it via ${AI_SDK_CALL_DEFERRED_TOOL_NAME}({ tool_name, arguments }).`
          : `Before calling one of them, load it with ${AI_SDK_TOOL_SEARCH_NAME} using "select:<name>[,<name>]", or search by capability with a short query.`
      return [
        why,
        how,
        `Tools available through ${AI_SDK_TOOL_SEARCH_NAME}: ${names.join(", ")}.`,
      ].join(" ")
    },
    maxActiveTools: () => cap,
    setMaxActiveTools: (limit) => setCap(limit),
    updateDeferredServerTools: (serverName, nextServerTools) => {
      // Remove stale non-resident tools belonging to `serverName` and insert
      // the refreshed deferred set without altering static `resident`/`activeTools`.
      const prefix = `mcp__${serverName}__`
      for (const existingName of Object.keys(available)) {
        if (resident.has(existingName)) continue
        const source = TOOL_SOURCE.get(available[existingName]!)
        const restored = restoreToolName(aliases, existingName)
        if (
          source?.serverName === serverName ||
          existingName.startsWith(prefix) ||
          restored.startsWith(prefix)
        ) {
          delete available[existingName]
        }
      }
      for (const [toolName, toolDef] of Object.entries(nextServerTools)) {
        if (resident.has(toolName)) continue
        available[toolName] = markAiSdkToolSource(toolDef, { serverName })
      }
    },
  }
}
