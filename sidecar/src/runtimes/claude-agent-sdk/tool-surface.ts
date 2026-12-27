import { bindPersonalEgressHostTools } from "../../policy/personal-egress.ts"
import type { Options } from "@anthropic-ai/claude-agent-sdk"
import { BUILTIN_TOOL_NAMES, LEGACY_TOOL_NAME_ALIASES } from "@anthropic-ai/claude-agent-sdk"
import type { SendOptions } from "../../shared/wire/inbound.ts"
import { anthropicPluginToolBridgeOptions } from "./plugin-bridge.ts"
import type { SurfaceContext } from "./runtime-types.ts"

import { buildCogniaToolsServer } from "../../tools/adapters/sdk-mcp.ts"
import {
  BUILTIN_SERVER_NAME,
  TOOL_NAMES_BY_CATEGORY,
  namesForDisabledCategories,
  namespacedName,
} from "../../policy/tool-catalog/catalog.ts"
import { PLUGIN_TOOLS_SERVER_NAME } from "../../policy/tool-catalog/names.ts"
import { SERVER_NAME as A2UI_SERVER_NAME } from "../../tools/a2ui/tools.ts"
import { buildA2UIBridgeServer } from "../../tools/adapters/sdk-mcp-a2ui.ts"
import { createPlanRelay } from "../../tools/plugin/proxy.ts"
import { buildPluginToolsServer } from "../../tools/adapters/sdk-mcp-plugin.ts"
import { modelPluginToolNameList } from "../../policy/tool-catalog/plugin-aliases.ts"

import {
  makeServerAlwaysLoad,
  alwaysLoadToolSet,
  stampUserServersAlwaysLoad,
} from "../../policy/tool-search.ts"

import { sandboxMcpEntry } from "../../mcp/client/sandbox.ts"
import { guardAnthropicRemoteMcpServers } from "../../mcp/relay/sdk-servers.ts"
import { splitToolName } from "../../policy/tool-catalog/names.ts"
import { toolPermissionDecision } from "../../policy/permission/ladder.ts"
import { passesToolLists } from "../../tools/adapters/allow-list.ts"
import type { ToolPresentationOptions } from "../../tools/middleware/presentation.ts"
import { createVerificationBudget } from "../../shared/verification-budget.ts"

/**
 * Cognia tools enhanced Claude Code leaves out (ADR-0268 §2): its native
 * Bash, Grep and Glob already do what they do, and a second tool for the same
 * job only splits the model's choice.
 */
export const NATIVE_DUPLICATE_TOOL_NAMES: readonly string[] = Object.freeze([
  ...(TOOL_NAMES_BY_CATEGORY.git ?? []),
  "file_search",
  "content_search",
])

const nativeToolNames = new Set<string>(BUILTIN_TOOL_NAMES)
const nativeToolAliases = new Map(
  Object.entries(LEGACY_TOOL_NAME_ALIASES).filter(([, target]) => nativeToolNames.has(target))
)

/** Only the Claude adapter owns SDK aliases; policy patterns and MCP names stay exact. */
export function normalizeClaudeToolNames(names: string[] | undefined): string[] | undefined {
  return names?.map((name) => {
    if (name.startsWith("mcp__")) return name
    const suffixAt = name.indexOf("(")
    const tool = suffixAt === -1 ? name : name.slice(0, suffixAt)
    const canonical = nativeToolAliases.get(tool)
    return canonical ? canonical + (suffixAt === -1 ? "" : name.slice(suffixAt)) : name
  })
}

