/**
 * Portable runtime capability contracts, validation helpers, and session
 * operation method definitions shared across agent adapters.
 *
 * Covers tool permission rules, subagent/extension runtime feature requests,
 * stable system-prompt hashing, runtime surface digests, and compaction/undo
 * capability resolution.
 */
import type {
  AcpAvailableCommand,
  ExternalAgentMessage,
  ExternalAgentExecutionOptions,
} from "./external-agent"
import type { AgentCapabilityId } from "./capability-ids"

/** Portable constraints. Adapters translate these names into their native APIs. */
export interface AgentToolPermissionRule {
  name: string
  decision: "ask" | "deny"
}

export interface AgentQualifiedToolPermissionRule {
  tool: string
  decision: "ask" | "deny"
}

export interface AgentSubagentRuntimeOptions {
  /** Absent retains a fresh context; inheritance must always be explicit. */
  contextMode?: "isolated" | "fork"
}

export interface AgentSubagentContextPolicy {
  /** Positive token threshold; a runtime may only tighten its effective window. */
  compactAtTokens?: number
}

export interface AgentLocalExtensionRef {
  /** Stable skill/plugin identity for inherited authority filtering. */
  id?: string
  kind: "directory"
  path: string
  discoverMcp?: boolean
}

export interface AgentExtensionReloadOptions {
  add?: AgentLocalExtensionRef[]
  preservePromptCache?: boolean
}

export interface AgentExtensionReloadResult {
  disposition: "applied" | "held" | "partial"
  added: AgentLocalExtensionRef[]
  /** Native diagnostics retained for the owning runtime's inspector. */
  details?: unknown
}

export interface AgentRuntimeFeatureRequest {
  contentSafety?: { injectionProtection: boolean }
  toolSearchEnabled?: boolean
  toolSearchMode?: "auto" | "on" | "off"
  alwaysLoadServers?: readonly string[]
  alwaysLoadTools?: readonly string[]
  subagentRuntime?: AgentSubagentRuntimeOptions
  runtimeExtensions?: AgentLocalExtensionRef[]
  agents?: Record<string, { contextPolicy?: AgentSubagentContextPolicy }>
  toolPermissionRules?: readonly AgentQualifiedToolPermissionRule[]
}

/** Explicit requests require explicit runtime support, including legacy callers. */
export function requestedRuntimeCapabilities(
  request: AgentRuntimeFeatureRequest
): AgentCapabilityId[] {
  const capabilities: AgentCapabilityId[] = []
  if (request.subagentRuntime?.contextMode === "fork") capabilities.push("subagents.context-fork")
  if (
    Object.values(request.agents ?? {}).some(
      (agent) => agent.contextPolicy?.compactAtTokens !== undefined
    )
  )
    capabilities.push("subagents.auto-compaction")
  if (request.toolPermissionRules?.length) capabilities.push("tools.permission-policy")
  if (request.runtimeExtensions?.length) capabilities.push("extensions.dynamic")
  return capabilities
}

/** Secret-free retention identity for options that require a fresh runtime. */
export function runtimeFeaturePolicyKey(request: AgentRuntimeFeatureRequest): string | undefined {
  const agents = Object.entries(request.agents ?? {})
    .filter(([, agent]) => agent.contextPolicy?.compactAtTokens !== undefined)
    .map(([name, agent]) => [name, agent.contextPolicy!.compactAtTokens])
    .sort(([a], [b]) => String(a).localeCompare(String(b)))
  const rules = (request.toolPermissionRules ?? [])
    .map((rule): [string, AgentQualifiedToolPermissionRule["decision"]] => [
      rule.tool,
      rule.decision,
    ])
    .sort(
      ([a, decisionA], [b, decisionB]) => a.localeCompare(b) || decisionA.localeCompare(decisionB)
    )
  const explicitMode =
    request.toolSearchMode === "auto" ||
    request.toolSearchMode === "on" ||
    request.toolSearchMode === "off"
      ? request.toolSearchMode
      : undefined
  const toolSearchActive =
    explicitMode === "on" ||
    explicitMode === "auto" ||
    (explicitMode === undefined && request.toolSearchEnabled === true)
  const includeToolSearch =
    request.toolSearchEnabled === true ||
    explicitMode === "on" ||
    explicitMode === "off" ||
    (explicitMode === "auto" &&
      Boolean(request.alwaysLoadServers?.length || request.alwaysLoadTools?.length))
  if (
    request.subagentRuntime?.contextMode !== "fork" &&
    !agents.length &&
    !rules.length &&
    !request.runtimeExtensions?.length &&
    !includeToolSearch &&
    request.contentSafety?.injectionProtection !== false
  )
    return undefined
  return JSON.stringify({
    ...(request.contentSafety?.injectionProtection === false ? { injectionProtection: false } : {}),
    contextMode: request.subagentRuntime?.contextMode ?? "isolated",
    agents,
    rules,
    extensions: request.runtimeExtensions ?? [],
    ...(includeToolSearch
      ? {
          toolSearch: {
            ...(explicitMode ? { mode: explicitMode } : {}),
            ...(toolSearchActive
              ? {
                  alwaysLoadServers: [...new Set(request.alwaysLoadServers ?? [])].sort(),
                  alwaysLoadTools: [...new Set(request.alwaysLoadTools ?? [])].sort(),
                }
              : {}),
          },
        }
      : {}),
  })
}

