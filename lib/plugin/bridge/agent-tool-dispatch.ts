/**
 * Renderer-side IPC handler for `plugin_tool_exec` events from the SDK
 * sidecar (M2 of the plugin-first Computer Use plan).
 *
 * Flow:
 *   1. The sidecar's synthetic `cognia-plugin-tools` MCP server proxies a
 *      tool call back to the renderer as a `plugin_tool_exec` event.
 *   2. The renderer listens on the `claude://message` channel and routes
 *      every `plugin_tool_exec` payload through {@link handlePluginToolExec}.
 *   3. This handler resolves the plugin tool through the live plugin
 *      registry (the same registry the AI-SDK bridge uses, so a plugin
 *      registered ONCE via `ctx.agent.registerTool()` lights up both
 *      runtimes), executes it, and returns a `plugin_tool_response`.
 *   4. The caller is responsible for writing the response back to the
 *      sidecar (a future `claude_plugin_tool_response` Tauri command will
 *      forward it onto the sidecar's stdin, where `claude-host.mjs`
 *      resolves the pending `pendingPluginToolCalls` entry).
 *
 * Errors are caught here and surfaced as a structured `error: string` on
 * the response — never thrown — so a faulty plugin can't blow up the
 * renderer-side event router.
 */

import {
  bindPersonalOperationOrigin,
  personalOperationScope,
} from "@/lib/execution/personal-operation"
import { getExecutionBroker } from "@/lib/execution/broker"
import { withPluginExecutionContext } from "@/lib/plugin/core/invocation-identity"
import type {
  PluginToolExecRequest,
  PluginToolExecResponse,
  PluginToolResolver,
} from "./agent-tool-types"
import type { PluginToolContext } from "@cognia/plugin-contract/types/plugin/index"
import { hasNoLeakingPiiDeep } from "@cognia/redact"
import {
  beginOutboundToolExecution,
  endOutboundToolExecution,
} from "@/lib/policy/action-review/authorized-tool-calls"
import {
  contributedToolPluginId,
  findContributedTool,
  isHostOwnedReadTool,
  runContributedTool,
  toolOwnerBeforePlugin,
} from "@/lib/ai/agent/execution/contributions/tool-contributions"
import type { DeclaredModuleTool } from "@/lib/modules/tool-declarations"
import { isPluginToolDisabled } from "@/lib/plugin/core/plugin-user-overrides"
import {
  ASK_USER_TOOL_NAME,
  formatAskUserAnswer,
  parseAskUserArgs,
} from "@/lib/ai/agent/execution/ask-user-tool"
import {
  DISPATCH_AGENT_TOOL_NAME,
  TASK_TOOL_NAME,
} from "@/lib/ai/agent/execution/delegation/dispatch-agent-tool"
import { isWebBuiltinTool, runWebBuiltinTool, type WebToolRunDeps } from "@/lib/web/agent-tools"
import {
  isSkillBuiltinTool,
  runSkillBuiltinTool,
  type SkillToolRunDeps,
} from "@/lib/skills/agent-tools"
import {
  isWorkingSetTool,
  runWorkingSetTool,
  type WorkingSetStore,
} from "@/lib/chat/working-set-agent-tool"
import {
  isSessionPeerBuiltinTool,
  runSessionPeerBuiltinTool,
  type SessionPeerToolRunDeps,
} from "@/lib/chat/session-peer-agent-tools"
import {
  isAttachmentBuiltinTool,
  resolveAttachmentToolDeps,
  runAttachmentBuiltinTool,
  type AttachmentToolDeps,
} from "@/lib/chat/attachments/agent-tools"

const PLUGIN_TOOL_RESULT_PII_ERROR = "Plugin tool result blocked by the PII redaction gate"

function assertSafePluginToolResult<T>(result: T): T {
  if (!hasNoLeakingPiiDeep(result)) {
    throw new Error(PLUGIN_TOOL_RESULT_PII_ERROR)
  }
  return result
}

// NOTE on the audit's P0-3 ("host-routed tools cannot return a tool error").
//
// The finding is accurate as a description: `error` on this response is only
// ever produced by the outer catch, so a host-routed tool that fails in its
// payload (`ok: false`, or a string starting with "Error: ") reaches the model
// as a SUCCESSFUL tool result.
//
// It is NOT safe to fix by blanket-mapping `ok: false` onto `error`. That
// contradicts a deliberate, tested design decision — see
// `plugin-tool-ipc.test.ts` "returns a structured refusal (not an error) when a
// permission is missing" and "rejects a team tool from a non-team session":
// a refusal is meant to be a structured result the model can read and adapt to,
// not a tool error that aborts the step.
//
// Closing this properly needs a per-tool decision about which failures are
// refusals and which are errors, plus a unified result envelope across the
// family (audit P1-2). Left open on purpose rather than papered over.

let resolverOverride: PluginToolResolver | null = null

