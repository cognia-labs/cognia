/**
 * Unified plugin-tool invocation seam.
 *
 * Every host-side caller that wants to execute a plugin-registered tool —
 * the sidecar `plugin_tool_exec` IPC path (`lib/plugin/bridge/agent-tool-dispatch.ts`),
 * the `action.plugin.invoke` workflow node (`lib/workflow/nodes/built-ins.ts`),
 * and future surfaces (quick actions, agent team) — goes through
 * {@link invokePluginTool} so resolution, lazy activation, permission
 * consent, AbortSignal threading, and error normalization behave
 * identically everywhere.
 *
 * Behavior:
 *  - Resolves the tool through the live plugin manager registry (the same
 *    registry `ctx.agent.registerTool()` writes into).
 *  - If the owning plugin is not enabled and `autoActivate` is on
 *    (default), fires the `onTool:<name>` activation event so plugins that
 *    declared lazy activation light up exactly like they do for the chat
 *    agent (`manager.handleActivationEvent` is idempotent and skips
 *    enabled plugins).
 *  - Gates execution on the plugin's manifest-declared permissions: tiers
 *    `confirm`/`forbid` route through `checkWithConsent` (consent overlay /
 *    audit), the historical `silent` default executes without prompting.
 *  - Threads `AbortSignal` into `PluginToolContext.signal`.
 *  - Never executes a tool whose registry entry belongs to a different
 *    plugin than the caller named (ownership check).
 *
 * All failures throw a typed {@link PluginToolInvocationError}; callers
 * that need a never-throws contract (IPC) catch and collapse it.
 */

import { copyPersonalOperation } from "@/lib/execution/personal-operation"
import { withPluginExecutionContext, withPluginContentDispatch } from "./invocation-identity"
import { captureInvocationRoot, openInvocationRoot } from "./invocation-root"
import { resolvePluginRuntimeConfig } from "./config-references"
import { allowsOcrToolCall } from "@/lib/claude/ocr-tool-gate"
import type {
  PluginPermission,
  PluginResilienceConfig,
  PluginTool,
  PluginToolContext,
  PluginProjectAPI,
} from "@cognia/plugin-contract/types/plugin/index"
import { remoteWorkflowSession } from "@/lib/task-workspace/remote-workflow"
import { TimeoutError } from "@cognia/primitives"
import { SandboxRuntimeError } from "@cognia/plugin-sdk/api/sandbox"

import { ensureBootCapability, getBootProfile } from "@/lib/boot/capabilities"
import {
  capturePluginRuntimeOwner,
  getPluginRuntimeAccountId,
} from "@/lib/plugin/security/account-runtime-gate"
import { unlessAborted } from "@/lib/utils/abort"
import { breakerKey, getOrCreateBreaker } from "@/lib/plugin/resilience/breaker-registry"
import { resolveResilienceConfig } from "@/lib/plugin/resilience/config"
import { classifyResilienceError, isRetryableKind } from "@/lib/plugin/resilience/error-classify"
import { CircuitOpenError, runResilient } from "@/lib/plugin/resilience/run-resilient"
import { dispatchAround, dispatchTransform } from "@/lib/plugin/interceptors"
import { recordPluginTelemetry } from "@/lib/plugin/telemetry/recorder"
import { nanoid } from "nanoid"

/** The value `tool.call.prepare` transforms. */
export interface ToolCallPrepareValue {
  pluginId: string
  toolName: string
  args: Record<string, unknown>
  sessionId?: string
}

export type InvokePluginToolErrorCode =
  | "plugin-not-found"
  | "plugin-disabled"
  | "tool-not-found"
  | "permission-denied"
  | "aborted"
  | "circuit-open"
  | "timeout"
  | "execution-failed"