/**
 * Strip a declared trailing `dynamicSystemPrompt` suffix from `appendSystemPrompt`
 * so per-turn volatile context (memory recall, RAG, contextual skills) does not
 * perturb the session's stable surface digest.
 */
export function stableAppendSystemPrompt(
  appendSystemPrompt: unknown,
  dynamicSystemPrompt: unknown
): string | undefined {
  if (typeof appendSystemPrompt !== "string") return undefined
  const rawAppend = appendSystemPrompt.trim()
  if (!rawAppend) return undefined
  const dyn = typeof dynamicSystemPrompt === "string" ? dynamicSystemPrompt.trim() : ""
  if (!dyn) return rawAppend
  if (rawAppend === dyn) return undefined
  if (rawAppend.length > dyn.length && rawAppend.endsWith(dyn)) {
    const head = rawAppend.slice(0, rawAppend.length - dyn.length).trim()
    return head || undefined
  }
  return rawAppend
}

export interface RuntimeSurfaceDigestInput {
  engineMode?: unknown
  bashMaxTimeoutMs?: unknown
  contextPruneEnabled?: unknown
  compaction?: { enabled?: boolean; trigger?: unknown; maxToolResultTokens?: number }
  systemPrompt?: unknown
  appendSystemPrompt?: unknown
  dynamicSystemPrompt?: unknown
  toolSurface?: unknown
  planTools?: unknown
  builtinTools?: Record<string, boolean | undefined>
  allowedTools?: readonly string[]
  disallowedTools?: readonly string[]
  mcpToolAllowlist?: Record<string, readonly string[]>
  disallowedMcpToolPatterns?: Record<string, readonly string[]>
  pluginTools?: readonly {
    name?: string
    description?: unknown
    jsonSchema?: unknown
    pluginId?: unknown
    requiresApproval?: unknown
    timeoutMs?: unknown
  }[]
  permissionRuleset?: unknown
  mcpServers?: Record<string, unknown>
  agent?: unknown
  agents?: Record<string, unknown>
  agentKind?: unknown
  agentRef?: unknown
  /** Sandbox / confinement / hooks / LSP / env / credentials fields baked into a retained AI SDK loop (SC02, SC04). */
  sandboxRuntimeRef?: unknown
  mcpSandboxNetwork?: unknown
  aiSdkSandboxTier?: unknown
  builtinProcessSandbox?: unknown
  confinement?: unknown
  additionalDirectories?: readonly string[]
  hooks?: unknown
  lsp?: unknown
  permissionProfile?: unknown
  settingSources?: readonly string[]
  env?: Record<string, string | undefined>
  providerCredentials?: {
    apiKey?: unknown
    baseURL?: unknown
    protocol?: unknown
    apiFlavor?: unknown
    headers?: Record<string, unknown>
    bedrockAuthMode?: unknown
    region?: unknown
    accessKeyId?: unknown
    secretAccessKey?: unknown
    sessionToken?: unknown
    profile?: unknown
    roleArn?: unknown
    roleSessionName?: unknown
  }
  remoteExecutionContext?: unknown
  execution?: {
    composition?: {
      toolPresentation?: unknown
    }
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    const entry = record[key]
    if (entry !== undefined) out[key] = canonicalizeValue(entry)
  }
  return out
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** Pure browser/Node-safe SHA-256 hex digest (zero Node crypto dependency). */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const buf = new Uint8Array(paddedLen)
  buf.set(bytes)
  buf[bytes.length] = 0x80
  const view = new DataView(buf.buffer)
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false)
  view.setUint32(paddedLen - 4, bitLen >>> 0, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^
        ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^
        (w[i - 15]! >>> 3)
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^
        ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^
        (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + temp1) >>> 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("")
}

