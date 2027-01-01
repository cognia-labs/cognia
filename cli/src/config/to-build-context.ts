/**
 * Bridge: a resolved CLI {@link ResolvedConfig} → the desktop's
 * {@link BuildOptionsContext}.
 *
 * This is the heart of "behave exactly like the desktop agent". Instead of
 * re-implementing option assembly, the CLI shapes its file/env/flag config into
 * the same `AppSettings` + `ChatSession` inputs the desktop feeds, then calls
 * the SAME `resolveSendOptions`. The only CLI-specific bits are the two
 * injected seams added to `BuildOptionsContext`:
 *   - `preloadedMcpServers: []` — no Dexie MCP lookup (v1 ships no MCP).
 *   - `preloadedEnv`           — native-Anthropic auth env, since the CLI can't
 *                                reach the desktop's Rust account/proxy resolvers.
 *
 * Provider routing mirrors the dispatch router (`sidecar/dispatch/index.mjs`):
 *   - provider "anthropic" → native claude-agent-sdk path, authed via env
 *     (ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL).
 *   - any other provider   → ai-sdk path, authed via `providerCredentials`,
 *     which `resolveSendOptions` derives from `appSettings.providerSettings`.
 * Populating both means whichever path the router picks is correctly credentialed.
 */

import nodeFs from "node:fs/promises"
import { defaultAsyncDiscoveryFs } from "../util/fs"
import os from "node:os"
import path from "node:path"
import { readProjectLspFile } from "@/lib/lsp/project-file-reader"
import { resolveHome } from "./load"

import type { ProviderSettingsEntry } from "@/lib/ai/provider-consumption"
import {
  getBuiltInProviderDefaultBaseURL,
  isBuiltInProviderId,
} from "@cognia/provider-types/built-in-provider-catalog"
import { claudeCodeBaseURL } from "@cognia/provider-types/provider-protocol"
import { generateDefaultMappings } from "@cognia/provider-routing"
import { tierRankingInput } from "@cognia/provider-routing/build-preview-engine"
import type { ModelMapping } from "@cognia/provider-types/model-mapping"
import {
  DEFAULT_ROUTER_FUSION_ENABLED,
  DEFAULT_ROUTER_FUSION_SURFACES,
} from "@cognia/router-fusion/settings/switches"
import { DEFAULT_AUTO_ROUTING } from "@cognia/plugin-contract/types/routing/tool-route"
import type { BuildOptionsContext } from "@/lib/claude/build-options"
import type {
  AppSettings,
  Character,
  ChatSession,
  McpServer,
  SessionKind,
} from "@cognia/agent-config-types"
import type { AgentModeConfig } from "@cognia/plugin-contract/types/agent/agent-mode"
import { freshInstallWebReader } from "@/lib/web/reader/reader-settings"
import {
  DEFAULT_SOURCE_VERIFICATION_SETTINGS,
  normalizeSearchProviderHealthSettings,
} from "@cognia/web-search/types"

import { resolveBuiltinProcessSandbox } from "../runtime/sandbox/builtin-process-sandbox"

import { buildAgentModeSessionUpdate } from "@/lib/agent/mode-session-update"
import { resolveActiveModel } from "./active-model"
import { declaredModelWindows } from "./context-window"
import { effectivePermissionMode } from "./agent-mode"
import { buildDefaultSystemPrompt } from "./default-system-prompt"
import { composeSystemPrompt, outputStyleInstruction } from "./output-style"
import { cliEngineSelection, type ResolvedConfig } from "./schema"
import { isTrusted } from "./trusted-folders"
import { modelSupportsEffort, thinkingLevelToEffort } from "./thinking"