export class PluginToolInvocationError extends Error {
  readonly code: InvokePluginToolErrorCode
  readonly pluginId: string
  readonly toolName: string
  /**
   * Whether the caller may make the call again. A tool that ran may have
   * written something, so only one its author declared `retryable` repeats
   * after a passing failure. An open breaker refused the call before it ran.
   */
  readonly retryable: boolean

  constructor(
    code: InvokePluginToolErrorCode,
    pluginId: string,
    toolName: string,
    message: string,
    options?: { cause?: unknown; retryable?: boolean }
  ) {
    super(message, options)
    this.name = "PluginToolInvocationError"
    this.code = code
    this.pluginId = pluginId
    this.toolName = toolName
    this.retryable = options?.retryable ?? code === "circuit-open"
  }
}

export interface InvokePluginToolOptions {
  /** Exact Host-correlated execution identity, independent of model arguments. */
  executionRunId?: string
  /** Host-created invocation-bound API; not derived from tool/model arguments. */
  project?: PluginProjectAPI
  /** Abort signal threaded into `PluginToolContext.signal`. */
  signal?: AbortSignal
  /** Chat/workflow session id surfaced to the tool. Requires a turn that runs. */
  sessionId?: string
  /**
   * The conversation whose panel makes the call, for a click outside of any
   * turn. The call works in that conversation's directory and claims none of its
   * runtime placement, so the caller checks that the conversation runs here.
   */
  surfaceSessionId?: string
  /** Host-owned reporter for the exact calling turn. */
  reportProgress?: PluginToolContext["reportProgress"]
  /** Message id surfaced to the tool. */
  messageId?: string
  /** Immutable sandbox placement binding surfaced to the tool. */
  sandboxRuntimeRef?: string
  /**
   * Directory the call works in, for a Host caller bound to a workspace rather
   * than a conversation; `null` when that workspace has no folder. Without it
   * the seam resolves one (`invocation-root.ts`).
   */
  workspaceRoot?: string | null
  /**
   * Attempt `onTool:<name>` lazy activation when the plugin is not
   * enabled. Defaults to `true` (mirrors the chat agent's behavior).
   */
  autoActivate?: boolean
  /** Reason string shown in the consent overlay / audit log. */
  reason?: string
  /** Calling plugin id when invoked cross-plugin via `ctx.agent.invokeDependencyTool`. */
  callerPluginId?: string
  /**
   * The caller repeats a failed call by its own policy, so the seam makes one
   * attempt and reports through `retryable` whether another is allowed.
   */
  callerRetries?: boolean
}

export interface InvokePluginToolResult {
  result: unknown
  pluginId: string
  toolName: string
}

/**
 * Narrow views of the three singletons the seam touches. Kept structural
 * so tests can inject plain objects without constructing the real
 * manager/guard/broker (which throw or hit Dexie in jsdom).
 */
export interface InvokePluginToolDeps {
  getManager: () => {
    getPlugin: (pluginId: string) =>
      | {
          status: string
          source?: import("@cognia/plugin-contract/types/plugin/index").PluginSource
          config?: Record<string, unknown>
          manifest: { permissions?: PluginPermission[]; resilience?: PluginResilienceConfig }
        }
      | undefined
    getRegistry: () => { getTool: (name: string) => PluginTool | undefined }
    handleActivationEvent: (
      event: `onTool:${string}`,
      options?: { initiatorPluginId?: string; targetPluginId?: string }
    ) => Promise<void>
    isPluginActivating?: (pluginId: string) => boolean
    /** Refresh the plugin's idle-suspend clock on tool use (optional so test
     * fixtures may omit it). */
    recordPluginToolUse?: (pluginId: string) => void
  }
  getGuard: () => {
    check?: (pluginId: string, permission: PluginPermission) => boolean
    getTier: (pluginId: string, permission: PluginPermission) => "silent" | "confirm" | "forbid"
    checkWithConsent: (
      pluginId: string,
      permission: PluginPermission,
      broker: {
        request: (req: {
          pluginId: string
          permission: PluginPermission
          reason?: string
        }) => Promise<boolean>
      },
      options?: { reason?: string; context?: string; signal?: AbortSignal }
    ) => Promise<boolean>
  }
  getBroker: () => {
    request: (req: {
      pluginId: string
      permission: PluginPermission
      reason?: string
    }) => Promise<boolean>
  }
  resolveSandboxRuntimeRef: (sessionId: string) => string | undefined
}

