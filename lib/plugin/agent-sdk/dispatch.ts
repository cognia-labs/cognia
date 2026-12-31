/**
 * Plugin Agent SDK — programmatic subagent / team dispatch (Package C).
 *
 * - `dispatchSubagent` runs a single, named subagent on a prompt by mapping its
 *   definition onto the executor (`executeAgent`). Subagents have no
 *   direct-invoke entry point in the host (the model normally dispatches them
 *   via the Task tool), so this maps {prompt, model, tools, maxTurns} onto a
 *   one-shot tool-enabled run — faithful "run THIS subagent" semantics.
 * - `dispatchSubagentAsChildRun` is `dispatchSubagent` as a child run
 *   (ADR-0252 §3): the plugin API, the managed IDE broker and the external
 *   bridge start subagents through it, so each run has its `executionRuns`
 *   row. `dispatch_agent` launches its own (`lib/ai/agent/execution/delegation/dispatch-run.ts`)
 *   and calls `dispatchSubagent` as its engine.
 * - `runTeam` runs an Agent Team headlessly as a `squad` child run through
 *   `launchChildRun`, which starts it through the one Squad launch seam.
 *   Accepts an existing team id or an ad-hoc team config.
 *
 * Permission-agnostic (gating lives in `context.ts` behind `agent:dispatch`).
 * Lazy-imports the heavy team/executor runtimes so this module stays cheap to
 * load and unit-testable.
 */

import { bindPersonalEgressOptions } from "@/lib/execution/personal-egress"
import { observeActingAuthority, snapshotActingAuthority } from "@/lib/execution/acting-authority"
import { normalizeAgentModelRoleOverrides } from "@cognia/agent-contracts/external-agent"
import { mergeModelRoleLayers } from "@/lib/ai/agent/external/config/model-plan"
import type { AgentTeam } from "@cognia/plugin-contract/types/agent/agent-team"
import type { PluginSubagentDef } from "@cognia/plugin-contract/types/plugin/plugin-subagent"
import { normalizeCogniaModelBinding } from "@cognia/plugin-contract/types/agent/external-agent"
import type {
  PluginDispatchSubagentOptions,
  PluginRunTeamOptions,
  PluginRunTeamResult,
  PluginSubagentDispatchResult,
  PluginSubagentRun,
  PluginSubagentDispatchRejection,
} from "@cognia/plugin-contract/types/plugin/plugin-agent-sdk"
import { assertNoLeakingPiiDeep } from "@/lib/plugin/api/plugin-pii-gate"
import { fireAgentHook, type AgentHookContext } from "@/lib/ai/agent/external/agent-hooks"
import { composeSubagentSystemPrompt } from "@/lib/agent/prompts/subagent-frame"
import {
  dispatchResultOutcome,
  envelopeForBudgetExhausted,
  envelopeForRejection,
  normalizeDispatchBudgetResult,
} from "@/lib/ai/agent/execution/delegation/dispatch-error"
import type { SpanSurface } from "@cognia/plugin-contract/types/agent-trace/span"
import { isTerminalRunStatus } from "@cognia/plugin-contract/types/execution/run"
import type { SessionSshWorkspaceBinding } from "@cognia/plugin-contract/types/execution-context"