/** Native SDK registration supplements the host ladder; host approval remains authoritative. */
export function applySdkToolPermissionPolicies<T extends Record<string, unknown>>(
  servers: T,
  rules: SendOptions["toolPermissionRules"]
): T {
  if (!rules?.length) return servers
  const mapped: Record<string, unknown> = { ...servers }
  for (const rule of rules) {
    const { server, bare } = splitToolName(rule.tool)
    const config = server ? mapped[server] : undefined
    if (!config || typeof config !== "object" || !("type" in config) || config.type !== "sdk")
      continue
    const current = config as { tools?: Array<{ name: string; permission_policy?: string }> }
    const existing = current.tools ?? []
    const decision = toolPermissionDecision(rule.tool, rules)
    const nativeDeny = existing.some(
      (tool) => tool.name === bare && tool.permission_policy === "always_deny"
    )
    mapped[server!] = {
      ...config,
      tools: [
        ...existing.filter((tool) => tool.name !== bare),
        {
          name: bare,
          permission_policy: decision === "deny" || nativeDeny ? "always_deny" : "always_ask",
        },
      ],
    }
  }
  return mapped as T
}

/**
 * Apply the runtime-wide deny-all contract at the final SDK boundary.
 *
 * Claude Agent SDK treats `allowedTools: []` as an omitted filter, while its
 * `tools: []` option emits `--tools ""` and disables native tools. Keeping this
 * clamp after the nested SDK overlay prevents any renderer, plugin, or future
 * option merge from reopening a Support session's tool surface.
 *
 */
export function enforceAnthropicToolSurface<T extends Options>(
  options: T,
  sendOptions: Pick<SendOptions, "toolSurface">
): T {
  if (sendOptions?.toolSurface !== "none") return options
  return {
    ...options,
    tools: [],
    allowedTools: [],
    mcpServers: {},
    agents: undefined,
    agent: undefined,
    hooks: undefined,
  }
}