export interface ToBuildContextParams {
  /** Stable session id for this run (also used by handoff). */
  sessionId: string
  config: ResolvedConfig
  /**
   * MCP servers (from `.mcp.json`) to expose this turn. Fed verbatim to the
   * `preloadedMcpServers` build-options seam so the resolver never touches
   * Dexie. Defaults to `[]` (no MCP) when omitted.
   */
  mcpServers?: McpServer[]
  /** Skill ids to enable for this turn (resolved through `renderSkillsSection`). */
  ephemeralSkillIds?: string[]
  /**
   * Session kind. Defaults to `"direct"` (plain chat). Set to
   * `"workflow-editor"` to activate the desktop Workflow Copilot path in
   * `resolveSendOptions` — it swaps the system prompt for
   * `buildWorkflowCopilotPrompt`, scopes tools to `WORKFLOW_COPILOT_ALLOWED_TOOLS`
   * (the `wf_*` suite), and injects the live graph snapshot read from the editor
   * store registered for `sessionId`. The resolver derives the workflow id from
   * a `sessionId` shaped `workflow:<id>`.
   */
  sessionKind?: SessionKind
  /**
   * The resolved active agent mode (built-in or `.cognia/modes/*.json` custom),
   * or null/undefined for plain chat. Threaded into `BuildOptionsContext.agentMode`
   * so the SAME `resolveSendOptions` applies its system-prompt append, tool
   * allow-list, model override, and permission ruleset. Resolution is async
   * (reads disk), so the caller resolves it and passes it in. */
  agentMode?: AgentModeConfig | null
  /**
   * Marks a live, user-facing TUI turn so the shared `resolveSendOptions` still
   * requests token-level partial messages despite the CLI's injected
   * `preloadedEnv` / `preloadedMcpServers`. Without partials the native
   * Anthropic SDK streams nothing during a long single generation (e.g. writing
   * a large file), starving the run-and-capture idle watchdog into a spurious
   * "stream idle for 60000ms" interrupt. Only the interactive session-runner
   * sets this; one-shot (`run.ts`, idle disabled) and subagents leave it off.
   */
  interactive?: boolean
  /**
   * The outgoing prompt text, threaded to `routingContextHint.promptText` so
   * opt-in auto routing (`config.autoRoute`) can score the prompt's difficulty
   * and pick a tier alias. Only the one-shot `run` path knows the prompt up
   * front; the persistent interactive session resolves options once at session
   * start (bound to one dispatcher), so it leaves this off.
   */
  routingPromptText?: string
  /**
   * The workspace mounting the cwd, resolved by the caller when Prompt Center
   * overrides are loaded (`primeCliPromptOverrides`), so a workspace-scoped
   * override applies to the base prompt and the build-options prompt slots.
   */
  promptWorkspaceId?: string
  /** Injected clock for deterministic tests; defaults to `Date.now()`. */
  now?: number
}

type DeclaredModelWindow = ReturnType<typeof declaredModelWindows>[number]

/** A provider entry plus what the user declared about its models. */
type CliProviderSettingsEntry = ProviderSettingsEntry & {
  customModelMetadata?: Record<string, DeclaredModelWindow>
}

/** Declared windows as model metadata, which every window lookup ranks first. */
function windowMetadata(
  config: ResolvedConfig,
  providerId: string,
  activeModel: string | undefined
): Pick<CliProviderSettingsEntry, "customModelMetadata"> {
  const windows = declaredModelWindows(
    config,
    providerId,
    providerId === config.provider ? activeModel : undefined
  )
  return windows.length > 0
    ? { customModelMetadata: Object.fromEntries(windows.map((row) => [row.id, row])) }
    : {}
}