/**
 * Secret-free SHA-256 identity of the structural prompt + tool surface baked
 * into a live multi-turn AI SDK session at startup. Excludes volatile per-turn
 * `dynamicSystemPrompt` / `dynamicTurnContext` and live-mutable `permissionMode`
 * / `model`, so ordinary turns keep the live session and prompt cache warm while
 * any structural tool, skill-catalog, prompt, policy, presentation, or MCP
 * change forces a clean history-preserving rebuild across Desktop, CLI, and Sidecar.
 */
export function runtimeSurfaceDigest(
  options: RuntimeSurfaceDigestInput | undefined
): string | undefined {
  if (!options) return undefined
  const payload: Record<string, unknown> = {}

  if (options.engineMode) payload.engineMode = options.engineMode
  if (typeof options.bashMaxTimeoutMs === "number")
    payload.bashMaxTimeoutMs = options.bashMaxTimeoutMs
  if (options.contextPruneEnabled === true) payload.contextPruneEnabled = true
  if (options.compaction?.trigger) payload.compactionTrigger = options.compaction.trigger
  // The cap controls whether a session publishes the result reader at all.
  const resultBudget =
    options.compaction?.enabled === false ? 0 : options.compaction?.maxToolResultTokens
  if (typeof resultBudget === "number" && resultBudget > 0)
    payload.maxToolResultTokens = resultBudget
  if (typeof options.systemPrompt === "string" && options.systemPrompt.trim().length > 0) {
    payload.systemPrompt = options.systemPrompt
  }
  const stableAppend = stableAppendSystemPrompt(
    options.appendSystemPrompt,
    options.dynamicSystemPrompt
  )
  if (stableAppend) payload.appendSystemPrompt = stableAppend

  if (typeof options.toolSurface === "string" && options.toolSurface.length > 0) {
    payload.toolSurface = options.toolSurface
  }
  const presentation = options.execution?.composition?.toolPresentation
  if (presentation === "code" || presentation === "both") {
    payload.toolPresentation = presentation
  }
  if (options.planTools === true) payload.planTools = true

  if (options.builtinTools && typeof options.builtinTools === "object") {
    const enabledBuiltins = Object.entries(options.builtinTools)
      .filter(([, value]) => value === true)
      .map(([key]) => key)
      .sort()
    if (enabledBuiltins.length > 0) payload.builtinTools = enabledBuiltins
  }
  if (Array.isArray(options.allowedTools) && options.allowedTools.length > 0) {
    payload.allowedTools = [...new Set(options.allowedTools)].sort()
  }
  if (Array.isArray(options.disallowedTools) && options.disallowedTools.length > 0) {
    payload.disallowedTools = [...new Set(options.disallowedTools)].sort()
  }
  if (options.mcpToolAllowlist && typeof options.mcpToolAllowlist === "object") {
    const allowlist = Object.entries(options.mcpToolAllowlist)
      .filter(([, list]) => Array.isArray(list))
      .map(([server, list]) => [server, [...new Set(list)].sort()] as const)
      .sort(([a], [b]) => a.localeCompare(b))
    if (allowlist.length > 0) payload.mcpToolAllowlist = allowlist
  }
  if (options.disallowedMcpToolPatterns && typeof options.disallowedMcpToolPatterns === "object") {
    const patterns = Object.entries(options.disallowedMcpToolPatterns)
      .filter(([, list]) => Array.isArray(list) && list.length > 0)
      .map(([server, list]) => [server, [...new Set(list)].sort()] as const)
      .sort(([a], [b]) => a.localeCompare(b))
    if (patterns.length > 0) payload.disallowedMcpToolPatterns = patterns
  }
  if (Array.isArray(options.pluginTools) && options.pluginTools.length > 0) {
    payload.pluginTools = [...options.pluginTools]
      .map((tool) =>
        canonicalizeValue({
          name: tool.name ?? "",
          description: tool.description,
          jsonSchema: tool.jsonSchema,
          pluginId: tool.pluginId,
          requiresApproval: tool.requiresApproval,
          timeoutMs: tool.timeoutMs,
        })
      )
      .sort((a, b) =>
        String((a as { name?: string }).name ?? "").localeCompare(
          String((b as { name?: string }).name ?? "")
        )
      )
  }
  if (
    options.permissionRuleset &&
    typeof options.permissionRuleset === "object" &&
    Object.keys(options.permissionRuleset as Record<string, unknown>).length > 0
  ) {
    payload.permissionRuleset = canonicalizeValue(options.permissionRuleset)
  }
  if (
    options.mcpServers &&
    typeof options.mcpServers === "object" &&
    Object.keys(options.mcpServers).length > 0
  ) {
    payload.mcpServers = canonicalizeValue(options.mcpServers)
  }
  if (typeof options.agent === "string" && options.agent.length > 0) {
    payload.agent = options.agent
    if (options.agents && options.agents[options.agent] !== undefined) {
      payload.agentOverlay = canonicalizeValue(options.agents[options.agent])
    }
  }
  if (typeof options.agentKind === "string" && options.agentKind.length > 0) {
    payload.agentKind = options.agentKind
  }
  if (typeof options.agentRef === "string" && options.agentRef.length > 0) {
    payload.agentRef = options.agentRef
  }
  // Security, sandbox, confinement, hooks, LSP, env, and credentials surface
  // fields captured at loop startup (SC02 / SC04). Any change to these must
  // invalidate the retained loop so stale sandbox refs (`runtime-released`) or
  // stale credentials (`RUNTIME_SESSION_NOT_RETAINED`) never linger.
  if (typeof options.sandboxRuntimeRef === "string" && options.sandboxRuntimeRef.length > 0) {
    payload.sandboxRuntimeRef = options.sandboxRuntimeRef
  }
  if (options.mcpSandboxNetwork !== undefined) {
    payload.mcpSandboxNetwork = options.mcpSandboxNetwork
  }
  if (typeof options.aiSdkSandboxTier === "string" && options.aiSdkSandboxTier.length > 0) {
    payload.aiSdkSandboxTier = options.aiSdkSandboxTier
  }
  if (options.builtinProcessSandbox !== undefined && options.builtinProcessSandbox !== null) {
    payload.builtinProcessSandbox = canonicalizeValue(options.builtinProcessSandbox)
  }
  if (options.confinement !== undefined && options.confinement !== null) {
    payload.confinement = canonicalizeValue(options.confinement)
  }
  if (Array.isArray(options.additionalDirectories) && options.additionalDirectories.length > 0) {
    payload.additionalDirectories = [...new Set(options.additionalDirectories)].sort()
  }
  if (options.hooks !== undefined && options.hooks !== null) {
    payload.hooks = canonicalizeValue(options.hooks)
  }
  if (options.lsp !== undefined && options.lsp !== null) {
    payload.lsp = canonicalizeValue(options.lsp)
  }
  if (options.permissionProfile !== undefined && options.permissionProfile !== null) {
    payload.permissionProfile = canonicalizeValue(options.permissionProfile)
  }
  if (Array.isArray(options.settingSources) && options.settingSources.length > 0) {
    payload.settingSources = [...new Set(options.settingSources)].sort()
  }
  if (options.env && typeof options.env === "object" && Object.keys(options.env).length > 0) {
    const sortedEnv = Object.entries(options.env)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
    if (sortedEnv.length > 0) {
      payload.envDigest = sha256Hex(JSON.stringify(sortedEnv))
    }
  }
  if (options.providerCredentials && typeof options.providerCredentials === "object") {
    const creds = options.providerCredentials
    const headers = creds.headers
      ? Object.entries(creds.headers).sort(([a], [b]) => a.localeCompare(b))
      : undefined
    payload.providerCredentialsDigest = sha256Hex(
      JSON.stringify({
        apiKey: creds.apiKey ?? null,
        baseURL: creds.baseURL ?? null,
        protocol: creds.protocol ?? null,
        apiFlavor: creds.apiFlavor ?? null,
        headers: headers ?? null,
        bedrockAuthMode: creds.bedrockAuthMode ?? null,
        region: creds.region ?? null,
        accessKeyId: creds.accessKeyId ?? null,
        secretAccessKey: creds.secretAccessKey ?? null,
        sessionToken: creds.sessionToken ?? null,
        profile: creds.profile ?? null,
        roleArn: creds.roleArn ?? null,
        roleSessionName: creds.roleSessionName ?? null,
      })
    )
  }
  if (options.remoteExecutionContext !== undefined && options.remoteExecutionContext !== null) {
    payload.remoteExecutionContext = canonicalizeValue(options.remoteExecutionContext)
  }

  if (Object.keys(payload).length === 0) return undefined
  return `surface-v1:${sha256Hex(JSON.stringify(payload))}`
}

