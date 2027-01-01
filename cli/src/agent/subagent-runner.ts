/**
 * CLI-native subagent runner.
 *
 * Runs ONE subagent turn over the SAME live sidecar the chat session already
 * spawned — NOT the desktop's `executeAgent`/`dispatchSubagent` path, which
 * gates the tool-enabled channel on `isTauri()` (false in the CLI) and reads its
 * provider + settings from Dexie (the CLI authenticates from `config`, not the
 * renderer settings store). Instead we shape the subagent's definition into a
 * cloned {@link ResolvedConfig}, resolve send options through the SAME
 * `resolveSendOptions` the main turn uses, and drive
 * `runAndCaptureAssistantReply` on a fresh child session id over the live
 * transport. The result reads back inline as the dispatching tool's output.
 *
 * Depth policy: nesting is depth-tracked, not leaf-only. When the dispatcher
 * passes a {@link CliSubagentNesting} seam (only while the child would run
 * BELOW the configured `subagentMaxDepth`), the child's send options re-surface
 * the `dispatch_agent` tool and a dispatch context is registered under the
 * child session id — so a subagent can itself delegate, with the depth cap,
 * cycle guard, and shared root-session ownership enforced by the dispatch
 * handler. At the cap the seam is omitted and the child runs as a leaf (the
 * depth-N generalization of Claude Code dropping the Agent tool from
 * subagents; mirrors the desktop's `dispatch_agent` path).
 */

import path from "node:path"
import {
  resolveSendOptions as defaultResolveSendOptions,
  type BuildOptionsContext,
} from "@/lib/claude/build-options"
import type { runAndCaptureAssistantReply } from "@/lib/ai/agent/execution/run-and-capture"
import { type CaptureStreamEvent, RunAndCaptureError } from "@/lib/ai/agent/execution/capture-types"
import { closeSession as defaultCloseSession } from "@/lib/ai/agent/execution/sidecar-client"
import type { UsageInfo } from "@/lib/chat/sdk-message-adapter"
import type { McpServer, SendOptions } from "@cognia/agent-config-types"
import type { PluginToolManifestEntry } from "@/lib/plugin/bridge/sidecar-tools-bridge"
import type { PluginSubagentDef } from "@cognia/plugin-contract/types/plugin/plugin-subagent"
import {
  AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
  type AgentCapabilityGrantV1,
} from "@cognia/agent-config-types/agent-capability-grant"

import { composeSubagentSystemPrompt } from "@/lib/agent/prompts/subagent-frame"

import { buildCliOperatingRules } from "../config/default-system-prompt"
import { type ResolvedConfig } from "../config/schema"
import { type PermissionResponder } from "./permission-gate"
import { assertNoPersonalTranscript, captureCliReply } from "./personal-history"
import { readTranscript } from "./transcript"
import { subagentSessionId } from "./subagent-session-id"
import { lowestTurnLimit } from "./turn-limit"
import { approvalKey } from "./command-approval"
import { type PrimedCliPromptOverrides } from "./prompt-overrides"
import { createCliContextAssembler, type CliContextAssemblerParams } from "./session-context"
import { bindCliSessionHostRuntime } from "./cli-host-runtime"
import { makeConfiguredCliPluginToolHandle } from "./configured-plugin-tool-handle"
import { subscribePluginToolDispatch } from "../plugin/plugin-tool-dispatch"
import { registerCliSkillLoadContext, releaseCliSkillLoadContext } from "./skill-load-tool"
import {
  DISPATCH_AGENT_TOOL_NAME,
  TASK_TOOL_NAME,
} from "@/lib/ai/agent/execution/delegation/dispatch-agent-tool"

/**
 * Nesting seam handed down by the dispatch handler when the child is allowed to
 * delegate further (i.e. it would run BELOW the configured max depth). The
 * runner stays registry-agnostic: it only knows the child session id, so the
 * dispatcher supplies the manifest to advertise plus register/unregister
 * callbacks that publish/retire the child's dispatch context under that id.
 */