/** Build the `providerSettings` map the credential resolver reads. */
function buildProviderSettings(
  config: ResolvedConfig,
  activeModel: string | undefined
): Record<string, CliProviderSettingsEntry> {
  const out: Record<string, CliProviderSettingsEntry> = {}
  for (const [id, p] of Object.entries(config.providers)) {
    // Subscription providers that ride the OpenAI protocol (OpenCode Zen/Go,
    // codex-style endpoints) authenticate with the subscription token as a
    // bearer key. Anthropic is native + authed via env (CLAUDE_CODE_OAUTH_TOKEN
    // in `buildPreloadedEnv`), so we never fold its token in here.
    const bearer = id === "anthropic" ? p.apiKey : (p.apiKey ?? p.authToken)
    // Built-in openai-compat providers (deepseek, groq, opencode/opencode-go,
    // xai, togetherai, …) speak the OpenAI protocol but live at their OWN
    // gateway. Without a base URL the `@ai-sdk/openai` client defaults to
    // api.openai.com and the provider's key is rejected ("Incorrect API key").
    // The desktop persists the gateway URL when a provider is added; the CLI
    // has no such step, so backfill the catalog default whenever the user only
    // configured a key. An explicit config `baseURL` still wins. (Anthropic is
    // native + env-authed via `buildPreloadedEnv`, so its base URL is skipped
    // here.) Custom providers (explicit protocol) aren't in the catalog →
    // `undefined`, leaving their own `baseURL` untouched.
    const baseURL =
      p.baseURL ?? (id === "anthropic" ? undefined : getBuiltInProviderDefaultBaseURL(id))
    out[id] = {
      enabled: true,
      ...(bearer ? { apiKey: bearer } : {}),
      ...(baseURL ? { baseURL } : {}),
      ...(p.headers ? { customHeaders: p.headers } : {}),
      ...(p.model ? { defaultModel: p.model } : {}),
      // Wire-protocol override for non-anthropic built-ins — mirrors the
      // desktop settings' apiProtocol selector (Part 2 of the baseURL fix).
      // Genuinely custom ids get their `protocol` via `buildCustomProviders`
      // below instead; the literal "anthropic" id always dispatches through
      // the native Claude Agent SDK subprocess regardless of this field, so
      // both are excluded here (matches `sidecar/dispatch/index.mjs`'s
      // id-based routing).
      ...(p.protocol && id !== "anthropic" && isBuiltInProviderId(id)
        ? { apiProtocol: p.protocol }
        : {}),
      // A custom provider carries its windows on its own definition below. Not
      // as `discoveredModels`: that list says which models the provider has.
      ...(p.protocol && !isBuiltInProviderId(id) ? {} : windowMetadata(config, id, activeModel)),
    }
  }
  // Settings without an Anthropic row mean "on", because the desktop signs in
  // on its own. Here an unnamed provider has no login at all.
  if (!out.anthropic && config.provider !== "anthropic") out.anthropic = { enabled: false }
  return out
}

/**
 * Self-hosted / custom providers — any entry carrying an explicit `protocol`
 * whose id is NOT one of the catalog's built-in provider ids (deepseek, groq,
 * openrouter, … not just the literal protocol-family names). Built-in ids
 * get their protocol override folded into `providerSettings[id].apiProtocol`
 * instead (see `buildProviderSettings`), so they need no custom def here.
 */
function buildCustomProviders(
  config: ResolvedConfig,
  activeModel: string | undefined
): AppSettings["customProviders"] {
  const customs = Object.entries(config.providers)
    .filter(([id, p]) => p.protocol && !isBuiltInProviderId(id))
    .map(([id, p]) => ({
      id,
      name: id,
      protocol: p.protocol,
      ...(p.baseURL ? { baseURL: p.baseURL } : {}),
      ...(p.apiKey ? { apiKey: p.apiKey } : {}),
      ...(p.headers ? { customHeaders: p.headers } : {}),
      ...(p.model ? { defaultModel: p.model } : {}),
      ...windowMetadata(config, id, activeModel),
    }))
  return customs.length ? (customs as unknown as AppSettings["customProviders"]) : undefined
}