export function runtimeFeatureValidationError(request: AgentRuntimeFeatureRequest): string | null {
  if (
    request.contentSafety !== undefined &&
    (!request.contentSafety ||
      typeof request.contentSafety !== "object" ||
      typeof request.contentSafety.injectionProtection !== "boolean")
  )
    return "invalid_content_safety_policy"
  if (request.toolSearchEnabled !== undefined && typeof request.toolSearchEnabled !== "boolean")
    return "invalid_tool_search_policy"
  if (
    request.toolSearchMode !== undefined &&
    request.toolSearchMode !== "auto" &&
    request.toolSearchMode !== "on" &&
    request.toolSearchMode !== "off"
  )
    return "invalid_tool_search_policy"
  for (const names of [request.alwaysLoadServers, request.alwaysLoadTools]) {
    if (
      names !== undefined &&
      (!Array.isArray(names) || names.some((name) => typeof name !== "string" || !name.trim()))
    )
      return "invalid_tool_search_policy"
  }
  if (
    request.subagentRuntime !== undefined &&
    (!request.subagentRuntime ||
      typeof request.subagentRuntime !== "object" ||
      Array.isArray(request.subagentRuntime))
  )
    return "invalid_subagent_context_mode"
  if (
    request.agents !== undefined &&
    (!request.agents || typeof request.agents !== "object" || Array.isArray(request.agents))
  )
    return "invalid_subagent_compaction_window"
  const mode = request.subagentRuntime?.contextMode
  if (mode !== undefined && mode !== "isolated" && mode !== "fork")
    return "invalid_subagent_context_mode"
  for (const agent of Object.values(request.agents ?? {})) {
    if (
      !agent ||
      typeof agent !== "object" ||
      (agent.contextPolicy !== undefined &&
        (!agent.contextPolicy ||
          typeof agent.contextPolicy !== "object" ||
          Array.isArray(agent.contextPolicy)))
    )
      return "invalid_subagent_compaction_window"
    const tokens = agent.contextPolicy?.compactAtTokens
    if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens <= 0))
      return "invalid_subagent_compaction_window"
  }
  if (
    request.toolPermissionRules !== undefined &&
    (!Array.isArray(request.toolPermissionRules) ||
      request.toolPermissionRules.some(
        (rule) =>
          !rule ||
          typeof rule.tool !== "string" ||
          !rule.tool.trim() ||
          (rule.decision !== "ask" && rule.decision !== "deny")
      ))
  )
    return "invalid_tool_permission_rules"
  if (
    request.runtimeExtensions !== undefined &&
    (!Array.isArray(request.runtimeExtensions) ||
      request.runtimeExtensions.some(
        (ref) =>
          !ref ||
          ref.kind !== "directory" ||
          typeof ref.path !== "string" ||
          !/^(?:\/|[a-zA-Z]:[\\/])/.test(ref.path) ||
          (ref.discoverMcp !== undefined && typeof ref.discoverMcp !== "boolean")
      ))
  )
    return "invalid_runtime_extensions"
  return null
}

