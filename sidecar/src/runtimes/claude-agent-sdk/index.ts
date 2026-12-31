import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk"
import type { DispatchParams, RuntimeDeps, RuntimeQuery } from "./runtime-types.ts"
import type { PendingApproval } from "../../policy/permission/approval.ts"
import type { PendingPluginToolCalls } from "../../tools/plugin/proxy.ts"
import type { PendingPluginHooks } from "../../hooks/kernel/types.ts"

import { createToolSessionContext, type ToolSessionContext } from "../../tools/session.ts"
// Anthropic dispatch: thin wrapper around `@anthropic-ai/claude-agent-sdk`'s
// `query()` plus the in-process MCP servers (cognia-tools + a2ui-bridge).
//
// Returns the `Session` shape consumed by `claude-host.mjs`:
//   { q, pushUserMessage, closeInput, pendingApprovals }
//
// Behaviour parity: this module is a straight extraction of what the
// pre-port `startSession` did when no provider field was set. The protocol
// emitted on stdout is unchanged (sdk_session_id / event / permission_request
// / session_ended).

import { query } from "@anthropic-ai/claude-agent-sdk"
import { classifyTurnResult } from "@cognia/agent-config-types/turn-outcome"
import { traceAsyncIterable } from "../../platform/telemetry/index.ts"

import { makeInputStream } from "../../shared/input-stream.ts"

import { createDoomLoopGuard } from "../../policy/doom-loop.ts"
import type { FenceDeniedError } from "../../policy/fence/admission.ts"
import { createStderrLogSink, buildMcpLogEvent } from "../../mcp/client/log.ts"
import { createMcpAutoReconnector } from "../../mcp/client/auto-reconnect.ts"

import { warmPool } from "./warm-pool.ts"

import { buildToolSurface } from "./tool-surface.ts"
import { admitClaudeExtensions, buildAnthropicOptions } from "./options.ts"
import { usesMemorySessionStore } from "./session-store.ts"
import { createPrivateConfigHome } from "./private-config-home.ts"
import { withClaudeHistory } from "./system-prompt.ts"
import { createAnthropicSession } from "./session.ts"
import { createClaudeExtensionReloader } from "./sdk-options.ts"
import { startAnthropicPump } from "./pump.ts"
import { ensureClaudeRuntimePolicyCompatibility } from "./executable.ts"
import { readApprovalTtlMs } from "../../policy/permission/permission-classes.ts"
import {
  createProtectedClaudeQuery,
  createClaudeProcessTracker,
  nestedNamespaceRequested,
  requestNestedNamespaceConsent,
  requiresClaudeCliVersionFloor,
  unattendedRetryPolicy,
} from "./runtime-policy.ts"
export { enforceAnthropicToolSurface } from "./tool-surface.ts"
export { anthropicPluginToolBridgeOptions } from "./plugin-bridge.ts"
export { drainPendingRoundTrips } from "./session.ts"
export function dispatchAnthropic(params: DispatchParams, runtime: RuntimeDeps = {}) {
  const { sessionId, sendOptions, emit, log, hostRpc } = params
  const toolSession = createToolSessionContext({
    sendOptions,
    log,
    hostRpc,
    sessionId,
    // An in-process shell's end, for a host with no job supervisor (the CLI).
    // A host-backed job reports through the supervisor's `jobs://exited`.
    onBackgroundJobSettled: (settlement) =>
      emit({ type: "background_job_settled", sessionId, settlement }),
  })
  try {
    return startAnthropicRuntime(params, runtime, toolSession)
  } catch (error) {
    // No pump runs that would release it.
    toolSession.releaseOutput()
    throw error
  }
}