/** Generate a run id (app code — Date.now/randomUUID are allowed here). */
function newRunId(): string {
  try {
    return crypto.randomUUID()
  } catch {
    return `run-${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  }
}

/** Build a refused-dispatch result (never thrown — the model reads `text`). */
function rejectionResult(
  runId: string,
  rejection: PluginSubagentDispatchRejection
): PluginSubagentDispatchResult {
  return {
    text: rejection.message,
    channel: "text",
    toolsAvailable: false,
    finishReason: "rejected",
    runId,
    rejection,
    errorEnvelope: envelopeForRejection(rejection),
    ...(rejection.reason === "max-depth" ? { depthExhausted: true } : {}),
  }
}

/** The external agent a dispatch runs on, when it runs on one. */
export interface SubagentExternalTarget {
  /** The preset (`options.externalAgentId` wins over `def.externalPresetId`). */
  presetId: string
  /** The def's exact-config pin, when the dispatch runs the def's own preset. */
  configId?: string
}

function externalTargetOf(
  def: PluginSubagentDef,
  options: Pick<PluginDispatchSubagentOptions, "externalAgentId">
): SubagentExternalTarget | undefined {
  const presetId = options.externalAgentId ?? def.externalPresetId
  if (!presetId) return undefined
  // The def's exact-config pin rides along only while the dispatch runs the
  // def's own preset: a caller overriding the preset has asked for a different
  // runtime, and the pin names a config of the old one.
  const configId =
    def.externalPresetId && presetId === def.externalPresetId
      ? def.externalAgentConfigId
      : undefined
  return { presetId, ...(configId ? { configId } : {}) }
}

/** A projected id is valid only for the owner that won registration. Both the
 * permission check and execution must resolve the same definition. */
async function registeredSubagent(id: string) {
  const { getSubagentEntry } = await import("@/lib/plugin/registries/subagent-registry")
  const separator = id.indexOf(":")
  if (separator > 0) {
    const local = getSubagentEntry(id.slice(separator + 1))
    if (local?.pluginId === id.slice(0, separator)) return local
  }
  const exact = getSubagentEntry(id)
  if (separator > 0 && exact?.pluginId && exact.pluginId !== id.slice(0, separator))
    return undefined
  return exact
}

/**
 * Where a dispatch of `idOrDef` would run: an external agent, or `undefined`
 * for an in-process subagent (or an id that names no registered subagent —
 * `dispatchSubagent` itself reports that).
 *
 * The same resolution `dispatchSubagent` routes by, exported so a plugin
 * caller can be held to `agent:dispatch-external` before an external process
 * starts (ADR-0216 decision 3): spawning an outside coding agent through a
 * subagent def must not be a way around the permission that gates
 * `ctx.agent.runExternalAgent`.
 */
export async function resolveSubagentExternalTarget(
  idOrDef: string | PluginSubagentDef,
  options: Pick<PluginDispatchSubagentOptions, "externalAgentId"> = {}
): Promise<SubagentExternalTarget | undefined> {
  let def: PluginSubagentDef | undefined
  if (typeof idOrDef === "string") {
    def = (await registeredSubagent(idOrDef))?.entry
  } else {
    def = idOrDef
  }
  if (!def) return options.externalAgentId ? { presetId: options.externalAgentId } : undefined
  return externalTargetOf(def, options)
}

/**
 * The options the host dispatches with: a plugin's, plus what only the host may
 * name. Kept off the plugin contract, because no plugin argument may set it.
 */
export interface HostDispatchSubagentOptions extends PluginDispatchSubagentOptions {
  /**
   * The lightweight SSH workspace the dispatching conversation works in
   * (ADR-0082 D1.2). The child works in the same folder, with no local file or
   * shell tools; a child that would run on an external agent is refused. The
   * host derives it from the conversation the run belongs to.
   */
  _remoteWorkspace?: SessionSshWorkspaceBinding
  /** The conversation whose tool call waits for this run, `null` for a background one. */
  _calledFrom?: string | null
}

/**
 * Dispatch a built-in/plugin subagent on a prompt. `idOrDef` resolves a
 * registered subagent by id, or accepts an inline definition.
 */
export async function dispatchSubagent(
  idOrDef: string | PluginSubagentDef,
  prompt: string,
  options: HostDispatchSubagentOptions = {}
): Promise<PluginSubagentDispatchResult> {
  if (typeof prompt !== "string" || !prompt) {
    throw new Error("dispatchSubagent requires a non-empty prompt")
  }

  const runId = options._runId ?? newRunId()
  const authoritySnapshot = options._actingAuthority
    ? Promise.resolve(options._actingAuthority)
    : options._approvalRoute?.parentSessionId
      ? snapshotActingAuthority(options._approvalRoute.parentSessionId)
      : Promise.resolve(undefined)

  let def: PluginSubagentDef | undefined
  let thisId: string
  if (typeof idOrDef === "string") {
    const [registered, { resolvePluginSubagentPrompt }] = await Promise.all([
      registeredSubagent(idOrDef),
      import("@/lib/prompts/plugin-subagent-prompts"),
    ])
    if (!registered) {
      throw new Error(`dispatchSubagent: subagent "${idOrDef}" is not registered`)
    }
    // The registry holds the plugin's own text; a Prompt Center override of it
    // applies on this rail as on the projected ones.
    def = {
      ...registered.entry,
      prompt: resolvePluginSubagentPrompt(registered.pluginId, registered.entry),
    }
    thisId = idOrDef
  } else {
    def = idOrDef
    thisId = idOrDef.id
  }

  // This rail starts a separate top-level session. Native subagent context
  // policies cannot be applied to it; reject before hooks, credentials or spend.
  if (def.contextPolicy?.compactAtTokens !== undefined) {
    const { AgentCapabilityError } = await import("@/lib/ai/agent/execution/agent-execution-handle")
    throw new AgentCapabilityError("subagents.auto-compaction", "dispatchSubagent")
  }

  const pluginId = thisId.includes(":") ? thisId.slice(0, thisId.indexOf(":")) : "<builtin>"
  assertNoLeakingPiiDeep(pluginId, "plugin.agent.dispatchSubagent", [prompt, def.prompt])

  // ── Policy guards (fail-closed; the enum can drift within a session) ──────
  // `disabled` defs and settings-level dispatch-rule denials are refused even
  // when a stale tool schema still advertises the id.
  if (def.disabled) {
    return rejectionResult(runId, {
      reason: "policy",
      message: `Dispatch refused — subagent "${thisId}" is disabled.`,
    })
  }
  const policyCheck = await isDispatchAllowedByPolicy(thisId)
  if (!policyCheck.allowed) {
    return rejectionResult(runId, {
      reason: "policy",
      message:
        policyCheck.reason === "unavailable"
          ? `Dispatch refused — dispatch policy settings could not be loaded for subagent "${thisId}" (${policyCheck.error ?? "settings unavailable"}).`
          : `Dispatch refused — subagent "${thisId}" is denied by the dispatch policy.`,
    })
  }

  // ── Nesting guards ─────────────────────────────────────────────────────────
  // Cycle: this subagent is already an ancestor on the dispatch chain (A→B→A).
  const parentChain = options._parentChain ?? []
  if (parentChain.includes(thisId)) {
    return rejectionResult(runId, {
      reason: "cycle",
      message: `Dispatch refused — "${thisId}" is already on the dispatch chain (${[
        ...parentChain,
        thisId,
      ].join(" → ")}). Cycles are not allowed.`,
    })
  }
  // Depth: the child would run at parentDepth + 1; refuse beyond the cap.
  const childDepth = (options._depth ?? 0) + 1
  if (typeof options._maxDepth === "number" && childDepth > options._maxDepth) {
    return rejectionResult(runId, {
      reason: "max-depth",
      message: `Dispatch refused — max nesting depth (${options._maxDepth}) reached.`,
      attemptedDepth: childDepth,
    })
  }
  const deadlineMs = options._deadlineMs
  const timeoutMs = typeof deadlineMs === "number" ? deadlineMs - Date.now() : undefined
  // Zero disables capture's wall-clock timer, so an elapsed explicit deadline
  // must be refused rather than becoming an unlimited run.
  if (timeoutMs !== undefined && timeoutMs <= 0) {
    const message = "Dispatch incomplete: the configured execution deadline has already expired."
    return {
      text: message,
      channel: "text",
      toolsAvailable: false,
      finishReason: "error",
      runId,
      errorEnvelope: envelopeForBudgetExhausted(message),
    }
  }

  // Thread A2: route to an external CLI agent when the def (or options) names a
  void authoritySnapshot
    .then((seen) => {
      if (seen) return observeActingAuthority(seen.runId, seen.revision, "child-launch")
    })
    .catch(() => undefined)
  // preset. External agents run their own loop and do not nest back in, so the
  // depth/budget threading stops here.
  const externalTarget = externalTargetOf(def, options)
  const externalPresetId = externalTarget?.presetId
  const externalAgentConfigId = externalTarget?.configId
  // A child of a conversation in a remote folder (ADR-0082 D1.2) works in that
  // folder. An external agent cannot: it is a process on this desktop with
  // its own file and shell tools, so the dispatch is refused, never run here.
  if (externalPresetId && options._remoteWorkspace) {
    const { getRuntimeTranslator } = await import("@/lib/i18n/runtime-translator")
    const t = await getRuntimeTranslator("terminal.sshWorkspace.children")
    return rejectionResult(runId, {
      reason: "policy",
      message: t("externalSubagentRefused", { subagent: def.name ?? thisId }),
    })
  }
  const cogniaModel = normalizeCogniaModelBinding(
    options.cogniaModel === undefined ? def.cogniaModel : options.cogniaModel
  )
  if (cogniaModel && !externalPresetId) {
    throw new Error("A Cognia gateway model binding requires an external subagent preset")
  }

  // Lifecycle hooks: a cognia-dispatched subagent runs as its OWN top-level
  // session, so the SDK never emits `SubagentStart` / `SubagentStop` for it —
  // only SDK-Task-dispatched agents get those. Without synthesizing them here a
  // user's `SubagentStart` hook fires for some subagents and silently not for
  // the ones cognia itself dispatches. Both routes, the built-in executor and
  // an external CLI agent, are bracketed once the dispatch is admitted, and
  // every way out of the run, a throw included, reports `SubagentStop`.
  // Observational and best-effort: a broken hook bridge must never fail a
  // dispatch.
  const hookCtx: AgentHookContext = {
    agentId: thisId,
    agentKind: "subagent",
    agentRef: thisId,
    // The parent chat session when the host's dispatch_agent routed approvals
    // there; otherwise the child's own run id, so the event is still correlated.
    sessionId: options._approvalRoute?.parentSessionId ?? runId,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  }
  const subagentHookPayload = {
    agent_type: thisId,
    agent_id: runId,
    ...(def.name ? { agent_name: def.name } : {}),
  }
  const subagentStopped = (success: boolean) =>
    void fireAgentHook("SubagentStop", hookCtx, {
      payload: { ...subagentHookPayload, success },
    })
  const stoppedByThrow = (error: unknown): never => {
    subagentStopped(false)
    throw error
  }
  void fireAgentHook("SubagentStart", hookCtx, { payload: subagentHookPayload })

  if (externalPresetId) {
    const ext = await runExternalSubagent(externalPresetId, externalAgentConfigId, prompt, def, {
      ...options,
      cogniaModel,
    }).catch(stoppedByThrow)
    subagentStopped(ext.finishReason !== "error")
    return { ...ext, runId }
  }

  // Effective depth cap for the CHILD's own dispatch context: app cap narrowed
  // by the def's per-agent override. A child may itself nest only when opted in.
  const effectiveMaxDepth =
    typeof def.maxDepth === "number" && typeof options._maxDepth === "number"
      ? Math.min(def.maxDepth, options._maxDepth)
      : (def.maxDepth ?? options._maxDepth)
  const childChain = [...parentChain, thisId]

  // ADR-0090: the unified authority resolves the child's frozen spec
  // (surface "plugin") behind the resolver flag; legacy executeAgent otherwise.
  const { executeAgentTurnFromRenderer } =
    await import("@/lib/ai/agent/execution/agent-execution-service").catch(stoppedByThrow)
  const result = await executeAgentTurnFromRenderer(
    prompt,
    {
      // An explicit empty list is a deny-all declaration. Force the executor's
      // top-level tool switch off as well because downstream option synthesis
      // intentionally omits empty allowlists.
      toolsEnabled: def.tools?.length === 0 ? false : (options.toolsEnabled ?? true),
      // Every run dispatched here is a subagent. Without a dispatchContext (leaf,
      // allowNesting unset) build-options must WITHHOLD dispatch_agent — including
      // the plan-mode force-offer — instead of treating the child as top-level.
      isDispatchedSubagent: true,
      ...(options._sessionId ? { sessionId: options._sessionId } : {}),
      // The definition's prompt is the child's identity. Frame it with the
      // environment and the dispatched-subagent contract (shared with the CLI
      // runner) so the child knows its cwd, the date, and that only its final
      // message reaches the dispatcher.
      systemPrompt: composeSubagentSystemPrompt(def.prompt, {
        ...(options.cwd && !options._remoteWorkspace ? { cwd: options.cwd } : {}),
        now: Date.now(),
        canDelegate:
          def.allowNesting === true &&
          (typeof effectiveMaxDepth !== "number" || childDepth < effectiveMaxDepth),
      }),
      ...(def.model ? { model: def.model } : {}),
      // Cross-provider subagent: route the run to the def's provider (with its own
      // credentials) instead of the dispatching session's provider.
      ...(def.provider ? { provider: def.provider } : {}),
      ...(def.tools !== undefined ? { allowedTools: def.tools } : {}),
      // The definition's own deny list and reasoning effort ride to the
      // executor (the CLI runner honours both, so the two shells agree).
      ...(def.disallowedTools && def.disallowedTools.length > 0
        ? { disallowedTools: [...def.disallowedTools] }
        : {}),
      ...(def.mcpServerIds !== undefined ? { mcpServerIds: [...def.mcpServerIds] } : {}),
      ...((def.skillIds ?? def.skills) !== undefined
        ? { skillIds: [...(def.skillIds ?? def.skills ?? [])] }
        : {}),
      ...(def.effort ? { effort: def.effort } : {}),
      // Parent ceiling: clamp THIS child's resolved tool surface against the
      // dispatching agent's ceiling (fail-closed). The child's own dispatchContext
      // below is for its grandchildren; this is the ceiling that bounds the child.
      ...(options._permissionCeiling ? { permissionCeiling: options._permissionCeiling } : {}),
      ...(options._knowledgeAccess ? { knowledgeAccess: options._knowledgeAccess } : {}),
      ...(typeof def.maxTurns === "number" ? { maxSteps: def.maxTurns } : {}),
      // The child works where its parent works: a remote folder replaces the
      // local directory, and its session carries the folder's binding.
      ...(options._remoteWorkspace
        ? { remoteWorkspace: options._remoteWorkspace }
        : options.cwd
          ? { cwd: options.cwd }
          : {}),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
      // Live progress: stream the child's tool-call/result events into the
      // subagent runtime store so its card updates while the run is in flight.
      ...(options._onEvent ? { onEvent: options._onEvent } : {}),
      // Managed/headless projections have no Cognia chat pane to own approval
      // requests. Thread their correlated responder into the canonical
      // executor permission seam instead of creating a second tool gate.
      ...(options._canUseTool ? { canUseTool: options._canUseTool } : {}),
      // Permission-ask routing: surface the child's asks in the PARENT chat
      // session (instead of the legacy silent auto-deny against the unopened
      // ephemeral session).
      ...(options._approvalRoute ? { approvalRoute: options._approvalRoute } : {}),
      ...(options._calledFrom !== undefined ? { calledFrom: options._calledFrom } : {}),
      // Only thread a dispatch context when this child is allowed to nest — that
      // is what re-exposes `dispatch_agent` to it (gated by depth in build-options).
      ...(def.allowNesting && typeof effectiveMaxDepth === "number"
        ? {
            dispatchContext: {
              depth: childDepth,
              maxDepth: effectiveMaxDepth,
              parentChain: childChain,
              selfRunId: runId,
              ...(typeof deadlineMs === "number" ? { deadlineMs } : {}),
            },
          }
        : {}),
    },
    {
      surface: "plugin",
      ...(options._runId
        ? {
            identity: {
              runId: `execution:job:${runId}`,
              ...(options._sessionId ? { sessionId: options._sessionId } : {}),
            },
          }
        : {}),
    }
  ).catch(stoppedByThrow)

  // Only host-managed runs have a journal row that dispatch_agent can resume.
  const outcome = normalizeDispatchBudgetResult({
    ...result,
    ...(options._runId ? { runId } : {}),
  })
  subagentStopped(outcome.finishReason !== "error")

  // ADR-0090: classify this dispatch's delegation mode at RUNTIME
  // (not just in the editor preview). The parent baseline and the child spec
  // implied by the def resolve through the same authority; a def that pins a
  // different provider/runtime is an orchestrated child by construction —
  // native delegation can never smuggle a route/provider/credential change.
  let delegation:
    import("@/lib/ai/agent/execution/delegation-mode").DelegationModeDecision | undefined
  if (result.runtime) {
    try {
      const [{ decideDelegationMode }, { resolveAgentExecutionSpec }, { getAgentExecutionFlags }] =
        await Promise.all([
          import("@/lib/ai/agent/execution/delegation-mode"),
          import("@/lib/ai/agent/execution/resolve-agent-execution-spec"),
          import("@/lib/ai/agent/execution/feature-flags"),
        ])
      const [{ isTauri }, { isHeadlessHost }] = await Promise.all([
        import("@/lib/tauri"),
        import("@/lib/platform/detect"),
      ])
      const base = {
        surface: "plugin" as const,
        environment: { isTauri: isTauri(), isHeadlessHost: isHeadlessHost() },
        flags: getAgentExecutionFlags(),
      }
      const parent = resolveAgentExecutionSpec({ ...base, legacy: { toolsEnabled: true } }).spec
      const child = resolveAgentExecutionSpec({
        ...base,
        legacy: { toolsEnabled: true, providerId: def.provider },
      }).spec
      delegation = decideDelegationMode(parent, child)
    } catch {
      // Classification is observability — never fail a finished dispatch.
    }
  }

  return {
    text: outcome.text,
    channel: result.channel,
    toolsAvailable: result.toolsAvailable,
    runId,
    ...(outcome.finishReason ? { finishReason: outcome.finishReason } : {}),
    ...(outcome.errorEnvelope ? { errorEnvelope: outcome.errorEnvelope } : {}),
    ...(result.usage ? { usage: result.usage } : {}),
    ...(result.runtime ? { runtime: result.runtime } : {}),
    ...(result.routeKind ? { routeKind: result.routeKind } : {}),
    ...(result.degradedReason ? { degradedReason: result.degradedReason } : {}),
    ...(delegation
      ? { delegationMode: delegation.mode, delegationReasons: delegation.reasons }
      : {}),
  }
}

/**
 * Settings-level dispatch policy over the projected subagent id.
 * Fail-closed: an unreadable settings store refuses dispatch rather than
 * bypassing configured deny rules. An existing store with no `subagentRules`
 * configured remains allowed.
 */
async function isDispatchAllowedByPolicy(
  subagentId: string
): Promise<
  { allowed: true } | { allowed: false; reason: "denied" | "unavailable"; error?: string }
> {
  try {
    const [{ getSettings }, { isSubagentDispatchAllowed }] = await Promise.all([
      import("@/lib/db/settings"),
      import("@/lib/ai/agent/execution/delegation/subagent-dispatch-policy"),
    ])
    const settings = await getSettings()
    return isSubagentDispatchAllowed(settings?.agentPermissions?.subagentRules, subagentId)
      ? { allowed: true }
      : { allowed: false, reason: "denied" }
  } catch (err) {
    return {
      allowed: false,
      reason: "unavailable",
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Resolve (reuse or spawn) an external CLI agent from a preset and run one
 * prompt through it (Thread A2). A pinned config (`externalAgentConfigId`) runs
 * exactly that config and throws `ExternalAgentBindingError` when it cannot,
 * never borrowing a sibling config; a bare preset reuses a live config in the
 * shared order (`lib/ai/agent/external/config/agent-binding.ts`) or spawns one.
 * Throws on unknown preset or a failure result.
 */
async function runExternalSubagent(
  presetId: string,
  externalAgentConfigId: string | undefined,
  prompt: string,
  def: PluginSubagentDef,
  options: PluginDispatchSubagentOptions
): Promise<PluginSubagentDispatchResult> {
  const [
    { getExternalAgentManager },
    { createAgentFromPreset },
    { supportsExternalAgents },
    { resolveExternalAgentForBinding },
  ] = await Promise.all([
    import("@/lib/ai/agent/external/manager"),
    import("@/lib/ai/agent/external/config/presets"),
    import("@/lib/ai/agent/external/agent-transport"),
    import("@/lib/agent/external-agent-binding"),
  ])

  // External CLIs only run on the desktop / headless host — never in the browser
  // shell. Fail loudly with an actionable message instead of an opaque spawn
  // error deep inside the manager.
  if (!supportsExternalAgents()) {
    throw new Error(
      `dispatchSubagent: external agent "${presetId}" requires the Cognia desktop app (external CLI agents don't run in the browser shell).`
    )
  }

  const manager = getExternalAgentManager()
  const cogniaModel = options.cogniaModel
  const resolution = await resolveExternalAgentForBinding({
    presetId,
    ...(externalAgentConfigId ? { configId: externalAgentConfigId } : {}),
  })
  const pinned = resolution.kind === "pinned"
  let agentId: string
  if (resolution.agentId) {
    agentId = resolution.agentId
  } else {
    const config = createAgentFromPreset(presetId)
    if (!config) {
      throw new Error(
        `dispatchSubagent: external preset "${presetId}" is not registered — enable the plugin that contributes it, or use a built-in preset.`
      )
    }
    await manager.addAgent(config, { connect: !cogniaModel })
    agentId = config.id
  }

  // Clamp the child's tool surface, denied tools, and MCP servers against the
  // dispatching agent's permission ceiling (fail-closed, F04/F05). Per-call
  // `toolsEnabled: false` or an empty `def.tools: []` turns into a hard
  // deny-all ceiling (`allowedTools: []`, `mcpServers: []`) enforced at the
  // engine edge via `enforceExternalPermissionCeiling`.
  const toolsDisabled = options.toolsEnabled === false || def.tools?.length === 0
  let mcpServers: import("@cognia/plugin-contract/types/agent/external-agent").AcpMcpServerConfig[] =
    []
  let subagentToolHost:
    import("@/lib/ai/agent/external/session/renderer-tool-host").RendererToolHost | undefined
  if (!toolsDisabled && def.mcpServerIds && def.mcpServerIds.length > 0) {
    const [
      { resolveAcpMcpServers, resolveProxyableMcpServerMap },
      { buildDeclaredCapabilityProfile },
    ] = await Promise.all([
      import("@/lib/ai/agent/external/runtimes/acp/resolve-acp-mcp-servers"),
      import("@/lib/ai/agent/external/capability/capability-profile"),
    ])
    const agentConfig = manager.getAgent?.(agentId)?.config
    const profile =
      manager.getAgentCapabilityProfile?.(agentId) ??
      (agentConfig ? buildDeclaredCapabilityProfile({ protocol: agentConfig.protocol }) : undefined)
    const mcpLevel = profile?.effective.mcp.level
    const ceilingDisallowed = [
      ...(def.disallowedTools ?? []),
      ...(options._permissionCeiling?.disallowedTools ?? []),
    ]
    if (mcpLevel === "native" || mcpLevel === "equivalent") {
      const proxyable = await resolveProxyableMcpServerMap(def.mcpServerIds)
      const serverNames = Object.keys(proxyable.servers)
      const extraDisallowed = ceilingDisallowed.filter((tool) =>
        serverNames.some((name) => tool === `mcp__${name}` || tool.startsWith(`mcp__${name}__`))
      )
      const combinedDisallowed = [
        ...new Set([...(proxyable.restrictions.disallowedTools ?? []), ...extraDisallowed]),
      ]
      const needsProxy =
        (proxyable.hasRestrictions || extraDisallowed.length > 0) && serverNames.length > 0
      if (needsProxy) {
        const { createRendererToolHost } =
          await import("@/lib/ai/agent/external/session/renderer-tool-host")
        const host = createRendererToolHost(
          options._sessionId ?? `subagent:${options._runId ?? agentId}`
        )
        try {
          const started = await host.start({
            agentId,
            sendOptions: {
              ...(options.cwd ? { cwd: options.cwd } : {}),
              mcpServers: proxyable.servers,
              ...(combinedDisallowed.length > 0 ? { disallowedTools: combinedDisallowed } : {}),
              ...(proxyable.restrictions.disallowedMcpToolPatterns
                ? {
                    disallowedMcpToolPatterns: proxyable.restrictions
                      .disallowedMcpToolPatterns as Record<string, string[]>,
                  }
                : {}),
              ...(proxyable.restrictions.toolPermissionRules
                ? {
                    toolPermissionRules: proxyable.restrictions.toolPermissionRules.filter(
                      (rule): rule is { tool: string; decision: "ask" | "deny" } =>
                        "decision" in rule && (rule.decision === "ask" || rule.decision === "deny")
                    ),
                  }
                : {}),
            },
            signal: options.abortSignal,
            ...(options._canUseTool
              ? {
                  onPermissionRequest: async (request, signal) => {
                    const decision = await options._canUseTool!(
                      request.toolName,
                      (request.input ?? {}) as Record<string, unknown>,
                      { signal }
                    )
                    return decision.behavior === "allow"
                      ? { decision: "allow" as const }
                      : { decision: "deny" as const, message: decision.message }
                  },
                }
              : {}),
          })
          subagentToolHost = host
          mcpServers = [...(started.proxiedMcpServers ?? [])]
        } catch (err) {
          await host.close().catch(() => undefined)
          throw err
        }
      } else {
        mcpServers = await resolveAcpMcpServers(def.mcpServerIds)
      }
    } else {
      mcpServers = await resolveAcpMcpServers(def.mcpServerIds)
    }
  }

  let result: import("@cognia/plugin-contract/types/agent/external-agent").ExternalAgentResult
  let merged!: import("@cognia/plugin-contract/types/agent/permission-ceiling").AgentPermissionCeiling
  try {
    const { deriveExternalSessionPermission } =
      await import("@/lib/ai/agent/external/policy/permission-cascade")
    const childAllowedTools = options.toolsEnabled === false ? [] : def.tools
    const ceilingMcpServers: NonNullable<
      import("@cognia/plugin-contract/types/agent/permission-ceiling").AgentPermissionCeiling["mcpServers"]
    > = mcpServers.map((server) => ({ ...server }))
    const childCeiling: import("@cognia/plugin-contract/types/agent/permission-ceiling").AgentPermissionCeiling =
      {
        ...(childAllowedTools !== undefined ? { allowedTools: childAllowedTools } : {}),
        ...(def.disallowedTools?.length ? { disallowedTools: def.disallowedTools } : {}),
        ...(toolsDisabled
          ? { mcpServers: [] }
          : def.mcpServerIds !== undefined
            ? { mcpServers: ceilingMcpServers }
            : {}),
      }
    merged = deriveExternalSessionPermission(options._permissionCeiling ?? {}, childCeiling)
    if (merged.mcpServers !== undefined) {
      const allowedMcpNames = new Set(merged.mcpServers.map((server) => server.name))
      mcpServers = mcpServers.filter((server) => allowedMcpNames.has(server.name))
    }
    const hasPermissionCeiling = Object.keys(merged).length > 0
    const remainingTimeoutMs =
      typeof options._deadlineMs === "number"
        ? Math.max(1, options._deadlineMs - Date.now())
        : undefined

    // Live progress: translate the external protocol stream into the same
    // CaptureStreamEvent shape the subagent runtime store already renders, so an
    // external subagent lights up `SubagentPart`'s live progress like a built-in.
    const { pipeExternalEventsToCapture } =
      await import("@/lib/ai/agent/external/session/external-event-progress")
    const onEvent = options._onEvent ? pipeExternalEventsToCapture(options._onEvent) : undefined

    // An always-on Host starts the subagent in its project's runtime
    // environment (ADR-0224); a refusal stops it before it starts.
    const { placeDispatchedAgent } = await import("@/lib/sandbox/host-agent-placement")
    const parentCeiling = options._sessionId
      ? (
          await import("@/lib/ai/agent/execution/delegation/dispatch-context-registry")
        ).getResolvedPermissionCeiling(options._sessionId)
      : undefined
    await placeDispatchedAgent(agentId, options.cwd, manager, {
      ...(parentCeiling?.projectId ? { projectId: parentCeiling.projectId } : {}),
      ...(parentCeiling?.environment ? { environment: parentCeiling.environment } : {}),
      ...(options.cwd ? { projectPath: options.cwd } : {}),
    })

    const effectiveBinding =
      cogniaModel === undefined && pinned
        ? manager.getAgent(agentId)?.config.cogniaModel
        : cogniaModel
    const modelRoles = effectiveBinding
      ? mergeModelRoleLayers(
          normalizeAgentModelRoleOverrides(options.modelRoles) ?? undefined,
          normalizeAgentModelRoleOverrides(def.modelRoles) ?? undefined
        )
      : undefined
    result = await manager.execute(
      agentId,
      prompt,
      bindPersonalEgressOptions(
        {
          // A preset names an executable, not another saved agent's model/account.
          // A pinned config IS the saved agent, so without an explicit override its
          // own gateway binding (or native mode) applies.
          ...(cogniaModel !== undefined ? { cogniaModel } : pinned ? {} : { cogniaModel: null }),
          ...(modelRoles ? { modelRoles } : {}),
          ...(def.prompt ? { systemPrompt: def.prompt } : {}),
          // Honor the subagent's declared model on the external CLI too (the sidecar
          // path already threads `def.model`). Best-effort per the manager.
          ...(def.model ? { model: def.model } : {}),
          ...(merged.permissionMode ? { permissionMode: merged.permissionMode } : {}),
          ...(merged.allowedTools !== undefined ? { allowedTools: merged.allowedTools } : {}),
          ...(hasPermissionCeiling ? { permissionCeiling: merged } : {}),
          ...(typeof def.maxTurns === "number"
            ? { maxSteps: def.maxTurns, maxTurnsCeiling: def.maxTurns }
            : {}),
          ...(def.effort ? { reasoningEffort: def.effort } : {}),
          ...(remainingTimeoutMs !== undefined ? { timeout: remainingTimeoutMs } : {}),
          ...(mcpServers.length > 0 ? { context: { custom: { mcpServers } } } : {}),
          ...(options.cwd ? { workingDirectory: options.cwd } : {}),
          ...(options.abortSignal ? { signal: options.abortSignal } : {}),
          ...(onEvent ? { onEvent } : {}),
          ...(options._canUseTool
            ? {
                onPermissionRequest: async (
                  request: import("@cognia/plugin-contract/types/agent/external-agent").AcpPermissionRequest
                ) => {
                  const decision = await options._canUseTool!(
                    request.toolInfo.name,
                    request.rawInput ?? {},
                    { signal: options.abortSignal }
                  )
                  const granted = decision.behavior === "allow"
                  const selected = request.options?.find((option) =>
                    granted
                      ? option.kind === "allow_once" || option.kind === "allow_always"
                      : option.kind === "reject_once" || option.kind === "reject_always"
                  )
                  return {
                    requestId: request.requestId ?? request.id,
                    granted,
                    ...(selected ? { optionId: selected.optionId } : {}),
                    ...(decision.behavior === "deny" ? { reason: decision.message } : {}),
                    scope: "once" as const,
                  }
                },
              }
            : {}),
        },
        options._runId
          ? {
              executionRunId: `execution:job:${options._runId}`,
              ...(options._sessionId ? { sessionId: options._sessionId } : {}),
            }
          : {}
      )
    )
  } finally {
    await subagentToolHost?.close().catch(() => undefined)
  }

  if (!result.success) {
    throw new Error(
      result.error ||
        `dispatchSubagent: external agent "${presetId}" (${agentId}) returned a failure.`
    )
  }

  const effectiveToolsAvailable = !toolsDisabled && merged.allowedTools?.length !== 0
  if (result.taskPause) {
    const pauseNote =
      result.finalResponse ||
      result.taskPause.message ||
      `External agent "${presetId}" paused awaiting ${result.taskPause.reason}.`
    const paused: import("@/types/execution/child-run").SubagentDispatchResultWithPause = {
      text: pauseNote,
      channel: "external",
      toolsAvailable: effectiveToolsAvailable,
      finishReason: "waiting",
      taskPause: {
        ...result.taskPause,
        agentId,
        ...(result.sessionId ? { externalSessionId: result.sessionId } : {}),
      },
      ...(result.tokenUsage
        ? {
            usage: {
              inputTokens: result.tokenUsage.promptTokens,
              outputTokens: result.tokenUsage.completionTokens,
              totalTokens: result.tokenUsage.totalTokens,
            },
          }
        : {}),
    }
    return paused
  }

  return {
    text: result.finalResponse ?? "",
    channel: "external",
    toolsAvailable: effectiveToolsAvailable,
    ...(result.tokenUsage
      ? {
          usage: {
            inputTokens: result.tokenUsage.promptTokens,
            outputTokens: result.tokenUsage.completionTokens,
            totalTokens: result.tokenUsage.totalTokens,
          },
        }
      : {}),
  }
}