export function buildToolSurface({
  sendOptions,
  sessionId,
  emit,
  log,
  toolSession,
  pendingPluginToolCalls,
}: SurfaceContext) {
  // --- Runtime tool-search (deferred loading) policy -----------------------
  // claude-agent-sdk `alwaysLoad` semantics: when tool search is enabled the
  // bundled CLI defers MCP-server tools behind tool search, keeping only the
  // `alwaysLoad` servers/tools resident. `resolveSendOptions` decides the
  // policy from AppSettings/Character; here we apply it to every in-process
  // server and to the user-configured `mcpServers` map.
  //
  // When tool search is OFF we mark *every* server `alwaysLoad` so all tools
  // stay resident — reproducing the legacy behaviour even if the bundled CLI
  // would otherwise auto-defer once deferred-tool tokens cross its ~10%
  // context threshold. These are sidecar-protocol fields: they are NOT in the
  // `options` allowlist below, so they never reach `query()` verbatim. See
  // `../src/policy/tool-search.ts` for the (unit-tested) decision logic.
  const serverAlwaysLoad = makeServerAlwaysLoad(sendOptions)
  const alwaysLoadToolNames = alwaysLoadToolSet(sendOptions)

  // Built-in cognia-tools MCP server (category-toggled).
  const builtinEnabled = sendOptions.builtinTools
  // Pure Claude Code carries none of Cognia's tools; enhanced leaves out the
  // ones its native tools duplicate (ADR-0268 §2).
  const pure = sendOptions.engineMode === "pure"
  const nativeDuplicates =
    sendOptions.engineMode === "enhanced" ? NATIVE_DUPLICATE_TOOL_NAMES.map(namespacedName) : []

  const { lsp, codeGraph } = toolSession
  const { lspEnabled, lspResolver } = lsp

  // The session's canUseTool is bound by options.ts before query starts.
  // Until then the broker fails closed rather than dispatching ungated calls.
  let nestedToolAuthorizer: ToolPresentationOptions["authorizeTool"]
  const allowed = sendOptions.allowedTools?.length ? new Set(sendOptions.allowedTools) : null
  const denied = new Set([...(sendOptions.disallowedTools ?? []), ...nativeDuplicates])
  const bashVisible = () => passesToolLists("bash", BUILTIN_SERVER_NAME, allowed, denied)
  let verificationBudget: ReturnType<typeof createVerificationBudget> | undefined
  if (sendOptions.verificationBudget && bashVisible()) {
    verificationBudget = createVerificationBudget()
    verificationBudget.reset(sendOptions.verificationBudget)
  }

  const builtinServer = pure
    ? undefined
    : buildCogniaToolsServer({
        ...(verificationBudget
          ? {
              verificationBudget,
              authorizeVerificationCommand: async (input: unknown, signal?: AbortSignal) => {
                if (!bashVisible()) throw new Error("Bash is not allowed in this tool surface")
                if (!nestedToolAuthorizer) {
                  throw new Error("Nested tool authorization unavailable: bash")
                }
                return nestedToolAuthorizer(`mcp__${BUILTIN_SERVER_NAME}__bash`, input, { signal })
              },
            }
          : {}),
        enabled: builtinEnabled,
        contentSafety: sendOptions.contentSafety,
        builtinProcessSandbox: sendOptions.builtinProcessSandbox,
        alwaysLoad: serverAlwaysLoad(BUILTIN_SERVER_NAME),
        alwaysLoadTools: alwaysLoadToolNames,
        ...toolSession.toolContext(),
        isToolAllowed: (name) => passesToolLists(name, BUILTIN_SERVER_NAME, allowed, denied),
        isToolDenied: (name) => !passesToolLists(name, BUILTIN_SERVER_NAME, null, denied),
        emit: (frame) => emit(frame),
        authorizeTool: async (name, input, extra, validateInput) => {
          if (!nestedToolAuthorizer)
            throw new Error(`Nested tool authorization unavailable: ${name}`)
          return nestedToolAuthorizer(name, input, extra, validateInput)
        },
        cwd: sendOptions.cwd,
        dispatchPath: "anthropic",
        model: sendOptions.model,
        provider: sendOptions.provider ?? "anthropic",
        // ADR-0117: the frozen composition decides which tool surface the model
        // sees. Read from the send spec rather than re-derived here, so renderer
        // and sidecar cannot disagree about what this turn is.
        toolPresentation: sendOptions.execution?.composition?.toolPresentation,
        // ADR-0045 plan authoring (`create_plan` / `update_plan`). On unless the
        // user turned it off (`planSettings.agentAuthoring: false`).
        planTools: sendOptions.planTools !== false,
        planRelay: createPlanRelay({
          sessionId,
          emit,
          pendingPluginToolCalls,
          identity: () => ({
            turnId: sendOptions.turnId,
            attemptId: sendOptions.execution?.identity?.attemptId,
          }),
          remoteExecutionContext: sendOptions.remoteExecutionContext,
          sandboxRuntimeRef: sendOptions.sandboxRuntimeRef,
        }),
        // Per-tool deadline for read-only built-ins on this channel too (parity with
        // the ai-sdk bridge). `undefined` ⇒ buildCogniaToolsServer's 120s default;
        // `0` disables.
        toolExecutionTimeoutMs: sendOptions.toolExecutionTimeoutMs,
        // Cap oversized built-in tool-result bodies (parity with the ai-sdk
        // compaction cap). Undefined ⇒ no cap. See src/tools/middleware/result-cap.ts.
        maxToolResultTokens: sendOptions.compaction?.maxToolResultTokens,
      })
  // Stamp `alwaysLoad` onto user-configured MCP servers per the tool-search
  // policy (the map is keyed by server name, matching alwaysLoadServers).
  const userServers = stampUserServersAlwaysLoad(
    pure ? {} : sendOptions.mcpServers,
    serverAlwaysLoad
  ) as Parameters<typeof guardAnthropicRemoteMcpServers>[0]
  const network = sendOptions.mcpSandboxNetwork
  const baseUserServers = guardAnthropicRemoteMcpServers(
    network
      ? Object.fromEntries(
          Object.entries(userServers ?? {}).flatMap(([name, server]) => {
            const entry = sandboxMcpEntry(server, { enabled: true, network })
            return entry ? [[name, entry]] : []
          })
        )
      : userServers,
    {
      permissionPromptToolName: sendOptions.claudeAgentSdk?.permissionPromptToolName,
      injectionProtection: sendOptions.contentSafety?.injectionProtection,
    }
  )
  const withBuiltins = builtinServer
    ? Object.prototype.hasOwnProperty.call(baseUserServers, BUILTIN_SERVER_NAME)
      ? (() => {
          log(
            "warn",
            `user-defined mcp server '${BUILTIN_SERVER_NAME}' shadows built-in tools — keeping user's`
          )
          return baseUserServers
        })()
      : { ...baseUserServers, [BUILTIN_SERVER_NAME]: builtinServer }
    : { ...baseUserServers }

  // A2UI bridge: an in-process MCP server on every turn but a pure one.
  // Interactive surfaces must never be deferred behind tool search, so this
  // server is always-load regardless of the runtime policy (the builder
  // defaults alwaysLoad=true).
  const withA2UI = pure
    ? withBuiltins
    : Object.prototype.hasOwnProperty.call(withBuiltins, A2UI_SERVER_NAME)
      ? (() => {
          log(
            "warn",
            `user-defined mcp server '${A2UI_SERVER_NAME}' shadows built-in a2ui-bridge — keeping user's`
          )
          return withBuiltins
        })()
      : {
          ...withBuiltins,
          [A2UI_SERVER_NAME]: buildA2UIBridgeServer({
            sessionId,
            emit: (payload) => emit(payload as Record<string, unknown>),
            alwaysLoad: true,
          }),
        }

  // Plugin tools bridge (M2). When the renderer passes a plugin tools
  // manifest, synthesize an in-process MCP server that proxies invocations
  // back over stdio via `plugin_tool_exec` events. The `pendingPluginToolCalls`
  // map is shared with `claude-host.mjs` so the renderer-side response can
  // resolve the in-flight tool call.
  let mergedMcpServers = withA2UI
  // Plugin tool names the bundled Claude Code would rewrite for the API
  // (`ocr.extract` → `ocr_extract`), as `modelName → originalName`. Filled by
  // the server builder, consumed wherever the SDK's vocabulary meets ours:
  // the allow/deny lists below, `canUseTool`, and every streamed message.
  const personalEgressRelayTools = new Set<string>()
  const pluginToolNameAliases = new Map<string, string>()
  if (!pure && Array.isArray(sendOptions.pluginTools) && sendOptions.pluginTools.length > 0) {
    const pluginToolsServer = buildPluginToolsServer({
      personalEgressPolicy: sendOptions,
      ...anthropicPluginToolBridgeOptions({
        tools: sendOptions.pluginTools,
        contentSafety: sendOptions.contentSafety,
        emit,
        sessionId,
        sandboxRuntimeRef: sendOptions.sandboxRuntimeRef,
        pendingPluginToolCalls,
        alwaysLoad: serverAlwaysLoad(PLUGIN_TOOLS_SERVER_NAME),
        alwaysLoadToolNames: alwaysLoadToolNames as Set<string>,
        remoteExecutionContext: sendOptions.remoteExecutionContext,
        turnId: sendOptions.turnId,
        attemptId: sendOptions.execution?.identity?.attemptId,
        toolNameAliases: pluginToolNameAliases,
        permissionPromptToolName: sendOptions.claudeAgentSdk?.permissionPromptToolName,
      }),
    })
    if (pluginToolNameAliases.size > 0) {
      log(
        "info",
        `renamed ${pluginToolNameAliases.size} plugin tool name(s) for the model: ${[
          ...pluginToolNameAliases,
        ]
          .map(([model, original]) => `${original} → ${model}`)
          .join(", ")}`
      )
    }
    if (pluginToolsServer) {
      if (!Object.prototype.hasOwnProperty.call(withA2UI, PLUGIN_TOOLS_SERVER_NAME)) {
        for (const tool of sendOptions.pluginTools) {
          const name = modelPluginToolNameList(pluginToolNameAliases, PLUGIN_TOOLS_SERVER_NAME, [
            `mcp__${PLUGIN_TOOLS_SERVER_NAME}__${tool.name}`,
          ])?.[0]
          if (name)
            personalEgressRelayTools.add(
              name.startsWith("mcp__") ? name : `mcp__${PLUGIN_TOOLS_SERVER_NAME}__${name}`
            )
        }
      }
      mergedMcpServers = Object.prototype.hasOwnProperty.call(withA2UI, PLUGIN_TOOLS_SERVER_NAME)
        ? (() => {
            log(
              "warn",
              `user-defined mcp server '${PLUGIN_TOOLS_SERVER_NAME}' shadows plugin-tools — keeping user's`
            )
            return withA2UI
          })()
        : { ...withA2UI, [PLUGIN_TOOLS_SERVER_NAME]: pluginToolsServer }
    }
  }

  // Permission callbacks see both SDK aliases and restored Host names.
  const readNames = sendOptions.personalEgressReadTools ?? []
  sendOptions.personalEgressReadTools = [
    ...new Set([
      ...readNames,
      ...(modelPluginToolNameList(pluginToolNameAliases, PLUGIN_TOOLS_SERVER_NAME, readNames) ??
        []),
    ]),
  ]
  const registeredHostTools = new Set(personalEgressRelayTools)
  if (!Object.prototype.hasOwnProperty.call(withA2UI, PLUGIN_TOOLS_SERVER_NAME)) {
    for (const [model, original] of pluginToolNameAliases)
      if (registeredHostTools.has(`mcp__${PLUGIN_TOOLS_SERVER_NAME}__${model}`))
        registeredHostTools.add(`mcp__${PLUGIN_TOOLS_SERVER_NAME}__${original}`)
  }
  if (
    builtinServer &&
    !Object.prototype.hasOwnProperty.call(baseUserServers, BUILTIN_SERVER_NAME)
  ) {
    for (const name of sendOptions.personalEgressReadTools ?? [])
      if (name.startsWith(`mcp__${BUILTIN_SERVER_NAME}__`)) registeredHostTools.add(name)
  }
  bindPersonalEgressHostTools(sendOptions, registeredHostTools)

  // The lists the SDK compares tool names against must speak its vocabulary.
  const modelAllowedTools = modelPluginToolNameList(
    pluginToolNameAliases,
    PLUGIN_TOOLS_SERVER_NAME,
    sendOptions.allowedTools
  )
  // Defence-in-depth: stamp disabled-category tool names onto disallowedTools.
  const disallowed = new Set(
    modelPluginToolNameList(
      pluginToolNameAliases,
      PLUGIN_TOOLS_SERVER_NAME,
      sendOptions.disallowedTools ?? []
    )
  )
  for (const name of nativeDuplicates) disallowed.add(name)
  if (builtinEnabled !== undefined) {
    // Pass the resolvers so an enabled-but-unresolvable `lsp` / `codeGraph`
    // category is denied rather than silently absent (registration guards on
    // `flag && resolver`, so those tools would otherwise be neither served nor
    // rejected at the SDK boundary).
    // Mirror the registration guards above EXACTLY (`buildCogniaToolsServer`
    // receives these same two values) so a category is denied iff it was not
    // registered — over-denying would break a working session.
    for (const name of namesForDisabledCategories(builtinEnabled, {
      lspResolver,
      codeGraphResolver: codeGraph.codeGraphResolver,
    })) {
      disallowed.add(name)
    }
  }

  return {
    setNestedToolAuthorizer(authorize: NonNullable<ToolPresentationOptions["authorizeTool"]>) {
      nestedToolAuthorizer = authorize
    },
    mergedMcpServers: applySdkToolPermissionPolicies(
      mergedMcpServers,
      sendOptions.toolPermissionRules?.map((rule) => ({
        ...rule,
        tool:
          modelPluginToolNameList(pluginToolNameAliases, PLUGIN_TOOLS_SERVER_NAME, [
            rule.tool,
          ])?.[0] ?? rule.tool,
      }))
    ) as Options["mcpServers"],
    pluginToolNameAliases,
    personalEgressRelayTools,
    modelAllowedTools,
    disallowed,
    lspEnabled,
    lspResolver,
  }
}