/** Project desktop-independent CLI search config onto the shared app contract. */
export function buildSearchAppSettings(config: ResolvedConfig): Partial<AppSettings> {
  const search = config.search
  if (!search) return {}
  const searchProviders = Object.fromEntries(
    Object.entries(search.providers ?? {}).map(([id, provider], index) => [
      id,
      {
        providerId: id,
        apiKey: provider.apiKey ?? "",
        ...(provider.apiKeys?.length ? { apiKeys: provider.apiKeys } : {}),
        ...(provider.apiKeyRotationEnabled !== undefined
          ? { apiKeyRotationEnabled: provider.apiKeyRotationEnabled }
          : {}),
        ...(provider.apiKeyRotationStrategy
          ? { apiKeyRotationStrategy: provider.apiKeyRotationStrategy }
          : {}),
        enabled:
          provider.enabled ??
          (!["deepseek", "tinyfish", "searxng"].includes(id) &&
            Boolean(provider.apiKey || provider.apiKeys?.length)),
        priority: provider.priority ?? index + 1,
        ...(provider.cx ? { cx: provider.cx } : {}),
        ...(provider.engine ? { engine: provider.engine } : {}),
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(provider.allowPrivateEndpoint !== undefined
          ? { allowPrivateEndpoint: provider.allowPrivateEndpoint }
          : {}),
        ...(provider.model ? { model: provider.model } : {}),
        ...(provider.defaultOptions ? { defaultOptions: provider.defaultOptions } : {}),
      },
    ])
  ) as AppSettings["searchProviders"]

  return {
    ...(search.defaultProvider ? { defaultSearchProvider: search.defaultProvider } : {}),
    ...(search.maxResults != null ? { searchMaxResults: search.maxResults } : {}),
    ...(search.fallbackEnabled != null ? { searchFallbackEnabled: search.fallbackEnabled } : {}),
    ...(search.maxRetries != null ? { searchMaxRetries: search.maxRetries } : {}),
    ...(search.searchType ? { defaultSearchType: search.searchType } : {}),
    ...(search.searchDepth ? { defaultSearchDepth: search.searchDepth } : {}),
    ...(search.recency ? { defaultSearchRecency: search.recency } : {}),
    ...(search.country ? { defaultSearchCountry: search.country } : {}),
    ...(search.language ? { defaultSearchLanguage: search.language } : {}),
    ...(search.includeDomains ? { defaultIncludeDomains: search.includeDomains } : {}),
    ...(search.excludeDomains ? { defaultExcludeDomains: search.excludeDomains } : {}),
    ...(search.includeAnswer != null ? { defaultIncludeAnswer: search.includeAnswer } : {}),
    ...(search.includeRawContent != null
      ? { defaultIncludeRawContent: search.includeRawContent }
      : {}),
    ...(search.safeSearch
      ? {
          searchSafeSearchEnabled: search.safeSearch !== "off",
          searchSafeSearchLevel: search.safeSearch,
        }
      : {}),
    ...(search.cacheEnabled != null ? { searchCacheEnabled: search.cacheEnabled } : {}),
    ...(search.cacheTTL != null ? { searchCacheTTL: search.cacheTTL } : {}),
    ...(search.cacheMaxEntries != null ? { searchCacheMaxEntries: search.cacheMaxEntries } : {}),
    // Only when configured — an absent block leaves the AppSettings field
    // undefined and the breaker runs on library defaults.
    ...(search.providerHealth
      ? { searchProviderHealth: normalizeSearchProviderHealthSettings(search.providerHealth) }
      : {}),
    ...(search.sourceVerification
      ? {
          sourceVerificationSettings: {
            ...DEFAULT_SOURCE_VERIFICATION_SETTINGS,
            ...search.sourceVerification,
          },
        }
      : {}),
    ...(Object.keys(searchProviders ?? {}).length > 0 ? { searchProviders } : {}),
  }
}

/**
 * Native-Anthropic auth env. The claude-agent-sdk reads these from the spawned
 * process env; the ai-sdk path ignores them (it uses providerCredentials), so
 * this is `{}` for non-Anthropic providers.
 */
function buildPreloadedEnv(config: ResolvedConfig): Record<string, string> {
  return config.provider === "anthropic" ? claudeCodeCredentialEnv(config) : {}
}

/** What Claude Code reads for the configured Anthropic connection. */
export function claudeCodeCredentialEnv(config: ResolvedConfig): Record<string, string> {
  const p = config.providers.anthropic
  const env: Record<string, string> = {}
  // A subscription token authenticates the native agent SDK without a metered
  // API key (Claude Pro/Max). Prefer it when present; the API key still rides
  // along so an explicit key can override per the SDK's own precedence.
  if (p?.authToken) env.CLAUDE_CODE_OAUTH_TOKEN = p.authToken
  if (p?.apiKey) env.ANTHROPIC_API_KEY = p.apiKey
  const root = claudeCodeBaseURL(p?.baseURL)
  if (root) env.ANTHROPIC_BASE_URL = root
  if (p?.headers)
    env.ANTHROPIC_CUSTOM_HEADERS = Object.entries(p.headers)
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n")
  return env
}

/**
 * Translate a resolved CLI config into the desktop's `BuildOptionsContext`.
 * The returned ctx is fed verbatim to `resolveSendOptions`.
 */
