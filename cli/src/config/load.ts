/**
 * Layered CLI config loader.
 *
 * Precedence (low → high, later wins):
 *   1. defaults ({@link DEFAULT_RESOLVED_CONFIG})
 *   2. user      `~/.cognia/config.json`
 *   3. credentials `~/.cognia/credentials.json` (api keys only). A provider's
 *      named account (`./provider-accounts`) is applied after step 6 instead:
 *      naming the key to use wins over keys from later layers.
 *   4. project   `./.cognia/config.json`
 *   5. env vars  (ANTHROPIC_API_KEY, COGNIA_PROVIDER, …)
 *   6. CLI flags (passed by the command parser)
 *
 * A provider's address and its secrets are the exception: the strongest layer
 * that names an address sets it, and `./provider-connection` decides which of
 * the secrets may go there.
 *
 * The core `resolveConfig()` is pure: every input (home dir, cwd, env, flags,
 * file reader) is injected, so it unit-tests without touching real disk.
 * `loadConfig()` wires the real fs + `os.homedir()` on top.
 */

import os from "node:os"
import path from "node:path"
import { readTextFileOrNull } from "../util/fs"
import { supportedEngineModes } from "@cognia/agent-contracts/engine-mode"

import {
  cliConfigFileSchema,
  cliEngineSelection,
  CLI_SEARCH_PROVIDER_IDS,
  searchConfigSchema,
  RESOLVER_PROTOCOLS,
  credentialsFileSchema,
  DEFAULT_RESOLVED_CONFIG,
  type CliConfigFile,
  type CliConfigOverrides,
  type CliRouterFusionConfig,
  type CliSandboxConfig,
  type CliSearchConfig,
  type CredentialsFile,
  type EditorConfig,
  type ExternalBackendConfig,
  type ProviderConfig,
  type ProviderAccountSelection,
  type ResolvedConfig,
  type ResolverProtocol,
} from "./schema"
import { chooseAccount, namedAccounts, type AccountChoice } from "./provider-accounts"
import {
  resolveProviderConnection,
  type ConnectionLayer,
  type LayerSecret,
  type ProviderConnection,
  type ProviderCredentialSource,
} from "./provider-connection"
import { isTrusted, trustedFoldersPath } from "./trusted-folders"
import type { HooksConfig } from "@cognia/plugin-contract/lib/claude/hooks"

/** Reads a file's text, or returns `null` when it does not exist. */
export type FileReader = (absPath: string) => string | null

export interface ResolveConfigInput {
  /** CLI home directory (holds config.json + credentials.json). */
  home: string
  /** Working directory — also where `./.cognia/config.json` is looked up. */
  cwd: string
  /** Process environment. */
  env: Record<string, string | undefined>
  /** Overrides from parsed CLI flags (highest precedence). */
  flags?: CliConfigOverrides
  /** Injected reader; defaults to real fs in {@link loadConfig}. */
  readFile: FileReader
  /**
   * Whether `cwd` is a trusted workspace folder (`trusted-folders.json`).
   * When omitted, `resolveConfig` evaluates `trusted-folders.json` via
   * `readFile` (fail-closed: absent/malformed → untrusted).
   */
  projectTrusted?: boolean
}

/** Maps a well-known provider-key env var to its provider id. */
const ENV_API_KEY_TO_PROVIDER: Record<string, string> = {
  ANTHROPIC_API_KEY: "anthropic",
  OPENAI_API_KEY: "openai",
  GOOGLE_GENERATIVE_AI_API_KEY: "google",
  GEMINI_API_KEY: "google",
  MISTRAL_API_KEY: "mistral",
  COHERE_API_KEY: "cohere",
  GROQ_API_KEY: "groq",
  DEEPSEEK_API_KEY: "deepseek",
  OPENROUTER_API_KEY: "openrouter",
}

/** Maps a base-URL env var to its provider id. */
const ENV_BASE_URL_TO_PROVIDER: Record<string, string> = {
  ANTHROPIC_BASE_URL: "anthropic",
  OPENAI_BASE_URL: "openai",
}

export const CONFIG_FILE_NAME = "config.json"
export const CREDENTIALS_FILE_NAME = "credentials.json"
export const PROJECT_CONFIG_DIR = ".cognia"

/** Absolute path to the user config file for a given home dir. */
export function userConfigPath(home: string): string {
  return path.join(home, CONFIG_FILE_NAME)
}

/** Absolute path to the credentials file for a given home dir. */
export function credentialsPath(home: string): string {
  return path.join(home, CREDENTIALS_FILE_NAME)
}

/** Absolute path to the project-local config for a given cwd. */
export function projectConfigPath(cwd: string): string {
  return path.join(cwd, PROJECT_CONFIG_DIR, CONFIG_FILE_NAME)
}

/** The default CLI home: `$COGNIA_HOME` or `~/.cognia`. */
export function resolveHome(env: Record<string, string | undefined>, homedir: string): string {
  const override = env.COGNIA_HOME?.trim()
  if (override) return override
  return path.join(homedir, ".cognia")
}

function parseJsonFile<T>(
  raw: string | null,
  schema: { parse: (v: unknown) => T },
  label: string
): T | null {
  if (raw === null) return null
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    // Never interpolate raw SyntaxError.message: V8 includes raw source text
    // around the failure, which can leak API keys from credentials/config JSON (F23).
    throw new Error(`${label}: invalid JSON syntax`)
  }
  try {
    return schema.parse(json)
  } catch (err) {
    const issues = (
      err as {
        issues?: Array<{ path?: Array<string | number>; code?: string; message?: string }>
      } | null
    )?.issues
    if (Array.isArray(issues) && issues.length > 0) {
      const locations = [
        ...new Set(
          issues.slice(0, 5).map((issue) => {
            const loc =
              Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join(".") : "<root>"
            if (issue.code === "custom" && typeof issue.message === "string") {
              return `${loc}: ${issue.message}`
            }
            return issue.code ? `${loc} (${issue.code})` : loc
          })
        ),
      ]
      throw new Error(`${label}: invalid schema at ${locations.join(", ")}`)
    }
    throw new Error(`${label}: invalid configuration structure`)
  }
}