let depsOverride: InvokePluginToolDeps | null = null

/**
 * Inject custom deps. Test-only — mirrors
 * `__setPluginToolResolverForTesting` in `lib/plugin/bridge/agent-tool-dispatch.ts`.
 * Pass `null` to restore the dynamic-import defaults.
 */
export function __setInvokePluginToolDepsForTesting(deps: InvokePluginToolDeps | null): void {
  depsOverride = deps
}

/**
 * Default deps — lazy dynamic imports so the module graph doesn't drag
 * the plugin manager / permission guard into bundles that only need the
 * error type or option interfaces (same rationale as the IPC handler).
 */
async function defaultDeps(): Promise<InvokePluginToolDeps> {
  const [
    { getPluginManager },
    { getPermissionGuard },
    { getPluginConsentBroker },
    { sandboxSessionRuntime },
  ] = await Promise.all([
    import("@/lib/plugin/core/manager"),
    import("@/lib/plugin/security/permission-guard"),
    import("@/lib/plugin/security/consent-broker"),
    import("@/lib/sandbox/session-runtime"),
  ])
  return {
    getManager: () => getPluginManager(),
    // Pass the singleton getters through directly — no wrapper lambdas.
    getGuard: getPermissionGuard,
    getBroker: getPluginConsentBroker,
    resolveSandboxRuntimeRef: (sessionId) =>
      sandboxSessionRuntime.toolPlacementForSession(sessionId),
  }
}

/**
 * Resolve a plugin tool by its bare name (the only identifier the sidecar
 * wire carries). Returns the owning plugin id, or `undefined` when no
 * plugin registered the name or the manager isn't initialised. Reads the
 * same deps (and test override) as {@link invokePluginTool} so callers
 * that stub one stub both.
 */