export interface CliSubagentNesting {
  /** `dispatch_agent` manifest to advertise to the child (`null` ⇒ none). */
  manifest: PluginToolManifestEntry | null
  /** Publish the child's dispatch context once its session id is minted. */
  register: (childSessionId: string) => void
  /** Retire the child's dispatch context when the run settles (always called). */
  unregister: (childSessionId: string) => void
}

/** Everything a subagent run needs that the dispatching turn already resolved. */
export interface RunCliSubagentDeps {
  /** The parent session's resolved CLI config (provider, credentials, cwd, …). */
  config: ResolvedConfig
  /** Config home (`~/.cognia`): hooks config and the Prompt Center override probe. */
  home: string
  /** Working directory the subagent run is scoped to. */
  cwd: string
  /** The parent turn's permission responder — the subagent's tool approvals
   * round-trip through the SAME gate (so the user approves them in the TUI). */
  gate: PermissionResponder
  /** Shared UI approval barrier: host tools wait while any approval is open. */
  awaitApprovals?: () => Promise<void>
  /** Inherit the parent surface's ability to answer user questions. */
  allowUserInteraction?: boolean
  /** Abort signal shared with the parent turn (interrupt cancels children too). */
  signal?: AbortSignal
  /** MCP servers to expose to the subagent (the parent's resolved set). */
  mcpServers: McpServer[]
  /** The user's persisted "Allow always" tool names. */
  approvedTools: Set<string>
  /** The per-tool MCP disable overlay to union into `disallowedTools`. */
  disabledMcpTools: Set<string>
  /** Live-output sink: receives the subagent's streamed text / thinking / tool
   * events so the TUI's agent run-page can watch the run token-by-token. The
   * SAME {@link CaptureStreamEvent} stream the main turn parses — best-effort, so
   * a throwing sink never affects the run. Omitted ⇒ no live capture. */
  onEvent?: (event: CaptureStreamEvent) => void
  /** Present ⇔ the child may itself dispatch (depth-gated by the caller):
   * advertises `dispatch_agent` to the child and registers its dispatch
   * context for the duration of the run. Omitted ⇒ the child is a leaf. */
  nesting?: CliSubagentNesting
  /** Fork nesting depth/chain propagated when invoked via a `context: fork` skill (Q9). */
  forkDepth?: number
  forkChain?: readonly string[]
  /**
   * The fenced root session whose admission authority every tool of this child
   * must pass (ADR-0244 WP2b). Absent outside worker dispatch.
   */
  workerToolAdmissionSessionId?: string
  // ── Injected seams (tests) ──────────────────────────────────────────────────
  /** The merged lifecycle-hook config to hand the child turn. */
  resolveHooks?: () => SendOptions["hooks"]
  resolveOptions?: (ctx: BuildOptionsContext) => Promise<SendOptions>
  /** Load Prompt Center overrides for the child's cwd (see `primeCliPromptOverrides`). */
  primePromptOverrides?: (cwd: string) => Promise<PrimedCliPromptOverrides>
  resolveSkillIds?: CliContextAssemblerParams["resolveSkillIds"]
  resolveLoadableSkills?: CliContextAssemblerParams["resolveLoadableSkills"]
  ensureDb?: CliContextAssemblerParams["ensureDb"]
  loadPluginRuntime?: CliContextAssemblerParams["loadPluginRuntime"]
  capture?: typeof runAndCaptureAssistantReply
  closeSession?: (sessionId: string) => Promise<void>
  /** Optional seam for executing external-preset subagents in tests (F06). */
  executeExternal?: (input: {
    presetId: string
    def: PluginSubagentDef
    prompt: string
    cwd: string
    signal?: AbortSignal
    permissionCeiling?: import("@cognia/plugin-contract/types/agent/permission-ceiling").AgentPermissionCeiling
    maxTurnsCeiling?: number
    model?: string
    systemPrompt: string
  }) => Promise<CliSubagentResult>
  now?: () => number
  /** Mint the child session id suffix (defaults to a short random token). */
  mintId?: () => string
}