/**
 * Resolver for the promoted web tools' host-side dependencies (search provider
 * settings, user agent). Default reads the renderer settings store; the CLI
 * host passes its own per-session resolver via `hostDeps.resolveWebToolDeps`.
 * Swappable for tests.
 */
let webToolDepsOverride: (() => Promise<WebToolRunDeps> | WebToolRunDeps) | null = null

let sessionPeerDepsOverride:
  (() => Promise<SessionPeerToolRunDeps> | SessionPeerToolRunDeps) | null = null

export function __setSessionPeerToolDepsForTesting(
  fn: (() => Promise<SessionPeerToolRunDeps> | SessionPeerToolRunDeps) | null
): void {
  sessionPeerDepsOverride = fn
}

async function resolveSessionPeerToolDeps(): Promise<SessionPeerToolRunDeps> {
  if (sessionPeerDepsOverride) return sessionPeerDepsOverride()
  const [{ listReachableSessions, sendSessionPeerMessage }, { useChatStore }] = await Promise.all([
    import("@/lib/chat/session-peer-messaging"),
    import("@/stores/chat/chat-store"),
  ])
  return {
    gate: hasNoLeakingPiiDeep,
    listReachable: async (senderSessionId) =>
      (await listReachableSessions(senderSessionId)).map((session) => ({
        id: session.id,
        title: session.title,
        status: useChatStore.getState().sessions[session.id]?.status ?? "idle",
      })),
    send: sendSessionPeerMessage,
  }
}

/** Resolver for the Agent Builder tools' host-side deps (ADR-0220). Swappable for tests. */

/** Inject web-tool deps (tests / CLI host). Pass `null` to restore default. */
export function __setWebToolDepsForTesting(
  fn: (() => Promise<WebToolRunDeps> | WebToolRunDeps) | null
): void {
  webToolDepsOverride = fn
}

/** Resolver for the Skill tool's host-side deps. Swappable for tests / CLI. */
let skillToolDepsOverride: (() => Promise<SkillToolRunDeps> | SkillToolRunDeps) | null = null

/** Inject Skill-tool deps (tests / CLI host). Pass `null` to restore default. */
export function __setSkillToolDepsForTesting(
  fn: (() => Promise<SkillToolRunDeps> | SkillToolRunDeps) | null
): void {
  skillToolDepsOverride = fn
}