/**
 * The synthetic `ChatSession` the CLI runs with. Shared between
 * {@link toBuildContext} (in-memory, per-turn) and `cli-session-store`
 * (persisted into the CLI-local Dexie so the headless goal/judge runners that
 * read `getSession()` resolve the same row).
 */
export function buildCliSession(
  sessionId: string,
  config: ResolvedConfig,
  now: number,
  sessionKind: SessionKind = "direct",
  agentMode?: AgentModeConfig | null,
  promptWorkspaceId?: string
): ChatSession {
  const selection = sessionKind === "direct" ? cliEngineSelection(config) : undefined
  const model = resolveActiveModel(
    config,
    agentMode ? buildAgentModeSessionUpdate(agentMode).model : undefined
  )
  // Forward the thinking level as `effort` only when the resolved model
  // actually supports it — otherwise the SDK would reject the request. The
  // preference still persists in config so it re-applies after switching to a
  // reasoning-capable model.
  const effort =
    config.thinkingLevel && modelSupportsEffort(config.provider, model)
      ? thinkingLevelToEffort(config.thinkingLevel)
      : undefined
  // The session permission mode wins over the agent mode's inside
  // `resolveSendOptions`, so fold the mode's permission ruleset in HERE when the
  // user hasn't explicitly chosen one — otherwise selecting the built-in `plan`
  // mode would never make the agent read-only. An explicit `/mode` choice still
  // wins (see `effectivePermissionMode`).
  const permissionMode = effectivePermissionMode(
    config.permissionMode,
    agentMode ?? undefined,
    config.permissionModeExplicit
  )
  // A style is a suffix. A session prompt would override the AI SDK baseline
  // (including its Prompt Center revision) before the shared resolver sees it.
  const promptContext = promptWorkspaceId ? { workspaceId: promptWorkspaceId } : {}
  const aiSdk = selection?.engine === "ai-sdk"
  const style = aiSdk ? outputStyleInstruction(config.outputStyle, promptContext) : null
  return {
    id: sessionId,
    title: "cli",
    kind: sessionKind,
    model,
    providerOverride: config.provider,
    ...(selection ? { engineMode: selection.mode } : {}),
    ...(style ? { outputStyle: "custom", customOutputStyle: style } : {}),
    systemPrompt: aiSdk
      ? composeSystemPrompt(config.systemPrompt, undefined)
      : composeSystemPrompt(
          config.systemPrompt ??
            buildDefaultSystemPrompt({
              cwd: config.cwd,
              now,
              permissionMode,
              ...promptContext,
              ...(config.agentBackend ? { externalBackend: config.agentBackend } : {}),
            }),
          config.outputStyle,
          promptContext
        ),
    workingDir: config.cwd,
    permissionMode,
    ...(effort ? { effort } : {}),
    createdAt: now,
    updatedAt: now,
  } as ChatSession
}

/** The instruction loader's filesystem, over Node's. */
const nodeInstructionFs: NonNullable<BuildOptionsContext["instructionsHost"]>["fs"] =
  defaultAsyncDiscoveryFs

/** Parse a `"provider/model"` or `"model"` override into a mapping entry. */
function parseRoleModelOverride(
  spec: string,
  defaultProvider: string
): { providerId: string; modelId: string } {
  const trimmed = spec.trim()
  const slash = trimmed.indexOf("/")
  if (slash > 0 && slash < trimmed.length - 1) {
    return { providerId: trimmed.slice(0, slash), modelId: trimmed.slice(slash + 1) }
  }
  return { providerId: defaultProvider, modelId: trimmed }
}

/**
 * Build `AppSettings.modelMappings` from the CLI's configured providers plus any
 * explicit `routerFusion.models` role overrides (`fast`, `balanced`, `powerful`).
 * Shared between `toBuildContext` and `/council` so both resolve identical aliases.
 */