export type ExternalAgentCapabilityStatus = "supported" | "unsupported" | "unknown"

/** Native runtime threads, distinct from Cognia-dispatched subagent jobs. */
export interface ExternalAgentNativeSubagent {
  nativeThreadId: string
  parentThreadId: string
  rootThreadId: string
  modelId?: string
  reasoningEffort?: string
  activeTurnId?: string
  requestedModelId?: string
  requestedReasoningEffort?: string
  modelChangeState?: "idle" | "pending" | "outcome-unknown"
  status?: string
  canAcceptDirectInput: boolean | null
  evidence: "thread" | "collab-item"
}

export interface ExternalAgentNativeSubagents {
  rootThreadId: string
  processGeneration: number
  runtimeVersion?: string
  planFingerprint?: string
  backend: {
    value: "disabled" | "v1" | "v2" | "unknown"
    evidence: "model-metadata" | "configuration" | "child-thread" | "unknown"
    confidence: "inferred" | "observed" | "unknown"
  }
  spawnModelOverrides: ExternalAgentCapabilityStatus
  settingsMethods: {
    currentTurn: ExternalAgentCapabilityStatus
    futureTurns: ExternalAgentCapabilityStatus
  }
  features: {
    multiAgent: boolean | null
    agentsEnabled: boolean | null
    multiAgentV2: boolean | null
    stepModelSwitching: boolean | null
    exposeSpawnModelOverrides: boolean | null
  }
  stepModelSwitching: boolean
  children: ExternalAgentNativeSubagent[]
  models: Array<{ id: string; reasoningEfforts: string[] }>
  /** Discovery is bounded; a partial result never authorizes unseen children. */
  truncated: boolean
}