/** The subset of a subagent run the dispatching tool surfaces to the model. */
export interface CliSubagentResult {
  text: string
  usage?: UsageInfo
  /** The SDK result subtype (`"success"` / `"error_max_turns"` / …) when seen. */
  finishReason?: string
}

function defaultMintId(): string {
  try {
    return crypto.randomUUID().slice(0, 8)
  } catch {
    return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`
  }
}

/**
 * The child's own tool limit, as a per-run capability grant (ADR-0198).
 * `restrictTo` intersects the allowlist the child resolves from its parent's
 * config after every other layer, so the child keeps only tools both allow.
 * A definition's `tools` used to replace the parent's allowlist, so a dispatch
 * could hand a child tools its parent session was never allowed.
 */
export function childToolGrant(def: PluginSubagentDef): AgentCapabilityGrantV1 | undefined {
  if (!def.tools?.length) return undefined
  return {
    schemaVersion: AGENT_CAPABILITY_GRANT_SCHEMA_VERSION,
    source: { kind: "subagent", id: def.id },
    tools: { restrictTo: [...def.tools] },
  }
}

/**
 * Build the cloned config the subagent runs with: the parent config with the
 * subagent's identity (`prompt`), provider, model, and tool allowlist overlaid.
 * The `outputStyle` is dropped so the parent's response-mode append never leaks
 * into the subagent's system prompt (its `prompt` IS its identity).
 *
 * Provider resolution (cross-provider subagents):
 *   - `def.provider` set AND configured → the subagent runs on THAT provider
 *     with its own credentials (a DeepSeek chat can delegate to a Claude agent).
 *     `toBuildContext` derives the credential env / providerSettings from the
 *     child's `provider`, so switching it is sufficient to re-route + re-auth.
 *   - `def.provider` set but NOT configured → fall back to the parent provider
 *     and DROP `def.model` (it would name a model the parent can't serve), so a
 *     stale / unavailable provider never breaks the dispatch.
 *   - `def.provider` omitted → inherit the parent provider; `def.model` (if any)
 *     swaps the model within it.
 */
function buildChildConfig(config: ResolvedConfig, def: PluginSubagentDef): ResolvedConfig {
  // The parent's allowlist stays: the child's own limit narrows it through
  // `childToolGrant`, never replaces it.
  const child: ResolvedConfig = {
    ...config,
    systemPrompt: def.prompt,
    outputStyle: undefined,
  }
  // `null` = a provider was requested but isn't configured (inherit parent, no
  // model swap); a string = the effective provider; `undefined` = none requested.
  const requested = def.provider
    ? config.providers[def.provider]
      ? def.provider
      : null
    : undefined
  if (requested === null) return child // unknown provider → inherit parent fully

  const provider = requested ?? config.provider
  child.provider = provider
  // `resolveActiveModel` reads the ACTIVE provider's remembered model first, then
  // the catalog default, and only falls back to the top-level `config.model` — so
  // a subagent's `model` override must land in the per-provider slot, otherwise
  // the provider's catalog default silently wins and the override is ignored.
  if (def.model) {
    child.model = def.model
    child.providers = {
      ...config.providers,
      [provider]: { ...config.providers[provider], model: def.model },
    }
  }
  return child
}

/**
 * Run a single subagent turn and resolve with its captured reply. Never deletes
 * the parent session — it mints a fresh child session id, runs one turn, and
 * closes that child session afterwards so the sidecar retires its loop.
 *
 * @param def              the subagent definition (prompt / model / tools / maxTurns)
 * @param prompt           the task prompt handed to the subagent
 * @param parentSessionId  the dispatching session (child ids are namespaced under it)
 */
async function runCliExternalSubagent(
  def: PluginSubagentDef,
  prompt: string,
  deps: RunCliSubagentDeps,
  systemPrompt: string
): Promise<CliSubagentResult> {
  if (def.externalAgentConfigId) {
    throw new Error(
      `Subagent "${def.id}" is pinned to desktop external agent config "${def.externalAgentConfigId}", which cannot be resolved in the CLI runtime.`
    )
  }
  const presetId = def.externalPresetId
  if (!presetId) {
    throw new Error(`Subagent "${def.id}" has no external preset id.`)
  }

  const [{ deriveExternalSessionPermission }, { createAgentFromPreset }] = await Promise.all([
    import("@/lib/ai/agent/external/policy/permission-cascade"),
    import("@/lib/ai/agent/external/config/presets"),
  ])

  const presetConfig = createAgentFromPreset(presetId)
  if (!presetConfig) {
    throw new Error(
      `Subagent "${def.id}" requests unknown external preset "${presetId}" — refusing to fall back to the parent "${deps.config.agentBackend ?? "builtin"}" backend.`
    )
  }

  const parentMode = deps.config.permissionMode as
    import("@cognia/plugin-contract/types/agent/external-agent").AcpPermissionMode | undefined
  const { allowedTools, disabledTools, sandbox } = deps.config
  const denied = [...(disabledTools ?? []), ...deps.disabledMcpTools]
  const childCeiling = deriveExternalSessionPermission(
    {
      ...(parentMode ? { permissionMode: parentMode } : {}),
      ...(allowedTools !== undefined ? { allowedTools } : {}),
      ...(denied.length ? { disallowedTools: denied } : {}),
      ...(sandbox?.enabled ? { sandboxPolicy: sandbox.policy ?? { network: "off" } } : {}),
    },
    {
      ...(def.tools !== undefined ? { allowedTools: [...def.tools] } : {}),
      ...(def.disallowedTools?.length ? { disallowedTools: [...def.disallowedTools] } : {}),
    }
  )
  // The OS launcher can narrow network and reads to this workspace. It
  // always writes in cwd and cannot enforce a VM or resource limits.
  const { sandboxPolicy, ...permissionCeiling } = childCeiling
  if (sandboxPolicy) {
    const { isPathUnderRoot } = await import("@/lib/sandbox/policy-bridge")
    const workspace = path.resolve(deps.cwd)
    if (
      !presetConfig.process?.command ||
      !deps.cwd.trim() ||
      sandbox?.tier === "microvm" ||
      sandboxPolicy.maxCpuSeconds ||
      sandboxPolicy.maxMemoryMb ||
      (sandboxPolicy.writableRoots !== undefined &&
        !sandboxPolicy.writableRoots.some((root) =>
          isPathUnderRoot(workspace, path.resolve(deps.config.cwd, root))
        ))
    ) {
      throw new Error(`External preset "${presetId}" cannot enforce the inherited CLI sandbox`)
    }
  }
  const hasCeiling = Object.keys(permissionCeiling).length > 0
  const maxTurnsCeiling = lowestTurnLimit(def.maxTurns, deps.config.maxTurns)

  if (deps.executeExternal) {
    return deps.executeExternal({
      presetId,
      def,
      prompt,
      cwd: deps.cwd,
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(hasCeiling || sandboxPolicy ? { permissionCeiling: childCeiling } : {}),
      ...(maxTurnsCeiling !== undefined ? { maxTurnsCeiling } : {}),
      ...(def.model ? { model: def.model } : {}),
      systemPrompt,
    })
  }

  const [{ getExternalAgentManager }, { pipeExternalEventsToCapture }] = await Promise.all([
    import("@/lib/ai/agent/external/manager"),
    import("@/lib/ai/agent/external/session/external-event-progress"),
  ])
  const manager = getExternalAgentManager()
  const existing = manager
    .getAllAgents()
    .find((agent) => agent.config.id === presetId || agent.config.id === presetConfig.id)
  let agentId: string
  if (existing) {
    if (sandboxPolicy && !existing.config.process?.command) {
      throw new Error(`External agent "${presetId}" cannot enforce the inherited CLI sandbox`)
    }
    agentId = existing.config.id
  } else {
    const backendOverride = deps.config.agentBackends?.[presetId]
    const configured = {
      ...presetConfig,
      stateIsolation: "isolated" as const,
      ...(backendOverride?.model ? { model: backendOverride.model } : {}),
    }
    await manager.addAgent(configured, { connect: false })
    agentId = configured.id
  }

  const onEvent = deps.onEvent ? pipeExternalEventsToCapture(deps.onEvent) : undefined
  const result = await manager.execute(agentId, prompt, {
    systemPrompt,
    workingDirectory: deps.cwd,
    ...(def.model ? { model: def.model } : {}),
    ...(childCeiling.permissionMode ? { permissionMode: childCeiling.permissionMode } : {}),
    ...(childCeiling.allowedTools !== undefined ? { allowedTools: childCeiling.allowedTools } : {}),
    ...(hasCeiling ? { permissionCeiling } : {}),
    // The manager clamps this against the configured process policy before
    // connecting a workspace pool, including when the preset already exists.
    ...(sandboxPolicy
      ? {
          context: {
            custom: {
              sandboxPolicyOverride: {
                network: sandboxPolicy.network === "on" ? "full" : (sandboxPolicy.network ?? "off"),
                ...(sandboxPolicy.network === "allowlist"
                  ? { allowedHosts: sandboxPolicy.networkAllowlist ?? [] }
                  : {}),
                readableScope: "workspace",
              },
            },
          },
        }
      : {}),
    ...(maxTurnsCeiling !== undefined ? { maxSteps: maxTurnsCeiling, maxTurnsCeiling } : {}),
    ...(deps.signal ? { signal: deps.signal } : {}),
    ...(onEvent ? { onEvent } : {}),
    onPermissionRequest: async (request) => {
      const toolName = request.toolInfo?.name ?? request.title ?? "unknown"
      const decision = await deps.gate({
        type: "permission_request",
        sessionId: request.sessionId ?? "",
        requestId: request.requestId ?? request.id,
        toolUseID: request.toolCallId ?? request.id,
        toolName,
        input: request.rawInput ?? {},
      })
      const granted = decision.decision === "allow"
      const selected = request.options?.find((option) =>
        granted
          ? option.kind === "allow_once" || option.kind === "allow_always"
          : option.kind === "reject_once" || option.kind === "reject_always"
      )
      return {
        requestId: request.requestId ?? request.id,
        granted,
        ...(selected ? { optionId: selected.optionId } : {}),
        ...(decision.decision === "deny" ? { reason: decision.message } : {}),
        scope: "once" as const,
      }
    },
  })

  if (!result.success) {
    throw new Error(
      result.error || `CLI external subagent "${def.id}" (${presetId}) returned a failure.`
    )
  }

  return {
    text: result.finalResponse ?? "",
    ...(result.tokenUsage
      ? {
          usage: {
            inputTokens: result.tokenUsage.promptTokens,
            outputTokens: result.tokenUsage.completionTokens,
          },
        }
      : {}),
    ...(result.taskPause ? { finishReason: "waiting" } : {}),
  }
}

export async function runCliSubagent(
  def: PluginSubagentDef,
  prompt: string,
  parentSessionId: string,
  deps: RunCliSubagentDeps
): Promise<CliSubagentResult> {
  deps.signal?.throwIfAborted()
  const now = deps.now ?? Date.now
  const turnNow = now()

  // F06: never silently run an external-preset or desktop-config-pinned subagent
  // on the parent's built-in/other backend.
  if (def.externalAgentConfigId || def.externalPresetId) {
    // The program starts its own session on its own login, so the marks on
    // this conversation would not follow the prompt there.
    await assertNoPersonalTranscript(deps.home, parentSessionId.split("::sub-")[0]!)
    const externalSystemPrompt = composeSubagentSystemPrompt(def.prompt, {
      cwd: deps.cwd,
      platform: process.platform,
      now: turnNow,
      canDelegate: false,
    })
    return runCliExternalSubagent(def, prompt, deps, externalSystemPrompt)
  }

  const resolveOptions = deps.resolveOptions ?? defaultResolveSendOptions
  // Root session owns the canonical JSONL transcript even for nested subagents
  // (`<root>::sub-<id>`), so personal marks propagate through the whole tree
  // and `captureCliReply` opens a verified Host execution run for egress guards.
  const rootSessionId = parentSessionId.split("::sub-")[0] || parentSessionId
  const capture =
    deps.capture ?? captureCliReply.bind(null, deps.home, readTranscript(deps.home, rootSessionId))
  const closeSession = deps.closeSession ?? defaultCloseSession
  const mintId = deps.mintId ?? defaultMintId

  const childSessionId = subagentSessionId(parentSessionId, mintId())
  const childConfig = {
    ...buildChildConfig(deps.config, def),
    cwd: deps.cwd,
    // The definition's prompt is the child's identity, but on its own it left
    // the child without a working directory, a date, or the contract every
    // dispatched subagent works under. Frame it (shared with the app path)
    // and append the CLI's own tool rules, which the child needs as much as
    // the parent since it runs the same tools in the same shell.
    systemPrompt: [
      composeSubagentSystemPrompt(def.prompt, {
        cwd: deps.cwd,
        platform: process.platform,
        now: turnNow,
        canDelegate: Boolean(deps.nesting?.manifest),
      }),
      buildCliOperatingRules(
        deps.config.agentBackend && deps.config.agentBackend !== "builtin"
          ? { externalBackend: deps.config.agentBackend }
          : {}
      ),
    ].join("\n\n"),
  }

  const controller = new AbortController()
  const cancel = () => controller.abort(deps.signal?.reason)
  const hostCalls = new Set<Promise<unknown>>()
  deps.signal?.addEventListener("abort", cancel, { once: true })
  if (deps.signal?.aborted) cancel()
  const releaseHostRuntime = bindCliSessionHostRuntime(childConfig, childSessionId)
  const toolGrant = childToolGrant(def)
  let unsubscribe: (() => void) | undefined
  try {
    const assembler = createCliContextAssembler({
      config: childConfig,
      sessionId: childSessionId,
      home: deps.home,
      now: () => turnNow,
      resolveOptions,
      resolveMcpServers: () => deps.mcpServers,
      resolveApprovedTools: () => deps.approvedTools,
      resolveDisabledMcpTools: () => deps.disabledMcpTools,
      resolveHooks: deps.resolveHooks,
      primePromptOverrides: deps.primePromptOverrides,
      // Q11: Subagents are isolated-by-default (matching desktop) and inherit
      // zero parent skills unless explicitly declared via `def.skillIds` / `def.skills`.
      resolveSkillIds: () => {
        const declared = def.skillIds ?? def.skills
        if (!declared || declared.length === 0) return []
        const parentAllowed = deps.resolveSkillIds ? new Set(deps.resolveSkillIds()) : null
        return parentAllowed && parentAllowed.size > 0
          ? declared.filter((id) => parentAllowed.has(id))
          : [...declared]
      },
      resolveLoadableSkills: deps.resolveLoadableSkills,
      ensureDb: deps.ensureDb,
      loadPluginRuntime: deps.loadPluginRuntime,
      agentKind: "subagent",
      agentRef: def.id,
      ...(toolGrant ? { capabilityGrants: [toolGrant] } : {}),
    })
    const session = await assembler.resolveSession()
    const sendOptions = session.sendOptions
    // The shared resolver adds delegation for parent chats. Children only get
    // the depth-gated manifest supplied by their dispatcher below.
    sendOptions.pluginTools = sendOptions.pluginTools?.filter(
      (tool) => tool.name !== DISPATCH_AGENT_TOOL_NAME && tool.name !== TASK_TOOL_NAME
    )
    if (!sendOptions.pluginTools?.length) delete sendOptions.pluginTools
    if (deps.workerToolAdmissionSessionId) {
      // A child of a fenced worker turn runs on the same sidecar, whose
      // admission handler answers for the root session only.
      sendOptions.workerToolAdmission = true
      sendOptions.workerToolAdmissionSessionId = deps.workerToolAdmissionSessionId
    }
    const turnId = `${childSessionId}:t0`
    const attemptId = `${turnId}:a0`
    sendOptions.turnId = turnId
    if (sendOptions.execution) {
      sendOptions.execution = {
        ...sendOptions.execution,
        identity: { ...sendOptions.execution.identity, runId: `${childSessionId}:r0`, attemptId },
      }
    }
    registerCliSkillLoadContext(childSessionId, {
      allowedSkillIds: session.skillLoadScope?.allowedSkillIds ?? session.activeSkillIds,
      deliveredSkillIds: session.skillLoadScope?.deliveredSkillIds,
      allowDisabledSkillIds: session.skillLoadScope?.allowDisabledSkillIds,
      ...(deps.forkDepth !== undefined ? { forkDepth: deps.forkDepth } : {}),
      ...(deps.forkChain !== undefined ? { forkChain: deps.forkChain } : {}),
      turnId,
      attemptId,
    })
    const execute = makeConfiguredCliPluginToolHandle(
      childConfig,
      undefined,
      deps.allowUserInteraction !== false
    )
    unsubscribe = await subscribePluginToolDispatch({
      sessionId: childSessionId,
      handle: async (request) => {
        const inactive = () =>
          request.sessionId !== childSessionId ||
          controller.signal.aborted ||
          Boolean(request.turnId && request.turnId !== turnId) ||
          Boolean(request.attemptId && request.attemptId !== attemptId)
        const rejected = () => ({
          type: "plugin_tool_response" as const,
          sessionId: request.sessionId,
          toolUseId: request.toolUseId,
          error: "Tool invocation cancelled or belongs to an inactive turn",
        })
        if (inactive()) return rejected()
        if (deps.awaitApprovals) {
          let removeAbort = () => {}
          const cancelled = new Promise<void>((resolve) => {
            const onAbort = () => resolve()
            controller.signal.addEventListener("abort", onAbort, { once: true })
            removeAbort = () => controller.signal.removeEventListener("abort", onAbort)
          })
          try {
            await Promise.race([deps.awaitApprovals(), cancelled])
          } catch {
            return rejected()
          } finally {
            removeAbort()
          }
        }
        if (inactive()) return rejected()
        const pending = execute({ ...request, abortSignal: controller.signal })
        hostCalls.add(pending)
        try {
          return await pending
        } finally {
          hostCalls.delete(pending)
        }
      },
    })
    deps.signal?.throwIfAborted()
    // The definition's own restrictions and dial, which the parsed frontmatter
    // carried and this runner used to drop on the floor.
    if (def.disallowedTools?.length) {
      sendOptions.disallowedTools = [
        ...new Set([...(sendOptions.disallowedTools ?? []), ...def.disallowedTools]),
      ]
    }
    if (def.effort) sendOptions.effort = def.effort
    // Bound the subagent: the lowest of its definition's `maxTurns`, the
    // launch's `--max-turns` and what the options resolved. Without any, the
    // ai-sdk loop keeps the parent's configured step cap.
    const turnLimit = lowestTurnLimit(sendOptions.maxTurns, def.maxTurns, childConfig.maxTurns)
    if (turnLimit !== undefined) sendOptions.maxTurns = turnLimit
    if (sendOptions.aiSdkMaxSteps === undefined && childConfig.aiSdkMaxSteps !== undefined) {
      sendOptions.aiSdkMaxSteps = childConfig.aiSdkMaxSteps
    }
    // Inherit the parent's read-only built-in tool execution deadline so a hung
    // file-walk tool can't stall the subagent turn until the wall-clock either.
    if (
      sendOptions.toolExecutionTimeoutMs === undefined &&
      childConfig.toolExecutionTimeoutMs !== undefined
    ) {
      sendOptions.toolExecutionTimeoutMs = childConfig.toolExecutionTimeoutMs
    }
    // Nested delegation (depth-gated by the dispatcher): advertise the
    // `dispatch_agent` tool to the child and publish its dispatch context under
    // the child session id so a mid-run dispatch resolves its depth/chain/gate.
    if (deps.nesting) {
      if (deps.nesting.manifest) {
        sendOptions.pluginTools = [...(sendOptions.pluginTools ?? []), deps.nesting.manifest]
      }
    }

    controller.signal.throwIfAborted()
    deps.nesting?.register(childSessionId)
    deps.signal?.throwIfAborted()
    const result = await capture(childSessionId, prompt, sendOptions, {
      // Child runs are owned by the CLI host, not an app Dexie session row.
      transcriptRuntime: "host-owned",
      signal: controller.signal,
      // No hard wall-clock: a dispatched subagent is autonomous and may
      // legitimately run for many minutes (deep analysis, many tool legs),
      // exactly like the interactive parent turn (which passes `timeoutMs: 0`).
      // Bounding it by a 5-minute wall-clock — the `run-and-capture` default
      // that applies when `timeoutMs` is omitted — silently killed long
      // subagents. It is bounded instead by the idle watchdog below, the
      // per-tool execution deadline, and the step/turn budget.
      timeoutMs: 0,
      preserveBudgetEvidence: true,
      // Use the generous SUBAGENT idle window, not the interactive 60s. Several
      // subagents fan out concurrently over the one sidecar, so the provider gap
      // between a tool result and the next token routinely exceeds 60s under
      // load — which spuriously tripped the watchdog ("stream idle for
      // 60000ms"). Falls back to the interactive idle, then a 5-minute default.
      idleTimeoutMs:
        childConfig.subagentStreamIdleTimeoutMs ?? childConfig.streamIdleTimeoutMs ?? 300_000,
      onPermissionRequest: async (request) => {
        deps.signal?.throwIfAborted()
        if (
          !request.requiresHumanApproval &&
          (deps.approvedTools.has(request.toolName) ||
            deps.approvedTools.has(approvalKey(request.toolName, request.input)))
        )
          return { decision: "allow" }
        const decision = await deps.gate(request, controller.signal)
        deps.signal?.throwIfAborted()
        return decision
      },
      ...(deps.onEvent ? { onEvent: deps.onEvent } : {}),
    })
    return {
      text: [result.text, result.budgetContinuationContext].filter(Boolean).join("\n\n"),
      ...(result.usage ? { usage: result.usage } : {}),
      ...(result.resultSubtype ? { finishReason: result.resultSubtype } : {}),
    }
  } catch (error) {
    if (
      controller.signal.aborted &&
      error instanceof RunAndCaptureError &&
      error.code === "aborted"
    ) {
      return {
        text: [error.partial?.text, error.partial?.continuationContext]
          .filter(Boolean)
          .join("\n\n"),
        finishReason: "interrupted",
      }
    }
    throw error
  } finally {
    controller.abort()
    await Promise.allSettled([...hostCalls])
    deps.signal?.removeEventListener("abort", cancel)
    try {
      unsubscribe?.()
    } catch {
      // A failed detach must not skip the child's remaining teardown.
    } finally {
      releaseCliSkillLoadContext(childSessionId)
      releaseHostRuntime()
    }
    // Retire the child's dispatch context (if nesting was granted) BEFORE the
    // session, so a stale tool-call arriving after settle finds no context.
    try {
      deps.nesting?.unregister(childSessionId)
    } catch {
      // best-effort — an unregister throw must never mask the run's outcome
    }
    // Retire the child session's sidecar loop regardless of outcome.
    await closeSession(childSessionId).catch(() => undefined)
  }
}