/** Where a subagent started outside `dispatch_agent` sits in the run tree. */
export interface SubagentChildRunPlacement {
  /** Where the dispatch span is reported. */
  surface: SpanSurface
  /** The run that asked, when the caller has one. */
  parentRunId?: string
  /** The conversation the run belongs to, when the caller has one. */
  sessionId?: string
  /** The plugin that asked. It alone may read or cancel its background run. */
  pluginId?: string
}

/**
 * `dispatchSubagent` as a child run (ADR-0252 §3). The launcher writes the
 * run's `execution:job:<runId>` row (unparented unless the caller names a
 * parent), settles it from the result and records the dispatch; the result and
 * the thrown errors are exactly `dispatchSubagent`'s, so its callers keep
 * their contract. A refused or failed dispatch settles the row as failed.
 *
 * With `background` the call resolves as soon as the run is recorded and
 * registered with the Job Center, which then holds its result:
 * {@link getSubagentRun} reads it, the Job Center or `agent.cancelAgent` stops it.
 */
export async function dispatchSubagentAsChildRun(
  idOrDef: string | PluginSubagentDef,
  prompt: string,
  options: PluginDispatchSubagentOptions = {},
  placement: SubagentChildRunPlacement
): Promise<PluginSubagentDispatchResult> {
  const runId = options._runId ?? newRunId()
  const subagentId = typeof idOrDef === "string" ? idOrDef : idOrDef.id
  if (options.background) {
    // What can be told now is told now, not by a run that fails later.
    if (!prompt) throw new Error("dispatchSubagent requires a non-empty prompt")
    if (typeof idOrDef === "string" && !(await registeredSubagent(idOrDef))) {
      throw new Error(`dispatchSubagent: subagent "${idOrDef}" is not registered`)
    }
  }
  // The remote folder is the host's to name, from the conversation the run
  // belongs to, never the caller's: a plugin naming one would reach a machine
  // its conversation never worked on. A conversation whose row cannot be read
  // refuses the dispatch rather than starting a child with the local tools.
  const {
    _remoteWorkspace: _claimed,
    _calledFrom: _claimedCaller,
    ...callerOptions
  }: HostDispatchSubagentOptions = options
  const { readConversationRemoteWorkspace } =
    await import("@/lib/workspace/remote-workspace-inheritance")
  const remoteWorkspace = placement.sessionId
    ? await readConversationRemoteWorkspace(placement.sessionId)
    : null
  const childOptions: HostDispatchSubagentOptions = {
    ...callerOptions,
    ...(remoteWorkspace ? { _remoteWorkspace: remoteWorkspace } : {}),
    ...(options.background
      ? { _calledFrom: null }
      : placement.sessionId
        ? { _calledFrom: placement.sessionId }
        : {}),
  }
  const { launchChildRun } = await import("@/lib/execution/launch-child-run")
  let result: PluginSubagentDispatchResult | undefined
  let thrown: { error: unknown } | undefined
  const launched = await launchChildRun({
    ...(placement.parentRunId ? { parentRunId: placement.parentRunId } : {}),
    ...(placement.sessionId ? { sessionId: placement.sessionId } : {}),
    title: subagentId,
    childId: runId,
    surface: placement.surface,
    ...(options.abortSignal ? { signal: options.abortSignal } : {}),
    target: {
      kind: "agent",
      label: subagentId,
      engine: {
        run: async (signal) => {
          try {
            result = await dispatchSubagent(idOrDef, prompt, {
              ...childOptions,
              _runId: runId,
              abortSignal: signal,
            })
          } catch (error) {
            thrown = { error }
            throw error
          }
          return dispatchResultOutcome(result)
        },
      },
      ...(options.background
        ? {
            background: {
              kind: "plugin-agent",
              label: subagentId,
              prompt,
              ...(placement.pluginId ? { pluginId: placement.pluginId } : {}),
            },
          }
        : {}),
    },
  })
  if (!launched.started) {
    if (launched.reason === "cancelled") {
      throw options.abortSignal?.reason ?? new Error("dispatchSubagent: cancelled")
    }
    throw new Error(
      `dispatchSubagent: the run could not start (${launched.reason}${launched.detail ? `: ${launched.detail}` : ""})`
    )
  }
  if (options.background) {
    return bindPersonalEgressOptions(
      { text: "", channel: "text", toolsAvailable: false, runId, backgrounded: true },
      { executionRunId: launched.executionRunId }
    )
  }
  const settled = await launched.outcome
  if (thrown) throw thrown.error
  if (result) return bindPersonalEgressOptions(result, { executionRunId: launched.executionRunId })
  throw new Error(settled.error ?? "dispatchSubagent: the run ended without a result")
}