export async function resolvePluginToolByName(
  toolName: string
): Promise<{ pluginId: string } | undefined> {
  const deps = depsOverride ?? (await defaultDeps())
  try {
    const tool = deps.getManager().getRegistry().getTool(toolName)
    return tool ? { pluginId: tool.pluginId } : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether the tool's author declared that running it again does no harm. False
 * for a tool that is not registered, as after a restart before its plugin is up.
 */
export async function isPluginToolRepeatable(pluginId: string, toolName: string): Promise<boolean> {
  const deps = depsOverride ?? (await defaultDeps())
  try {
    const manager = deps.getManager()
    const registry = manager.getRegistry()
    const tool = [registry.getTool(toolName), registry.getTool(`${pluginId}:${toolName}`)].find(
      (candidate) => candidate?.pluginId === pluginId
    )
    const manifest = manager.getPlugin(pluginId)?.manifest
    return Boolean(tool && manifest && resolveResilienceConfig(manifest, tool.definition).retryable)
  } catch {
    return false
  }
}

/** Map an execution failure to the seam's typed error (never an abort). */
function executionFailure(
  err: unknown,
  pluginId: string,
  toolName: string,
  declaredRetryable: boolean
) {
  if (err instanceof PluginToolInvocationError) return err
  const retryable = declaredRetryable && isRetryableKind(classifyResilienceError(err))
  if (err instanceof CircuitOpenError) {
    return new PluginToolInvocationError(
      "circuit-open",
      pluginId,
      toolName,
      `circuit breaker open for ${pluginId}/${toolName} — too many recent failures`,
      { cause: err }
    )
  }
  if (err instanceof TimeoutError) {
    return new PluginToolInvocationError("timeout", pluginId, toolName, err.message, {
      cause: err,
      retryable,
    })
  }
  return new PluginToolInvocationError(
    "execution-failed",
    pluginId,
    toolName,
    err instanceof Error ? err.message : String(err),
    { cause: err, retryable }
  )
}

// Only the bundled workflow implementation has this audited mapping. Its
// manifest is an installation ceiling. Unknown tools retain the full gate.
function workflowToolPermissions(name: string): PluginPermission[] | undefined {
  switch (name) {
    case "wf_read_graph":
    case "wf_read_node":
    case "wf_read_selection":
    case "wf_get_validation_errors":
    case "wf_get_last_run":
    case "wf_list_node_kinds":
    case "wf_describe_node_kind":
    case "wf_list_workflows":
    case "wf_explain_validation":
    case "wf_explain_last_run":
    case "wf_list_templates":
      return ["workflow:read"]
    case "wf_list_characters":
    case "wf_list_twins":
    case "wf_list_teams":
    case "wf_list_skills":
    case "wf_list_connectors":
    case "wf_list_mcp_servers":
    case "wf_list_plugins":
      return ["database:read"]
    case "wf_propose_batch":
    case "wf_apply_template":
    case "wf_add_node":
    case "wf_remove_node":
    case "wf_configure_node":
    case "wf_connect_edge":
    case "wf_disconnect_edge":
    case "wf_group_nodes":
    case "wf_auto_layout":
    case "wf_batch_apply":
    case "wf_focus_viewport":
    case "wf_select_nodes":
      return ["workflow:read", "canvas:write"]
    case "wf_run_workflow":
    case "wf_run_from_step":
    case "wf_cancel_run":
    case "wf_run_workflow_typed":
    case "wf_emit_workflow_event":
      return ["workflow:read", "canvas:run"]
    case "wf_run_workflow_by_name":
    case "wf_subscribe_workflow_fanout":
      return ["workflow:read", "session:read", "connectors:send"]
  }
}

function monotonicNow(): number {
  return globalThis.performance?.now() ?? Date.now()
}

/**
 * Report one execution to plugin telemetry (the Data tab). Measures the
 * execution only — consent prompts and lazy activation happen before
 * `startedAt` — and is not called for a cancelled run, which neither
 * succeeded nor failed.
 */
function recordToolExecution(
  pluginId: string,
  toolName: string,
  startedAt: number,
  errorCode?: InvokePluginToolErrorCode
): void {
  recordPluginTelemetry({
    pluginId,
    channel: "tool",
    name: toolName,
    durationMs: Math.max(0, monotonicNow() - startedAt),
    ok: errorCode === undefined,
    ...(errorCode ? { errorCode } : {}),
  })
}

function abortedError(pluginId: string, toolName: string, cause?: unknown) {
  return new PluginToolInvocationError(
    "aborted",
    pluginId,
    toolName,
    `plugin tool invocation aborted: ${pluginId}/${toolName}`,
    { cause }
  )
}

/**
 * Execute `toolName` registered by `pluginId` with `args`.
 *
 * @throws {PluginToolInvocationError} on every failure mode — see
 * {@link InvokePluginToolErrorCode} for the taxonomy.
 */
export async function invokePluginTool(
  pluginId: string,
  toolName: string,
  args: Record<string, unknown>,
  options: InvokePluginToolOptions = {}
): Promise<InvokePluginToolResult> {
  if (options.signal?.aborted) throw abortedError(pluginId, toolName, options.signal.reason)
  const owner = capturePluginRuntimeOwner({
    requireTarget: typeof window !== "undefined" || getBootProfile() === "main",
  })
  try {
    owner.signal.throwIfAborted()
    // Bind before lazy activation/interceptors too: plugin registration must not
    // turn a tool's auth read into an outside-run owner read.
    const result = await withPluginExecutionContext(pluginId, options, () =>
      invokeBoundPluginTool(pluginId, toolName, args, options, owner.signal)
    )
    owner.signal.throwIfAborted()
    return result
  } catch (error) {
    if (owner.signal.aborted || options.signal?.aborted) {
      throw abortedError(pluginId, toolName, owner.signal.reason ?? options.signal?.reason)
    }
    throw error
  } finally {
    owner.dispose()
  }
}

async function invokeBoundPluginTool(
  pluginId: string,
  toolName: string,
  args: Record<string, unknown>,
  options: InvokePluginToolOptions,
  owner: AbortSignal
): Promise<InvokePluginToolResult> {
  const signal = options.signal ? AbortSignal.any([owner, options.signal]) : owner
  const waitsForRuntime =
    getBootProfile() === "main" ||
    (typeof window !== "undefined" && getPluginRuntimeAccountId() !== null)
  // A plugin's activation can itself call a tool before the shared startup completes.
  if (waitsForRuntime && !options.callerPluginId) {
    await unlessAborted(ensureBootCapability("plugin-runtime"), signal)
  }

  const deps = depsOverride ?? (await defaultDeps())
  signal.throwIfAborted()
  // Before activation and consent: both can outlast a project switch.
  const invocationRoot = captureInvocationRoot(options)

  let manager: ReturnType<InvokePluginToolDeps["getManager"]>
  try {
    manager = deps.getManager()
  } catch (err) {
    // Manager not yet initialised (early renderer boot, headless test).
    throw new PluginToolInvocationError(
      "plugin-not-found",
      pluginId,
      toolName,
      `plugin manager unavailable while invoking ${pluginId}/${toolName}`,
      { cause: err }
    )
  }

  let plugin = manager.getPlugin(pluginId)
  if (!plugin) {
    throw new PluginToolInvocationError(
      "plugin-not-found",
      pluginId,
      toolName,
      `plugin ${pluginId} not found`
    )
  }

  // ── Lazy activation ────────────────────────────────────────────────────
  // Mirror the chat agent: a disabled plugin that declared an
  // `onTool:`-style activation event gets enabled on demand. The manager
  // skips enabled plugins and guards in-flight activations, so calling
  // unconditionally is safe + idempotent.
  if (
    (plugin.status !== "enabled" || manager.isPluginActivating?.(pluginId)) &&
    options.autoActivate !== false
  ) {
    await manager.handleActivationEvent(`onTool:${toolName}`, {
      targetPluginId: pluginId,
      initiatorPluginId: options.callerPluginId,
    })
    signal.throwIfAborted()
    plugin = manager.getPlugin(pluginId) ?? plugin
  }
  if (plugin.status !== "enabled") {
    throw new PluginToolInvocationError(
      "plugin-disabled",
      pluginId,
      toolName,
      `plugin ${pluginId} is not enabled (status: ${plugin.status})`
    )
  }

  // Refresh the idle-suspend clock: a plugin driven purely by agent tools must
  // not be suspended out from under an active run (the slash-command handler
  // does the same on command invocation).
  manager.recordPluginToolUse?.(pluginId)

  let tool = manager.getRegistry().getTool(toolName)
  if (tool?.pluginId !== pluginId) {
    // What a manifest or a Python module declares is registered under the
    // plugin's id. A manifest that names such a tool (`startTool`,
    // `activateTool`) writes the name as it was declared.
    const qualified = `${pluginId}:${toolName}`
    const declared = manager.getRegistry().getTool(qualified)
    if (declared) {
      tool = declared
      toolName = qualified
    }
  }
  // Ownership check: a caller naming plugin A must not execute plugin B's
  // tool just because the bare name matched in the shared registry.
  if (!tool || tool.pluginId !== pluginId) {
    throw new PluginToolInvocationError(
      "tool-not-found",
      pluginId,
      toolName,
      `plugin ${pluginId} has no registered tool '${toolName}'`
    )
  }

  // ── Argument preparation (`tool.call.prepare`, ADR-0189) ───────────────
  // Runs BEFORE the consent gate on purpose. A plugin that normalizes or
  // narrows arguments must do so where the gate — and the reason string the
  // user is shown — still sees the FINAL arguments; rewriting them afterwards
  // would mean the approval was taken against something other than what ran.
  // `toolName` and `pluginId` are invariant: a transform may reshape what a
  // call says, never redirect it to a different tool or owner.
  const operationId = `plugin-tool:${pluginId}:${toolName}:${nanoid(8)}`
  const { value: prepared } = await dispatchTransform<ToolCallPrepareValue>(
    "tool.call.prepare",
    { pluginId, toolName, args, sessionId: options.sessionId },
    {
      operationId,
      credentialContext: options,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      signal,
      invariantFields: ["pluginId", "toolName"],
    }
  )
  const effectiveArgs = prepared.args
  const { assertPersonalToolEgress, runPersonalEgressOperation } =
    await import("@/lib/execution/personal-egress")
  // These bundled tools terminate at the Host's per-command sandbox boundary.
  // A marketplace plugin reusing the id/name receives no such exemption.
  const { sandboxSessionRuntime } = await import("@/lib/sandbox/session-runtime")
  const actualSandboxRef = options.sessionId
    ? deps.resolveSandboxRuntimeRef(options.sessionId)
    : options.sandboxRuntimeRef
  const networkOffPort =
    plugin.source === "builtin" &&
    pluginId === "cognia-sandboxed-tools" &&
    ["sandbox_bash", "sandbox_edit", "sandbox_write", "sandbox_text_editor"].includes(toolName) &&
    (toolName !== "sandbox_bash" ||
      Boolean(actualSandboxRef && sandboxSessionRuntime.enforcesNetworkOff(actualSandboxRef)))
  if (!networkOffPort)
    await assertPersonalToolEgress(toolName, options, false, {
      kind: "plugin",
      pluginId,
      toolId: toolName,
    })

  // ── Permission consent gate ────────────────────────────────────────────
  const guard = deps.getGuard()
  const broker = deps.getBroker()
  const declared = plugin.manifest.permissions ?? []
  const scope =
    plugin.source === "builtin" && pluginId === "cognia-workflow-ai"
      ? workflowToolPermissions(toolName)
      : undefined
  const workspace =
    pluginId === "cognia-workflow-ai" ? remoteWorkflowSession(options.sessionId) : undefined
  const proposal = toolName === "wf_propose_batch" || toolName === "wf_apply_template"
  // Provider-backed workspaces are served by the Host, never by a tool registry entry.
  // Proposals live in a private review queue and cannot apply canvas edits.
  if (
    workspace &&
    (workspace.providerId ||
      !scope ||
      options.callerPluginId ||
      (toolName !== "wf_read_graph" && !(proposal && workspace.propose)))
  ) {
    throw new PluginToolInvocationError(
      "permission-denied",
      pluginId,
      toolName,
      "Operation outside the remote workflow lease"
    )
  }
  const permissions: PluginPermission[] | undefined =
    workspace && proposal ? ["workflow:read"] : scope
  const required = permissions
    ? [...new Set([...permissions, ...(tool.definition.requiredPermissions ?? [])])]
    : declared
  if (scope && required.some((permission) => !declared.includes(permission))) {
    throw new PluginToolInvocationError(
      "permission-denied",
      pluginId,
      toolName,
      "Workflow tool requires an undeclared permission"
    )
  }

  // Dual-principal cross-plugin gate: when another plugin invokes this
  // tool through `invokeDependencyTool`, the caller must independently hold
  // the tool's required permissions (falling back to the target plugin's
  // manifest permissions when a tool does not declare a narrower subset).
  if (options.callerPluginId && options.callerPluginId !== pluginId) {
    const caller = deps.getManager().getPlugin(options.callerPluginId)
    const callerRequired = scope ? required : (tool.definition.requiredPermissions ?? declared)
    for (const permission of callerRequired) {
      const callerHas = guard.check
        ? guard.check(options.callerPluginId, permission)
        : (caller?.manifest.permissions ?? []).includes(permission)
      if (!callerHas) {
        throw new PluginToolInvocationError(
          "permission-denied",
          pluginId,
          toolName,
          `calling plugin ${options.callerPluginId} lacks required permission "${permission}" to invoke ${pluginId}/${toolName}`
        )
      }
      const callerTier = guard.getTier(options.callerPluginId, permission)
      if (callerTier === "silent") continue
      const allowed = await guard.checkWithConsent(options.callerPluginId, permission, broker, {
        reason: options.reason,
        signal,
        context: `invokeDependencyTool:${pluginId}/${toolName}`,
      })
      if (!allowed) {
        throw new PluginToolInvocationError(
          "permission-denied",
          pluginId,
          toolName,
          `permission ${permission} denied for calling plugin ${options.callerPluginId}`
        )
      }
    }
  }

  for (const permission of required) {
    const tier = guard.getTier(pluginId, permission)
    if (scope && guard.check && !guard.check(pluginId, permission)) {
      throw new PluginToolInvocationError(
        "permission-denied",
        pluginId,
        toolName,
        `Workflow tool lacks ${permission}`
      )
    }
    if (tier === "silent") continue
    const allowed = await guard.checkWithConsent(pluginId, permission, broker, {
      reason: options.reason,
      signal,
      context: `invokePluginTool:${toolName}`,
    })
    if (!allowed) {
      throw new PluginToolInvocationError(
        "permission-denied",
        pluginId,
        toolName,
        `permission ${permission} denied for plugin ${pluginId}`
      )
    }
  }

  signal.throwIfAborted()

  // A session id makes the runtime registry authoritative. Do not trust a
  // caller-carried ref here: it may name a retired generation (or the host
  // sentinel) after a workspace rebind. Explicit refs remain supported only
  // for deliberately sessionless workflow/external invocations.
  const sandboxRuntimeRef = options.sessionId
    ? deps.resolveSandboxRuntimeRef(options.sessionId)
    : options.sandboxRuntimeRef
  if (options.sessionId && !sandboxRuntimeRef) {
    throw new SandboxRuntimeError(
      "placement-unavailable",
      `The sandbox runtime for session "${options.sessionId}" is missing or released; the plugin tool was not run.`
    )
  }

  const context: Omit<PluginToolContext, "config"> = copyPersonalOperation(options, {
    invocationId: operationId,
    executionRunId: options.executionRunId,
    sessionId: options.sessionId,
    messageId: options.messageId,
    ...(options.reportProgress ? { reportProgress: options.reportProgress } : {}),
    sandboxRuntimeRef,
    signal,
    ...(options.project ? { project: options.project } : {}),
  })

  // ── Resilience: timeout + retry + per-plugin circuit breaker ───────────
  // The permission gate above runs exactly once, OUTSIDE the retry loop, so
  // consent is never re-prompted on a retry. Only `tool.execute` is wrapped.
  const cfg = resolveResilienceConfig(plugin.manifest, tool.definition)
  const key = breakerKey(pluginId, cfg.breakerScope === "plugin" ? "*" : toolName)
  const breaker = getOrCreateBreaker(key, {
    failureThreshold: cfg.breaker.failureThreshold,
    cooldownMs: cfg.breaker.cooldownMs,
    successThreshold: cfg.breaker.successThreshold,
  })

  const closeInvocationRoot = openInvocationRoot(operationId, invocationRoot, options)
  const startedAt = monotonicNow()
  try {
    // ── The execution, wrapped (`tool.execute`, ADR-0189) ────────────────
    // `fail-closed`: an around interceptor that dies must not leave the tool
    // running unwrapped, because the reason to wrap a tool execution is almost
    // always to constrain or record it. The resilience envelope (timeout,
    // retry, breaker) stays INSIDE the wrapper so an interceptor observes one
    // logical execution rather than each retry attempt, and so a retry cannot
    // re-enter the interceptor chain.
    const { result } = await withPluginExecutionContext(pluginId, context, () =>
      dispatchAround<Record<string, unknown>, unknown>(
        "tool.execute",
        effectiveArgs,
        async (finalArgs) => {
          if (!(await allowsOcrToolCall(pluginId, toolName, finalArgs, options.sessionId))) {
            throw new PluginToolInvocationError(
              "permission-denied",
              pluginId,
              toolName,
              "This conversation does not allow the requested OCR or screen access."
            )
          }
          return runResilient(
            async (attemptSignal) => {
              if (!networkOffPort)
                await assertPersonalToolEgress(toolName, options, false, {
                  kind: "plugin",
                  pluginId,
                  toolId: toolName,
                })
              return runPersonalEgressOperation(
                options,
                (operation) => {
                  const bound = copyPersonalOperation(operation, { ...context })
                  return withPluginContentDispatch(
                    pluginId,
                    bound,
                    () => {
                      // Preparation, consent and retries may outlive a privacy
                      // setting change. Read the live config at each handoff.
                      const current = manager.getPlugin(pluginId)
                      if (current?.status !== "enabled") {
                        throw new PluginToolInvocationError(
                          current ? "plugin-disabled" : "plugin-not-found",
                          pluginId,
                          toolName,
                          `plugin ${pluginId} is no longer enabled`
                        )
                      }
                      const invoke = () => {
                        attemptSignal.throwIfAborted()
                        return tool.execute(finalArgs, {
                          ...bound,
                          config: resolvePluginRuntimeConfig(
                            pluginId,
                            current.manifest,
                            current.config
                          ),
                          signal: attemptSignal,
                        })
                      }
                      if (!workspace) return invoke()
                      return import("@/lib/plugin/api/workflow-author-api").then(
                        ({ withRemoteWorkflowEditor }) =>
                          withRemoteWorkflowEditor(
                            workspace,
                            options.executionRunId,
                            finalArgs.workflowId,
                            proposal,
                            attemptSignal,
                            // Reading the graph crossed an await. Re-enter the original
                            // Host dispatch so the registered callback inherits its own run.
                            () => {
                              const active = manager.getPlugin(pluginId)
                              if (
                                active?.status !== "enabled" ||
                                active.source !== "builtin" ||
                                manager.getRegistry().getTool(toolName) !== tool ||
                                required.some((p) => !guard.check?.(pluginId, p)) ||
                                !options.sessionId ||
                                deps.resolveSandboxRuntimeRef(options.sessionId) !==
                                  sandboxRuntimeRef
                              ) {
                                throw new PluginToolInvocationError(
                                  "permission-denied",
                                  pluginId,
                                  toolName,
                                  "Remote workflow access changed during graph read"
                                )
                              }
                              return withPluginExecutionContext(pluginId, bound, invoke)
                            }
                          )
                      )
                    },
                    attemptSignal
                  )
                },
                false,
                networkOffPort
              )
            },
            {
              timeoutMs: cfg.timeoutMs,
              maxRetries: options.callerRetries ? 0 : cfg.maxRetries,
              retryable: cfg.retryable,
              breaker,
              label: `${pluginId}/${toolName}`,
              signal,
            }
          )
        },
        {
          operationId,
          credentialContext: options,
          ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          signal,
        }
      )
    )
    owner.throwIfAborted()
    recordToolExecution(pluginId, toolName, startedAt)
    return { result, pluginId, toolName }
  } catch (err) {
    if (signal.aborted) throw err
    const failure = executionFailure(err, pluginId, toolName, cfg.retryable)
    recordToolExecution(pluginId, toolName, startedAt, failure.code)
    throw failure
  } finally {
    closeInvocationRoot()
  }
}