export interface ExternalAgentNativeSubagentModelChange {
  operationId: string
  nativeChildThreadId: string
  expectedProcessGeneration: number
  expectedPlanFingerprint?: string
  scope: "current-turn" | "future-turns"
  expectedTurnId?: string
  modelId: string
  reasoningEffort?: string
}

export interface ExternalAgentNativeSubagentModelChangeResult {
  operationId: string
  /** Acceptance is not proof that a subsequent inference used the model. */
  status: "applied-awaiting-step" | "rejected" | "target-unavailable" | "outcome-unknown"
  reason?: string
}

export interface ExternalAgentNativeCompactionRoute {
  kind: "native"
  supportsFocus: boolean
}

export interface ExternalAgentCommandCompactionRoute {
  kind: "command"
  command: "compact" | "compress"
  supportsFocus: boolean
}

export type ExternalAgentCompactionRoute =
  ExternalAgentNativeCompactionRoute | ExternalAgentCommandCompactionRoute

export interface ExternalAgentCompactionCapability {
  status: ExternalAgentCapabilityStatus
  routes: ExternalAgentCompactionRoute[]
  reason?: string
}

export interface ExternalAgentCompactionOptions {
  focus?: string
}

export interface ExternalAgentProviderUndoCapability {
  status: ExternalAgentCapabilityStatus
  command?: "undo"
  reason?: string
}

export function isExplicitlyUnsupportedCapabilityError(error: unknown): boolean {
  const record = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined
  const status = record?.status ?? record?.statusCode
  const code = record?.code
  const message =
    error instanceof Error
      ? error.message
      : typeof record?.message === "string"
        ? record.message
        : ""
  const nonCapabilityFailure =
    /\b(abort(?:ed)?|cancel(?:led|ed)?|denied|timeout|timed out|provider|model|auth(?:entication|orization)?|unauthorized|forbidden|quota|rate.?limit|overflow|context length)\b/i
  if (
    nonCapabilityFailure.test(message) ||
    (typeof code === "string" && nonCapabilityFailure.test(code.replaceAll("_", " ")))
  ) {
    return false
  }

  if (status === 405 || status === 501) return true
  if (
    code === -32601 ||
    code === "METHOD_NOT_FOUND" ||
    code === "NOT_IMPLEMENTED" ||
    code === "UNSUPPORTED" ||
    code === "CAPABILITY_UNAVAILABLE"
  )
    return true

  return /\b(method not found|not implemented|unsupported (?:method|operation|endpoint|capability)|capability[^\n]*unavailable)\b/i.test(
    message
  )
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, "").toLowerCase()
}

export function resolveCommandCompactionCapability(
  commands: readonly AcpAvailableCommand[]
): ExternalAgentCompactionCapability {
  const advertised = commands.find((command) => {
    const normalized = normalizeCommandName(command.name)
    return normalized === "compact" || normalized === "compress"
  })

  if (!advertised) {
    return { status: "unsupported", routes: [] }
  }

  return {
    status: "supported",
    routes: [
      {
        kind: "command",
        command: normalizeCommandName(advertised.name) as "compact" | "compress",
        supportsFocus: advertised.input != null,
      },
    ],
  }
}

export function resolveProviderUndoCapability(
  commands: readonly AcpAvailableCommand[]
): ExternalAgentProviderUndoCapability {
  const supported = commands.some((command) => normalizeCommandName(command.name) === "undo")
  return supported ? { status: "supported", command: "undo" } : { status: "unsupported" }
}