/**
 * How a background dispatch of this plugin stands. `undefined` for a run it
 * did not start, or one whose record was pruned. Reading changes nothing, so
 * the result can be read again until then.
 */
export async function getSubagentRun(
  pluginId: string,
  runId: string
): Promise<PluginSubagentRun | undefined> {
  const [{ getBackgroundTaskRecord }, { getExecutionRun }, { childJobExecutionRunId }] =
    await Promise.all([
      import("@/lib/db/background-tasks"),
      import("@/lib/db/execution-runs"),
      import("@/lib/execution/launch-child-run"),
    ])
  const record = await getBackgroundTaskRecord(runId)
  if (!record || record.kind !== "plugin-agent" || record.pluginId !== pluginId) return undefined
  const executionRunId = childJobExecutionRunId(runId)
  const status = (await getExecutionRun(executionRunId))?.status
  // The run settles first, its record right after: until both did, it runs.
  if (record.status === "running" || (status && !isTerminalRunStatus(status))) {
    return { runId, status: status === "waiting" ? "waiting" : "running" }
  }
  const { inputTokens, outputTokens, totalTokens } = record.usage ?? {}
  const run: PluginSubagentRun = {
    runId,
    status:
      record.status === "done"
        ? "completed"
        : status === "cancelled" || record.status === "interrupted"
          ? "cancelled"
          : "failed",
    ...(record.resultText !== undefined ? { text: record.resultText } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(inputTokens !== undefined && outputTokens !== undefined && totalTokens !== undefined
      ? { usage: { inputTokens, outputTokens, totalTokens } }
      : {}),
  }
  return bindPersonalEgressOptions(run, { executionRunId })
}

/**
 * Run an Agent Team headlessly. `teamOrConfig` is an existing team id or an
 * ad-hoc team config, which the launch seam saves only once the run starts.
 * The run is a `squad` child run (ADR-0252 §3): `launchChildRun` starts it
 * through the one Squad launch seam (`startSquadRun`, readiness and the
 * one-live-run rule included), under `parentRunId` when a run asked for it,
 * and records the dispatch. Resolves with the run's outcome once it settles; a
 * refused start throws.
 */
export async function runTeam(
  teamOrConfig: string | AgentTeam,
  options: PluginRunTeamOptions = {},
  placement: Pick<SubagentChildRunPlacement, "parentRunId"> = {}
): Promise<PluginRunTeamResult> {
  let teamId: string
  if (typeof teamOrConfig === "string") {
    teamId = teamOrConfig
    const { useAgentTeamStore } = await import("@/stores/squads/agent-team-store/store")
    if (!useAgentTeamStore.getState().teams[teamId]) {
      throw new Error(`runTeam: team "${teamId}" not found`)
    }
  } else {
    if (!teamOrConfig?.id) {
      throw new Error("runTeam: an ad-hoc team config must carry an id")
    }
    teamId = teamOrConfig.id
  }

  const { launchChildRun } = await import("@/lib/execution/launch-child-run")
  const launched = await launchChildRun({
    ...(placement.parentRunId ? { parentRunId: placement.parentRunId } : {}),
    title: teamId,
    surface: options.origin === "external" ? "mcp" : "plugin",
    ...(options.abortSignal ? { signal: options.abortSignal } : {}),
    target: {
      kind: "squad",
      squadId: teamId,
      ...(typeof teamOrConfig === "string" ? {} : { definition: teamOrConfig }),
      brief: "",
      // Gate policy follows who asked: a plugin, or the external bridge.
      origin: options.origin ?? "plugin",
      ...(options.ultracode !== undefined ? { ultracode: options.ultracode } : {}),
    },
  })
  if (!launched.started) {
    if (launched.reason === "cancelled") {
      throw options.abortSignal?.reason ?? new Error("runTeam: cancelled")
    }
    throw new Error(`Squad run refused: ${launched.detail ?? launched.reason}`)
  }
  const outcome = await launched.outcome
  return bindPersonalEgressOptions(
    { teamId, runId: launched.childId, status: outcome.status },
    { executionRunId: launched.executionRunId }
  )
}