/** @internal Exported for its unit tests; production reaches it through the Skill tool. */
export async function resolveSkillToolDeps(): Promise<SkillToolRunDeps> {
  if (skillToolDepsOverride) return skillToolDepsOverride()
  return {
    forkSkill: async ({
      skill,
      renderedContent,
      input,
      sessionId,
      turnId,
      attemptId,
      forkDepth,
      forkChain,
    }) => {
      try {
        const [
          { dispatchSubagentAsChildRun },
          { getDispatchableSubagentDef },
          { resolveCaller },
          { getResolvedPermissionCeiling },
          { activeToolExecutionRunId, toolCallExecutionRunId },
          { activeDirectChatExecutionRunId },
        ] = await Promise.all([
          import("@/lib/plugin/agent-sdk/dispatch"),
          import("@/lib/agent/builtin-catalog/projection"),
          import("@/lib/ai/agent/execution/delegation/dispatch-run"),
          import("@/lib/ai/agent/execution/delegation/dispatch-context-registry"),
          import("@/lib/execution/acting-authority"),
          import("@/lib/execution/direct-chat-run"),
        ])
        // Read before anything else yields, so a later turn is never borrowed.
        // The fork is this run's child: its caps, its personal marks and its
        // budget all reach the fork through that row.
        const callRunId = toolCallExecutionRunId(sessionId, turnId, attemptId)
        const activeRunId =
          activeDirectChatExecutionRunId(sessionId) ?? activeToolExecutionRunId(sessionId)
        const baseAgent = skill.agent ? getDispatchableSubagentDef(skill.agent) : undefined
        // Not best-effort: a caller whose workspace cannot be read refuses the
        // fork, which could otherwise run locally for a conversation that works
        // in a remote folder (ADR-0082 D1.2).
        const caller = await resolveCaller(sessionId)
        const parentRunId =
          callRunId ||
          (caller.parentSubagentId ? `execution:job:${caller.parentSubagentId}` : activeRunId)
        const ceiling = caller.parentCeiling ?? getResolvedPermissionCeiling(sessionId)
        const effectiveTools = skill.allowedTools?.length
          ? [...skill.allowedTools]
          : baseAgent?.tools
            ? [...baseAgent.tools]
            : undefined
        const promptParts = [
          baseAgent?.prompt?.trim() ?? "",
          renderedContent.trim(),
          "Execute the skill above in isolation and return a concise, self-contained final result.",
        ].filter(Boolean)
        const taskPrompt = input?.trim()
          ? `Run skill "${skill.name}" for the following request:\n\n${input.trim()}`
          : `Execute skill "${skill.name}" according to its instructions.`
        const result = await dispatchSubagentAsChildRun(
          {
            id: `fork-skill:${skill.id}`,
            name: skill.name,
            description: skill.description || `Forked skill execution for ${skill.name}`,
            prompt: promptParts.join("\n\n"),
            ...(effectiveTools ? { tools: effectiveTools } : {}),
            ...(baseAgent?.disallowedTools
              ? { disallowedTools: [...baseAgent.disallowedTools] }
              : {}),
            ...(baseAgent?.model ? { model: baseAgent.model } : {}),
            ...(baseAgent?.provider ? { provider: baseAgent.provider } : {}),
            ...(baseAgent?.maxTurns ? { maxTurns: baseAgent.maxTurns } : {}),
            skillIds: [],
          },
          taskPrompt,
          {
            toolsEnabled: true,
            ...(caller.cwd ? { cwd: caller.cwd } : {}),
            ...(caller.remoteWorkspace ? { _remoteWorkspace: caller.remoteWorkspace } : {}),
            ...(ceiling ? { _permissionCeiling: ceiling } : {}),
            ...(caller.knowledgeAccess ? { _knowledgeAccess: caller.knowledgeAccess } : {}),
            ...(baseAgent?.timeoutMs ? { _deadlineMs: Date.now() + baseAgent.timeoutMs } : {}),
            _depth: forkDepth,
            _parentChain: forkChain,
          },
          { surface: "chat", sessionId, ...(parentRunId ? { parentRunId } : {}) }
        )
        return {
          ok: true,
          text: result.text,
          ...(result.runId ? { runId: result.runId } : {}),
        }
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

export async function resolveWebToolDeps(): Promise<WebToolRunDeps> {
  if (webToolDepsOverride) return webToolDepsOverride()
  try {
    const { useSettingsStore } = await import("@/stores/settings")
    const [
      { readerPolicyFromSettings, resolveVendorReaderCredential },
      { currentWebScope, webAuthorityRevision },
      { getFetchCache },
    ] = await Promise.all([
      import("@/lib/web/reader/reader-settings"),
      import("@/lib/web/web-scope"),
      import("@/lib/web/fetch-cache"),
    ])
    // Capture settings and authority together, after lazy imports can yield to
    // an account switch. Never bind departing credentials to the new scope.
    const s = useSettingsStore.getState().settings
    const scope = currentWebScope()
    // The operation runs under the settings it was planned with. If the user
    // turns web tools, a reader or a provider off — or changes a key — while
    // it is in flight, the next outbound stage, cache hit or publish sees a
    // different authority and stops.
    const plannedAuthority = webAuthorityRevision(s)
    const activeScope = () =>
      webAuthorityRevision(useSettingsStore.getState().settings) === plannedAuthority
        ? currentWebScope()
        : `${currentWebScope()}\u0000revoked`
    const deps: WebToolRunDeps = {
      enabled: s?.webTools?.enabled ?? true,
      readerPolicy: readerPolicyFromSettings(s),
      credentialFor: (id, opts) => resolveVendorReaderCredential(s, id, opts),
      scope,
      activeScope,
      cache: getFetchCache(),
      // The plain browser cannot reach these readers across arbitrary origins
      // and cannot inspect cross-origin redirect hops under `redirect: "manual"`.
      // Vendor APIs remain eligible; their own transport reports CORS failures.
      hostReachable: { jina: false, fxtwitter: false, platform: false },
      transportCancels: true,
      transportManualRedirects: false,
      sourceVerification: s?.sourceVerificationSettings,
      // Private-target permission remains independent of Reader selection.
      allowPrivateHosts: s?.webTools?.allowPrivateHosts === true,
    }
    // The executor owns the shared result cache (it calls `getSearchCache()`
    // and applies the user's TTL / size config itself), so there is no second
    // cache to wire up here.
    //
    // Attached ONLY when a provider is actually configured, so its presence is
    // a truthful "search can run" signal that callers can read without keeping
    // their own copy of `searchProviders` to re-derive the same answer.
    const { configuredSearchProviders } = await import("@/lib/chat/web-access")
    if (configuredSearchProviders(s?.searchProviders, s?.defaultSearchProvider).length > 0) {
      const { searchWithAppSettings } = await import("@/lib/search/configured-search")
      deps.searchExecutor = (query, options) =>
        searchWithAppSettings(query, {
          settings: s ?? undefined,
          options,
          signal: options.signal,
          scope: deps.scope,
          activeScope,
          useCache: s?.searchCacheEnabled !== false,
        })
    }
    // Query-focused web_fetch extraction — when the model passes a `prompt`, the
    // page is distilled via the cheap utility model. When no model resolves,
    // required Reader policy fails closed; optional extraction can return text
    // with the core's degradation metadata.
    try {
      const { buildUtilityLlmClient } = await import("@/lib/ai/generation/utility-client")
      const { buildFetchExtractor } = await import("@/lib/web/web-tools-core")
      const client = buildUtilityLlmClient({
        session: null,
        appSettings: s,
        featureId: "web_fetch_extract",
      })
      if (client) {
        const extractor = buildFetchExtractor(client)
        const guardedSummarize: typeof extractor = async (text, prompt, signal) => {
          if (activeScope() !== scope) {
            throw new DOMException("Read authority changed", "AbortError")
          }
          return extractor(text, prompt, signal)
        }
        guardedSummarize.instructions = extractor.instructions
        if (extractor.distillWithCoverage) {
          const innerWithCoverage = extractor.distillWithCoverage
          guardedSummarize.distillWithCoverage = async (text, prompt, signal) => {
            if (activeScope() !== scope) {
              throw new DOMException("Read authority changed", "AbortError")
            }
            return innerWithCoverage(text, prompt, signal)
          }
        }
        deps.summarize = guardedSummarize
      }
    } catch {
      // No renderer LLM stack available — skip query-focused extraction.
    }
    // Native transports reach readers without browser CORS restrictions:
    // CapacitorHttp on mobile, Rust proxy_http_request on desktop. Browser
    // fetch keeps the reachability limits declared above.
    try {
      const { isCapacitor } = await import("@/lib/platform/detect")
      const { isTauri } = await import("@/lib/native/utils")
      if (isCapacitor()) {
        const [{ pinnedFetch, nativeResponseByteLimitAttested }, { RESPONSE_BYTE_CEILING }] =
          await Promise.all([
            import("@/lib/tauri/pinned-fetch"),
            import("@cognia/web-search/operation-policy"),
          ])
        // Stock CapacitorHttp buffers and base64-encodes the entire response body
        // natively before JS byte limits can run. Only route Reader fetches over
        // CapacitorHttp when the native bridge explicitly attests streaming
        // `responseByteLimit` enforcement; otherwise disable unbounded local
        // readers on mobile so arbitrary URLs cannot OOM the app (F16).
        if (await nativeResponseByteLimitAttested()) {
          deps.fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
            const isReq = typeof Request !== "undefined" && input instanceof Request
            const targetUrl =
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url
            const redirect = init?.redirect ?? (isReq ? input.redirect : undefined)
            return pinnedFetch(targetUrl, {
              method: init?.method ?? (isReq ? input.method : undefined),
              headers: init?.headers ?? (isReq ? input.headers : undefined),
              body: typeof init?.body === "string" ? init.body : undefined,
              ...(redirect ? { redirect } : {}),
              binaryResponse: true,
              maxResponseBytes: RESPONSE_BYTE_CEILING,
              signal: init?.signal ?? (isReq ? input.signal : undefined),
            })
          }) as typeof fetch
          deps.hostReachable = {}
          // CapacitorHttp only cancels the JS wait, not the native request,
          // while stock Android/iOS bridges honor `disableRedirects: true`.
          deps.transportCancels = false
          deps.transportManualRedirects = true
        } else {
          deps.hostReachable = {
            direct: false,
            jina: false,
            fxtwitter: false,
            platform: false,
          }
          deps.transportCancels = false
          deps.transportManualRedirects = false
        }
      } else if (isTauri()) {
        const [{ createProxyFetch }, { RESPONSE_BYTE_CEILING }] = await Promise.all([
          import("@/lib/network/proxy-fetch"),
          import("@cognia/web-search/operation-policy"),
        ])
        const base = createProxyFetch()
        // Defense-in-depth: also ask the Rust backend to reject private hosts
        // (mirrors the TS `web_fetch` guard) unless the user opted in, and cap
        // response buffering at the shared Reader ceiling before base64 IPC.
        const blockPrivateHosts = deps.allowPrivateHosts !== true
        deps.fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
          base(input, {
            ...init,
            blockPrivateHosts,
            maxResponseBytes: RESPONSE_BYTE_CEILING,
          })) as typeof fetch
        deps.hostReachable = {}
        deps.transportCancels = true
        deps.transportManualRedirects = true
      }
      // Browser: global fetch and the explicit CORS-limited reachability above.
    } catch {
      // No native fetch bridge — fall back to global fetch.
    }
    return deps
  } catch {
    // No store (CLI host without an override) — web_search returns a clean
    // "no provider configured" error rather than crashing.
    return {}
  }
}

/**
 * Inject a custom resolver. Intended for tests — when set, resolution AND
 * execution short-circuit through the injected object (the historical
 * contract). Production code routes through the unified
 * `invokePluginTool` seam instead. Pass `null` to restore the default.
 */
export function __setPluginToolResolverForTesting(resolver: PluginToolResolver | null): void {
  resolverOverride = resolver
}

/**
 * Dispatch a `plugin_tool_exec` event from the sidecar through the live
 * plugin registry and produce the matching `plugin_tool_response`.
 *
 * Never throws — every failure mode (tool not found, plugin disabled,
 * execute() rejection, manager not initialised) is collapsed onto the
 * `error` field of the response so the sidecar-side promise always
 * resolves and the MCP tool can return a clean error envelope.
 */
export interface PluginToolExecHostDeps {
  /** Host storage bootstrap; the CLI opens its local DB on the first asset read. */
  resolveAttachmentToolDeps?: () => Promise<AttachmentToolDeps> | AttachmentToolDeps
  /** Host-specific web settings (CLI supplies config without a renderer store). */
  resolveWebToolDeps?: () => Promise<WebToolRunDeps> | WebToolRunDeps
  /**
   * Where `working_set` reads and writes. Absent ⇒ the Dexie session row (the
   * desktop). The CLI's sessions are not Dexie rows, so it supplies its own.
   */
  workingSetStore?: WorkingSetStore
}

export async function handlePluginToolExec(
  request: PluginToolExecRequest,
  hostDeps: PluginToolExecHostDeps = {}
): Promise<PluginToolExecResponse> {
  const run = () => runPluginToolExec(request, hostDeps)
  try {
    // Only a turn waits for its tool and may give up its place meanwhile.
    return await (request.outsideTurn
      ? run()
      : getExecutionBroker().waitFor(request.sessionId, run))
  } finally {
    // ADR-0239: an outbound call's authorization covers what it delivers
    // while it runs, and ends when it returns.
    endOutboundToolExecution(request.sessionId, request.toolUseId)
  }
}

/** The call's identity, for the deliveries an outbound tool makes. */
function toolCallAuthorization(request: PluginToolExecRequest) {
  return {
    kind: "tool-call" as const,
    sessionId: request.sessionId,
    toolUseId: request.toolUseId,
  }
}

/** Run a module-contributed tool (ADR-0250 §14 amendment) for this call. */
async function runModuleToolCall(
  tool: DeclaredModuleTool,
  request: PluginToolExecRequest
): Promise<unknown> {
  const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
  return runContributedTool(
    tool,
    request.args,
    bindPersonalOperationOrigin(
      {
        sessionId: request.sessionId,
        toolUseId: request.toolUseId,
        ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
        executionRunId:
          toolCallExecutionRunId(request.sessionId, request.turnId, request.attemptId) ?? "",
        ...(request.abortSignal ? { signal: request.abortSignal } : {}),
        ...(request.sandboxRuntimeRef !== undefined
          ? { sandboxRuntimeRef: request.sandboxRuntimeRef }
          : {}),
        outboundAuthorization: toolCallAuthorization(request),
      },
      {
        sessionId: request.sessionId,
        toolUseId: request.toolUseId,
        scope: personalOperationScope(request.remoteExecutionContext),
      }
    )
  )
}

async function runPluginToolExec(
  request: PluginToolExecRequest,
  hostDeps: PluginToolExecHostDeps
): Promise<PluginToolExecResponse> {
  const baseResponse = {
    type: "plugin_tool_response" as const,
    sessionId: request.sessionId,
    toolUseId: request.toolUseId,
  }
  try {
    request.abortSignal?.throwIfAborted()
    const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
    const { assertPersonalToolEgress } = await import("@/lib/execution/personal-egress")
    const preferredOwner = toolOwnerBeforePlugin(request.name)
    await assertPersonalToolEgress(
      request.name,
      {
        sessionId: request.sessionId,
        executionRunId:
          toolCallExecutionRunId(request.sessionId, request.turnId, request.attemptId) ?? "",
      },
      isHostOwnedReadTool(request.name),
      preferredOwner ? { kind: "host" } : { kind: "unknown" }
    )
    const lease = (await import("@/lib/task-workspace/remote-workflow")).remoteWorkflowSession(
      request.sessionId
    )
    if (lease?.providerId) {
      if (!lease.tools.includes("mcp__cognia-plugin-tools__" + request.name))
        throw new Error("Operation outside the remote workflow lease")
      if (request.name !== "dispatch_agent") {
        const { runWorkspaceTool } = await import("./remote-workflow-tools")
        const result = await runWorkspaceTool(
          lease,
          request.name,
          request.args,
          toolCallExecutionRunId(request.sessionId, request.turnId, request.attemptId),
          request.abortSignal
        )
        return { ...baseResponse, result: assertSafePluginToolResult(result) }
      }
    }
    // ── Module-contributed tools (ADR-0250 §14 amendment) ──────────────────
    // Routed by declared name ahead of every built-in and the plugin
    // registry, so a plugin cannot shadow one; a `precedence: "fallback"`
    // tool waits until the registry has had its turn (below).
    const contributed = findContributedTool(request.name)
    if (contributed && preferredOwner === contributedToolPluginId(contributed.module)) {
      const result = await runModuleToolCall(contributed, request)
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    if (preferredOwner === "cognia-plan") {
      const { runAgentPlanTool } = await import("@/lib/agent/plan/agent-tool-capture")
      const result = await runAgentPlanTool(request)
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    // ── Promoted web built-ins — web_search / web_fetch ────────────────────
    // Resolved BEFORE the plugin registry so the first-class built-in
    // supersedes any duplicate the web-tools plugin still registers. Always
    // available (ungated by pluginTools); host-side because they reuse
    // lib/search + lib/document, which the .mjs sidecar can't import.
    if (isWebBuiltinTool(request.name)) {
      const webDeps = hostDeps.resolveWebToolDeps
        ? await hostDeps.resolveWebToolDeps()
        : await resolveWebToolDeps()
      let authoritySignal: AbortSignal | undefined
      const unsubscribers: Array<() => void> = []
      if (webDeps.activeScope && webDeps.scope !== undefined) {
        const authorityAbort = new AbortController()
        authoritySignal = authorityAbort.signal
        const checkAuthority = () => {
          if (webDeps.activeScope?.() !== webDeps.scope && !authorityAbort.signal.aborted) {
            authorityAbort.abort(new DOMException("Read authority changed", "AbortError"))
          }
        }
        checkAuthority()
        try {
          const [{ subscribeRuntimeTargetContext }, { useSettingsStore }] = await Promise.all([
            import("@/lib/runtime/runtime-target-context"),
            import("@/stores/settings"),
          ])
          unsubscribers.push(subscribeRuntimeTargetContext(checkAuthority))
          if (typeof useSettingsStore.subscribe === "function") {
            unsubscribers.push(useSettingsStore.subscribe(checkAuthority))
          }
        } catch {
          // Headless / CLI hosts without renderer stores still enforce activeScope at stage boundaries.
        }
        // Close any microtask window during the lazy imports above.
        checkAuthority()
      }
      const signals = [request.abortSignal, webDeps.signal, authoritySignal].filter(
        (s): s is AbortSignal => Boolean(s)
      )
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
      const { runPersonalEgressOperation } = await import("@/lib/execution/personal-egress")
      try {
        const result = await runPersonalEgressOperation(
          {
            sessionId: request.sessionId,
            executionRunId: toolCallExecutionRunId(
              request.sessionId,
              request.turnId,
              request.attemptId
            ),
          },
          () => runWebBuiltinTool(request.name, request.args, { ...webDeps, signal }),
          false,
          request.name === "web_search" || request.name.endsWith("__web_search")
        )
        return { ...baseResponse, result: assertSafePluginToolResult(result) }
      } finally {
        for (const unsub of unsubscribers) unsub()
      }
    }
    // ── Independent-session discovery and messaging ──────────────────────
    if (isSessionPeerBuiltinTool(request.name)) {
      const result = await runSessionPeerBuiltinTool(
        request.name,
        request.args,
        await resolveSessionPeerToolDeps(),
        { sessionId: request.sessionId }
      )
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    if (isAttachmentBuiltinTool(request.name)) {
      const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
      const result = await runAttachmentBuiltinTool(
        request.name,
        request.args,
        await (hostDeps.resolveAttachmentToolDeps ?? resolveAttachmentToolDeps)(),
        {
          sessionId: request.sessionId,
          abortSignal: request.abortSignal,
          executionRunId: toolCallExecutionRunId(
            request.sessionId,
            request.turnId,
            request.attemptId
          ),
        }
      )
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    const { isDeliverableBuiltinTool, runDeliverableBuiltinTool } =
      await import("@/lib/execution/deliverable-agent-tool")
    if (isDeliverableBuiltinTool(request.name)) {
      const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
      const result = await runDeliverableBuiltinTool(request.args, {
        sessionId: request.sessionId,
        abortSignal: request.abortSignal,
        executionRunId: toolCallExecutionRunId(
          request.sessionId,
          request.turnId,
          request.attemptId
        ),
      })
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    // Session-owned RLM-style working state. The Host remains authoritative:
    // the sidecar only receives a bounded manifest and every mutation reaches
    // the shared Dexie CAS service through this existing tool round trip.
    if (isWorkingSetTool(request.name)) {
      const result = await runWorkingSetTool(
        request.args,
        { sessionId: request.sessionId },
        hostDeps.workingSetStore
      )
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    // ── Promoted Skill built-in — load a skill's instructions ──────────────
    // Host-routed (reaches the built-in catalog + Dexie custom skills, which
    // the .mjs sidecar can't import). Opt-in via selfInvokeTools.skill.
    if (isSkillBuiltinTool(request.name)) {
      const result = await runSkillBuiltinTool(
        request.name,
        request.args,
        await resolveSkillToolDeps(),
        {
          sessionId: request.sessionId,
          turnId: request.turnId,
          attemptId: request.attemptId,
        }
      )
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    if (!preferredOwner && resolverOverride) {
      // Test seam — execute through the injected resolver directly so
      // suites that stub resolution + execution in one object keep their
      // historical contract. Production never takes this branch.
      const tool = resolverOverride.getTool(request.name)
      if (tool) {
        const { createInvocationProjectAPI } = await import("@/lib/plugin/api/project-api")
        const invocationProject = createInvocationProjectAPI(tool.pluginId, request.sessionId)
        const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
        const context: PluginToolContext = {
          executionRunId:
            toolCallExecutionRunId(request.sessionId, request.turnId, request.attemptId) ?? "",
          sessionId: request.sessionId,
          sandboxRuntimeRef: request.sandboxRuntimeRef,
          config: resolverOverride.getPluginConfig?.(tool.pluginId) ?? {},
          signal: request.abortSignal,
          project: invocationProject.api,
        }
        try {
          const result = await withPluginExecutionContext(tool.pluginId, context, () =>
            tool.execute(request.args, context)
          )
          return {
            ...baseResponse,
            result: assertSafePluginToolResult(result),
          }
        } finally {
          invocationProject.dispose()
        }
      }
    } else if (!preferredOwner) {
      // Production path — resolve the owning plugin by bare tool name,
      // then route through the unified invocation seam so lazy
      // `onTool:` activation, the permission consent gate, and error
      // normalization match every other plugin-tool call site (workflow
      // `action.plugin.invoke`, quick actions).
      const { resolvePluginToolByName, invokePluginTool } =
        await import("@/lib/plugin/core/invoke-plugin-tool")
      const resolved = await resolvePluginToolByName(request.name)
      // A tool the person switched off is not in any agent's list; a turn that
      // still names it (a stale plan, a replay) is refused here too.
      if (resolved && isPluginToolDisabled(resolved.pluginId, request.name)) {
        return {
          ...baseResponse,
          error: `plugin tool ${request.name} is turned off in the settings of ${resolved.pluginId}`,
        }
      }
      if (resolved) {
        // No per-plugin special case here on purpose. A plugin that needs the
        // host's search, page reader or model reaches them through the public
        // API (`ctx.agent.invokeTool` / `ctx.ai`), and the host resolves those
        // per session. Injecting private dependencies for one hard-coded tool
        // name is what made those capabilities available to exactly one plugin.
        const { createInvocationProjectAPI } = await import("@/lib/plugin/api/project-api")
        const invocationProject = createInvocationProjectAPI(resolved.pluginId, request.sessionId)
        // A plugin's delivery cannot name its call; it is matched against the
        // plugin's own running calls instead (ADR-0239).
        beginOutboundToolExecution(
          request.sessionId,
          request.toolUseId,
          `plugin:${resolved.pluginId}`
        )
        try {
          const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
          const executionRunId =
            toolCallExecutionRunId(request.sessionId, request.turnId, request.attemptId) ?? ""
          const { useChatStore } = await import("@/stores/chat/chat-store")
          const session = useChatStore.getState().sessions[request.sessionId]
          // A later queued user message must not take ownership of this tool's output.
          const messageId = request.outsideTurn
            ? undefined
            : (session?.messages.findLast(
                (message) =>
                  message.role === "assistant" &&
                  message.parts.some(
                    (part) =>
                      "toolCallId" in part &&
                      part.toolCallId === (request.planCallId ?? request.toolUseId)
                  )
              )?.id ?? session?.activeTurnMessageId)
          const { result } = await invokePluginTool(
            resolved.pluginId,
            request.name,
            request.args,
            bindPersonalOperationOrigin(
              {
                signal: request.abortSignal,
                executionRunId,
                ...(request.outsideTurn
                  ? { surfaceSessionId: request.sessionId }
                  : {
                      sessionId: request.sessionId,
                      sandboxRuntimeRef: request.sandboxRuntimeRef,
                    }),
                ...(messageId ? { messageId } : {}),
                ...(executionRunId
                  ? {
                      reportProgress: (progress: number) => {
                        if (!Number.isFinite(progress) || request.abortSignal?.aborted) return
                        const percent = Math.max(0, Math.min(100, Math.round(progress)))
                        // Record percentages only. Free-form plugin messages may contain task inputs.
                        void import("@/lib/db/execution-runs")
                          .then(({ runEventJournal, semanticRunEvent }) =>
                            runEventJournal.append(
                              executionRunId,
                              semanticRunEvent("step.progress", {
                                stepId: "tool:" + (request.planCallId ?? request.toolUseId),
                                summary: percent + "%",
                                safeSummary: true,
                                progress: percent,
                              })
                            )
                          )
                          .catch(() => undefined)
                      },
                    }
                  : {}),
                reason: `chat:plugin_tool_exec:${request.name}`,
                project: invocationProject.api,
              },
              {
                sessionId: request.sessionId,
                toolUseId: request.toolUseId,
                scope: personalOperationScope(request.remoteExecutionContext),
              }
            )
          )
          return {
            ...baseResponse,
            result: assertSafePluginToolResult(result),
          }
        } finally {
          invocationProject.dispose()
        }
      }
    }
    // ── Module-contributed fallbacks ───────────────────────────────────
    // A tool a plugin normally registers under the same name, which the
    // registry did not resolve: run the module's own.
    if (contributed && !preferredOwner) {
      const result = await runModuleToolCall(contributed, request)
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    // ── ADR-0026 — built-in skill fallback ────────────────────────────
    // Tool not in the plugin registry — try the built-in skill registry.
    // The sidecar surfaces built-in skill MCP tool names verbatim from
    // `BuiltInSkill.mcpToolName`; we resolve by that field.
    const builtIn = await resolveBuiltInSkillByMcpName(request.name)
    if (builtIn) {
      const { runBuiltInSkill } = await import("@/lib/skills/built-in/dispatcher")
      // Hydrate the IM binding + override row from the session (W2). A bare
      // `{sessionId}` context used to bypass EVERY dispatcher gate (imAccess,
      // per-chat allowlist, HITL) for IM-bound sessions — the ADR-0026 trust
      // model only held on the slash-command path.
      const { resolveBuiltInSkillContext } = await import("@/lib/skills/built-in/context")
      const skillCtx = await resolveBuiltInSkillContext(request.sessionId)
      const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
      const executionRunId =
        toolCallExecutionRunId(request.sessionId, request.turnId, request.attemptId) ?? ""
      const result = await runBuiltInSkill(builtIn.id, request.args, {
        ...skillCtx,
        executionRunId,
        signal: request.abortSignal,
        outboundAuthorization: toolCallAuthorization(request),
      })
      // The dispatcher returns a discriminated union; on `denied` /
      // `pending_hitl` / `error` we surface the structured payload so the
      // model can see the reason. The SDK turns this into a tool result
      // string verbatim — opaque to the model is fine.
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    // ── Wave 1 — ask_user elicitation tool ─────────────────────────────
    // Surfaced by `buildAskUserManifestEntry()`; round-trips through the same
    // `plugin_tool_exec` wire. A turn a conversation channel runs (an IM
    // connector's, ADR-0250 §14 `conversation-channel`) owns its session for
    // the capture's lifetime, and that channel puts the question to the
    // conversation as an interactive card; otherwise the renderer's ask-user
    // dialog answers it. A turn this Host runs for a paired device brings its
    // own `askUser`: the person is at that device. All block until the user
    // answers and return the same formatted result.
    if (request.name === ASK_USER_TOOL_NAME) {
      if (request.askUser) {
        const question = parseAskUserArgs(request.args)
        const answer = await request.askUser(question, request.abortSignal)
        return {
          ...baseResponse,
          result: assertSafePluginToolResult(formatAskUserAnswer(question, answer)),
        }
      }
      const { askUserInConversation } = await import("@/lib/chat/conversation-channel")
      const answered = await askUserInConversation({
        sessionId: request.sessionId,
        toolUseId: request.toolUseId,
        args: request.args,
        // Cooperative cancellation for renderer-hosted calls — combined
        // with the channel turn's own run-lifetime signal.
        ...(request.abortSignal ? { signal: request.abortSignal } : {}),
      })
      if (answered) return { ...baseResponse, result: assertSafePluginToolResult(answered.result) }
      const [{ runAskUser }, { whilePersonAsked }] = await Promise.all([
        import("@/stores/agent/ask-user-store"),
        import("@/lib/automation/ask-person"),
      ])
      const result = await whilePersonAsked(request.sessionId, () =>
        runAskUser(request.args, {
          sessionId: request.sessionId,
          ...(request.toolUseId ? { toolUseId: request.toolUseId } : {}),
          ...(request.abortSignal ? { signal: request.abortSignal } : {}),
        })
      )
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    // ── Nested dispatch — `dispatch_agent` ─────────────────────────────────
    // Surfaced by `buildDispatchAgentManifestEntries` (gated by nesting depth);
    // round-trips through this same wire and executes in the renderer where
    // `dispatchSubagent` lives. Threads depth/cycle/budget via the session's
    // registered dispatch context.
    if (request.name === DISPATCH_AGENT_TOOL_NAME || request.name === TASK_TOOL_NAME) {
      const { runDispatchAgentTool } =
        await import("@/lib/ai/agent/execution/delegation/dispatch-agent-handler")
      const { toolCallExecutionRunId } = await import("@/lib/execution/acting-authority")
      const executionRunId =
        toolCallExecutionRunId(request.sessionId, request.turnId, request.attemptId) ?? ""
      const result = await runDispatchAgentTool({
        sessionId: request.sessionId,
        args: request.args,
        executionRunId,
      })
      return { ...baseResponse, result: assertSafePluginToolResult(result) }
    }
    return { ...baseResponse, error: `plugin tool not found: ${request.name}` }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    return {
      ...baseResponse,
      error: hasNoLeakingPiiDeep(error) ? error : PLUGIN_TOOL_RESULT_PII_ERROR,
    }
  }
}

async function resolveBuiltInSkillByMcpName(
  mcpToolName: string
): Promise<{ id: string } | undefined> {
  try {
    await (await import("@/lib/skills/built-in")).whenBuiltInSkillsRegistered()
    const { getSharedBuiltInSkillRegistry } = await import("@/lib/skills/built-in/registry")
    const reg = getSharedBuiltInSkillRegistry()
    for (const skill of reg.list()) {
      if (skill.mcpToolName === mcpToolName) {
        return { id: skill.id }
      }
    }
    return undefined
  } catch {
    return undefined
  }
}