/** Runtime-neutral operations. A missing method is unsupported, never inferred from a vendor. */
export const SESSION_OPERATION_METHODS = {
  commands: "refreshSessionCommands",
  commandExecution: "executeSessionCommand",
  inputQueue: "enqueueSessionInput",
  steering: "steerTurn",
  clearQueue: "clearSessionInputQueue",
  queuePolicy: "setSessionQueuePolicy",
  runtimeControls: "setSessionRuntimeControls",
  runtimeState: "getSessionRuntimeState",
  abortRetry: "abortSessionRetry",
  entries: "getSessionEntries",
  tree: "getSessionTree",
  forkAtEntry: "forkSession",
  backgroundTurns: "subscribeSessionEvents",
  clone: "cloneSession",
  rename: "renameSession",
  archive: "archiveSession",
  unarchive: "unarchiveSession",
  exportHtml: "exportSessionHtml",
  shell: "executeSessionShell",
  abortShell: "abortSessionShell",
} as const

export type ExternalAgentSessionOperation = keyof typeof SESSION_OPERATION_METHODS
export type ExternalAgentSessionOperationCapabilities = Record<
  ExternalAgentSessionOperation,
  ExternalAgentCapabilityStatus
>

export function resolveSessionOperationCapabilities(
  adapter: object,
  advertised: Partial<ExternalAgentSessionOperationCapabilities> = {}
): ExternalAgentSessionOperationCapabilities {
  const methods = adapter as Record<string, unknown>
  return Object.fromEntries(
    Object.entries(SESSION_OPERATION_METHODS).map(([operation, method]) => [
      operation,
      typeof methods[method] !== "function"
        ? "unsupported"
        : (advertised[operation as ExternalAgentSessionOperation] ??
          (["forkAtEntry", "backgroundTurns"].includes(operation) ? "unsupported" : "supported")),
    ])
  ) as ExternalAgentSessionOperationCapabilities
}

/** Images are inline data, never arbitrary local paths or remote URLs. */
export interface ExternalAgentSessionInput {
  text: string
  images?: Array<{ data: string; mimeType: string }>
}

export type ExternalAgentSessionInputMode = "steer" | "follow_up"
export interface ExternalAgentSessionInputAcceptance {
  disposition: "queued" | "handled"
  mode: ExternalAgentSessionInputMode
}

export interface ExternalAgentSessionInputQueue {
  steering: ExternalAgentSessionInput[]
  followUp: ExternalAgentSessionInput[]
}

export interface ExternalAgentSessionQueuePolicy {
  steering?: "all" | "one-at-a-time"
  followUp?: "all" | "one-at-a-time"
}

export interface ExternalAgentSessionRuntimeControls {
  autoCompaction?: boolean
  autoRetry?: boolean
}

export interface ExternalAgentSessionRuntimeState {
  queuePolicy: ExternalAgentSessionQueuePolicy
  controls: ExternalAgentSessionRuntimeControls
  pendingInputCount?: number
  isRetrying?: boolean
}

export interface ExternalAgentSessionForkTarget {
  kind: "entry" | "turn"
  id: string
  boundary: "before" | "through"
}

export interface ExternalAgentSessionEntry {
  id: string
  parentId: string | null
  forkAt?: ExternalAgentSessionForkTarget
  type: string
  timestamp?: string
  message?: ExternalAgentMessage
  /** Provider-specific entry data retained without making the UI depend on its schema. */
  metadata?: Record<string, unknown>
}

export interface ExternalAgentSessionTreeNode {
  entry: ExternalAgentSessionEntry
  children: ExternalAgentSessionTreeNode[]
}

export interface ExternalAgentSessionTree {
  roots: ExternalAgentSessionTreeNode[]
  leafId: string | null
}

export interface ExternalAgentSessionHtmlExport {
  html?: string
  /** A runtime-created export; callers cannot choose an arbitrary destination. */
  path?: string
}

export interface ExternalAgentSessionShellOptions {
  excludeFromContext?: boolean
  /** Same permission callback used by the normal execution path. */
  onPermissionRequest: NonNullable<ExternalAgentExecutionOptions["onPermissionRequest"]>
}

export interface ExternalAgentSessionShellResult {
  output: string
  exitCode: number | null
  cancelled: boolean
  truncated: boolean
  /** Temp file containing full output when truncated and saved by the runtime. */
  fullOutputPath?: string
  /** Reason full truncated output could not be saved (Pi 1.6.1+). */
  fullOutputError?: string
}

/** A runtime may need to retire its process to guarantee a stopped shell. */
export interface ExternalAgentSessionShellAbortResult {
  resumeRequired: true
}