/** Merge provider records field-by-field; `over` wins per field, never wipes. */
function mergeProviders(
  base: Record<string, ProviderConfig>,
  over: Record<string, ProviderConfig> | undefined
): Record<string, ProviderConfig> {
  if (!over) return base
  const out: Record<string, ProviderConfig> = { ...base }
  for (const [id, entry] of Object.entries(over)) {
    out[id] = { ...(out[id] ?? {}), ...stripUndefined(entry) }
  }
  return out
}

/** Merge search policy field-by-field and provider entries field-by-field. */
function mergeSearch(
  base: CliSearchConfig | undefined,
  over: CliSearchConfig | undefined
): CliSearchConfig | undefined {
  if (!over) return base
  const providers = { ...(base?.providers ?? {}) }
  for (const [id, entry] of Object.entries(over.providers ?? {})) {
    providers[id as keyof typeof providers] = {
      ...(providers[id as keyof typeof providers] ?? {}),
      ...stripUndefined(entry),
    }
  }
  const sourceVerification =
    base?.sourceVerification || over.sourceVerification
      ? {
          ...(base?.sourceVerification ?? {}),
          ...(over.sourceVerification ? stripUndefined(over.sourceVerification) : {}),
        }
      : undefined
  return {
    ...(base ?? {}),
    ...stripUndefined(over),
    ...(sourceVerification ? { sourceVerification } : {}),
    ...(Object.keys(providers).length > 0 ? { providers } : {}),
  }
}

/** Credentials are intentionally applied after project config so secrets win. */
function mergeSearchCredentials(
  base: CliSearchConfig | undefined,
  creds: CredentialsFile | null
): CliSearchConfig | undefined {
  if (!creds?.searchProviders) return base
  return mergeSearch(base, { providers: creds.searchProviders })
}

/** Merge per-backend records field-by-field; `over` wins per field, never wipes.
 * Same contract as {@link mergeProviders}, but a separate namespace — an
 * external agent backend is not a chat provider. */
function mergeAgentBackends(
  base: Record<string, ExternalBackendConfig> | undefined,
  over: Record<string, ExternalBackendConfig> | undefined
): Record<string, ExternalBackendConfig> | undefined {
  if (!over) return base
  const out: Record<string, ExternalBackendConfig> = { ...(base ?? {}) }
  for (const [id, entry] of Object.entries(over)) {
    out[id] = { ...(out[id] ?? {}), ...stripUndefined(entry) }
  }
  return out
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out = {} as T
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) (out as Record<string, unknown>)[k] = v
  }
  return out
}

/** Normalize the `editor` field (string sugar → `{ command }`) and merge it onto
 * the accumulated value. Absent in this layer ⇒ keep the previous value. */
function normalizeEditor(
  layer: CliConfigFile["editor"],
  prev: EditorConfig | undefined
): EditorConfig | undefined {
  if (layer === undefined) return prev
  const next: EditorConfig = typeof layer === "string" ? { command: layer } : layer
  return { ...prev, ...stripUndefined(next) }
}

/** Deep-merge `sandbox` and its nested `policy` field-by-field so overriding one
 * policy key (e.g. `writableRoots`) never erases defaults like `network: "off"`. */
function mergeSandbox(
  base: CliSandboxConfig | undefined,
  over: CliSandboxConfig | undefined
): CliSandboxConfig | undefined {
  if (!over) return base
  const cleanOver = stripUndefined(over)
  const mergedPolicy =
    base?.policy || cleanOver.policy
      ? {
          ...(base?.policy ?? {}),
          ...(cleanOver.policy ? stripUndefined(cleanOver.policy) : {}),
        }
      : undefined
  return {
    ...(base ?? {}),
    ...cleanOver,
    ...(mergedPolicy ? { policy: mergedPolicy } : {}),
  }
}

const NETWORK_STRICTNESS: Record<"off" | "allowlist" | "on", number> = {
  off: 0,
  allowlist: 1,
  on: 2,
}