export function buildCliModelMappings(config: ResolvedConfig, now = Date.now()): ModelMapping[] {
  const base = generateDefaultMappings(
    tierRankingInput({
      defaultProvider: config.provider,
      providerSettings: buildProviderSettings(
        config,
        config.model
      ) as unknown as AppSettings["providerSettings"],
      customProviders: buildCustomProviders(config, config.model),
    })
  )
  const overrides = config.routerFusion?.models
  if (!overrides) return base
  const byAlias = new Map<string, ModelMapping>(base.map((m) => [m.alias, m]))
  for (const alias of ["fast", "balanced", "powerful"] as const) {
    const spec = overrides[alias]
    if (!spec) continue
    const entry = parseRoleModelOverride(spec, config.provider)
    const existing = byAlias.get(alias)
    const rest = (existing?.providers ?? []).filter(
      (p) => !(p.providerId === entry.providerId && p.modelId === entry.modelId)
    )
    byAlias.set(alias, {
      id: existing?.id ?? `cli-${alias}`,
      alias,
      providers: [entry, ...rest],
      distribution: "priority",
      enabled: true,
      isDefault: false,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })
  }
  return [...byAlias.values()]
}

export function toBuildContext(params: ToBuildContextParams): BuildOptionsContext {
  const { sessionId, config } = params
  const now = params.now ?? Date.now()
  const session = buildCliSession(
    sessionId,
    config,
    now,
    params.sessionKind,
    params.agentMode,
    params.promptWorkspaceId
  )
  const model = session.model

  const appSettings = {
    defaultProvider: config.provider,
    defaultModel: model,
    defaultSystemPrompt: session.systemPrompt,
    aiSdkRuntime: config.aiSdkRuntime,
    permissionMode: config.permissionMode,
    builtinTools: config.builtinTools,
    toolSearchRuntime: config.toolSearchRuntime ?? { enabled: true },
    providerSettings: buildProviderSettings(config, model),
    customProviders: buildCustomProviders(config, model),
    webTools: {
      enabled: config.webTools !== false,
      ...(config.preferCogniaSearch !== undefined
        ? { preferCogniaSearch: config.preferCogniaSearch }
        : {}),
      ...(config.preferCogniaFetch !== undefined
        ? { preferCogniaFetch: config.preferCogniaFetch }
        : {}),
      ...(config.allowPrivateHosts !== undefined
        ? { allowPrivateHosts: config.allowPrivateHosts }
        : {}),
    },
    webReader: config.webReader ?? freshInstallWebReader(),
    // The same three rungs the desktop reads off AppSettings. Feeding them here
    // rather than inventing a CLI-specific gate means `resolveSendOptions`
    // applies one ladder: the session and character rungs above still win, the
    // unsandboxed Bash / Edit / Write are denied by the same block, and the
    // model is steered to the same `sandbox_*` tools. Absent config leaves
    // `sandboxDefaultEnabled` undefined, which resolves to off exactly as
    // before.
    ...(config.sandbox?.enabled === undefined
      ? {}
      : { sandboxDefaultEnabled: config.sandbox.enabled }),
    ...(config.sandbox?.tier ? { sandboxTier: config.sandbox.tier } : {}),
    ...(config.sandbox?.policy ? { sandboxPolicy: config.sandbox.policy } : {}),
    ...buildSearchAppSettings(config),
    selfInvokeTools: {
      skill: config.skillTool === true,
      slashCommand: config.slashCommandTool === true,
    },
    // Always cache-optimize the CLI's prompt assembly: per-turn dynamic sections
    // (twin RAG chunks, memory recall) move to the END of the prompt so the
    // leading prefix stays byte-stable across turns. That lets every provider's
    // prompt cache keep hitting — Anthropic cache_control, OpenAI/DeepSeek
    // automatic prefix caching — turn after turn. Byte-identical to the legacy
    // assembly when no dynamic section is present, so it's safe to force on.
    cacheOptimizationEnabled: true,
    // Forward both `autoCompact: false` and `autoCompactThreshold` to the
    // sidecar so CLI and sidecar share one single compaction threshold (P69).
    ...(config.autoCompact === false || config.autoCompactThreshold !== undefined
      ? {
          compaction: {
            ...(config.autoCompact === false ? { enabled: false } : {}),
            ...(config.autoCompactThreshold !== undefined
              ? { fraction: config.autoCompactThreshold }
              : {}),
          },
        }
      : {}),
    // Opt-in auto routing and/or CLI Router + Fusion config (P52).
    // When neither `autoRoute` nor `routerFusion` is configured, `modelMappings`
    // stays omitted so ordinary turns remain byte-identical to historical runs.
    ...(config.autoRoute || (config.routerFusion && config.routerFusion.enabled !== false)
      ? { modelMappings: buildCliModelMappings(config, now) }
      : {}),
    ...(config.autoRoute ? { autoRouting: { ...DEFAULT_AUTO_ROUTING, enabled: true } } : {}),
    ...(config.routerFusion
      ? {
          routerFusion: {
            enabled: config.routerFusion.enabled ?? DEFAULT_ROUTER_FUSION_ENABLED,
            surfaces: {
              ...DEFAULT_ROUTER_FUSION_SURFACES,
              ...(config.routerFusion.surfaces ?? {}),
            },
            ...(config.routerFusion.budgetMode
              ? { budgetMode: config.routerFusion.budgetMode }
              : {}),
          },
        }
      : {}),
  } as unknown as AppSettings

  // A character shim carries the allowed-tools whitelist through the same
  // union logic the desktop uses. systemPrompt still comes from the session
  // (highest precedence), so the empty character prompt never leaks in.
  const character: Character | null = config.allowedTools?.length
    ? ({
        id: "cli",
        name: "cli",
        avatarColor: "oklch(0.7 0 0)",
        systemPrompt: "",
        allowedTools: config.allowedTools,
        createdAt: now,
        updatedAt: now,
      } as Character)
    : null

  const selection = cliEngineSelection(config)
  const trusted = config.cliHome ? isTrusted(config.cliHome, config.cwd) : false
  return {
    session,
    ...(selection ? { engine: selection.engine } : { externalRuntimeId: config.agentBackend }),
    ...(trusted ? { trustedWorkspaceRoots: [config.cwd] } : {}),
    ...(selection?.engine === "ai-sdk" && config.cliHome && !trusted
      ? { workspaceRestricted: true }
      : {}),
    builtinProcessSandbox: resolveBuiltinProcessSandbox(config),
    // Project instructions (AGENTS.md / CLAUDE.md up the tree from the cwd,
    // `~/.cognia/<file>`, `.cognia/agents`): the shared loader has no
    // filesystem of its own off the desktop.
    instructionsHost: { fs: nodeInstructionFs, homeDir: os.homedir() },
    lspHost: {
      readProjectFile: (rootDir) =>
        readProjectLspFile(rootDir, (root, relativePath) =>
          nodeFs.readFile(path.join(root, relativePath), "utf8")
        ),
      installDir: path.join(config.cliHome ?? resolveHome(process.env, os.homedir()), "lsp"),
      // Managed installs spawn package managers outside the per-tool network gate.
      // Permit them only when the session explicitly grants unrestricted network.
      autoInstall: config.sandbox?.policy?.network === "on",
    },
    character,
    appSettings,
    ...(params.promptWorkspaceId ? { promptWorkspaceId: params.promptWorkspaceId } : {}),
    agentMode: params.agentMode ?? null,
    preloadedMcpServers: params.mcpServers ?? [],
    ...(params.ephemeralSkillIds?.length
      ? { ephemeralSkillIds: params.ephemeralSkillIds, standingSkillSelection: true }
      : {}),
    // Name-only by default: enabled skills enter the prompt as a compact catalog,
    // their full bodies loaded on demand via `load_skill`. `full` restores the
    // legacy whole-body append. Mirrors `config.skillLoadMode`.
    skillRenderMode: session.engineMode === "minimal" ? "name" : (config.skillLoadMode ?? "name"),
    // `/add-dir` roots ride in as referenced dirs → unioned into the SDK's
    // `additionalDirectories`, so the Read tool can fetch them without prompting.
    ...(config.additionalRoots?.length
      ? { referencedPaths: config.additionalRoots.map((p) => ({ absolute: p, isDir: true })) }
      : {}),
    preloadedEnv: buildPreloadedEnv(config),
    // Live TUI turns opt into token-level partials so the idle watchdog stays
    // fed during a long single generation (see ToBuildContextParams.interactive).
    ...(params.interactive ? { interactive: true } : {}),
    // Prompt text for opt-in auto routing's difficulty scoring (one-shot `run`).
    ...(config.autoRoute && params.routingPromptText
      ? { routingContextHint: { promptText: params.routingPromptText } }
      : {}),
  }
}