function startAnthropicRuntime(
  { sessionId, firstPrompt, sendOptions, emit, log, hostRpc, waitForOutput }: DispatchParams,
  runtime: RuntimeDeps,
  toolSession: ToolSessionContext
) {
  const namespaceRequested = nestedNamespaceRequested(sendOptions, runtime.platform)
  const retryPolicy = unattendedRetryPolicy(sendOptions)
  const inputStream = makeInputStream<SDKUserMessage>()
  // MCP server output capture. The Agent SDK forwards the spawned claude-code
  // subprocess's stderr — which carries every stdio MCP server's diagnostic
  // output — through the `stderr` option wired into `options` below. Each line
  // becomes an `mcp_log` event the renderer's MCP log panel renders. Before
  // this the output had no sink ("without stderr access") and was silently lost.
  const mcpStderrSink = createStderrLogSink({
    sessionId,
    emit: (frame) => emit({ ...frame }),
    source: "stderr",
  })
  const pendingApprovals = new Map<string, PendingApproval>()
  /**
   * Plugin tool calls awaiting a `plugin_tool_response` from the renderer.
   * Keyed by `toolUseId`. Drained by `claude-host.mjs` when a response
   * arrives over stdin. See `sidecar/src/tools/plugin/proxy.ts`.
   */
  const pendingPluginToolCalls: PendingPluginToolCalls = new Map()
  // `{ type: "plugin" }` lifecycle-hook handlers round-trip through the renderer
  // the same way plugin tools do; `claude-host.mjs` settles this map from the
  // `plugin_hook_response` frame. See `dispatch/plugin-hook-exec.ts` for why
  // `host_rpc` cannot be used for this.
  const pendingPluginHookCalls: PendingPluginHooks = new Map()

  // Shared with the ai-sdk path's permission gate — see src/policy/doom-loop.ts.
  const doomGuard = createDoomLoopGuard()

  // A Claude Code turn is never a Router + Fusion direct run (ADR-0268 R7): it
  // keeps the SDK's own model fallback and transport retries.
  const sdkFallbackModel = sendOptions.execution?.modelBindings?.fast ?? sendOptions.fallbackModel
  const sdkMaxBudgetUsd = sendOptions.maxBudgetUsd
  /** Late-bound so a fence denial inside a hook can stop the query built below. */
  let interruptForFence = (_error: FenceDeniedError) => {}

  const surface = buildToolSurface({
    sendOptions,
    sessionId,
    emit,
    log,
    toolSession,
    pendingPluginToolCalls,
  })
  const { pluginToolNameAliases } = surface
  const options = buildAnthropicOptions({
    sendOptions,
    sessionId,
    emit,
    log,
    hostRpc,
    mcpStderrSink,
    sdkFallbackModel,
    sdkMaxBudgetUsd,
    toolSession,
    pendingApprovals,
    pendingPluginHookCalls,
    doomGuard,
    onFenceDenied: (error) => interruptForFence(error),
    surface,
    ...(runtime.nativeHookQuery ? { nativeHookQuery: runtime.nativeHookQuery } : {}),
  })
  // An in-memory conversation (`sessionStore.backend: "memory"`): the SDK
  // still writes its local transcript before mirroring, so this query runs on
  // a private config home that the pump removes once the CLI has exited.
  const privateHome = usesMemorySessionStore(sendOptions)
    ? createPrivateConfigHome((options.env ??= {}) as NodeJS.ProcessEnv)
    : undefined
  if (privateHome && options.settingSources?.includes("user")) {
    const message =
      "Incognito: Claude Code runs on a private temporary config home, so its user-level " +
      "settings, memory and skills are not loaded for this conversation."
    log("warn", `[claudeAgentSdk] ${message}`)
    emit({ type: "sdk_option_warning", sessionId, message })
  }
  // Prewarm (ADR-0090 Stage 4): a warm subprocess has already spawned and run
  // its initialize handshake, which is most of the latency before the first
  // token. Claiming one is safe only when every input the handshake baked in
  // matches — `warmFingerprint` is what decides that, and it declines rather
  // than guesses. A miss is an ordinary cold spawn.
  const pool = runtime.pool ?? warmPool({ log })
  const policyInvocation = namespaceRequested || retryPolicy !== undefined
  const verifyCli = policyInvocation || requiresClaudeCliVersionFloor(options)
  const hasExtensions = Boolean(sendOptions.runtimeExtensions?.length)
  const protectedInvocation = verifyCli || hasExtensions
  let drainRuntimePending = (_reason: string) => {}
  const prewarmEnabled =
    !protectedInvocation && sendOptions.claudeAgentSdk?.prewarm?.enabled === true
  const processTracker = createClaudeProcessTracker()
  let waitForProcessExit = () => processTracker.waitForExit()
  let waitForLeaderExit = () => processTracker.waitForLeaderExit()
  const claim = () => (prewarmEnabled ? pool.claim(sendOptions, options) : null)
  const spawnQuery = (claimed: ReturnType<typeof claim>) => {
    // Closing a starting CLI does not retract prompts already on its stdin.
    // Keep input here until initialization settles so Stop/close during the
    // handshake can prevent the first request. The first push follows query
    // creation, so the iterator always has a query by the time it reads it.
    async function* prompts(): AsyncGenerator<SDKUserMessage> {
      let initialized = false
      for await (const message of inputStream.iterable) {
        if (!initialized) {
          try {
            await q.initializationResult?.()
          } catch (error) {
            if (!state.stopCause) throw error
            return
          }
          initialized = true
        }
        if (state.stopCause) return
        yield message
      }
    }
    const q: RuntimeQuery = claimed
      ? claimed.query(prompts())
      : (runtime.query ?? query)({
          prompt: prompts(),
          options: processTracker.options(options),
        })
    if (claimed) {
      void claimed.claimed?.then(
        () => log("info", "Claude SDK prewarm claim confirmed"),
        () => log("warn", "Claude SDK prewarm claim rejected")
      )
      // A custom pool without exit evidence must fail closed.
      waitForProcessExit = () => q.waitForProcessExit?.() ?? new Promise<void>(() => {})
      waitForLeaderExit = () => q.waitForLeaderExit?.() ?? waitForProcessExit()
    }
    return q
  }
  // Consent cannot run inside dispatch's synchronous registration window. The
  // lazy query starts after the host stores this returned session, and neither
  // a warm claim nor any Claude subprocess exists until consent is granted.
  const protectedQuery =
    protectedInvocation || (prewarmEnabled && options.resume)
      ? createProtectedClaudeQuery({
          beforeStart: namespaceRequested
            ? (signal) =>
                requestNestedNamespaceConsent({
                  pendingApprovals,
                  sessionId,
                  emit,
                  signal,
                  ttlMs: readApprovalTtlMs(sendOptions.approvalTtlMs),
                  remoteExecutionContext: sendOptions.remoteExecutionContext,
                })
            : undefined,
          maxWaitMs: retryPolicy?.maxWaitMs,
          abortOnInterrupt: policyInvocation,
          create: async (controller) => {
            if (verifyCli)
              await (runtime.ensurePolicyCompatibility ?? ensureClaudeRuntimePolicyCompatibility)(
                options,
                controller.signal
              )
            if (hasExtensions) await admitClaudeExtensions(options, sendOptions, controller.signal)
            if (controller.signal.aborted) throw controller.signal.reason
            if (policyInvocation) options.abortController = controller
            const prepared = claim()
            if (prepared?.isCurrent) {
              const current = await prepared.isCurrent()
              if (!current || controller.signal.aborted) {
                prepared.close()
                controller.signal.throwIfAborted()
                log("info", "Claude SDK prepared resume discarded")
                return spawnQuery(null)
              }
              log("info", "Claude SDK prepared resume claimed")
            }
            return spawnQuery(prepared)
          },
          onAbort: (reason, code) => {
            if (code) state.stopCause ??= { error: reason, code }
            inputStream.close()
            // The host can be waiting on a wedged interrupt RPC. Abort all local
            // renderer round trips without waiting for that subprocess to answer.
            drainRuntimePending(reason)
          },
        })
      : undefined
  let rawQuery: RuntimeQuery
  try {
    rawQuery = protectedQuery?.q ?? spawnQuery(claim())
  } catch (error) {
    // No pump will run to release it: the SDK refused the query outright.
    void privateHome?.release().catch(() => {})
    throw error
  }
  // Warm the NEXT subprocess of this shape. Deliberately after the claim and
  // fire-and-forget: the options are only fully known at send time, so a pool
  // entry can only ever be built from a previous send just like this one.
  if (prewarmEnabled && !options.resume) {
    void pool.prewarm(sendOptions, options).then((declined) => {
      if (declined) {
        log("warn", `prewarm skipped: ${declined}`)
        emit({ type: "sdk_option_warning", sessionId, message: `Prewarm skipped: ${declined}` })
      } else log("info", "Claude SDK prewarm ready")
    })
  }
  const q = traceAsyncIterable(
    "gen_ai.invoke_agent",
    sendOptions.traceparent,
    {
      "gen_ai.system": "anthropic",
      "gen_ai.request.model": sendOptions.model ?? "unknown",
      "cognia.session.id": sessionId,
    },
    rawQuery,
    // Repatriate the span to the renderer over the same event channel the
    // stream already uses, so a default install with no OTLP collector still
    // records what the sidecar did instead of leaving a hole in the waterfall.
    {
      emit: (frame) => emit({ ...frame }),
      sessionId,
      operationName: "invoke_agent",
      providerName: "anthropic",
    }
  )

  interruptForFence = (error) => {
    log("warn", error.code)
    state.stopCause ??= { error: error.message, code: error.code }
    drainRuntimePending(error.code)
    void Promise.resolve()
      .then(() => q.interrupt())
      .catch((err) => log("warn", `worker fence interrupt failed: ${err?.message ?? err}`))
  }

  // First-connection self-healing: the SDK's `system/init` event reports each
  // MCP server's connect status; a server that failed its FIRST connect (cold
  // npx install, waking remote endpoint) is auto-reconnected once instead of
  // staying failed until the user finds the reconnect button. `needs-auth`
  // servers are left alone (reconnecting can't mint a token).
  const mcpAutoReconnect = createMcpAutoReconnector({
    reconnect: (name) => q.reconnectMcpServer!(name),
    log,
    emitMcpLog: ({ level, message, server, source }) =>
      emit({ ...buildMcpLogEvent({ sessionId, ts: Date.now(), level, message, server, source }) }),
  })

  const { session, state } = createAnthropicSession({
    q,
    inputStream,
    doomGuard,
    sessionId,
    emit,
    pendingApprovals,
    pendingPluginToolCalls,
    pendingPluginHookCalls,
    sendOptions,
    finishRuntime: protectedQuery?.finish,
  })
  drainRuntimePending = (reason) => session.drainPending(reason)
  session.pushUserMessage(withClaudeHistory(firstPrompt, sendOptions))
  let loadedPlugins: readonly { path: string; name?: string; source?: string }[] | undefined
  let resumable: string | undefined
  startAnthropicPump({
    sessionId,
    waitForOutput,
    sendOptions,
    emit: (frame) => {
      if (frame.type === "event" && frame.event && typeof frame.event === "object") {
        const event = frame.event as Record<string, unknown>
        if (event.type === "system" && event.subtype === "init") {
          loadedPlugins =
            Array.isArray(event.plugins) &&
            event.plugins.every((plugin) => plugin && typeof plugin.path === "string")
              ? event.plugins
              : undefined
        }
      }
      if (prewarmEnabled && sendOptions.toolSurface === "none") {
        if (frame.type === "session_ended" && !frame.error && !frame.interrupted) {
          const result = frame.result as Record<string, unknown> | undefined
          if (
            typeof result?.session_id === "string" &&
            classifyTurnResult(result).kind === "completed"
          )
            resumable = result.session_id
        }
        // Prepare only after the previous CLI has closed its transcript.
        if (frame.type === "turn_settled" && !frame.backgroundProcessesRunning && resumable) {
          void pool
            .prewarm(
              { ...sendOptions, resumeSessionId: resumable },
              { ...options, resume: resumable }
            )
            .then((reason) =>
              log(
                "info",
                reason ? `Claude SDK resume skipped: ${reason}` : "Claude SDK resume ready"
              )
            )
        }
      }
      emit(frame)
    },
    log,
    q,
    mcpAutoReconnect,
    pluginToolNameAliases,
    session,
    state,
    mcpStderrSink,
    toolSession,
    waitForProcessExit: () => waitForProcessExit(),
    waitForLeaderExit: () => waitForLeaderExit(),
    ...(privateHome ? { releaseRuntimeFiles: privateHome.release } : {}),
  })
  return Object.assign(session, {
    reloadExtensions: createClaudeExtensionReloader(q, sendOptions, () => loadedPlugins),
  })
}