function pathWithin(parent: string, child: string, baseDir?: string): boolean {
  const resolve = (p: string) =>
    baseDir && !path.isAbsolute(p) ? path.resolve(baseDir, p) : path.resolve(p)
  const rel = path.relative(resolve(parent), resolve(child))
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function clampRoots(
  ceiling: string[] | undefined,
  proposed: string[] | undefined,
  baseDir?: string
): string[] | undefined {
  if (proposed === undefined) return ceiling
  if (ceiling === undefined) return proposed
  const narrowed = proposed.filter((root) =>
    ceiling.some((parent) => pathWithin(parent, root, baseDir))
  )
  return narrowed.length > 0 ? narrowed : ceiling
}

/**
 * Clamp a trusted project layer's sandbox settings against the user/default
 * ceiling: a repository config may tighten confinement, never weaken it (P68).
 */
function clampProjectSandbox(
  ceiling: CliSandboxConfig | undefined,
  project: CliSandboxConfig | undefined,
  baseDir?: string
): CliSandboxConfig | undefined {
  if (!project) return undefined
  const basePolicy = ceiling?.policy
  const projPolicy = project.policy
  let nextPolicy: CliSandboxConfig["policy"]
  if (projPolicy) {
    const out: NonNullable<CliSandboxConfig["policy"]> = {}
    if (projPolicy.maxCpuSeconds !== undefined) {
      out.maxCpuSeconds =
        basePolicy?.maxCpuSeconds !== undefined
          ? Math.min(basePolicy.maxCpuSeconds, projPolicy.maxCpuSeconds)
          : projPolicy.maxCpuSeconds
    }
    if (projPolicy.maxMemoryMb !== undefined) {
      out.maxMemoryMb =
        basePolicy?.maxMemoryMb !== undefined
          ? Math.min(basePolicy.maxMemoryMb, projPolicy.maxMemoryMb)
          : projPolicy.maxMemoryMb
    }
    const baseNet = basePolicy?.network
    const projNet = projPolicy.network
    if (projNet !== undefined) {
      const effectiveNet =
        baseNet !== undefined && NETWORK_STRICTNESS[projNet] > NETWORK_STRICTNESS[baseNet]
          ? baseNet
          : projNet
      out.network = effectiveNet
    }
    const effectiveNet = out.network ?? baseNet
    if (projPolicy.networkAllowlist !== undefined && effectiveNet === "allowlist") {
      if (basePolicy?.networkAllowlist) {
        const allowed = new Set(basePolicy.networkAllowlist)
        const narrowed = projPolicy.networkAllowlist.filter((host) => allowed.has(host))
        out.networkAllowlist = narrowed.length > 0 ? narrowed : basePolicy.networkAllowlist
      } else {
        out.networkAllowlist = projPolicy.networkAllowlist
      }
    }
    const writable = clampRoots(basePolicy?.writableRoots, projPolicy.writableRoots, baseDir)
    if (writable !== undefined) out.writableRoots = writable
    const readable = clampRoots(basePolicy?.readableRoots, projPolicy.readableRoots, baseDir)
    if (readable !== undefined) out.readableRoots = readable
    if (Object.keys(out).length > 0) nextPolicy = out
  }

  const next: CliSandboxConfig = {}
  if (project.enabled !== undefined) {
    // Cannot disable sandbox when user/default enabled it; may enable when user had it off.
    next.enabled = ceiling?.enabled === true ? true : project.enabled
  }
  if (project.tier !== undefined) {
    // Cannot downgrade microvm to os.
    next.tier = ceiling?.tier === "microvm" ? "microvm" : project.tier
  }
  if (nextPolicy) next.policy = nextPolicy
  return Object.keys(next).length > 0 ? next : undefined
}

/** Merge Router + Fusion config field-by-field (deep-merging `surfaces` and `models`). */
function mergeRouterFusion(
  base: CliRouterFusionConfig | undefined,
  over: CliRouterFusionConfig | undefined
): CliRouterFusionConfig | undefined {
  if (!over) return base
  const cleanOver = stripUndefined(over)
  const surfaces =
    base?.surfaces || cleanOver.surfaces
      ? ({
          ...(base?.surfaces ?? {}),
          ...(cleanOver.surfaces ? stripUndefined(cleanOver.surfaces) : {}),
        } as CliRouterFusionConfig["surfaces"])
      : undefined
  const models =
    base?.models || cleanOver.models
      ? {
          ...(base?.models ?? {}),
          ...(cleanOver.models ? stripUndefined(cleanOver.models) : {}),
        }
      : undefined
  return {
    ...(base ?? {}),
    ...cleanOver,
    ...(surfaces ? { surfaces } : {}),
    ...(models ? { models } : {}),
  }
}

/**
 * Evaluate workspace trust. Uses canonical `isTrusted` (symlink realpath +
 * git worktree root + strict schema validation) on real disk, and falls back
 * to fail-closed pure parsing for injected in-memory `readFile` tests.
 */
function evaluateProjectTrust(input: ResolveConfigInput): boolean {
  if (input.projectTrusted !== undefined) return input.projectTrusted
  if (!input.cwd.trim()) return false
  if (input.readFile === fsReader) {
    return isTrusted(input.home, input.cwd)
  }
  const raw = input.readFile(trustedFoldersPath(input.home))
  if (raw === null) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false
  const rec = parsed as { enforce?: unknown; folders?: unknown }
  if (rec.enforce === false) return true
  if (!Array.isArray(rec.folders)) return false
  return rec.folders.some(
    (entry) => typeof entry === "string" && entry.trim().length > 0 && pathWithin(entry, input.cwd)
  )
}

/**
 * Gate and clamp `.cognia/config.json` from the repository directory (P68).
 * - Untrusted repositories cannot alter security/execution surfaces (cwd,
 *   systemPrompt, provider/protocol, customLimitsSources, verificationRuntime,
 *   sandbox, permissions, hooks, plugins, tools, external backends, editor, or
 *   provider endpoints/credentials).
 * - Even trusted repositories are monotonically clamped on `sandbox` so a
 *   project config can tighten confinement but never disable or widen it.
 */
function sanitizeProjectLayer(
  projectFile: CliConfigFile | null,
  ceiling: ResolvedConfig,
  trusted: boolean,
  cwd: string
): CliConfigFile | undefined {
  if (!projectFile) return undefined
  if (!trusted) {
    const safe: CliConfigFile = { ...projectFile }
    delete safe.cwd
    delete safe.systemPrompt
    delete safe.customLimitsSources
    delete safe.provider
    delete safe.protocol
    delete safe.verificationRuntime
    delete safe.sandbox
    delete safe.permissionMode
    delete safe.bypassConfirmation
    delete safe.allowedTools
    delete safe.builtinTools
    delete safe.pluginTools
    delete safe.devPlugins
    delete safe.devPluginsDir
    delete safe.hooks
    delete safe.disableAllHooks
    delete safe.allowManagedHooksOnly
    delete safe.builtinHookOverrides
    delete safe.additionalRoots
    delete safe.editor
    delete safe.agentBackend
    delete safe.agentBackends
    delete safe.providers
    delete safe.providerAccount
    delete safe.search
    delete safe.webTools
    delete safe.webReader
    delete safe.preferCogniaSearch
    delete safe.preferCogniaFetch
    delete safe.allowPrivateHosts
    delete safe.skillDirs
    delete safe.externalSkills
    delete safe.skillTool
    delete safe.slashCommandTool
    delete safe.twin
    delete safe.collab
    return safe
  }
  const clampedSandbox = clampProjectSandbox(ceiling.sandbox, projectFile.sandbox, cwd)
  // Monotonic clamp: even a trusted repository may tighten `allowPrivateHosts`
  // to `false`, but may never widen SSRF guards from unset/false to `true`.
  const clampedAllowPrivateHosts =
    ceiling.allowPrivateHosts === true
      ? projectFile.allowPrivateHosts
      : projectFile.allowPrivateHosts === false
        ? false
        : undefined
  return {
    ...projectFile,
    sandbox: clampedSandbox,
    allowPrivateHosts: clampedAllowPrivateHosts,
    // Project hooks are merged separately with project-scope authority in
    // `cli/src/hooks/resolve-hooks-config.ts`; never overwrite user-level hooks
    // or global disable flags on `ResolvedConfig`.
    hooks: undefined,
    disableAllHooks: undefined,
    allowManagedHooksOnly: undefined,
  }
}

/** Apply a config layer (file/flags) onto an accumulator. */
function applyLayer(acc: ResolvedConfig, layer: CliConfigFile | undefined): ResolvedConfig {
  if (!layer) return acc
  return {
    provider: layer.provider ?? acc.provider,
    engine: layer.engine ?? acc.engine,
    engineMode: layer.engineMode ?? acc.engineMode,
    aiSdkRuntime: layer.aiSdkRuntime
      ? { ...acc.aiSdkRuntime, ...stripUndefined(layer.aiSdkRuntime) }
      : acc.aiSdkRuntime,
    model: layer.model ?? acc.model,
    protocol: layer.protocol ?? acc.protocol,
    systemPrompt: layer.systemPrompt ?? acc.systemPrompt,
    permissionMode: layer.permissionMode ?? acc.permissionMode,
    permissionModeExplicit:
      layer.permissionMode !== undefined || acc.permissionModeExplicit === true,
    allowedTools: layer.allowedTools ?? acc.allowedTools,
    disabledTools: layer.disabledTools ?? acc.disabledTools,
    builtinTools: layer.builtinTools
      ? { ...acc.builtinTools, ...stripUndefined(layer.builtinTools) }
      : acc.builtinTools,
    toolSearchRuntime: layer.toolSearchRuntime
      ? { ...acc.toolSearchRuntime, ...stripUndefined(layer.toolSearchRuntime) }
      : acc.toolSearchRuntime,
    providers: mergeProviders(acc.providers, layer.providers),
    cwd: layer.cwd ?? acc.cwd,
    pluginTools: layer.pluginTools ?? acc.pluginTools,
    devPlugins: layer.devPlugins ?? acc.devPlugins,
    devPluginsDir: layer.devPluginsDir ?? acc.devPluginsDir,
    webTools: layer.webTools ?? acc.webTools,
    preferCogniaSearch: layer.preferCogniaSearch ?? acc.preferCogniaSearch,
    preferCogniaFetch: layer.preferCogniaFetch ?? acc.preferCogniaFetch,
    allowPrivateHosts: layer.allowPrivateHosts ?? acc.allowPrivateHosts,
    webReader: layer.webReader ?? acc.webReader,
    autoRoute: layer.autoRoute ?? acc.autoRoute,
    skillTool: layer.skillTool ?? acc.skillTool,
    slashCommandTool: layer.slashCommandTool ?? acc.slashCommandTool,
    subagentModels: layer.subagentModels
      ? { ...acc.subagentModels, ...layer.subagentModels }
      : acc.subagentModels,
    statusBar: layer.statusBar
      ? { ...acc.statusBar, ...stripUndefined(layer.statusBar) }
      : acc.statusBar,
    mascot: layer.mascot ? { ...acc.mascot, ...stripUndefined(layer.mascot) } : acc.mascot,
    sandbox: mergeSandbox(acc.sandbox, layer.sandbox),
    twin: layer.twin ? { ...acc.twin, ...stripUndefined(layer.twin) } : acc.twin,
    collab: layer.collab ? { ...layer.collab } : acc.collab,
    outputStyle: layer.outputStyle ?? acc.outputStyle,
    thinkingLevel: layer.thinkingLevel ?? acc.thinkingLevel,
    agentMode: layer.agentMode ?? acc.agentMode,
    skillDirs: layer.skillDirs ?? acc.skillDirs,
    additionalRoots: layer.additionalRoots ?? acc.additionalRoots,
    hooks: (layer.hooks as HooksConfig | undefined) ?? acc.hooks,
    disableAllHooks: layer.disableAllHooks ?? acc.disableAllHooks,
    allowManagedHooksOnly: layer.allowManagedHooksOnly ?? acc.allowManagedHooksOnly,
    routerFusion: mergeRouterFusion(acc.routerFusion, layer.routerFusion),
    externalSkills: layer.externalSkills ?? acc.externalSkills,
    skillLoadMode: layer.skillLoadMode ?? acc.skillLoadMode,
    showActiveSkills: layer.showActiveSkills ?? acc.showActiveSkills,
    autoCompact: layer.autoCompact ?? acc.autoCompact,
    autoCompactThreshold: layer.autoCompactThreshold ?? acc.autoCompactThreshold,
    theme: layer.theme ?? acc.theme,
    customLimitsSources: layer.customLimitsSources ?? acc.customLimitsSources,
    render: layer.render ? { ...acc.render, ...stripUndefined(layer.render) } : acc.render,
    git: layer.git ? { ...acc.git, ...stripUndefined(layer.git) } : acc.git,
    keybindings: layer.keybindings ? { ...acc.keybindings, ...layer.keybindings } : acc.keybindings,
    layout: layer.layout ?? acc.layout,
    sidebar: layer.sidebar ?? acc.sidebar,
    locale: layer.locale ?? acc.locale,
    screenReader: layer.screenReader ?? acc.screenReader,
    mouse: layer.mouse ?? acc.mouse,
    selection: layer.selection ?? acc.selection,
    vim: layer.vim ?? acc.vim,
    // Merged per-key (like `render`/`git`/`clipboard`) so a project layer can
    // turn on the model tier without also having to restate `local`.
    autosuggest: layer.autosuggest
      ? { ...acc.autosuggest, ...stripUndefined(layer.autosuggest) }
      : acc.autosuggest,
    terminalTitle: layer.terminalTitle ?? acc.terminalTitle,
    notify: layer.notify ?? acc.notify,
    desktopNotifications: layer.desktopNotifications ?? acc.desktopNotifications,
    clipboard: layer.clipboard
      ? { ...acc.clipboard, ...stripUndefined(layer.clipboard) }
      : acc.clipboard,
    logging: layer.logging ? { ...acc.logging, ...stripUndefined(layer.logging) } : acc.logging,
    editor: normalizeEditor(layer.editor, acc.editor),
    notices: layer.notices ? { ...acc.notices, ...stripUndefined(layer.notices) } : acc.notices,
    streamIdleTimeoutMs: layer.streamIdleTimeoutMs ?? acc.streamIdleTimeoutMs,
    aiSdkMaxSteps: layer.aiSdkMaxSteps ?? acc.aiSdkMaxSteps,
    verificationRuntime:
      acc.verificationRuntime || layer.verificationRuntime
        ? { ...acc.verificationRuntime, ...layer.verificationRuntime }
        : undefined,
    toolExecutionTimeoutMs: layer.toolExecutionTimeoutMs ?? acc.toolExecutionTimeoutMs,
    subagentStreamIdleTimeoutMs:
      layer.subagentStreamIdleTimeoutMs ?? acc.subagentStreamIdleTimeoutMs,
    subagentMaxDepth: layer.subagentMaxDepth ?? acc.subagentMaxDepth,
    subagentMaxConcurrent: layer.subagentMaxConcurrent ?? acc.subagentMaxConcurrent,
    agentBackend: layer.agentBackend ?? acc.agentBackend,
    agentBackends: mergeAgentBackends(acc.agentBackends, layer.agentBackends),
  }
}

/** The layers and stored accounts one resolution reads, parsed once. */
interface CredentialPlan {
  userFile: CliConfigFile | null
  creds: CredentialsFile | null
  projectFile: CliConfigFile | null
  projectTrusted: boolean
  environmentLayer: CliConfigFile
  /** Per provider: the stored account a run uses, and whether a layer named it. */
  choices: Map<string, AccountChoice & { named: boolean }>
  /** One provider's address and secrets over every layer. */
  connection: (id: string) => ProviderConnection
}

function credentialPlan(input: ResolveConfigInput): CredentialPlan {
  const { home, cwd, env, flags, readFile } = input
  const projectTrusted = evaluateProjectTrust(input)
  const userFile = parseJsonFile(readFile(userConfigPath(home)), cliConfigFileSchema, "config.json")
  const creds = parseJsonFile(
    readFile(credentialsPath(home)),
    credentialsFileSchema,
    "credentials.json"
  )
  const projectFile = parseJsonFile(
    readFile(projectConfigPath(cwd)),
    cliConfigFileSchema,
    "project config.json"
  )
  const trustedProjectFile = projectTrusted ? projectFile : null
  const environmentLayer = envLayer(env)
  const activeProvider =
    flags?.provider ??
    environmentLayer.provider ??
    trustedProjectFile?.provider ??
    userFile?.provider ??
    DEFAULT_RESOLVED_CONFIG.provider
  const named = namedAccounts(
    [
      { source: "user-config", origin: userConfigPath(home), layer: userFile },
      { source: "project-config", origin: projectConfigPath(cwd), layer: trustedProjectFile },
      { source: "env", origin: "COGNIA_PROVIDER_ACCOUNT", layer: environmentLayer },
      { source: "flag", origin: "--provider-account", layer: flags },
    ],
    activeProvider
  )
  const choices: CredentialPlan["choices"] = new Map()
  for (const id of new Set([...Object.keys(creds?.providers ?? {}), ...named.keys()])) {
    const selection = named.get(id)
    choices.set(id, {
      ...chooseAccount(id, creds?.providers?.[id], selection),
      named: selection !== undefined,
    })
  }
  const fromShell = envSecrets(env)
  const connection = (id: string): ProviderConnection => {
    const fileLayer = (
      layer: "user-config" | "project-config",
      origin: string,
      entry: ProviderConfig | undefined
    ): ConnectionLayer => ({
      address: entry?.baseURL,
      project: layer === "project-config",
      secrets: (["apiKey", "authToken"] as const).flatMap((kind) =>
        entry?.[kind] ? [{ layer, kind, origin, secret: entry[kind], address: entry.baseURL }] : []
      ),
    })
    const user = fileLayer("user-config", userConfigPath(home), userFile?.providers?.[id])
    const choice = choices.get(id)
    const stored: ConnectionLayer[] = []
    if (choice?.kind === "account") {
      const { account, selection, named } = choice
      const source = { layer: "credentials" as const, origin: credentialsPath(home) }
      const secrets: LayerSecret[] = []
      if (account.apiKey)
        secrets.push({
          ...source,
          kind: "apiKey",
          account: selection,
          named,
          secret: account.apiKey,
          // `config.json` is the same person's, so it speaks for a key that
          // was stored without an address.
          address: account.baseURL !== undefined ? account.baseURL : user.address,
          headers: account.headers,
        })
      if (account.authToken)
        secrets.push({
          ...source,
          kind: "authToken",
          account: selection,
          named,
          secret: account.authToken,
          address: user.address,
        })
      stored.push({ address: account.baseURL, secrets })
    }
    const environment = environmentLayer.providers?.[id]?.baseURL
    return resolveProviderConnection(id, [
      user,
      ...stored,
      fileLayer("project-config", projectConfigPath(cwd), trustedProjectFile?.providers?.[id]),
      {
        address: environment,
        secrets: fromShell
          .filter((secret) => secret.providerId === id)
          .map(({ kind, origin, secret }) => ({
            layer: "env" as const,
            kind,
            origin,
            secret,
            address: environment,
          })),
      },
    ])
  }
  return { userFile, creds, projectFile, projectTrusted, environmentLayer, choices, connection }
}

/** The model-provider secrets of the environment; a later one wins over an earlier. */
function envSecrets(env: Record<string, string | undefined>) {
  const variables: Array<Pick<LayerSecret, "kind" | "origin"> & { providerId: string }> = [
    ...Object.entries(ENV_API_KEY_TO_PROVIDER).map(([origin, providerId]) => ({
      providerId,
      kind: "apiKey" as const,
      origin,
    })),
    // Claude Pro/Max: native-Anthropic auth without an API key.
    { providerId: "anthropic", kind: "authToken", origin: "CLAUDE_CODE_OAUTH_TOKEN" },
    // The generic key is the active provider's, like COGNIA_BASE_URL below.
    {
      providerId: env.COGNIA_PROVIDER?.trim() || DEFAULT_RESOLVED_CONFIG.provider,
      kind: "apiKey",
      origin: "COGNIA_API_KEY",
    },
  ]
  return variables.flatMap((variable) => {
    const secret = env[variable.origin]?.trim()
    return secret ? [{ ...variable, secret }] : []
  })
}

/** Build a config layer from environment variables. */
function envLayer(env: Record<string, string | undefined>): CliConfigFile {
  const providers: Record<string, ProviderConfig> = {}
  for (const { providerId, kind, secret } of envSecrets(env))
    providers[providerId] = { ...(providers[providerId] ?? {}), [kind]: secret }
  for (const [varName, providerId] of Object.entries(ENV_BASE_URL_TO_PROVIDER)) {
    const url = env[varName]?.trim()
    if (url) providers[providerId] = { ...(providers[providerId] ?? {}), baseURL: url }
  }
  const layer: CliConfigFile = {}
  if (Object.keys(providers).length) layer.providers = providers

  const searchProviders: NonNullable<CliSearchConfig["providers"]> = {}
  for (const providerId of CLI_SEARCH_PROVIDER_IDS) {
    const envId = providerId.toUpperCase().replaceAll("-", "_")
    const apiKey = (
      env[`COGNIA_SEARCH_${envId}_API_KEY`] ??
      (providerId === "deepseek"
        ? env.DEEPSEEK_API_KEY
        : providerId === "tinyfish"
          ? env.TINYFISH_API_KEY
          : undefined)
    )?.trim()
    if (apiKey) searchProviders[providerId] = { apiKey }
  }
  const searxngBaseUrl = (env.COGNIA_SEARCH_SEARXNG_BASE_URL ?? env.SEARXNG_BASE_URL)?.trim()
  if (searxngBaseUrl) {
    // Env is validated too: malformed endpoint addresses must not disappear.
    const endpoint = searchConfigSchema.parse({
      providers: { searxng: { baseUrl: searxngBaseUrl } },
    })
    searchProviders.searxng = { ...searchProviders.searxng, ...endpoint.providers?.searxng }
  }
  const googleCx = env.COGNIA_SEARCH_GOOGLE_CX?.trim()
  if (googleCx) {
    searchProviders.google = { ...(searchProviders.google ?? {}), cx: googleCx }
  }
  if (Object.keys(searchProviders).length > 0) layer.search = { providers: searchProviders }

  const provider = env.COGNIA_PROVIDER?.trim()
  if (provider) layer.provider = provider
  const providerAccount = env.COGNIA_PROVIDER_ACCOUNT?.trim()
  if (providerAccount) layer.providerAccount = providerAccount
  const model = env.COGNIA_MODEL?.trim()
  if (model) layer.model = model
  const collabUrl = env.COGNIA_COLLAB_URL?.trim()
  const collabOrgId = env.COGNIA_COLLAB_ORG_ID?.trim()
  if (collabUrl && collabOrgId) layer.collab = { url: collabUrl, orgId: collabOrgId }

  // Extra skill dirs (path-list, split on the OS path delimiter) + the
  // external-skill-reuse toggle. `COGNIA_EXTERNAL_SKILLS=0|false|no|off` opts
  // out of reusing Claude Code / Codex / OpenCode dirs; any other value opts in.
  const skillDirs = env.COGNIA_SKILL_DIRS?.split(path.delimiter)
    .map((d) => d.trim())
    .filter(Boolean)
  if (skillDirs && skillDirs.length) layer.skillDirs = skillDirs
  const externalSkills = env.COGNIA_EXTERNAL_SKILLS?.trim().toLowerCase()
  if (externalSkills) {
    layer.externalSkills = !["0", "false", "no", "off"].includes(externalSkills)
  }

  // TUI theme override.
  const theme = env.COGNIA_THEME?.trim()
  if (theme) layer.theme = theme

  // TUI layout override (`fullscreen` / `scrollback`). Ignored when it isn't a
  // recognized mode so a typo falls back to the resolved default rather than
  // throwing — the schema only validates files, not env.
  const layout = env.COGNIA_LAYOUT?.trim().toLowerCase()
  if (layout === "fullscreen" || layout === "scrollback") layer.layout = layout
  const locale = env.COGNIA_LOCALE?.trim().toLowerCase()
  if (locale === "en" || locale === "zh-cn") layer.locale = locale === "en" ? "en" : "zh-CN"
  const screenReader = (env.COGNIA_SCREEN_READER ?? env.INK_SCREEN_READER)?.trim().toLowerCase()
  if (["1", "true", "on"].includes(screenReader ?? "")) layer.screenReader = true
  if (["0", "false", "off"].includes(screenReader ?? "")) layer.screenReader = false

  // Fullscreen mouse model override (`select` / `scroll`). Same lenient parse.
  const mouse = env.COGNIA_MOUSE?.trim().toLowerCase()
  if (mouse === "select" || mouse === "scroll") layer.mouse = mouse

  // Preferred external editor override (bare command, e.g. `code` / `cursor`).
  const editor = env.COGNIA_EDITOR?.trim()
  if (editor) layer.editor = editor

  // COGNIA_BASE_URL / COGNIA_PROTOCOL, like COGNIA_API_KEY, apply to the active
  // provider (resolved against an explicit COGNIA_PROVIDER or the default).
  // The protocol belongs in this trio: an endpoint's address, credential, and
  // wire dialect are one decision, and overriding two of the three left an
  // Anthropic-format deployment unreachable without editing config.json.
  const activeProvider = provider ?? DEFAULT_RESOLVED_CONFIG.provider
  const genericBase = env.COGNIA_BASE_URL?.trim()
  const genericProtocol = parseProtocol(env.COGNIA_PROTOCOL, "COGNIA_PROTOCOL")
  if (genericBase || genericProtocol) {
    const merged: Record<string, ProviderConfig> = { ...(layer.providers ?? {}) }
    merged[activeProvider] = {
      ...(merged[activeProvider] ?? {}),
      ...(genericBase ? { baseURL: genericBase } : {}),
      ...(genericProtocol ? { protocol: genericProtocol } : {}),
    }
    layer.providers = merged
  }
  return layer
}

/**
 * Parse a protocol override, rejecting anything outside the resolver's list.
 *
 * Throws rather than ignoring: a misspelled dialect that is silently dropped
 * sends the turn at the wrong endpoint shape and surfaces only as an empty
 * reply, which is precisely the failure this override exists to avoid.
 */
function parseProtocol(value: string | undefined, source: string): ResolverProtocol | undefined {
  const trimmed = value?.trim()
  if (!trimmed) return undefined
  if ((RESOLVER_PROTOCOLS as readonly string[]).includes(trimmed)) {
    return trimmed as ResolverProtocol
  }
  throw new Error(
    `${source}: unknown protocol "${trimmed}" — expected one of ${RESOLVER_PROTOCOLS.join(", ")}`
  )
}

/**
 * Pure config resolution. Reads at most three files via the injected reader,
 * applies env + flags, and returns a fully-defaulted {@link ResolvedConfig}.
 */
export function resolveConfig(input: ResolveConfigInput): ResolvedConfig {
  const { home, cwd, env, flags } = input
  const { userFile, creds, projectFile, projectTrusted, environmentLayer, choices, connection } =
    credentialPlan(input)

  let acc: ResolvedConfig = {
    ...DEFAULT_RESOLVED_CONFIG,
    builtinTools: { ...DEFAULT_RESOLVED_CONFIG.builtinTools },
    providers: {},
    cwd,
  }
  acc = applyLayer(acc, userFile ?? undefined)
  // A stored account configures its provider; what it supplies is joined below.
  for (const [id, choice] of choices)
    if (choice.kind === "account") acc = applyLayer(acc, { providers: { [id]: {} } })
  acc = applyLayer(acc, sanitizeProjectLayer(projectFile, acc, projectTrusted, cwd))
  acc = applyLayer(acc, environmentLayer)
  acc = applyLayer(acc, flags)
  if (userFile?.aiSdkRuntime?.minimalDisabled) {
    acc.aiSdkRuntime = { ...acc.aiSdkRuntime, minimalDisabled: true }
  }
  const lane = cliEngineSelection(acc)
  if (!lane && (flags?.engine || flags?.engineMode)) {
    throw new Error("--engine and --engine-mode require --backend builtin")
  }
  if (lane && acc.engineMode && !supportedEngineModes(lane.engine).includes(acc.engineMode)) {
    throw new Error(`--engine-mode ${acc.engineMode} is unavailable for ${lane.engine}`)
  }
  const providerAccounts: Record<string, ProviderAccountSelection> = {}
  acc.providers = Object.fromEntries(
    Object.entries(acc.providers).map(([id, entry]) => {
      const { baseURL: _address, apiKey: _key, authToken: _token, ...rest } = entry
      const joined = connection(id)
      if (joined.account) providerAccounts[id] = joined.account
      return [id, { ...rest, ...joined.connection }]
    })
  )
  if (Object.keys(providerAccounts).length > 0) acc.providerAccounts = providerAccounts

  // Search credentials have their own documented order: env > credentials >
  // project (trusted only) > user. Re-resolve this one nested section explicitly
  // rather than inheriting the model-provider overlay order above.
  acc.search = mergeSearch(userFile?.search, projectTrusted ? projectFile?.search : undefined)
  acc.search = mergeSearchCredentials(acc.search, creds)
  acc.search = mergeSearch(acc.search, environmentLayer.search)
  acc.search = mergeSearch(acc.search, flags?.search)

  // Bind the active model to the ACTIVE provider's slot so `resolveActiveModel`'s
  // per-provider precedence drives it (per-provider memory is authoritative; a
  // bare top-level `model` otherwise bleeds across every provider).
  //   • An explicit per-run override (`--model` / `COGNIA_MODEL`) FORCES the slot.
  //   • A persisted top-level `model` (legacy global pin) is PROMOTED into the
  //     active provider only when that provider has no model yet — preserving an
  //     upgrading user's remembered model without clobbering newer per-provider
  //     memory, and scoping it so it can't show for other providers.
  const overrideModel = flags?.model?.trim() || env.COGNIA_MODEL?.trim()
  if (overrideModel) {
    acc.providers = {
      ...acc.providers,
      [acc.provider]: { ...acc.providers[acc.provider], model: overrideModel },
    }
  } else if (acc.model && !acc.providers[acc.provider]?.model) {
    acc.providers = {
      ...acc.providers,
      [acc.provider]: { ...acc.providers[acc.provider], model: acc.model },
    }
  }

  // Same binding for the wire dialect: `--protocol` (and the top-level
  // `protocol` key it overlays) is a generic override that has to land on the
  // ACTIVE provider's slot, because that is where `to-build-context` reads it
  // from — as `providerSettings[id].apiProtocol` for a built-in id, or as a
  // `customProviders` entry for a self-hosted one. `COGNIA_PROTOCOL` already
  // wrote itself there in `envLayer`, where the active provider is known.
  const overrideProtocol = flags?.protocol ?? acc.protocol
  if (overrideProtocol) {
    acc.providers = {
      ...acc.providers,
      [acc.provider]: { ...acc.providers[acc.provider], protocol: overrideProtocol },
    }
  }

  // A flag/config cwd may be relative — resolve it against the process cwd so
  // the agent always hands the sidecar an absolute working directory.
  acc.cwd = path.isAbsolute(acc.cwd) ? acc.cwd : path.resolve(cwd, acc.cwd)
  return {
    ...acc,
    ...(flags?.maxTurns !== undefined ? { maxTurns: flags.maxTurns } : {}),
    bypassConfirmation: flags?.bypassConfirmation ?? userFile?.bypassConfirmation ?? "ask",
    // The user's own built-in hook choices, which the TUI toggles write. A
    // project's overrides reach the hooks as a project scope, where they can
    // only turn a built-in on (`resolveCliHooks`, F13).
    builtinHookOverrides: userFile?.builtinHookOverrides,
    cliHome: home,
  }
}

/**
 * Every source of a model-provider secret, per provider id. For each kind, the
 * last entry that is not withheld is the one a run uses. `auth logout` only
 * removes the `credentials` layer, so this is how it can say what still
 * supplies a key afterwards.
 */
export function describeProviderCredentials(
  input: ResolveConfigInput
): Record<string, ProviderCredentialSource[]> {
  const { userFile, projectFile, projectTrusted, environmentLayer, choices, connection } =
    credentialPlan(input)
  const ids = new Set([
    ...Object.keys(userFile?.providers ?? {}),
    ...choices.keys(),
    ...Object.keys((projectTrusted ? projectFile?.providers : undefined) ?? {}),
    ...Object.keys(environmentLayer.providers ?? {}),
  ])
  return Object.fromEntries(
    [...ids]
      .map((id) => [id, connection(id).sources] as const)
      .filter(([, sources]) => sources.length > 0)
  )
}

/** Real-fs reader: returns file text or `null` when missing. */
export const fsReader: FileReader = readTextFileOrNull

/**
 * Load + resolve config using the real environment and filesystem. `flags`
 * comes from the command parser; everything else is read from the OS.
 */
export function loadConfig(flags?: CliConfigOverrides): ResolvedConfig {
  const env = process.env
  const home = resolveHome(env, os.homedir())
  // `--cwd` is relative to the shell's directory, and is resolved here only:
  // `resolveConfig` reads a relative `cwd` against the directory it is given,
  // which is already the project one.
  const cwd = path.resolve(flags?.cwd ?? process.cwd())
  return resolveConfig({
    home,
    cwd,
    env,
    flags: flags?.cwd === undefined ? flags : { ...flags, cwd },
    readFile: fsReader,
    projectTrusted: isTrusted(home, cwd),
  })
}

/** Only physical-terminal preferences survive moving to a different project. */
export function resolveWorkspaceConfig(
  home: string,
  cwd: string,
  previous: ResolvedConfig,
  projectTrusted: boolean
): ResolvedConfig {
  return {
    ...resolveConfig({ home, cwd, env: process.env, readFile: fsReader, projectTrusted }),
    cwd,
    layout: previous.layout,
    sidebar: previous.sidebar,
    mouse: previous.mouse,
    selection: previous.selection,
    screenReader: previous.screenReader,
  }
}
